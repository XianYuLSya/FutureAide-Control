import { z } from 'zod';
import { MANAGED_ROLE_TIERS } from './team-config-defaults.mjs';

export const SURFACE_HEADER = 'x-futureaide-surface';
export const CURRENT_SURFACE = 'v2.5';
export const LEGACY_SURFACE = 'v2.4';
export const CONTRACT_HEADER = 'x-futureaide-contract';
export const CURRENT_CONTRACT = '2.6';
export const SERVER_VERSION = '2.6.1';
export const currentContractHeaders = {
  [SURFACE_HEADER]: CURRENT_SURFACE, [CONTRACT_HEADER]: CURRENT_CONTRACT,
};

export const isWakeConversationId = value => typeof value === 'string'
  && /^[\p{L}\p{N}_][\p{L}\p{N}._:-]{0,159}$/u.test(value);

const symbol = name => 'futureaide_' + name;
export const PUBLIC_TOOLS = Object.freeze(['run', 'wait', 'answer', 'list', 'board', 'team', 'status', 'inspect'].map(symbol));
const aliases = {
  run: ['run_agent', 'create_agent', 'send_agent'],
  wait: ['wait_agents'],
  answer: ['answer_agent'],
  list: ['list_agents'],
  board: ['board_post', 'board_read'],
  team: ['cli_proxy', 'feedback', 'cancel_agent', 'delete_agent'],
  inspect: ['inspect_agent', 'agent_changes', 'read_report'],
};
export const LEGACY_ALIASES = Object.freeze(Object.entries(aliases).flatMap(([name, entries]) =>
  entries.map(entry => [symbol(entry), symbol(name)])));
export const LEGACY_TOOLS = Object.freeze(['feedback', 'status', 'cli_proxy', 'run_agent', 'create_agent',
  'send_agent', 'answer_agent', 'list_agents', 'wait_agents', 'board_post', 'board_read', 'team',
  'read_report', 'agent_changes', 'inspect_agent', 'cancel_agent', 'delete_agent'].map(symbol));
export const RETIRED_TOOLS = Object.freeze(['register_peer', 'list_peers', 'inbox', 'unregister_peer',
  'archive_peer', 'send_peer', 'read_exchange', 'reply_exchange', 'spawn_agent', 'followup_agent',
  'wait_agent', 'connect', 'sessions', 'read', 'watch', 'send', 'cancel', 'models', 'create_session',
  'attach_session', 'select_model', 'capabilities', 'notify_codex', 'profiles', 'profile_create'].map(symbol));

export const PARENT_TOOLS = Object.freeze(['ask_parent', 'report_parent', 'feedback']);
export const LEGACY_MANAGED_BASE = Object.freeze([...PARENT_TOOLS, symbol('board_post'), symbol('board_read')]);
export const LEGACY_MANAGED_REVIEW = Object.freeze([...LEGACY_MANAGED_BASE,
  ...['run_agent', 'wait_agents', 'read_report', 'list_agents', 'answer_agent', 'cancel_agent'].map(symbol)]);
export const LEGACY_MANAGED_LEAD = Object.freeze([...LEGACY_MANAGED_REVIEW,
  ...['create_agent', 'send_agent', 'team', 'inspect_agent', 'agent_changes', 'delete_agent'].map(symbol)]);

export function managedDiscovery(tier, surface) {
  if (surface === LEGACY_SURFACE) {
    const names = tier === 'lead' ? LEGACY_MANAGED_LEAD : tier === 'review' ? LEGACY_MANAGED_REVIEW : LEGACY_MANAGED_BASE;
    return [...LEGACY_MANAGED_BASE, ...LEGACY_TOOLS.filter(tool => names.includes(tool) && !LEGACY_MANAGED_BASE.includes(tool))];
  }
  const names = tier === 'base' ? [symbol('board')] : PUBLIC_TOOLS.filter(name => name !== symbol('status'));
  return [...PARENT_TOOLS, ...names];
}

export function managedCallable(tier) {
  return [...new Set([...managedDiscovery(tier, CURRENT_SURFACE), ...managedDiscovery(tier, LEGACY_SURFACE)])];
}

