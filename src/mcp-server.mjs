import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, maintenanceConfigPath } from './config.mjs';
import { boundedOutput } from './control-errors.mjs';
import { createScopedAgents } from './scoped-agents.mjs';
import { createMcpDiagnostics } from './mcp-diagnostics.mjs';
import { TRUSTED_CALLER } from './calling-context.mjs';
import { monitorAlive } from './shared-monitor.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import {
  compactAnswer,
  compactChanges,
  compactCurrentInspectMessages,
  compactCurrentList,
  compactCurrentTeam,
  compactInspectReport,
  compactInspectSummary,
  compactRun,
  publicMemberDetail,
} from './tool-view.mjs';
import { CODEX_REPORT_SURFACE_ENV, PARENT_CALLBACKS } from './report-contract.mjs';
import { createCliCallbackServer, ReleasingStdioServerTransport, runCliCallbackBridge } from './cli-callback-bridge.mjs';
import { authorizeManagedTool, callableNames, discoverable, managedBindingFromEnv, restrictManagedRoster,
  verifyManagedCaller } from './managed-cli-policy.mjs';
import {
  CURRENT_CONTRACT,
  CURRENT_SURFACE,
  MANAGED_TOOL_DEFINITIONS,
  PARENT_TOOL_DEFINITIONS,
  PUBLIC_TOOLS,
  PUBLIC_TOOL_DEFINITIONS,
  SERVER_INSTRUCTIONS,
  SERVER_VERSION,
  SUBORDINATE_TOOLS,
  askParentSchema,
  isBatchDelete,
  isParentCallbackTool,
  parseInput,
  publicAnswerSchema,
  publicNewAgentSchema,
  publicNewTeamSchema,
  publicRunSchema,
  publicTeamSchema,
  readOnlyCall,
  reportParentSchema,
  resolveTeamAction,
} from './tool-contract.mjs';

const publicDefinitions = new Map([...PUBLIC_TOOL_DEFINITIONS, ...PARENT_TOOL_DEFINITIONS].map(tool => [tool.name, tool]));
const managedDefinitions = new Map(MANAGED_TOOL_DEFINITIONS.map(tool => [tool.name, tool]));

// Compact views are small by construction; this keeps boundedOutput's guarantee that
// one answer can never exceed the transport-sized limit, without paying for indentation.
// A view may offer a smaller answer still (a roster reduced to its size), which beats
// collapsing every entry into one unreadable preview.
const COMPACT_MAXIMUM = 40000;

const toolRegistries = new WeakMap();
const replyError = (code, message) => ({
  isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
});

function registryFor(mcp) {
  let registry = toolRegistries.get(mcp);
  if (registry) return registry;
  const tools = new Map();
  registry = { tools, visible: () => [...tools.keys()] };
  toolRegistries.set(mcp, registry);
  mcp.server.registerCapabilities({ tools: { listChanged: true } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: registry.visible().map(name => tools.get(name)?.definition).filter(Boolean),
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
    const { name, arguments: rawArgs = {} } = request.params;
    const tool = tools.get(name);
    if (!tool) return replyError('unknown-tool', `Unknown tool: ${name}`);
    try {
      return tool.handle(parseInput(tool.schema, rawArgs), extra);
    } catch (error) {
      return replyError(error.code ?? 'invalid-arguments', error.message);
    }
  });
  return registry;
}

function compactOutput(value, smaller) {
  const json = JSON.stringify(value);
  if (json.length <= COMPACT_MAXIMUM) return json;
  const reduced = smaller ? JSON.stringify(smaller()) : undefined;
  if (reduced !== undefined && reduced.length <= COMPACT_MAXIMUM) return reduced;
  return JSON.stringify({ truncated: true, totalCharacters: json.length, preview: json.slice(0, COMPACT_MAXIMUM),
    hint: 'Request fewer messages or fewer names.' });
}

