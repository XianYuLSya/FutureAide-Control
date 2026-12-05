// Loopback stdio MCP forwarder for Antigravity sessions calling into FutureAide Control's
// shared loopback report service on 127.0.0.1:<port>/mcp.
//
// Key design properties:
//   1. Uses ONLY `node:http` directly to `127.0.0.1` so proxy environment variables
//      (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`) can NEVER intercept loopback traffic.
//   2. Authenticates every request with the local Bearer token read from
//      `antigravity-caller.json` plus `x-futureaide-caller: antigravity`,
//      `x-antigravity-conversation-id`, and `x-antigravity-workspace`.
//   3. Resolves the active Antigravity workspace dynamically via `ANTIGRAVITY_WORKSPACE`,
//      MCP `roots/list` from the connected client, or `cwd` fallback.
//   4. On-demand monitor wake: because `scoped-worker.mjs` idles out cleanly after 30s,
//      wakes the shared monitor via `ensureSharedMonitor` (which strips proxy vars via
//      `cleanProxyEnv()`) when allowed (`coldStartMonitor !== false`). Users requiring
//      strict cross-tree air-gap isolation can disable cold-starting via `--no-cold-start`
//      or `antigravityColdStartMonitor: false` in config.json.
//   5. Supports streaming SSE + `notifications/progress` forwarding for `futureaide_wait_agents`
//      and bounded 2s timeout handling for `futureaide_feedback`.
import { existsSync } from 'node:fs';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from './config.mjs';
import { DEFAULT_DISCOVERY_WAIT_MS, ensureBootstrapMonitor } from './claude-report-bootstrap.mjs';
import { createCliCallbackServer, createSseRpcReader, exitRequestFor, inspectLostExit,
  ReleasingStdioServerTransport, rosterIdentityFromPath } from './cli-callback-bridge.mjs';
import { currentContractHeaders, v25ContractHeaders, isPublicTool, projectPublicTools, needsV25Directory, forwardCall, isForwardedFeedback,
  isWaitTool, readOnlyCall, requiresContractDiscovery, validateCurrentToolArgs, PARENT_TOOL_DEFINITIONS,
  SERVER_INSTRUCTIONS, SERVER_VERSION, MCP_WAIT_TRANSPORT_MS } from './tool-contract.mjs';
import { reportPort, rosterIdentity } from './report-endpoint.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import { discoveryBudget, discoveryUnavailable, idleCleanupEnabled, observeDiscovery, pollDiscovery,
  shareDiscovery, untilAborted, verifiedTools } from './bootstrap-discovery.mjs';

export const BOOTSTRAP_NAME = 'futureaide-antigravity-bridge';
export const BOOTSTRAP_VERSION = SERVER_VERSION;
export const DEFAULT_PORT = 17654;
export const HTTP_PATH = '/mcp';
export const TOKEN_FILENAME = 'antigravity-caller.json';
export const INSTRUCTIONS = SERVER_INSTRUCTIONS;

export const MANAGED_PARENT_TOOLS = Object.freeze(PARENT_TOOL_DEFINITIONS.filter(tool => tool.name !== 'feedback'));

export function resolveManagedCliBinding(env = process.env) {
  if (env?.FUTUREAIDE_MANAGED_CLI !== '1') return null;
  const agentId = typeof env.FUTUREAIDE_PARENT_AGENT_ID === 'string' ? env.FUTUREAIDE_PARENT_AGENT_ID.trim() : '';
  const taskId = typeof (env.FUTUREAIDE_PARENT_TASK_ID ?? env.FUTUREAIDE_TASK_ID) === 'string'
    ? (env.FUTUREAIDE_PARENT_TASK_ID ?? env.FUTUREAIDE_TASK_ID).trim()
    : '';
  const requestId = typeof (env.FUTUREAIDE_PARENT_REQUEST_ID ?? env.FUTUREAIDE_RUN_ID) === 'string'
    ? (env.FUTUREAIDE_PARENT_REQUEST_ID ?? env.FUTUREAIDE_RUN_ID).trim()
    : '';
  if (!agentId || !taskId || !requestId) return null;
  const ownerId = typeof env.FUTUREAIDE_CALLER_OWNER_ID === 'string' && env.FUTUREAIDE_CALLER_OWNER_ID.trim()
    ? env.FUTUREAIDE_CALLER_OWNER_ID.trim()
    : undefined;
  const workspace = typeof env.FUTUREAIDE_CALLER_WORKSPACE === 'string' && env.FUTUREAIDE_CALLER_WORKSPACE.trim()
    ? env.FUTUREAIDE_CALLER_WORKSPACE.trim()
    : undefined;
  const roster = typeof env.FUTUREAIDE_ROSTER_PATH === 'string' && env.FUTUREAIDE_ROSTER_PATH.trim()
    ? env.FUTUREAIDE_ROSTER_PATH.trim()
    : undefined;
  const target = typeof env.FUTUREAIDE_MANAGED_TARGET === 'string' && env.FUTUREAIDE_MANAGED_TARGET.trim()
    ? env.FUTUREAIDE_MANAGED_TARGET.trim()
    : 'agy-cli';
  return { agentId, taskId, requestId, ownerId, workspace, roster, target };
}

export const READ_ONLY_TOOLS = Object.freeze([
  'futureaide_status',
  'futureaide_list_agents',
  'futureaide_agent_changes',
  'futureaide_inspect_agent',
  'futureaide_read_report',
  'futureaide_board_read',
]);

export function mayRetry(name, args = {}) {
  return !isWaitTool(name) && readOnlyCall(name, args);
}

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

const failure = (code, message, extra = {}) => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: { code, message, ...extra } }) }],
});

const parsePort = value => {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
  }
  return undefined;
};

/**
 * Parse CLI flags: `--config <path>`, `--token-file <path>`, `--port <number>`,
 * `--no-cold-start`, `--cold-start`.
 */
