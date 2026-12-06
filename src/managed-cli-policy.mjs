import path from 'node:path';
import { activeManagedRequestId, isCancelledRound } from './roster-store.mjs';
import { extractBoardMentions, isDescendant } from './board-routing.mjs';
import { UPWARD_BOARD_MENTION_ACTION } from './control-errors.mjs';
import { realpathSync, statSync } from 'node:fs';
import { CLI_TARGETS, CURRENT_SURFACE, LEGACY_FAC_TOOLS, LEGACY_PARENT_TOOLS, LEGACY_SURFACE, LEGACY_TOOLS, MANAGED_TOOLS, TEAM_READ_ACTIONS, V25_TOOLS,
  canonicalToolName, isBoardPost, isBoardRead, isParentCallbackTool, isWaitTool, resolveTeamAction, waitNames } from './tool-contract.mjs';

export const MANAGED_CLI_TARGETS = CLI_TARGETS;
export const MANAGED_TOKEN_FILENAME = 'managed-cli-caller.json';
export const DESKTOP_CALLER_TOKEN_ENV = 'FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE';
export const MEMBER_NAME_IN_USE_MESSAGE = 'This member name is already in use. Choose a new name.';

export function managedTokenFile(desktopFile) {
  return desktopFile ? path.join(path.dirname(path.resolve(desktopFile)), MANAGED_TOKEN_FILENAME) : undefined;
}

export const managedCliEnv = env => Object.fromEntries(Object.entries(env ?? {})
  .filter(([key]) => key.toUpperCase() !== DESKTOP_CALLER_TOKEN_ENV));

const denied = message => Object.assign(new Error(message), { code: 'permission-denied' });
const samePath = (first, second) => {
  if (typeof first !== 'string' || typeof second !== 'string') return false;
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(first) === normalize(second);
};

const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const workspaceError = (code, message) => Object.assign(new Error(message), { code });
const workdirRepair = 'Use a directory inside that workspace or ask the parent to dispatch from an authorized checkout.';

export function resolveRunDirectory(authority, workdir) {
  if (typeof workdir !== 'string' || !workdir.trim() || workdir.includes('\0') || !path.isAbsolute(authority ?? '')
      || (process.platform === 'win32' && /^[a-z]:(?![/\\])/i.test(workdir))) {
    throw workspaceError('invalid-workspace', 'workdir requires a directory path and a verified caller workspace.');
  }
  const requested = path.resolve(authority, workdir);
  let root, source, rootId, sourceId;
  try {
    root = realpathSync(authority);
    const rootStat = statSync(root, { bigint: true });
    if (!rootStat.isDirectory()) throw new Error();
    if (!within(authority, requested) && !within(root, requested)) {
      throw workspaceError('permission-denied', `workdir is outside the direct caller workspace. ${workdirRepair}`);
    }
    source = realpathSync(requested);
    const sourceStat = statSync(source, { bigint: true });
    if (!sourceStat.isDirectory()) throw new Error();
    rootId = [String(rootStat.dev), String(rootStat.ino)];
    sourceId = [String(sourceStat.dev), String(sourceStat.ino)];
  } catch (error) {
    if (error?.code === 'permission-denied') throw error;
    throw workspaceError('invalid-workspace', 'The requested workdir is not an available directory.');
  }
  if (!within(root, source)) {
    throw workspaceError('permission-denied', `workdir resolves outside the direct caller workspace. ${workdirRepair}`);
  }
  return { authority, requested, root, source, rootId, sourceId };
}

export function managedBindingFromEnv(env = process.env, target) {
  return {
    agentId: env.FUTUREAIDE_PARENT_AGENT_ID ?? env.FUTUREAIDE_AGENT_ID,
    taskId: env.FUTUREAIDE_PARENT_TASK_ID ?? env.FUTUREAIDE_TASK_ID,
    requestId: env.FUTUREAIDE_PARENT_REQUEST_ID ?? env.FUTUREAIDE_RUN_ID,
    target: target ?? env.FUTUREAIDE_MANAGED_TARGET,
    ownerId: env.FUTUREAIDE_CALLER_OWNER_ID,
    workspace: env.FUTUREAIDE_CALLER_WORKSPACE,
  };
}

