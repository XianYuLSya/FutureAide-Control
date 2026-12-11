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

export const isWakeConversationId = value => typeof value === 'string'
  && /^[\p{L}\p{N}_][\p{L}\p{N}._:-]{0,159}$/u.test(value);

export const PUBLIC_TOOLS = Object.freeze(['FAC_new_T', 'FAC_new_A', 'FAC_run', 'FAC_answer', 'FAC_team']);
// Only the top-level lead creates a team; managed callers work inside it.
export const SUBORDINATE_TOOLS = Object.freeze(PUBLIC_TOOLS.filter(name => name !== 'FAC_new_T'));
export const PARENT_TOOLS = Object.freeze(['FAC_ask', 'FAC_report']);
export const MANAGED_TOOLS = Object.freeze([...PARENT_TOOLS, ...SUBORDINATE_TOOLS]);
export const TEAM_READ_ACTIONS = Object.freeze(['list', 'inspect']);
export const TEAM_ACTIONS = Object.freeze(['list', 'inspect', 'stop', 'delete', 'merge', 'reparent']);
// "once:" in front of a member name makes that member one-shot.
export const ONCE_PREFIX = /^once[:：]s*/i;

export const isPublicTool = name => PUBLIC_TOOLS.includes(name);
export const isParentCallbackTool = name => PARENT_TOOLS.includes(name);
export const isManagedTool = name => MANAGED_TOOLS.includes(name);

const INSPECT_SIGNAL_FIELDS = ['view', 'max_messages', 'task', 'offset', 'limit'];
export function resolveTeamAction(args = {}) {
  if (args?.action !== undefined) return args.action;
  if (args && INSPECT_SIGNAL_FIELDS.some(key => args[key] !== undefined)) return 'inspect';
  return 'list';
}

export const isBatchDelete = (name, args) => name === 'FAC_team' && args?.action === 'delete' && Array.isArray(args?.name);
export const readOnlyCall = (name, args = {}) => name === 'FAC_team' && TEAM_READ_ACTIONS.includes(resolveTeamAction(args));

export const SERVER_INSTRUCTIONS = `调度子代理。工具前缀 FAC_，直接调用无需读 schema。建团队用 FAC_new_T({ root })，root 为项目根目录绝对路径，只有最上层主控能建，之后本对话及全部下级新建的子代理都归这个团队。
派发：FAC_new_A({ name, message }) 新建，预设名可加数字（如 worker1），target/model/effort 按需覆盖，同名自动编号。指定版本隔离传 worktree:true 和完整 baseSha。默认常驻，前加 once: 则做完即回收。FAC_run({ name, message }) 用实际成员名，常规续派加 ifIdle:true，忙时拒绝。省略会插队打断当前轮。
等待：派发后关超时，直属后台跑一次 wakeCmd。多项中任一完成即可推进时用 --barrier any。
查管：FAC_team 默认列成员，传 action 做 inspect/stop/delete/merge/reparent；答问用 FAC_answer。
子代理：先办完能独立办的。仅需上级决定时调 FAC_ask 并停步。进度用 FAC_report({ message, final: false })，完工调 FAC_report({ message, final: true })。`;

export const MANAGED_CALLBACK_INSTRUCTIONS = '子代理回传。先办完能独立办的。仅需上级决定时调 FAC_ask 并停步。进度用 FAC_report({ message, final: false })，完工调 FAC_report({ message, final: true })。';

export const CLI_TARGETS = Object.freeze(['codex-cli', 'claude-cli', 'agy-cli']);
export const priorities = ['high', 'normal', 'low'];
export const taskKey = z.string().min(1).max(512);
export const memberPath = z.string().min(1).max(160).refine(value => value.trim().length > 0, 'Provide a nonempty member name.');
export const text = (max = 100000) => z.string().min(1).max(max).refine(value => value.trim().length > 0, 'Message must contain non-whitespace text.');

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

export function parseInput(schema, args) {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  const message = parsed.error.issues.map(entry => entry.message).join(' ');
  throw Object.assign(new Error(message), { code: 'invalid-arguments' });
}

const deleteNames = z.array(memberPath).min(1);
const teamName = z.union([memberPath, deleteNames]);

export const publicNewTeamSchema = z.strictObject({
  root: z.string().min(1).max(4096).refine(value => value.trim().length > 0, 'Provide a nonempty root.')
    .describe('项目根目录绝对路径。'),
});