function toolRegistrar(server, { service, extraFor = extra => extra, diagnostics, toolNames, managed } = {}) {
  const resolve = typeof service === 'function' ? service : async () => service;
  const { tools } = registryFor(server);
  const definitions = managed ? managedDefinitions : publicDefinitions;
  return (tool, schema, action, view) => {
    if (toolNames && !toolNames.includes(tool)) return;
    const definition = definitions.get(tool);
    if (!definition) throw new Error(`Missing tool definition for ${tool}`);
    const handle = async (args, extra) => {
      const finished = diagnostics?.tool(tool, extra);
      try {
        const trusted = { ...((await extraFor(extra)) ?? extra), contract: CURRENT_CONTRACT };
        const teamAction = tool === 'FAC_team' ? resolveTeamAction(args) : undefined;
        const isInspectCall = teamAction === 'inspect';
        const isListCall = teamAction === 'list';
        const exitSummary = isInspectCall && (args.view ?? 'summary') === 'summary';
        const originalExit = exitSummary && trusted._meta?.['futureaide/inspectExitRequestId'] !== undefined;
        const batchDelete = isBatchDelete(tool, args);

        const authorize = resolved => {
          const caller = trusted[TRUSTED_CALLER];
          if (caller?.source === 'managed-cli' && batchDelete) {
            if (!caller.ownerId || !caller.workspace) {
              throw Object.assign(new Error('The managed caller binding is incomplete. Reopen the active dispatch.'), { code: 'permission-denied' });
            }
            const verified = verifyManagedCaller(resolved.store, {
              agentId: caller.callerAgentId, taskId: caller.callerTaskId, requestId: caller.callerRequestId,
              target: caller.target, ownerId: caller.ownerId, workspace: caller.workspace,
            });
            if (caller.rootOwnerId && caller.rootOwnerId !== verified.rootOwnerId) {
              throw Object.assign(new Error('The caller’s team binding changed. Reopen the active dispatch.'), { code: 'permission-denied' });
            }
            trusted[TRUSTED_CALLER] = verified;
          } else if (caller?.source === 'managed-cli') {
            const store = resolved.store;
            const emptyInspectArgs = { action: 'inspect' };
            try {
              trusted[TRUSTED_CALLER] = authorizeManagedTool(store, caller, tool, originalExit ? emptyInspectArgs : args, trusted);
            } catch (error) {
              if (error.code !== 'permission-denied' || !exitSummary || typeof args.name !== 'string' || !args.name) throw error;
              const verified = authorizeManagedTool(store, caller, tool, emptyInspectArgs, trusted);
              if (!store.listExitReceipts?.(verified.ownerId, args.name, verified.callerAgentId).length) throw error;
              trusted[TRUSTED_CALLER] = verified;
            }
          }
          if (!readOnlyCall(tool, args) && !isParentCallbackTool(tool) && tool !== 'FAC_answer') {
            resolved.store?.assertIntakeOpen?.();
          }
        };

        const resolved = await resolve();
        authorize(resolved);
        let result = await action(resolved, args, trusted);
        const caller = trusted[TRUSTED_CALLER];
        if (caller?.source === 'managed-cli' && isListCall) {
          result = restrictManagedRoster(resolved.store, caller, result);
        }

        const fullReport = isInspectCall
          && (args.view === 'report' || (!args.view && (result?.archived === true || result?.report)));
        const payload = () => (view ? view(result, args) : publicMemberDetail(result));
        const text = fullReport ? JSON.stringify(compactInspectReport(result))
          : originalExit || (batchDelete && Array.isArray(result?.items)) ? JSON.stringify(payload())
          : !view ? boundedOutput(payload())
          : view.plain ? String(payload())
          : compactOutput(payload(), view.reduced ? () => view.reduced(result, args) : undefined);
        const memberError = isInspectCall && result?.state === 'failed' && result?.name;
        return {
          content: [{ type: 'text', text }],
          ...((result?.error && !memberError) || result?.ok === false || result?.ready === false
            || result?.created === false || (result?.deleted === false && result?.queued !== true) ? { isError: true } : {}),
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: { code: error.code ?? 'operation-failed', message: error.message } }) }],
        };
      } finally { finished?.(); }
    };
    tools.set(tool, { schema, definition, handle });
  };
}