const v25ManagedTools = Object.freeze([...LEGACY_PARENT_TOOLS, ...V25_TOOLS]);
export const discoverable = surface => surface === CURRENT_SURFACE || surface === LEGACY_SURFACE ? v25ManagedTools : MANAGED_TOOLS;
const callable = Object.freeze([...new Set([...MANAGED_TOOLS, ...LEGACY_PARENT_TOOLS, ...LEGACY_FAC_TOOLS, ...V25_TOOLS, ...LEGACY_TOOLS])]);
export const callableNames = () => callable;

export function memberAncestry(store, record, archived = false) {
  const records = [record];
  const seen = new Set([record.agentId]);
  while (records.at(-1).parentAgentId) {
    const id = records.at(-1).parentAgentId;
    const parent = store.get(id) ?? (archived ? store.agentStub?.(id) : undefined);
    if (!parent || seen.has(parent.agentId)) return [];
    seen.add(parent.agentId);
    records.push(parent);
  }
  return records;
}

export function verifyManagedCaller(store, binding = {}, { allowFinal = false } = {}) {
  const { agentId, taskId, requestId, target } = binding;
  const record = agentId && store?.get(agentId);
  const task = record?.task;
  const workspace = record?.rootWorkspace ?? record?.workspace;
  if (!record || record.closed || !taskId || !requestId || !MANAGED_CLI_TARGETS.includes(target)
      || record.target !== target || task?.taskId !== taskId || activeManagedRequestId(task) !== requestId
      || ['idle', 'failed', 'cancelled', 'completed', 'cleaning'].includes(record.state)
      || isCancelledRound(record)
      || (binding.ownerId && binding.ownerId !== record.ownerId)
      || (binding.workspace && !samePath(binding.workspace, workspace))
      || (!allowFinal && (task.reports?.some(report => report.final)
        || store.submissions(agentId, taskId).some(report => report.kind === 'report' && report.final)))) {
    throw denied('This caller has no active managed dispatch.');
  }
  // The caller body proves the dispatch. Its ancestors only supply names and ownership.
  const ancestry = record.parentAgentId ? memberAncestry({ get: identityLookup(store) }, record) : [record];
  const root = ancestry.at(-1);
  if (!root) throw denied('The caller team could not be verified.');
  return {
    source: 'managed-cli', nativeSessionId: agentId, callerAgentId: agentId, parentAgentId: agentId,
    callerTaskId: taskId, callerRequestId: requestId, target,
    ownerId: record.ownerId, workspace, rootOwnerId: root.ownerId, callerName: record.name,
    callerPath: ancestry.map(member => member.name).reverse().join('/'),
  };
}

function identityLookup(store) {
  const query = store.db?.prepare(`SELECT id AS agentId,owner AS ownerId,name,json_extract(body,'$.closed') AS closed,
    json_extract(body,'$.parentAgentId') AS parentAgentId FROM agents WHERE id=?`);
  return query ? id => query.get(id) : id => store.get(id);
}

export function memberIndex(store, { openOnly = false } = {}) {
  const members = store.listMemberIdentities({ openOnly });
  const byId = new Map(members.map(member => [member.agentId, member]));
  const missing = openOnly && identityLookup(store);
  const get = id => {
    // An active member can still have a closed parent. Keep it in the path,
    // without admitting it to the live selection or reading its stored body.
    if (id && missing && !byId.has(id)) byId.set(id, missing(id));
    return byId.get(id);
  };
  return { members, get, agentStub: id => store.agentStub?.(id) };
}

function teamMembers(store, caller, recoverKick = false) {
  return store.members.filter(record => (!record.closed || recoverKick && record.cleanupSingleOnly) && memberAncestry(store, record).at(-1)?.ownerId === caller.rootOwnerId);
}

function memberPath(store, record) {
  return typeof record.agentPath === 'string' && record.closedAt
    ? record.agentPath
    : memberAncestry(store, record).map(member => member.name).reverse().join('/');
}

