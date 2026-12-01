import path from 'node:path';
import { activeManagedRequestId, isCancelledRound } from './roster-store.mjs';
import { managedRoleTier, MANAGED_ROLE_TIERS, resolveRoleDefaults } from './team-config-defaults.mjs';
import { extractBoardMentions } from './board-routing.mjs';
import { realpathSync, statSync } from 'node:fs';
import { CURRENT_SURFACE, LEGACY_SURFACE, LEGACY_MANAGED_BASE, managedCallable, managedDiscovery,
  isBoardPost, isBoardRead } from './tool-contract.mjs';

export const MANAGED_CLI_TARGETS = ['codex-cli', 'claude-cli', 'agy-cli'];
export const MANAGED_TOKEN_FILENAME = 'managed-cli-caller.json';
export const DESKTOP_CALLER_TOKEN_ENV = 'FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE';
export const MANAGED_BASE_TOOLS = LEGACY_MANAGED_BASE;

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
      throw workspaceError('permission-denied', 'workdir is outside the direct caller workspace.');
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
  if (!within(root, source)) throw workspaceError('permission-denied', 'workdir resolves outside the direct caller workspace.');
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
    role: env.FUTUREAIDE_CALLER_ROLE,
  };
}

function privileges(caller, roleOptions) {
  const tier = managedRoleTier(typeof caller === 'object' && caller !== null
    ? { role: caller.callerRole, roleTier: caller.callerRoleTier } : { role: caller }, roleOptions);
  if (tier === 'lead') return 'lead';
  if (tier === 'review') return 'review';
  return 'base';
}

export function managedToolNames(role, roleOptions) {
  return managedDiscovery(privileges(role, roleOptions), LEGACY_SURFACE);
}

export const discoverable = (role, roleOptions, surface = CURRENT_SURFACE) => managedDiscovery(privileges(role, roleOptions), surface);
export const callableNames = (role, roleOptions) => managedCallable(privileges(role, roleOptions));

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
      || (binding.role && binding.role !== record.role)
      || (!allowFinal && (task.reports?.some(report => report.final)
        || store.submissions(agentId, taskId).some(report => report.kind === 'report' && report.final)))) {
    throw denied('This caller has no active managed dispatch.');
  }
  const root = memberAncestry(store, record).at(-1);
  if (!root) throw denied('The caller team could not be verified.');
  const roleTier = record.readOnlyScout === true ? 'scout' : record.roleTier;
  return {
    source: 'managed-cli', nativeSessionId: agentId, callerAgentId: agentId, parentAgentId: agentId,
    callerTaskId: taskId, callerRequestId: requestId, callerRole: record.role,
    ...(roleTier === undefined ? {} : { callerRoleTier: roleTier }), target,
    ownerId: record.ownerId, workspace, rootOwnerId: root.ownerId, callerName: record.name,
  };
}