export function registerScopedTools(server, options = {}) {
  const register = toolRegistrar(server, options);
  const registry = registryFor(server);
  registry.visible = () => options.visibleTools ?? PUBLIC_TOOLS;

  const teamReceipt = result => result.result;
  teamReceipt.plain = true;
  register('FAC_new_T', publicNewTeamSchema, (s, a, e) => s.newTeam({ root: a.root }, e), teamReceipt);

  register('FAC_new_A', publicNewAgentSchema,
    (s, a, e) => s.newAgent({ name: a.name, message: a.message,
      ...Object.fromEntries(['target', 'model', 'effort'].filter(key => a[key] !== undefined).map(key => [key, a[key]])) }, e),
    result => compactRun(result, { current: true }));

  register('FAC_run', publicRunSchema,
    (s, a, e) => s.say({ name: a.name, message: a.message }, e),
    result => compactRun(result, { current: true }));

  register('FAC_answer', publicAnswerSchema,
    (s, a, e) => s.answer({
      name: a.name,
      message: a.message,
      ...(a.question_id !== undefined ? { questionIds: [a.question_id] } : {}),
    }, e),
    result => compactAnswer(result, { current: true }));

  const inspect = (s, a, e) => {
    if (a.view === 'changes') return s.changes({ name: a.name, task: a.task }, e);
    if (a.view === 'report') {
      return s.inspect({
        name: a.name,
        view: 'report',
        offset: a.offset,
        limit: a.limit,
        ...(a.task !== undefined ? { task: a.task } : {}),
      }, e);
    }
    return s.inspect({
      name: a.name,
      maxMessages: a.max_messages ?? 20,
      view: a.view ?? 'summary',
      ...(a.view === undefined ? { defaultView: true } : {}),
    }, e);
  };

  const inspectView = (result, args) => args.view === 'changes' ? compactChanges(result, { current: true })
    : args.view === 'report' ? compactInspectReport(result)
    : args.view === 'messages' ? compactCurrentInspectMessages(result, args)
    : compactInspectSummary(result, { ...args, current: true });

  const team = (s, a, e) => {
    const act = resolveTeamAction(a);
    if (act === 'list') {
      return s.list(e, {
        surface: CURRENT_SURFACE,
        ...(a.name !== undefined ? { name: a.name } : {}),
        ...(a.state !== undefined ? { state: a.state } : {}),
      });
    }
    if (act === 'inspect') return inspect(s, a, e);
    if (act === 'stop') return s.cancel({ name: a.name }, e, { surface: CURRENT_SURFACE });
    return s.manageTeam({
      action: act,
      name: a.name,
      ...(act === 'reparent' ? { parent: a.parent } : {}),
      ...(act === 'delete' && a.keep_children !== undefined ? { keepChildren: a.keep_children } : {}),
      ...(act === 'delete' && a.discard_worktree !== undefined ? { discardWorktree: a.discard_worktree } : {}),
    }, e, { surface: CURRENT_SURFACE });
  };

  const teamView = (result, args) => {
    const act = resolveTeamAction(args);
    if (act === 'list') return compactCurrentList(result, args);
    if (act === 'inspect') return inspectView(result, args);
    return compactCurrentTeam(result, args);
  };
  teamView.reduced = (result, args) => resolveTeamAction(args) === 'list' && compactCurrentList.reduced
    ? compactCurrentList.reduced(result, args) : undefined;

  register('FAC_team', publicTeamSchema, team, teamView);
  return server;
}

function registerParentTools(server, options) {
  const register = toolRegistrar(server, options);
  register('FAC_ask', askParentSchema, (s, a, e) => s.submitToParent({ kind: 'ask', message: a.message }, e));
  register('FAC_report', reportParentSchema, (s, a, e) => s.submitToParent({ kind: 'report', message: a.message, final: a.final === true }, e));
}