export function parseBootstrapArgs(argv = process.argv.slice(2)) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--config' && argv[index + 1]) {
      result.configPath = argv[++index];
    } else if (arg === '--token-file' && argv[index + 1]) {
      result.tokenFile = argv[++index];
    } else if (arg === '--port' && argv[index + 1]) {
      const parsed = parsePort(argv[++index]);
      if (parsed === undefined) throw new Error(`Invalid --port value: ${argv[index]}`);
      result.port = parsed;
    } else if (arg === '--no-cold-start') {
      result.coldStartMonitor = false;
    } else if (arg === '--cold-start') {
      result.coldStartMonitor = true;
    }
  }
  return result;
}

/**
 * Extract Antigravity conversation ID from incoming MCP request `_meta` or environment.
 */
export function resolveConversationId(request, extra, env = process.env) {
  if (env.FUTUREAIDE_MANAGED_CLI === '1') return undefined;
  const meta = request?.params?._meta ?? extra?._meta;
  const fromMeta = typeof meta?.['antigravity.google/conversation_id'] === 'string'
    ? meta['antigravity.google/conversation_id'].trim() : '';
  if (fromMeta) return fromMeta;
  const fromEnv = typeof env?.ANTIGRAVITY_CONVERSATION_ID === 'string'
    ? env.ANTIGRAVITY_CONVERSATION_ID.trim() : '';
  if (fromEnv) return fromEnv;
  return undefined;
}

/**
 * Convert an MCP `file://` root URI to a local filesystem path when valid.
 */
export function rootUriToPath(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return undefined;
  const trimmed = uri.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try { return path.resolve(fileURLToPath(trimmed)); }
    catch { return undefined; }
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : undefined;
}

const conversationSummaryCache = new Map();

/**
 * Look up the active workspace (and title) of an Antigravity conversation from
 * `~/.gemini/antigravity/conversation_summaries.db` when `ANTIGRAVITY_WORKSPACE`
 * is not explicitly provided (e.g. global plugin MCP spawn).
 */
export function resolveAntigravityConversationInfo(conversationId, { env = process.env, summaryDbPath } = {}) {
  if (typeof conversationId !== 'string') return undefined;
  const id = conversationId.trim();
  if (!id || id === '__discovery__' || id.startsWith('managed-cli:')) return undefined;
  const cached = conversationSummaryCache.get(id);
  if (cached && Date.now() - cached.at < 30000) return cached.value;

  const appDataDir = (typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim())
    ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
    : path.join(homedir(), '.gemini', 'antigravity');
  const dbPath = summaryDbPath || path.join(appDataDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return undefined;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(
      'SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
    ).get(id);
    if (!row) return undefined;
    let workspace;
    if (typeof row.workspace_uris === 'string' && row.workspace_uris.trim()) {
      const uris = JSON.parse(row.workspace_uris);
      if (Array.isArray(uris)) {
        workspace = uris.map(rootUriToPath).find(Boolean);
      }
    }
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined;
    const value = workspace || title ? { ...(workspace ? { workspace } : {}), ...(title ? { title } : {}) } : undefined;
    if (value?.workspace) conversationSummaryCache.set(id, { at: Date.now(), value });
    return value;
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * Build ordered candidate paths for `antigravity-caller.json`.
 */
export function resolveTokenFileCandidates({ tokenFile, config, env = process.env } = {}) {
  const candidates = [];
  const push = candidate => {
    if (typeof candidate === 'string' && candidate.trim()) {
      const resolved = path.resolve(candidate.trim());
      if (!candidates.includes(resolved)) candidates.push(resolved);
    }
  };
  push(tokenFile);
  push(env?.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE);
  push(config?.antigravityCallerTokenFile);
  if (config?.stateDirectory) push(path.join(config.stateDirectory, TOKEN_FILENAME));
  if (config?.configFile) push(path.join(path.dirname(config.configFile), TOKEN_FILENAME));
  return candidates;
}

/**
 * Read the first readable valid `antigravity-caller.json` from candidate paths.
 */
export async function readCallerTokenFile(candidates = [], { read = readFile, signal } = {}) {
  for (const filePath of candidates) {
    let raw;
    try { raw = await read(filePath, signal ? { encoding: 'utf8', signal } : 'utf8'); }
    catch { signal?.throwIfAborted(); continue; }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token.trim()) {
        return {
          filePath,
          token: parsed.token.trim(),
          port: parsePort(parsed.port),
          pid: parsed.pid,
          updatedAt: parsed.updatedAt,
        };
      }
    } catch { /* ignore corrupt candidate and continue */ }
  }
  return undefined;
}

/**
 * Resolve loopback target port and caller auth token from CLI options, env, config, and token file.
 */
export async function resolveEndpoint({
  configPath,
  tokenFile,
  port,
  env = process.env,
  load = loadConfig,
  read = readFile,
  signal,
} = {}) {
  let config;
  const effectiveConfigPath = configPath
    || env?.FUTUREAIDE_CONFIG
    || env?.DSH_CONTROL_CONFIG
    || env?.FUTUREAIDE_CONTROL_CONFIG;
  try {
    config = await load(effectiveConfigPath);
  } catch {
    config = undefined;
  }
  signal?.throwIfAborted();
  const explicitPort = parsePort(port);
  const candidates = resolveTokenFileCandidates({ tokenFile, config, env });
  const auth = await readCallerTokenFile(candidates, { read, signal });
  const resolvedPort = explicitPort
    ?? auth?.port
    ?? parsePort(config?.reportPort)
    ?? parsePort(env?.FUTUREAIDE_REPORT_PORT)
    ?? (config ? reportPort(config, env) : undefined)
    ?? DEFAULT_PORT;
  return {
    config,
    port: resolvedPort,
    token: auth?.token,
    tokenFile: auth?.filePath ?? candidates[0],
    candidates,
  };
}

/**
 * Probe `GET http://127.0.0.1:<port>/healthz` strictly via `node:http` (bypassing proxies).
 */
