import { z } from 'zod';

export const SURFACE_HEADER = 'x-futureaide-surface';
export const CURRENT_SURFACE = 'v2.5';
export const FAC_SURFACE = 'fac-v3';
export const LEGACY_SURFACE = 'v2.4';
export const CONTRACT_HEADER = 'x-futureaide-contract';
export const CURRENT_CONTRACT = '2.6';
export const SERVER_VERSION = '3.0.0';
export const MCP_WAIT_SECONDS = 45;
export const MCP_WAIT_TRANSPORT_MS = 60000;
export const currentContractHeaders = Object.freeze({
  [SURFACE_HEADER]: FAC_SURFACE, [CONTRACT_HEADER]: CURRENT_CONTRACT,
});
export const v25ContractHeaders = Object.freeze({ ...currentContractHeaders, [SURFACE_HEADER]: CURRENT_SURFACE });

export const isWakeConversationId = value => typeof value === 'string'
  && /^[\p{L}\p{N}_][\p{L}\p{N}._:-]{0,159}$/u.test(value);

const symbol = name => 'futureaide_' + name;
const operations = ['run', 'wait', 'answer', 'list', 'board', 'team', 'status', 'inspect'];
export const V25_TOOLS = Object.freeze(operations.map(symbol));
export const PUBLIC_TOOLS = Object.freeze(operations.map(operation => 'fac_' + operation));
const canonicalNames = new Map(PUBLIC_TOOLS.map((name, index) => [name, V25_TOOLS[index]]));
const publicNames = new Map(V25_TOOLS.map((name, index) => [name, PUBLIC_TOOLS[index]]));
export const canonicalToolName = name => canonicalNames.get(name) ?? name;
export const publicToolName = name => publicNames.get(name) ?? name;
export const isPublicTool = name => publicNames.has(canonicalToolName(name));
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
export const MANAGED_TOOLS = Object.freeze([...PARENT_TOOLS, ...PUBLIC_TOOLS]);

export const SERVER_INSTRUCTIONS = `Call tools directly without reading individual tool schema JSON files.
After dispatch, run the returned wakeCmd once in the background with the host timeout disabled.
fac_run({ name, message, ...options } | { tasks: [{ name, message, ...options }], ...options }) Use an explicit name and a nonempty message per task. Reuse the same name to keep its binding. Give parallel tasks distinct names. Options are target?, model?, effort?, lifetime?, priority?, worktree?, workdir?, and baseSha? (requires a worktree). Managed CLI runs also accept mode (queue, urgent, or steer).
fac_wait({ name?: string | string[], after?, barrier?: "any" | "all", timeout_seconds? }) Use timeout_seconds from 0 to 45. Pass nextCursor as after to continue.
fac_answer({ name, message, question_id? }) Without question_id, answer the oldest pending question.
fac_list({ name?, state? })
fac_board({ limit?, after_seq? } | { message, mentions?, urgent? })
fac_team({ action: "kick", name: string | string[], keep_children?, discard_worktree? } | { name, ...actionArgs }) Other actionArgs are { action: "stop" | "merge" }, { action: "reparent", parent }, { action: "resume", message?, model?, effort? }, { action: "adopt", parent?, message? }, or { action: "priority", priority, subtree? }.
fac_status({})
fac_inspect({ name, view?, max_messages?, task?, offset?, limit? }) Use view summary, messages (max_messages?), changes (task?), or report (task?, offset?, limit?).
ask_parent({ message }) Ask your parent when blocked.
report_parent({ message, final?: boolean }) Use report_parent({ message, final: true }) to finish an assigned task. Omit final or pass false for progress.`;

