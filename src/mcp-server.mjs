import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { loadConfig, maintenanceConfigPath } from './config.mjs';
import { boundedOutput } from './control-errors.mjs';
import { createScopedAgents } from './scoped-agents.mjs';
import { createMcpDiagnostics } from './mcp-diagnostics.mjs';
import { TRUSTED_CALLER, trustedCaller, callingThread } from './calling-context.mjs';
import { feedbackRecordError, submitFeedback } from './feedback-client.mjs';
import { monitorAlive } from './shared-monitor.mjs';
import { exitWhenInputCloses, stdioWaitSignal } from './stdio-exit.mjs';
import {
  compactAnswer,
  compactBoardPost,
  compactBoardRead,
  compactChanges,
  compactCreate,
  compactInspect,
  compactList,
  compactCurrentList,
  compactCurrentTeam,
  compactCurrentWait,
  compactInspectSummary,
  compactInspectReport,
  compactCurrentInspectMessages,
  compactRun,
  compactBatchReceipts,
  compactSend,
  compactStatus,
  compactTeamManage,
  compactWait,
  publicMemberDetail,
} from './tool-view.mjs';
import { CODEX_REPORT_SURFACE_ENV, PARENT_CALLBACKS } from './report-contract.mjs';
import { createCliCallbackServer, ReleasingStdioServerTransport, runCliCallbackBridge } from './cli-callback-bridge.mjs';
import { authorizeManagedTool, callableNames, discoverable, managedBindingFromEnv, restrictManagedBoard,
  restrictManagedRoster, verifyManagedCaller } from './managed-cli-policy.mjs';
import { normalizeQuestionIds } from './cli-question-selection.mjs';
import { bareReportId } from './scoped-projections.mjs';
import { CURRENT_SURFACE, FAC_SURFACE, LEGACY_SURFACE, PUBLIC_TOOLS, V25_TOOLS, LEGACY_TOOLS, RETIRED_TOOLS,
  canonicalToolName, publicToolName, v25ToolDefinition,
  CURRENT_CONTRACT, SERVER_INSTRUCTIONS, SERVER_VERSION, currentAnswerSchema, currentInspectSchema, currentTeamSchema, memberSelection,
  MCP_WAIT_SECONDS, PUBLIC_TOOL_DEFINITIONS, MANAGED_TOOL_DEFINITIONS, PARENT_TOOL_DEFINITIONS,
  askParentSchema, reportParentSchema, managedFeedbackSchema,
  answerSchema, boardSchema, changesSchema, createSchema, deleteSchema, diagnosticTool, inspectSchema,
  legacyBoardPostSchema, legacyBoardReadSchema, legacyFeedbackSchema, legacyInspectSchema, legacyRunSchema,
  legacyTeamSchema, legacyWaitSchema, listSchema, managedRunSchema, normalizeForwardedAliases, proxySchema, publicAnswerSchema,
  isBatchKick, publicTool, readOnlyCall, reportSchema,
  runSchema, sendSchema, statusSchema, stopSchema, teamSchema, validateToolArgs, waitNames, waitSchema } from './tool-contract.mjs';

const recentErrors = new Map();


const publicDefinitions = new Map([...PUBLIC_TOOL_DEFINITIONS, ...PARENT_TOOL_DEFINITIONS].map(tool => [tool.name, tool]));
const managedDefinitions = new Map(MANAGED_TOOL_DEFINITIONS.map(tool => [tool.name, tool]));
const feedbackTools = new Set(['feedback', 'futureaide_feedback']);
const dispatchScope = Symbol.for('futureaide.feedbackDispatchScope');

function errorScope(extra, name) {
  const caller = trustedCaller(extra);
  const identity = caller ? caller.source + ':' + (caller.conversationId ?? caller.nativeSessionId) : 'codex:' + callingThread(extra);
  return identity + ':' + (name ?? '') + ':' + (extra.feedbackScope ?? '');
}

function rememberError(extra, name, tool, error) {
  if (typeof error?.code !== 'string') return;
  try {
    const key = errorScope(extra, name);
    recentErrors.delete(key);
    recentErrors.set(key, {
      tool, code: error.code,
      ...(Number.isInteger(error.httpStatus) ? { httpStatus: error.httpStatus } : {}),
      at: new Date().toISOString(),
    });
    while (recentErrors.size > 500) recentErrors.delete(recentErrors.keys().next().value);
  } catch { /* No trusted identity means there is no safe cache key. */ }
}