export const detail = z.boolean().optional();
export const name = z.string().min(1).max(80);
export const memberPath = z.string().min(1).max(160);
export const role = z.string().min(1).max(40).optional();
export const text = (max = 100000) => z.string().min(1).max(max).refine(value => value.trim().length > 0, 'Message must contain non-whitespace text.');
export const proxy = z.union([z.number().int(), z.string().min(1)]);
export const proxyTarget = z.enum(['codex-cli', 'claude-cli', 'agy-cli', 'all']);
export const taskKey = z.string().min(1).max(512);
export const mode = z.enum(['steer', 'queue', 'urgent']).optional();
export const priorities = ['high', 'normal', 'low'];
const priority = z.enum(priorities).optional();
export const statusSchema = z.strictObject({ detail });
export const feedbackShape = {
  kind: z.enum(['problem', 'friction']),
  message: text(1200),
  severity: z.enum(['low', 'medium', 'high']).optional(),
};
const currentTargets = ['codex-desktop', 'codex-cli', 'claude-cli', 'agy-cli'];
const target = z.enum(['dsh', ...currentTargets]).optional();
const currentTarget = z.enum(currentTargets).optional();
const lifetime = z.enum(['once', 'persistent']);
const model = z.string().min(1).optional();
const effort = z.string().min(1).optional();
const baseSha = z.string().regex(/^(?:[a-f\d]{40}|[a-f\d]{64})$/i).optional();
const worktree = z.boolean().optional();
const workdir = z.string().min(1).refine(value => value.trim() && !value.includes('\0')).optional();
const timeout_minutes = z.number().int().min(1).max(240).optional();
const runOptions = { role, target, model, effort, worktree, baseSha, proxy: proxy.optional() };
const runItem = z.strictObject({
  ...runOptions, name: name.optional(), message: text(), timeout_minutes, lifetime: lifetime.optional(), mode,
});
const legacyRunShape = {
  ...runItem.shape, message: text().optional(), tasks: z.array(runItem).min(1).max(20).optional(), detail,
};
export const legacyRunSchema = z.strictObject(legacyRunShape);
const role_tier = z.enum(MANAGED_ROLE_TIERS).optional();
export const runSchema = z.strictObject({
  ...legacyRunShape, name: memberPath.optional(), target: currentTarget, role_tier, workdir, priority,
  tasks: z.array(runItem.extend({ name: memberPath.optional(), target: currentTarget, role_tier, workdir, priority })).min(1).max(20).optional(),
}).superRefine((args, ctx) => {
  if (args.tasks && Object.hasOwn(args, 'message')) issue(ctx, 'A batch requires a message per item, without a top-level message.');
});
export const createSchema = z.strictObject({ ...runOptions, name: name.optional(), lifetime });
export const sendSchema = z.strictObject({ name: memberPath, message: text(), model, effort, mode, detail });
export const answerSchema = z.strictObject({
  name: memberPath, message: text(), question_id: taskKey.optional(), questionIds: z.array(taskKey).min(1).optional(), detail,
});
export const listSchema = z.strictObject({
  scope: z.enum(['team', 'agent', 'all']).optional(), name: memberPath.optional(), role, detail,
  state: z.string().min(1).max(64).optional(),
});
const waitShape = {
  names: z.array(memberPath).min(1).max(50).optional(),
  taskKeys: z.array(taskKey).min(1).max(50).optional(),
  after: z.string().min(1).optional(),
  barrier: z.enum(['any', 'all']).optional(),
  timeout_seconds: z.number().int().min(0).max(45).optional(),
  detail,
};
export const legacyWaitSchema = z.strictObject(waitShape);
export const waitSchema = z.strictObject({ ...waitShape, followChain: z.boolean().optional() }).superRefine((args, ctx) => {
  if ((args.names && args.taskKeys) || (args.followChain !== undefined && !args.taskKeys)) {
    issue(ctx, 'Select either names or taskKeys. followChain applies to taskKeys.');
  }
  for (const values of [args.names, args.taskKeys].filter(Boolean)) {
    if (values.some(value => !value.trim()) || new Set(values).size !== values.length) issue(ctx, 'Wait selectors must be nonempty and unique.');
  }
});
export const proxySchema = z.strictObject({
  action: z.enum(['status', 'bind']).optional(),
  target: proxyTarget.optional(),
  proxy: proxy.optional(),
}).superRefine((args, ctx) => {
  if ((args.action === 'bind') !== Object.hasOwn(args, 'proxy')) issue(ctx, 'Only proxy bind accepts and requires a proxy.');
});

