// MCP callback bridge for the four headless CLI backends.
// The roster controls which tools are available for this dispatch. The bridge
// forwards authorized management calls to the matching loopback listener.
// Never imports `scoped-agents`, `peers`, `codex-ipc`, or `dsh`.
// Pushes `ask_parent` / `report_parent` straight to `POST /futureaide/cli-callback`
// on 127.0.0.1 (<10ms zero-polling wakeup), and falls back seamlessly to local
// `RosterStore.submitParentMessage(...)` when no HTTP listener is up.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { CODEX_ASK_PARENT_INSTRUCTION, FINAL_REPORT_CONTRACT, QUESTION_CONTRACT } from './report-contract.mjs';
import { loadManagedRosterConfig } from './config.mjs';
import { activeManagedRequestId, isCancelledRound, RosterStore } from './roster-store.mjs';
import { readReportStatus, retryLoopbackRead } from './report-endpoint.mjs';
import { authorizeManagedTool, managedBoardRoutes, managedTokenFile, MANAGED_CLI_TARGETS, MANAGED_TOKEN_FILENAME,
  callableNames, discoverable, verifyManagedCaller, managedBindingFromEnv } from './managed-cli-policy.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import { CURRENT_CONTRACT, CURRENT_SURFACE, currentContractHeaders, PUBLIC_TOOLS, LEGACY_ALIASES,
  boardSchema, feedbackShape, currentInspectSchema, currentAnswerSchema, currentTeamSchema,
  isBoardPost, isBoardRead, isWaitTool, listSchema, forwardCall, parseInput, requiresContractDiscovery,
  publicTool, readOnlyCall, runSchema, text, validateCurrentToolArgs, waitSchema } from './tool-contract.mjs';
import { compactCurrentList } from './tool-view.mjs';

export const CLI_CALLBACK_PATH = '/futureaide/cli-callback';
export const MCP_HTTP_PATH = '/mcp';
export const DEFAULT_REPORT_PORT = 17654;
const currentBoard = publicTool('futureaide_board', 'Read the team board or post a message. Authorized @mentions can wake team members.', boardSchema);

export class ReleasingStdioServerTransport extends StdioServerTransport {
  processReadBuffer() {
    try {
      super.processReadBuffer();
    } finally {
      // SDK 1.30.0 leaves an empty subarray referencing the last input chunk.
      if (this._readBuffer?._buffer?.length === 0) this._readBuffer.clear();
    }
  }
}

const isTransientRead = result => result.transient === true;
const transientRpcErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']);
const fetchHealth = (url, init) => fetch(url, {
  ...init, headers: { ...init.headers, connection: 'close' },
});

const isRpcReply = (message, id) => message?.jsonrpc === '2.0' && message.id === id
  && (Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'))
  && (Object.hasOwn(message, 'error')
    ? Number.isInteger(message.error?.code) && typeof message.error?.message === 'string'
    : message.result !== null && typeof message.result === 'object' && !Array.isArray(message.result));

export function createSseRpcReader({ id, onReply, onProgress, allowNullErrorId = false }) {
  const lineParts = [];
  const dataLines = [];
  let atStart = true;
  let previousChunkEndedWithCR = false;
  let forwardingProgress = false;
  const read = chunk => {
    if (!chunk.length) return;
    if (atStart) {
      // The HTTP stream's UTF-8 decoder reassembles a BOM split across chunks.
      atStart = false;
      if (chunk.startsWith('\uFEFF')) chunk = chunk.slice(1);
    }
    // Handle CR, LF and CRLF, including a CRLF split between chunks.
    const start = previousChunkEndedWithCR && chunk.startsWith('\n') ? 1 : 0;
    previousChunkEndedWithCR = chunk.endsWith('\r');
    const lines = chunk.slice(start).replace(/\r\n?/g, '\n').split('\n');
    const trailing = lines.pop();
    if (lines.length && lineParts.length) {
      lineParts.push(lines[0]);
      lines[0] = lineParts.join('');
      lineParts.length = 0;
    }
    if (trailing) lineParts.push(trailing);
    for (const line of lines) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      if (line || !dataLines.length) continue;
      const data = dataLines.join('\n');
      dataLines.length = 0;
      let message;
      try {
        message = JSON.parse(data);
      } catch { continue; }
      if (isRpcReply(message, id) || (allowNullErrorId && message?.error && isRpcReply(message, null))) {
        onReply(message);
        return;
      }
      if (message?.method === 'notifications/progress' && message.params && onProgress && !forwardingProgress) {
        // A slow stdout can hold a send promise. Heartbeats need no backlog.
        try {
          const sent = onProgress(message.params);
          if (sent?.then) {
            forwardingProgress = true;
            void Promise.resolve(sent).catch(() => {}).finally(() => { forwardingProgress = false; });
          }
        } catch { /* Keep receiving the terminal frame if a progress hook fails. */ }
      }
    }
  };
  return { read, clear() { lineParts.length = 0; dataLines.length = 0; } };
}