function recentError(extra, name) {
  try {
    const value = recentErrors.get(errorScope(extra, name));
    return value && Date.now() - Date.parse(value.at) <= 900000 ? value : null;
  } catch { return null; }
}

function applyDispatchScope(extra) {
  const binding = extra[dispatchScope];
  if (binding) extra.feedbackScope = [binding.agentId, binding.taskId ?? ''].join(':');
}
function forwardCreationArgs({
  detail: _detail, role: cachedRole, role_tier: _roleTier, name: explicitName,
  worktree: wt, workspace_mode, client, target = client, tasks, ...rest
}) {
  const effectiveName = explicitName?.trim() ? explicitName : !tasks ? cachedRole?.trim() : undefined;
  return {
    ...rest,
    ...(effectiveName !== undefined ? { name: effectiveName } : {}),
    ...(target === undefined ? {} : { target }),
    ...(wt !== undefined
      ? { worktree: wt, workspaceMode: wt ? 'worktree' : 'inherit' }
      : (workspace_mode !== undefined ? { workspaceMode: workspace_mode } : {})),
    ...(tasks ? { tasks: tasks.map(forwardCreationArgs) } : {}),
  };
}

function runSingleOrBatch(service, args, extra, surface) {
  if ((args.tasks ?? [args]).some(item => !(item.name?.trim() || item.role?.trim()) || !item.message?.trim())) {
    throw Object.assign(new Error('Provide name and message for each dispatch.'), { code: 'invalid-arguments' });
  }
  return service.run(forwardCreationArgs(args), extra, { surface });
}

// Compact views are small by construction; this keeps boundedOutput's guarantee that
// one answer can never exceed the transport-sized limit, without paying for indentation.
// A view may offer a smaller answer still (a roster reduced to its size), which beats
// collapsing every entry into one unreadable preview.
const COMPACT_MAXIMUM = 40000;

async function waitForAgents(service, args, extra, surface) {
  const options = {
    names: waitNames(args),
    taskKeys: args.taskKeys,
    after: args.after,
    timeoutSeconds: args.timeout_seconds ?? MCP_WAIT_SECONDS,
    ...(surface === CURRENT_SURFACE ? { surface, followChain: args.followChain } : {}),
    ...(args.barrier !== undefined ? { barrier: args.barrier } : {}),
    ...(extra.contract === CURRENT_CONTRACT && args.barrier === undefined ? { barrier: 'all' } : {}),
  };
  const token = extra?._meta?.progressToken;
  if (options.timeoutSeconds === 0 || token == null || !extra.sendNotification) return service.wait(options, extra);

  const started = performance.now();
  let pending = false;
  const heartbeat = () => {
    if (pending || extra.signal?.aborted) return;
    pending = true;
    const elapsed = (performance.now() - started) / 1000;
    void extra.sendNotification({ method: 'notifications/progress', params: {
      progressToken: token, progress: elapsed, message: 'Waiting for a subagent report or question.',
    } }).catch(() => {}).finally(() => { pending = false; });
  };
  heartbeat();
  const idleMs = Number(process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT);
  const intervalMs = Number.isFinite(idleMs) && idleMs > 0
    ? Math.max(1, Math.min(30000, Math.floor(idleMs / 2))) : 30000;
  const timer = setInterval(heartbeat, intervalMs);
  timer.unref();
  try { return await service.wait(options, extra); }
  finally { clearInterval(timer); }
}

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
    tools: registry.visible().map(name => tools.get(canonicalToolName(name))?.definition).filter(Boolean),
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
    const { name: requestedName, arguments: rawArgs = {} } = request.params;
    const name = canonicalToolName(requestedName);
    const retired = retiredCall(requestedName, rawArgs, registry.retired);
    if (retired) return replyError(retired, 'This legacy target or tool surface has been retired.');
    const tool = tools.get(name);
    if (!tool) return replyError('unknown-tool', `Unknown tool: ${name}`);
    try {
      return tool.handle(validateToolArgs(name, rawArgs, tool.schema), extra);
    } catch (error) {
      return replyError(error.code ?? 'invalid-arguments', error.message);
    }
  });
  return registry;
}

