// One detached Claude CLI turn. Started by startClaudeTurn, this process owns exactly one
// request directory: it spawns the CLI, folds the CLI's stream-json stdout into the
// normalized state file, and writes one terminal state before exiting. It is deliberately
// dumb about everything else — no MCP connection, no shared state, no network of its own —
// so the turn survives the caller, and killing the caller does not orphan a model call
// without a record.
//
// Lifecycle: state.json is written 'running' by startClaudeTurn before this worker exists,
// this worker refreshes it (heartbeat + messages) while the CLI runs, and rewrites it once
// as 'ended' / 'failed' / 'cancelled'. cancel.json is only evidence of a cancel when it says
// the whole tree was confirmed stopped, so a cancel that failed cannot make a live turn
// report itself cancelled later.
//
// Ownership: this process records its own pid as soon as it starts, in turn.json and in
// state.json, before it opens anything or spawns the CLI, so a caller that dies between the
// spawn and its own bookkeeping cannot leave a turn nobody names. It also stops the CLI tree as
// soon as system/init proves the turn cannot run as asked (wrong permission mode, no mode, a
// rejected callback server): that stop is a failure with the init reason, never a cancel, and
// it is only recorded after the tree is confirmed gone.
//
// Why file descriptors instead of pipes: the CLI's stdout is appended straight to
// stdout.stream.jsonl by the CLI itself, so the raw transcript survives a worker crash and
// nothing here needs a pipe that a confined sandbox could refuse to open.
import { compactSwitchLaunchRefusal, compactSwitchRefusal } from './compact-switch-managed.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { publicRouteSummary } from './cli-proxy.mjs';
import { cliTurnConfig, recheckCliProbeRoute, resolveCliLaunchRoute } from './config.mjs';
import { attachCurrentProcessToJobCage, killProcessCage } from './process-cage.mjs';
import { activeManagedRequestId, isCancelledRound } from './roster-store.mjs';
import { openTurnFinalReceipt, watchTurnLines } from './turn-final-receipt.mjs';
import { createWorkerExitGrace, createWorkerStdoutReader, finishWorkerExitGrace } from './worker-exit-grace.mjs';
import { watchWorkerExit } from './worker-exit-signal.mjs';
import {
  claudeLaunchEnvironment, probeClaudeHome,
  CANCEL_CONFIRM_MS, CLAUDE_TURN_FILES, CLAUDE_WORKER_ERROR_PREFIX, WORKER_HEARTBEAT_MS,
  applyClaudeLine, claudeInitError, claudePreSendError, claudeTurnOutcome, createClaudeTurnState, isClaudeStateFileBusy,
  mcpToolName, stopClaudeTree, writeJsonFile,
} from './claude-cli-runner.mjs';

import { canResumeClaudeSession, homeKey, isHomeReadinessError, noAvailableClaudeHome,
  selectClaudeHome, updateClaudeHomesState } from './claude-homes.mjs';
const POLL_MS = 120;
const STDERR_TAIL_BYTES = 4000;
const STATE_PUBLISH_RETRY_MS = 30000;
const CLAUDE_SESSION_HOME_LIMIT = 500;

async function archiveAttemptLog(filename, attempt) {
  const destination = filename + '.attempt-' + attempt;
  for (let retry = 0; ; retry++) {
    try { return await rename(filename, destination); }
    catch (error) {
      if (!isClaudeStateFileBusy(error) || retry === 4) throw error;
      await delay(20 * (retry + 1));
    }
  }
}

function claudeActivityContent(event) {
  if (event.isReplay === true || event.error || event.message?.error || !Array.isArray(event.message?.content)) return;
  return event.message.content;
}

function noteClaudeFinalReceipt(event, kind, receipt, reportTools) {
  if (!receipt) return;
  const content = claudeActivityContent(event);
  if (!content) return;
  for (const part of content) {
    if (kind === 'assistant' && part?.type === 'tool_use' && reportTools?.has(part.name)) {
      receipt.startTool(part.id, part.input);
    } else if (kind === 'user' && part?.type === 'tool_result') {
      receipt.finishTool(part.tool_use_id, part.is_error === true ? undefined : part.content);
    }
  }
}

