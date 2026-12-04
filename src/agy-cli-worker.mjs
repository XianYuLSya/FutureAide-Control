// Detached single-turn worker for Google Antigravity CLI (`agy -p ... --output-format stream-json`).
//
// Owns one private turn directory:
//   1. Attaches to Win32 Job Object cage and claims workerPid in turn.json + state.json.
//   2. Enforces fail-closed proxy reachability BEFORE spawning `agy`.
//   3. Spawns `agy` with clean proxy env + `FUTUREAIDE_MANAGED_CLI=1` parent callback env.
//   4. Enforces single-turn timeout (`turn.timeoutMs`, default 30m), killing the entire
//      process tree via `killProcessCage` on timeout or any terminal state.
import { compactSwitchLaunchRefusal, compactSwitchRefusal } from './compact-switch-managed.mjs';
import { spawn } from 'node:child_process';
import { appendFile, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { buildCliProxyEnv, checkProxyReachable, redactProxyCredentials } from './cli-proxy.mjs';
import { attachCurrentProcessToJobCage, killProcessCage } from './process-cage.mjs';
import { CALLBACK_EXIT_GRACE_MS, createWorkerExitGrace, createWorkerStdoutReader, finishWorkerExitGrace } from './worker-exit-grace.mjs';
import {
  AGY_TURN_FILES,
  AGY_WORKER_ERROR_PREFIX,
  CANCEL_CONFIRM_MS,
  WORKER_HEARTBEAT_MS,
  agyCallbackHandshakeError,
  applyAgyLine,
  agyTurnOutcome,
  buildAgyCliArgs,
  confirmTurnCage,
  createAgyTurnState,
  isAgyStateFileBusy,
  killProcessTree,
  persistTurnCleanupPending,
  resolveTurnTimeoutMs,
  writeJsonFile,
} from './agy-cli-runner.mjs';

const POLL_MS = 120;
const STDERR_TAIL_BYTES = 4000;
const STATE_PUBLISH_RETRY_MS = 30000;

async function readJsonOptional(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error; }
}

async function readInitialState(directory, turn) {
  try { return JSON.parse(await readFile(path.join(directory, AGY_TURN_FILES.state), 'utf8')); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return createAgyTurnState({
      requestId: turn.requestId,
      agentId: turn.agentId,
      taskId: turn.taskId,
      sessionId: turn.sessionId,
      conversationId: turn.conversationId,
      workspace: turn.workspace,
      message: turn.rawMessage ?? turn.prompt,
      requestedModel: turn.model,
      requestedEffort: turn.effort,
      route: turn.route,
    });
  }
}

function openFinalReceiptReader(turn, state) {
  const caller = { ...turn.reportConfig?.callerEnv, ...turn.callerEnv, ...turn.reportConfig?.env };
  const { FUTUREAIDE_ROSTER_PATH: roster, FUTUREAIDE_CALLER_OWNER_ID: owner } = caller;
  const { agentId, taskId, requestId } = turn;
  if (!path.isAbsolute(roster ?? '') || !owner || !agentId || !taskId || !requestId) return { found: () => false };
  let db;
  let query;
  let warned = false;
  return {
    found() {
      try {
        db ??= new DatabaseSync(roster, { readOnly: true });
        query ??= db.prepare(`SELECT 1 FROM submissions
          WHERE agent=? AND task=? AND owner=? AND kind='report' AND final=1 LIMIT 1`);
        return Boolean(query.get(agentId, taskId, owner));
      } catch {
        if (!warned) addWarning(state, 'agy-final-receipt-read-failed', 'The managed final report inbox could not be read.');
        warned = true;
        return false;
      }
    },
    close() { db?.close(); },
  };
}

function addWarning(state, code, error) {
  state.warnings = [
    ...(state.warnings ?? []),
    { code, message: String(error?.message ?? error).slice(0, 400), time: new Date().toISOString() },
  ];
}