function retiredCall(tool, args, retiredSurface) {
  if (['futureaide_list_agents', 'futureaide_cancel_agent'].includes(tool)
      && (retiredSurface || Object.hasOwn(args, 'workspace') || Object.hasOwn(args, 'agent_id'))) return 'target-retired';
  if (tool === 'futureaide_wait' && (retiredSurface || ['session_id', 'request_id', 'after_seq'].some(key => Object.hasOwn(args, key)))) return 'target-retired';
  if (RETIRED_TOOLS.includes(tool) || (retiredSurface && tool.startsWith('futureaide_'))) return 'legacy-surface-retired';
  return undefined;
}

function compactOutput(value, smaller) {
  const json = JSON.stringify(value);
  if (json.length <= COMPACT_MAXIMUM) return json;
  const reduced = smaller ? JSON.stringify(smaller()) : undefined;
  if (reduced !== undefined && reduced.length <= COMPACT_MAXIMUM) return reduced;
  return JSON.stringify({ truncated: true, totalCharacters: json.length, preview: json.slice(0, COMPACT_MAXIMUM),
    hint: 'Request fewer messages or fewer names.' });
}

/**
 * Wrap one tool registration: resolve the service, hand the handler a trusted
 * caller context, and keep the existing result/error shape on every surface.
 * @param {object} server MCP server to register on.
 * @param {{service: Function|object, extraFor?: Function, diagnostics?: object}} options
 */
