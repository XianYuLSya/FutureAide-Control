// Cold-start entry for a Claude Desktop session that uses the management and
// report tools. Claude can only launch a stdio server, so this thin bridge does
// two things and nothing else:
//
//   1. make sure the one shared monitor is running (it is the process that hosts
//      the loopback tool service), by calling the existing ensureSharedMonitor;
//   2. forward this session's tool traffic to that existing service unchanged.
//
// It is a forwarder, not a second surface: no tool schemas live here, no task or
// notification state, no second database. The writable roster is opened only to start the shared
// monitor, the same way the plugin does. Identity is the chain the
// service already applies: the TCP peer is this Node process, whose parent is the
// Claude session, so the verified native record checks still decide who the caller
// is. A tool argument can never name a session.
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transferableAbortController } from 'node:util';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from './config.mjs';
import { readReportStatus, reportPort, reportUrl, rosterIdentity } from './report-endpoint.mjs';
import { ensureSharedMonitor } from './shared-monitor.mjs';
import { RosterStore } from './roster-store.mjs';
import { exitRequestFor, inspectLostExit, rosterIdentityFromPath } from './cli-callback-bridge.mjs';
import { readRosterIdentity } from './readonly-roster-identity.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import { discoveryBudget, discoveryUnavailable, idleCleanupEnabled, observeDiscovery, pollDiscovery,
  shareDiscovery, untilAborted, verifiedTools } from './bootstrap-discovery.mjs';
import { currentContractHeaders, v25ContractHeaders, isPublicTool, projectPublicTools, needsV25Directory, forwardCall, isForwardedFeedback,
  isWaitTool, readOnlyCall, requiresContractDiscovery, validateCurrentToolArgs,
  SERVER_INSTRUCTIONS, SERVER_VERSION, MCP_WAIT_TRANSPORT_MS } from './tool-contract.mjs';

export const BOOTSTRAP_NAME = 'futureaide-report';
export const BOOTSTRAP_VERSION = SERVER_VERSION;
// Leave time to send the MCP error before the host's ten-second deadline.
export const DEFAULT_DISCOVERY_WAIT_MS = 9900;
const HEALTH_CONFIRM_TIMEOUT_MS = 5000;
const rosterPath = config => path.join(config.stateDirectory, 'roster.sqlite');

// Opening or writing a roster can block in SQLite. Keep the whole monitor
// operation off the bridge's event loop, including the lease claim.
export async function ensureBootstrapMonitor(config, store, { signal }) {
  if (store) return ensureSharedMonitor(config, store, { signal });
  signal.throwIfAborted();
  if (!config?.configFile) return false;
  const { configFile, stateDirectory, profile, idleSessionCleanup } = config;
  const cancellation = transferableAbortController();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { monitorConfig: { configFile, stateDirectory, profile, idleSessionCleanup }, signal: cancellation.signal },
    transferList: [cancellation.signal],
  });
  const abort = () => {
    cancellation.abort();
    worker.unref();
  };
  signal.addEventListener('abort', abort, { once: true });
  const result = new Promise((resolve, reject) => {
    worker.on('message', message => {
      if (message === 'roster-open') worker.postMessage(!signal.aborted);
      else if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else resolve(message.started);
    });
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`Monitor wake worker exited before responding (${code}).`)));
  });
  try { return await untilAborted(signal, () => result); }
  finally { signal.removeEventListener('abort', abort); }
}

async function ensureInWorker(config, signal) {
  signal.throwIfAborted();
  const store = new RosterStore(rosterPath(config));
  try {
    // Check with the bridge after the synchronous open in case it expired
    // while the worker could not receive the abort signal.
    const approval = once(parentPort, 'message');
    parentPort.postMessage('roster-open');
    const [active] = await approval;
    if (active) return await ensureSharedMonitor(config, store, { signal });
    return false;
  } finally { store.close(); }
}
// Never faster than this: the comparison lists the service's tools over the loopback
// transport, and a tight loop would poll the monitor for nothing.
export const TOOL_CHECK_MIN_MS = 30000;

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