function postManagedMcpRpc({
  port,
  token,
  binding,
  rosterId,
  method,
  params,
  timeoutMs = 60000,
  signal,
  onProgress,
} = {}) {
  signal?.throwIfAborted();
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'x-futureaide-caller': 'managed-cli',
    ...currentContractHeaders,
    'x-futureaide-roster-id': rosterId,
    'x-futureaide-agent-id': binding.agentId,
    'x-futureaide-task-id': binding.taskId,
    'x-futureaide-request-id': binding.requestId,
    'x-futureaide-target': binding.target,
    ...(binding.ownerId ? { 'x-futureaide-owner-id': binding.ownerId } : {}),
    ...(binding.workspace ? { 'x-futureaide-workspace-b64': Buffer.from(binding.workspace).toString('base64') } : {}),
  };
  return new Promise(resolve => {
    let settled = false;
    let timer;
    let discardResponse;
    const finish = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('timeout', expire);
      discardResponse?.();
      discardResponse = undefined;
      req.destroy();
      resolve(val);
    };
    let statusCode;
    const httpError = () => {
      if (statusCode === undefined || (statusCode >= 200 && statusCode < 300)) return undefined;
      return { code: statusCode === 401 ? 'managed-cli-token-rejected' : 'report-service-http-error', statusCode };
    };
    const disconnect = () => {
      if (!settled) finish(httpError() ?? { code: 'report-service-rpc-disconnected', transient: true, uncertain: true });
    };
    const finishReply = parsed => {
      const failure = httpError();
      if (failure) {
        if (parsed?.error && (isRpcReply(parsed, 1) || isRpcReply(parsed, null))) failure.body = parsed;
        finish(failure);
      } else if (isRpcReply(parsed, 1)) {
        finish({ statusCode, body: parsed });
      } else {
        finish({ code: 'report-service-invalid-rpc', statusCode, uncertain: true });
      }
    };
    const expire = () => {
      finish(httpError() ?? { code: 'report-service-rpc-timeout', transient: true, uncertain: true });
    };
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: MCP_HTTP_PATH,
      method: 'POST',
      agent: false,
      headers,
      signal,
      ...(timeoutMs > 0 && method !== 'tools/list' ? { timeout: timeoutMs } : {}),
    }, res => {
      statusCode = res.statusCode;
      res.once('error', disconnect);
      res.once('aborted', disconnect);
      res.once('close', () => {
        res.off('error', disconnect);
        res.off('aborted', disconnect);
        disconnect();
      });
      const streaming = String(res.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream');
      const jsonChunks = [];
      const reader = streaming ? createSseRpcReader({ id: 1, onReply: finishReply, onProgress,
        allowNullErrorId: Boolean(httpError()) }) : undefined;
      res.setEncoding('utf8');
      const read = reader?.read ?? (chunk => { jsonChunks.push(chunk); });
      const end = () => {
        let parsed = null;
        if (!streaming) { try { parsed = JSON.parse(jsonChunks.join('')); } catch { /* Invalid JSON-RPC response. */ } }
        finishReply(parsed);
      };
      discardResponse = () => {
        res.off('data', read);
        res.off('end', end);
        reader?.clear();
        jsonChunks.length = 0;
      };
      res.on('data', read);
      res.once('end', end);
    });
    if (method === 'tools/list') timer = setTimeout(expire, timeoutMs);
    else if (timeoutMs > 0) req.once('timeout', expire);
    const onRequestError = error => {
      if (transientRpcErrors.has(error.code)) disconnect();
      else finish(httpError() ?? { code: 'report-service-invalid-rpc', statusCode, uncertain: true });
    };
    req.once('error', onRequestError);
    req.once('close', () => {
      req.off('error', onRequestError);
      disconnect();
    });
    req.end(payload);
  });
}

const PARENT_MESSAGE_DESCRIPTION = 'Message for the managed parent of this chat. Pass it directly; never a chat id, path, or internal number.';