function toolRegistrar(server, { service, extraFor = extra => extra, diagnostics, toolNames, contract, managed, surface = FAC_SURFACE } = {}) {
  const resolve = typeof service === 'function' ? service : async () => service;
  const { tools } = registryFor(server);
  const definitions = managed ? managedDefinitions : publicDefinitions;
  return (tool, description, inputSchema, action, readOnly = false, destructive = false, view) => {
    if (toolNames && !toolNames.includes(tool)) return;
    const schema = inputSchema instanceof z.ZodObject ? inputSchema : z.strictObject(inputSchema);
    const current = contract === CURRENT_CONTRACT && V25_TOOLS.includes(tool);
    const publicDefinition = definitions.get(publicToolName(tool));
    const definition = (publicDefinition && (current || !tool.startsWith('futureaide_'))
      ? surface === CURRENT_SURFACE ? v25ToolDefinition(publicDefinition, managed) : publicDefinition
      : undefined)
      ?? publicTool(tool, description, ['futureaide_answer', 'futureaide_answer_agent'].includes(tool) ? publicAnswerSchema : schema,
        { readOnly, destructive });
    const handle = async (args, extra) => {
      const finished = diagnostics?.tool(tool, extra);
      const effectiveTool = diagnosticTool(tool, args);
      const isFeedback = feedbackTools.has(effectiveTool);
      const deadline = isFeedback ? Date.now() + 2000 : undefined;
      let trusted;
      try {
        if (isFeedback) {
          let timer;
          let identity;
          try {
            identity = await Promise.race([
              Promise.resolve().then(() => extraFor(extra)),
              new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); }),
            ]);
          } finally { clearTimeout(timer); }
          if (!identity || Date.now() >= deadline) {
            return { content: [{ type: 'text', text: JSON.stringify({ saved: false, code: 'feedback-unavailable' }) }] };
          }
          trusted = { ...identity, feedbackDeadline: deadline };
        } else {
          trusted = { ...((await extraFor(extra)) ?? extra) };
        }
        if (current) trusted.contract = CURRENT_CONTRACT;

        const exitSummary = current && tool === 'futureaide_inspect' && (args.view ?? 'summary') === 'summary';
        const originalExit = exitSummary && trusted._meta?.['futureaide/inspectExitRequestId'] !== undefined;
        const batchKick = current && isBatchKick(tool, args);
        const authorize = resolved => {
          const caller = trusted[TRUSTED_CALLER];
          if (caller?.source === 'managed-cli' && batchKick) {
            // The team service applies the original scalar policy to each batch item.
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
            try {
              // The original request can outlive its member. The service verifies its receipt owner.
              trusted[TRUSTED_CALLER] = authorizeManagedTool(store, caller, tool, originalExit ? {} : args, trusted);
            } catch (error) {
              const { name, target, taskKey } = exitSummary ? memberSelection(args) : {};
              if (error.code !== 'permission-denied' || taskKey || (name && target && name !== target)
                  || !(name || target)) throw error;
              const verified = authorizeManagedTool(store, caller, tool, {}, trusted);
              if (!store.listExitReceipts?.(verified.ownerId, name ?? target, verified.callerAgentId).length) throw error;
              trusted[TRUSTED_CALLER] = verified;
            }
          }
          if (!readOnlyCall(tool, args) && !['ask_parent', 'report_parent', 'feedback', 'futureaide_answer', 'futureaide_answer_agent'].includes(tool)) {
            resolved.store?.assertIntakeOpen?.();
          }
        };
        let result;
        if (isFeedback) {
          let timer;
          let started = false;
          const work = (async () => {
            const resolved = await resolve();
            if (Date.now() >= deadline) return { saved: false, code: 'feedback-unavailable' };
            authorize(resolved);
            trusted.feedbackScope = resolved.feedbackScope?.(effectiveTool, args, trusted) ?? '';
            started = true;
            return action(resolved, args, trusted);
          })();
          const timeout = new Promise(done => {
            timer = setTimeout(() => done(started
              ? { saved: null, code: 'feedback-outcome-unknown' }
              : { saved: false, code: 'feedback-unavailable' }), Math.max(0, deadline - Date.now()));
          });
          try { result = await Promise.race([work, timeout]); }
          finally { clearTimeout(timer); }
        } else {
          const resolved = await resolve();
          authorize(resolved);
          trusted.feedbackScope = resolved.feedbackScope?.(tool, args, trusted) ?? '';
          result = await action(resolved, args, trusted);
          const caller = trusted[TRUSTED_CALLER];
          if (caller?.source === 'managed-cli') {
            if (['futureaide_list', 'futureaide_list_agents'].includes(tool)) result = restrictManagedRoster(resolved.store, caller, result);
            if (tool === 'futureaide_board_read' || (tool === 'futureaide_board' && args.message === undefined)) {
              result = restrictManagedBoard(resolved.store, caller, result);
            }
          }
        }
        if (!isFeedback && result?.error) {
          applyDispatchScope(trusted);
          rememberError(trusted, args?.name ?? result?.name, effectiveTool, result.error);
        }
        // isError is read from the full result: a compact view must never hide a real failure.
        // A view may also shape the detail answer (inspect's node filter lives there),
        // so both paths receive the arguments.
        const fullReport = current && tool === 'futureaide_inspect'
          && (args.view === 'report' || (!args.view && (result?.archived === true || result?.report)));
        const waitResult = tool === 'futureaide_wait' || tool === 'futureaide_wait_agents';
        const detailed = !current && args?.detail === true;
        const payload = () => detailed
          ? publicMemberDetail(view?.detail ? view.detail(result, args) : result)
          : (view ? view(result, args) : publicMemberDetail(result));
        const text = fullReport ? JSON.stringify(compactInspectReport(result))
          : originalExit ? JSON.stringify(payload())
          : waitResult || (batchKick && Array.isArray(result?.items)) ? JSON.stringify(payload())
          : result?.batch === true && Array.isArray(result.items)
          && ['futureaide_run', 'futureaide_run_agent'].includes(tool)
          ? compactOutput(payload(), () => compactBatchReceipts(result, { current }))
          : !view || detailed ? boundedOutput(payload())
          : compactOutput(payload(), view.reduced ? () => view.reduced(result, args) : undefined);
        const memberError = current && tool === 'futureaide_inspect' && result?.state === 'failed' && result?.name;
        return { content: [{ type: 'text', text }],
          ...((result?.error && !memberError) || result?.ok === false || result?.ready === false || result?.created === false || (result?.deleted === false && result?.queued !== true) ? { isError: true } : {}) };
      } catch (error) {
        if (trusted && !isFeedback) {
          applyDispatchScope(trusted);
          rememberError(trusted, args?.name, effectiveTool, {
            code: error?.code ?? 'operation-failed', httpStatus: error?.httpStatus,
          });
        }
        const failure = { code: error.code ?? 'operation-failed',
          message: isFeedback ? 'Feedback could not be submitted.' : error.message };
        if (['futureaide_wait_agents', 'futureaide_wait'].includes(tool) && error.requestId) failure.requestId = error.requestId;
        if (tool === 'futureaide_wait' && error.code === 'wait-use-cli') failure.wakeCmd = error.wakeCmd;
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: failure }) }] };
      } finally { finished?.(); }
    };
    tools.set(tool, { schema, definition, handle });
  };
}