const failure = (code, message, extra = {}) => ({ isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: { code, message, ...extra } }) }] });

/**
 * Tools whose failure cannot have changed anything, so a retry is safe. Nothing
 * else is retried: no current tool has a durable server-side idempotency contract,
 * and a field that merely looks like one would be neither guaranteed to reach the
 * service nor honoured by it.
 */
export const READ_ONLY_TOOLS = Object.freeze(['futureaide_status', 'futureaide_list_agents',
  'futureaide_agent_changes', 'futureaide_inspect_agent']);

// The only health causes this bridge may copy into a tool answer. Other errors—
// for example a transport failure from connectClient—may carry an arbitrary
// Error.cause object, which must never reach the caller.
const HEALTH_REASON_CODES = new Set([
  'report-service-health-timeout',
  'report-service-connect-failed',
  'report-service-http-error',
  'report-service-invalid-health',
  'report-service-foreign-roster',
]);

export function mayRetry(name, args = {}) {
  return !isWaitTool(name) && readOnlyCall(name, args);
}

/**
 * A tools-only MCP server that forwards list and call to the loopback service, so
 * the 13 tools are defined in exactly one place. The usage instructions come from
 * that same service, never from a copy kept here.
 * @param {{fetchTools: Function, callTool: Function, instructions?: string, listChanged?: boolean}} options
 */
export function createForwardServer({ fetchTools, callTool, instructions, listChanged = true }) {
  const server = new Server({ name: BOOTSTRAP_NAME, version: BOOTSTRAP_VERSION },
    // listChanged lets a session learn about a new tool after the plugin updates,
    // instead of needing a new chat to see it.
    { capabilities: { tools: listChanged ? { listChanged: true } : {} },
      ...(typeof instructions === 'string' && instructions ? { instructions } : {}) });
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => ({ tools: await fetchTools(extra) }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await callTool(request.params.name, request.params.arguments ?? {}, extra);
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      ...(result?.isError ? { isError: true } : {}),
      ...(result?.structuredContent ? { structuredContent: result.structuredContent } : {}),
    };
  });
  return server;
}

/**
 * Construct the stdio bridge. The first list owns the discovery budget.
 */