function findMember(store, members, name) {
  if (!name || typeof name !== 'string') return undefined;
  const pathMatches = members.filter(record => record.agentId === name
    || (name.includes('/') && memberPath(store, record) === name));
  const matches = pathMatches.length ? pathMatches : members.filter(record => record.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}

const selectorError = (code, message, fields) => Object.assign(new Error(message), { code, ...fields });
const taskKeyPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function resolveMemberSelector(store, args, {
  members, pathFor = record => memberPath(store, record), lookupArchives = () => [],
  access = () => true, write = false, collectLive = false,
} = {}) {
  const effectiveName = args.name ?? args.agent;
  const selectors = [...new Set([effectiveName, args.target, args.task_key, args.taskKey].filter(value => value !== undefined))];
  const keys = new Map();
  const addresses = [];
  for (const value of selectors) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()
        || value.length > 160 || /[\x00-\x1f\x7f]/.test(value)) {
      throw selectorError('invalid-name', 'Use a member name or full team path.');
    }
    const mapping = store.resolveTaskKeyAnyOwner(value, { readOnly: true });
    if (mapping || taskKeyPattern.test(value)) keys.set(value, mapping);
    else addresses.push(value);
  }
  const conflict = () => selectorError('member-selector-conflict', 'The selectors must identify the same member and round.');
  if (keys.size > 1) throw conflict();
  if (!selectors.length) {
    throw selectorError('invalid-arguments', 'Provide the member name or full team path.');
  }
  const matches = (record, address) => record.agentId === address
    || (address.includes('/') ? pathFor(record) === address : record.name === address);
  const [mapping] = keys.values();
  let record;
  if (keys.size) {
    if (!mapping) throw selectorError('invalid-task-key', 'The task key is unavailable.');
    record = members.find(item => item.agentId === mapping.agentId)
      ?? lookupArchives(undefined, mapping).find(item => item.agentId === mapping.agentId && access(item));
    if (!record || mapping.ownerId !== record.ownerId || !access(record)) {
      throw denied('The task receipt is outside the caller’s managed team.');
    }
    if (addresses.some(address => !matches(record, address))) throw conflict();
    if (write && (!mapping.taskId || mapping.taskId !== record.task?.taskId)) {
      throw selectorError('round-finished', 'The task key does not address the current round.');
    }
  } else {
    const choices = addresses.map(address => {
      const live = members.filter(item => matches(item, address) && access(item));
      return live.length ? live : lookupArchives(address).filter(item => matches(item, address) && access(item));
    });
    if (choices.some(items => !items.length)) {
      throw selectorError('agent-not-found', 'No matching member exists in this team.');
    }
    const candidates = choices[0].filter(item => choices.every(items => items.some(match => match.agentId === item.agentId)));
    if (!candidates.length) throw conflict();
    const live = candidates.filter(item => members.some(member => member.agentId === item.agentId));
    if (collectLive) return { candidates: live };
    if (live.length > 1) {
      throw selectorError('node-ambiguous', 'Use a full team path to identify the member.',
        { paths: [...new Set(live.map(pathFor))] });
    }
    if (write && !live.length) {
      const paths = [...new Set(candidates.map(pathFor))].sort();
      if (paths.length > 1) {
        throw selectorError('node-ambiguous', `Pass one of the archived member paths: ${paths.join(', ')}.`, { paths });
      }
    }
    record = live[0] ?? candidates[0];
  }
  return { record, mapping, archived: !members.some(item => item.agentId === record.agentId) };
}

export function archivedMemberCandidates(store, rootOwnerId, mapping) {
  const archives = store.archivedReportMembers?.(rootOwnerId) ?? [];
  if (!mapping) return archives;
  const record = mapping.baseline?.reportArchive?.member
    ?? archives.find(item => item.agentId === mapping.agentId)
    ?? store.agentStub?.(mapping.agentId) ?? mapping.baseline?.mergedOnce?.stub;
  return record?.rootOwnerId === rootOwnerId
    ? [{ ...record, closedAt: record.closedAt ?? mapping.receipt?.deliveredAt ?? '' }] : [];
}