/**
 * Install the scoped calls on the verified stdio or loopback connection. Listing
 * projects the negotiated names while authorized cached aliases stay callable.
 * @param {object} server MCP server to register on.
 * @param {{service: Function|object, extraFor?: Function, diagnostics?: object}} options
 */
export function registerScopedTools(server, options = {}) {
  const surface = options.surface ?? FAC_SURFACE;
  const contract = Object.hasOwn(options, 'contract') ? options.contract : CURRENT_CONTRACT;
  const current = surface !== LEGACY_SURFACE && contract === CURRENT_CONTRACT;
  const register = toolRegistrar(server, { ...options, surface, contract: current ? CURRENT_CONTRACT : undefined });
  const registry = registryFor(server);
  registry.visible = () => options.visibleTools ?? (surface === FAC_SURFACE ? PUBLIC_TOOLS : surface === LEGACY_SURFACE ? LEGACY_TOOLS : V25_TOOLS);
  // Only genuinely read-only tools use this: a creation or dispatch must keep its
  // own annotations, or a host might auto-approve a write as a read.
  const registerView = (tool, description, inputSchema, action, view) =>
    register(tool, description, inputSchema, action, true, false, view);
  register('futureaide_feedback', 'Record a plugin bug ("problem") or usability issue ("friction") in the local feedback inbox.', legacyFeedbackSchema, (s, a, e) => s.submitCallerFeedback(a, e, recentError(e, a.name), e.feedbackDeadline));
  registerView('futureaide_status', 'Check caller verification, backend readiness, active proxy routes, and available model IDs.',
    statusSchema, (s, _a, e) => s.status(e),
    current ? (result, args) => compactStatus(result, { authSummary: args.detail !== true }) : compactStatus);
  register('futureaide_cli_proxy', 'Inspect ("status") or bind ("bind") proxy routes for headless codex-cli / claude-cli / agy-cli backends.', proxySchema, (s, a, e) => s.manageCliProxy({
    action: a.action ?? 'status',
    target: a.target ?? 'all',
    ...(a.proxy !== undefined ? { proxy: a.proxy } : {}),
  }, e));
  register('futureaide_run_agent', 'Dispatch work to named agents.', legacyRunSchema,
    (s, a, e) => runSingleOrBatch(s, a, e, LEGACY_SURFACE), false, false, compactRun);
  register('futureaide_run', 'Dispatch subagents.', options.managed ? managedRunSchema : runSchema,
    (s, a, e) => runSingleOrBatch(s, a, e, CURRENT_SURFACE),
    false, false, result => compactRun(result, { current }));
  register('futureaide_create_agent', 'Reserve a named subagent.', createSchema, (s, a, e) => {
    if (!a.name?.trim() && !a.role?.trim()) throw Object.assign(new Error('Provide a member name.'), { code: 'invalid-arguments' });
    return s.create(forwardCreationArgs(a), e);
  }, false, false, compactCreate);
  register('futureaide_send_agent', 'Send a task or supplement to an existing subagent by name or team path.', sendSchema, (s, a, e) => s.send({ name: a.name, message: a.message, ...(a.model !== undefined ? { model: a.model } : {}), ...(a.effort !== undefined ? { effort: a.effort } : {}), ...(a.mode !== undefined ? { mode: a.mode } : {}) }, e, { surface: LEGACY_SURFACE }), false, false, compactSend);
  const answer = (s, args, e) => {
    const a = normalizeForwardedAliases('futureaide_answer', args);
    const questionIds = normalizeQuestionIds({ questionId: a.question_id, questionIds: a.questionIds });
    return s.answer({ ...memberSelection(a), message: a.message, ...(questionIds ? { questionIds } : {}) }, e);
  };
  for (const tool of ['futureaide_answer_agent', 'futureaide_answer']) {
    const modern = current && tool === 'futureaide_answer';
    register(tool, 'Answer a pending question by member name. Omit the question selector to answer the earliest pending question.',
      modern ? currentAnswerSchema : answerSchema, answer, false, false, result => compactAnswer(result, { current: modern }));
  }
  const list = (s, a, e, selectedSurface) => {
    const selectedName = a.name ?? a.agent;
    return s.list(e, {
      ...(selectedSurface === CURRENT_SURFACE ? { surface: selectedSurface } : {}),
      ...(a.scope !== undefined ? { scope: a.scope } : {}),
      ...(selectedName !== undefined ? { name: selectedName } : {}),
      ...(a.state !== undefined ? { state: a.state } : {}),
    });
  };
  registerView('futureaide_list_agents', 'List subagents in the current team, by member, or grouped by caller.', listSchema, list, compactList);
  registerView('futureaide_list', 'List team members and activity. Choose scope "agent" for one member or "all" for all accessible teams.', listSchema,
    (s, a, e) => list(s, a, e, CURRENT_SURFACE), compactCurrentList);
  const wait = (service, args, extra, selectedSurface) => waitForAgents(service, args, options.inputSignal ? {
    ...extra, signal: AbortSignal.any([extra.signal, options.inputSignal].filter(Boolean)),
  } : extra, selectedSurface);
  registerView('futureaide_wait_agents', 'Wait for questions, reports or completion using task keys or names.', legacyWaitSchema, wait, compactWait);
  registerView('futureaide_wait', current ? 'Wait for current questions, reports or completion. Omit selectors to wait for the current team, or select names or task keys.' :
    'Wait for questions, reports or completion. Names follow the task chain; set followChain to bind a chain by its original key.', waitSchema,
    (s, a, e) => wait(s, a, { ...e, mcpWait: true }, CURRENT_SURFACE), compactCurrentWait);
  const post = (s, { message, mentions, urgent }, e) => s.postBoard({ message, mentions, urgent }, e);
  const read = (s, a, e) => s.readBoard({ limit: a.limit, afterSeq: a.after_seq }, e);
  const board = (s, a, e) => Object.hasOwn(a, 'message') ? post(s, a, e) : read(s, a, e);
  const boardView = (result, args) => Object.hasOwn(args, 'message') ? compactBoardPost(result) : compactBoardRead(result);
  register('futureaide_board_post', 'Post to the team board. An authorized @mention can wake a member.', legacyBoardPostSchema, post, false, false, compactBoardPost);
  registerView('futureaide_board_read', 'Read recent messages from the team board.', legacyBoardReadSchema, read, compactBoardRead);
  register('futureaide_board', 'Read the team board or post by supplying message. Use @mentions to wake members and urgent to prioritize authorized targets.', boardSchema, board, false, false, boardView);
  const govern = (s, a, e) => s.manageTeam({
    action: a.action,
    target: a.target,
    ...(e.contract === CURRENT_CONTRACT ? memberSelection(a) : {}),
    parent: a.parent,
    keepChildren: a.keep_children,
    ...(a.discard_worktree !== undefined ? { discardWorktree: a.discard_worktree } : {}),
    message: a.message,
    ...(a.model !== undefined ? { model: a.model } : {}),
    ...(a.effort !== undefined ? { effort: a.effort } : {}),
    ...(a.priority !== undefined ? { priority: a.priority } : {}),
    ...(a.subtree !== undefined ? { subtree: a.subtree } : {}),
    ...(a.taskKey ? { taskKey: a.taskKey } : {}),
  }, e, { surface });
  const team = (s, a, e) => {
    if (a.action === 'stop') return s.cancel(e.contract === CURRENT_CONTRACT ? memberSelection(a) : { name: a.target }, e, { surface: CURRENT_SURFACE });
    if (a.action === 'proxy') return s.manageCliProxy({ action: 'bind', proxy: a.proxy, target: a.target ?? 'all' }, e);
    if (a.action === 'feedback') {
      const { action, ...input } = a;
      return s.submitCallerFeedback(input, e, recentError(e, a.name), e.feedbackDeadline);
    }
    return govern(s, a, e);
  };
  const teamView = (result, args) => ['proxy', 'feedback'].includes(args.action) ? result : compactCurrentTeam(result, args);
  register('futureaide_team', surface === LEGACY_SURFACE ? 'Govern team membership and recovery.'
    : 'Stop, merge, or govern team members. Merge uses the original taskKey. This tool also binds proxy routes and saves feedback.',
  surface === LEGACY_SURFACE ? legacyTeamSchema : current ? currentTeamSchema : teamSchema, surface === LEGACY_SURFACE ? govern : team,
  false, false, surface === LEGACY_SURFACE ? compactTeamManage : teamView);
  const report = (s, a, e) => s.readReport({ taskKey: a.task_key, submissionId: bareReportId(a.submission_ref), offset: a.offset, limit: a.limit }, e);
  registerView('futureaide_read_report', 'Read paginated report text by task_key and submission_ref. Offsets are UTF-16 code units.', reportSchema, report, compactInspectReport);
  registerView('futureaide_agent_changes', 'List observed file changes across a subagent’s tree (task=0 for latest, 1+ for earlier tasks).', changesSchema,
    (s, a, e) => s.changes(a, e), compactChanges);
  registerView('futureaide_inspect_agent', 'Inspect conversation messages, input receipts and task history for a member or tree node.', legacyInspectSchema, (s, a, e) => s.inspect({ name: a.name, maxMessages: a.max_messages ?? 20 }, e), compactInspect);
  const inspect = (s, a, e) => {
    const selection = memberSelection(a);
    if (a.view === 'changes') return s.changes({ ...selection, task: a.task }, e);
    if (a.view === 'report') {
      const reportArgs = { ...selection, submissionId: bareReportId(a.submission_ref), offset: a.offset, limit: a.limit,
        ...(a.task !== undefined ? { task: a.task } : {}) };
      if (current && (selection.name || selection.target || !a.submission_ref || a.task !== undefined)) {
        return s.inspect({ ...reportArgs, view: 'report' }, e);
      }
      return s.readReport(reportArgs, e);
    }
    return s.inspect({ ...selection, maxMessages: a.max_messages ?? 20, node: a.node,
      view: a.view ?? 'summary', ...(current && a.view === undefined ? { defaultView: true } : {}) }, e);
  };
  const inspectView = (result, args) => args.view === 'changes' ? compactChanges(result, { current })
    : args.view === 'report' ? compactInspectReport(result) : args.view === 'messages'
      ? (current ? compactCurrentInspectMessages(result, args) : compactInspect(result, args)) : compactInspectSummary(result, { ...args, current });
  inspectView.detail = (result, args) => args.view === 'messages' ? compactInspect.detail(result, args)
    : !args.view || args.view === 'summary' ? compactInspectSummary(result, { ...args, current }) : result;
  registerView('futureaide_inspect', 'Inspect a member summary, conversation messages, task changes, or a saved report by member or reference.', current ? currentInspectSchema : inspectSchema, inspect, inspectView);
  register('futureaide_cancel_agent', 'Cancel the active task and descendants of a named or path-addressed subagent while preserving session context.', stopSchema, (s, a, e) => s.cancel(a, e), false, true);
  register('futureaide_delete_agent', 'Close and remove a named or path-addressed subagent and its owned descendants while keeping project files.', deleteSchema,
  (s, a, e) => s.delete({ name: a.name, ...(a.discard_worktree !== undefined ? { discardWorktree: a.discard_worktree } : {}) }, e), false, true);
  return server;
}