export function probeLoopbackHealth({ port, expectedRoster, timeoutMs = 1000, signal } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/healthz',
      method: 'GET',
      headers: { accept: 'application/json' },
      signal,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          finish({ ready: false, reason: { code: 'report-service-http-error', status: res.statusCode } });
          return;
        }
        try {
          const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (info?.ok !== true) {
            finish({ ready: false, reason: { code: 'report-service-invalid-health' } });
            return;
          }
          if (expectedRoster !== undefined && info.roster !== expectedRoster) {
            finish({ ready: false, reason: { code: 'report-service-foreign-roster' }, health: info });
            return;
          }
          finish({ ready: true, health: info });
        } catch {
          finish({ ready: false, reason: { code: 'report-service-invalid-health' } });
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish({ ready: false, reason: { code: 'report-service-health-timeout' } });
    });
    req.once('error', () => {
      finish({ ready: false, reason: { code: 'report-service-connect-failed' } });
    });
    req.end();
  });
}

function parseRpcHttpBody(text) {
  try { return JSON.parse(text.trim()); }
  catch { return undefined; }
}

/**
 * Send one JSON-RPC POST to `http://127.0.0.1:<port>/mcp` strictly via `node:http`.
 * Resolves an SSE response as soon as its matching terminal frame arrives.
 * Forwards `notifications/progress` events live when a callback is supplied.
 */
export function postLoopbackJsonRpc({
  port,
  token,
  conversationId,
  workspace,
  body,
  timeoutMs = 60000,
  signal,
  onProgress,
  agent,
  contractHeaders = currentContractHeaders,
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR', connected: false }));
      return;
    }
    const payload = JSON.stringify(body);
    const asciiWorkspace = typeof workspace === 'string' && /^[\x20-\x7e]+$/.test(workspace) ? workspace : undefined;
    const headers = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'x-futureaide-caller': 'antigravity',
      ...contractHeaders,
      'x-antigravity-conversation-id': conversationId,
      ...(workspace ? { 'x-antigravity-workspace-b64': Buffer.from(workspace, 'utf8').toString('base64') } : {}),
      ...(asciiWorkspace ? { 'x-antigravity-workspace': asciiWorkspace } : {}),
    };
    let connected = false;
    let settled = false;
    let discardResponse;
    const done = fn => value => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      req.off('timeout', expire);
      discardResponse?.();
      discardResponse = undefined;
      fn(value);
    };
    const finish = done(resolve);
    const fail = done(reject);
    const onError = error => {
      if (settled) return;
      if (error instanceof Error) error.connected = connected;
      fail(error);
      req.destroy();
    };
    const disconnect = () => {
      if (!settled) onError(Object.assign(new Error('The loopback response was interrupted.'), { code: 'ECONNRESET' }));
    };

    const req = http.request({
      host: '127.0.0.1',
      port,
      path: HTTP_PATH,
      method: 'POST',
      headers,
      ...(agent ? { agent } : {}),
    }, res => {
      connected = true;
      const status = res.statusCode ?? 0;
      const headers = res.headers;
      const streaming = String(headers['content-type'] ?? '').toLowerCase().includes('text/event-stream');
      const chunks = [];
      const reader = streaming ? createSseRpcReader({
        id: body.id, onProgress, allowNullErrorId: status < 200 || status >= 300,
        onReply: reply => {
          finish({ status, headers, body: reply });
          if (!res.complete) req.destroy();
        },
      }) : undefined;
      const read = reader?.read ?? (chunk => { chunks.push(chunk); });
      const end = () => {
        if (reader) {
          // Also accept an EOF-terminated terminal line from an older listener.
          reader.read('\n\n');
          if (!settled) finish({ status, headers });
        } else {
          const raw = chunks.join('');
          finish({ status, headers, body: parseRpcHttpBody(raw), raw });
        }
      };
      discardResponse = () => {
        res.off('data', read);
        res.off('end', end);
        reader?.clear();
        chunks.length = 0;
      };
      res.setEncoding('utf8');
      res.on('data', read);
      res.once('end', end);
      res.once('aborted', disconnect);
      res.once('error', onError);
      res.once('close', () => {
        res.off('aborted', disconnect);
        res.off('error', onError);
        disconnect();
      });
    });

    const onAbort = () => {
      const error = signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      onError(error);
    };
    const expire = () => onError(Object.assign(
      new Error(`Timed out waiting for FutureAide report service on 127.0.0.1:${port}.`), { code: 'ETIMEDOUT' },
    ));
    signal?.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      req.setTimeout(timeoutMs, expire);
    }
    req.once('error', onError);
    req.once('close', () => {
      req.off('error', onError);
      disconnect();
    });
    req.once('finish', () => { connected = true; });
    req.end(payload);
  });
}

/**
 * Create a thin forwarding MCP server that delegates list and call to the provided handlers.
 */
export function createForwardServer({ fetchTools, callTool, onRootsChanged, instructions = INSTRUCTIONS }) {
  const server = new Server(
    { name: BOOTSTRAP_NAME, version: BOOTSTRAP_VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions },
  );
  server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => ({
    tools: await fetchTools(request, extra),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await callTool(request.params.name, request.params.arguments ?? {}, request, extra);
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      ...(result?.isError ? { isError: true } : {}),
      ...(result?.structuredContent ? { structuredContent: result.structuredContent } : {}),
    };
  });
  if (typeof onRootsChanged === 'function') {
    server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
      onRootsChanged();
    });
  }
  return server;
}

/**
 * Start the Antigravity-to-FutureAide stdio forwarder bridge.
 * Wakes the shared monitor on demand (with `cleanProxyEnv()`) when `coldStartMonitor` is
 * enabled; when `coldStartMonitor` is explicitly `false`, never spawns any process.
 */