function issue(ctx, message, path = []) {
  ctx.addIssue({ code: 'custom', message, path });
}

function checkFields(args, ctx, fields, required = []) {
  for (const key of Object.keys(args)) {
    if (!fields.includes(key)) issue(ctx, `Field ${key} is invalid for this operation.`, [key]);
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) issue(ctx, `Field ${key} is required for this operation.`, [key]);
  }
}

const boardReadShape = {
  limit: z.number().int().min(1).max(100).optional(),
  after_seq: z.number().int().min(0).optional(),
};
const boardPostShape = { message: text(4000), urgent: z.boolean().optional(), detail };
export const legacyBoardPostSchema = z.strictObject(boardPostShape);
export const legacyBoardReadSchema = z.strictObject(boardReadShape);
export const boardSchema = z.strictObject({
  ...boardPostShape, ...boardReadShape,
  message: boardPostShape.message.optional(),
  mentions: z.array(memberPath).max(100).optional(),
}).superRefine((args, ctx) => {
  const fields = Object.hasOwn(args, 'message')
    ? [...Object.keys(boardPostShape), 'mentions']
    : [...Object.keys(boardReadShape), 'detail'];
  checkFields(args, ctx, fields);
});

export const reportSchema = z.strictObject({
  task_key: taskKey,
  submission_ref: taskKey,
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(20000).optional(),
});
export const legacyInspectSchema = z.strictObject({
  name: memberPath, node: z.string().min(1).max(200).optional(), max_messages: z.number().int().min(1).max(100).optional(), detail,
});
export const changesSchema = z.strictObject({ name: memberPath, task: z.number().int().min(0).optional(), detail });
export const legacyFeedbackSchema = z.strictObject({ ...feedbackShape, name: name.optional() });
export const stopSchema = z.strictObject({ name: memberPath });
export const deleteSchema = z.strictObject({ name: memberPath, discard_worktree: z.boolean().optional() });
export const inspectSchema = z.strictObject({
  ...reportSchema.partial().shape,
  view: z.enum(['summary', 'messages', 'changes', 'report']).optional(),
  name: memberPath.optional(),
  node: z.string().min(1).max(200).optional(),
  max_messages: z.number().int().min(1).max(100).optional(),
  task: z.number().int().min(0).optional(),
  detail,
}).superRefine((args, ctx) => {
  const view = args.view ?? 'summary';
  if (view === 'report') return checkFields(args, ctx, ['view', ...Object.keys(reportSchema.shape)], ['task_key', 'submission_ref']);
  checkFields(args, ctx, ['view', 'name', 'detail', ...(view === 'changes' ? ['task'] : ['node', 'max_messages'])], ['name']);
});

const governance = {
  adopt: ['target', 'parent', 'message'],
  kick: ['target', 'keep_children', 'discard_worktree'],
  reparent: ['target', 'parent'],
  resume: ['target', 'message'],
  strays: [],
  sweep: [],
  merge: ['target', 'taskKey'],
};
const teamShape = {
  target: memberPath.optional(),
  parent: memberPath.nullable().optional(),
  keep_children: z.boolean().optional(),
  discard_worktree: z.boolean().optional(),
  message: text(20000).optional(),
  detail,
};
export const legacyTeamSchema = z.strictObject({
  ...teamShape,
  action: z.enum(Object.keys(governance)),
}).superRefine((args, ctx) => {
  checkFields(args, ctx, ['action', 'detail', ...governance[args.action].filter(field => field !== 'taskKey')]);
});
export const teamSchema = z.strictObject({
  ...teamShape,
  model,
  effort,
  kind: feedbackShape.kind.optional(),
  severity: feedbackShape.severity,
  name: name.optional(),
  proxy: proxy.optional(),
  taskKey: taskKey.optional(),
  action: z.enum([...Object.keys(governance), 'stop', 'proxy', 'feedback']),
}).superRefine((args, ctx) => {
  const { action } = args;
  if (action === 'proxy') {
    checkFields(args, ctx, ['action', 'target', 'proxy'], ['proxy']);
    if (args.target !== undefined && !proxyTarget.safeParse(args.target).success) issue(ctx, 'Unknown CLI proxy target.', ['target']);
  } else if (action === 'feedback') {
    checkFields(args, ctx, ['action', 'kind', 'message', 'severity', 'name'], ['kind', 'message']);
    if (args.message?.length > 1200) issue(ctx, 'Feedback message cannot exceed 1200 characters.', ['message']);
  } else if (action === 'stop') {
    checkFields(args, ctx, ['action', 'target', 'detail'], ['target']);
  } else {
    const required = action === 'merge' ? ['target', 'taskKey'] : action === 'reparent' ? ['target', 'parent']
      : action === 'kick' ? ['target'] : [];
    checkFields(args, ctx, ['action', 'detail', ...governance[action], ...(action === 'resume' ? ['model', 'effort'] : [])], required);
  }
});