function formatTimeoutLabel(ms) {
  if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000}m`;
  if (ms >= 1000) return `${Math.round((ms / 1000) * 10) / 10}s`;
  return `${ms}ms`;
}

async function finalize(directory, state, {
  exitCode,
  cancelled,
  stderrTail = '',
  spawnFailure,
  preflightError,
  timeoutError,
  completedByProtocol,
  retryMs,
}) {
  const outcome = cancelled ? { state: 'cancelled' } : completedByProtocol ? { state: 'ended' } : preflightError
    ? { state: 'failed', error: preflightError }
    : timeoutError
      ? { state: 'failed', error: timeoutError }
      : spawnFailure
        ? { state: 'failed', error: { code: 'agy-cli-spawn-failed', message: `${spawnFailure.slice(0, 700)} The turn never reached the model.` } }
        : agyTurnOutcome({ state, exitCode, stderrTail });
  const now = new Date().toISOString();
  delete state._streamingText;
  if (state.usage && (!Number.isFinite(state.usage.durationSec) || state.usage.durationSec <= 0) && state.startedAt) {
    const elapsed = (Date.parse(now) - Date.parse(state.startedAt)) / 1000;
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      state.usage = { ...state.usage, durationSec: Math.round(elapsed * 100) / 100 };
    }
  }
  Object.assign(state, {
    state: outcome.state,
    phase: 'exited',
    waitingInFlight: false,
    inFlightWaits: [],
    exitCode,
    updatedAt: now,
    heartbeatAt: now,
    endedAt: state.endedAt ?? now,
    error: outcome.error ?? null,
  });
  try {
    await writeJsonFile(directory, AGY_TURN_FILES.state, state, { retryMs });
  } catch (error) {
    if (!isAgyStateFileBusy(error)) throw error;
    await writeJsonFile(directory, AGY_TURN_FILES.terminal, state);
  }
  return { state: outcome.state, exitCode, ...(outcome.error ? { error: outcome.error } : {}) };
}

export async function runAgyTurn({
  directory,
  spawn: spawnImpl = spawn,
  checkProxy = checkProxyReachable,
  killTree = spawnImpl === spawn ? killProcessTree : async () => ({ ok: true }),
  killCage = spawnImpl === spawn ? killProcessCage : async () => ({ ok: true, killed: [] }),
  sleep = delay,
  pollMs = POLL_MS,
  heartbeatMs = WORKER_HEARTBEAT_MS,
  timeoutMs: overrideTimeoutMs,
  timeoutMinutes: overrideTimeoutMinutes,
  statePublishRetryMs = STATE_PUBLISH_RETRY_MS,
  env = process.env,
} = {}) {
  const turn = JSON.parse(await readFile(path.join(directory, AGY_TURN_FILES.turn), 'utf8'));
  const state = await readInitialState(directory, turn);
  const timeoutMs = resolveTurnTimeoutMs({
    timeoutMs: overrideTimeoutMs ?? (overrideTimeoutMinutes === undefined ? turn.timeoutMs : undefined),
    timeoutMinutes: overrideTimeoutMinutes ?? turn.timeoutMinutes,
  }) || Infinity;
  let child;
  const cageOptions = () => ({
    pids: Number.isSafeInteger(child?.pid) && child.pid > 0 && child.exitCode == null && child.signalCode == null ? [child.pid] : [],
    turnDir: directory,
    runId: turn.requestId ?? turn.taskId ?? undefined,
    sessionId: turn.sessionId ?? undefined,
  });
  const reap = async () => {
    const stopped = await confirmTurnCage(killCage, cageOptions());
    if (!stopped) throw await persistTurnCleanupPending(directory, state, 'agy', 'Antigravity CLI');
  };
  const finish = async options => {
    await reap();
    return finalize(directory, state, { ...options, retryMs: statePublishRetryMs });
  };

  turn.workerPid = Number.isSafeInteger(process.pid) ? process.pid : (turn.workerPid ?? null);
  state.workerPid = turn.workerPid;
  state.heartbeatAt = new Date().toISOString();
  await writeJsonFile(directory, AGY_TURN_FILES.turn, turn, { retryMs: statePublishRetryMs });
  await writeJsonFile(directory, AGY_TURN_FILES.state, state, { retryMs: statePublishRetryMs });

  const route = turn.route ?? undefined;
  if (route?.mode === 'proxy' && route.proxyUrl) {
    const proxy = await checkProxy(route.proxyUrl);
    if (!proxy.ok) {
      return finish({
        exitCode: null,
        cancelled: false,
        preflightError: {
          code: 'proxy-unavailable',
          notSent: true,
          message: `Required proxy ${redactProxyCredentials(route.proxyUrl)} is unreachable (${redactProxyCredentials(proxy.error || 'TCP probe failed')}); agy was not spawned.`,
        },
      });
    }
  }

  const promptFile = path.join(directory, AGY_TURN_FILES.prompt);
  await writeFile(promptFile, String(turn.prompt ?? ''), 'utf8');

  const args = Array.isArray(turn.args) && turn.args.length
    ? turn.args.map(String)
    : buildAgyCliArgs({
      prompt: turn.prompt,
      conversationId: turn.conversationId,
      resume: turn.resume === true,
      model: turn.model,
      effort: turn.effort,
    });

  const stdout = await open(path.join(directory, AGY_TURN_FILES.stdout), 'a');
  const stderr = await open(path.join(directory, AGY_TURN_FILES.stderr), 'a+');
  const exitGrace = createWorkerExitGrace();
  const receipt = openFinalReceiptReader(turn, state);
  const drain = createWorkerStdoutReader(path.join(directory, AGY_TURN_FILES.stdout), {
    state, exitGrace, applyLine: applyAgyLine,
    isSuccessfulResult: (kind, candidate) => (kind === 'result' && (candidate.turnCompleted || candidate.turnFailed))
      || (kind === 'error' && candidate.turnFailed) || (kind === 'init' && candidate.callbackError),
  });
  const closeAll = () => Promise.allSettled([stdout.close(), stderr.close(), drain.close()]);

  const childEnv = buildCliProxyEnv(env, route, turn.reportConfig?.callerEnv, turn.callerEnv, turn.reportConfig?.env);
  childEnv.FUTUREAIDE_MANAGED_CLI = '1';
  childEnv.FUTUREAIDE_MANAGED_TARGET = 'agy-cli';
  if (turn.agentId) childEnv.FUTUREAIDE_PARENT_AGENT_ID = String(turn.agentId);
  if (turn.taskId) childEnv.FUTUREAIDE_PARENT_TASK_ID = String(turn.taskId);
  if (turn.requestId) childEnv.FUTUREAIDE_PARENT_REQUEST_ID = String(turn.requestId);
  if (turn.workspace) childEnv.ANTIGRAVITY_WORKSPACE = String(turn.workspace);
  childEnv.FUTUREAIDE_TURN_DIR = directory;
  childEnv.FUTUREAIDE_RUN_ID = String(turn.requestId || turn.taskId || '');
  const cwd = turn.workspace || directory;

  let settled;
  const finished = new Promise(resolve => { settled = resolve; });
  const blocked = await compactSwitchLaunchRefusal(turn, 'agy-cli');
  if (blocked) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, preflightError: compactSwitchRefusal(blocked) });
  }
  try {
    child = spawnImpl(turn.command, [...(turn.prefixArgs ?? []), ...args], {
      cwd,
      env: childEnv,
      stdio: ['ignore', stdout.fd, stderr.fd],
      windowsHide: true,
    });
  } catch (error) {
    await closeAll();
    return finish({
      exitCode: null,
      cancelled: false,
      spawnFailure: `The Antigravity CLI could not be started: ${String(error?.message ?? error)}`,
    });
  }

  child.once('exit', code => settled({ code: code ?? null }));
  child.once('error', error => settled({ code: null, spawnError: error }));

  const turnStartedMs = Date.now();
  state.executionStartedAt = new Date(turnStartedMs).toISOString();
  state.pid = Number.isSafeInteger(child.pid) ? child.pid : null;
  state.phase = 'running';
  state.heartbeatAt = new Date().toISOString();

  const saveRunningState = async () => {
    try {
      await writeJsonFile(directory, AGY_TURN_FILES.state, state);
      return true;
    } catch (error) {
      if (!isAgyStateFileBusy(error)) throw error;
      return false;
    }
  };
  let pendingState = !(await saveRunningState());

  let lastBeat = Date.now();
  let result = null;
  let timedOut = false;
  let finalReceipt = false;
  let shortDeadline = Infinity;
  let stderrSize = 0;
  let stderrTail = '';
  const successfulResult = () => exitGrace.completed?.turnCompleted && !exitGrace.completed.turnFailed
    && !state.callbackError;
  const observeStderr = async () => {
    const { size } = await stderr.stat();
    if (size === stderrSize) return;
    stderrSize = size;
    const buffer = Buffer.alloc(Math.min(size, STDERR_TAIL_BYTES));
    const { bytesRead } = await stderr.read(buffer, 0, buffer.length, size - buffer.length);
    stderrTail = buffer.subarray(0, bytesRead).toString('utf8');
    state.callbackError ??= agyCallbackHandshakeError(stderrTail);
  };
  const remaining = () => shortDeadline !== Infinity ? shortDeadline - performance.now()
    : exitGrace.completed ? exitGrace.remainingMs : timeoutMs - (Date.now() - turnStartedMs);
  const cancelled = async () => {
    const marker = await readJsonOptional(path.join(directory, AGY_TURN_FILES.cancel));
    return marker?.stopped === true && marker.requestId === (turn.requestId ?? null);
  };

  const refreshOutput = async (force = false) => {
    try {
      if (await drain({ force })) pendingState = true;
      if (!state.callbackError) await observeStderr();
    } catch (error) {
      addWarning(state, 'agy-stream-read-failed', error);
    }
    finalReceipt ||= receipt.found();
    if ((finalReceipt || state.callbackError || (!successfulResult() && state.turnFailed)) && shortDeadline === Infinity) {
      shortDeadline = performance.now() + CALLBACK_EXIT_GRACE_MS;
    }
  };
  try {
    for (;;) {
      await refreshOutput();
      const now = Date.now();
      if (remaining() <= 0) {
        result = await Promise.race([finished, Promise.resolve(null)]);
        if (result) break;
        if (shortDeadline !== Infinity) break;
        if (!successfulResult()) {
          await refreshOutput(true);
          if (remaining() > 0) continue;
          timedOut = true;
          break;
        }
        return await finishWorkerExitGrace({
          child, killCage, cageOptions, closeAll,
          publish: async () => finalize(directory, exitGrace.completed,
            { exitCode: null, cancelled: await cancelled(), completedByProtocol: true, retryMs: 0 }),
        });
      }
      if (now - lastBeat >= heartbeatMs) {
        lastBeat = now;
        state.heartbeatAt = new Date(now).toISOString();
        pendingState = true;
      }
      if (pendingState) pendingState = !(await saveRunningState());
      const stepWait = Math.min(pollMs, 2 ** 31 - 1, Math.max(1, remaining()));
      result = await Promise.race([finished, sleep(stepWait).then(() => null)]);
      if (result) break;
    }

    if (timedOut) {
      try { child.kill?.('SIGKILL'); } catch { /* ignore */ }
      if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
        await killTree(child.pid).catch(() => undefined);
      }
      await killCage(cageOptions()).catch(() => undefined);
      result = await Promise.race([finished, sleep(Math.min(2000, CANCEL_CONFIRM_MS)).then(() => ({ code: null }))]);
    }

    await reap();
    result ??= await Promise.race([finished, Promise.resolve(null)]);
    try {
      await drain({ final: true });
      await observeStderr();
    } catch (error) {
      addWarning(state, 'agy-stream-read-failed', error);
    }
    finalReceipt ||= receipt.found();
    const completedByProtocol = finalReceipt || (!timedOut && successfulResult());
    const spawnError = result?.spawnError;
    return await finalize(directory, successfulResult() && completedByProtocol ? exitGrace.completed : state, {
      exitCode: result?.code ?? null, cancelled: await cancelled(), stderrTail, completedByProtocol,
      retryMs: statePublishRetryMs,
      ...(timedOut ? { timeoutError: {
        code: 'turn-timeout',
        message: `Antigravity CLI turn exceeded timeout (${formatTimeoutLabel(timeoutMs)}); process tree was terminated.`,
      } } : {}),
      ...(spawnError ? { spawnFailure: `The Antigravity CLI could not be started: ${String(spawnError.message ?? spawnError)}` } : {}),
    });
  } finally {
    receipt.close?.();
    await closeAll();
  }
}

function parseWorkerArgs(argv) {
  const args = new Map();
  for (let index = 2; index < argv.length; index++) {
    const token = String(argv[index] ?? '');
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 2) args.set(token.slice(2, eq), token.slice(eq + 1));
    else if (argv[index + 1] !== undefined) {
      args.set(token.slice(2), argv[index + 1]);
      index += 1;
    }
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await attachCurrentProcessToJobCage().catch(() => undefined);
  const args = parseWorkerArgs(process.argv);
  const directory = args.get('turn');
  if (!directory) {
    console.error(AGY_WORKER_ERROR_PREFIX + '--turn <directory> is required.');
    process.exit(2);
  }
  try {
    await runAgyTurn({ directory });
    process.exit(0);
  } catch (error) {
    await killProcessCage({ pids: [], turnDir: directory }).catch(() => undefined);
    const diagnostic = AGY_WORKER_ERROR_PREFIX + (error?.message ?? error);
    await appendFile(path.join(directory, AGY_TURN_FILES.workerStderr), diagnostic + '\n', { mode: 0o600 })
      .catch(() => undefined);
    console.error(diagnostic);
    process.exit(1);
  }
}