export async function startAntigravityCallerBridge({
  configPath,
  tokenFile,
  port,
  coldStartMonitor = undefined,
  inputSignal = undefined,
  waitMs = DEFAULT_DISCOVERY_WAIT_MS,
  pollMs = 200,
  env = process.env,
  cwd = process.cwd(),
  load = loadConfig,
  read = readFile,
  request = postLoopbackJsonRpc,
  health = probeLoopbackHealth,
  ensure = ensureBootstrapMonitor,
  storeFor,
  timeoutMs = 60000,
  log = message => process.stderr.write(`[${BOOTSTRAP_NAME}] ${message}\n`),
} = {}) {
  if (env.FUTUREAIDE_MANAGED_CLI === '1') {
    const binding = resolveManagedCliBinding(env);
    if (!binding) throw new Error('Missing managed Antigravity CLI dispatch.');
    const server = new Server({ name: 'futureaide', version: SERVER_VERSION },
      { capabilities: { tools: {} }, instructions: 'Use ask_parent for questions and report_parent with final: true for the completed task.' });
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, inputSignal].filter(Boolean));
    let config;
    let pending;
    let callback;
    let tools = 0;
    const callbackBridge = async callerSignal => {
      const active = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
      return untilAborted(active, () => pending ??= (async () => {
        config = await load(configPath).catch(() => undefined);
        signal.throwIfAborted();
        const roster = binding.roster ?? (config?.stateDirectory && path.join(config.stateDirectory, 'roster.sqlite'));
        callback = createCliCallbackServer({ ...binding, roster, configFile: configPath,
          tokenFile: tokenFile ?? config?.antigravityCallerTokenFile, port, env, log, inputSignal: signal });
        return callback;
      })());
    };
    const listTools = async (extra = {}) => {
      const list = await (await callbackBridge(extra.signal)).listTools(extra);
      tools = list.length;
      return list;
    };
    const callTool = async (name, args, extra = {}) => (await callbackBridge(extra.signal)).callTool(name, args, extra);
    server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => ({ tools: await listTools(extra) }));
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => callTool(request.params.name,
      request.params.arguments, { ...extra, _meta: request.params._meta }));
    let closing;
    const close = () => {
      lifetime.abort();
      return closing ??= callback?.close();
    };
    const closeTransport = server.close.bind(server);
    server.close = async () => {
      await closeTransport();
      await close();
    };
    server.onclose = () => { void close(); };
    return { server, close: () => server.close(), listTools, callTool, port,
      get tools() { return tools; }, get ready() { return tools > 0; },
      fetchTools: listTools, listRemoteTools: async () => ({ ok: true, tools: await listTools() }),
      get idleSessionCleanup() { return config?.idleSessionCleanup !== false; },
      inputCleanupEnabled: () => config ? config.idleSessionCleanup !== false : idleCleanupEnabled(load, configPath) };
  }
  let nextRpcId = 1;
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  const activeWaits = new Set();
  const explicitWorkspace = (typeof env?.ANTIGRAVITY_WORKSPACE === 'string' && env.ANTIGRAVITY_WORKSPACE.trim())
    ? env.ANTIGRAVITY_WORKSPACE.trim()
    : undefined;
  let cachedRootWorkspace;
  let rootWorkspaceChecked = false;
  const stores = new Map();
  let latestEndpoint;
  const lifetime = new AbortController();
  const discoverySignal = AbortSignal.any([lifetime.signal, inputSignal].filter(Boolean));
  const shareList = shareDiscovery();
  const shareWake = shareDiscovery();
  const wakingEndpoints = new Map();
  const currentEndpoint = async signal => {
    const endpoint = await resolveEndpoint({ configPath, tokenFile, port, env, load, read, signal });
    signal?.throwIfAborted();
    latestEndpoint = endpoint;
    return endpoint;
  };

  const allowColdStart = config => {
    if (typeof coldStartMonitor === 'boolean') return coldStartMonitor;
    if (env?.FUTUREAIDE_ANTIGRAVITY_COLD_START_MONITOR === '0'
      || env?.FUTUREAIDE_ANTIGRAVITY_COLD_START_MONITOR === 'false') return false;
    if (config && typeof config.antigravityColdStartMonitor === 'boolean') {
      return config.antigravityColdStartMonitor;
    }
    return true;
  };

  const unavailableMessage = (targetPort, detail, coldStartAllowed) =>
    `The FutureAide loopback report service is not reachable on 127.0.0.1:${targetPort} (${detail}). `
    + (coldStartAllowed
      ? 'Check your FutureAide configuration and ensure Node.js can launch the shared monitor.'
      : 'Ensure the FutureAide monitor (Codex Desktop or Claude Desktop) is running; monitor cold-start is disabled.');

  const getStore = config => {
    if (!config?.stateDirectory || !storeFor) return undefined;
    if (!stores.has(config.stateDirectory)) {
      stores.set(config.stateDirectory, storeFor(config));
    }
    return stores.get(config.stateDirectory);
  };
  const rosterFor = (config, observe = false) => {
    if (!config?.stateDirectory) return undefined;
    const store = stores.get(config.stateDirectory) ?? (!observe && storeFor ? getStore(config) : undefined);
    return store ? rosterIdentity(store) : rosterIdentityFromPath(path.join(config.stateDirectory, 'roster.sqlite'));
  };

  /**
   * Ensure the loopback report service is reachable and has published a valid token.
   * Only spawns the shared monitor when `allowColdStart(config)` is true.
   */
  const prepareEndpoint = async ({ forceRefresh = false } = {}) => {
    let endpoint = await currentEndpoint();
    const canWake = allowColdStart(endpoint.config);
    if (!forceRefresh && endpoint.token) {
      if (!canWake) return { ok: true, endpoint };
      let expectedRoster;
      try { expectedRoster = rosterFor(endpoint.config); } catch { expectedRoster = undefined; }
      const probe = await health({ port: endpoint.port, expectedRoster });
      if (probe?.ready === true) return { ok: true, endpoint };
      if (probe?.reason?.code === 'report-service-foreign-roster') {
        return {
          ok: false,
          code: 'report-service-unavailable',
          message: unavailableMessage(endpoint.port, 'port serves a different FutureAide roster', canWake),
          endpoint,
        };
      }
    }
    if (!canWake) {
      if (!endpoint.token) {
        return {
          ok: false,
          code: 'report-service-unavailable',
          message: unavailableMessage(endpoint.port, 'antigravity-caller.json not found', false),
          endpoint,
        };
      }
      return { ok: true, endpoint };
    }
    if (!endpoint.config) {
      return {
        ok: false,
        code: 'report-service-unavailable',
        message: unavailableMessage(endpoint.port, 'FutureAide configuration not found', true),
        endpoint,
      };
    }

    let expectedRoster;
    try {
      expectedRoster = rosterFor(endpoint.config);
    } catch (error) {
      return {
        ok: false,
        code: 'report-service-unavailable',
        message: unavailableMessage(endpoint.port, error?.message ?? 'failed to open roster', true),
        endpoint,
      };
    }

    const initialProbe = await health({ port: endpoint.port, expectedRoster });
    if (initialProbe?.ready === true) {
      endpoint = await currentEndpoint();
      if (endpoint.token) return { ok: true, endpoint };
    } else if (initialProbe?.reason?.code === 'report-service-foreign-roster') {
      return {
        ok: false,
        code: 'report-service-unavailable',
        message: unavailableMessage(endpoint.port, 'port serves a different FutureAide roster', true),
        endpoint,
      };
    } else {
      try {
        const started = await ensure(endpoint.config, getStore(endpoint.config), { signal: lifetime.signal });
        if (started === false) log('this build cannot start the shared monitor here');
      } catch (error) {
        log(`shared monitor did not start (${error?.code ?? error?.message ?? error})`);
      }
    }

    const deadline = Date.now() + waitMs;
    let lastDetail = initialProbe?.reason?.code ?? (endpoint.token ? 'service-starting' : 'antigravity-caller.json not found');
    while (Date.now() < deadline) {
      endpoint = await currentEndpoint();
      const probe = await health({ port: endpoint.port, expectedRoster });
      if (probe?.ready === true && endpoint.token) {
        return { ok: true, endpoint };
      }
      if (probe?.reason?.code === 'report-service-foreign-roster') {
        lastDetail = 'port serves a different FutureAide roster';
        break;
      }
      lastDetail = probe?.ready === true ? 'antigravity-caller.json not written yet' : (probe?.reason?.code ?? 'report-service-unavailable');
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await pause(Math.min(pollMs, remaining));
    }
    return {
      ok: false,
      code: 'report-service-unavailable',
      message: unavailableMessage(endpoint.port, lastDetail, true),
      endpoint,
    };
  };

  let server;
  const summaryWorkspaceFor = conversationId => explicitWorkspace
    ?? resolveAntigravityConversationInfo(conversationId, { env })?.workspace;
  const resolveRootsWorkspace = async budget => {
    if (rootWorkspaceChecked) return cachedRootWorkspace ?? cwd;
    if (server && typeof server.listRoots === 'function' && server.getClientCapabilities?.()?.roots) {
      const roots = discoveryBudget(Math.min(2000, budget?.remaining() ?? 2000), budget?.signal, discoverySignal);
      try {
        const result = await untilAborted(roots.signal,
          () => server.listRoots({}, { signal: roots.signal, timeout: roots.remaining() }));
        const firstRoot = Array.isArray(result?.roots)
          ? result.roots.map(item => rootUriToPath(item?.uri)).find(Boolean)
          : undefined;
        if (firstRoot) {
          cachedRootWorkspace = firstRoot;
          rootWorkspaceChecked = true;
          return cachedRootWorkspace;
        }
      } catch { budget?.signal.throwIfAborted(); }
      finally { roots.close(); }
      rootWorkspaceChecked = true;
    }
    return cwd;
  };
  const resolveWorkspace = async conversationId => summaryWorkspaceFor(conversationId) ?? await resolveRootsWorkspace();

  const sendRpc = async (endpoint, conversationId, workspace, rpcMethod, params, {
    requestTimeoutMs = timeoutMs,
    signal,
    onProgress,
    useAgent = true,
    contractHeaders,
  } = {}) => {
    const id = nextRpcId++;
    return request({
      port: endpoint.port,
      token: endpoint.token,
      conversationId,
      workspace,
      body: { jsonrpc: '2.0', id, method: rpcMethod, params },
      timeoutMs: requestTimeoutMs,
      contractHeaders,
      signal: AbortSignal.any([signal, lifetime.signal].filter(Boolean)),
      ...(onProgress ? { onProgress } : {}),
      ...(useAgent ? { agent: httpAgent } : {}),
    });
  };

  let discovery;
  let initialized = false;
  const configured = configPath || env.FUTUREAIDE_CONFIG || env.DSH_CONTROL_CONFIG
    || env.FUTUREAIDE_CONTROL_CONFIG;
  const scopeFor = (endpoint, conversationId, workspace, observe = false) => {
    // A direct token/port connection without an explicit config does not
    // attach to the default installation's roster.
    const config = configured || allowColdStart(endpoint.config) ? endpoint.config : undefined;
    const roster = rosterFor(config, observe);
    const target = [endpoint.port, roster, config?.stateDirectory];
    return { roster, wakeKey: JSON.stringify(target),
      key: JSON.stringify([...target, endpoint.token, conversationId, workspace]) };
  };
  const observer = observeDiscovery({ signal: discoverySignal, pollMs, notify: async result => {
    const changed = discovery?.key !== result.key
      || JSON.stringify(discovery.published) !== JSON.stringify(result.published);
    discovery = result;
    if (changed) await server.sendToolListChanged();
  } });
  const readDirectory = async (endpoint, conversationId, workspace, options) => {
    const read = contractHeaders => sendRpc(endpoint, conversationId, workspace, 'tools/list', {}, { ...options, contractHeaders });
    const valid = response => response.status >= 200 && response.status < 300 && !response.body?.error
      && verifiedTools(response.body?.result?.tools);
    let contractHeaders = currentContractHeaders;
    let response = await read(contractHeaders);
    let tools = valid(response);
    if (tools && needsV25Directory(tools)) {
      contractHeaders = v25ContractHeaders;
      response = await read(contractHeaders);
      tools = valid(response);
    }
    return { status: response.status, tools, contractHeaders };
  };
  const listAt = async (endpoint, conversationId, workspace, budget, cached) => {
    if (!endpoint.token) return;
    const attempt = cached ? discoveryBudget(Math.min(1000, budget.remaining()), budget.signal) : budget;
    try {
      const response = await untilAborted(attempt.signal, () => readDirectory(endpoint, conversationId, workspace, {
        signal: attempt.signal, requestTimeoutMs: Math.min(timeoutMs, attempt.remaining()), useAgent: false,
      }));
      if (response.status === 401 || response.status === 403) {
        if (discovery === cached) discovery = undefined;
        return;
      }
      if (response.status >= 500) return cached;
      const published = response.tools && verifiedTools(projectPublicTools(response.tools));
      if (published) return { ok: true, tools: response.tools, published, contractHeaders: response.contractHeaders, endpoint };
      if (discovery === cached) discovery = undefined;
    } catch { return cached; }
    finally { if (cached) attempt.close(); }
  };
  const probeList = async (endpoint, conversationId, workspace, budget, wake) => {
    const scope = scopeFor(endpoint, conversationId, workspace, !wake);
    const cached = discovery?.key === scope.key ? discovery : undefined;
    let probe;
    try {
      probe = await health({ port: endpoint.port, expectedRoster: scope.roster,
        timeoutMs: Math.min(1000, budget.remaining()), signal: budget.signal });
    } catch { probe = { ready: false }; }
    budget.signal.throwIfAborted();
    if (probe?.reason?.code === 'report-service-foreign-roster') {
      if (discovery === cached) discovery = undefined;
      return;
    }
    if (!probe?.ready) {
      if (cached) return cached;
      if (wake && endpoint.config && allowColdStart(endpoint.config)) await wake(endpoint, scope);
      return;
    }
    const result = await listAt(endpoint, conversationId, workspace, budget, cached);
    return result && { ...result, key: scope.key };
  };
  const listRemoteTools = async (req, extra) => {
    const conversationId = resolveConversationId(req, extra, env) ?? '__discovery__';
    // A half-closed input can still receive replies to requests already accepted.
    const budget = discoveryBudget(waitMs, lifetime.signal, extra?.signal);
    let workspace;
    let summaryWorkspace;
    let wakeKey;
    try {
      budget.signal.throwIfAborted();
      // A read of the native WAL database can create its shared-memory sidecar.
      // Resolve the summary in the foreground, then reuse its workspace for observation.
      summaryWorkspace = summaryWorkspaceFor(conversationId);
      const endpoint = await untilAborted(budget.signal, () => currentEndpoint(budget.signal));
      workspace = summaryWorkspace ?? await resolveRootsWorkspace(budget);
      const scope = scopeFor(endpoint, conversationId, workspace);
      wakeKey = scope.wakeKey;
      let wakeState = wakingEndpoints.get(wakeKey);
      if (!wakeState) {
        wakeState = { readers: 0 };
        wakingEndpoints.set(wakeKey, wakeState);
      }
      wakeState.readers++;
      const listed = await shareList(scope.key, budget, async shared => {
        let target = endpoint;
        const wake = async (current, currentScope) => {
          if (wakeState.finished || currentScope.wakeKey !== scope.wakeKey) return;
          await shareWake(currentScope.wakeKey, shared, wakeBudget =>
            ensure(current.config, getStore(current.config), { signal: wakeBudget.signal }))
            .catch(error => log(`shared monitor did not start (${error?.code ?? 'unavailable'})`));
          if (!shared.signal.aborted) wakeState.finished = true;
        };
        return pollDiscovery(async () => {
          const current = target ?? await currentEndpoint(shared.signal);
          target = undefined;
          return probeList(current, conversationId, workspace, shared, wake);
        }, shared, pollMs);
      });
      observer.stop();
      discovery = listed;
      return listed;
    } catch (error) {
      if (lifetime.signal.aborted || extra?.signal?.aborted) throw error;
      if (initialized && extra) observer.start(JSON.stringify([conversationId, workspace]), async readBudget => {
        const endpoint = await currentEndpoint(readBudget.signal);
        const currentWorkspace = workspace ?? summaryWorkspace ?? await resolveRootsWorkspace(readBudget);
        return probeList(endpoint, conversationId, currentWorkspace, readBudget);
      });
      return { ok: false, code: 'report-service-unavailable', error: discoveryUnavailable(), endpoint: latestEndpoint };
    } finally {
      const wakeState = wakingEndpoints.get(wakeKey);
      if (wakeState && --wakeState.readers === 0) wakingEndpoints.delete(wakeKey);
      budget.close();
    }
  };
  const fetchTools = async (req, extra) => {
    const listed = await listRemoteTools(req, extra);
    if (!listed.ok) throw listed.error;
    return listed.published;
  };

  const routeCall = async (name, args, endpoint, conversationId, workspace, signal) => {
    const { key } = scopeFor(endpoint, conversationId, workspace);
    const refresh = requiresContractDiscovery(name, args);
    if (key !== discovery?.key && !isPublicTool(name) && !refresh) return { input: forwardCall(name, args) };
    if (key !== discovery?.key || refresh) {
      const budget = discoveryBudget(waitMs, lifetime.signal, signal);
      try {
        const result = await listAt(endpoint, conversationId, workspace, budget);
        if (!result) throw discoveryUnavailable();
        discovery = { ...result, key };
      } finally { budget.close(); }
    }
    return { input: forwardCall(name, args, discovery.tools), contractHeaders: discovery.contractHeaders };
  };

  const callTool = async (name, args = {}, req, extra) => {
    try { args = validateCurrentToolArgs(name, args); }
    catch (error) { return failure(error.code, error.message, { operation: name }); }
    const conversationId = resolveConversationId(req, extra, env);
    if (!conversationId) {
      return failure(
        'calling-context-unavailable',
        'Antigravity conversation ID is missing (expected _meta["antigravity.google/conversation_id"] or ANTIGRAVITY_CONVERSATION_ID).',
        { operation: name },
      );
    }

    if (isForwardedFeedback(name, args)) {
      let sent = false;
      let expired = false;
      let timer;
      const unknown = () => failure(
        'write-outcome-unknown',
        'This feedback may already have been saved. Ask the secretary to check the local feedback inbox; do not resend.',
        { operation: name },
      );
      const unavailable = () => ({
        content: [{ type: 'text', text: JSON.stringify({ saved: false, code: 'feedback-unavailable' }) }],
      });
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          expired = true;
          resolve(sent ? unknown() : unavailable());
        }, 2000);
      });
      const work = (async () => {
        try {
          const prepared = await prepareEndpoint();
          if (!prepared.ok || expired) return unavailable();
          const workspace = await resolveWorkspace(conversationId);
          const { input, contractHeaders } = await routeCall(name, args, prepared.endpoint, conversationId, workspace, extra?.signal);
          if (expired) return unavailable();
          sent = true;
          const response = await sendRpc(prepared.endpoint, conversationId, workspace, 'tools/call',
            input, { requestTimeoutMs: 2000, contractHeaders });
          return response.body?.result ?? (response.status === 401 ? unavailable() : unknown());
        } catch (error) {
          if (error?.code === 'invalid-arguments' || error?.code === 'surface-upgrade-required') return failure(error.code, error.message, { operation: name });
          return sent ? unknown() : unavailable();
        }
      })();
      const result = await Promise.race([work, timeout]);
      clearTimeout(timer);
      return result;
    }

    const prepared = await prepareEndpoint();
    if (!prepared.ok) {
      return failure(prepared.code, prepared.message, { operation: name });
    }
    let endpoint = prepared.endpoint;
    const canWake = allowColdStart(endpoint.config);
    const workspace = await resolveWorkspace(conversationId);
    let routed;
    const callerSignal = AbortSignal.any([extra?.signal, isWaitTool(name) ? inputSignal : undefined].filter(Boolean));
    try { routed = await routeCall(name, args, endpoint, conversationId, workspace, callerSignal); }
    catch (error) { return failure(error.code ?? 'report-service-unavailable', error.message, { operation: name }); }

    if (isWaitTool(name)) {
      const controller = new AbortController();
      activeWaits.add(controller);
      const abort = () => controller.abort(callerSignal.reason);
      if (callerSignal.aborted) abort();
      else callerSignal.addEventListener('abort', abort, { once: true });
      const token = req?.params?._meta?.progressToken ?? extra?._meta?.progressToken;
      const rpcParams = () => ({
        ...routed.input,
        ...(token !== undefined ? { _meta: { progressToken: token } } : {}),
      });
      const onProgress = token !== undefined
        ? progress => {
          if (!controller.signal.aborted) {
            return extra?.sendNotification?.({
              method: 'notifications/progress',
              params: { ...progress, progressToken: token },
            });
          }
        }
        : undefined;
      try {
        let response = await sendRpc(endpoint, conversationId, workspace, 'tools/call', rpcParams(), {
          contractHeaders: routed.contractHeaders,
          requestTimeoutMs: MCP_WAIT_TRANSPORT_MS,
          signal: controller.signal,
          onProgress,
          useAgent: false,
        });
        if (response.status === 401) {
          const refreshed = await currentEndpoint();
          if (refreshed.token && refreshed.token !== endpoint.token) {
            endpoint = refreshed;
            routed = await routeCall(name, args, endpoint, conversationId, workspace, controller.signal);
            response = await sendRpc(endpoint, conversationId, workspace, 'tools/call', rpcParams(), {
              contractHeaders: routed.contractHeaders,
              requestTimeoutMs: MCP_WAIT_TRANSPORT_MS,
              signal: controller.signal,
              onProgress,
              useAgent: false,
            });
          }
        }
        if (response.status === 401) {
          return failure('report-service-unavailable',
            unavailableMessage(endpoint.port, 'caller token rejected with HTTP 401', canWake),
            { operation: name, httpStatus: 401 });
        }
        if (response.status === 400) {
          return failure(response.body?.error?.data?.code ?? 'invalid-request',
            response.body?.error?.message ?? 'Report service rejected request with HTTP 400.',
            { operation: name, httpStatus: 400 });
        }
        if (response.status < 200 || response.status >= 300) {
          return failure('report-service-unavailable',
            unavailableMessage(endpoint.port, response.body?.error?.message ?? `HTTP ${response.status}`, canWake),
            { operation: name, httpStatus: response.status });
        }
        if (response.body?.error) {
          return failure(response.body.error.data?.code ?? 'mcp-error',
            response.body.error.message ?? 'Remote MCP error.', { operation: name });
        }
        if (!response.body?.result || typeof response.body.result !== 'object') {
          return failure('transport-lost',
            'The wait transport ended without a result. Do not resend the task; check the original task reference.',
            { operation: name, taskKeys: args?.taskKeys, names: args?.names });
        }
        return response.body.result;
      } catch (error) {
        if (callerSignal.aborted) throw error;
        return failure('transport-lost',
          'The wait transport was lost. Do not resend the task; check the original task reference.',
          { operation: name, taskKeys: args?.taskKeys, names: args?.names, cause: error?.message ?? String(error) });
      } finally {
        callerSignal.removeEventListener('abort', abort);
        controller.abort();
        activeWaits.delete(controller);
      }
    }

    const exitRequestId = exitRequestFor(name, args);
    const invokeOnce = targetEndpoint => sendRpc(targetEndpoint, conversationId, workspace, 'tools/call', exitRequestId
      ? { ...routed.input, _meta: { 'futureaide/exitRequestId': exitRequestId } } : routed.input,
      { contractHeaders: routed.contractHeaders });
    const recoverExit = () => inspectLostExit(exitRequestId, args, async input => {
      extra?.signal?.throwIfAborted();
      const prepared = await prepareEndpoint({ forceRefresh: true });
      if (!prepared.ok) return;
      const inspection = await routeCall(input.name, input.arguments, prepared.endpoint, conversationId, workspace, extra?.signal);
      const response = await sendRpc(prepared.endpoint, conversationId, workspace, 'tools/call',
        { ...inspection.input, _meta: input._meta }, { contractHeaders: inspection.contractHeaders });
      return response.body?.result;
    });

    try {
      let response = await invokeOnce(endpoint);
      if (response.status === 401 && mayRetry(name, args)) {
        // HTTP 401 occurs before any tool handler executes, so refreshing a rotated
        // token file from disk and re-attempting once is always safe.
        const refreshed = await currentEndpoint();
        if (refreshed.token && refreshed.token !== endpoint.token) {
          endpoint = refreshed;
          routed = await routeCall(name, args, endpoint, conversationId, workspace, extra?.signal);
          response = await invokeOnce(endpoint);
        }
      }
      if (response.status === 401) {
        return failure(
          'report-service-unavailable',
          unavailableMessage(endpoint.port, 'caller token rejected with HTTP 401', canWake),
          { operation: name, httpStatus: 401 },
        );
      }
      if (response.status === 400) {
        return failure(
          response.body?.error?.data?.code ?? 'invalid-request',
          response.body?.error?.message ?? 'Report service rejected request with HTTP 400.',
          { operation: name, httpStatus: 400 },
        );
      }
      if (response.status < 200 || response.status >= 300) {
        if (response.status >= 500 && !mayRetry(name, args)) {
          return await recoverExit() ?? failure('write-outcome-unknown', 'The service lost the write result. Inspect the original operation before any retry.', { operation: name });
        }
        return failure(
          'report-service-unavailable',
          unavailableMessage(endpoint.port, response.body?.error?.message ?? `HTTP ${response.status}`, canWake),
          { operation: name, httpStatus: response.status },
        );
      }
      if (response.body?.error) {
        return failure(
          response.body.error.data?.code ?? 'mcp-error',
          response.body.error.message ?? 'Remote MCP error.',
          { operation: name },
        );
      }
      const result = response.body?.result;
      if (!result || typeof result !== 'object') {
        if (!mayRetry(name, args)) return await recoverExit() ?? failure('write-outcome-unknown', 'The write result was lost. Inspect the original operation before any retry.', { operation: name });
        return failure(
          'report-service-unavailable',
          unavailableMessage(endpoint.port, 'empty or invalid JSON-RPC response', canWake),
          { operation: name },
        );
      }
      return result;
    } catch (error) {
      if (error?.connected && !mayRetry(name, args)) {
        return await recoverExit() ?? failure(
          'write-outcome-unknown',
          'The connection closed before the write result arrived. Inspect the original operation before any retry.',
          { operation: name },
        );
      }
      if (mayRetry(name, args) && canWake) {
        const retried = await prepareEndpoint({ forceRefresh: true });
        if (retried.ok) {
          try {
            routed = await routeCall(name, args, retried.endpoint, conversationId, workspace, extra?.signal);
            const response = await invokeOnce(retried.endpoint);
            if (response.status >= 200 && response.status < 300 && response.body?.result) {
              return response.body.result;
            }
          } catch { /* fall through to unavailable error */ }
        }
      }
      return failure(
        'report-service-unavailable',
        unavailableMessage(endpoint.port, error?.code ?? error?.message ?? String(error), canWake),
        { operation: name },
      );
    }
  };

  server = createForwardServer({
    fetchTools,
    callTool,
    instructions: INSTRUCTIONS,
    onRootsChanged: () => {
      observer.stop();
      discovery = undefined;
      cachedRootWorkspace = undefined;
      rootWorkspaceChecked = false;
    },
  });
  server.oninitialized = () => { initialized = true; };

  const close = async () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    observer.stop();
    for (const controller of activeWaits) controller.abort();
    httpAgent.destroy();
    for (const store of stores.values()) {
      try { store?.close?.(); } catch { /* ignore */ }
    }
    stores.clear();
  };
  server.onclose = () => { void close(); };

  return {
    server,
    get ready() { return Boolean(discovery); },
    get tools() { return discovery?.published.length ?? 0; },
    get port() { return latestEndpoint?.port ?? port; },
    get tokenFile() { return latestEndpoint?.tokenFile ?? tokenFile; },
    get idleSessionCleanup() { return latestEndpoint?.config?.idleSessionCleanup !== false; },
    inputCleanupEnabled: () => latestEndpoint?.config
      ? latestEndpoint.config.idleSessionCleanup !== false : idleCleanupEnabled(load, configured),
    fetchTools,
    listRemoteTools,
    callTool,
    resolveWorkspace,
    close,
  };
}

async function main() {
  const parsed = parseBootstrapArgs(process.argv.slice(2));
  const bridge = await startAntigravityCallerBridge({ ...parsed, inputSignal: stdioWaitSignal() });
  const transport = new ReleasingStdioServerTransport();
  exitWhenInputCloses({ transport, close: () => bridge.close(), enabled: bridge.inputCleanupEnabled });
  const stop = async () => { await bridge.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await bridge.server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main().catch(error => {
    process.stderr.write(`[${BOOTSTRAP_NAME}] bootstrap failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
