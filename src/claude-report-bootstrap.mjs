// Cold-start entry for a Claude Desktop session that uses the management and
// report tools. Claude can only launch a stdio server, so this thin bridge does
// two things and nothing else:
//
//   1. make sure the one shared monitor is running (it is the process that hosts
//      the loopback tool service), by calling the existing ensureSharedMonitor;
//   2. forward this session's tool traffic to that existing service unchanged.
//
// It is a forwarder, not a second surface: no tool schemas live here, no task or
// notification state, no second database. The roster is opened only to read and
// claim the monitor lease, the same way the plugin does. Identity is the chain the
// service already applies: the TCP peer is this Node process, whose parent is the
// Claude session, so the verified native record checks still decide who the caller
// is. A tool argument can never name a session.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from './config.mjs';
import { readReportStatus, reportPort, reportUrl, rosterIdentity } from './report-endpoint.mjs';
import { ensureSharedMonitor } from './shared-monitor.mjs';
import { RosterStore } from './roster-store.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import { currentContractHeaders, PUBLIC_TOOLS, forwardCall, isForwardedFeedback,
  isWaitTool, readOnlyCall, requiresContractDiscovery, validateCurrentToolArgs, SERVER_VERSION, MCP_WAIT_TRANSPORT_MS } from './tool-contract.mjs';

export const BOOTSTRAP_NAME = 'futureaide-report';
export const BOOTSTRAP_VERSION = SERVER_VERSION;
const HEALTH_CONFIRM_TIMEOUT_MS = 5000;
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
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await fetchTools() }));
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
 * Start the bridge. Returns `{ server, ready, close }`; `ready:false` means the
 * loopback service could not be reached and the session is served no tools instead
 * of tools that always fail.
 */