async function readTextOptional(filename) {
  try { return await readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

async function readState(directory, turn) {
  try { return JSON.parse(await readFile(path.join(directory, CLAUDE_TURN_FILES.state), 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return createClaudeTurnState({ requestId: turn.requestId, sessionId: turn.sessionId,
      workspace: turn.workspace, mcpRequired: turn.mcpServer ?? null });
  }
}

/**
 * Run one turn to completion.
 * @param {string} directory The request's private directory.
 * @param {object} [deps] Test seams: spawn, sleep, pollMs, heartbeatMs, killTree, statePublishRetryMs.
 * @returns {Promise<{state: string, exitCode: number|null, error?: object}>}
 */
export async function runClaudeTurn(options = {}) {
  const { directory } = options;
  const original = JSON.parse(await readFile(path.join(directory, CLAUDE_TURN_FILES.turn), 'utf8'));
  const pool = original.claudeHomePool;
  if (!pool) return runClaudeAttempt(options, original, await readState(directory, original));

  const initial = await readState(directory, original);
  const attempted = new Set();
  const cancelRequested = async () => (await readJsonOptional(path.join(directory, CLAUDE_TURN_FILES.cancel)))?.requestId === original.requestId;
  let anySent = false;
  let finalState = initial;
  const publish = async () => publishTerminal(directory, finalState, options.statePublishRetryMs ?? STATE_PUBLISH_RETRY_MS);
  for (;;) {
    if (await cancelRequested()) {
      await finalize(directory, finalState, { cancelled: true, exitCode: null, capture: () => {} });
      return publish();
    }
    const selected = await updateClaudeHomesState(pool.statePath, state => {
      const home = selectClaudeHome(pool, state, attempted);
      if (home) {
        state.activeHome = home.claudeConfigDir;
        if (homeKey(home.claudeConfigDir) !== homeKey(pool.defaultHome)) state.hasSwitched = true;
      }
      return { home, sessionHomes: state.sessionHomes, unavailable: home ? undefined : noAvailableClaudeHome(pool, state) };
    });
    const { home } = selected;
    if (!home) {
      if (!attempted.size) {
        const { code, message } = selected.unavailable;
        await finalize(directory, initial, { stopError: { code, message, notSent: true }, exitCode: null, capture: () => {} });
      }
      return publish();
    }
    const retry = attempted.size > 0;
    const canResume = (original.resume || retry) && await canResumeClaudeSession(home.claudeConfigDir, original.sessionId,
      selected.sessionHomes, original.resume ? original.previousHome : undefined);
    const sessionId = (original.resume || retry) && !canResume ? randomUUID() : original.sessionId;
    const args = [...original.args];
    const sessionArg = args.indexOf(original.resume ? '--resume' : '--session-id');
    args.splice(sessionArg, 2, canResume ? '--resume' : '--session-id', sessionId);
    const turn = { ...original, callbackSessionId: original.sessionId, sessionId, resume: canResume, args, claudeConfigDir: home.claudeConfigDir,
      ...(retry && { compactSwitchFrom: undefined }) };
    const attemptStarted = Date.now();
    const state = structuredClone(initial);
    Object.assign(state, { sessionId, claudeConfigDir: home.claudeConfigDir });
    if (retry) {
      // Each reader starts at offset zero. Keep previous attempts for diagnostics.
      for (const filename of [CLAUDE_TURN_FILES.stdout, CLAUDE_TURN_FILES.stderr]) {
        const current = path.join(directory, filename);
        await archiveAttemptLog(current, attempted.size);
      }
    }
    attempted.add(homeKey(home.claudeConfigDir));
    let cleaned = false;
    let terminal;
    const outcome = await runClaudeAttempt(options, turn, state, home, snapshot => { terminal = snapshot; }, ok => { cleaned = ok; });
    if (!terminal) return outcome;
    finalState = terminal;
    const notSent = terminal.error?.notSent === true;
    anySent ||= !notSent && terminal.state !== 'cancelled';
    if (anySent && notSent) terminal.error = { ...terminal.error, notSent: false };
    const quota = terminal.error?.code === 'insufficient_quota';
    const authFailed = terminal.state === 'failed'
      && ['claude-cli-auth-required', 'claude-cli-auth-unsupported'].includes(terminal.error?.code);
    const unavailable = quota || authFailed || (notSent && isHomeReadinessError(terminal.error));
    const canRetry = unavailable && cleaned && !terminal.toolMayHaveSideEffects && !await cancelRequested();
    const next = await updateClaudeHomesState(pool.statePath, saved => {
      if (!notSent && terminal.sessionStarted && terminal.cliSessionId) {
        const sessions = Object.entries(saved.sessionHomes).filter(([id]) => id !== terminal.cliSessionId);
        sessions.push([terminal.cliSessionId, home.claudeConfigDir]);
        saved.sessionHomes = Object.fromEntries(sessions.slice(-CLAUDE_SESSION_HOME_LIMIT));
      }
      const key = homeKey(home.claudeConfigDir);
      const prior = saved.exhaustedHomes[key];
      if (terminal.state === 'ended' && prior?.exhaustedAt <= attemptStarted) delete saved.exhaustedHomes[key];
      if (unavailable) {
        const exhaustedAt = Date.now();
        saved.exhaustedHomes[key] = { code: terminal.error.code, exhaustedAt, cooldownUntil: exhaustedAt + pool.cooldownMs };
        const replacement = selectClaudeHome(pool, saved, attempted);
        if (replacement && homeKey(saved.activeHome) === homeKey(home.claudeConfigDir)) {
          saved.activeHome = replacement.claudeConfigDir;
          if (homeKey(replacement.claudeConfigDir) !== homeKey(pool.defaultHome)) saved.hasSwitched = true;
        }
        return replacement;
      }
    });
    if (!canRetry || !next) return publish();
  }
}

async function runClaudeAttempt({ directory, spawn: spawnImpl = spawn, sleep = delay,
  checkProxy,
  pollMs = POLL_MS, heartbeatMs = WORKER_HEARTBEAT_MS,
  killTree = stopClaudeTree,
  killCage = (spawnImpl === spawn && killTree === stopClaudeTree) ? killProcessCage : async () => ({ ok: true, killed: [] }),
  statePublishRetryMs = STATE_PUBLISH_RETRY_MS, env = process.env } = {}, turn, state, home, capture, recordCleanup) {
  let child;
  const cageOptions = () => ({
    pids: Number.isSafeInteger(child?.pid) && child.pid > 0 ? [child.pid] : [],
    turnDir: directory,
    runId: turn.requestId ?? turn.taskId ?? undefined,
    sessionId: turn.sessionId ?? undefined,
  });
  const finish = async (options, finalState = state) => {
    finalState.toolMayHaveSideEffects ||= state.toolMayHaveSideEffects;
    const outcome = await finalize(directory, finalState, { ...options, retryMs: statePublishRetryMs, capture });
    const cleanup = await killCage(cageOptions()).catch(() => undefined);
    recordCleanup?.(cleanup?.ok === true);
    return outcome;
  };
  // This process owns the turn from here on, so it records its own pid before anything else
  // runs: the caller normally writes the same pid right after spawning, but it can die in that
  // gap, and a request nobody names is a CLI tree nobody can stop.
  turn.workerPid = Number.isSafeInteger(process.pid) ? process.pid : (turn.workerPid ?? null);
  state.workerPid = turn.workerPid;
  state.heartbeatAt = new Date().toISOString();
  await writeJsonFile(directory, CLAUDE_TURN_FILES.turn, turn, { retryMs: statePublishRetryMs });
  await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state, { retryMs: statePublishRetryMs });

  const fileName = name => path.join(directory, name);
  const stdin = await open(fileName(CLAUDE_TURN_FILES.prompt), 'r');
  const stdout = await open(fileName(CLAUDE_TURN_FILES.stdout), 'a');
  const stderr = await open(fileName(CLAUDE_TURN_FILES.stderr), 'a');
  const responses = new Map();
  const exitGrace = createWorkerExitGrace();
  const finalGrace = createWorkerExitGrace();
  const receiptTurn = turn.callbackSessionId ? { ...turn, sessionId: turn.callbackSessionId } : turn;
  using receipt = await openTurnFinalReceipt(receiptTurn, 'claude-cli', {
    activeManagedRequestId, isCancelledRound,
    onReadError: () => addWarning(state, 'claude-final-receipt-read-failed', 'The managed final report inbox could not be read.'),
  });
  const reportTools = turn.mcpServer
    ? new Set([mcpToolName(turn.mcpServer, 'FAC_report')])
    : undefined;
  let nativeSessionId;
  const businessStarted = () => !turn.stagedControl || state.businessSubmitted;
  const drain = createWorkerStdoutReader(fileName(CLAUDE_TURN_FILES.stdout), {
    state, exitGrace,
    applyLine: watchTurnLines(applyClaudeLine, state,
      event => !nativeSessionId || !event.session_id || event.session_id === nativeSessionId,
      (event, kind) => {
        if (kind === 'system' && event.subtype === 'init') nativeSessionId ??= state.cliSessionId;
        if (businessStarted()) noteClaudeFinalReceipt(event, kind, receipt, reportTools);
      }),
    isTerminalResult: (kind, candidate) => kind === 'result' && (candidate.resultIsError
      || ((!turn.stagedControl || candidate.businessResultSeen === true)
        && claudeTurnOutcome({ state: candidate, exitCode: 0 }).state === 'ended')),
    onLine(line, kind) {
      if (turn.stagedControl && kind === 'other') {
        try { const event = JSON.parse(line); if (event.type === 'control_response') responses.set(event.response?.request_id, event.response); } catch {}
      }
    },
  });
  const closeAll = () => {
    child?.stdin?.destroy();
    return Promise.allSettled([stdin.close(), stdout.close(), stderr.close(), drain.close()]);
  };

  const blocked = await compactSwitchLaunchRefusal(turn, 'claude-cli');
  if (blocked) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, stopError: compactSwitchRefusal(blocked) });
  }
  const config = await cliTurnConfig(turn, env, 'claude-cli');
  let route;
  if (home) {
    // Repeat the official sign-in check in the worker. A cached credential
    // file alone cannot establish that this subscription is still signed in.
    try {
      const probed = await probeClaudeHome({ home, env, checkProxy, config, verifyPermissions: false,
        guard: { config, recheck: recheckCliProbeRoute }, findCli: () => ({ command: turn.command, prefixArgs: turn.prefixArgs }) });
      route = probed.route;
    } catch (error) {
      await closeAll();
      return finish({ exitCode: null, stopError: { code: error.code ?? 'claude-cli-probe-failed', message: error.message, notSent: true } });
    }
    if ((await readJsonOptional(fileName(CLAUDE_TURN_FILES.cancel)))?.requestId === turn.requestId) {
      await closeAll();
      return finish({ exitCode: null, cancelled: true });
    }
  } else route = await resolveCliLaunchRoute({ target: 'claude-cli', config, route: turn.route, env, checkProxy });
  state.route = publicRouteSummary(route);
  if (!route.ok) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false, stopError: {
      code: route.code ?? 'proxy-unavailable', notSent: true,
      message: route.error || 'Claude CLI proxy route is unavailable.',
    } });
  }
  const childEnv = claudeLaunchEnvironment(env, route, turn.claudeConfigDir ?? config?.claudeConfigDir, turn.reportConfig?.callerEnv, turn.callerEnv, turn.reportConfig?.env);
  childEnv.FUTUREAIDE_TURN_DIR = directory;
  childEnv.FUTUREAIDE_RUN_ID = String(turn.requestId || turn.taskId || '');
  receipt?.beforeLaunch();
  try {
    // The prompt arrives on stdin: `-p` with no positional prompt reads it from there.
    child = spawnImpl(turn.command, [...(turn.prefixArgs ?? []), ...(turn.args ?? []),
      ...(turn.stagedControl ? ['--input-format', 'stream-json', '--replay-user-messages'] : [])], {
      cwd: turn.workspace,
      env: childEnv,
      stdio: [turn.stagedControl ? 'pipe' : stdin.fd, stdout.fd, stderr.fd],
      windowsHide: true,
    });
  } catch (error) {
    await closeAll();
    return finish({ exitCode: null, cancelled: false,
      spawnFailure: 'The Claude CLI could not be started: ' + String(error?.message ?? error) });
  }
  // Registered immediately: a CLI that fails at once must not be missed while a file is written.
  using childExit = watchWorkerExit(child, sleep);
  if (turn.stagedControl) child.stdin.on('error', () => {});

  state.executionStartedAt = new Date().toISOString();
  state.pid = Number.isSafeInteger(child.pid) ? child.pid : null;
  state.phase = 'running';
  state.heartbeatAt = new Date().toISOString();
  // A reader can hold the destination open on Windows. Keep polling the CLI, and
  // publish the latest snapshot after it releases the file, including events read meanwhile.
  const saveRunningState = async () => {
    try {
      await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state);
      return true;
    } catch (error) {
      if (!isClaudeStateFileBusy(error)) throw error;
      return false;
    }
  };
  let pendingState = !await saveRunningState();

  let lastBeat = Date.now();
  let result;
  let initError;
  const cancelled = async () => {
    const marker = await readJsonOptional(fileName(CLAUDE_TURN_FILES.cancel));
    return marker?.stopped === true && marker.requestId === (turn.requestId ?? null);
  };
  const refreshFinal = () => {
    if (!exitGrace.completed && !finalGrace.completed && receipt?.found()) finalGrace.accept(true);
  };
  const remaining = () => Math.min(exitGrace.remainingMs, finalGrace.remainingMs);
  if (turn.stagedControl) {
    let seq = 0;
    const request = async subtype => {
      const id = `stage-${++seq}`;
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } }) + '\n');
      const until = performance.now() + 30000;
      for (;;) {
        const remaining = until - performance.now();
        await drain({ force: remaining <= 0 });
        const response = responses.get(id);
        if (response) {
          if (response.subtype !== 'success') throw new Error(`${subtype}: ${response.error ?? 'refused'}`);
          return response.response ?? {};
        }
        if (remaining <= 0) break;
        const stepWait = Math.min(pollMs, Math.max(1, remaining));
        const exited = await childExit.wait(stepWait);
        if (exited) { result = exited; throw new Error(`${subtype}: CLI exited`); }
      }
      throw new Error(`${subtype}: timed out`);
    };
    try {
      await request('initialize');
      const catalog = await request('list_models');
      const settings = await request('get_settings');
      const applied = settings.applied;
      const row = catalog.models?.find(item => !item.disabled && item.resolvedModel === applied?.model);
      if (!row || (!Array.isArray(row.supportedEffortLevels) && row.supportsEffort !== false) || !applied?.model
          || (turn.selectedModel && applied.model !== turn.selectedModel)
          || (turn.selectedEffort && !applied.effort)
          || (applied.effort && !row.supportedEffortLevels?.includes(applied.effort))) {
        throw new Error('CLI did not confirm the selected model, supported efforts and applied effort');
      }
      state.capabilities = { model: row.resolvedModel, supportedEffortLevels: row.supportedEffortLevels ?? [] };
      state.applied = applied;
      if (turn.selectedEffort && applied.effort !== turn.selectedEffort) {
        state.effortAdjustment = { requested: turn.selectedEffort, actual: applied.effort ?? null,
          reason: 'Claude reported a different applied effort after its settings and policy were applied.' };
      }
      state.model = applied.model;
      state.actualEffort = applied.effort ?? null;
      state.inputUuid = turn.inputUuid;
      await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state, { retryMs: statePublishRetryMs });
      const prompt = await readFile(fileName(CLAUDE_TURN_FILES.prompt), 'utf8');
      child.stdin.end(JSON.stringify({ type: 'user', uuid: turn.inputUuid, message: { role: 'user', content: prompt },
        parent_tool_use_id: null, session_id: state.cliSessionId ?? turn.sessionId }) + '\n');
      state.businessSubmitted = true;
    } catch (error) {
      initError = { code: 'claude-capabilities-unconfirmed', message: String(error.message ?? error), notSent: true };
    }
  }
  for (;;) {
    if (initError) break;
    try { if (await drain()) pendingState = true; }
    catch (error) { addWarning(state, 'claude-stream-read-failed', error); }
    // The first system/init already says whether this CLI may keep running: a permission mode
    // other than the auto mode that was asked for, no mode at all, or a rejected callback server
    // means the turn is wrong, and the model must not keep acting under it. The check is the
    // runner's, so the reason that stops the CLI is the same one the turn ends with.
    if (!exitGrace.completed && state.sessionStarted) initError = claudeInitError(state);
    if (initError) break;
    const now = Date.now();
    refreshFinal();
    if (remaining() <= 0) {
      result = childExit.result;
      if (result) break;
      const outcome = await finishWorkerExitGrace({
        child, killCage, cageOptions, closeAll,
        publish: async () => {
          const stopped = await cancelled();
          const snapshot = exitGrace.completed || state;
          snapshot.toolMayHaveSideEffects ||= state.toolMayHaveSideEffects;
          return finalize(directory, snapshot,
            { exitCode: null, cancelled: stopped, completedByProtocol: Boolean(finalGrace.completed || (exitGrace.completed && !exitGrace.completed.resultIsError)), retryMs: 0, capture });
        },
      });
      recordCleanup?.(true);
      return outcome;
    }
    if (now - lastBeat >= heartbeatMs) {
      lastBeat = now;
      state.heartbeatAt = new Date(now).toISOString();
      pendingState = true;
    }
    if (pendingState) pendingState = !await saveRunningState();
    const stepWait = Math.min(pollMs, 2 ** 31 - 1, Math.max(1, remaining()));
    result = await childExit.wait(stepWait);
    if (result) break;
  }

  if (initError) {
    // Stop the whole tree now and wait for it. The turn ends failed with that init error, not as
    // a user cancel. If the stop cannot be confirmed nothing terminal is written: the turn stays
    // open with its pids recorded, so a cancel can still stop the tree instead of reporting a
    // turn that never ended.
    try { await killTree(child.pid); } catch { /* the confirmation below decides */ }
    result = await childExit.wait(CANCEL_CONFIRM_MS);
    if (!result) {
      addWarning(state, 'claude-cli-stop-unconfirmed',
        'The Claude CLI did not stop after system/init reported ' + initError.code + '; the turn stays open so a cancel can stop this tree.');
      state.heartbeatAt = new Date().toISOString();
      await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state, { retryMs: statePublishRetryMs });
      await closeAll();
      return { state: 'running', exitCode: null, error: initError };
    }
  }

  // The CLI may flush its final result line just before it dies, and that line may have no
  // trailing newline: drain everything that is left before deciding the outcome.
  try { await drain({ final: true }); }
  catch (error) { addWarning(state, 'claude-stream-read-failed', error); }
  if (!initError) refreshFinal();
  await closeAll();

  if (result.spawnError && !exitGrace.completed) {
    return await finish({ exitCode: null, cancelled: false,
      spawnFailure: 'The Claude CLI could not be started: ' + String(result.spawnError.message ?? result.spawnError) });
  }
  const stderrTail = (await readTextOptional(fileName(CLAUDE_TURN_FILES.stderr))).slice(-STDERR_TAIL_BYTES);
  if (turn.stagedControl && !state.businessSubmitted && initError?.notSent) initError = claudePreSendError(state, stderrTail, initError);
  const stopped = await cancelled();
  const exitedQuota = result.code && claudeTurnOutcome({ state, exitCode: result.code, stderrTail }).error?.code === 'insufficient_quota';
  const completed = !stopped && !initError && Boolean(finalGrace.completed
    || (exitGrace.completed && !exitGrace.completed.resultIsError && !exitedQuota));
  const finalState = stopped || initError ? state : exitGrace.completed || state;
  return await finish({ exitCode: result.code ?? null,
    cancelled: stopped, completedByProtocol: completed, stderrTail, stopError: initError }, finalState);
}