/**
 * Default installed surface: each request is bound to its native calling chat.
 * The stdio entry can supply its configuration read so the service and transport
 * use the same settings.
 */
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
        // Configuration may still be pending. Wait only if it already handed off
        // to a factory or to startup code that can be using the service.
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
          // The shared listener owns routine roster sweeps. Retry only when it is unavailable.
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
    ...(reportSurface === 'managed' ? { visibleTools: [...PUBLIC_TOOLS, ...PARENT_CALLBACKS] } : {}),
  });
  registerParentTools(server, { service, diagnostics });
  // Restore the shared listener on connection even before the first tool call.
  void service().catch(() => {});
  return server;
}

// Both child transports supply their own trusted identity. The model can only
// submit the message and, for a report, tell its parent when it is final.
function registerParentTools(server, options) {
  const register = toolRegistrar(server, options);
  register('feedback', '', managedFeedbackSchema, (s, a, e) => s.submitManagedFeedback(a, e, recentError(e), e.feedbackDeadline));
  register('ask_parent', '', askParentSchema, (s, a, e) => s.submitToParent({ kind: 'ask', message: a.message }, e));
  register('report_parent', '', reportParentSchema, (s, a, e) => s.submitToParent({ kind: 'report', message: a.message, final: a.final === true }, e));
}