export const V25_SERVER_INSTRUCTIONS = SERVER_INSTRUCTIONS.replace(/\bfac_\w+/g, canonicalToolName);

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
export const CLI_TARGETS = Object.freeze(currentTargets.slice(1));
const target = z.enum(['dsh', ...currentTargets]).optional();
const currentTarget = z.enum(currentTargets).optional();
const lifetime = z.enum(['once', 'persistent']);
const model = z.string().min(1).optional();
const effort = z.string().min(1).optional();
const baseSha = z.string().regex(/^(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$/).optional();
const worktree = z.boolean().optional();
const workdir = z.string().min(1).refine(value => value.trim() && !value.includes('\0')).optional();
const role_tier = z.string().min(1).max(40).optional();
const cachedRole = z.string().min(1).max(80).optional();
const runOptions = { role, target, model, effort, worktree, baseSha, proxy: proxy.optional() };
const runItem = z.strictObject({
  ...runOptions, role_tier, name: name.optional(), message: text(), lifetime: lifetime.optional(), mode,
});
const legacyRunShape = {
  ...runItem.shape, message: text().optional(), tasks: z.array(runItem).min(1).max(20).optional(), detail,
};
export const legacyRunSchema = z.strictObject(legacyRunShape);
const selector = memberPath.describe('Member name or full team path, 1–160 characters.');
const dispatchName = selector.describe('Member name or full team path, 1–160 characters. Required with message for a single task and in each batch item.');
const dispatchMessage = text().describe('Nonblank task, 1–100000 characters. Pair with name, or supply tasks instead.');
const dispatchFields = {
  target: currentTarget.describe('CLI backend. Omit to use a preset or existing binding.'),
  model: model.describe('Model ID for the selected CLI.'),
  effort: effort.describe('Effort supported by the selected model.'),
  lifetime: lifetime.optional().describe('once or persistent.'),
  mode: mode.describe('queue for ordered delivery. urgent or steer for immediate delivery where supported.'),
  priority: priority.describe('high, normal, or low.'),
  worktree: worktree.describe('True for a separate Git worktree.'),
  workdir: workdir.describe('Directory within the caller workspace.'),
  baseSha: baseSha.describe('40- or 64-character Git commit SHA. Requires an effective worktree, including one selected by preset.'),
};

function dispatchSchema(fields, taskName, extraFields = {}) {
  const item = z.strictObject({ name: taskName, message: dispatchMessage, ...fields });
  return z.strictObject({
    name: dispatchName.optional(), message: dispatchMessage.optional(), ...fields, ...extraFields,
    tasks: z.array(item).min(1).max(20).optional().describe(
      '1–20 tasks. Omit top-level name and message. Each item inherits top-level options and can override them.',
    ),
  }).superRefine((args, ctx) => {
    if (args.tasks) checkFields(args, ctx, ['tasks', ...Object.keys(fields), ...Object.keys(extraFields)]);
    else if (args.message === undefined) issue(ctx, 'Provide message.', ['message']);
    const checkItem = (task, fieldPath) => {
      if (!task.name?.trim() && (task.name !== undefined || !task.role?.trim())) {
        issue(ctx, 'Provide a nonempty member name.', [...fieldPath, 'name']);
      }
      if (task.target && task.client && task.target !== task.client) {
        issue(ctx, 'Choose one execution target.', [...fieldPath, 'target']);
      }
    };
    if (args.tasks) {
      if (args.target && args.client && args.target !== args.client) issue(ctx, 'Choose one execution target.', ['target']);
      args.tasks.forEach((task, index) => checkItem(task, ['tasks', index]));
    } else checkItem(args, []);
  });
}

const managedDispatchFields = {
  ...dispatchFields, target: z.enum(CLI_TARGETS).optional().describe(dispatchFields.target.description),
};
const { mode: _mode, ...publicDispatchFields } = managedDispatchFields;
const publicRunSchema = dispatchSchema(publicDispatchFields, dispatchName);
export const managedRunSchema = dispatchSchema(managedDispatchFields, dispatchName);
const cachedDispatchFields = { client: currentTarget, role: cachedRole, role_tier, proxy: proxy.optional() };
const cachedDispatchKeys = ['detail', ...Object.keys(cachedDispatchFields)];
const managedCachedRunSchema = dispatchSchema({
  ...managedDispatchFields, ...cachedDispatchFields, client: managedDispatchFields.target,
}, dispatchName.optional(), { detail });
export const runSchema = dispatchSchema({
  ...dispatchFields, ...cachedDispatchFields,
}, dispatchName.optional(), { detail });
export const createSchema = z.strictObject({ ...runOptions, name: name.optional(), lifetime });
export const sendSchema = z.strictObject({ name: memberPath, message: text(), model, effort, mode, detail });
const answerFields = {
  name: selector,
  message: text().describe('Nonblank answer, 1–100000 characters.'),
  question_id: taskKey.optional().describe('Question reference. Omit for the oldest pending question.'),
};
export const publicAnswerSchema = z.strictObject(answerFields);
export const answerSchema = z.strictObject({
  ...answerFields, name: answerFields.name.optional(), agent: memberPath.optional(),
  questionId: taskKey.optional(), questionIds: z.array(taskKey).min(1).optional(), detail,
}).superRefine((args, ctx) => {
  if (!args.name?.trim() && !args.agent?.trim()) issue(ctx, 'Provide name.', ['name']);
});
export const listSchema = z.strictObject({
  scope: z.enum(['team', 'agent', 'all']).optional(), name: memberPath.optional(), agent: memberPath.optional(), detail,
  state: z.string().min(1).max(64).optional(),
});
const waitShape = {
  names: z.array(memberPath).min(1).max(50).optional(),
  taskKeys: z.array(taskKey).min(1).max(50).optional(),
  after: z.string().min(1).optional(),
  barrier: z.enum(['any', 'all']).optional(),
  timeout_seconds: z.number().int().min(0).max(MCP_WAIT_SECONDS).optional(),
  detail,
};
export const legacyWaitSchema = z.strictObject(waitShape);
const waitName = z.union([memberPath, z.array(memberPath).min(1).max(50)]).optional();
export const waitSchema = z.strictObject({ ...waitShape, name: waitName, followChain: z.boolean().optional() }).superRefine((args, ctx) => {
  if ([args.name, args.names, args.taskKeys].filter(value => value !== undefined).length > 1
      || (args.followChain !== undefined && !args.taskKeys)) {
    issue(ctx, 'Use one wait selector. followChain applies to task keys.');
  }
  for (const values of [waitNames(args), args.taskKeys].filter(Boolean)) {
    if (values.some(value => !value.trim()) || new Set(values).size !== values.length) issue(ctx, 'Wait selectors must be nonempty and unique.');
  }
});

export const waitNames = args => typeof args.name === 'string' ? [args.name] : args.name ?? args.names;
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
    if (!fields.includes(key)) issue(ctx, `Field ${key} is invalid here. Use ${fields.join(', ')}.`, [key]);
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) issue(ctx, `Provide ${key}. Use ${fields.join(', ')}.`, [key]);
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
  name: memberPath.optional(), agent: memberPath.optional(), target: memberPath.optional(),
  task_key: taskKey.optional(), taskKey: taskKey.optional(),
};
const selectorFields = Object.keys(memberSelectors);
const hasMemberSelector = args => selectorFields.some(key => args[key]?.trim());
const memberActions = new Set(['stop', 'kick', 'merge', 'resume', 'reparent']);
const kickNames = z.array(memberPath.refine(value => value.trim().length > 0, 'Use a nonblank member name or path.')).min(1);
const teamName = z.union([memberPath, kickNames]);