const fullCommit = z.string().regex(/^(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$/);
export const publicNewAgentSchema = z.strictObject({
  name: memberPath.describe('新成员名（预设名加可选数字编号，如 worker1），同名自动编号；前加 once: 则做完这一轮即回收，1-160字。'),
  message: text().describe('非空任务内容，1-100000字。'),
  target: z.enum(CLI_TARGETS).optional().describe('执行端 codex-cli/claude-cli/agy-cli，省略按预设。'),
  model: z.string().min(1).max(200).refine(value => value.trim().length > 0, 'Provide a nonempty model.').optional()
    .describe('模型名，省略按预设。'),
  effort: z.string().min(1).max(40).refine(value => value.trim().length > 0, 'Provide a nonempty effort.').optional()
    .describe('推理强度，如 low/medium/high/xhigh，省略按预设。'),
  worktree: z.literal(true).optional().describe('仅与 baseSha 配对使用，为指定提交建独立工作树。'),
  baseSha: fullCommit.optional().describe('指定完整 Git 提交 SHA，须同时传 worktree:true。'),
}).superRefine((args, ctx) => {
  if ((args.worktree === true) !== (args.baseSha !== undefined)) {
    issue(ctx, 'Provide worktree:true and a full baseSha together for an isolated checkout.');
  }
});

export const publicRunSchema = z.strictObject({
  ifIdle: z.boolean().optional().describe('常规续派传 true，忙时拒绝且不插队。省略则打断当前轮。'),
  name: memberPath.describe('已有成员名/路径；前加 once: 则这一轮做完即回收，1-160字。'),
  message: text().describe('非空任务内容，1-100000字。'),
});

export const publicAnswerSchema = z.strictObject({
  name: memberPath.describe('成员名/路径，1-160字。'),
  message: text().describe('非空答复，1-100000字。'),
  question_id: taskKey.optional().describe('问题 ID，省答最早一条。'),
});

export const publicTeamSchema = z.strictObject({
  action: z.enum(TEAM_ACTIONS).optional()
    .describe('list/inspect/stop/delete/merge/reparent；省略时带 view/task/max_messages/offset/limit 走 inspect，否则走 list。'),
  name: teamName.optional().describe('成员名/路径；delete 支持名称数组。'),
  state: z.string().min(1).max(64).optional().describe('list 过滤状态。'),
  view: z.enum(['summary', 'messages', 'changes', 'report']).optional().describe('inspect 视图：summary/messages/changes/report，默认 summary。'),
  max_messages: z.number().int().min(1).max(100).optional().describe('messages 每节点条数，1-100。'),
  task: z.number().int().min(0).optional().describe('changes/report 轮次，0=最新。'),
  offset: z.number().int().min(0).optional().describe('report 起始偏移（UTF-16）。'),
  limit: z.number().int().min(1).max(20000).optional().describe('report 读取长度，1-20000。'),
  parent: memberPath.nullable().optional().describe('reparent 新上级名，null 移至根。'),
  keep_children: z.boolean().optional().describe('delete 传 true 保留下级。'),
  discard_worktree: z.boolean().optional().describe('delete 传 true 删工作树。'),
}).superRefine((args, ctx) => {
  const action = resolveTeamAction(args);
  if (Array.isArray(args.name)) {
    if (action !== 'delete') return issue(ctx, 'Only delete accepts a member name array.', ['name']);
    return checkFields(args, ctx, ['action', 'name', 'keep_children', 'discard_worktree']);
  }
  if (action === 'list') {
    return checkFields(args, ctx, ['action', 'name', 'state']);
  }
  if (action === 'inspect') {
    const view = args.view ?? 'summary';
    const fields = view === 'report' ? ['task', 'offset', 'limit']
      : view === 'changes' ? ['task'] : ['max_messages'];
    return checkFields(args, ctx, ['action', 'name', 'view', ...fields], ['name']);
  }
  if (action === 'stop' || action === 'merge') {
    return checkFields(args, ctx, ['action', 'name'], ['name']);
  }
  if (action === 'delete') {
    return checkFields(args, ctx, ['action', 'name', 'keep_children', 'discard_worktree'], ['name']);
  }
  if (action === 'reparent') {
    return checkFields(args, ctx, ['action', 'name', 'parent'], ['name', 'parent']);
  }
});

const parentMessage = text().describe('非空消息，1-100000字。');
export const askParentSchema = z.strictObject({ message: parentMessage });
export const reportParentSchema = z.strictObject({
  message: parentMessage,
  final: z.boolean().optional().describe('完工传 true，进度传 false。'),
});

const mcpSchemas = new Map([
  ['FAC_new_T', publicNewTeamSchema],
  ['FAC_new_A', publicNewAgentSchema],
  ['FAC_run', publicRunSchema],
  ['FAC_answer', publicAnswerSchema],
  ['FAC_team', publicTeamSchema],
  ['FAC_ask', askParentSchema],
  ['FAC_report', reportParentSchema],
]);

export function validatePublicToolArgs(name, args) {
  if (!PUBLIC_TOOLS.includes(name)) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 'unknown-tool' });
  }
  return parseInput(mcpSchemas.get(name), args);
}

export function validateManagedToolArgs(name, args) {
  if (!MANAGED_TOOLS.includes(name)) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 'unknown-tool' });
  }
  return parseInput(mcpSchemas.get(name), args);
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

const currentTool = (name, description, schema, options) => ({
  ...publicTool(name, description, schema, options),
  _meta: { 'futureaide/contract': CURRENT_CONTRACT, 'futureaide/version': SERVER_VERSION, 'futureaide/unlimited': true,
    'futureaide/teams': true, 'futureaide/once': true },
});