function teamMembers(store, caller) {
  return store.list().filter(record => !record.closed && memberAncestry(store, record).at(-1)?.ownerId === caller.rootOwnerId);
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
  const selectors = [...new Set([args.name, args.target, args.task_key, args.taskKey].filter(value => value !== undefined))];
  const keys = new Map();
  const addresses = [];
  for (const value of selectors) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()
        || value.length > 160 || /[\x00-\x1f\x7f]/.test(value)) {
      throw selectorError('invalid-name', 'Use a member name, full team path, agent ID, or task key.');
    }
    const mapping = store.resolveTaskKeyAnyOwner(value, { readOnly: true });
    if (mapping || taskKeyPattern.test(value)) keys.set(value, mapping);
    else addresses.push(value);
  }
  const conflict = () => selectorError('member-selector-conflict', 'The selectors must identify the same member and round.');
  if (keys.size > 1) throw conflict();
  if (!selectors.length) {
    throw selectorError('invalid-arguments', 'Select a member by name or task key.');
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
      throw selectorError('node-ambiguous', 'Use a full team path or agent ID to identify the member.',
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

function canManage(store, caller, record, level, roleOptions) {
  if (!record || record.agentId === caller.callerAgentId) return false;
  const archived = typeof record.closedAt === 'string';
  const chain = memberAncestry(store, record, archived);
  if (chain.at(-1)?.ownerId !== caller.rootOwnerId || (archived
      && chain.map(member => member.name).reverse().join('/') !== record.agentPath)) return false;
  const index = chain.findIndex(member => member.agentId === caller.callerAgentId);
  return index > 0 && (level === 'lead' || (level === 'review' && isReadOnlyScout(chain[index - 1], roleOptions)));
}

export function canManageMember(store, caller, record, roleOptions) {
  return canManage(store, caller, record, privileges(caller, roleOptions), roleOptions);
}

function isReadOnlyScout(record, roleOptions) {
  return record.readOnlyScout === true && managedRoleTier(record, roleOptions) === 'scout' && record.target === 'codex-cli';
}

export function canUrgentlyRouteManagedBoard(store, caller, record, roleOptions) {
  const level = privileges(caller, roleOptions);
  if (level === 'review') {
    return record?.parentAgentId === caller.callerAgentId && record.lifetime === 'once'
      && isReadOnlyScout(record, roleOptions);
  }
  return level === 'lead' && canManage(store, caller, record, level, roleOptions);
}

export const parseManagedBoardMentions = extractBoardMentions;

export function managedBoardRoutes(store, caller, args, roleOptions) {
  const mentions = parseManagedBoardMentions(args.message, args.mentions);
  const level = privileges(caller, roleOptions);
  const active = store.list().filter(record => !record.closed);
  const members = active.filter(record => memberAncestry(store, record).at(-1)?.ownerId === caller.rootOwnerId);
  const stubs = (store.listAgentStubs?.(caller.rootOwnerId, { readOnly: true }) ?? [])
    .filter(stub => !members.some(member => member.agentId === stub.agentId));
  const outside = active.filter(record => !members.includes(record));
  const explicit = new Set(extractBoardMentions(undefined, args.mentions));
  if (args.urgent === true && level === 'base') throw denied('Only the caller’s team leadership can post urgent messages.');
  const seen = new Set();
  const routed = mentions.flatMap(mention => {
    if (args.urgent !== true && [caller.callerName, 'Boss', 'all'].includes(mention)) return [];
    const record = findMember(store, [...members, ...stubs], mention);
    // Urgent posts must preflight every mention before the post or any wake.
    if (args.urgent === true && !canUrgentlyRouteManagedBoard(store, caller, record, roleOptions)) {
      throw denied('An urgent mention is outside the caller’s managed authority.');
    }
    if (!record && (explicit.has(mention)
        || outside.some(member => member.agentId === mention || member.name === mention
          || (mention.includes('/') && memberPath(store, member) === mention)))) {
      throw denied('A mention is outside the caller’s team.');
    }
    if (!record) return { mention, action: 'not-found' };
    if (seen.has(record.agentId)) return [];
    seen.add(record.agentId);
    return {
      mention, name: record.name, targetAgentId: record.agentId,
      targetTaskId: record.task?.taskId ?? null, taskId: record.task?.taskId ?? null,
      agentPath: memberPath(store, record),
      action: 'deferred', urgent: args.urgent === true,
    };
  });
  return { mentions, routed };
}

export function mergeRunTaskDefaults(defaults, item) {
  const { tasks, name, message, worktree, workspaceMode, workspace_mode, timeout_minutes, ...shared } = defaults;
  const merged = { ...shared, ...Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)) };
  const workspaceFor = spec => spec.workspaceMode ?? spec.workspace_mode
    ?? (spec.worktree === true ? 'worktree' : spec.worktree === false ? 'inherit' : undefined);
  const selectedWorkspace = workspaceFor(item) ?? workspaceFor(defaults);
  const selectedTimeout = item.timeoutMinutes ?? item.timeout_minutes ?? defaults.timeoutMinutes ?? timeout_minutes;
  delete merged.worktree;
  delete merged.workspace_mode;
  delete merged.timeout_minutes;
  if (selectedWorkspace !== undefined) merged.workspaceMode = selectedWorkspace;
  if (selectedTimeout !== undefined) merged.timeoutMinutes = selectedTimeout;
  return merged;
}