const TOOLS = [
  {
    name: 'ask_parent',
    description: 'Ask the parent of this managed subagent a question. The caller is identified by the managed connection, so no chat or agent id is accepted. The question joins the subagent’s current task and is delivered to its parent; the task keeps waiting for the answer. You may go on with whatever does not depend on it: the answer arrives in this conversation as a message beginning "Parent answer:", and a final report is not accepted before then. '
      + QUESTION_CONTRACT + ' ' + CODEX_ASK_PARENT_INSTRUCTION,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 100000, description: PARENT_MESSAGE_DESCRIPTION },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_parent',
    description: 'Submit an explicit report from this managed subagent to its parent. The caller is identified by the managed connection. Ordinary final text from a native turn never completes a task; only this tool does, and only with final:true. '
      + FINAL_REPORT_CONTRACT,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 100000, description: PARENT_MESSAGE_DESCRIPTION },
        final: {
          type: 'boolean',
          description: 'Submit as the final report. Omitting it submits a progress report and keeps the task open.',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'feedback',
    description: 'Record a plugin problem or friction in the local feedback inbox.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['problem', 'friction'] },
        message: { type: 'string', minLength: 1, maxLength: 1200 },
        severity: { type: 'string', enum: ['low', 'medium', 'high'] },
      },
      required: ['kind', 'message'],
      additionalProperties: false,
    },
  },
];

const BASE_TOOLS = [...TOOLS, currentBoard];
const LOCAL_TOOLS = new Map(BASE_TOOLS.map(tool => [tool.name, tool]));
const OFFLINE_TOOLS = new Map([
  ...BASE_TOOLS,
  publicTool('futureaide_run', 'Reserve or dispatch by role or name. Send a message or up to 20 tasks. Use wakeCmd to follow the task.', runSchema),
  publicTool('futureaide_wait', 'Wait for questions, reports or completion. Names follow the task chain; set followChain to bind a chain by its original key.', waitSchema, { readOnly: true }),
  publicTool('futureaide_answer', 'Answer a pending question by member name or task key. Omit the question selector to answer the earliest pending question.', currentAnswerSchema),
  publicTool('futureaide_list', 'List team members and activity. Choose scope "agent" for one member or "all" for all accessible teams.', listSchema, { readOnly: true }),
  publicTool('futureaide_team', 'Stop, merge, or govern team members. Select the original task key when a member has multiple worktrees.', currentTeamSchema),
  publicTool('futureaide_inspect', 'Inspect a member summary, conversation messages, task changes, or a saved report by member or reference.', currentInspectSchema, { readOnly: true }),
].map(tool => [tool.name, tool]));

function directoryFromRemote(allowed, remote, surface) {
  const advertised = new Map(remote.map(tool => [tool.name, tool]));
  return allowed.flatMap(name => {
    if (name !== currentBoard.name && LOCAL_TOOLS.has(name)) return [LOCAL_TOOLS.get(name)];
    const direct = advertised.get(name);
    if (direct) {
      if (name === 'futureaide_team' && surface !== CURRENT_SURFACE && !advertised.has('futureaide_run')) {
        return [OFFLINE_TOOLS.get(name)];
      }
      return [LOCAL_TOOLS.get(name) ?? direct];
    }
    const legacy = LEGACY_ALIASES.find(([alias, canonical]) => canonical === name && advertised.has(alias));
    if (!legacy) return [];
    return [LOCAL_TOOLS.get(name) ?? (['futureaide_team', 'futureaide_inspect'].includes(name)
      ? OFFLINE_TOOLS.get(name) : { ...advertised.get(legacy[0]), name })];
  });
}

export function rosterIdentityFromPath(filename) {
  if (!filename || filename === ':memory:') return ':memory:';
  const resolved = path.resolve(filename);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha256').update(normalized).digest('hex');
}

async function readCallerTokenInfo(roster, explicitTokenFile, env = process.env, { rejectForeign = false } = {}) {
  const rosterDir = roster && roster !== ':memory:' ? path.dirname(path.resolve(roster)) : null;
  const candidates = [
    env.FUTUREAIDE_MANAGED_CLI_TOKEN_FILE,
    managedTokenFile(explicitTokenFile || env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE),
    rosterDir && path.join(rosterDir, MANAGED_TOKEN_FILENAME),
    rosterDir && path.basename(rosterDir).toLowerCase() === 'scoped'
      && path.join(path.dirname(rosterDir), MANAGED_TOKEN_FILENAME),
  ];
  const expectedRoster = rosterIdentityFromPath(roster);
  let foreign = false;
  for (const candidate of new Set(candidates.filter(Boolean))) {
    try {
      const value = JSON.parse(await readFile(candidate, 'utf8'));
      if (typeof value?.token !== 'string' || !value.token) continue;
      if (value.roster === expectedRoster) return value;
      foreign = true;
    } catch { /* A new listener can publish the file on its next attempt. */ }
  }
  if (rejectForeign && foreign) return { foreign: true };
  return null;
}

function resolveCallbackPort(explicitPort, tokenInfo, env = process.env) {
  return [explicitPort, tokenInfo?.port, Number(env.FUTUREAIDE_REPORT_PORT), DEFAULT_REPORT_PORT]
    .find(port => Number.isInteger(port) && port > 0 && port <= 65535);
}