const memberSelectors = {
  name: memberPath.optional(), target: memberPath.optional(),
  task_key: taskKey.optional(), taskKey: taskKey.optional(),
};
const selectorFields = Object.keys(memberSelectors);
const hasMemberSelector = args => selectorFields.some(key => args[key]?.trim());
const memberActions = new Set(['stop', 'kick', 'merge', 'resume', 'reparent']);

export const currentAnswerSchema = z.strictObject({ ...answerSchema.shape, ...memberSelectors }).superRefine((args, ctx) => {
  if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
});
export const currentInspectSchema = z.strictObject({ ...inspectSchema.shape, ...memberSelectors }).superRefine((args, ctx) => {
  const view = args.view ?? 'summary';
  if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
  const fields = view === 'report' ? Object.keys(reportSchema.shape)
    : view === 'changes' ? ['task'] : ['node', 'max_messages'];
  checkFields(args, ctx, ['view', 'detail', ...selectorFields, ...fields]);
});
export const currentTeamSchema = z.strictObject({
  ...teamSchema.shape, ...memberSelectors, priority, subtree: z.boolean().optional(),
  action: z.enum([...teamSchema.shape.action.options, 'priority']),
}).superRefine((args, ctx) => {
  const { action } = args;
  if (action === 'priority') {
    if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
    checkFields(args, ctx, ['action', 'detail', ...selectorFields, 'priority', 'subtree'], ['priority']);
    return;
  }
  if (!memberActions.has(action)) {
    for (const problem of teamSchema.safeParse(args).error?.issues ?? []) ctx.addIssue(problem);
    return;
  }
  if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
  const fields = action === 'stop' ? [] : governance[action];
  checkFields(args, ctx, ['action', 'detail', ...selectorFields, ...fields,
    ...(action === 'resume' ? ['model', 'effort'] : [])], action === 'reparent' ? ['parent'] : []);
});

export function memberSelection(args) {
  if (args.task_key !== undefined && args.taskKey !== undefined && args.task_key !== args.taskKey) {
    throw Object.assign(new Error('Conflicting task key aliases.'), { code: 'invalid-arguments' });
  }
  const key = args.task_key ?? args.taskKey;
  return {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.target !== undefined ? { target: args.target } : {}),
    ...(key !== undefined ? { taskKey: key } : {}),
  };
}

export const isWaitTool = name => name === symbol('wait') || name === symbol('wait_agents');
export const isBoardPost = (name, args) => name === symbol('board_post') || (name === symbol('board') && Object.hasOwn(args, 'message'));
export const isBoardRead = (name, args) => name === symbol('board_read') || (name === symbol('board') && !Object.hasOwn(args, 'message'));

export function readOnlyCall(name, args = {}) {
  if (name === symbol('status')) return statusSchema.safeParse(args).success;
  if (name === symbol('cli_proxy')) return (args.action ?? 'status') === 'status' && proxySchema.safeParse(args).success;
  return isWaitTool(name) || isBoardRead(name, args) || [
    'list', 'inspect', 'list_agents', 'agent_changes', 'inspect_agent', 'read_report',
  ].map(symbol).includes(name);
}

export function parseInput(schema, args) {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  const message = parsed.error.issues.map(entry => entry.message).join(' ');
  throw Object.assign(new Error(message), { code: 'invalid-arguments' });
}