export function canManageMember(store, caller, record) {
  if (!caller?.callerAgentId || !record || record.agentId === caller.callerAgentId) return false;
  const archived = typeof record.closedAt === 'string';
  const chain = memberAncestry(store, record, archived);
  if (chain.at(-1)?.ownerId !== caller.rootOwnerId || (archived
      && chain.map(member => member.name).reverse().join('/') !== record.agentPath)) return false;
  const index = chain.findIndex(member => member.agentId === caller.callerAgentId);
  return index > 0;
}

export function isActiveSameParentSibling(store, caller, record) {
  if (!caller?.callerAgentId || !record || record.closed || typeof record.closedAt === 'string'
      || record.agentId === caller.callerAgentId) return false;
  const callerRecord = store.get(caller.callerAgentId);
  if (!callerRecord || callerRecord.closed) return false;
  if ((record.parentAgentId ?? null) !== (callerRecord.parentAgentId ?? null)) return false;
  return memberAncestry(store, record).at(-1)?.ownerId === caller.rootOwnerId;
}

export const parseManagedBoardMentions = extractBoardMentions;

export function upwardBoardError(store, actor, member) {
  if (!actor || !member || !isDescendant(store, actor, member.agentId)) return undefined;
  return denied('The mention targets an ancestor. ' + UPWARD_BOARD_MENTION_ACTION);
}

export function managedBoardRoutes(store, caller, args) {
  const mentions = parseManagedBoardMentions(args.message, args.mentions);
  if (!mentions.length) return { mentions, routed: [] };
  const index = memberIndex(store, { openOnly: true });
  const active = index.members.filter(record => !record.closed);
  const members = active.filter(record => memberAncestry(index, record).at(-1)?.ownerId === caller.rootOwnerId);
  const stubs = (store.listAgentStubs?.(caller.rootOwnerId, { readOnly: true }) ?? [])
    .filter(stub => !members.some(member => member.agentId === stub.agentId));
  const outside = active.filter(record => !members.includes(record));
  const explicit = new Set(extractBoardMentions(undefined, args.mentions));
  const seen = new Set();
  const canRoute = record => args.urgent === true
    ? canManageMember(index, caller, record)
    : (canManageMember(index, caller, record) || isActiveSameParentSibling(index, caller, record));
  const routed = mentions.flatMap(mention => {
    if (args.urgent !== true && mention === caller.callerName) return [];
    const record = findMember(index, [...members, ...stubs], mention);
    if ((record || args.urgent === true) && !canRoute(record)) {
      throw upwardBoardError(index, index.get(caller.callerAgentId), record)
        ?? denied('The mention is outside your subtree or active sibling group.');
    }
    if (!record && (explicit.has(mention)
        || outside.some(member => member.agentId === mention || member.name === mention
          || (mention.includes('/') && memberPath(index, member) === mention)))) {
      throw denied('The mention is outside your subtree. Use a descendant name or path.');
    }
    if (!record) return { mention, action: 'not-found' };
    if (seen.has(record.agentId)) return [];
    seen.add(record.agentId);
    return {
      mention, name: record.name, targetAgentId: record.agentId,
      targetTaskId: record.task?.taskId ?? null, taskId: record.task?.taskId ?? null,
      agentPath: memberPath(index, record),
      action: 'deferred', urgent: args.urgent === true,
    };
  });
  return { mentions, routed };
}

export function mergeRunTaskDefaults(defaults, item) {
  const { tasks, name, message, worktree, workspaceMode, workspace_mode, ...shared } = defaults;
  const merged = { ...shared, ...Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)) };
  const workspaceFor = spec => spec.workspaceMode ?? spec.workspace_mode
    ?? (spec.worktree === true ? 'worktree' : spec.worktree === false ? 'inherit' : undefined);
  const selectedWorkspace = workspaceFor(item) ?? workspaceFor(defaults);
  delete merged.worktree;
  delete merged.workspace_mode;
  delete merged.timeout;
  delete merged.timeout_minutes;
  delete merged.timeoutMinutes;
  delete merged.timeoutMs;
  if (selectedWorkspace !== undefined) merged.workspaceMode = selectedWorkspace;
  return merged;
}