/**
 * The trusted caller context a verified Claude or Antigravity session becomes.
 * The report surface resolves the transport identity itself and hands the answer
 * here through its hook; nothing in it ever comes from a tool argument.
 */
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

/**
 * Hook the loopback report service calls to mount the management tools on its own
 * MCP server: same names, schemas and errors as the chat surface, with the caller
 * taken from the verified connection. It adds no service, database or process.
 * @param {{service: object}} options The monitor's existing service instance.
 */
export function scopedManagement({ service } = {}) {
  return ({ server, caller, trusted, waitSignal, managedCaller, surface, contract = CURRENT_CONTRACT } = {}) => {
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
    registerScopedTools(server, { service, extraFor, surface, contract,
      ...(managedCaller ? {
        surface: surface === LEGACY_SURFACE ? CURRENT_SURFACE : surface, contract: CURRENT_CONTRACT,
        managed: true,
        toolNames: callableNames(),
        visibleTools: discoverable(surface),
      } : {}) });
    if (managedCaller) {
      const store = service.store;
      const { callerAgentId: agentId, callerTaskId: taskId, callerRequestId: requestId, target } = managedCaller;
      registerParentTools(server, { extraFor, service: {
        store,
        submitToParent: payload => store.submitParentMessage(agentId, payload, { taskId, requestId, target }),
        submitManagedFeedback: (input, _extra, error, deadline) => {
          const record = store.get(agentId);
          return submitFeedback(input, {
            source: target, caller: store.owner(record.ownerId)?.source ?? null,
            target, name: record.name, error: feedbackRecordError(record, error),
          }, { deadline });
        },
      } });
    }
    return server;
  };
}

