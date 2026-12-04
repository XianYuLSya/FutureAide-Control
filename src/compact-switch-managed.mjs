import { constants, existsSync, statSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { COMPACT_SWITCH_LIMIT, RosterStore } from './roster-store.mjs';

export const COMPACT_SWITCH_SERVER = 'compact-switch';
export const COMPACT_SWITCH_TOOLS = ['compact_switch_status', 'compact_switch_compact'];
const requestFile = 'compact-switch-request.json';
const maxRequestBytes = 256 * 1024;
const bindingFields = ['target', 'agentId', 'taskId', 'runId', 'sessionId'];

export function managedCompactSwitchServer(config, callerEnv, directory, env = process.env) {
  if (callerEnv?.FUTUREAIDE_MANAGED_CLI !== '1' || !callerEnv.FUTUREAIDE_PARENT_REQUEST_ID
      || !callerEnv.FUTUREAIDE_SESSION_ID) return undefined;
  const entry = config?.compactSwitchMcpEntry ?? env.COMPACT_SWITCH_MCP_ENTRY
    ?? path.join(env.USERPROFILE || env.HOME || homedir(), '.gemini', 'config', 'plugins',
      COMPACT_SWITCH_SERVER, 'src', 'mcp-server.mjs');
  if (!path.isAbsolute(entry) || !statSync(entry, { throwIfNoEntry: false })?.isFile()) return undefined;
  const { FUTUREAIDE_MANAGED_TARGET, FUTUREAIDE_PARENT_AGENT_ID, FUTUREAIDE_PARENT_TASK_ID,
    FUTUREAIDE_PARENT_REQUEST_ID, FUTUREAIDE_SESSION_ID } = callerEnv;
  return {
    command: process.execPath, args: [entry],
    env: {
      FUTUREAIDE_MANAGED_CLI: '1',
      FUTUREAIDE_MANAGED_TARGET,
      FUTUREAIDE_PARENT_AGENT_ID,
      FUTUREAIDE_PARENT_TASK_ID,
      FUTUREAIDE_PARENT_REQUEST_ID,
      FUTUREAIDE_SESSION_ID,
      FUTUREAIDE_TURN_DIR: directory,
      FUTUREAIDE_RUN_ID: FUTUREAIDE_PARENT_REQUEST_ID,
    },
  };
}

export function compactSwitchBinding(callerEnv, target) {
  return {
    target,
    agentId: callerEnv?.FUTUREAIDE_PARENT_AGENT_ID,
    taskId: callerEnv?.FUTUREAIDE_PARENT_TASK_ID,
    runId: callerEnv?.FUTUREAIDE_PARENT_REQUEST_ID,
    sessionId: callerEnv?.FUTUREAIDE_SESSION_ID,
  };
}

function sameBinding(request, expected, nativeSessionId) {
  return bindingFields.every(key => typeof expected[key] === 'string' && expected[key]
    && (request[key] === expected[key] || (key === 'sessionId' && request[key] === nativeSessionId && Boolean(nativeSessionId))));
}

export async function readCompactSwitchRequest(directory, expected, nativeSessionId) {
  const filename = path.join(directory, requestFile);
  let file;
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.nlink !== 1 || info.size > maxRequestBytes) return;
    if (path.relative(directory, await realpath(directory))) return;
    file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await file.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile()) return;
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length);
    if (bytesRead !== info.size) return;
    const request = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    if (!request || (request.version !== undefined && request.version !== 1)
        || typeof request.ticket !== 'string' || !request.ticket.trim()
        || request.ticket.length > 256 || !sameBinding(request, expected, nativeSessionId)) return;
    // The native session alias is for older writers. Only the bound request contributes context.
    const { goal, keep, roleCard } = request.recovery ?? {};
    return { ticket: request.ticket, recovery: {
      ...(typeof goal === 'string' ? { goal } : {}),
      ...(typeof keep === 'string' ? { keep } : {}),
      ...(typeof roleCard === 'string' ? { roleCard } : {}),
    } };
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error?.code)) return;
    throw error;
  } finally {
    await file?.close();
  }
}

export async function readEndedCompactSwitch({ record, value, runId, directory, refresh, readTurn, nativeSessionKey }) {
  if (!existsSync(path.join(directory, requestFile))) return;
  if (value.active === runId) await refresh(value);
  const request = value.requests[runId];
  if (!record.sessionId || value.active || Object.keys(value.requests).at(-1) !== runId
      || !request?.terminal || request.status !== 'accepted' || request.taskId !== record.task?.taskId
      || request.terminal.completionReason?.kind === 'cancelled') return;
  const native = await readTurn(directory);
  if (native.requestId !== runId || !['ended', 'failed'].includes(native.state) || native.notSent) return;
  const ticket = await readCompactSwitchRequest(directory, {
    target: record.target, agentId: record.agentId, taskId: record.task.taskId, runId, sessionId: record.sessionId,
  }, native[nativeSessionKey]);
  if (ticket) return { ...ticket, endSeq: request.terminal.endSeq };
}

export function compactSwitchPrompt(record, recovery, prior) {
  const goal = recovery.goal || prior?.goal || record.task.message;
  const keep = recovery.keep ?? prior?.keep ?? '';
  const roleCard = recovery.roleCard || prior?.roleCard || record.role || '';
  return {
    recovery: { goal, keep, roleCard },
    message: [
      'Resume the same FutureAide task in this fresh session. Continue from the current worktree and submit the final report to your parent when finished.',
      'Task goal:\n' + goal,
      'Verbatim carryover:\n' + keep,
      'Bound role card:\n' + roleCard,
    ].join('\n\n'),
  };
}

// Called by the detached worker after preparation, immediately before it spawns the CLI.
export async function compactSwitchLaunchRefusal(turn, target) {
  if (!turn.compactSwitchFrom) return undefined;
  const caller = turn.callerEnv ?? turn.reportConfig?.callerEnv;
  if (caller?.FUTUREAIDE_MANAGED_CLI !== '1' || !path.isAbsolute(caller.FUTUREAIDE_ROSTER_PATH ?? '')
      || caller.FUTUREAIDE_PARENT_REQUEST_ID !== turn.requestId) return 'round-finished';
  const store = new RosterStore(caller.FUTUREAIDE_ROSTER_PATH);
  try {
    return store.grantCompactSwitch(compactSwitchBinding(caller, target), turn.compactSwitchFrom, turn.workspace)
      ? undefined : 'round-finished';
  } finally {
    store.close();
  }
}

export const compactSwitchRefusal = code => ({
  code, notSent: true, message: 'The FutureAide task no longer authorizes this compact-switch continuation.',
});