const AUTHORITATIVE_REJECTION_CODES = new Set([
  'invalid-message',
  'submission-not-owned',
  'task-cancelled',
  'final-already-submitted',
  'question-unanswered',
  'answer-undelivered',
  'supplement-undelivered',
]);

const CALLBACK_FALLBACK_CODES = new Map([
  [409, 'report-service-foreign-roster'], [503, 'cli-callback-store-unavailable'], [401, 'cli-callback-unauthorized'],
]);

const unknownWrite = () => Object.assign(new Error('The loopback service did not confirm the write.'), {
  code: 'write-outcome-unknown',
});

function readConfirmedQuestionReceipt(roster, { agentId, taskId, requestId, target, message }) {
  if (![agentId, taskId, requestId].every(id => typeof id === 'string' && id)) return undefined;
  // Use the same dispatch-bound primary key as RosterStore.submitParentMessage.
  const submissionId = 'submission-ask-' + createHash('sha256')
    .update(JSON.stringify([agentId, taskId, requestId, message])).digest('hex');
  const db = new DatabaseSync(roster, { readOnly: true });
  try {
    const row = db.prepare(`SELECT a.body FROM submissions AS s JOIN agents AS a ON a.id=s.agent AND a.owner=s.owner
      WHERE s.id=? AND s.agent=? AND s.task=? AND s.kind='ask' AND s.final=0`).get(submissionId, agentId, taskId);
    if (!row) return undefined;
    const record = JSON.parse(row.body);
    if (record.closed || record.task?.taskId !== taskId || activeManagedRequestId(record.task) !== requestId
        || (target ? record.target !== target : !MANAGED_CLI_TARGETS.includes(record.target))
        || isCancelledRound(record) || ['idle', 'failed'].includes(record.state)) return undefined;
    return { accepted: true, name: record.name, taskId, submissionId, kind: 'ask' };
  } finally {
    db.close();
  }
}

/**
 * Push a parent callback straight to the loopback HTTP report listener.
 * Uses `node:http` directly over `127.0.0.1` so `HTTP_PROXY` / `HTTPS_PROXY`
 * never intercept loopback traffic.
 * Returns `{ receipt, via: 'http' }`, or `null` when the listener could not accept the callback.
 * A lost receipt after connection prevents a local replay. An interrupted HTTP
 * 200 can be reconciled against a durable question receipt by the caller.
 */
export function postCliCallback({
  port,
  token,
  rosterId,
  payload,
  timeoutMs = 1500,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(null);
  const body = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'x-futureaide-cli-callback': '1',
    ...(rosterId ? { 'x-futureaide-roster-id': rosterId } : {}),
    ...(typeof token === 'string' && token ? { authorization: `Bearer ${token}` } : {}),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let connectingSocket;
    let response;
    let discardResponse;
    const markConnected = () => {
      connected = true;
      connectingSocket = undefined;
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      req.off('timeout', disconnect);
      connectingSocket?.off('connect', markConnected);
      connectingSocket = undefined;
      discardResponse?.();
      discardResponse = undefined;
      response = undefined;
      req.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const disconnect = () => {
      if (settled) return;
      if (signal?.aborted) return finish(signal.reason);
      if (!connected) return finish(null, null);
      const error = unknownWrite();
      if (response?.statusCode === 200 && !response.complete) error.truncatedSuccess = true;
      finish(error);
    };

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: CLI_CALLBACK_PATH,
      method: 'POST',
      agent: false,
      headers,
      timeout: timeoutMs,
      signal,
    }, res => {
      response = res;
      const chunks = [];
      const read = chunk => chunks.push(chunk);
      res.once('aborted', disconnect);
      res.once('error', disconnect);
      res.once('close', () => {
        res.off('error', disconnect);
        res.off('aborted', disconnect);
        disconnect();
      });
      const end = () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
        if (res.statusCode === 200 && parsed?.ok === true && parsed.receipt) {
          finish(null, { via: 'http', receipt: parsed.receipt });
          return;
        }
        const errCode = parsed?.error?.code;
        if (errCode && AUTHORITATIVE_REJECTION_CODES.has(errCode)) {
          finish(Object.assign(new Error(parsed.error.message || 'Callback rejected.'), {
            code: errCode,
            authoritative: true,
          }));
          return;
        }
        if ([404, 405].includes(res.statusCode)
            || (errCode && CALLBACK_FALLBACK_CODES.get(res.statusCode) === errCode)) {
          finish(null, null);
          return;
        }
        finish(unknownWrite());
      };
      discardResponse = () => {
        res.off('data', read);
        res.off('end', end);
        chunks.length = 0;
      };
      res.on('data', read);
      res.once('end', end);
    });

    req.once('socket', socket => {
      if (socket.connecting) {
        connectingSocket = socket;
        connectingSocket.once('connect', markConnected);
      } else markConnected();
    });
    req.once('timeout', disconnect);
    req.once('error', disconnect);
    req.once('close', () => {
      req.off('error', disconnect);
      disconnect();
    });
    req.end(body);
  });
}

