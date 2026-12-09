// Detached single-turn worker for Google Antigravity CLI (`agy -p ... --output-format stream-json`).
//
// Owns one private turn directory:
//   1. Attaches to Win32 Job Object cage and claims workerPid in turn.json + state.json.
//   2. Enforces fail-closed proxy reachability BEFORE spawning `agy`.
//   3. Spawns `agy` with clean proxy env + `FUTUREAIDE_MANAGED_CLI=1` parent callback env.
//   4. Reaps the process tree on terminal outcomes.
import { compactSwitchLaunchRefusal, compactSwitchRefusal } from './compact-switch-managed.mjs';
import { spawn } from 'node:child_process';
import { appendFile, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { publicRouteSummary, buildCliProxyEnv } from './cli-proxy.mjs';
import { carryCliAttemptHistory, classifyCliFailure, clearCliAttemptLogs, createTransientRetry, TRANSIENT_RESUME_PROMPT } from './cli-transient-retry.mjs';
import { cliTurnConfig, resolveCliLaunchRoute } from './config.mjs';
import { attachCurrentProcessToJobCage, killProcessCage } from './process-cage.mjs';
import { activeManagedRequestId, isCancelledRound } from './roster-store.mjs';
import { openTurnFinalReceipt, watchTurnLines } from './turn-final-receipt.mjs';
import { CALLBACK_EXIT_GRACE_MS, createWorkerExitGrace, createWorkerStdoutReader, finishWorkerExitGrace } from './worker-exit-grace.mjs';
import { watchWorkerExit } from './worker-exit-signal.mjs';
import {
  AGY_TURN_FILES,
  AGY_WORKER_ERROR_PREFIX,
  WORKER_HEARTBEAT_MS,
  agyCallbackHandshakeError,
  applyAgyLine,
  agyTurnOutcome,
  buildAgyCliArgs,
  confirmTurnCage,
  createAgyTurnState,
  isAgyStateFileBusy,
  persistTurnCleanupPending,
  writeJsonFile,
} from './agy-cli-runner.mjs';

const POLL_MS = 120;
const STDERR_TAIL_BYTES = 4000;
const STATE_PUBLISH_RETRY_MS = 30000;

function nativeConversationId(event) {
  return event.conversation_id ?? event.conversationId ?? event.step_update?.conversation_id
    ?? event.step_update?.conversationId ?? event.result?.conversation_id ?? event.result?.conversationId
    ?? event.init?.conversation_id ?? event.init?.conversationId;
}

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

function addWarning(state, code, error) {
  state.warnings = [
    ...(state.warnings ?? []),
    { code, message: String(error?.message ?? error).slice(0, 400), time: new Date().toISOString() },
  ];
}

function finalize(state, {
  exitCode,
  cancelled,
  stderrTail = '',
  spawnFailure,
  preflightError,
  completedByProtocol,
}) {
  const outcome = cancelled ? { state: 'cancelled' } : completedByProtocol ? { state: 'ended' } : preflightError
    ? { state: 'failed', error: preflightError }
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
  return state;
}

export async function runAgyTurn(options = {}) {
  const { directory, heartbeatMs = WORKER_HEARTBEAT_MS, statePublishRetryMs = STATE_PUBLISH_RETRY_MS } = options;
  const readTurn = name => readJsonOptional(path.join(directory, name));
  let turn = await readTurn(AGY_TURN_FILES.turn);
  let state = await readInitialState(directory, turn);
  const retry = createTransientRetry(turn, options);
  let launched = false;
  using receipt = await openTurnFinalReceipt(turn, 'agy-cli', {
    activeManagedRequestId, isCancelledRound,
    onReadError: () => addWarning(state, 'agy-final-receipt-read-failed', 'The managed final report inbox could not be read.'),
  });
  const isCancelled = async () => {
    const marker = await readTurn(AGY_TURN_FILES.cancel);
    return marker != null && marker.requestId === (turn.requestId ?? null);
  };
  const stop = async snapshot => {
    const cancelled = await isCancelled();
    if (cancelled || receipt?.found()) {
      snapshot.endedAt = null;
      return finalize(snapshot, { exitCode: cancelled ? null : snapshot.exitCode,
        cancelled, completedByProtocol: !cancelled });
    }
  };
  const beforeLaunch = async () => {
    const stopped = await stop(state);
    if (stopped) return stopped;
    if (!launched) {
      receipt?.beforeLaunch();
      launched = true;
    }
  };
  const save = async (snapshot, retryMs) => {
    try { await writeJsonFile(directory, AGY_TURN_FILES.state, snapshot, { retryMs }); }
    catch (error) {
      if (!isAgyStateFileBusy(error)) throw error;
      if (snapshot.phase === 'exited') await writeJsonFile(directory, AGY_TURN_FILES.terminal, snapshot);
    }
  };
  const publish = async snapshot => {
    await save(snapshot, statePublishRetryMs);
    return { state: snapshot.state, exitCode: snapshot.exitCode, ...(snapshot.error && { error: snapshot.error }) };
  };
  for (;;) {
    const stopped = await stop(state);
    if (stopped) return publish(stopped);
    const { snapshot, transient, published } = await runAgyAttempt(options, turn, state, receipt, beforeLaunch, publish);
    if (published) return published;
    if (snapshot.state === 'failed') await stop(snapshot);
    if (retry.count && snapshot.error?.notSent) snapshot.error = { ...snapshot.error, notSent: false };
    if (snapshot.state !== 'failed' || !transient || snapshot.callbackToolCalled
        || snapshot.streamReadFailed || retry.count >= retry.maxRetries) return publish(snapshot);

    const resumeOnly = snapshot.toolMayHaveSideEffects || turn.resumeOnly;
    const conversationId = resumeOnly ? snapshot.conversationId : turn.resume ? turn.conversationId : null;
    if (resumeOnly && (typeof conversationId !== 'string' || !conversationId.trim()
        || (turn.resumeOnly && conversationId !== turn.conversationId))) return publish(snapshot);

    const waiting = { ...snapshot };
    const waited = await retry.wait({ state: waiting, isCancelled, shouldStop: () => receipt?.found(),
      heartbeatMs, writeState: next => save(next, 0) });
    snapshot.retryCount = retry.count;
    if (await stop(snapshot) || !waited) return publish(snapshot);

    turn = { ...turn, conversationId, resume: Boolean(conversationId), resumeOnly, args: undefined,
      compactSwitchFrom: undefined, prompt: resumeOnly ? TRANSIENT_RESUME_PROMPT : turn.prompt };
    state = carryCliAttemptHistory(createAgyTurnState({
      ...turn, message: turn.rawMessage, requestedModel: turn.model, requestedEffort: turn.effort,
    }), snapshot);
    Object.assign(state, { startedAt: snapshot.startedAt, retryCount: retry.count });
    await clearCliAttemptLogs(directory, AGY_TURN_FILES);
  }
}

async function runAgyAttempt({
  directory,
  spawn: spawnImpl = spawn,
  checkProxy,
  killCage = spawnImpl === spawn ? killProcessCage : async () => ({ ok: true, killed: [] }),
  sleep = delay,
  pollMs = POLL_MS,
  heartbeatMs = WORKER_HEARTBEAT_MS,
  statePublishRetryMs = STATE_PUBLISH_RETRY_MS,
  env = process.env,
} = {}, turn, state, receipt, beforeLaunch, publish) {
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
  const complete = (options, snapshot = state) => {
    snapshot.toolMayHaveSideEffects ||= state.toolMayHaveSideEffects;
    snapshot.callbackToolCalled ||= state.callbackToolCalled;
    snapshot.streamReadFailed ||= state.streamReadFailed;
    const kind = snapshot.terminalFailureKind ?? classifyCliFailure(options.stderrTail, ...(state.rawTail ?? []));
    finalize(snapshot, options);
    const transient = !snapshot.transientRetrySuppressed
      && (kind === 'transient' || (!kind && !state.deterministicFailure && state.transientFailure));
    const retryable = transient
      && ['agy-cli-turn-failed', 'agy-cli-exit-nonzero', 'agy-cli-no-events', 'agy-cli-result-missing'].includes(snapshot.error?.code);
    return { snapshot, transient: retryable };
  };
  const finish = async options => {
    await reap();
    return complete(options);
  };

  turn.workerPid = Number.isSafeInteger(process.pid) ? process.pid : (turn.workerPid ?? null);
  state.workerPid = turn.workerPid;
  state.heartbeatAt = new Date().toISOString();
  await writeJsonFile(directory, AGY_TURN_FILES.turn, turn, { retryMs: statePublishRetryMs });
  await writeJsonFile(directory, AGY_TURN_FILES.state, state, { retryMs: statePublishRetryMs });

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
  let conversationId = turn.resume ? turn.conversationId : undefined;
  const drain = createWorkerStdoutReader(path.join(directory, AGY_TURN_FILES.stdout), {
    state, exitGrace,
    applyLine: watchTurnLines(applyAgyLine, state,
      event => !conversationId || [nativeConversationId(event), event.step_update?.conversation_id]
        .every(id => id == null || id === conversationId),
      (event, kind) => {
        const cid = nativeConversationId(event);
        if ((kind === 'init' || kind === 'step_update') && typeof cid === 'string' && cid.trim()) conversationId ??= cid;
      }),
    isTerminalResult: (kind, candidate) => (kind === 'result' && (candidate.turnCompleted || candidate.turnFailed))
      || (kind === 'error' && candidate.turnFailed) || (kind === 'init' && candidate.callbackError),
  });
  const closeAll = () => Promise.allSettled([stdout.close(), stderr.close(), drain.close()]);

  const blocked = await compactSwitchLaunchRefusal(turn, 'agy-cli');
  if (blocked) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, preflightError: compactSwitchRefusal(blocked) });
  }
  const config = await cliTurnConfig(turn, env, 'agy-cli');
  const route = await resolveCliLaunchRoute({ target: 'agy-cli', config, route: turn.route, env, checkProxy });
  state.route = publicRouteSummary(route);
  if (!route.ok) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, preflightError: {
      code: route.code ?? 'proxy-unavailable', notSent: true,
      message: route.error || 'agy proxy route is unavailable.',
    } });
  }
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
  const stopped = await beforeLaunch();
  if (stopped) {
    await closeAll();
    return { snapshot: stopped };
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

  using childExit = watchWorkerExit(child, sleep, () => {
    const executionEndedAt = new Date().toISOString();
    state.executionEndedAt = executionEndedAt;
    // The accepted result may already be the snapshot selected for publication.
    if (exitGrace.completed) exitGrace.completed.executionEndedAt = executionEndedAt;
  });

  state.executionStartedAt = new Date().toISOString();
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
    if (!state.terminalFailureKind) state.callbackError ??= agyCallbackHandshakeError(stderrTail);
  };
  const remaining = () => shortDeadline !== Infinity ? shortDeadline - performance.now() : exitGrace.remainingMs;
  const cancelled = async () => {
    const marker = await readJsonOptional(path.join(directory, AGY_TURN_FILES.cancel));
    return marker?.stopped === true && marker.requestId === (turn.requestId ?? null);
  };

  const refreshOutput = async () => {
    try {
      if (await drain()) pendingState = true;
      if (!state.callbackError) await observeStderr();
    } catch (error) {
      state.streamReadFailed = true;
      addWarning(state, 'agy-stream-read-failed', error);
    }
    finalReceipt ||= receipt?.found() === true;
    if ((finalReceipt || state.callbackError || (!successfulResult() && state.turnFailed)) && shortDeadline === Infinity) {
      shortDeadline = performance.now() + CALLBACK_EXIT_GRACE_MS;
    }
  };
  try {
    for (;;) {
      await refreshOutput();
      const now = Date.now();
      if (remaining() <= 0) {
        result = childExit.result;
        if (result) break;
        if (!finalReceipt && (shortDeadline !== Infinity || !successfulResult())) break;
        const { snapshot } = complete({ exitCode: null, cancelled: await cancelled(), completedByProtocol: true },
          successfulResult() ? exitGrace.completed : state);
        const published = await finishWorkerExitGrace({ child, killCage, cageOptions, closeAll,
          publish: () => publish(snapshot) });
        return { published };
      }
      if (now - lastBeat >= heartbeatMs) {
        lastBeat = now;
        state.heartbeatAt = new Date(now).toISOString();
        pendingState = true;
      }
      if (pendingState) pendingState = !(await saveRunningState());
      const stepWait = Math.min(pollMs, 2 ** 31 - 1, Math.max(1, remaining()));
      result = await childExit.wait(stepWait);
      if (result) break;
    }

    await reap();
    result ??= childExit.result;
    try {
      await drain({ final: true });
      await observeStderr();
    } catch (error) {
      state.streamReadFailed = true;
      addWarning(state, 'agy-stream-read-failed', error);
    }
    finalReceipt ||= receipt?.found() === true;
    const completedByProtocol = finalReceipt || successfulResult();
    const spawnError = result?.spawnError;
    return complete({
      exitCode: result?.code ?? null, cancelled: await cancelled(), stderrTail, completedByProtocol,
      ...(spawnError ? { spawnFailure: `The Antigravity CLI could not be started: ${String(spawnError.message ?? spawnError)}` } : {}),
    }, successfulResult() && completedByProtocol ? exitGrace.completed : state);
  } finally {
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