export function authorizeManagedTool(store, caller, tool, args = {}, extra) {
  if (!caller?.callerAgentId || (extra?.contract && (!caller.ownerId || !caller.workspace))) {
    throw denied('The managed caller binding is incomplete. Reopen the active dispatch.');
  }
  const canonical = canonicalToolName(tool);
  const verified = verifyManagedCaller(store, {
    agentId: caller.callerAgentId, taskId: caller.callerTaskId, requestId: caller.callerRequestId,
    target: caller.target, ownerId: caller.ownerId, workspace: caller.workspace,
  }, { allowFinal: canonical === 'report_parent' && args.final === true });
  if (caller.rootOwnerId && caller.rootOwnerId !== verified.rootOwnerId) {
    throw denied('The caller’s team binding changed. Reopen the active dispatch.');
  }
  if (!callable.includes(tool)) throw denied('This tool is unavailable to managed callers. List the available tools.');
  tool = canonical;
  const teamAction = tool === 'futureaide_team' ? resolveTeamAction(args) : undefined;
  if (isBoardPost(tool, args)) {
    store.assertIntakeOpen?.();
    managedBoardRoutes(store, verified, args);
    return verified;
  }
  if (isBoardRead(tool, args) || isParentCallbackTool(tool) || tool === 'futureaide_status' || teamAction === 'status') return verified;
  if (args.scope === 'all' || ['futureaide_cli_proxy', 'futureaide_feedback'].includes(tool)
      || (tool === 'futureaide_team' && ['strays', 'sweep', 'adopt', 'proxy', 'feedback'].includes(teamAction))) {
    throw denied('This operation requires the team owner. Ask your parent.');
  }

  if ((tool === 'futureaide_list' || tool === 'futureaide_list_agents' || teamAction === 'list')
      && ![args.name, args.agent, args.target, args.task_key, args.taskKey].some(value => value !== undefined)) return verified;
  if (isWaitTool(tool) && !waitNames(args)?.length && !args.taskKeys?.length) return verified;
  const recoverKick = tool === 'futureaide_team' && teamAction === 'kick';
  const index = memberIndex(store, { openOnly: !recoverKick });
  const members = teamMembers(index, verified, recoverKick);
  const access = record => canManageMember(index, verified, record);
  const outside = () => denied('The member is outside your subtree. Use a descendant name or path.');
  const archive = (_address, mapping) => archivedMemberCandidates(store, verified.rootOwnerId, mapping);
  const select = (selectors, options = {}) => {
    try { return resolveMemberSelector(store, selectors, { members, access, pathFor: record => memberPath(index, record), ...options }); }
    catch (error) {
      if (['agent-not-found', 'invalid-task-key'].includes(error.code)) throw outside();
      throw error;
    }
  };
  if (['futureaide_run', 'futureaide_run_agent', 'futureaide_create_agent'].includes(tool)) {
    const batch = Array.isArray(args.tasks) ? args.tasks.map(item => mergeRunTaskDefaults(args, item)) : [args];
    const callerRecord = store.get(verified.callerAgentId);
    const isCallerLead = callerRecord?.role === 'lead' || callerRecord?.role === String.fromCodePoint(0x56e2, 0x961f, 0x957f) || callerRecord?.roleTier === 'lead';
    for (const item of batch) {
      if (!isCallerLead && typeof item.role_tier === 'string' && item.role_tier.trim().toLowerCase() === 'lead') {
        throw denied('Only a lead member may request role_tier "lead".');
      }
      const itemName = item.name?.trim() ? item.name : item.role?.trim();
      if (!itemName) continue;
      const explicit = itemName.includes('/') || (itemName.startsWith('agent-')
        && (members.some(member => member.agentId === itemName)
          || store.agentStub?.(itemName)?.rootOwnerId === verified.rootOwnerId));
      const existing = members.some(member => member.name === itemName && access(member));
      const member = explicit || existing ? select({ name: itemName }).record : undefined;
      if (!member) {
        const occupied = store.named(verified.ownerId, itemName);
        if (occupied && !access(occupied)) throw denied(MEMBER_NAME_IN_USE_MESSAGE);
      }
      if (item.workdir !== undefined) {
        const chosen = resolveRunDirectory(callerRecord?.workspace, item.workdir);
        if (member && !samePath(chosen.source, resolveRunDirectory(member.callerWorkspace ?? member.workspace, '.').source)) {
          throw Object.assign(new Error('The member has a different workdir. Use its existing directory or choose a new name.'),
            { code: 'worktree-binding-changed' });
        }
      }
    }
    return verified;
  }
  if (isWaitTool(tool)) {
    for (const name of waitNames(args) ?? []) select({ name }, { lookupArchives: archive });
    for (const taskKey of args.taskKeys ?? []) {
      const mapping = store.resolveTaskKey(verified.ownerId, taskKey, { readOnly: true });
      if (mapping && store.readsManagedWaitReceipt(mapping, verified)) continue;
      select({ taskKey }, { lookupArchives: archive });
    }
    return verified;
  }
  if (tool === 'futureaide_team' && !TEAM_READ_ACTIONS.includes(teamAction)) {
    const merge = teamAction === 'merge';
    const receipt = merge && [args.taskKey, args.task_key, args.target, args.name]
      .filter(Boolean).some(value => store.mergeReceipt?.(value));
    select(args, { collectLive: merge, write: !receipt,
      lookupArchives: (_address, mapping) => mapping?.baseline?.mergedOnce?.stub ? archive(undefined, mapping) : [] });
    if (teamAction === 'reparent' && args.parent == null) {
      throw denied('Only the team owner can move a member to the root. Choose a descendant as parent.');
    }
    if (args.parent !== undefined) select({ name: args.parent }, { write: true });
    return verified;
  }
  if (['futureaide_answer', 'futureaide_answer_agent', 'futureaide_send_agent',
    'futureaide_cancel_agent', 'futureaide_delete_agent'].includes(tool)) {
    select(args, { write: true });
    return verified;
  }
  if (args.name !== undefined || args.agent !== undefined || args.target !== undefined || args.task_key !== undefined || args.taskKey !== undefined) {
    select(args, { lookupArchives: archive });
  }
  return verified;
}