export async function startColdStartBridge({ configPath = process.env.DSH_CONTROL_CONFIG, env = process.env, inputSignal,
  waitMs = 10000, pollMs = 250, toolCheckMs = 45000, log = message => process.stderr.write(`[futureaide-report] ${message}\n`),
  load = loadConfig, status = readReportStatus, ensure = ensureSharedMonitor,
  storeFor = config => new RosterStore(path.join(config.stateDirectory, 'roster.sqlite')),
  connect = async (url, { signal, onStreamEnd } = {}) => {
    const client = new Client({ name: 'futureaide-report-bootstrap', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: currentContractHeaders },
      ...(signal ? { fetch: async (input, init = {}) => {
        const response = await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal });
        let isWait = false;
        try { const body = JSON.parse(init.body); isWait = body?.method === 'tools/call' && isWaitTool(body?.params?.name); } catch { /* not a wait */ }
        if (!isWait || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
        const body = response.body.pipeThrough(new TransformStream({ flush() { setTimeout(() => onStreamEnd?.(), 0); } }));
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } } : {}),
    }));
    return client;
  } } = {}) {
  const state = { config: undefined, store: undefined, client: undefined, port: undefined, url: undefined };

  try {
    state.config = await load(configPath);
    state.store = storeFor(state.config);
    state.port = reportPort(state.config, env);
    state.url = reportUrl(state.port);
  } catch (error) {
    log(`no usable configuration (${error?.code ?? error?.message ?? error})`);
  }
  let expectedRoster;
  try { expectedRoster = rosterIdentity(state.store); } catch { expectedRoster = undefined; }

  const coded = (code, message, cause) => Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
  const probeHealth = async timeoutMs => {
    if (!state.config) return undefined;
    try { return await status({ port: state.port, expectedRoster, timeoutMs }) ?? { ready: false }; }
    catch { return { ready: false, reason: { code: 'report-service-unavailable' } }; }
  };
  const serviceReady = async () => (await probeHealth())?.ready === true;
  const connectClient = async () => {
    if (state.client) { try { await state.client.close(); } catch { /* already gone */ } state.client = undefined; }
    state.client = await connect(state.url);
    state.advertised = undefined;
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
    if (!state.config) {
      throw coded('configuration-unavailable',
        'This session has no FutureAide configuration, so the tool service cannot be located.');
    }
    // The final probe belongs to this prepare call alone: two concurrent forwards
    // must never report the other request's last health reason.
    let health;
    const readyNow = async timeoutMs => { health = await probeHealth(timeoutMs); return health?.ready === true; };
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
    try {
      const started = await ensure(state.config, state.store);
      if (started === false) log('this build cannot start the shared monitor here');
    } catch (error) {
      log(`the shared monitor did not start (${error?.code ?? error?.message ?? error})`);
    }
    const deadline = Date.now() + waitLeft;
    while (!(await readyNow())) {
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

  // The thirteen tools stay the service's own: nothing is defined here.
  const fetchTools = async () => {
    await prepare();
    try {
      const { tools } = await state.client.listTools();
      const list = Array.isArray(tools) ? tools : [];
      state.advertised = list;
      return list;
    } catch (error) {
      // A listing carries nothing durable, so one rebuild-and-retry is safe.
      await discardClient();
      await prepare();
      try {
        const { tools } = await state.client.listTools();
        const list = Array.isArray(tools) ? tools : [];
        state.advertised = list;
        return list;
      } catch (retryError) {
        await discardClient();
        throw coded('report-service-unavailable',
          `The loopback tool service stopped answering (${retryError?.message ?? retryError}).`);
      }
    }
  };
  const activeWaits = new Set();
  const routeCall = async (name, args) => {
    if (name === 'futureaide_status') return { name, arguments: args };
    if (PUBLIC_TOOLS.includes(name) && (!state.advertised || requiresContractDiscovery(name, args))) await fetchTools();
    return forwardCall(name, args, state.advertised);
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
          const input = await routeCall(name, args);
          if (expired) return;
          sent = true;
          return await state.client.callTool(input);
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
    let input;
    try { input = await routeCall(name, args); }
    catch (error) { return failure(error.code ?? 'report-service-unavailable', error.message, { operation: name }); }
    if (isWaitTool(name)) {
      const controller = new AbortController();
      activeWaits.add(controller);
      const callerSignal = AbortSignal.any([extra.signal, inputSignal].filter(Boolean));
      const abort = () => controller.abort(callerSignal.reason);
      if (callerSignal.aborted) abort();
      else callerSignal.addEventListener('abort', abort, { once: true });
      let client;
      try {
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error('Cancelled');
        let streamEnded;
        const ended = new Promise((_, reject) => { streamEnded = () => reject(new Error('Loopback response stream ended')); });
        client = await connect(state.url, { signal: controller.signal, onStreamEnd: streamEnded });
        const lost = new Promise((_, reject) => {
          client.onerror = error => reject(error);
          client.onclose = () => reject(new Error('Loopback transport closed'));
        });
        const token = extra._meta?.progressToken;
        return await Promise.race([client.callTool(input, undefined, {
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
    try {
      return await state.client.callTool(input);
    } catch (error) {
      // The client is dead from here on, whatever the tool was.
      await discardClient();
      // A write may already have been applied before the answer was lost. Never
      // replay it: say so plainly and let the caller inspect the operation.
      if (!mayRetry(name, args)) {
        return failure('write-outcome-unknown',
          'This call may already have been applied and its answer was lost. Do not resend it; '
          + 'check the operation with status, list or inspect first.', { operation: name });
      }
      try {
        await prepare();
        return await state.client.callTool(await routeCall(name, args));
      } catch (retryError) {
        await discardClient();
        return failure('report-service-unavailable',
          `The loopback tool service stopped answering (${retryError?.message ?? retryError}).`, { operation: name });
      }
    }
  };

  // One bounded attempt so the first list is usually ready; a failure is not
  // cached: every later list or call prepares again and can recover.
  let ready = false;
  try { await prepare(); ready = true; } catch (error) { log(`${error?.code ?? 'unavailable'}: ${error.message}`); }
  const initialTools = ready ? await fetchTools().catch(() => []) : [];
  const tools = initialTools.length;
  // The service own usage rules ride along, so a bridged session keeps the same
  // reporting guidance it would get over HTTP. Nothing is copied or rewritten here.
  let instructions;
  try { instructions = state.client?.getInstructions?.(); } catch { instructions = undefined; }
  const server = createForwardServer({ fetchTools, callTool, instructions });

  // A tool name or schema that changed since the last look is announced, so a
  // session that is already open picks the new table up without a restart.
  const signatureOf = list => JSON.stringify(list.map(tool => [tool.name, tool.description ?? '', tool.inputSchema ?? null]));
  let signature = signatureOf(initialTools);
  // The comparison must never start anything: every Claude chat holds one of these
  // timers, and a check that woke the monitor would keep an otherwise idle install
  // from ever returning to zero background processes. It reads only a service that
  // is already serving; a real call is what brings the monitor back, and this then
  // resumes by itself.
  // The comparison opens its own short-lived connection: borrowing the session's
  // client would let a failed list discard it in the middle of a real write and turn
  // that write into write-outcome-unknown. The transport is stateless, so the extra
  // connection costs nothing.
  const listWhileServing = async () => {
    if (!(await serviceReady())) return undefined;
    const client = await connect(state.url);
    try {
      const { tools: listed } = await client.listTools();
      return Array.isArray(listed) ? listed : [];
    } finally {
      try { await client.close(); } catch { /* the check owns nothing durable */ }
    }
  };
  const checkToolList = async () => {
    const list = await listWhileServing();
    if (list === undefined) return false;
    const next = signatureOf(list);
    const changed = next !== signature;
    signature = next;
    // Awaited so a broken transport rejects this promise instead of escaping as an
    // unhandled rejection that would take the bridge down.
    if (changed) await server.sendToolListChanged();
    return changed;
  };
  // A failed comparison is logged and nothing else: the tool calls it rides beside
  // keep working, and the next round tries again.
  const timer = setInterval(() => { void checkToolList().catch(error => log(`tool list check failed (${error?.code ?? error?.message ?? error})`)); },
    Math.max(TOOL_CHECK_MIN_MS, toolCheckMs));
  timer.unref?.();

  if (ready) log(`bridging ${tools} tool(s) to ${state.url}`);
  const close = async () => {
    clearInterval(timer);
    for (const controller of activeWaits) controller.abort();
    const client = state.client; state.client = undefined;
    try { await client?.close(); } catch { /* ignore */ }
    const store = state.store; state.store = undefined;
    try { store?.close?.(); } catch { /* ignore */ }
  };
  // The switch rides on the configuration load this bridge already did: the stdio entry
  // must not read the file a second time to learn it.
  return { server, ready, tools, port: state.port, url: state.url,
    idleSessionCleanup: state.config?.idleSessionCleanup !== false, close, checkToolList };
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
  if (bridge.idleSessionCleanup) exitWhenInputCloses({ transport, close: () => bridge.close() });
  // Signals keep their original meaning whatever the switch says.
  const stop = async () => { await bridge.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await bridge.server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => {
    process.stderr.write(`[futureaide-report] bootstrap failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