export const currentAnswerSchema = z.strictObject({ ...answerSchema.shape, ...memberSelectors }).superRefine((args, ctx) => {
  if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
});
export const currentInspectSchema = z.strictObject({ ...inspectSchema.shape, ...memberSelectors }).superRefine((args, ctx) => {
  const view = args.view ?? 'summary';
  if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
  const fields = view === 'report' ? [...Object.keys(reportSchema.shape), 'task']
    : view === 'changes' ? ['task'] : ['node', 'max_messages'];
  checkFields(args, ctx, ['view', 'detail', ...selectorFields, ...fields]);
});
export const currentTeamSchema = z.strictObject({
  ...teamSchema.shape, ...memberSelectors, name: teamName.optional(), priority, subtree: z.boolean().optional(),
  action: z.enum([...teamSchema.shape.action.options, 'priority']),
}).superRefine((args, ctx) => {
  const { action } = args;
  if (Array.isArray(args.name)) {
    if (action !== 'kick') return issue(ctx, 'Only kick accepts a member name array.', ['name']);
    return checkFields(args, ctx, ['action', 'name', 'keep_children', 'discard_worktree', 'detail']);
  }
  if (action === 'priority') {
    if (!hasMemberSelector(args)) issue(ctx, 'Select a member by name, target, or task key.');
    checkFields(args, ctx, ['action', 'detail', ...selectorFields, 'priority', 'subtree'], ['priority']);
    return;
  }
  if (action === 'adopt') {
    return checkFields(args, ctx, ['action', 'detail', 'name', ...governance.adopt]);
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
  const resolvedName = args.name ?? args.agent;
  return {
    ...(resolvedName !== undefined ? { name: resolvedName } : {}),
    ...(args.target !== undefined ? { target: args.target } : {}),
    ...(key !== undefined ? { taskKey: key } : {}),
  };
}

export const isWaitTool = name => canonicalToolName(name) === symbol('wait') || name === symbol('wait_agents');
export const isBatchKick = (name, args) => canonicalToolName(name) === symbol('team') && args.action === 'kick' && Array.isArray(args.name);
export const isBoardPost = (name, args) => name === symbol('board_post') || (canonicalToolName(name) === symbol('board') && Object.hasOwn(args, 'message'));
export const isBoardRead = (name, args) => name === symbol('board_read') || (canonicalToolName(name) === symbol('board') && !Object.hasOwn(args, 'message'));

export function readOnlyCall(name, args = {}) {
  name = canonicalToolName(name);
  if (name === symbol('status')) return statusSchema.safeParse(args).success;
  if (name === symbol('cli_proxy')) return (args.action ?? 'status') === 'status' && proxySchema.safeParse(args).success;
  return isWaitTool(name) || isBoardRead(name, args) || [
    'list', 'inspect', 'list_agents', 'agent_changes', 'inspect_agent', 'read_report',
  ].map(symbol).includes(name);
}

function withoutLegacyTurnLimit({ timeout, timeout_minutes, ...input }) {
  return input;
}

export function parseInput(schema, args) {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  const message = parsed.error.issues.map(issue => issue.message).join(' ');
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

export function validateToolArgs(name, args, schema) {
  name = canonicalToolName(name);
  schema ??= namedSchemas.get(name);
  if ((name === symbol('run') || name === symbol('run_agent')) && args && typeof args === 'object' && !Array.isArray(args)) {
    args = withoutLegacyTurnLimit(args);
    if (Array.isArray(args.tasks)) args.tasks = args.tasks.map(item => item && typeof item === 'object' && !Array.isArray(item) ? withoutLegacyTurnLimit(item) : item);
  }
  if (name === symbol('team') && ['resume', 'adopt'].includes(args?.action)) args = withoutLegacyTurnLimit(args);
  if ([symbol('run'), symbol('run_agent'), symbol('create_agent')].includes(name)) {
    const items = [args, ...(Array.isArray(args?.tasks) ? args.tasks : [])];
    if (items.some(item => item?.target === 'dsh' || item?.client === 'dsh')) {
      throw Object.assign(new Error('DSH is retired. Choose codex-cli, claude-cli, or agy-cli.'), { code: 'target-retired' });
    }
    if (schema === managedRunSchema && items.some(item => item && cachedDispatchKeys.some(key => Object.hasOwn(item, key)))) {
      schema = managedCachedRunSchema;
    }
  }
  if (name === symbol('list') && args && Object.hasOwn(args, 'role')) {
    const { role: _role, ...input } = args;
    args = input;
  }
  return schema ? parseInput(schema, args) : args;
}

export function normalizeForwardedAliases(name, args) {
  name = canonicalToolName(name);
  if (name === symbol('answer') || name === symbol('answer_agent')) {
    const { agent, name: member = agent, questionId, question_id = questionId, ...input } = args;
    return { ...input, ...(member !== undefined ? { name: member } : {}),
      ...(question_id !== undefined ? { question_id } : {}) };
  }
  if (name === symbol('list') || name === symbol('list_agents')) {
    const { agent, name: member = agent, ...input } = args;
    return member === undefined ? input : { ...input, name: member };
  }
  if (name === symbol('wait') && args.name !== undefined) {
    const { name: _name, ...input } = args;
    return { ...input, names: waitNames(args) };
  }
  return args;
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

const publicSchemas = {
  run: ['Dispatch subagents.', publicRunSchema],
  wait: ['Wait for subagent activity.', z.strictObject({
    name: waitName.describe('One member name or path, or 1–50 unique names or paths.'),
    after: waitShape.after.describe('Cursor from an earlier wait.'),
    barrier: waitShape.barrier.describe('any or all (default).'),
    timeout_seconds: waitShape.timeout_seconds.describe(`0–${MCP_WAIT_SECONDS} seconds (default ${MCP_WAIT_SECONDS}).`),
  }), true],
  answer: ['Answer a subagent question.', publicAnswerSchema],
  list: ['List team members.', z.strictObject({
    name: selector.optional(),
    state: listSchema.shape.state.describe('Exact lifecycle state, 1–64 characters.'),
  }), true],
  board: ['Read or post team messages.', z.strictObject({
    message: boardSchema.shape.message.describe('Post: nonblank message, 1–4000 characters.'),
    mentions: boardSchema.shape.mentions.describe('Post: up to 100 member names or paths.'),
    urgent: boardSchema.shape.urgent.describe('Post: true to prioritize delivery.'),
    limit: boardSchema.shape.limit.describe('Read: 1–100 messages.'),
    after_seq: boardSchema.shape.after_seq.describe('Read: nonnegative message sequence.'),
  })],
  team: ['Manage team members.', z.strictObject({
    action: z.enum(['stop', 'kick', 'merge', 'reparent', 'resume', 'adopt', 'priority']).describe('stop, kick, merge, reparent, resume, adopt, or priority.'),
    name: teamName.describe('Member name or path. For kick, a nonempty array is also allowed. Use auto to adopt a same-project team.'),
    parent: teamShape.parent.describe('For reparent and adopt, a member name or path, or null for the root.'),
    keep_children: teamShape.keep_children.describe('kick: true to keep descendants.'),
    discard_worktree: teamShape.discard_worktree.describe('kick: true to discard the worktree.'),
    message: teamShape.message.describe('For resume and member adopt, a nonblank task of 1–20000 characters.'),
    model: model.describe('resume: model ID for the member CLI.'),
    effort: effort.describe('resume: effort supported by the selected model.'),
    priority: priority.describe('priority: high, normal, or low.'),
    subtree: z.boolean().optional().describe('priority: true to include descendants.'),
  })],
  status: ['Check readiness and capacity.', z.strictObject({}), true],
  inspect: ['Inspect a subagent.', z.strictObject({
    name: selector,
    view: inspectSchema.shape.view.describe('summary (default), messages, changes, or report.'),
    max_messages: inspectSchema.shape.max_messages.describe('messages: 1–100 messages per node.'),
    task: inspectSchema.shape.task.describe('changes and report: 0 for the latest task, 1 for the previous task, and so on.'),
    offset: reportSchema.shape.offset.describe('report: nonnegative UTF-16 offset.'),
    limit: reportSchema.shape.limit.describe('report: 1–20000 UTF-16 code units.'),
  }), true],
};

const currentTool = (name, [description, schema, readOnly]) => ({
  ...publicTool(name, description, schema, { readOnly }),
  _meta: { 'futureaide/contract': CURRENT_CONTRACT, 'futureaide/version': SERVER_VERSION, 'futureaide/unlimited': true },
});
export const PUBLIC_TOOL_DEFINITIONS = Object.freeze(PUBLIC_TOOLS.map(name =>
  currentTool(name, publicSchemas[name.slice('fac_'.length)])));

const v25Timeout = z.union([z.enum(['low', 'medium', 'max']), z.number().int().positive()]).optional()
  .describe('low, medium, max, or positive integer minutes.');
const v25RunFields = { ...publicDispatchFields, timeout: v25Timeout };
const v25Run = dispatchSchema(v25RunFields, dispatchName);
const v25ManagedRun = dispatchSchema({ ...managedDispatchFields, timeout: v25Timeout }, dispatchName);
const v25Team = publicSchemas.team[1].extend({ timeout: v25Timeout });

export function v25ToolDefinition(tool, managed) {
  const name = canonicalToolName(tool.name);
  if (name === symbol('run')) return currentTool(name, [publicSchemas.run[0], managed ? v25ManagedRun : v25Run]);
  if (name === symbol('team')) return currentTool(name, [publicSchemas.team[0], v25Team]);
  return { ...tool, name };
}

const parentMessage = text().describe('Nonblank message, 1–100000 characters.');
export const askParentSchema = z.strictObject({ message: parentMessage });
export const reportParentSchema = z.strictObject({ message: parentMessage,
  final: z.boolean().optional().describe('True for the final report, false or omitted for progress.'),
});
export const managedFeedbackSchema = z.strictObject({
  kind: feedbackShape.kind.describe('problem or friction.'),
  message: feedbackShape.message.describe('Nonblank message, 1–1200 characters.'),
  severity: feedbackShape.severity.describe('low, medium, or high.'),
});
export const PARENT_TOOL_DEFINITIONS = Object.freeze([
  publicTool('ask_parent', 'Ask the parent a question.', askParentSchema),
  publicTool('report_parent', 'Report to the parent.', reportParentSchema),
  publicTool('feedback', 'Record plugin feedback.', managedFeedbackSchema),
]);
const managedRunTool = currentTool('fac_run', [publicSchemas.run[0], managedRunSchema]);
export const MANAGED_TOOL_DEFINITIONS = Object.freeze([
  ...PARENT_TOOL_DEFINITIONS,
  ...PUBLIC_TOOL_DEFINITIONS.map(tool => tool.name === managedRunTool.name ? managedRunTool : tool),
]);

export function diagnosticTool(name, args) {
  if (canonicalToolName(name) !== symbol('team')) return name;
  if (args.action === 'proxy') return symbol('cli_proxy');
  if (args.action === 'feedback') return symbol('feedback');
  return name;
}

const upgradeRequired = (version = '2.5') =>
  Object.assign(new Error(`This operation requires a v${version} loopback service.`), { code: 'surface-upgrade-required' });

export function mapLegacyCall(name, args, advertised) {
  name = canonicalToolName(name);
  args = normalizeForwardedAliases(name, validateCurrentToolArgs(name, args));
  const map = (legacyName, input = args) => {
    const name = symbol(legacyName);
    if (!advertised.has(name)) throw upgradeRequired();
    return { name, arguments: input };
  };
  if (name === symbol('run')) {
    if ([args, ...(args.tasks ?? [])].some(item => item.priority !== undefined)) throw upgradeRequired('2.6.1');
    if ([args, ...(args.tasks ?? [])].some(item => item.workdir !== undefined)) throw upgradeRequired('2.5.2');
    if ([args, ...(args.tasks ?? [])].some(item => ['urgent', 'steer'].includes(item.mode) || item.name?.length > 80)) throw upgradeRequired();
    return map('run_agent', { mode: 'queue', ...legacyDispatchArgs(args) });
  }
  if (name === symbol('wait')) {
    if (waitNames(args) || args.followChain) throw upgradeRequired();
    const { followChain, ...input } = args;
    return map('wait_agents', { timeout_seconds: MCP_WAIT_SECONDS, ...input });
  }
  if (name === symbol('answer')) {
    if (args.taskKey !== undefined || args.task_key !== undefined || args.target !== undefined) throw upgradeRequired(CURRENT_CONTRACT);
    return map('answer_agent');
  }
  if (name === symbol('list')) return map('list_agents');
  if (name === symbol('status')) return map('status', parseInput(statusSchema, args));
  if (name === symbol('board')) {
    const { detail, ...input } = args;
    if (args.urgent || args.mentions) throw upgradeRequired();
    return Object.hasOwn(input, 'message') ? map('board_post', args) : map('board_read', input);
  }
  if (name === symbol('inspect')) {
    if (args.taskKey !== undefined || args.target !== undefined || (args.task_key !== undefined && args.view !== 'report')) throw upgradeRequired(CURRENT_CONTRACT);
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
    if (action === 'merge' || input.taskKey !== undefined || input.task_key !== undefined) throw upgradeRequired();
    if (action === 'stop') return map('cancel_agent', { name: input.name ?? input.target });
    if (action === 'proxy') return map('cli_proxy', { action: 'bind', ...input });
    if (action === 'feedback') return map('feedback', input);
    const { name: member, target = member, ...legacy } = input;
    return map('team', { action, ...legacy, ...(target !== undefined ? { target } : {}) });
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

export const validateCurrentToolArgs = (name, args) => validateToolArgs(name, args, upgradedSchemas.get(canonicalToolName(name)));
export const validateManagedToolArgs = (name, args) => canonicalToolName(name) === symbol('run')
  ? validateToolArgs(name, args, managedRunSchema) : validateCurrentToolArgs(name, args);

function legacyDispatchArgs({ client, target = client, role: itemRole, role_tier: _roleTier, name: itemName, tasks, ...args }) {
  const effectiveName = itemName?.trim() ? itemName : itemRole?.trim();
  return {
    ...args,
    ...(!tasks && effectiveName !== undefined ? { name: effectiveName } : {}),
    ...(target === undefined ? {} : { target }),
    ...(tasks ? { tasks: tasks.map(legacyDispatchArgs) } : {}),
  };
}

function semverAtLeast(raw, [maj, min = 0, pat = 0]) {
  if (typeof raw !== 'string') return false;
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw.trim());
  if (!match) return false;
  const [a, b, c] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  if (a !== maj) return a > maj;
  if (b !== min) return b > min;
  return c >= pat;
}

function supportsModernContract(definition) {
  const meta = definition?._meta;
  if (meta?.['futureaide/contract'] === CURRENT_CONTRACT || semverAtLeast(meta?.['futureaide/contract'], [2, 6, 0])) return true;
  if (semverAtLeast(meta?.['futureaide/version'], [2, 6, 0])) return true;
  const props = definition?.inputSchema?.properties;
  return Boolean(props && Object.hasOwn(props, 'task_key') && Object.hasOwn(props, 'taskKey'));
}

const supportsBatchKick = definition => definition?.inputSchema?.properties?.name?.anyOf?.some(schema => schema.type === 'array');

export function requiresContractDiscovery(name, args = {}) {
  name = canonicalToolName(name);
  if (launchCall(name, args) || isBatchKick(name, args) || requiresDispatchCapabilities(name, args)) return true;
  if (name === symbol('wait')) return args.name !== undefined || (!args.names && !args.taskKeys);
  if ((name === symbol('answer') || name === symbol('list'))
      && (args.agent !== undefined || args.questionId !== undefined)) return true;
  const baseline = namedSchemas.get(name);
  return upgradedSchemas.has(name) && !baseline.safeParse(args).success;
}

function toBaselineArgs(name, args, properties = {}) {
  const { name: selectedName, target, taskKey: key } = memberSelection(args);
  const { name: _name, agent: _agent, target: _target, taskKey: _key, task_key: _snake, ...rest } = args;
  if (selectedName && target && selectedName !== target) throw upgradeRequired(CURRENT_CONTRACT);
  const member = selectedName ?? target;
  if (name === symbol('inspect') && args.view === 'report') {
    if (member || !key || !args.submission_ref) throw upgradeRequired(CURRENT_CONTRACT);
    return { ...rest, task_key: key };
  }
  if (name === symbol('team') && args.action === 'merge') {
    if (!member || !key) throw upgradeRequired(CURRENT_CONTRACT);
    return { ...rest, target: member, [Object.hasOwn(properties, 'task_key') ? 'task_key' : 'taskKey']: key };
  }
  // Baseline inspect and team advertise receipt fields for report and merge respectively.
  const keyField = name !== symbol('inspect') && Object.hasOwn(properties, 'task_key') ? 'task_key'
    : name !== symbol('team') && Object.hasOwn(properties, 'taskKey') ? 'taskKey' : undefined;
  if (key !== undefined && !keyField || member === undefined && key === undefined) throw upgradeRequired(CURRENT_CONTRACT);
  const defaultMemberField = name === symbol('team') ? 'target' : 'name';
  const memberField = Object.hasOwn(properties, defaultMemberField) ? defaultMemberField
    : ['name', 'target', 'member'].find(field => Object.hasOwn(properties, field)) ?? defaultMemberField;
  return { ...rest, ...(member !== undefined ? { [memberField]: member } : {}),
    ...(key !== undefined ? { [keyField]: key } : {}) };
}

const launchCall = (name, args) => [symbol('run'), symbol('run_agent'), symbol('send_agent')].includes(name)
  || (name === symbol('team') && ['resume', 'adopt'].includes(args.action));

function requireUnlimited(definition) {
  if (definition?._meta?.['futureaide/unlimited'] !== true) {
    throw Object.assign(new Error('This operation requires an unlimited worker. Upgrade the loopback service to fac-v3.'),
      { code: 'surface-upgrade-required' });
  }
}

export function forwardCall(name, args, advertised) {
  name = canonicalToolName(name);
  args = validateCurrentToolArgs(name, args);
  const routed = routeForwardCall(name, args, advertised);
  if (launchCall(name, args)) {
    requireUnlimited(Array.isArray(advertised) ? advertised.find(tool => tool.name === routed.name) : undefined);
  }
  return routed;
}

function routeForwardCall(name, args, advertised) {
  const cachedRunName = [symbol('run_agent'), symbol('send_agent')].includes(name) ? name : undefined;
  if (cachedRunName) name = symbol('run');
  const definitions = Array.isArray(advertised) ? advertised : [];
  const advertisedPublic = definitions.find(tool => tool.name === publicNames.get(name));
  const definition = definitions.find(tool => tool.name === name);
  if (advertisedPublic) {
    if (isBatchKick(name, args) && !supportsBatchKick(advertisedPublic)) throw upgradeRequired(SERVER_VERSION);
    return { name: advertisedPublic.name, arguments: normalizeForwardedAliases(name, args) };
  }
  if (cachedRunName && !definition) return { name: cachedRunName, arguments: args };
  if (name === symbol('wait_agents')) return { name, arguments: { timeout_seconds: MCP_WAIT_SECONDS, ...args } };
  if (!publicNames.has(name)) return { name, arguments: normalizeForwardedAliases(name, args) };
  if (isBatchKick(name, args)) {
    if (!supportsBatchKick(definition)) {
      throw upgradeRequired(SERVER_VERSION);
    }
    return { name, arguments: args };
  }
  if (semverAtLeast(definition?._meta?.['futureaide/version'], [2, 7, 0])) {
    return { name, arguments: normalizeForwardedAliases(name, args) };
  }
  args = normalizeForwardedAliases(name, args);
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
  if (name === symbol('wait') && !waitNames(args) && !args.taskKeys && !supportsModernContract(definition)) {
    throw upgradeRequired(CURRENT_CONTRACT);
  }
  if (name === symbol('wait')) {
    if (!names?.has(name)) return mapLegacyCall(name, args, names ?? new Set());
    return { name, arguments: { timeout_seconds: MCP_WAIT_SECONDS, ...args } };
  }
  if (name === symbol('run')) {
    args = legacyDispatchArgs(args);
  }
  if (names?.has(symbol('board_post')) && !names.has(symbol('board'))) return mapLegacyCall(name, args, names);
  if (definition && upgradedSchemas.has(name) && !namedSchemas.get(name).safeParse(args).success && !supportsModernContract(definition)) {
    args = toBaselineArgs(name, args, definition?.inputSchema?.properties);
  }
  if (!names?.has(name)) return mapLegacyCall(name, args, names ?? new Set());
  return { name, arguments: args };
}

const projectedAliases = new Map(LEGACY_ALIASES.filter(([alias]) =>
  ['run_agent', 'wait_agents', 'answer_agent', 'list_agents', 'board_read', 'board_post', 'inspect_agent',
    'agent_changes', 'read_report'].map(symbol).includes(alias)));

export function needsV25Directory(tools) {
  return tools.some(tool => LEGACY_TOOLS.includes(tool.name) && !V25_TOOLS.includes(tool.name))
    && !tools.some(tool => isPublicTool(tool.name) && !LEGACY_TOOLS.includes(tool.name));
}

export function projectPublicTools(tools) {
  const projected = new Map();
  for (const tool of tools) {
    const name = publicToolName(projectedAliases.get(tool.name) ?? tool.name);
    if (name !== tool.name) {
      if (!projected.has(name)) {
        const definition = PUBLIC_TOOL_DEFINITIONS.find(tool => tool.name === name);
        const upstream = tools.find(item => item.name === canonicalToolName(name)) ?? tool;
        projected.set(name, { ...definition, _meta: upstream._meta });
      }
    } else if (!LEGACY_TOOLS.includes(name)) {
      projected.set(name, tool);
    }
  }
  return [...projected.values()];
}