const namedSchemas = new Map(Object.entries({
  run: runSchema, run_agent: legacyRunSchema, create_agent: createSchema, send_agent: sendSchema,
  answer: answerSchema, answer_agent: answerSchema, list: listSchema, list_agents: listSchema,
  wait: waitSchema, wait_agents: legacyWaitSchema, board: boardSchema, board_post: legacyBoardPostSchema,
  board_read: legacyBoardReadSchema, status: statusSchema, team: teamSchema, inspect: inspectSchema,
  read_report: reportSchema, inspect_agent: legacyInspectSchema, agent_changes: changesSchema,
  cli_proxy: proxySchema, feedback: legacyFeedbackSchema, cancel_agent: stopSchema, delete_agent: deleteSchema,
}).map(([name, schema]) => [symbol(name), schema]));

export function validateToolArgs(name, args, schema = namedSchemas.get(name)) {
  if ([symbol('run'), symbol('run_agent'), symbol('create_agent')].includes(name)
      && [args, ...(Array.isArray(args?.tasks) ? args.tasks : [])].some(item => item?.target === 'dsh')) {
    throw Object.assign(new Error('The DSH execution target has been retired.'), { code: 'target-retired' });
  }
  return schema ? parseInput(schema, args) : args;
}

const jsonSchemas = new WeakMap();
export function publicTool(name, description, schema, { readOnly = false, destructive = false } = {}) {
  let inputSchema = jsonSchemas.get(schema);
  if (!inputSchema) {
    inputSchema = z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
    jsonSchemas.set(schema, inputSchema);
  }
  return {
    name, description, inputSchema,
    annotations: { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: readOnly, openWorldHint: !readOnly },
  };
}

export function diagnosticTool(name, args) {
  if (name !== symbol('team')) return name;
  if (args.action === 'proxy') return symbol('cli_proxy');
  if (args.action === 'feedback') return symbol('feedback');
  return name;
}

const upgradeRequired = (version = '2.5') =>
  Object.assign(new Error(`This operation requires a v${version} loopback service.`), { code: 'surface-upgrade-required' });

export function mapLegacyCall(name, args, advertised) {
  args = validateToolArgs(name, args);
  const map = (legacyName, input = args) => {
    const name = symbol(legacyName);
    if (!advertised.has(name)) throw upgradeRequired();
    return { name, arguments: input };
  };
  if (name === symbol('run')) {
    if ([args, ...(args.tasks ?? [])].some(item => item.priority !== undefined)) throw upgradeRequired('2.6.1');
    if ([args, ...(args.tasks ?? [])].some(item => item.workdir !== undefined)) throw upgradeRequired('2.5.2');
    if ([args, ...(args.tasks ?? [])].some(item => item.role_tier !== undefined
        || ['urgent', 'steer'].includes(item.mode) || item.name?.length > 80)) throw upgradeRequired();
    if (args.tasks || Object.hasOwn(args, 'message')) return map('run_agent', { mode: 'queue', ...args });
    const { timeout_minutes, detail, mode, ...reservation } = args;
    if (timeout_minutes !== undefined || mode !== undefined) throw upgradeRequired();
    return map('create_agent', { lifetime: 'once', ...reservation });
  }
  if (name === symbol('wait')) {
    if (args.names || args.followChain) throw upgradeRequired();
    const { followChain, ...input } = args;
    return map('wait_agents', input);
  }
  if (name === symbol('answer')) return map('answer_agent');
  if (name === symbol('list')) return map('list_agents');
  if (name === symbol('status')) return map('status', parseInput(statusSchema, args));
  if (name === symbol('board')) {
    const { detail, ...input } = args;
    if (args.urgent || args.mentions) throw upgradeRequired();
    return Object.hasOwn(input, 'message') ? map('board_post', args) : map('board_read', input);
  }
  if (name === symbol('inspect')) {
    const { view = 'summary', ...input } = args;
    if (view === 'changes') return map('agent_changes', input);
    if (view === 'report') return map('read_report', input);
    if (view === 'messages') return map('inspect_agent', input);
    throw upgradeRequired();
  }
  if (name === symbol('team')) {
    const { action, ...input } = args;
    if (input.model !== undefined || input.effort !== undefined) throw upgradeRequired('2.5.2');
    if (action === 'priority') throw upgradeRequired('2.6.1');
    if (action === 'merge') throw upgradeRequired();
    if (action === 'stop') return map('cancel_agent', { name: input.target });
    if (action === 'proxy') return map('cli_proxy', { action: 'bind', ...input });
    if (action === 'feedback') return map('feedback', input);
    return map('team', { action, ...input });
  }
  return { name, arguments: args };
}