export function makeScopedServer({ configPath, scopedFactory = createScopedAgents, diagnostics,
  configReady, inputSignal, env = process.env } = {}) {
  const reportSurface = env[CODEX_REPORT_SURFACE_ENV];
  const options = reportSurface === 'probe' ? undefined : { instructions: SERVER_INSTRUCTIONS };
  const server = new McpServer({ name: 'futureaide-control', version: SERVER_VERSION }, options);
  if (reportSurface === 'probe') {
    registryFor(server).visible = () => PARENT_CALLBACKS;
    registerParentTools(server, { service: async () => {
      throw Object.assign(new Error('The registration probe can only list schemas.'), { code: 'permission-denied' });
    } });
    return server;
  }
  if (env.FUTUREAIDE_MANAGED_CLI === '1') {
    return createCliCallbackServer({ ...managedBindingFromEnv(env), roster: env.FUTUREAIDE_ROSTER_PATH,
      configFile: configPath ?? env.FUTUREAIDE_CONFIG, env, inputSignal }).server;
  }
  let servicePromise, instance, monitorHealth, monitorCheck, destruction;
  let initializationStarted = false;
  let closed = false;
  const releaseService = async () => {
    const value = instance;
    instance = undefined;
    try { await value?.drainPolls?.(); }
    finally { await value?.close?.(); }
  };
  const closeTransport = server.close.bind(server);
  const destroy = () => {
    if (destruction) return destruction;
    closed = true;
    clearInterval(monitorHealth);
    destruction = Promise.resolve().then(async () => {
      try { await closeTransport(); }
      finally {
        if (initializationStarted) await servicePromise.catch(() => {});
        await monitorCheck;
        await releaseService();
      }
    });
    return destruction;
  };
  server.server.onclose = () => { void destroy().catch(() => {}); };
  server.close = destroy;
  const assertOpen = () => {
    if (closed) throw Object.assign(new Error('The MCP connection is closed.'), { code: 'connection-closed' });
  };
  const service = async () => {
    assertOpen();
    return servicePromise ??= (configReady ?? loadConfig(configPath)).then(async config => {
      assertOpen();
      initializationStarted = true;
      try {
        const value = instance = await scopedFactory(config);
        assertOpen();
        await value.resume?.();
        assertOpen();
        await value.ensureIdleMonitor?.();
        assertOpen();
        const checkHealth = async () => {
          try {
            if (config.idleSessionCleanup !== false) {
              const store = value.store;
              if (store && typeof store.lease === 'function' && await monitorAlive(store)) return;
            }
            if (!closed) await value.ensureIdleMonitor?.();
          } catch { /* The next health check retries a transient roster or monitor error. */ }
        };
        monitorHealth = setInterval(() => {
          if (!closed) monitorCheck ??= checkHealth().finally(() => { monitorCheck = undefined; });
          return monitorCheck;
        }, 30000);
        monitorHealth.unref();
        return value;
      } catch (error) {
        await releaseService().catch(() => {});
        throw error;
      }
    });
  };
  registerScopedTools(server, { service, diagnostics, inputSignal,
    ...(reportSurface === 'managed' ? { visibleTools: [...SUBORDINATE_TOOLS, ...PARENT_CALLBACKS] } : {}),
  });
  registerParentTools(server, { service, diagnostics });
  void service().catch(() => {});
  return server;
}

