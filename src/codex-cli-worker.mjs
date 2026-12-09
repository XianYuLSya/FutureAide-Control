// Detached single-turn worker for Codex CLI (`codex exec --json`).
//
// Owns one private turn directory:
//   1. Claims workerPid in turn.json and state.json.
//   2. Enforces fail-closed proxy reachability BEFORE spawning codex.exe.
//   3. Spawns codex.exe with the configured proxy environment, piping prompt.txt on stdin.
//   4. Folds JSONL events into state.json atomically with heartbeat, and writes terminal
//      state (or terminal.json if Windows keeps state.json locked) on exit.
import { compactSwitchLaunchRefusal, compactSwitchRefusal } from './compact-switch-managed.mjs';
import { spawn } from 'node:child_process';
import { open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { classifyCliFailure, clearCliAttemptLogs, createTransientRetry, TRANSIENT_RESUME_PROMPT } from './cli-transient-retry.mjs';
import { killProcessCage } from './process-cage.mjs';
import { activeManagedRequestId, isCancelledRound } from './roster-store.mjs';
import { openTurnFinalReceipt, watchTurnLines } from './turn-final-receipt.mjs';
import { confirmTurnCage, createWorkerExitGrace, createWorkerStdoutReader, finishWorkerExitGrace } from './worker-exit-grace.mjs';
import { watchWorkerExit } from './worker-exit-signal.mjs';
import {
  CODEX_TURN_FILES,
  CODEX_WORKER_ERROR_PREFIX,
  WORKER_HEARTBEAT_MS,
  applyCodexLine,
  buildCodexCliArgs,
  carryCodexAttemptHistory,
  codexLaunchEnvironment,
  canResumeCodexThread,
  codexCallbackPrompt,
  resolveCodexTurnRoute,
  codexStateDiagnostic,
  codexTurnOutcome,
  createCodexTurnState,
  isCodexStateFileBusy,
  readTurnRecord,
  runDetachedCodexTurn,
  writeJsonFile,
} from './codex-cli-runner.mjs';

const POLL_MS = 120;
const STATE_PUBLISH_RETRY_MS = 30000;

function noteCodexFinalReceipt(event, receipt, reportServer) {
  if (!receipt || !reportServer) return;
  const item = event.item ?? event;
  if (item.type !== 'mcp_tool_call' || item.server !== reportServer || item.tool !== 'FAC_report') return;
  if (event.type === 'item.started') receipt.startTool(item.id, item.arguments);
  if (event.type === 'item.completed') {
    const accepted = !item.error && (item.status === undefined || item.status === 'completed') && !item.result?.isError;
    receipt.finishTool(item.id, accepted ? item.result?.content : undefined);
  }
}

async function readTextOptional(filename) {
  try { return await readFile(filename, 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return ''; throw error; }
}

async function readJsonOptional(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error; }
}

async function readInitialState(directory, turn) {
  const state = await readTurnRecord(directory, CODEX_TURN_FILES.state);
  if (state === undefined) {
    return createCodexTurnState({
      requestId: turn.requestId,
      agentId: turn.agentId,
      taskId: turn.taskId,
      sessionId: turn.sessionId,
      threadId: turn.threadId,
      workspace: turn.workspace,
      message: turn.rawMessage ?? turn.prompt,
      requestedModel: turn.model,
      requestedEffort: turn.effort,
      route: turn.route,
    });
  }
  if (!Object.hasOwn(turn, 'requestId') || state.requestId !== turn.requestId) {
    throw Object.assign(new Error('The Codex state belongs to another turn.'), { code: 'codex-turn-mismatch' });
  }
  return state;
}

function addWarning(state, code, error) {
  state.warnings = [
    ...(state.warnings ?? []),
    { code, message: codexStateDiagnostic(error?.message ?? error, state).slice(0, 400), time: new Date().toISOString() },
  ];
}

function finalize(state, { exitCode, cancelled, stderrTail = '', spawnFailure, preflightError, completedByProtocol }) {
  if (spawnFailure) spawnFailure = codexStateDiagnostic(spawnFailure, state);
  const outcome = cancelled ? { state: 'cancelled' } : completedByProtocol ? { state: 'ended' } : preflightError
    ? { state: 'failed', error: preflightError }
    : spawnFailure
      ? { state: 'failed', error: { code: 'codex-cli-spawn-failed', message: `${spawnFailure.slice(0, 700)} The turn never reached the model.` } }
      : codexTurnOutcome({ state, exitCode, cancelled, stderrTail });
  const now = new Date().toISOString();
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

export async function runCodexTurn(options = {}) {
  const { directory, home, heartbeatMs = WORKER_HEARTBEAT_MS, statePublishRetryMs = STATE_PUBLISH_RETRY_MS } = options;
  let turn = await readTurnRecord(directory, CODEX_TURN_FILES.turn, { required: true });
  let state = await readInitialState(directory, turn);
  const retry = createTransientRetry(turn, { ...options, initialRetryCount: turn.retryCount });
  let retryHome;
  let launched = false;
  let sent = false;
  using receipt = await openTurnFinalReceipt(turn, 'codex-cli', {
    activeManagedRequestId, isCancelledRound,
    onReadError: () => addWarning(state, 'codex-final-receipt-read-failed', 'The managed final report inbox could not be read.'),
  });
  const isCancelled = async () => {
    const marker = await readTurnRecord(directory, CODEX_TURN_FILES.cancel);
    return marker != null && marker.requestId === (turn.requestId ?? null);
  };
  const save = async (snapshot, retryMs) => {
    try { await writeJsonFile(directory, CODEX_TURN_FILES.state, snapshot, { retryMs }); }
    catch (error) {
      if (!isCodexStateFileBusy(error)) throw error;
      if (snapshot.phase === 'exited') await writeJsonFile(directory, CODEX_TURN_FILES.terminal, snapshot);
    }
  };
  const publish = async snapshot => {
    if (!turn.codexHomePool && sent && snapshot.error?.notSent) {
      snapshot.error = { ...snapshot.error, notSent: false };
    }
    await save(snapshot, statePublishRetryMs);
    return { state: snapshot.state, exitCode: snapshot.exitCode, ...(snapshot.error && { error: snapshot.error }) };
  };
  const stop = async snapshot => {
    const cancelled = await isCancelled();
    if (cancelled || receipt?.found()) {
      snapshot.endedAt = null;
      return finalize(snapshot, { exitCode: cancelled ? null : snapshot.exitCode,
        cancelled, completedByProtocol: !cancelled });
    }
  };
  const beforeLaunch = async codexHome => {
    if (retryHome && path.relative(retryHome, codexHome)) return {
      code: 'codex-cli-retry-home-changed', message: 'The Codex Home changed before the transient retry.', notSent: true,
    };
    if (!launched) {
      receipt?.beforeLaunch();
      launched = true;
    }
  };
  for (;;) {
    const stopped = await stop(state);
    if (stopped) return publish(stopped);
    const attempt = await runCodexAttempt(options, turn, state, receipt, beforeLaunch, () => stop(state), publish);
    if (attempt.published) return attempt.published;
    const { snapshot, codexHome, cleaned, transient } = attempt;
    sent ||= Boolean(snapshot.executionStartedAt);
    if (snapshot.state === 'failed') await stop(snapshot);
    if (snapshot.state !== 'failed' || !cleaned || !transient || snapshot.callbackInvoked
        || snapshot.streamReadFailed || retry.count >= retry.maxRetries) return publish(snapshot);

    const resumeOnly = snapshot.toolMayHaveSideEffects || turn.resumeOnly;
    const threadId = resumeOnly ? (snapshot.observedThreadId ?? (turn.resume ? turn.threadId : null))
      : turn.resume ? turn.threadId : null;
    if (resumeOnly && (!threadId || (turn.resumeOnly && threadId !== turn.threadId)
        || !await canResumeCodexThread(codexHome, threadId))) return publish(snapshot);

    const waiting = await carryCodexAttemptHistory(directory, turn, { ...snapshot }, snapshot);
    const waited = await retry.wait({ state: waiting, isCancelled, shouldStop: () => receipt?.found(),
      heartbeatMs, writeState: next => save(next, 0) });
    snapshot.retryCount = retry.count;
    if (await stop(snapshot) || !waited) return publish(snapshot);

    retryHome = codexHome;
    const resume = Boolean(threadId);
    turn = { ...turn, threadId, resume, resumeOnly, retryCount: retry.count, compactSwitchFrom: undefined,
      prompt: resumeOnly ? TRANSIENT_RESUME_PROMPT : turn.prompt };
    turn.args = buildCodexCliArgs({ ...turn, serviceTier: turn.serviceTier ?? false, turnDir: directory, codexHome });
    state = await carryCodexAttemptHistory(directory, turn, createCodexTurnState({
      ...turn, message: turn.rawMessage, requestedModel: turn.model, requestedEffort: turn.effort,
    }), waiting);
    Object.assign(state, { startedAt: snapshot.startedAt, retryCount: retry.count, resumeOnly });
    await clearCliAttemptLogs(directory, CODEX_TURN_FILES);
  }
}

async function runCodexAttempt({
  directory,
  spawn: spawnImpl = spawn,
  checkProxy,
  killCage = spawnImpl === spawn ? killProcessCage : async () => ({ ok: true, killed: [] }),
  sleep = delay,
  pollMs = POLL_MS,
  heartbeatMs = WORKER_HEARTBEAT_MS,
  statePublishRetryMs = STATE_PUBLISH_RETRY_MS,
  env = process.env,
  home,
  onLaunch,
} = {}, turn, state, receipt, beforeLaunch, stopBeforeSpawn, publish) {
  let child;
  let codexHome;
  const cageOptions = () => ({
    pids: Number.isSafeInteger(child?.pid) && child.pid > 0 ? [child.pid] : [],
    turnDir: directory,
    runId: turn.requestId ?? turn.taskId ?? undefined,
    sessionId: turn.sessionId ?? undefined,
  });
  const complete = (options, snapshot) => {
    snapshot.toolMayHaveSideEffects ||= state.toolMayHaveSideEffects;
    snapshot.callbackInvoked ||= state.callbackInvoked;
    snapshot.streamReadFailed ||= state.streamReadFailed;
    const stderr = options.stderrTail;
    finalize(snapshot, options);
    const kind = classifyCliFailure(stderr);
    const transient = !options.preflightError && !options.spawnFailure && !snapshot.failureAuth && !snapshot.transientRetrySuppressed
      && (snapshot.terminalFailureKind ? snapshot.terminalFailureKind === 'transient' && (!kind || kind === 'transient')
        : !state.deterministicFailure && (kind === 'transient' || (!kind && state.transientFailure)))
      && ['codex-cli-turn-failed', 'codex-cli-exit-nonzero', 'codex-cli-no-events'].includes(snapshot.error?.code);
    return { snapshot, codexHome, cleaned: true, transient };
  };
  const finish = async (options, snapshot = state) => {
    const result = complete(options, snapshot);
    result.cleaned = (await killCage(cageOptions()).catch(() => undefined))?.ok === true;
    return result;
  };

  turn.workerPid = Number.isSafeInteger(process.pid) ? process.pid : (turn.workerPid ?? null);
  state.workerPid = turn.workerPid;
  state.heartbeatAt = new Date().toISOString();
  await writeJsonFile(directory, CODEX_TURN_FILES.turn, turn, { retryMs: statePublishRetryMs });
  await writeJsonFile(directory, CODEX_TURN_FILES.state, state, { retryMs: statePublishRetryMs });

  const promptFile = path.join(directory, CODEX_TURN_FILES.prompt);
  await writeFile(promptFile, String(turn.prompt ?? ''), 'utf8');

  let args = Array.isArray(turn.args) && turn.args.length
    ? turn.args.map(String)
    : buildCodexCliArgs({
      workspace: turn.workspace,
      threadId: turn.threadId,
      resume: turn.resume === true,
      model: turn.model,
      effort: turn.effort,
      reportConfig: turn.reportConfig,
      turnDir: directory,
    });

  const stdin = await open(promptFile, 'r');
  const stdout = await open(path.join(directory, CODEX_TURN_FILES.stdout), 'a');
  const stderr = await open(path.join(directory, CODEX_TURN_FILES.stderr), 'a');
  const exitGrace = createWorkerExitGrace();
  const finalGrace = createWorkerExitGrace();
  let threadId = turn.threadId;
  let nativeTurnId;
  const drain = createWorkerStdoutReader(path.join(directory, CODEX_TURN_FILES.stdout), {
    state, exitGrace,
    applyLine: watchTurnLines(applyCodexLine, state,
      event => (!threadId || !event.thread_id || event.thread_id === threadId)
        && (!nativeTurnId || !event.turn_id || event.turn_id === nativeTurnId),
      (event, kind) => {
        if (kind === 'init') threadId ??= state.observedThreadId;
        if (kind === 'turn_started') nativeTurnId ??= event.turn_id;
        if (kind === 'tool' || kind === 'item') noteCodexFinalReceipt(event, receipt, turn.reportConfig?.serverName);
      }),
    isTerminalResult: (kind, candidate) => (kind === 'result' && candidate.turnCompleted) || (kind === 'error' && candidate.turnFailed),
  });
  const closeAll = () => Promise.allSettled([stdin.close(), stdout.close(), stderr.close(), drain.close()]);

  const blocked = await compactSwitchLaunchRefusal(turn, 'codex-cli');
  if (blocked) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, preflightError: compactSwitchRefusal(blocked) });
  }
  const route = await resolveCodexTurnRoute(turn, { env, checkProxy, home });
  state.route = { ...route };
  if (!route.ok) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, preflightError: {
      code: route.code ?? 'proxy-unavailable', notSent: true,
      message: route.error || 'codex.exe proxy route is unavailable.',
    } });
  }
  const childEnv = {
    ...codexLaunchEnvironment({ ...turn, route }, env, directory),
    FUTUREAIDE_TURN_DIR: directory,
    FUTUREAIDE_RUN_ID: String(turn.requestId || turn.taskId || ''),
  };
  const cwd = turn.workspace || directory;
  const preparedHome = turn.preparedCodexHome ?? turn.route?.codexHome;
  if (!home && preparedHome && path.relative(preparedHome, childEnv.CODEX_HOME)) {
    if (!turn.retryCount && turn.resume && turn.threadId && !await canResumeCodexThread(childEnv.CODEX_HOME, turn.threadId)) {
      turn.resume = false;
      turn.threadId = null;
      threadId = null;
      state.threadId = null;
      turn.prompt = codexCallbackPrompt({ serverName: turn.reportConfig?.serverName, name: turn.name,
        message: turn.rawMessage, isResume: false, prompt: turn.presetPrompt });
      await writeFile(promptFile, turn.prompt, 'utf8');
    }
    args = buildCodexCliArgs({ ...turn, turnDir: directory, codexHome: childEnv.CODEX_HOME });
  }
  codexHome = childEnv.CODEX_HOME;
  const launchError = await beforeLaunch(codexHome);
  const stoppedBeforeSpawn = await stopBeforeSpawn();
  if (launchError || stoppedBeforeSpawn) {
    await closeAll();
    if (stoppedBeforeSpawn) return { snapshot: stoppedBeforeSpawn };
    return finish({ exitCode: null, preflightError: launchError });
  }
  try {
    child = spawnImpl(turn.command, [...(turn.prefixArgs ?? []), ...args], {
      cwd,
      env: childEnv,
      stdio: [stdin.fd, stdout.fd, stderr.fd],
      windowsHide: true,
    });
  } catch (error) {
    await closeAll();
    return finish({
      exitCode: null,
      cancelled: false,
      spawnFailure: `The Codex CLI could not be started: ${String(error?.message ?? error)}`,
    });
  }

  using childExit = watchWorkerExit(child, sleep);
  onLaunch?.(codexHome);

  state.executionStartedAt = new Date().toISOString();
  state.pid = Number.isSafeInteger(child.pid) ? child.pid : null;
  state.phase = 'running';
  state.heartbeatAt = new Date().toISOString();

  const saveRunningState = async () => {
    try {
      await writeJsonFile(directory, CODEX_TURN_FILES.state, state);
      return true;
    } catch (error) {
      if (!isCodexStateFileBusy(error)) throw error;
      return false;
    }
  };
  let pendingState = !(await saveRunningState());

  let lastBeat = Date.now();
  let result;
  const cancelled = async () => {
    const marker = await readJsonOptional(path.join(directory, CODEX_TURN_FILES.cancel));
    return marker?.stopped === true && marker.requestId === (turn.requestId ?? null);
  };
  const refreshFinal = () => {
    if (!successfulResult() && !finalGrace.completed && receipt?.found()) finalGrace.accept(true);
  };
  const successfulResult = () => exitGrace.completed?.turnCompleted && !exitGrace.completed.turnFailed;
  const remaining = () => Math.min(exitGrace.remainingMs, finalGrace.remainingMs);
  for (;;) {
    try {
      if (await drain()) pendingState = true;
    } catch (error) {
      state.streamReadFailed = true;
      addWarning(state, 'codex-stream-read-failed', error);
    }
    const now = Date.now();
    refreshFinal();
    if (remaining() <= 0) {
      result = childExit.result;
      if (result) break;
      const stopped = await cancelled();
      if (stopped || finalGrace.completed || successfulResult()) {
        const { snapshot } = complete({ exitCode: null, cancelled: stopped, completedByProtocol: !stopped },
          !stopped && successfulResult() ? exitGrace.completed : state);
        const published = await finishWorkerExitGrace({ child, killCage, cageOptions, closeAll,
          publish: () => publish(snapshot) });
        return { published };
      }
      const cleaned = await confirmTurnCage(killCage, cageOptions());
      await closeAll();
      const stderrTail = await readTextOptional(path.join(directory, CODEX_TURN_FILES.stderr));
      return { ...complete({ exitCode: null, stderrTail }, state), cleaned };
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

  try { await drain({ final: true }); }
  catch (error) { state.streamReadFailed = true; addWarning(state, 'codex-stream-read-failed', error); }
  refreshFinal();
  await closeAll();

  if (result.spawnError && !exitGrace.completed) {
    return await finish({
      exitCode: null,
      cancelled: false,
      spawnFailure: `The Codex CLI could not be started: ${String(result.spawnError.message ?? result.spawnError)}`,
    });
  }
  const stderrTail = await readTextOptional(path.join(directory, CODEX_TURN_FILES.stderr));
  const stopped = await cancelled();
  return await finish({
    exitCode: result.code ?? null,
    cancelled: stopped,
    completedByProtocol: !stopped && Boolean(finalGrace.completed || successfulResult()),
    stderrTail,
  }, !stopped && successfulResult() ? exitGrace.completed : state);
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
  const args = parseWorkerArgs(process.argv);
  const directory = args.get('turn');
  if (!directory) {
    console.error(CODEX_WORKER_ERROR_PREFIX + '--turn <directory> is required.');
    process.exit(2);
  }
  await runDetachedCodexTurn(directory, runCodexTurn);
}