/**
 * Submit `ask` or `report` via HTTP fast-path first, falling back seamlessly to
 * local `RosterStore.submitParentMessage` when the HTTP service is not listening.
 */
export async function submitCliCallback({
  roster,
  agentId,
  taskId,
  requestId,
  target,
  kind,
  message,
  final = false,
  port,
  token,
  tokenFile,
  env = process.env,
  getStore,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (typeof message !== 'string' || !message.trim() || message.length > 100000) {
    throw Object.assign(new Error('A message of 1–100000 characters is required.'), { code: 'invalid-message' });
  }
  if (!['ask', 'report'].includes(kind)) {
    throw Object.assign(new Error('kind must be ask or report.'), { code: 'invalid-kind' });
  }

  if (roster && roster !== ':memory:') {
    const tokenInfo = token ? { token } : await readCallerTokenInfo(roster, tokenFile, env);
    const targetPort = resolveCallbackPort(port, tokenInfo, env);
    const rosterId = rosterIdentityFromPath(roster);
    const payload = { agentId, taskId, requestId, target, kind, message, final: final === true };
    const pushed = await postCliCallback({
      port: targetPort,
      token: token ?? tokenInfo?.token,
      rosterId,
      signal,
      payload,
    }).catch(error => {
      signal?.throwIfAborted();
      if (error?.code === 'write-outcome-unknown' && error.truncatedSuccess && kind === 'ask' && !payload.final) {
        let receipt;
        try { receipt = readConfirmedQuestionReceipt(roster, payload); }
        catch (cause) { error.cause = cause; }
        if (receipt) return { receipt };
      }
      throw error;
    });
    if (pushed?.receipt) return pushed.receipt;
  }

  signal?.throwIfAborted();
  let ownStore = false;
  const store = typeof getStore === 'function' ? getStore() : (() => { ownStore = true; return new RosterStore(roster); })();
  try {
    return store.submitParentMessage(
      agentId,
      { kind, message, final: final === true },
      { taskId, requestId, ...(target ? { target } : {}) },
    );
  } finally {
    if (ownStore) store.close();
  }
}

export function createCliCallbackServer({
  roster,
  agentId,
  taskId,
  requestId,
  target = 'codex-cli',
  configFile,
  port,
  token,
  tokenFile,
  env = process.env,
  inputSignal,
  log = () => {},
} = {}) {
  if (!roster || !agentId || !taskId || !requestId) {
    throw new Error(`Missing managed ${target} dispatch.`);
  }
  const lifetime = new AbortController();
  const bridgeSignal = inputSignal ? AbortSignal.any([inputSignal, lifetime.signal]) : lifetime.signal;
  const requestSignal = signal => signal ? AbortSignal.any([bridgeSignal, signal]) : bridgeSignal;
  let recentErr = null;
  // Authorizations use a fresh roster snapshot just before each async boundary.
  // No cached agent bodies or SQLite connection need to live through a wait.
  const withStore = read => {
    bridgeSignal.throwIfAborted();
    const store = new RosterStore(roster);
    try { return read(store); }
    finally { store.close(); }
  };

  const server = new Server(
    { name: 'futureaide', version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: 'Use ask_parent for questions and report_parent with final: true for the completed task.' },
  );

  const managedEnabled = env?.FUTUREAIDE_MANAGED_CLI === '1';
  const configReady = managedEnabled && configFile ? loadManagedRosterConfig(configFile, roster).catch(() => undefined) : undefined;
  const roleOptionsForCall = async () => ({});
  const binding = { ...managedBindingFromEnv(env, target), agentId, taskId, requestId, target };
  const rosterId = rosterIdentityFromPath(roster);
  const configuredRoster = configReady?.then(config => config && path.join(config.stateDirectory, 'roster.sqlite'));
  let lastDiagnostic;

  const verifyBinding = async () => {
    if ((env.FUTUREAIDE_ROSTER_PATH && rosterIdentityFromPath(env.FUTUREAIDE_ROSTER_PATH) !== rosterId)
        || (configuredRoster && rosterIdentityFromPath(await configuredRoster) !== rosterId)) {
      throw Object.assign(new Error('The managed roster does not match the dispatch.'), { code: 'permission-denied' });
    }
  };
  const resolveLoopbackAuth = async (signal, probeHealth, previous) => {
    signal?.throwIfAborted();
    let tokenInfo = await readCallerTokenInfo(roster, tokenFile, env, { rejectForeign: true });
    if (!tokenInfo?.token && !tokenFile && configReady) {
      const config = await configReady;
      if (config?.antigravityCallerTokenFile) {
        tokenInfo = (await readCallerTokenInfo(roster, config.antigravityCallerTokenFile, env, { rejectForeign: true })) ?? tokenInfo;
      }
    }
    if (!token && tokenInfo?.foreign) return { code: 'report-service-foreign-roster' };
    if (!token && !tokenInfo?.token) return { code: 'managed-cli-token-unavailable' };
    const portNumber = resolveCallbackPort(port, tokenInfo, env);
    const callerToken = token ?? tokenInfo.token;
    if (previous?.token === callerToken && previous.port === portNumber) return {};
    return probeHealth(portNumber, callerToken, previous);
  };
  const diagnose = (code, status) => {
    const diagnostic = code + (status ? ' (HTTP ' + status + ')' : '');
    if (diagnostic !== lastDiagnostic) log(diagnostic);
    lastDiagnostic = diagnostic;
  };
  const postRpc = (auth, method, params, extra) => postManagedMcpRpc({ ...auth, binding, rosterId, method, params,
    signal: extra?.signal, onProgress: extra?.onProgress,
    timeoutMs: isWaitTool(params.name) ? 0 : method === 'tools/list' ? 3000 : 60000,
  });
  const throughLoopback = async (method, params, extra, verified, roleOptions) => {
    const reading = method === 'tools/list' || readOnlyCall(params.name, params.arguments);
    const signal = extra?.signal;
    let healthAttempts = 0;
    const probeHealth = async (port, token, previous) => {
      if (healthAttempts >= 2) return previous?.port === port ? { ...previous, token } : {};
      const once = async () => {
        healthAttempts++;
        const status = await readReportStatus({ port, expectedRoster: rosterId, requireManagement: true, signal,
          fetchImpl: fetchHealth });
        if (status.ready) return { port, token, surface: status.health?.surface };
        const { code, status: statusCode } = status.reason;
        return { code, statusCode,
          transient: ['report-service-connect-failed', 'report-service-health-timeout'].includes(code) };
      };
      return previous ? once() : retryLoopbackRead(once, isTransientRead, signal);
    };
    let auth = await resolveLoopbackAuth(signal, probeHealth);
    signal?.throwIfAborted();
    if (!auth.token) return auth;
    let discoveryAttempts = 0;
    let legacyRoute;
    const discover = async () => {
      const once = async () => {
        try {
          await verifyBinding();
          signal?.throwIfAborted();
          withStore(store => verifyManagedCaller(store, binding));
        } catch { return { code: 'permission-denied' }; }
        discoveryAttempts++;
        const response = await postRpc(auth, 'tools/list', {}, extra);
        signal?.throwIfAborted();
        if (response.code) return { ...response, uncertain: false };
        if (response.body.error) {
          return { ...response, code: response.body.error.data?.code ?? 'mcp-error' };
        }
        if (!ListToolsResultSchema.safeParse(response.body.result).success) {
          return { code: 'report-service-invalid-rpc', statusCode: response.statusCode };
        }
        return { tools: response.body.result.tools, surface: auth.surface };
      };
      if (discoveryAttempts === 0) return retryLoopbackRead(once, isTransientRead, signal);
      if (discoveryAttempts === 1) return once();
      return { code: 'report-service-unavailable' };
    };
    const invoke = async () => {
      if (method === 'tools/list') return discover();
      let routed = params;
      const checkCapability = requiresContractDiscovery(params.name, params.arguments);
      if (checkCapability || (PUBLIC_TOOLS.includes(params.name) && auth.surface !== CURRENT_SURFACE)) {
        if (legacyRoute?.port === auth.port && legacyRoute.surface === auth.surface) {
          routed = legacyRoute.params;
        } else {
          const discovery = await discover();
          if (discovery.code) return discovery;
          routed = { ...forwardCall(params.name, params.arguments, discovery.tools),
            ...(params._meta ? { _meta: params._meta } : {}) };
          legacyRoute = { port: auth.port, surface: auth.surface, params: routed };
        }
      }
      await verifyBinding();
      signal?.throwIfAborted();
      if (verified) withStore(store =>
        authorizeManagedTool(store, verified, params.name, params.arguments, roleOptions, { contract: CURRENT_CONTRACT }));
      const rpc = await postRpc(auth, method, routed, extra);
      if (rpc?.body?.result && routed.name === 'futureaide_list_agents' && params.name === 'futureaide_list') {
        const result = rpc.body.result;
        try {
          const source = JSON.parse(result.content[0].text);
          if (params.arguments.scope === 'agent') {
            result.content[0].text = JSON.stringify(compactCurrentList.detail(source, params.arguments));
          }
        } catch { /* Preserve structured transport errors and bounded legacy receipts. */ }
      }
      return rpc;
    };
    let rpc = await invoke();
    if (rpc.statusCode === 401 && reading && (discoveryAttempts < 2 || legacyRoute)) {
      const current = await resolveLoopbackAuth(signal, probeHealth, auth);
      if (current.token && (discoveryAttempts < 2 || current.surface === CURRENT_SURFACE
          || (legacyRoute?.port === current.port && legacyRoute.surface === current.surface))) {
        auth = current;
        rpc = await invoke();
      }
    }
    signal?.throwIfAborted();
    return rpc;
  };

  const listTools = async ({ signal: callerSignal } = {}) => {
    const signal = requestSignal(callerSignal);
    signal.throwIfAborted();
    if (!managedEnabled) return TOOLS;
    const allowedNow = async () => {
      const roleOptions = await roleOptionsForCall();
      try {
        await verifyBinding();
        signal.throwIfAborted();
        return withStore(store => discoverable(verifyManagedCaller(store, binding), roleOptions));
      } catch { return []; }
    };
    const initial = await allowedNow();
    signal.throwIfAborted();
    if (!initial.length) return [];
    const result = await throughLoopback('tools/list', {}, { signal });
    const allowed = await allowedNow();
    signal.throwIfAborted();
    if (result.tools) {
      lastDiagnostic = undefined;
      return directoryFromRemote(allowed, result.tools, result.surface);
    }
    diagnose(result.code, result.statusCode);
    if (isTransientRead(result)) return allowed.map(name => OFFLINE_TOOLS.get(name));
    return BASE_TOOLS.filter(tool => allowed.includes(tool.name));
  };
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => ({ tools: await listTools(extra) }));

  const callTool = async (toolName, args = {}, extra = {}) => {
    try {
      const signal = requestSignal(extra.signal);
      signal.throwIfAborted();
      const roleOptions = await roleOptionsForCall();
      if (managedEnabled) await verifyBinding();
      signal.throwIfAborted();
      const caller = managedEnabled ? withStore(store => {
        const who = verifyManagedCaller(store, binding, { allowFinal: toolName === 'report_parent' && args.final === true });
        if (!callableNames(who, roleOptions).includes(toolName)) {
          throw Object.assign(new Error('This tool is outside the caller’s managed role.'), { code: 'permission-denied' });
        }
        if (['ask_parent', 'report_parent', 'feedback'].includes(toolName)) return who;
        args = validateCurrentToolArgs(toolName, args);
        return authorizeManagedTool(store, who, toolName, args, roleOptions, { contract: CURRENT_CONTRACT });
      }) : undefined;
      if (toolName === 'ask_parent') {
        parseInput(z.strictObject({ message: text() }), args);
        const receipt = await submitCliCallback({
          roster, agentId, taskId, requestId, target,
          kind: 'ask', message: args.message, final: false,
          port, token, tokenFile, env, signal,
        });
        return { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
      }
      if (toolName === 'report_parent') {
        parseInput(z.strictObject({ message: text(), final: z.boolean().optional() }), args);
        const receipt = await submitCliCallback({
          roster, agentId, taskId, requestId, target,
          kind: 'report', message: args.message, final: args.final === true,
          port, token, tokenFile, env, signal,
        });
        return { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
      }
      if (caller && toolName !== 'feedback') {
        const boardPost = isBoardPost(toolName, args);
        const progressToken = extra._meta?.progressToken;
        const result = await throughLoopback('tools/call', { name: toolName, arguments: args,
          ...(progressToken !== undefined ? { _meta: { progressToken } } : {}) }, {
          signal, onProgress: params => extra.sendNotification?.({ method: 'notifications/progress', params }).catch(() => {}),
        }, caller, roleOptions);
        if (result.body?.result) return result.body.result;
        if (result.body?.error) {
          throw Object.assign(new Error('The loopback service rejected this call.'), {
            code: result.code === 'managed-cli-token-rejected' ? result.code
              : result.body.error.data?.code ?? 'mcp-error',
          });
        }
        signal.throwIfAborted();
        const offline = ['managed-cli-token-unavailable', 'report-service-connect-failed', 'report-service-callback-only'].includes(result.code);
        if (offline && (boardPost || isBoardRead(toolName, args))) return withStore(store => {
          if (!boardPost) {
            const current = authorizeManagedTool(store, caller, toolName, args, roleOptions);
            const board = store.listBoardMessages(current.rootOwnerId, { limit: args.limit, afterSeq: args.after_seq });
            return { content: [{ type: 'text', text: JSON.stringify({ rootOwnerId: current.rootOwnerId, ...board }) }] };
          }
          if (typeof store.postManagedBoardMessage !== 'function') {
            throw Object.assign(new Error('This roster cannot authorize an offline board write.'), { code: 'report-service-unavailable' });
          }
          const saved = store.postManagedBoardMessage(() => {
            const current = authorizeManagedTool(store, caller, toolName, args, roleOptions);
            const { mentions, routed } = managedBoardRoutes(store, current, args, roleOptions);
            return {
              rootOwnerId: current.rootOwnerId, author: current.callerName,
              authorRole: current.callerRole, authorAgentId: current.callerAgentId,
              authorTaskId: current.callerTaskId, authorRequestId: current.callerRequestId,
              text: args.message, mentions, routed, urgent: args.urgent === true,
            };
          });
          return { content: [{ type: 'text', text: JSON.stringify({
            posted: true, seq: saved.seq, mentions: saved.mentions, woken: [],
            deferred: saved.routed.filter(route => route.action === 'deferred'), routed: saved.routed,
          }) }] };
        });
        diagnose(result.code, result.statusCode);
        throw Object.assign(new Error('FutureAide loopback management service is not reachable.'), {
          code: result.uncertain && !readOnlyCall(toolName, args)
            ? 'write-outcome-unknown' : result.code ?? 'report-service-unavailable',
        });
      }
      if (toolName === 'feedback') {
        parseInput(z.strictObject(feedbackShape), args);
        const deadline = Date.now() + 2000;
        const { record, source } = withStore(store => {
          verifyManagedCaller(store, binding);
          const record = store.get(agentId);
          return { record, source: store.owner(record.ownerId)?.source ?? null };
        });
        const { feedbackRecordError, submitFeedback } = await import('./feedback-client.mjs');
        const activeErr = recentErr && Date.now() - Date.parse(recentErr.at) <= 900000 ? recentErr : null;
        const saved = await submitFeedback(
          { kind: args.kind, message: args.message, ...(args.severity ? { severity: args.severity } : {}) },
          {
            source: target,
            caller: source,
            target,
            name: record.name ?? null,
            error: feedbackRecordError(record, activeErr),
          },
          { configFile, deadline },
        );
        return { content: [{ type: 'text', text: JSON.stringify(saved) }] };
      }
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'unknown-tool', message: `Unknown tool: ${toolName}` } }) }],
      };
    } catch (error) {
      if (toolName !== 'feedback' && typeof error?.code === 'string') {
        recentErr = { tool: toolName, code: error.code, at: new Date().toISOString() };
      }
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: {
              code: error?.code ?? 'operation-failed',
              message: toolName === 'feedback' ? 'Feedback could not be submitted.' : String(error?.message ?? error),
            },
          }),
        }],
      };
    }
  };
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => callTool(request.params.name,
    request.params.arguments, { ...extra, _meta: request.params._meta }));

  const closeTransport = server.close.bind(server);
  const close = () => {
    lifetime.abort(new Error('The managed MCP bridge closed.'));
    return closeTransport();
  };
  // The SDK already aborts its own requests when the peer disconnects.
  // Explicit bridge shutdown also cancels calls made without a transport.
  server.close = close;
  return { server, close, listTools, callTool };
}