export async function claudeTrustedCaller({ trusted, caller, extra } = {}) {
  const value = (typeof trusted === 'function' ? await trusted(extra) : undefined)
    ?? (typeof caller === 'function' ? await caller(extra) : undefined);
  if (value?.source === 'managed-cli') {
    if (value.callerAgentId && value.callerTaskId && value.callerRequestId) return value;
    throw Object.assign(new Error('The calling managed CLI dispatch could not be verified.'), { code: 'permission-denied' });
  }
  if (value?.source === 'antigravity') {
    const conversationId = value.conversationId ?? value.nativeSessionId ?? value.sessionId;
    const workspace = value.workspace ?? value.cwd;
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      throw Object.assign(new Error('The calling Antigravity session could not be verified.'),
        { code: 'calling-context-unavailable' });
    }
    const normalizedId = conversationId.trim();
    return {
      source: 'antigravity',
      conversationId: normalizedId,
      nativeSessionId: normalizedId,
      ...(typeof workspace === 'string' && workspace ? { workspace } : {}),
      ...(value.label ? { label: value.label } : {}),
    };
  }
  const nativeSessionId = value?.nativeSessionId ?? value?.sessionId ?? value?.session;
  const workspace = value?.workspace ?? value?.cwd;
  if (typeof nativeSessionId !== 'string' || !nativeSessionId || typeof workspace !== 'string' || !workspace) {
    throw Object.assign(new Error('The calling Claude session could not be verified.'),
      { code: 'calling-context-unavailable' });
  }
  return { source: 'claude-desktop', nativeSessionId, workspace,
    ...(value.pid ? { pid: value.pid } : {}), ...(value.label ? { label: value.label } : {}) };
}

export function scopedManagement({ service } = {}) {
  return ({ server, caller, trusted, waitSignal, managedCaller } = {}) => {
    const extraFor = async extra => ({
      [TRUSTED_CALLER]: await claudeTrustedCaller({ trusted, caller, extra }),
      signal: waitSignal && extra.signal ? AbortSignal.any([extra.signal, waitSignal]) : waitSignal ?? extra.signal,
      _meta: {
        progressToken: extra._meta?.progressToken,
        'futureaide/exitRequestId': extra._meta?.['futureaide/exitRequestId'],
        'futureaide/inspectExitRequestId': extra._meta?.['futureaide/inspectExitRequestId'],
      },
      sendNotification: extra.sendNotification,
    });
    registerScopedTools(server, {
      service,
      extraFor,
      ...(managedCaller ? {
        managed: true,
        toolNames: callableNames(),
        visibleTools: discoverable(),
      } : {}),
    });
    if (managedCaller) {
      const store = service.store;
      const { callerAgentId: agentId, callerTaskId: taskId, callerRequestId: requestId, target } = managedCaller;
      registerParentTools(server, {
        extraFor,
        managed: true,
        service: {
          store,
          submitToParent: payload => store.submitParentMessage(agentId, payload, { taskId, requestId, target }),
        },
      });
    }
    return server;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const managed = managedBindingFromEnv();
  if (process.env[CODEX_REPORT_SURFACE_ENV] === 'probe') {
    const server = makeScopedServer();
    const transport = new ReleasingStdioServerTransport();
    exitWhenInputCloses({ transport, close: () => server.close() });
    await server.connect(transport);
  } else if (['--claude-cli-reports', '--codex-cli-reports', '--agy-cli-reports'].includes(process.argv[2])) {
    await runCliCallbackBridge();
  } else if (process.env.FUTUREAIDE_MANAGED_CLI === '1') {
    await runCliCallbackBridge(['--' + (managed.target ?? 'codex-cli') + '-reports',
      process.env.FUTUREAIDE_ROSTER_PATH, managed.agentId, managed.taskId, managed.requestId, process.env.FUTUREAIDE_CONFIG]);
  } else {
    const diagnostics = createMcpDiagnostics();
    const configReady = maintenanceConfigPath(process.env.FUTUREAIDE_CONFIG,
      fileURLToPath(new URL('../', import.meta.url))).catch(error => {
      if (!error.message.startsWith('Installed runtime configuration not found.')) throw error;
      return undefined;
    }).then(filename => loadConfig(filename));
    const server = makeScopedServer({ diagnostics, configReady, inputSignal: stdioWaitSignal() });
    const cleanup = await configReady?.then(config => config.idleSessionCleanup !== false, () => false);
    const transport = new ReleasingStdioServerTransport();
    diagnostics?.attach(transport);
    if (cleanup) exitWhenInputCloses({ transport, close: () => server.close() });
    await server.connect(transport);
  }
}