export function assertRunRoleTier(tier, caller, roleOptions) {
  if (tier === undefined) return;
  if (!MANAGED_ROLE_TIERS.includes(tier)) {
    throw Object.assign(new Error('role_tier must be lead, review, scout, or base.'), { code: 'invalid-arguments' });
  }
  if (caller) {
    const level = privileges(caller, roleOptions);
    if (level !== 'lead' && (level !== 'review' || tier !== 'scout')) {
      throw denied('This caller cannot assign that role tier.');
    }
  }
}

export function authorizeManagedTool(store, caller, tool, args = {}, roleOptions, extra) {
  const current = extra?.contract === '2.6';
  if (current && (!caller?.ownerId || !caller.workspace)) throw denied('The managed caller binding is incomplete.');
  const verified = verifyManagedCaller(store, {
    agentId: caller.callerAgentId, taskId: caller.callerTaskId, requestId: caller.callerRequestId,
    target: caller.target, ownerId: caller.ownerId, workspace: caller.workspace, role: caller.callerRole,
  }, { allowFinal: tool === 'report_parent' && args.final === true });
  if (caller.rootOwnerId && caller.rootOwnerId !== verified.rootOwnerId) throw denied('The caller’s team binding changed.');
  const level = privileges(verified, roleOptions);
  if (!callableNames(verified, roleOptions).includes(tool)) throw denied('This tool is outside the caller’s managed role.');
  if (isBoardPost(tool, args)) {
    store.assertIntakeOpen?.();
    managedBoardRoutes(store, verified, args, roleOptions);
    return verified;
  }
  if (isBoardRead(tool, args)) return verified;
  if (MANAGED_BASE_TOOLS.includes(tool)) return verified;

  if (args.scope === 'all' || ['strays', 'sweep', 'adopt', 'proxy', 'feedback'].includes(args.action)
      || (tool === 'futureaide_team' && level === 'review' && args.action !== 'stop')
      || (level === 'review' && tool === 'futureaide_inspect' && args.view !== 'report')) {
    throw denied('Global team operations require the owner.');
  }
  if (['futureaide_wait', 'futureaide_wait_agents'].includes(tool) && !args.names?.length && !args.taskKeys?.length
      && !(current && tool === 'futureaide_wait')) {
    throw denied('Select a descendant by name or task key.');
  }
  const members = teamMembers(store, verified);
  const requireMember = name => {
    if (!canManage(store, verified, findMember(store, members, name), level, roleOptions)) {
      throw denied('The target is outside the caller’s managed team.');
    }
  };
  if (['futureaide_run', 'futureaide_run_agent', 'futureaide_create_agent'].includes(tool)) {
    const batch = Array.isArray(args.tasks) ? args.tasks.map(item => mergeRunTaskDefaults(args, item)) : [args];
    assertRunRoleTier(args.role_tier, verified, roleOptions);
    for (const item of batch) {
      assertRunRoleTier(item.role_tier, verified, roleOptions);
      const existing = item.name && members.some(member => member.name === item.name || member.agentId === item.name
        || memberPath(store, member) === item.name);
      if (level === 'review') {
        const defaults = resolveRoleDefaults(item.role, roleOptions);
        const target = item.target ?? defaults.target;
        const lifetime = item.lifetime ?? defaults.lifetime;
        if (typeof item.message !== 'string' || !item.message.trim()
            || managedRoleTier({ role: item.role, roleTier: item.role_tier }, roleOptions) !== 'scout'
            || target !== 'codex-cli' || lifetime !== 'once'
            || item.worktree === true || (item.workspaceMode ?? item.workspace_mode) === 'worktree'
            || item.baseSha !== undefined || item.proxy !== undefined || existing
            || (item.name && (item.name.includes('/') || (store.listAgentStubs?.(verified.rootOwnerId, { readOnly: true }) ?? []).some(stub => stub.name === item.name)))) {
          throw denied('Reviewers can only start new, read-only, once Codex CLI scouts.');
        }
      } else if (existing || item.name?.includes('/')) {
        requireMember(item.name);
      }
      if (item.workdir !== undefined) {
        const chosen = resolveRunDirectory(store.get(verified.callerAgentId)?.workspace, item.workdir);
        const member = existing && findMember(store, members, item.name);
        if (member && !samePath(chosen.source, resolveRunDirectory(
          member.callerWorkspace ?? member.workspace, '.').source)) {
          throw Object.assign(new Error('An existing name cannot change its workdir.'), { code: 'worktree-binding-changed' });
        }
      }
    }
    return level === 'review' ? { ...verified, readOnlyScout: true } : verified;
  }
  if (current && ['futureaide_answer', 'futureaide_inspect', 'futureaide_team'].includes(tool)) {
    const read = tool === 'futureaide_inspect';
    const merge = tool === 'futureaide_team' && args.action === 'merge';
    const hasSelector = args.name !== undefined || args.target !== undefined || args.task_key !== undefined || args.taskKey !== undefined;
    const access = record => canManage(store, verified, record, level, roleOptions);
    const archive = merge && [args.taskKey, args.task_key, args.target, args.name]
      .map(value => store.mergeReceipt?.(value)).find(Boolean);
    if (!read || hasSelector) {
      try {
        resolveMemberSelector(store, args, {
          members, collectLive: merge,
          access,
          lookupArchives: (address, mapping) => read ? archivedMemberCandidates(store, verified.rootOwnerId, mapping)
            : mapping?.baseline?.mergedOnce?.stub ? archivedMemberCandidates(store, verified.rootOwnerId, mapping) : [],
          write: !read && !(merge && archive),
        });
      } catch (error) {
        if (merge && error.code === 'agent-not-found') {
          throw selectorError('worktree-not-found', 'No pending worktree matches this member.');
        }
        if (['agent-not-found', 'invalid-task-key'].includes(error.code)) throw denied('The target is outside the caller’s managed team.');
        throw error;
      }
    }
    if (tool === 'futureaide_team') {
      if (args.action === 'reparent' && (args.parent == null || ['root', 'Boss', ''].includes(args.parent))) {
        throw denied('Reparenting to the team root requires the owner.');
      }
      if (args.parent) requireMember(args.parent);
    }
    return verified;
  }
  if (args.name) requireMember(args.name);
  if (args.node) requireMember(args.node);
  for (const name of args.names ?? []) requireMember(name);
  const mergeKey = tool === 'futureaide_team' && args.action === 'merge' ? args.taskKey : undefined;
  if (mergeKey) {
    const archived = store.mergeReceipt?.(mergeKey);
    if (archived) {
      const { stub, mapping } = archived;
      if (stub?.rootOwnerId !== verified.rootOwnerId || mapping.agentId !== stub.agentId || mapping.ownerId !== stub.ownerId
          || ![stub.name, stub.agentPath, stub.agentId].includes(args.target)
          || !canManage(store, verified, stub, level, roleOptions)) {
        throw denied('The merge receipt is outside the caller’s managed team.');
      }
      return verified;
    }
  }
  if (tool === 'futureaide_team') {
    requireMember(args.target);
    if (args.action === 'reparent' && args.parent == null) throw denied('Reparenting to the team root requires the owner.');
    if (args.parent) requireMember(args.parent);
  }
  for (const key of args.taskKeys ?? (args.task_key ? [args.task_key] : mergeKey ? [mergeKey] : [])) {
    const mapping = store.resolveTaskKeyAnyOwner(key, { readOnly: true });
    const member = mapping && (store.get(mapping.agentId) ?? store.agentStub?.(mapping.agentId));
    if (!mapping || !canManage(store, verified, member, level, roleOptions)
        || (mergeKey && findMember(store, members, args.target)?.agentId !== mapping.agentId)) {
      throw denied('The task receipt is outside the caller’s managed team.');
    }
  }
  return verified;
}

export function restrictManagedRoster(store, caller, result, roleOptions) {
  if (!Array.isArray(result?.items) || result.scope !== 'team') return result;
  const level = privileges(caller, roleOptions);
  const allowed = new Set(teamMembers(store, caller).filter(record => canManage(store, caller, record, level, roleOptions))
    .map(record => memberAncestry(store, record).map(member => member.name).reverse().join('/')));
  const items = result.items.filter(item => allowed.has(item.agentPath ?? item.name));
  return { ...result, hasHierarchy: items.some(item => item.depth > 0), items, total: items.length };
}