export function isForwardedFeedback(name, args) {
  return diagnosticTool(name, args) === symbol('feedback');
}

export function requiresDispatchCapabilities(name, args = {}) {
  if (name === symbol('run')) return args.workdir !== undefined
    || (Array.isArray(args.tasks) && args.tasks.some(item => item?.workdir !== undefined));
  return name === symbol('team') && args.action === 'resume' && (args.model !== undefined || args.effort !== undefined);
}

const upgradedSchemas = new Map([
  [symbol('answer'), currentAnswerSchema], [symbol('inspect'), currentInspectSchema], [symbol('team'), currentTeamSchema],
]);

export const validateCurrentToolArgs = (name, args) => validateToolArgs(name, args, upgradedSchemas.get(name));

export function requiresContractDiscovery(name, args = {}) {
  if (requiresDispatchCapabilities(name, args)) return true;
  if (name === symbol('wait')) return !args.names && !args.taskKeys;
  const baseline = namedSchemas.get(name);
  return upgradedSchemas.has(name) && !baseline.safeParse(args).success;
}

function toBaselineArgs(name, args) {
  const { name: selectedName, target, taskKey: key } = memberSelection(args);
  const { name: _name, target: _target, taskKey: _key, task_key: _snake, ...rest } = args;
  if (selectedName && target && selectedName !== target) throw upgradeRequired(CURRENT_CONTRACT);
  const member = selectedName ?? target;
  if (name === symbol('inspect') && args.view === 'report') {
    if (member || !key || !args.submission_ref) throw upgradeRequired(CURRENT_CONTRACT);
    return { ...rest, task_key: key };
  }
  if (name === symbol('team') && args.action === 'merge') {
    if (!member || !key) throw upgradeRequired(CURRENT_CONTRACT);
    return { ...rest, target: member, taskKey: key };
  }
  if (key || !member) throw upgradeRequired(CURRENT_CONTRACT);
  return { ...rest, [name === symbol('team') ? 'target' : 'name']: member };
}

export function forwardCall(name, args, advertised) {
  args = validateCurrentToolArgs(name, args);
  if (name === symbol('status')) return { name, arguments: args };
  if (!PUBLIC_TOOLS.includes(name)) return { name, arguments: args };
  if (requiresDispatchCapabilities(name, args)) {
    const properties = Array.isArray(advertised)
      ? advertised.find(tool => tool.name === name)?.inputSchema?.properties : undefined;
    const supports = (fields, field) => fields != null && Object.hasOwn(fields, field);
    if (name === symbol('run')) {
      if ((args.workdir !== undefined && !supports(properties, 'workdir'))
          || (args.tasks?.some(item => item.workdir !== undefined)
            && !supports(properties?.tasks?.items?.properties, 'workdir'))) throw upgradeRequired('2.5.2');
    } else if ((args.model !== undefined && !supports(properties, 'model'))
        || (args.effort !== undefined && !supports(properties, 'effort'))) {
      throw upgradeRequired('2.5.2');
    }
  }
  const names = Array.isArray(advertised) ? new Set(advertised.map(tool => tool.name)) : advertised;
  const definition = Array.isArray(advertised) ? advertised.find(tool => tool.name === name) : undefined;
  const properties = definition?.inputSchema?.properties;
  if (name === symbol('wait') && !args.names && !args.taskKeys
      && definition?._meta?.['futureaide/contract'] !== CURRENT_CONTRACT) {
    throw upgradeRequired(CURRENT_CONTRACT);
  }
  if (upgradedSchemas.has(name) && requiresContractDiscovery(name, args)
      && !(Object.hasOwn(properties ?? {}, 'task_key') && Object.hasOwn(properties ?? {}, 'taskKey'))) {
    args = toBaselineArgs(name, args);
  }
  if (names.has(symbol('board'))) return { name, arguments: args };
  return mapLegacyCall(name, args, names);
}
