import {
  normalizeRole, normalizeTarget, wait, targetOf, isHeadlessCli, requireWritableTarget, TREE_PROTOCOL,
  treeProtocolError, REPORT_PROTOCOL, reportProtocolError, effectiveTrustedCaller, assertMemberPath,
  assertName, stableHost, STATUS_RETRY_DEADLINE_MS, safeError, now, CODEX_READ_REPLY_BUDGET_MS,
  HEADLESS_CLI_TARGETS,
} from './scoped-projections.mjs';
import { resolveRoleDefaults } from './team-config-defaults.mjs';
import path from 'node:path';
import {
  defaultFaswitchRoot, resolveCliRoute, buildCliProxyEnv, normalizeProxySpec, redactProxyCredentials,
} from './cli-proxy.mjs';
import { lstat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { worktreeError, plainDirectoryPath } from './worktree-guard.mjs';
import { activeReportPort } from './report-endpoint.mjs';
import {
  managedTokenFile, MANAGED_TOKEN_FILENAME, canManageMember, resolveMemberSelector, verifyManagedCaller, archivedMemberCandidates,
  memberAncestry,
} from './managed-cli-policy.mjs';
import { fileURLToPath } from 'node:url';
import { resolveBackend, hostLabel, diagnoseTarget, isCodexTransientTimeout } from './agent-backend.mjs';
import { TEAM_RESTORE_CREATION, ownerIdForSource, resolveCallingContext, ownerIdFor, callingThread } from './calling-context.mjs';
import { isDescendant } from './board-routing.mjs';
import { resolveNativeSession } from './claude-sessions.mjs';
import { updateCliRoutes } from './config.mjs';

export const memberWriteSelector = Symbol('futureaide.member-write-selector');
export const expectedMemberTurn = Symbol('futureaide.expected-member-turn');

export function createScopedContext({
  teamConfigPath, findFaswitchExe, spawnFaswitch, config, checkCliProxy, faswitchWakeTimeoutMs,
  removeTree, store, beginCodexReports, readParentSubmissions, readCodexReportStatus, backendAdapters,
  backendAdapterLoader, codexOwnerCall, nativeRequest, claudeBind, returnChannel, codexToolsDiagnostics,
  readCodexToolsStatus,
}) {
  let lastFaswitchWakeAt = 0;

  function applyCallerDefaults({ role, target, model, effort, lifetime } = {}) {
    const requestedRole = normalizeRole(role, { teamConfigPath });
    const explicitRole = requestedRole;
    const defaults = resolveRoleDefaults(explicitRole, { teamConfigPath });
    if (explicitRole && (explicitRole.toLowerCase() === 'boss' || (defaults.source === 'file' && !defaults.matched))) {
      throw Object.assign(new Error('This role is not dispatchable in the current team configuration.'), { code: 'invalid-role' });
    }
    const effectiveTarget = target !== undefined ? target : defaults.target;
    const normalizedTarget = normalizeTarget(effectiveTarget);
    const sameDefaultTarget = normalizedTarget === defaults.target;
    const autoFilledModel = model === undefined && sameDefaultTarget && Boolean(defaults.model);
    const autoFilledEffort = effort === undefined && sameDefaultTarget && Boolean(defaults.effort);
    return {
      explicitRole,
      target: effectiveTarget,
      model: autoFilledModel ? defaults.model : model,
      effort: autoFilledEffort ? defaults.effort : effort,
      lifetime: lifetime !== undefined ? lifetime : defaults.lifetime,
      autoFilledModel,
      autoFilledEffort,
    };
  }

  async function defaultFindFaswitchExe(effectiveConfig) {
    const candidates = [
      effectiveConfig?.faswitchExecutable,
      'C:\\Program Files\\FAswitch\\FAswitch.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'FAswitch', 'FAswitch.exe') : undefined,
      (() => { const root = defaultFaswitchRoot(); return root ? path.join(root, 'FAswitch.exe') : undefined; })(),
      effectiveConfig?.faswitchHome ? path.join(effectiveConfig.faswitchHome, 'FAswitch.exe') : undefined,
    ].filter(item => typeof item === 'string' && item.trim());
    for (const candidate of candidates) {
      try {
        const meta = await lstat(candidate);
        if (meta.isFile()) return candidate;
      } catch {}
    }
    return null;
  }

  async function tryAutoWakeFaswitch(effectiveConfig) {
    if (effectiveConfig?.autoWakeFaswitch !== true) return false;
    const nowMs = Date.now();
    if (nowMs - lastFaswitchWakeAt < 3000) return true;
    const finder = findFaswitchExe ?? defaultFindFaswitchExe;
    const exe = await finder(effectiveConfig);
    if (!exe) return false;
    lastFaswitchWakeAt = nowMs;
    if (typeof spawnFaswitch === 'function') {
      await spawnFaswitch(exe, ['--autostart']);
      return true;
    }
    try {
      const child = spawn(exe, ['--autostart'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  async function resolveManagedCliRoute(target, effectiveConfig = config, extraOpts = {}) {
    const check = extraOpts.checkProxy ?? checkCliProxy;
    const probeOnce = () => resolveCliRoute({
      ...extraOpts,
      target,
      config: effectiveConfig,
      requireProxy: effectiveConfig?.requireProxy === true || extraOpts.requireProxy === true,
      ...(check ? { checkProxy: check } : {}),
    });
    let route = await probeOnce();
    if (!route.ok && effectiveConfig?.autoWakeFaswitch === true
        && ['proxy-unavailable', 'faswitch-proxy-inactive'].includes(route.code)) {
      const woken = await tryAutoWakeFaswitch(effectiveConfig);
      if (woken) {
        const deadline = Date.now() + faswitchWakeTimeoutMs;
        while (Date.now() < deadline) {
          await wait(200);
          route = await probeOnce();
          if (route.ok) break;
        }
      }
    }
    return route;
  }

  function cliConfigForRecord(current) {
    const { antigravityCallerTokenFile: _desktopToken, ...childConfig } = config;
    if (!current || current.proxyOverride === undefined) return childConfig;
    return {
      ...childConfig,
      cliRoutes: {
        ...(config.cliRoutes ?? {}),
        [targetOf(current)]: current.proxyOverride,
      },
    };
  }

  function hasExplicitClaudeProxyPolicy(current) {
    return Boolean(
      current?.proxyOverride !== undefined
      || config?.requireProxy === true
      || config?.cliRoutes?.['claude-cli'] !== undefined
      || config?.claudeCliProxy !== undefined
      || config?.claudeCliProxyPort !== undefined
      || process.env.FUTUREAIDE_CLAUDE_CLI_PROXY
      || process.env.FUTUREAIDE_CLAUDE_CLI_PROXY_PORT
      || process.env.FUTUREAIDE_CLI_PROXY,
    );
  }

  async function verifyClaudeCliProxyIfConfigured(current) {
    if (targetOf(current) !== 'claude-cli' || !hasExplicitClaudeProxyPolicy(current)) return undefined;
    const route = await resolveManagedCliRoute('claude-cli', cliConfigForRecord(current));
    if (!route.ok) {
      throw Object.assign(new Error(route.error ?? 'Claude CLI proxy is unreachable; refusing direct fallback.'), {
        code: route.code ?? 'proxy-unavailable',
        terminal: true,
        notSent: true,
      });
    }
    return route;
  }

  const operationBackends = new WeakMap();

  const scopedRoot = path.resolve(config.stateDirectory, 'scoped');

  const agentDirectory = record => path.join(scopedRoot, record.ownerId, record.agentId);

  const removeScopedDirectory = async directory => {
    if (!path.relative(scopedRoot, directory)) throw worktreeError('worktree-unverified', 'Cannot remove the whole state root.');
    if (await plainDirectoryPath(scopedRoot, directory)) await removeTree(directory, { recursive: true, force: true });
  };

  const adapterDeps = record => {
    const load = () => store.get(record.agentId) ?? record;
    const target = targetOf(record);
    const buildCallerEnv = (current = load(), requestId = undefined) => {
      const base = {
        FUTUREAIDE_MANAGED_CLI: '1',
        FUTUREAIDE_PARENT_AGENT_ID: current.agentId ?? record.agentId,
        ...((current.role ?? record.role) ? { FUTUREAIDE_CALLER_ROLE: String(current.role ?? record.role) } : {}),
        ...((current.readOnlyScout || current.roleTier)
          ? { FUTUREAIDE_CALLER_ROLE_TIER: current.readOnlyScout ? 'scout' : current.roleTier } : {}),
        ...(current.task?.taskId ? { FUTUREAIDE_PARENT_TASK_ID: current.task.taskId } : {}),
        ...(requestId ? { FUTUREAIDE_PARENT_REQUEST_ID: requestId } : {}),
        FUTUREAIDE_CALLER_OWNER_ID: current.ownerId ?? record.ownerId,
        FUTUREAIDE_CALLER_WORKSPACE: current.rootWorkspace ?? current.workspace ?? record.workspace ?? '',
        FUTUREAIDE_ROSTER_PATH: store.location,
        FUTUREAIDE_REPORT_PORT: String(activeReportPort(config)),
        ...(config.configFile ? { FUTUREAIDE_CONFIG: config.configFile } : {}),
        FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: process.env.FUTUREAIDE_MANAGED_CLI_TOKEN_FILE
          || managedTokenFile(config.antigravityCallerTokenFile) || path.join(config.stateDirectory, MANAGED_TOKEN_FILENAME),
      };
      if (current._resolvedProxyRoute && (current._resolvedProxyRoute.mode === 'proxy' || current._resolvedProxyRoute.mode === 'direct')) {
        return buildCliProxyEnv(base, current._resolvedProxyRoute);
      }
      return base;
    };
    const bridgeScript = fileURLToPath(new URL('./cli-callback-bridge.mjs', import.meta.url));
    return {
      load,
      requestDirectory: () => agentDirectory(load()),
      readNativeState: () => store.backendState(record.agentId),
      // The release attempt is one field of the Codex document, and only this target has
      // it: the flag that makes the store merge it inside SQL is set for Codex alone, and
      // not at all while the feature is switched off, so no other path pays for it.
      writeNativeState: value => store.saveBackendState(record.agentId, value,
        { keepRelease: target === 'codex-desktop' && config.idleSessionCleanup !== false }),
      ...(target === 'codex-desktop' ? {
        // The atomic patch the adapter uses for that field: it names the round and the
        // attempt, so a document read before another connection wrote cannot undo it.
        writeNativeRelease: (value, fence = {}) => store.saveBackendRelease(record.agentId, value, fence),
        // The adapter's own host reads the same switch the monitor's gate reads.
        hostOptions: { idleSessionCleanup: config.idleSessionCleanup !== false },
      } : {}),
      withHostLock: (action, { key } = {}) => store.locked(`backend:${target}${key ? `:${key}` : ''}`, action),
      ensureCodexReports: () => beginCodexReports(record),
      readCodexReportState: () => readParentSubmissions(load()),
      ...(isHeadlessCli(target) ? {
        get callerEnv() { return buildCallerEnv(load()); },
      } : {}),
      ...(target === 'claude-cli' ? {
        get config() { return cliConfigForRecord(load()); },
        resolveRoute: opts => resolveManagedCliRoute('claude-cli', cliConfigForRecord(load()), opts),
        readParentSubmissions: () => readParentSubmissions(load()),
        claudeReportConfig: requestId => {
          const current = load();
          const envVars = buildCallerEnv(current, requestId);
          return {
            mcpServers: {
              futureaide: {
                type: 'stdio',
                command: process.execPath,
                args: [bridgeScript, '--claude-cli-reports',
                  store.location, record.agentId, current.task.taskId, requestId, config.configFile ?? '',
                  ...(config.idleSessionCleanup === false ? ['--no-idle-session-cleanup'] : [])],
                env: envVars,
              },
            },
            callerEnv: envVars,
          };
        },
      } : {}),
      ...(target === 'codex-cli' ? {
        get config() { return cliConfigForRecord(load()); },
        resolveRoute: opts => resolveManagedCliRoute('codex-cli', cliConfigForRecord(load()), opts),
        readParentSubmissions: () => readParentSubmissions(load()),
        codexCliReportConfig: requestId => {
          const current = load();
          const envVars = buildCallerEnv(current, requestId);
          return {
            serverName: 'futureaide_report',
            command: process.execPath,
            args: [bridgeScript, '--codex-cli-reports',
              store.location, record.agentId, current.task.taskId, requestId, config.configFile ?? '',
              ...(config.idleSessionCleanup === false ? ['--no-idle-session-cleanup'] : [])],
            env: envVars,
            callerEnv: envVars,
          };
        },
      } : {}),
      ...(target === 'agy-cli' ? {
        get config() { return cliConfigForRecord(load()); },
        resolveRoute: opts => resolveManagedCliRoute('agy-cli', cliConfigForRecord(load()), opts),
        readParentSubmissions: () => readParentSubmissions(load()),
        agyCliReportConfig: requestId => {
          const current = load();
          const envVars = buildCallerEnv(current, requestId);
          return {
            serverName: 'futureaide_report',
            command: process.execPath,
            args: [bridgeScript, '--agy-cli-reports',
              store.location, record.agentId, current.task.taskId, requestId, config.configFile ?? '',
              ...(config.idleSessionCleanup === false ? ['--no-idle-session-cleanup'] : [])],
            env: envVars,
            callerEnv: envVars,
          };
        },
      } : {}),
      // The Codex probe reads its protocol readiness only; this must never start a
      // session, so it is the same read-only evidence status uses.
      readCodexReportStatus: () => readCodexReportStatus(record),
    };
  };

  // The chosen backend is rebuilt per operation from the live record, so a new
  // task id or state never hides behind a cached binding.
  async function backendFor(record) {
    if (operationBackends.has(record)) return operationBackends.get(record);
    const pending = resolveRecordBackend(record);
    operationBackends.set(record, pending);
    try { return await pending; }
    catch (error) { operationBackends.delete(record); throw error; }
  }

  async function resolveRecordBackend(record) {
    requireWritableTarget(record);
    const target = targetOf(record);
    const load = () => store.get(record.agentId) ?? record;
    const deps = { ...adapterDeps(record), reuseObservation: true };

    return resolveBackend(record, { target, load, deps, config: isHeadlessCli(target) ? deps.config : config,
      adapters: backendAdapters, ...(backendAdapterLoader ? { adapterLoader: backendAdapterLoader } : {}) });
  }

  const forgetBackend = record => operationBackends.delete(record);

  // Verify the adapter and its protocols before reserving the name.
  async function ensureTargetBackend(record) {
    const target = targetOf(record);

    const deps = adapterDeps(record);
    if (target === 'claude-cli') {
      const route = await verifyClaudeCliProxyIfConfigured(record);
      if (route) record._resolvedProxyRoute = route;
    }
    const backend = await resolveBackend(record, { target, load: () => record, deps,
      config: isHeadlessCli(target) ? deps.config : config, adapters: backendAdapters,
      ...(backendAdapterLoader ? { adapterLoader: backendAdapterLoader } : {}) });
    const probe = await backend.probe();
    const required = backend.requiredMethods ?? probe.methods ?? [];
    const label = backend.labels?.host ?? hostLabel(record);
    if (!required.every(method => probe.methods?.includes(method))) {
      throw Object.assign(new Error(`${backend.labels?.bridge ?? `The ${label} backend`} needs this plugin version installed before subagents can be created.`), { code: 'managed-host-required' });
    }
    if (probe.treeProtocol !== TREE_PROTOCOL) throw treeProtocolError(label);
    if (probe.reportProtocol !== REPORT_PROTOCOL) throw reportProtocolError(label);
    // A Codex Desktop name is useless without its own ask/report tool surface, and
    // an online endpoint alone does not mean those tools are registered.
    if (target === 'codex-desktop') {
      const endpoint = await deps.ensureCodexReports();
      if (endpoint?.ready !== true) {
        const reason = endpoint?.reason ?? { code: 'codex-tools-not-registered' };
        throw Object.assign(new Error('The Codex Desktop tool service is not ready; no subagent was created.'),
          { code: reason.code ?? 'codex-tools-not-registered', detail: reason, registered: endpoint?.registered === true });
      }
    }
    return target;
  }

  function rootRecordOf(record) {
    const seen = new Set();
    let current = record;
    while (current?.parentAgentId && !seen.has(current.agentId)) {
      seen.add(current.agentId);
      const parent = store.get(current.parentAgentId);
      if (!parent) break;
      current = parent;
    }
    return current;
  }

  function rootOwnerIdForRecord(record) {
    if (record?.rootOwnerId && record?.agentPath && !record?.sessionId) return record.rootOwnerId;
    const root = rootRecordOf(record);
    return root?.ownerId ?? record?.ownerId;
  }

  async function queryContext(extra, { bindOwner } = {}) {
    // The owner comes from a verified caller (Codex chat metadata, a verified
    // Claude native session, an authenticated Antigravity caller, or a managed-cli
    // team lead); owner ids are namespaced by source, so the same name in two
    // applications never collides.
    let caller = effectiveTrustedCaller(extra);
    if (extra?.contract === '2.6' && caller?.source === 'managed-cli') {
      if (!caller.ownerId || !caller.workspace) {
        throw Object.assign(new Error('The managed caller binding is incomplete.'), { code: 'permission-denied' });
      }
      const verified = verifyManagedCaller(store, {
        agentId: caller.callerAgentId, taskId: caller.callerTaskId, requestId: caller.callerRequestId,
        target: caller.target, ownerId: caller.ownerId, workspace: caller.workspace, role: caller.callerRole,
      });
      if (caller.rootOwnerId && verified.rootOwnerId !== caller.rootOwnerId) {
        throw Object.assign(new Error('The caller’s team binding changed.'), { code: 'permission-denied' });
      }
      caller = verified;
    }
    if (caller?.source === 'managed-cli') {
      const parentRecord = caller.parentAgentId ? store.get(caller.parentAgentId) : undefined;
      const effectiveCliOwnerId = caller.ownerId
        || (parentRecord ? rootOwnerIdForRecord(parentRecord) : undefined)
        || ownerIdForSource('managed-cli', caller.parentAgentId);
      const known = store.owner(effectiveCliOwnerId);
      const resolved = await resolveCallingContext({
        ...extra,
        [Symbol.for('futureaide.trustedCaller')]: { ...caller, ownerId: effectiveCliOwnerId },
      }, {
        knownOwner: known,
        defaultWorkspace: parentRecord?.rootWorkspace ?? parentRecord?.workspace ?? config.workspace,
      });
      return resolved;
    }
    const callerKey = caller?.source === 'antigravity'
      ? (caller.conversationId ?? caller.nativeSessionId)
      : caller?.nativeSessionId;
    const ownerId = caller ? ownerIdForSource(caller.source, callerKey) : ownerIdFor(callingThread(extra));
    return resolveCallingContext(extra,
      { knownOwner: store.owner(ownerId), callCodex: codexOwnerCall, nativeRequest, verifyClaude, bindOwner,
        defaultWorkspace: config.workspace });
  }

  function saveContext(resolved) {
    const { callerAgentId, parentAgentId, ...persistable } = resolved;
    const saved = store.saveOwner(persistable);
    return { ...saved, ...(callerAgentId ? { callerAgentId, parentAgentId } : {}) };
  }

  async function context(extra) {
    return saveContext(await queryContext(extra, { bindOwner: claudeBind }));
  }

  function resolveTeamRootOwnerId(owner, extra) {
    if (owner?.callerAgentId) {
      const parent = store.get(owner.callerAgentId);
      if (parent) return rootOwnerIdForRecord(parent);
    }
    if (!effectiveTrustedCaller(extra)) {
      try {
        const bound = store.agentForCodexThread(callingThread(extra), { includeAutoClosed: true });
        if (bound) {
          const rec = store.get(bound.agentId);
          if (rec) return rootOwnerIdForRecord(rec);
          return bound.ownerId;
        }
      } catch {}
    }
    return owner.ownerId;
  }

  /**
   * Records this owner can see: its own, plus every managed descendant that a
   * session beneath it created — including descendants on another application,
   * which have their own owner id. One tree, one state machine.
   */
  function visibleRecords(ownerId) {
    const own = store.list(ownerId);
    const descendants = store.descendantsOf(own.map(record => record.agentId));
    const seen = new Set();
    const all = [];
    for (const rec of [...own, ...descendants]) {
      if (rec && !seen.has(rec.agentId)) {
        seen.add(rec.agentId);
        all.push(rec);
      }
    }
    return { own, all };
  }

  function permittedRecords(owner, extra) {
    if (effectiveTrustedCaller(extra)?.source === "managed-cli") {
      const descendants = owner.callerAgentId ? store.descendantsOf([owner.callerAgentId]) : [];
      return extra?.contract === '2.6' ? descendants.filter(record => canAccessMember(owner, extra, record)) : descendants;
    }
    return visibleRecords(resolveTeamRootOwnerId(owner, extra)).all;
  }

  function canAccessMember(owner, extra, member) {
    if (extra?.contract === '2.6' && effectiveTrustedCaller(extra)?.source === 'managed-cli') {
      const caller = store.get(owner.callerAgentId);
      return Boolean(caller && canManageMember(store, {
        callerAgentId: caller.agentId, callerRole: caller.role,
        callerRoleTier: caller.readOnlyScout ? 'scout' : caller.roleTier,
        rootOwnerId: resolveTeamRootOwnerId(owner, extra),
      }, member, { teamConfigPath }));
    }
    return Boolean(member && (effectiveTrustedCaller(extra)?.source === "managed-cli"
      ? owner.callerAgentId && isDescendant(store, member, owner.callerAgentId)
      : rootOwnerIdForRecord(member) === resolveTeamRootOwnerId(owner, extra)));
  }

  function memberChain(record) {
    const chain = memberAncestry(store, record);
    return chain.length ? JSON.stringify(chain.map(({ agentId, ownerId, name }) => [agentId, ownerId, name])) : null;
  }

  function resolveMember(owner, selectors, extra, {
    archive = false, mergeReceipt = false, revive = false, write = false, collectLive = false,
  } = {}) {
    const root = resolveTeamRootOwnerId(owner, extra);
    const selected = resolveMemberSelector(store, selectors, {
      members: permittedRecords(owner, extra).filter(record => !record.closed || record.worktreeMerge),
      pathFor: record => record.agentPath ?? managedPath(record),
      access: record => canAccessMember(owner, extra, record),
      lookupArchives: (address, mapping) => {
        if (mergeReceipt && mapping?.baseline?.mergedOnce?.stub) return archivedMemberCandidates(store, root, mapping);
        if (archive) return archivedMemberCandidates(store, root, mapping);
        if (revive && !mapping) return store.listAgentStubs(root, { readOnly: true });
        return [];
      },
      write, collectLive,
    });
    if (selected.record && !selected.archived) selected.parentChain = memberChain(selected.record);
    return selected;
  }

  function recheckMember(owner, extra, previous, { mapping, parentChain } = {}) {
    const current = store.get(previous.agentId);
    if (!current || !canAccessMember(owner, extra, current) || current.ownerId !== previous.ownerId
        || current.parentAgentId !== previous.parentAgentId || current.sessionId !== previous.sessionId
        || (parentChain !== undefined && (!parentChain || memberChain(current) !== parentChain))
        || !store.stillCurrentTurn(previous)) {
      throw Object.assign(new Error('This member changed while waiting for its action lock.'), { code: 'round-finished' });
    }
    if (mapping) {
      const fresh = store.resolveTaskKey(current.ownerId, mapping.taskKey, { readOnly: true });
      if (!fresh || fresh.agentId !== current.agentId || fresh.taskId !== current.task?.taskId
          || fresh.requestId !== mapping.requestId) {
        throw Object.assign(new Error('The task key does not address the current round.'), { code: 'round-finished' });
      }
    }
    return current;
  }

  function named(owner, name, extra, { extended = false } = {}) {
    const wanted = extended ? assertMemberPath(name) : assertName(name);
    const teamAll = permittedRecords(owner, extra);
    if (wanted.startsWith('agent-')) {
      const byId = teamAll.find(r => r.agentId === wanted);
      if (byId) return byId;
    }
    const byPath = wanted.includes("/") ? teamAll.filter(r => managedPath(r) === wanted) : [];
    if (byPath.length === 1) return byPath[0];
    if (byPath.length > 1) {
      const paths = byPath.map(r => managedPath(r));
      throw Object.assign(
        new Error(`“${wanted}” matches multiple team members: ${paths.join(', ')}. Pass the full team path to disambiguate.`),
        { code: 'node-ambiguous', paths },
      );
    }
    const byShort = teamAll.filter(r => r.name === wanted);
    if (byShort.length === 1) return byShort[0];
    if (byShort.length > 1) {
      const paths = byShort.map(r => managedPath(r));
      throw Object.assign(
        new Error(`“${wanted}” matches multiple team members: ${paths.join(', ')}. Pass a team path such as “${paths[0]}” to disambiguate.`),
        { code: 'node-ambiguous', paths },
      );
    }
    throw Object.assign(new Error(`No subagent named “${name}” exists in this chat.`), { code: 'agent-not-found' });
  }

  /** A Claude caller is checked against the native registry before it becomes an owner. */
  async function verifyClaude(caller) {
    const session = await resolveNativeSession(caller.nativeSessionId,
      { ...(caller.workspace ? { workspace: caller.workspace } : {}) });
    return { pid: session?.pid, workspace: session?.cwd ?? session?.workspace ?? caller.workspace };
  }

  /**
   * Position of a record in the managed graph: root/child/grand. It comes from the
   * saved parentAgentId edges, never from a name lookup, so same-named records at
   * different depths are reported separately.
   */
  function managedPath(record) {
    const names = [];
    const seen = new Set();
    let current = record;
    while (current && !seen.has(current.agentId)) {
      seen.add(current.agentId);
      names.unshift(current.name);
      current = current.parentAgentId ? store.get(current.parentAgentId) : undefined;
    }
    return names.join('/');
  }

  async function withName(extra, name, action, options) {
    const selectors = options?.selectors ?? extra?.[memberWriteSelector];
    const expected = extra?.[expectedMemberTurn];
    const owner = options?.readOnly || selectors || expected ? await queryContext(extra) : await context(extra);
    const rootOwnerId = resolveTeamRootOwnerId(owner, extra);
    const selected = selectors && resolveMember(owner, selectors, extra, {
      write: Boolean(extra?.[memberWriteSelector]), archive: options?.archive,
    });
    const record = selected?.record ?? expected?.record ?? named(owner, name, extra, options);
    if (options?.readOnly) return action(record, owner, selected);
    try {
      return await store.locked(record.agentId, async () => {
        if (selected || expected) {
          await queryContext(extra);
          return action(recheckMember(owner, extra, record, {
            mapping: extra?.[memberWriteSelector] ? selected?.mapping : undefined,
            parentChain: expected?.parentChain ?? selected?.parentChain,
          }), owner, selected);
        }
        const fresh = store.get(record.agentId);
        if (!fresh || (fresh.ownerId !== owner.ownerId && rootOwnerIdForRecord(fresh) !== rootOwnerId)) {
          throw new Error('This subagent instance has already been removed.');
        }
        return action(fresh, owner);
      }, expected ? { ...options, waitMs: undefined } : options);
    } catch (error) {
      if (!expected || error.code !== 'agent-busy') throw error;
      throw Object.assign(new Error('The member is busy resuming its round.'), { code: 'round-finished' });
    }
  }

  async function checkHost(record, { creation = false, taskTree = false } = {}) {
    const backend = await backendFor(record);
    const probe = await backend.probe();
    const target = targetOf(record);
    const stable = stableHost(probe.identity, target);
    const labels = backend.labels ?? {};
    const recorded = target === 'codex-desktop'
      ? (record.host?.application ? { application: record.host.application } : undefined)
      : record.host;
    if (recorded && JSON.stringify(recorded) !== JSON.stringify(stable)) {
      throw Object.assign(new Error(`The original ${labels.host ?? target} data store is not connected. The task was not sent to another host.`), { code: 'host-ownership-mismatch' });
    }
    if (creation || taskTree) {
      const required = backend.requiredMethods ?? probe.methods ?? [];
      if (!required.every(method => probe.methods?.includes(method))) {
        throw Object.assign(new Error(`${labels.bridge ?? `The ${target} backend`} needs this plugin version installed before subagents can be created.`), { code: 'managed-host-required' });
      }
      if (probe.treeProtocol !== TREE_PROTOCOL) throw treeProtocolError(labels.host ?? hostLabel(record));
      if (probe.reportProtocol !== REPORT_PROTOCOL) throw reportProtocolError(labels.host ?? hostLabel(record));
    }
    // Do not rewrite an existing Codex host row: its historical dataRoot is
    // irrelevant and is deliberately ignored rather than migrated.
    record.host ??= stable;
    return backend;
  }

  function targetCallerExtraForOwner(targetOwnerId, targetRecordOrStub, boardRoute) {
    return { [TEAM_RESTORE_CREATION]: { ownerId: targetOwnerId, parentAgentId: targetRecordOrStub?.parentAgentId, boardRoute } };
  }

  async function entryStatus(extra) {
    const retryDeadline = Date.now() + STATUS_RETRY_DEADLINE_MS;
    const status = { toolsLoaded: true, contextVerified: false, returnChannel: 'not-checked' };
    let owner;
    try {
      owner = await queryContext(extra);
      Object.assign(status, { contextVerified: true, workspace: owner.workspace, ...await returnChannel(owner),
        agents: typeof store.count === 'function' ? store.count(owner.ownerId) : store.list(owner.ownerId).length });
    } catch (error) { status.contextError = safeError(error); }
    // Catalog probes do not reserve a name or start a model turn.
    const codexProbe = { agentId: 'agent-status-probe', ownerId: owner?.ownerId ?? 'status', name: 'status-probe',
      lifetime: 'once', target: 'codex-desktop', workspace: owner?.workspace ?? config.workspace,
      state: 'probing', createdAt: now(), updatedAt: now(), history: [] };
    const emptyCatalog = { models: [], defaultModel: null };
    const probeAdapter = (record, probeOptions) => diagnoseTarget(record.target, { adapters: backendAdapters,
      ...(backendAdapterLoader ? { adapterLoader: backendAdapterLoader } : {}), record, deps: adapterDeps(record), config, probeOptions });
    const readCodexStatus = async () => {
      const first = await probeAdapter(codexProbe);
      const remaining = retryDeadline - Date.now();
      if (!isCodexTransientTimeout(first.reason ?? first.modelError) || remaining < CODEX_READ_REPLY_BUDGET_MS) return first;
      let timer;
      try {
        return await Promise.race([probeAdapter(codexProbe, { refreshTimeout: true }), new Promise(resolve => {
          timer = setTimeout(() => resolve(first), remaining);
        })]);
      } finally { clearTimeout(timer); }
    };
    const [codexEntry, codexCliEntry, claudeEntry, agyEntry] = await Promise.all([
      readCodexStatus(),
      probeAdapter({ ...codexProbe, target: 'codex-cli' }),
      probeAdapter({ ...codexProbe, target: 'claude-cli' }),
      probeAdapter({ ...codexProbe, target: 'agy-cli' }),
    ]);
    status.backends = {
      'codex-desktop': { ...emptyCatalog, ...codexEntry, ...(codexEntry.ready
        ? { ...codexToolsDiagnostics(await readCodexToolsStatus(codexProbe)), evidence: 'native-rpc' } : {}) },
      'codex-cli': { ...emptyCatalog, ...codexCliEntry },
      'claude-cli': { ...emptyCatalog, ...claudeEntry },
      'agy-cli': { ...emptyCatalog, ...agyEntry },
    };
    status.ready = status.contextVerified && status.returnChannel === 'chat-verified'
      && Boolean(codexCliEntry.ready || claudeEntry.ready || agyEntry.ready || codexEntry.ready);
    return status;
  }

  async function entryManageCliProxy({ action = 'status', target = 'all', proxy } = {}) {
    if (!['status', 'bind'].includes(action)) {
      throw Object.assign(new Error('action must be "status" or "bind".'), { code: 'invalid-proxy-action' });
    }
    if (!isHeadlessCli(target) && target !== 'all') {
      throw Object.assign(new Error('target must be "codex-cli", "claude-cli", "agy-cli", or "all".'), { code: 'invalid-proxy-target' });
    }
    const targets = target === 'all' ? HEADLESS_CLI_TARGETS : [target];
    if (action === 'bind') {
      if (proxy === undefined || proxy === null || String(proxy).trim() === '') {
        throw Object.assign(new Error('proxy value is required for action="bind".'), { code: 'invalid-proxy-config' });
      }
      const trimmed = typeof proxy === 'string' ? proxy.trim() : '';
      const resetToFaswitch = typeof proxy === 'string' && ['faswitch', 'auto'].includes(trimmed.toLowerCase());
      const normalizedValue = resetToFaswitch
        ? undefined
        : (typeof proxy === 'string' && /^\d{1,5}$/.test(trimmed) ? Number.parseInt(trimmed, 10) : proxy);
      if (!resetToFaswitch) normalizeProxySpec(normalizedValue);
      await updateCliRoutes(config, { targets, value: normalizedValue, resetToFaswitch });
    }
    const routes = await Promise.all(targets.map(async t => {
      const route = await resolveManagedCliRoute(t, config);
      const effectiveMode = route.source === 'manual'
        ? (route.mode === 'direct' ? 'direct' : 'manual')
        : (route.source === 'faswitch' ? 'faswitch' : route.mode === 'direct' ? 'direct' : 'inherit');
      return {
        target: t,
        ok: route.ok === true,
        effectiveMode,
        source: route.source ?? 'inherit',
        mode: route.mode ?? null,
        port: route.port ?? null,
        proxyUrl: route.proxyUrl ? redactProxyCredentials(route.proxyUrl) : null,
        profileName: route.profileName ?? null,
        profileId: route.profileId ?? null,
        proxyReachable: route.proxyReachable ?? null,
        ...(route.configuredVia ? { configuredVia: route.configuredVia } : {}),
        ...(!route.ok && route.code ? { code: route.code } : {}),
        ...(route.error ? { error: redactProxyCredentials(route.error) } : {}),
      };
    }));
    const failed = routes.find(r => !r.ok);
    return {
      ok: !failed,
      action,
      target,
      routes,
      ...(failed ? {
        error: {
          code: failed.code ?? 'proxy-unavailable',
          message: failed.error ?? `Proxy check failed for ${failed.target}.`,
        },
      } : {}),
    };
  }

  return {
    agentDirectory, checkHost, backendFor, verifyClaudeCliProxyIfConfigured, canAccessMember,
    queryContext, resolveTeamRootOwnerId, named, managedPath, memberChain, resolveMember, recheckMember, forgetBackend, rootOwnerIdForRecord,
    removeScopedDirectory, permittedRecords, targetCallerExtraForOwner, applyCallerDefaults, context,
    visibleRecords, ensureTargetBackend, withName, resolveManagedCliRoute, cliConfigForRecord,
    entryStatus, entryManageCliProxy,
  };
}
