import { isProcessAlive, killProcessCage } from './process-cage.mjs';
import { processStartTime } from './claude-caller-identity.mjs';

const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });

const turnPids = turn => [turn?.workerPid, turn?.codexPid, turn?.claudePid, turn?.agyPid];

async function liveTurnPids(pids, endedAt, reusedPids = []) {
  const ended = Date.parse(endedAt);
  const live = [];
  for (const pid of new Set(pids)) {
    if (reusedPids.includes(pid) || !isProcessAlive(pid)) continue;
    // A later process may have reused the PID from an old terminal file.
    const start = Number.isFinite(ended) && Date.now() > ended + 1000 && await processStartTime(pid);
    if (!start || Number((BigInt(start) - 116444736000000000n) / 10000n) <= ended + 1000) live.push(pid);
  }
  return live;
}

// All three workers can publish the terminal receipt before exiting their process cage.
export async function observeCliTurnExit(turn, request, reusedPids) {
  if (turn.state !== 'running' && (request.cageStopPending || (await liveTurnPids(turnPids(turn), turn.endedAt, reusedPids)).length)) {
    return { ...turn, state: 'running' };
  }
  return turn;
}

export function pendingCliStopId(value, task) {
  return task && Object.keys(value.requests).findLast(id =>
    value.requests[id].taskId === task.taskId && value.requests[id].cageStopPending);
}

export async function cancelCliRequest(value, task, { directory, readTurn, stopTurn, refresh, save, missingTurn, host,
  killCage = killProcessCage }) {
  const id = value.active ?? pendingCliStopId(value, task) ?? (task?.cancelRequested
    ? Object.keys(value.requests).findLast(key => value.requests[key].taskId === task.taskId) : undefined);
  if (!id) return { cancelRequested: true };
  const request = value.requests[id];
  if (!value.active && !request.cageStopPending && !request.terminal) return { cancelRequested: true };
  const dir = directory(id);
  const read = async () => {
    try { return await readTurn(dir); }
    catch (error) { if (error.code !== missingTurn) throw error; }
  };
  let turn = await read();
  const endedAt = turn ? turn.endedAt : request.cageStopObservedAt;
  const retained = request.cageStopPids ?? [];
  const pids = new Set([...retained, ...turnPids(turn)]);
  if (!value.active && !request.cageStopPending && !task.cancelPending && !(await liveTurnPids(pids, endedAt)).length) {
    return { cancelRequested: true };
  }
  let swept = false;
  const sweep = async targets => {
    for (const pid of targets.pids ?? []) pids.add(pid);
    let result;
    try { result = await killCage(targets); }
    catch (cause) { throw fail('turn-cage-unverified', `The ${host} process cage could not be reaped.`, { cause }); }
    for (const pid of result?.killed ?? []) pids.add(pid);
    if (result?.ok !== true) throw fail('turn-cage-unverified', `The ${host} process cage could not be reaped.`);
    swept = true;
    return result;
  };
  const stopped = result => result === true || (result?.stopped === true && result.ok !== false && !result.cleanupPending);
  let result;
  try {
    if (turn) {
      try { result = await stopTurn(dir, { killCage: sweep, ...(!value.active ? { expectedRequestId: id } : {}) }); }
      catch (error) {
        if (error.code !== missingTurn) throw error;
        turn = undefined;
      }
    }
    // With the receipts gone the runners cannot find the cage. Its request markers
    // remain valid; retained PIDs are evidence to check, never bare kill targets.
    if (!turn) {
      await sweep({ turnDir: dir, runId: id });
      result = true;
    }
    if (stopped(result)) {
      turn = await read();
      if (!swept && (!turn || result.state === null)) await sweep({ turnDir: dir, runId: id });
    }
  } catch (error) {
    if (!['preempt-cage-still-running', 'turn-cage-unverified'].includes(error.code)) throw error;
    result = { stopped: false, pids: error.pids, remaining: error.remaining, note: error.message };
  }
  const observedAt = turn ? turn.endedAt : endedAt;
  // A scoped sweep and the runner's identity check together release a reused PID.
  const reusedPids = swept && stopped(result) ? result?.reusedPids : undefined;
  const live = await liveTurnPids([...pids, ...turnPids(turn), ...Object.values(result?.pids ?? {}), ...(result?.remaining ?? [])], observedAt, reusedPids);
  if (!stopped(result) || live.length || turn?.state === 'running') {
    if (!request.cageStopPending || live.length !== retained.length || live.some((pid, i) => pid !== retained[i])) {
      request.cageStopPending = true;
      request.cageStopPids = live;
      request.cageStopObservedAt = observedAt ?? new Date().toISOString();
      save(value);
    }
    return { cancelRequested: false, cancelPending: true, stopped: false,
      reason: result?.note ?? `The ${host} process tree is still running.` };
  }
  delete request.cageStopPending;
  delete request.cageStopPids;
  delete request.cageStopObservedAt;
  if (value.active || !request.terminal) {
    value.active = id;
    await refresh(value, turn ?? { state: 'cancelled', requestId: id }, reusedPids);
  } else {
    save(value);
  }
  return { cancelRequested: true };
}