async function readJsonOptional(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function addWarning(state, code, error) {
  state.warnings = [...(state.warnings ?? []), { code, message: String(error?.message ?? error).slice(0, 400) }];
}

async function finalize(directory, state, { exitCode, cancelled, stderrTail = '', spawnFailure, stopError, completedByProtocol, retryMs, capture }) {
  const outcome = cancelled ? { state: 'cancelled' } : completedByProtocol ? { state: 'ended' } : spawnFailure
    ? { state: 'failed', error: { code: 'claude-cli-spawn-failed',
      message: spawnFailure.slice(0, 700) + ' The turn never reached the model.' } }
    // The worker stopped this CLI itself because system/init had already proved the turn could
    // not run as asked, so the turn keeps that reason instead of the exit code of the stop.
    : stopError ? { state: 'failed', error: stopError }
      : claudeTurnOutcome({ state, exitCode, cancelled, stderrTail });
  const now = new Date().toISOString();
  if (state.usage && (!Number.isFinite(state.usage.durationSec) || state.usage.durationSec <= 0) && state.startedAt) {
    const elapsed = (Date.parse(now) - Date.parse(state.startedAt)) / 1000;
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      state.usage = { ...state.usage, durationSec: Math.round(elapsed * 100) / 100 };
    }
  }
  Object.assign(state, {
    state: outcome.state, phase: 'exited', waitingInFlight: false, inFlightWaits: [],
    exitCode, updatedAt: now, heartbeatAt: now,
    endedAt: state.endedAt ?? now, error: outcome.error ?? null,
  });
  if (capture) {
    capture(state);
    return { state: state.state, exitCode: state.exitCode, ...(state.error && { error: state.error }) };
  }
  return publishTerminal(directory, state, retryMs);
}