export const PUBLIC_TOOL_DEFINITIONS = Object.freeze([
  currentTool('FAC_new_T', '建团队。', publicNewTeamSchema),
  currentTool('FAC_new_A', '新建子代理。', publicNewAgentSchema),
  currentTool('FAC_run', '续派成员。', publicRunSchema),
  currentTool('FAC_answer', '答提问。', publicAnswerSchema),
  currentTool('FAC_team', '查管成员。', publicTeamSchema),
]);

export const SUBORDINATE_TOOL_DEFINITIONS = Object.freeze(
  PUBLIC_TOOL_DEFINITIONS.filter(tool => SUBORDINATE_TOOLS.includes(tool.name)));

export const PARENT_TOOL_DEFINITIONS = Object.freeze([
  publicTool('FAC_ask', '问上级。', askParentSchema),
  publicTool('FAC_report', '报结果。', reportParentSchema),
]);

export const MANAGED_TOOL_DEFINITIONS = Object.freeze([
  ...PARENT_TOOL_DEFINITIONS,
  ...SUBORDINATE_TOOL_DEFINITIONS,
]);

const upgradeRequired = (version = SERVER_VERSION) =>
  Object.assign(new Error(`This operation requires a fac-v3 (${version}) loopback service.`), { code: 'surface-upgrade-required' });

const supportsBatchDelete = definition => definition?.inputSchema?.properties?.name?.anyOf?.some(schema => schema.type === 'array');

export function forwardCall(name, args, advertised) {
  args = validatePublicToolArgs(name, args);
  if (Array.isArray(advertised)) {
    const definition = advertised.find(tool => tool.name === name);
    if (!definition) throw upgradeRequired();
    if (['FAC_new_A', 'FAC_run'].includes(name) && definition._meta?.['futureaide/unlimited'] !== true) {
      throw upgradeRequired();
    }
    // An older service runs FAC_run as create-or-continue; refuse it instead of changing meaning.
    if (['FAC_new_T', 'FAC_new_A', 'FAC_run'].includes(name) && definition._meta?.['futureaide/teams'] !== true) {
      throw Object.assign(new Error('This operation needs a FutureAide service with team support. Restart the FutureAide monitor, then open a new chat.'),
        { code: 'surface-upgrade-required' });
    }
    // Do not let an older relay silently drop isolation or the non-preemption guard.
    if ((name === 'FAC_new_A' && args.worktree && (!definition.inputSchema?.properties?.baseSha || !definition.inputSchema?.properties?.worktree))
        || (name === 'FAC_run' && args.ifIdle && !definition.inputSchema?.properties?.ifIdle)) throw upgradeRequired();
    if (isBatchDelete(name, args) && !supportsBatchDelete(definition)) {
      throw upgradeRequired();
    }
    // An older service would take "once:worker1" as a literal member name.
    if (['FAC_new_A', 'FAC_run'].includes(name) && ONCE_PREFIX.test(args.name ?? '')
        && definition._meta?.['futureaide/once'] !== true) {
      throw upgradeRequired();
    }
  }
  return { name, arguments: args };
}

export function projectPublicTools(tools) {
  const projected = new Map();
  for (const tool of tools) {
    if (!PUBLIC_TOOLS.includes(tool.name) || projected.has(tool.name)) continue;
    const definition = tool._meta?.['futureaide/contract']
      ? PUBLIC_TOOL_DEFINITIONS.find(item => item.name === tool.name)
      : undefined;
    projected.set(tool.name, definition ? { ...definition, _meta: tool._meta } : tool);
  }
  return PUBLIC_TOOLS.map(name => projected.get(name)).filter(Boolean);
}

// CLI-only schemas & constants used by src/cli.mjs (never exposed on MCP).
export const RETIRED_TOOLS = Object.freeze(['register_peer', 'list_peers', 'inbox', 'unregister_peer',
  'archive_peer', 'send_peer', 'read_exchange', 'reply_exchange', 'spawn_agent', 'followup_agent',
  'wait_agent', 'connect', 'sessions', 'read', 'watch', 'send', 'cancel', 'models', 'create_session',
  'attach_session', 'select_model', 'capabilities', 'notify_codex', 'profiles', 'profile_create']
  .map(name => 'futureaide_' + name));

const proxyValue = z.union([z.number().int(), z.string().min(1)]);
const proxyTarget = z.enum(['codex-cli', 'claude-cli', 'agy-cli', 'all']);
export const proxySchema = z.strictObject({
  action: z.enum(['status', 'bind']).optional(),
  target: proxyTarget.optional(),
  proxy: proxyValue.optional(),
}).superRefine((args, ctx) => {
  if ((args.action === 'bind') !== Object.hasOwn(args, 'proxy')) issue(ctx, 'Only proxy bind accepts and requires a proxy.');
});

export const runSchema = z.strictObject({
  name: memberPath,
  message: text(),
  target: z.enum(['codex-desktop', ...CLI_TARGETS]).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  lifetime: z.enum(['once', 'persistent']).optional(),
  mode: z.enum(['steer', 'queue', 'urgent']).optional(),
  priority: z.enum(priorities).optional(),
  worktree: z.boolean().optional(),
  workdir: z.string().min(1).refine(value => value.trim() && !value.includes('\0')).optional(),
  baseSha: fullCommit.optional(),
  proxy: proxyValue.optional(),
});