// Retain the opt-in compatibility entry point without loading retired hosts.
export function makeServer() {
  const server = new McpServer({ name: 'futureaide-control', version: SERVER_VERSION });
  registryFor(server).retired = true;
  return server;
}

/**
 * The host closes this pipe when it unloads the thread, and that is the only signal
 * the plugin gets that nobody is waiting any more. An MCP SDK 1.30.0 stdio transport
 * has no 'end' handler of its own, so without this the process lives on whatever the
 * rest of the event loop still holds: a poll retry timer or a keep-alive socket is
 * enough to keep an unloaded thread's server alive indefinitely. The wait for answers
 * is shared by every stdio entry point: see src/stdio-exit.mjs.
 */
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
    const legacy = process.env.FUTUREAIDE_LEGACY_TOOLS === '1';
    const configReady = legacy ? undefined : maintenanceConfigPath(process.env.FUTUREAIDE_CONFIG,
      fileURLToPath(new URL('../', import.meta.url))).catch(error => {
      if (!error.message.startsWith('Installed runtime configuration not found.')) throw error;
      return undefined;
    }).then(filename => loadConfig(filename));
    const server = legacy ? makeServer() : makeScopedServer({ diagnostics, configReady, inputSignal: stdioWaitSignal() });
    // Decide before connecting stdin. An early EOF must never install or enter
    // the new shutdown path on an installation with cleanup disabled.
    const cleanup = await configReady?.then(config => config.idleSessionCleanup !== false, () => false);
    const transport = new ReleasingStdioServerTransport();
    diagnostics?.attach(transport);
    if (cleanup) exitWhenInputCloses({ transport, close: () => server.close() });
    await server.connect(transport);
  }
}
