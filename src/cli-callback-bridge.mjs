// MCP callback bridge for the three headless CLI backends.
// The roster controls which tools are available for this dispatch. The bridge
// forwards authorized management calls to the matching loopback listener.
// Never imports `scoped-agents`, `peers`, `codex-ipc`, or `dsh`.
// For `ask_parent` / `report_parent`, verify the loopback roster before sending
// `POST /futureaide/cli-callback` for zero-polling wakeup, with a local
// `RosterStore.submitParentMessage(...)` fallback.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadManagedRosterConfig } from './config.mjs';
import { ANTIGRAVITY_CALLER_TOKEN_FILENAME } from './claude-report-server.mjs';
import { activeManagedRequestId, isCancelledRound, RosterStore } from './roster-store.mjs';
import { readReportStatus, retryLoopbackRead } from './report-endpoint.mjs';
import { authorizeManagedTool, managedBoardRoutes, managedTokenFile, MANAGED_CLI_TARGETS, MANAGED_TOKEN_FILENAME,
  verifyManagedCaller, managedBindingFromEnv, restrictManagedBoard } from './managed-cli-policy.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import { CURRENT_CONTRACT, FAC_SURFACE, LEGACY_SURFACE, SERVER_VERSION, currentContractHeaders, v25ContractHeaders, isPublicTool, needsV25Directory,
  MANAGED_TOOL_DEFINITIONS, PARENT_TOOL_DEFINITIONS, MANAGED_CALLBACK_INSTRUCTIONS, MCP_WAIT_TRANSPORT_MS, askParentSchema, reportParentSchema, managedFeedbackSchema,
  canonicalToolName, publicToolName, resolveTeamAction, isBatchKick, isBoardPost, isBoardRead, isWaitTool, forwardCall, normalizeForwardedAliases, parseInput, requiresContractDiscovery,
  readOnlyCall, validateManagedToolArgs } from './tool-contract.mjs';
import { compactBoardPost, compactBoardRead, compactCurrentList, compactCurrentTeam } from './tool-view.mjs';

export const CLI_CALLBACK_PATH = '/futureaide/cli-callback';
export const MCP_HTTP_PATH = '/mcp';
export const DEFAULT_REPORT_PORT = 17654;

export const exitRequestFor = (name, args) => canonicalToolName(name) === 'futureaide_team' && args.action === 'kick' ? randomUUID() : undefined;

export function confirmedExitResult(receipt, requestId, args) {
  if (!receipt || receipt.requestId !== requestId) return;
  if (receipt.batch || isBatchKick('futureaide_team', args)) {
    if (receipt.batch && isBatchKick('futureaide_team', args) && Array.isArray(receipt.result?.items)) {
      return { content: [{ type: 'text', text: JSON.stringify(compactCurrentTeam(receipt.result, args)) }] };
    }
    return;
  }
  if (receipt.status === 'completed' && receipt.result?.ok === true) {
    return { content: [{ type: 'text', text: JSON.stringify(compactCurrentTeam(receipt.result, args)) }] };
  }
  if (receipt.status === 'cleanup_failed' && receipt.error) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: receipt.error }) }] };
  }
  if (receipt.status === 'not-started') {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: {
      code: receipt.error?.code ?? 'exit-not-started', message: 'The original exit did not start cleanup.',
    } }) }] };
  }
}