async function publishTerminal(directory, state, retryMs) {
  try {
    await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state, { retryMs });
  } catch (error) {
    if (!isClaudeStateFileBusy(error)) throw error;
    // The CLI has exited, so the outcome can live in a separate file while the
    // running snapshot is still locked.
    await writeJsonFile(directory, CLAUDE_TURN_FILES.terminal, state);
  }
  return { state: state.state, exitCode: state.exitCode, ...(state.error && { error: state.error }) };
}

function workerArguments(argv) {
  const args = new Map();
  for (let index = 2; index < argv.length; index += 2) {
    const key = String(argv[index]).replace(/^--/, '');
    if (argv[index + 1] === undefined) continue;
    args.set(key, argv[index + 1]);
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await attachCurrentProcessToJobCage().catch(() => undefined);
  const args = workerArguments(process.argv);
  const directory = args.get('turn');
  if (!directory) {
    console.error(CLAUDE_WORKER_ERROR_PREFIX + '--turn <directory> is required.');
    process.exit(2);
  }
  try {
    await runClaudeTurn({ directory });
    process.exit(0);
  } catch (error) {
    await killProcessCage({ pids: [], turnDir: directory }).catch(() => undefined);
    // The worker may lose access to state.json and its launcher discards stderr.
    const diagnostic = CLAUDE_WORKER_ERROR_PREFIX + (error?.message ?? error);
    await appendFile(path.join(directory, CLAUDE_TURN_FILES.workerStderr), diagnostic + '\n', { mode: 0o600 })
      .catch(() => undefined);
    console.error(diagnostic);
    process.exit(1);
  }
}