export async function startColdStartBridge({ configPath = process.env.DSH_CONTROL_CONFIG, env = process.env, inputSignal,
  coldStartMonitor = true,
  waitMs = DEFAULT_DISCOVERY_WAIT_MS, pollMs = 250, toolCheckMs = 45000, log = message => process.stderr.write(`[futureaide-report] ${message}\n`),
  load = loadConfig, status = readReportStatus, ensure = ensureBootstrapMonitor,
  storeFor,
  connect = async (url, { signal, onStreamEnd, headers = currentContractHeaders } = {}) => {
    const client = new Client({ name: 'futureaide-report-bootstrap', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers },
      ...(signal ? { fetch: async (input, init = {}) => {
        const response = await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal });
        let isWait = false;
        try { const body = JSON.parse(init.body); isWait = body?.method === 'tools/call' && isWaitTool(body?.params?.name); } catch { /* not a wait */ }
        if (!isWait || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
        const body = response.body.pipeThrough(new TransformStream({ flush() { setTimeout(() => onStreamEnd?.(), 0); } }));
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } } : {}),
    });
    try {
      await client.connect(transport, { signal });
      return client;
    } catch (error) {
      await transport.close();
      throw error;
    }
  } } = {}) {
  const state = {};
  const lifetime = new AbortController();
  const discoverySignal = AbortSignal.any([lifetime.signal, inputSignal].filter(Boolean));
  const shareList = shareDiscovery();
  const shareWake = shareDiscovery();
  const coded = (code, message, cause) => Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
  const getStore = () => state.store ??= storeFor?.(state.config);
  const configure = async (signal, observe = false) => {
    if (!state.config) {
      const config = await load(configPath);
      signal.throwIfAborted();
      if (!state.config) {
        const expectedRoster = rosterIdentityFromPath(rosterPath(config));
        const port = reportPort(config, env);
        Object.assign(state, { config, expectedRoster, port, url: reportUrl(port) });
      }
    }
    if (!observe && !state.checkedRoster) {
      const expectedRoster = storeFor ? rosterIdentity(getStore()) : await readRosterIdentity(rosterPath(state.config), signal);
      signal.throwIfAborted();
      Object.assign(state, { expectedRoster, checkedRoster: true });
    }
  };
  const scope = () => JSON.stringify([state.url, state.expectedRoster]);
  const probeHealth = async (timeoutMs, signal) => {
    try {
      return await status({ port: state.port, expectedRoster: state.expectedRoster, timeoutMs, signal }) ?? { ready: false };
    }
    catch { return { ready: false, reason: { code: 'report-service-unavailable' } }; }
  };
  const connectClient = async () => {
    if (state.client) { try { await state.client.close(); } catch { /* already gone */ } state.client = undefined; }
    state.client = await connect(state.url, { signal: lifetime.signal });
  };
  // The loopback transport is stateless: no session id, one transport per POST, so
  // a restarted monitor needs no session migration and a fresh request works. What
  // can still go wrong is a client whose own transport has closed (a pooled socket
  // to a dead process), which would otherwise be reused forever; a transport
  // failure therefore discards the client and the next prepare builds a new one.
  const discardClient = async () => {
    const client = state.client;
    state.client = undefined;
    try { await client?.close(); } catch { /* already gone */ }
  };
  // Health, then the one existing monitor, then a live client. Called before every
  // forward, so a monitor that went quiet is brought back instead of failing.
  const prepare = async () => {
    const configBudget = discoveryBudget(waitMs || 10000, lifetime.signal);
    try { await untilAborted(configBudget.signal, () => configure(configBudget.signal)); }
    catch (error) {
      log(`no usable configuration (${error?.code ?? error?.message ?? error})`);
      throw coded('configuration-unavailable',
        'This session has no FutureAide configuration, so the tool service cannot be located.');
    } finally { configBudget.close(); }
    // The final probe belongs to this prepare call alone: two concurrent forwards
    // must never report the other request's last health reason.
    let health;
    const readyNow = async timeoutMs => { health = await probeHealth(timeoutMs, lifetime.signal); return health?.ready === true; };
    let ready = await readyNow();
    let waitLeft = waitMs;
    if (!ready && health?.reason?.code === 'report-service-health-timeout' && waitMs > 0) {
      const started = Date.now();
      ready = await readyNow(Math.min(waitMs, HEALTH_CONFIRM_TIMEOUT_MS));
      waitLeft = Math.max(0, waitMs - (Date.now() - started));
    }
    if (ready) {
      if (!state.client) await connectClient();
      return;
    }
    if (coldStartMonitor && state.config.antigravityColdStartMonitor !== false
      && health?.reason?.code !== 'report-service-foreign-roster') try {
      const started = await ensure(state.config, getStore(), { signal: lifetime.signal });
      if (started === false) log('this build cannot start the shared monitor here');
    } catch (error) {
      log(`the shared monitor did not start (${error?.code ?? error?.message ?? error})`);
    }
    const deadline = Date.now() + waitLeft;
    while (!(await readyNow())) {
      lifetime.signal.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const cause = HEALTH_REASON_CODES.has(health?.reason?.code) ? health.reason.code : 'report-service-unavailable';
        throw coded('report-service-unavailable',
          `The loopback tool service is not reachable on port ${state.port} (last health check: ${cause}).`, cause);
      }
      await pause(Math.min(pollMs, remaining));
    }
    await connectClient();
  };

  const listWithHeaders = async (budget, headers) => {
    const clientPromise = Promise.resolve().then(() => connect(state.url, { signal: budget.signal, headers }));
    let client;
    try {
      client = await untilAborted(budget.signal, () => clientPromise);
      const { tools } = await untilAborted(budget.signal,
        () => client.listTools({}, { signal: budget.signal, timeout: budget.remaining() }));
      return verifiedTools(tools);
    } finally {
      if (client) await client.close().catch(() => {});
      else void clientPromise.then(late => late.close()).catch(() => {});
    }
  };
  const listAt = async budget => {
    let tools = await listWithHeaders(budget, currentContractHeaders);
    let headers;
    if (tools && needsV25Directory(tools)) {
      headers = v25ContractHeaders;
      tools = await listWithHeaders(budget, headers);
    }
    const published = tools && verifiedTools(projectPublicTools(tools));
    if (published) return { tools, published, headers };
  };
  let signature;
  const publish = list => {
    const next = JSON.stringify(list.published);
    const changed = next !== signature;
    signature = next;
    state.advertisedScope = scope();
    state.advertised = list;
    return changed;
  };
  let server;
  const announce = async list => {
    if (publish(list)) await server.sendToolListChanged();
  };
  let initialized = false;
  const observer = observeDiscovery({ signal: discoverySignal, pollMs, notify: announce });
  const probeList = async (budget, wake) => {
    await configure(budget.signal, !wake);
    let health = await probeHealth(Math.min(1500, budget.remaining()), budget.signal);
    if (wake && health?.reason?.code === 'report-service-health-timeout') {
      health = await probeHealth(Math.min(HEALTH_CONFIRM_TIMEOUT_MS, budget.remaining()), budget.signal);
    }
    budget.signal.throwIfAborted();
    if (health?.reason?.code === 'report-service-foreign-roster') {
      state.advertised = undefined;
      return;
    }
    if (!health?.ready) {
      if (wake && state.advertisedScope === scope() && state.advertised) return state.advertised;
      if (wake && coldStartMonitor && state.config.antigravityColdStartMonitor !== false) await wake();
      return;
    }
    const cached = wake && state.advertisedScope === scope() ? state.advertised : undefined;
    const attempt = cached ? discoveryBudget(Math.min(1000, budget.remaining()), budget.signal) : budget;
    try {
      const list = await listAt(attempt);
      if (!list) state.advertised = undefined;
      return list;
    } catch (error) {
      budget.signal.throwIfAborted();
      const statusCode = error instanceof StreamableHTTPError ? error.code : undefined;
      if (statusCode === 401 || statusCode === 403) state.advertised = undefined;
      else if (cached && (statusCode === undefined || statusCode >= 500)) return cached;
      throw error;
    } finally { if (cached) attempt.close(); }
  };
  const fetchTools = async (signal, observeLate = false) => {
    // A half-closed input can still receive replies to requests already accepted.
    const budget = discoveryBudget(waitMs, lifetime.signal, signal);
    try {
      await untilAborted(budget.signal, () => configure(budget.signal));
      const key = scope();
      const list = await shareList(key, budget, async shared => {
        let woke = false;
        const wake = async () => {
          if (woke) return;
          woke = true;
          await shareWake(key, shared, wakeBudget => ensure(state.config, getStore(), { signal: wakeBudget.signal }))
            .catch(error => log(`the shared monitor did not start (${error?.code ?? 'unavailable'})`));
        };
        return pollDiscovery(async () => {
          try { return await probeList(shared, wake); }
          catch (error) {
            shared.signal.throwIfAborted();
            log(`tool list check failed (${error?.code ?? 'unavailable'})`);
          }
        }, shared, pollMs);
      });
      observer.stop();
      publish(list);
      return list;
    } catch (error) {
      if (lifetime.signal.aborted || signal?.aborted) throw error;
      if (initialized && observeLate) observer.start('claude', probeList);
      throw discoveryUnavailable();
    } finally { budget.close(); }
  };
  const activeWaits = new Set();
  const routeCall = async (name, args, signal) => {
    if ((isPublicTool(name) && !state.advertised) || requiresContractDiscovery(name, args)) await fetchTools(signal);
    const directory = state.advertised;
    return { input: forwardCall(name, args, directory?.tools), headers: directory?.headers };
  };
  const invoke = async ({ input, headers }, options) => {
    if (!headers) return state.client.callTool(input, undefined, options);
    const client = await connect(state.url, { signal: lifetime.signal, headers });
    try { return await client.callTool(input, undefined, options); }
    finally { await client.close(); }
  };
  const callTool = async (name, args = {}, extra = {}) => {
    try { args = validateCurrentToolArgs(name, args); }
    catch (error) { return failure(error.code, error.message, { operation: name }); }
    if (isForwardedFeedback(name, args)) {
      let sent = false;
      let expired = false;
      let timer;
      const unknown = () => failure('write-outcome-unknown',
        'This feedback may already have been saved. Ask the secretary to check the local feedback inbox; do not resend.',
        { operation: name });
      const unavailable = () => ({ content: [{ type: 'text', text: JSON.stringify({
        saved: false, code: 'feedback-unavailable',
      }) }] });
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          expired = true;
          resolve(sent ? unknown() : unavailable());
        }, 2000);
      });
      const work = (async () => {
        try {
          await prepare();
          const input = await routeCall(name, args, extra.signal);
          if (expired) return;
          sent = true;
          return await invoke(input);
        } catch (error) {
          if (error?.code === 'invalid-arguments' || error?.code === 'surface-upgrade-required') return failure(error.code, error.message, { operation: name });
          return sent ? unknown() : unavailable();
        }
      })();
      const result = await Promise.race([work, timeout]);
      clearTimeout(timer);
      return result;
    }
    try { await prepare(); }
    catch (error) {
      const cause = HEALTH_REASON_CODES.has(error?.cause) ? error.cause : undefined;
      return failure(error?.code ?? 'report-service-unavailable',
        error?.message ?? 'The tool service could not be prepared.',
        cause ? { cause } : {});
    }
    let routed;
    const callerSignal = AbortSignal.any([extra.signal, isWaitTool(name) ? inputSignal : undefined].filter(Boolean));
    try { routed = await routeCall(name, args, callerSignal); }
    catch (error) { return failure(error.code ?? 'report-service-unavailable', error.message, { operation: name }); }
    if (isWaitTool(name)) {
      const controller = new AbortController();
      activeWaits.add(controller);
      const abort = () => controller.abort(callerSignal.reason);
      if (callerSignal.aborted) abort();
      else callerSignal.addEventListener('abort', abort, { once: true });
      let client;
      try {
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error('Cancelled');
        let streamEnded;
        const ended = new Promise((_, reject) => { streamEnded = () => reject(new Error('Loopback response stream ended')); });
        client = await connect(state.url, { signal: controller.signal, onStreamEnd: streamEnded, headers: routed.headers });
        const lost = new Promise((_, reject) => {
          client.onerror = error => reject(error);
          client.onclose = () => reject(new Error('Loopback transport closed'));
        });
        const token = extra._meta?.progressToken;
        return await Promise.race([client.callTool(routed.input, undefined, {
          signal: controller.signal, timeout: MCP_WAIT_TRANSPORT_MS, maxTotalTimeout: MCP_WAIT_TRANSPORT_MS,
          resetTimeoutOnProgress: true,
          onprogress: progress => {
            if (token !== undefined && !controller.signal.aborted) {
              void extra.sendNotification?.({ method: 'notifications/progress', params: { ...progress, progressToken: token } }).catch(() => {});
            }
          },
        }), lost, ended]);
      } catch (error) {
        if (callerSignal.aborted) throw error;
        if (error?.code === -32001) throw error;
        return failure('transport-lost', 'The wait transport was lost. Do not resend the task; check the original task reference.',
          { operation: name, taskKeys: args.taskKeys, names: args.names, cause: error?.message ?? String(error) });
      } finally {
        callerSignal.removeEventListener('abort', abort);
        controller.abort();
        activeWaits.delete(controller);
        try { await client?.close(); } catch { /* already closed */ }
      }
    }
    const exitRequestId = exitRequestFor(name, args);
    try {
      if (exitRequestId) routed.input._meta = { 'futureaide/exitRequestId': exitRequestId };
      return await invoke(routed);
    } catch (error) {
      // The client is dead from here on, whatever the tool was.
      await discardClient();
      // A write may already have been applied before the answer was lost. Never
      // replay it: say so plainly and let the caller inspect the operation.
      if (!mayRetry(name, args)) {
        const recovered = await inspectLostExit(exitRequestId, args, async inspection => {
          extra.signal?.throwIfAborted();
          await prepare();
          const routed = await routeCall(inspection.name, inspection.arguments, extra.signal);
          return invoke({ ...routed, input: { ...routed.input, _meta: inspection._meta } });
        });
        return recovered ?? failure('write-outcome-unknown',
          'This call may already have been applied and its answer was lost. Do not resend it; '
          + 'check the operation with status, list or inspect first.', { operation: name });
      }
      try {
        await prepare();
        return await invoke(await routeCall(name, args, extra.signal));
      } catch (retryError) {
        await discardClient();
        return failure('report-service-unavailable',
          `The loopback tool service stopped answering (${retryError?.message ?? retryError}).`, { operation: name });
      }
    }
  };

  server = createForwardServer({
    fetchTools: async extra => (await fetchTools(extra?.signal, true)).published,
    callTool, instructions: SERVER_INSTRUCTIONS,
  });
  const checkToolList = async () => {
    if (!initialized || discoverySignal.aborted) return false;
    const budget = discoveryBudget(Math.max(1500, waitMs), discoverySignal);
    try {
      const list = await untilAborted(budget.signal, () => probeList(budget));
      if (!list || !publish(list)) return false;
      observer.stop();
      await server.sendToolListChanged();
      return true;
    } finally { budget.close(); }
  };
  let timer;
  server.oninitialized = () => {
    if (initialized) return;
    initialized = true;
    timer = setInterval(() => { void checkToolList().catch(error => log(`tool list check failed (${error?.code ?? 'unavailable'})`)); },
      Math.max(TOOL_CHECK_MIN_MS, toolCheckMs));
    timer.unref?.();
  };
  const close = async () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    observer.stop();
    clearInterval(timer);
    for (const controller of activeWaits) controller.abort();
    const client = state.client; state.client = undefined;
    try { await client?.close(); } catch { /* ignore */ }
    const store = state.store; state.store = undefined;
    try { store?.close?.(); } catch { /* ignore */ }
  };
  server.onclose = () => { void close(); };
  return { server, get ready() { return Boolean(state.advertised); },
    get tools() { return state.advertised?.published.length ?? 0; },
    get port() { return state.port; }, get url() { return state.url; },
    get idleSessionCleanup() { return state.config?.idleSessionCleanup !== false; },
    inputCleanupEnabled: () => state.config
      ? state.config.idleSessionCleanup !== false : idleCleanupEnabled(load, configPath),
    close, checkToolList };
}

async function main() {
  const argv = process.argv.slice(2);
  const index = argv.indexOf('--config');
  const configPath = index === -1 ? process.env.DSH_CONTROL_CONFIG : argv[index + 1];
  const bridge = await startColdStartBridge({ configPath, inputSignal: stdioWaitSignal() });
  const transport = new StdioServerTransport();
  // Installed before connect() so the protocol's handler is wrapped from the first
  // message. A forwarded call that is already being answered still goes out before the
  // bridge closes its loopback client and roster handle. When idleSessionCleanup is off
  // this does nothing at all, which leaves the previous behaviour untouched.
  exitWhenInputCloses({ transport, close: () => bridge.close(), enabled: bridge.inputCleanupEnabled });
  // Signals keep their original meaning whatever the switch says.
  const stop = async () => { await bridge.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await bridge.server.connect(transport);
}

if (parentPort && workerData?.monitorConfig) {
  try {
    const started = await ensureInWorker(workerData.monitorConfig, workerData.signal);
    parentPort.postMessage({ started });
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  } finally { parentPort.close(); }
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => {
    process.stderr.write(`[futureaide-report] bootstrap failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