export async function inspectLostExit(requestId, args, read) {
  if (!requestId) return;
  try {
    const name = isBatchKick('futureaide_team', args) ? 'member' : args.name ?? args.target ?? 'member';
    const result = await read({ name: 'FAC_team', arguments: { action: 'inspect', name, view: 'summary' },
      _meta: { 'futureaide/inspectExitRequestId': requestId } });
    const payload = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? '{}');
    return confirmedExitResult(payload.exitReceipt, requestId, args);
  } catch { /* A missing or failed read leaves the write outcome unknown. */ }
}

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
  contractHeaders = currentContractHeaders,
} = {}) {
  signal?.throwIfAborted();
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'x-futureaide-caller': 'managed-cli',
    ...contractHeaders,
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
      if (error.code === 'ECONNREFUSED' && error.syscall === 'connect' && method !== 'tools/list') {
        finish({ code: 'report-service-connect-failed', notSent: true });
      } else if (transientRpcErrors.has(error.code)) disconnect();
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

export function rosterIdentityFromPath(filename) {
  if (!filename || filename === ':memory:') return ':memory:';
  const resolved = path.resolve(filename);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha256').update(normalized).digest('hex');
}

async function readCallerTokenInfo(roster, explicitTokenFile, env = process.env) {
  const rosterDir = roster && roster !== ':memory:' ? path.dirname(path.resolve(roster)) : null;
  const candidates = [
    env.FUTUREAIDE_MANAGED_CLI_TOKEN_FILE,
    managedTokenFile(explicitTokenFile || env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE),
    rosterDir && path.join(rosterDir, MANAGED_TOKEN_FILENAME),
    rosterDir && path.basename(rosterDir).toLowerCase() === 'scoped'
      && path.join(path.dirname(rosterDir), MANAGED_TOKEN_FILENAME),
  ];
  const expectedRoster = rosterIdentityFromPath(roster);
  for (const candidate of new Set(candidates.filter(Boolean))) {
    const value = await readLoopbackCandidate(candidate);
    if (typeof value?.token === 'string' && value.token && value.roster === expectedRoster) return value;
  }
  return null;
}

function resolveCallbackPort(explicitPort, tokenInfo, env = process.env) {
  return [explicitPort, tokenInfo?.port, Number(env.FUTUREAIDE_REPORT_PORT), DEFAULT_REPORT_PORT]
    .find(validLoopbackPort);
}

async function readLoopbackCandidate(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { return undefined; }
}

function validLoopbackPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

const replayableLoopbackRead = (name, args) => !isWaitTool(name) && readOnlyCall(name, args);

function loopbackFailureMessage(code, statusCode) {
  if (code === 'write-outcome-unknown') {
    return 'The service did not confirm the write. Check FAC_team (list/inspect) for its outcome before retrying.';
  }
  if (code === 'report-service-foreign-roster') {
    return 'The loopback endpoint belongs to another roster. Restore the token files published by this dispatch’s monitor.';
  }
  if (code === 'managed-cli-token-rejected' || code === 'permission-denied' || [401, 403].includes(statusCode)) {
    return 'The loopback service denied access. Verify the dispatch is still active and use the monitor’s current managed CLI token.';
  }
  if (code === 'managed-cli-token-unavailable') {
    return 'The managed CLI token is missing. Start this roster’s monitor to publish its caller token files.';
  }
  if (code === 'report-service-connect-failed') {
    return 'The loopback service could not be reached. Start this roster’s monitor and check FAC_team({ action: "status" }).';
  }
  return 'The loopback service could not complete the call. Check this roster’s monitor and FAC_team({ action: "status" }).';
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

function readConfirmedFinalReceipt(roster, { agentId, taskId, requestId, target, message }) {
  const db = new DatabaseSync(roster, { readOnly: true });
  try {
    const row = db.prepare(`SELECT s.id,a.body FROM submissions AS s JOIN agents AS a ON a.id=s.agent AND a.owner=s.owner
      WHERE s.agent=? AND s.task=? AND s.callbackRequest=? AND s.kind='report' AND s.final=1 AND s.message=?`)
      .get(agentId, taskId, requestId, message);
    if (!row) return;
    const record = JSON.parse(row.body);
    if (target ? record.target !== target : !MANAGED_CLI_TARGETS.includes(record.target)) return;
    return { accepted: true, name: record.name, taskId, submissionId: row.id, kind: 'report' };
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
 * Submit `ask` or `report` through the matching loopback report listener, with
 * a local `RosterStore.submitParentMessage` fallback.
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
    // A token file can outlive the listener and its port can be reused.
    const status = await readReportStatus({ port: targetPort, expectedRoster: rosterId, signal, fetchImpl: fetchHealth });
    if (status.ready) {
      const payload = { agentId, taskId, requestId, target, kind, message, final: final === true };
      const pushed = await postCliCallback({
        port: targetPort,
        token: token ?? tokenInfo?.token,
        rosterId,
        signal,
        payload,
      }).catch(error => {
        signal?.throwIfAborted();
        const readReceipt = payload.final && kind === 'report' ? readConfirmedFinalReceipt
          : kind === 'ask' && error.truncatedSuccess ? readConfirmedQuestionReceipt : undefined;
        if (error?.code === 'write-outcome-unknown' && readReceipt) {
          let receipt;
          try { receipt = readReceipt(roster, payload); }
          catch (cause) { error.cause = cause; }
          if (receipt) return { receipt };
        }
        throw error;
      });
      if (pushed?.receipt) return pushed.receipt;
    }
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
    { name: 'fac', version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: MANAGED_CALLBACK_INSTRUCTIONS },
  );

  const managedEnabled = env?.FUTUREAIDE_MANAGED_CLI === '1';
  const configReady = managedEnabled && configFile ? loadManagedRosterConfig(configFile, roster).catch(() => undefined) : undefined;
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
  const credentialKey = (portNumber, callerToken) => JSON.stringify([portNumber, callerToken]);
  const resolveLoopbackAuth = async (signal, probeHealth, rejected) => {
    const configuredDesktop = (await configReady)?.antigravityCallerTokenFile;
    const rosterDir = path.dirname(path.resolve(roster));
    const preferred = [env.FUTUREAIDE_MANAGED_CLI_TOKEN_FILE, tokenFile];
    const desktop = [configuredDesktop, env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE,
      ...preferred.filter(Boolean).map(file => path.join(path.dirname(file), ANTIGRAVITY_CALLER_TOKEN_FILENAME)),
      path.join(rosterDir, ANTIGRAVITY_CALLER_TOKEN_FILENAME)];
    const managed = [
      ...preferred, ...preferred.map(managedTokenFile),
      ...desktop.map(managedTokenFile),
      path.basename(rosterDir).toLowerCase() === 'scoped' && path.join(path.dirname(rosterDir), MANAGED_TOKEN_FILENAME),
    ];
    const desktopPaths = new Set(desktop.filter(Boolean).map(file => path.resolve(file)));
    const candidates = new Set();
    let failure;
    let foreign = false;
    const credentials = new Set(token ? [token] : []);
    const probe = async (portNumber, callerToken) => {
      signal?.throwIfAborted();
      const key = credentialKey(portNumber, callerToken);
      if (rejected.has(key) || candidates.has(key)) return;
      candidates.add(key);
      const result = await probeHealth(portNumber, callerToken);
      if (result.token) return { ...result, candidateLimit };
      if (!failure || (failure.transient && !result.transient)) failure = result;
    };
    const managedPaths = new Set(managed.filter(Boolean).map(file => path.resolve(file)));
    // Bound each call even when credential files change between attempts.
    const candidateLimit = 1 + 2 * managedPaths.size + (desktopPaths.size + 1) * (managedPaths.size + 1);
    if (token && port) {
      const result = await probe(resolveCallbackPort(port, undefined, env), token);
      if (result) return result;
    }
    for (const file of managedPaths) {
      signal?.throwIfAborted();
      if (desktopPaths.has(file)) continue;
      const entry = await readLoopbackCandidate(file);
      if (typeof entry?.token !== 'string' || !entry.token) continue;
      if (entry.roster !== rosterId) {
        foreign = true;
        continue;
      }
      credentials.add(entry.token);
      const entryPort = validLoopbackPort(entry.port) ? entry.port : resolveCallbackPort(port, entry, env);
      const callerToken = token && !rejected.has(credentialKey(entryPort, token)) ? token : entry.token;
      const result = await probe(entryPort, callerToken);
      if (result) return result;
    }
    // The desktop file locates the listener. Its bearer is scoped to the desktop caller.
    for (const file of desktopPaths) {
      if (!credentials.size) break;
      signal?.throwIfAborted();
      const entry = await readLoopbackCandidate(file);
      if (!validLoopbackPort(entry?.port) || (entry.roster !== undefined && entry.roster !== rosterId)) continue;
      for (const callerToken of credentials) {
        const result = await probe(entry.port, callerToken);
        if (result) return result;
      }
    }
    const fallbackPort = [port, Number(env.FUTUREAIDE_REPORT_PORT)].find(validLoopbackPort);
    if (fallbackPort || (token && !candidates.size)) {
      for (const callerToken of credentials) {
        const result = await probe(fallbackPort ?? DEFAULT_REPORT_PORT, callerToken);
        if (result) return result;
      }
    }
    return failure ?? { code: foreign ? 'report-service-foreign-roster' : 'managed-cli-token-unavailable' };
  };
  const diagnose = (code, status) => {
    const diagnostic = code + (status ? ' (HTTP ' + status + ')' : '');
    if (diagnostic !== lastDiagnostic) log(diagnostic);
    lastDiagnostic = diagnostic;
  };
  const postRpc = (auth, method, params, extra, contractHeaders) => postManagedMcpRpc({ ...auth, binding, rosterId, method, params, contractHeaders,
    signal: extra?.signal, onProgress: extra?.onProgress,
    timeoutMs: isWaitTool(params.name) ? MCP_WAIT_TRANSPORT_MS : method === 'tools/list' ? 3000 : 60000,
  });
  const throughLoopback = async (method, params, extra, verified) => {
    const reading = method === 'tools/list' || replayableLoopbackRead(params.name, params.arguments);
    const signal = extra?.signal;
    const healthAttempts = new Map();
    const rejected = new Set();
    const resolve = reuseHealth => {
      const healthByPort = new Map();
      return resolveLoopbackAuth(signal, async (port, token) => {
        if (healthByPort.has(port)) {
          const health = healthByPort.get(port);
          return health.port ? { ...health, token } : health;
        }
        const attempts = healthAttempts.get(port) ?? 0;
        // Directory discovery checks the new token itself and keeps its two-probe budget.
        if (attempts >= 2 && reuseHealth?.port === port) return { ...reuseHealth, token };
        healthAttempts.set(port, attempts + 1);
        const status = await readReportStatus({ port, expectedRoster: rosterId, requireManagement: true, signal,
          fetchImpl: fetchHealth });
        const health = status.ready ? { port, surface: status.health?.surface, version: status.health?.version }
          : { code: status.reason.code, statusCode: status.reason.status,
            transient: ['report-service-connect-failed', 'report-service-health-timeout'].includes(status.reason.code) };
        healthByPort.set(port, health);
        return status.ready ? { ...health, token } : health;
      }, rejected);
    };
    let auth = await retryLoopbackRead(() => resolve(), isTransientRead, signal);
    signal?.throwIfAborted();
    if (!auth.token) return auth;
    const discover = (candidate, contractHeaders = currentContractHeaders) => retryLoopbackRead(async () => {
      try {
        await verifyBinding();
        signal?.throwIfAborted();
        withStore(store => verifyManagedCaller(store, binding));
      } catch { return { code: 'permission-denied' }; }
      const response = await postRpc(candidate, 'tools/list', {}, extra, contractHeaders);
      signal?.throwIfAborted();
      if (response.code) return { ...response, uncertain: false };
      if (response.body.error) {
        return { ...response, code: response.body.error.data?.code ?? 'mcp-error' };
      }
      if (!ListToolsResultSchema.safeParse(response.body.result).success) {
        return { code: 'report-service-invalid-rpc', statusCode: response.statusCode };
      }
      return { tools: response.body.result.tools, contractHeaders };
    }, isTransientRead, signal);
    const invoke = async () => {
      if (method === 'tools/list') return discover(auth);
      let routed = { ...params, arguments: normalizeForwardedAliases(params.name, params.arguments) };
      let contractHeaders;
      let discovered = false;
      if (auth.surface !== FAC_SURFACE && (isPublicTool(params.name) || requiresContractDiscovery(params.name, params.arguments))) {
        let directory = await discover(auth);
        if (auth.surface !== LEGACY_SURFACE && directory.tools && needsV25Directory(directory.tools)) directory = await discover(auth, v25ContractHeaders);
        if (directory.code) return directory;
        contractHeaders = directory.contractHeaders;
        routed = { ...params, ...forwardCall(params.name, params.arguments, directory.tools) };
        discovered = true;
      }
      await verifyBinding();
      signal?.throwIfAborted();
      if (verified) withStore(store => {
        if (isBatchKick(params.name, params.arguments)) {
          if (verifyManagedCaller(store, binding).rootOwnerId === verified.rootOwnerId) return;
          throw Object.assign(new Error('The caller’s team binding changed. Reopen the active dispatch.'), { code: 'permission-denied' });
        }
        authorizeManagedTool(store, verified, params.name, params.arguments, { contract: CURRENT_CONTRACT });
      });
      let rpc = await postRpc(auth, method, routed, extra, contractHeaders);
      if (!discovered && rpc?.body?.result?.isError) {
        let unknownTool = false;
        try { unknownTool = JSON.parse(rpc.body.result.content?.[0]?.text ?? '{}')?.error?.code === 'unknown-tool'; } catch { /* ignore */ }
        if (unknownTool) {
          const directory = await discover(auth);
          if (directory.tools) {
            contractHeaders = directory.contractHeaders;
            routed = { ...params, ...forwardCall(params.name, params.arguments, directory.tools) };
            rpc = await postRpc(auth, method, routed, extra, contractHeaders);
          }
        }
      }
      const isListRequest = canonicalToolName(params.name) === 'futureaide_list'
        || (canonicalToolName(params.name) === 'futureaide_team' && resolveTeamAction(params.arguments) === 'list');
      if (rpc?.body?.result && routed.name === 'futureaide_list_agents' && isListRequest) {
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
    const { candidateLimit } = auth;
    for (let attempt = 1; attempt < candidateLimit; attempt++) {
      if (rpc.uncertain && !reading) break;
      const deniedToken = rpc.statusCode === 401 && (reading
        || (rpc.body?.id === null && rpc.body?.error?.data?.code === 'managed-cli-auth-required'));
      const foreign = rpc.statusCode === 403 && rpc.body?.id === null
        && rpc.body?.error?.data?.code === 'report-service-foreign-roster';
      if (!(rpc.notSent || deniedToken || foreign || rpc.uncertain)) break;
      rejected.add(credentialKey(auth.port, auth.token));
      const current = await resolve(method === 'tools/list' && deniedToken ? auth : undefined);
      if (!current.token) break;
      auth = current;
      rpc = await invoke();
    }
    signal?.throwIfAborted();
    return rpc;
  };

  const listTools = async ({ signal: callerSignal } = {}) => {
    const signal = requestSignal(callerSignal);
    signal.throwIfAborted();
    if (!managedEnabled) return PARENT_TOOL_DEFINITIONS;
    const allowedNow = async () => {
      try {
        await verifyBinding();
        signal.throwIfAborted();
        withStore(store => verifyManagedCaller(store, binding));
        return true;
      } catch { return false; }
    };
    if (!(await allowedNow())) {
      signal.throwIfAborted();
      return [];
    }
    const result = await throughLoopback('tools/list', {}, { signal });
    const allowed = await allowedNow();
    signal.throwIfAborted();
    if (result.code) diagnose(result.code, result.statusCode);
    else lastDiagnostic = undefined;
    return allowed ? MANAGED_TOOL_DEFINITIONS : [];
  };
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => ({ tools: await listTools(extra) }));

  const callTool = async (toolName, args = {}, extra = {}) => {
    const canonical = canonicalToolName(toolName);
    const forwardName = publicToolName(canonical);
    const outboundName = forwardName !== canonical ? forwardName : toolName;
    try {
      const signal = requestSignal(extra.signal);
      signal.throwIfAborted();
      if (managedEnabled) await verifyBinding();
      signal.throwIfAborted();
      const caller = managedEnabled ? withStore(store => {
        const who = verifyManagedCaller(store, binding, { allowFinal: canonical === 'report_parent' && args.final === true });
        args = validateManagedToolArgs(toolName, args);
        if (isBatchKick(toolName, args)) return who;
        return authorizeManagedTool(store, who, toolName, args, { contract: CURRENT_CONTRACT });
      }) : undefined;
      if (canonical === 'ask_parent') {
        parseInput(askParentSchema, args);
        const receipt = await submitCliCallback({
          roster, agentId, taskId, requestId, target,
          kind: 'ask', message: args.message, final: false,
          port, token, tokenFile, env, signal,
        });
        return { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
      }
      if (canonical === 'report_parent') {
        parseInput(reportParentSchema, args);
        const receipt = await submitCliCallback({
          roster, agentId, taskId, requestId, target,
          kind: 'report', message: args.message, final: args.final === true,
          port, token, tokenFile, env, signal,
        });
        return { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
      }
      if (caller && canonical !== 'feedback') {
        const boardPost = isBoardPost(toolName, args);
        const progressToken = extra._meta?.progressToken;
        const exitRequestId = exitRequestFor(toolName, args);
        const result = await throughLoopback('tools/call', { name: outboundName, arguments: args,
          ...(progressToken !== undefined || exitRequestId ? { _meta: { ...(progressToken !== undefined ? { progressToken } : {}),
            ...(exitRequestId ? { 'futureaide/exitRequestId': exitRequestId } : {}) } } : {}) }, {
          signal, onProgress: params => extra.sendNotification?.({ method: 'notifications/progress', params }).catch(() => {}),
        }, caller);
        if (result.body?.result) return result.body.result;
        if (exitRequestId && result.uncertain) {
          const recovered = withStore(store => {
            const live = verifyManagedCaller(store, binding);
            return confirmedExitResult(store.readExitReceipt(live.ownerId, exitRequestId, live.callerAgentId), exitRequestId, args);
          });
          if (recovered) return recovered;
        }
        if (result.body?.error) {
          const code = result.code === 'managed-cli-token-rejected' ? result.code
            : result.body.error.data?.code ?? 'mcp-error';
          throw Object.assign(new Error(loopbackFailureMessage(code, result.statusCode)), { code });
        }
        signal.throwIfAborted();
        const offline = ['managed-cli-token-unavailable', 'report-service-connect-failed', 'report-service-callback-only'].includes(result.code);
        if (offline && (boardPost || isBoardRead(toolName, args))) return withStore(store => {
          if (!boardPost) {
            const current = authorizeManagedTool(store, caller, toolName, args);
            const board = store.listBoardMessages(current.rootOwnerId, { limit: args.limit, afterSeq: args.after_seq });
            return { content: [{ type: 'text', text: JSON.stringify(compactBoardRead(restrictManagedBoard(store, current, board))) }] };
          }
          if (typeof store.postManagedBoardMessage !== 'function') {
            throw Object.assign(new Error('This roster cannot authorize an offline board write.'), { code: 'report-service-unavailable' });
          }
          const saved = store.postManagedBoardMessage(() => {
            const current = authorizeManagedTool(store, caller, toolName, args);
            const { mentions, routed } = managedBoardRoutes(store, current, args);
            return {
              rootOwnerId: current.rootOwnerId, author: current.callerPath,
              authorAgentId: current.callerAgentId,
              authorTaskId: current.callerTaskId, authorRequestId: current.callerRequestId,
              text: args.message, mentions, routed, urgent: args.urgent === true,
            };
          });
          return { content: [{ type: 'text', text: JSON.stringify(compactBoardPost({ ...saved, posted: true })) }] };
        });
        diagnose(result.code, result.statusCode);
        const code = result.uncertain && !replayableLoopbackRead(toolName, args)
          ? 'write-outcome-unknown' : result.code ?? 'report-service-unavailable';
        throw Object.assign(new Error(loopbackFailureMessage(code, result.statusCode)), { code });
      }
      if (canonical === 'feedback') {
        parseInput(managedFeedbackSchema, args);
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
      if (canonical !== 'feedback' && typeof error?.code === 'string') {
        recentErr = { tool: outboundName, code: error.code, at: new Date().toISOString() };
      }
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: {
              code: error?.code ?? 'operation-failed',
              message: canonical === 'feedback' ? 'Feedback could not be submitted.' : String(error?.message ?? error),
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