export function restrictManagedRoster(store, caller, result) {
  if (!Array.isArray(result?.items) || result.scope !== 'team') return result;
  const index = memberIndex(store, { openOnly: true });
  const allowed = new Set(teamMembers(index, caller).filter(record => canManageMember(index, caller, record))
    .map(record => memberPath(index, record)));
  const items = result.items.filter(item => allowed.has(item.agentPath ?? item.name));
  return { ...result, hasHierarchy: items.some(item => item.depth > 0), items, total: items.length };
}

export function restrictManagedBoard(store, caller, result) {
  if (!Array.isArray(result?.messages)) return result;
  const index = memberIndex(store, { openOnly: true });
  const callerRecord = caller?.callerAgentId && index.get(caller.callerAgentId);
  const visible = id => {
    if (!caller?.callerAgentId || !id) return false;
    if (id === caller.callerAgentId) return true;
    const target = index.get(id) ?? index.agentStub(id);
    return canManageMember(index, caller, target) || isActiveSameParentSibling(index, caller, target);
  };
  const messages = result.messages.flatMap(message => {
    if (visible(message.authorAgentId)) return [message];
    const fromDirectParent = message.authorAgentId === (callerRecord?.parentAgentId ?? null);
    if (callerRecord && message.rootOwnerId === caller.rootOwnerId && fromDirectParent
        && !message.mentions?.length && !message.routed?.length) return [message];
    const routed = (message.routed ?? []).filter(route => visible(route.targetAgentId));
    return routed.length ? [{ ...message, routed, mentions: routed.map(route => route.mention).filter(Boolean) }] : [];
  });
  return { ...result, messages };
}