export async function runCliCallbackBridge(argv = process.argv.slice(2), env = process.env) {
  let cliTarget = 'codex-cli';
  let rest = argv;
  if (['--claude-cli-reports', '--codex-cli-reports', '--agy-cli-reports'].includes(argv[0])) {
    cliTarget = argv[0].slice(2, -'-reports'.length);
    rest = argv.slice(1);
  }
  const [roster, agentId, taskId, requestId, fifth, sixth] = rest;
  const configFile = fifth === '--no-idle-session-cleanup' ? undefined : (fifth || undefined);
  const cleanupFlag = fifth === '--no-idle-session-cleanup' ? fifth : sixth;
  const { server, close } = createCliCallbackServer({
    roster: roster || env.FUTUREAIDE_ROSTER_PATH,
    agentId: agentId || env.FUTUREAIDE_AGENT_ID,
    taskId: taskId || env.FUTUREAIDE_TASK_ID,
    requestId: requestId || env.FUTUREAIDE_RUN_ID,
    target: cliTarget,
    configFile: configFile || env.FUTUREAIDE_CONFIG,
    env,
    inputSignal: stdioWaitSignal(),
    log: message => process.stderr.write('[futureaide] ' + message + '\n'),
  });
  const transport = new ReleasingStdioServerTransport();
  if (cleanupFlag !== '--no-idle-session-cleanup') {
    exitWhenInputCloses({ transport, close });
  }
  await server.connect(transport);
  return { server, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCliCallbackBridge();
}
