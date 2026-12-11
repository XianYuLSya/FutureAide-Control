import { authorizeManagedTool, managedBindingFromEnv, verifyManagedCaller } from './managed-cli-policy.mjs';
import { normalizeQuestionIds } from './cli-question-selection.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createProfile, listProfiles, loadConfig, loadManagedRosterConfig, maintenanceConfigPath,
  resolveClaudeFallbackHomes, resolveCodexFallbackHomes, resolveHomePath, usesExplicitCodexHomes } from './config.mjs';
import { FALLBACK_PROXY_ENV_KEY, publicRouteSummary, resolveCliRoute, TARGET_ENV_KEYS } from './cli-proxy.mjs';
import { boundedOutput, cliLoginGuidance, errorResult, taskFailureError } from './control-errors.mjs';
import { terminalRound } from './scoped-projections.mjs';
import { CLI_TARGETS, CURRENT_CONTRACT, CURRENT_SURFACE, LEGACY_SURFACE, isWakeConversationId,
  parseInput, proxySchema, RETIRED_TOOLS, runSchema, taskKey } from './tool-contract.mjs';
import { lowerBackgroundProcessPriority } from './process-cage.mjs';

const { values, positionals } = parseArgs({
  args: import.meta.main ? process.argv.slice(2) : [],
  allowPositionals: true,
  options: {
    config: { type: 'string' }, profile: { type: 'string' }, workspace: { type: 'string' },
    'session-id': { type: 'string' }, 'codex-thread-id': { type: 'string' },
    query: { type: 'string' }, limit: { type: 'string' },
    'max-messages': { type: 'string' }, 'through-seq': { type: 'string' }, view: { type: 'string' },
    message: { type: 'string' }, 'message-file': { type: 'string' },
    'request-id': { type: 'string' }, mode: { type: 'string' }, background: { type: 'boolean' },
    'timeout-seconds': { type: 'string' }, timeout: { type: 'string' }, 'poll-interval-ms': { type: 'string' }, 'after-seq': { type: 'string' },
    conv: { type: 'string', short: 'c' }, conversation: { type: 'string' },
    keys: { type: 'string' }, names: { type: 'string' }, 'task-keys': { type: 'string' },
    'follow-chain': { type: 'boolean' }, 'task-key': { type: 'string' },
    raw: { type: 'boolean' }, reports: { type: 'boolean' },
    barrier: { type: 'string' }, after: { type: 'string' }, target: { type: 'string' }, proxy: { type: 'string' },
    event: { type: 'string' }, summary: { type: 'string' }, evidence: { type: 'string' },
    'agent-preset': { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
    effort: { type: 'string' }, workdir: { type: 'string' },
    'reasoning-effort': { type: 'string' }, 'tool-name': { type: 'string' }, 'no-activate': { type: 'boolean' },
    'host-profile-directory': { type: 'string' }, refresh: { type: 'boolean' }, rebind: { type: 'boolean' },
    'agent-id': { type: 'string' }, 'task-name': { type: 'string' },
    'project-workspace': { type: 'string' }, 'project-name': { type: 'string' },
    'peer-id': { type: 'string' }, kind: { type: 'string' }, label: { type: 'string' }, state: { type: 'string' },
    'from-peer-id': { type: 'string' }, 'to-peer-id': { type: 'string' }, 'exchange-id': { type: 'string' },
    'parent-exchange-id': { type: 'string' },
    'timeout-minutes': { type: 'string' },
    id: { type: 'string' }, through: { type: 'string' }, todo: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
    output: {type:'string'}, manifest: {type:'string'}, decisions: {type:'string'}, approval: {type:'string'}, ticket:{type:'string'}, 'original-id':{type:'string'},
    scopes: {type:'string'}, key: {type:'string'}, name: {type:'string'}, owner: {type:'string'}, from: {type:'string'},
    to: {type:'string'}, 'worktree-review': {type:'string'},
    parent: { type: 'string' }, 'reparent-to': { type: 'string' },
    'kill-tree': { type: 'boolean' }, 'keep-children': { type: 'string' },
    author: { type: 'string' }, urgent: { type: 'boolean' },
    lifetime: { type: 'string' }, worktree: { type: 'boolean' }, 'no-worktree': { type: 'boolean' },
    'base-sha': { type: 'string' }, 'discard-worktree': { type: 'boolean' },
    'question-id': { type: 'string', multiple: true },
    'codex-home': { type: 'string' },
    'claude-home': { type: 'string' },
  },
});

const managedBinding = managedBindingFromEnv();
const managed = process.env.FUTUREAIDE_MANAGED_CLI === '1'
  || Object.values(managedBinding).some(value => value !== undefined);
const deny = message => Object.assign(new Error(message), { code: 'permission-denied' });
const pathKey = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const invalid = message => Object.assign(new Error(message), { code: 'invalid-arguments' });
const retired = (code = 'legacy-surface-retired') => Object.assign(new Error('This legacy command has been retired.'), { code });
const retiredCommands = new Set(RETIRED_TOOLS.map(name => name.slice('futureaide_'.length).replaceAll('_', '-')));
const retiredTargetCommands = new Set(['spawn-agent', 'followup-agent', 'wait-agent', 'await-agent', 'cancel-agent', 'list-agents']);

const threadUuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const hostSources = ['codex-desktop', 'claude-desktop', 'antigravity'];
const ownerSelector = value => /^owner-/i.test(value);
const fullOwnerSelector = /^owner-[a-f\d]{32}$/i;
const reservedSelector = value => /^managed-cli:/i.test(value);
const waitStates = new Set(['creating', 'running', 'awaiting_input', 'awaiting_report', 'reconnecting', 'delivery_pending', 'cleaning']);

function hostSelectors() {
  const [owner, conv, conversation, environment] =
    [values.owner, values.conv, values.conversation, process.env.ANTIGRAVITY_CONVERSATION_ID]
      .map(value => value?.trim() ?? '');
  if ([owner, conv, conversation, environment].some(reservedSelector)) {
    throw deny('Managed callers must supply their active dispatch binding.');
  }
  return { owner, conversation: conv || conversation || environment };
}

function hostIdentity(store, { TRUSTED_CALLER, ownerIdForSource }, workspace) {
  const nativeExtra = (source, id, workspace) => source === 'codex-desktop'
    ? { _meta: { threadId: id } }
    : { [TRUSTED_CALLER]: source === 'antigravity'
      ? { source, conversationId: id, workspace }
      : { source, nativeSessionId: id, workspace } };
  const registered = ownerId => {
    const owner = store.owner(ownerId);
    if (!owner) return undefined;
    const { source, threadId, nativeSessionId, conversationId, hostSessionId } = owner;
    const sameId = (left, right) => typeof left === 'string' && typeof right === 'string'
      && left.toLowerCase() === right.toLowerCase();
    const ids = [
      typeof threadId === 'string' && threadUuid.test(threadId) && threadId === threadId.toLowerCase()
        ? threadId : undefined,
      hostSessionId == null || sameId(hostSessionId, nativeSessionId) ? nativeSessionId : undefined,
      conversationId == null || nativeSessionId == null || sameId(conversationId, nativeSessionId)
        ? conversationId ?? nativeSessionId : undefined,
    ];
    const matches = hostSources.flatMap((candidate, index) => {
      const id = ids[index];
      if ((source != null && source !== candidate) || typeof id !== 'string' || !id
          || id !== id.trim() || reservedSelector(id) || ownerIdForSource(candidate, id) !== ownerId) return [];
      return [{ source: candidate, id }];
    });
    if (owner.ownerId !== ownerId || matches.length !== 1) throw deny('The selected owner has no verified host identity.');
    const { source: verifiedSource, id } = matches[0];
    // A registered Antigravity caller uses the saved project even if the CLI
    // is in a different workspace or the legacy owner has no workspace yet.
    return { ownerId, id, source: verifiedSource, extra: nativeExtra(verifiedSource, id, verifiedSource === 'antigravity' ? '' : owner.workspace) };
  };
  const byOwner = id => {
    const match = registered(id);
    if (!match) throw deny('The selected owner is not registered in this roster.');
    return match;
  };
  const byConversation = (id, sources = hostSources) => {
    const matches = sources.flatMap(source => {
      if (source === 'codex-desktop' && !threadUuid.test(id)) return [];
      const match = registered(ownerIdForSource(source, id));
      return match ? [match] : [];
    });
    if (matches.length > 1) throw deny('The conversation matches multiple hosts. Select the registered owner ID.');
    return matches[0];
  };
  return { byOwner, byConversation, registered, antigravityExtra: id => nativeExtra('antigravity', id, workspace) };
}

async function readHostSelector(config, identities, workspace, selector, { antigravityOnly = false, requireNative = false, wait = false } = {}) {
  const filename = path.join(config.stateDirectory, 'roster.sqlite');
  let exists = true;
  try { await lstat(filename); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    exists = false;
  }
  const db = exists ? new DatabaseSync(filename, { readOnly: true }) : undefined;
  try {
    const hasOwners = db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='owners'").get();
    const readOwner = hasOwners ? db.prepare('SELECT body FROM owners WHERE id=?') : undefined;
    const identity = hostIdentity({ owner(id) {
      const row = readOwner?.get(id);
      return row && JSON.parse(row.body);
    } }, identities, workspace);
    if (wait) {
      const unique = matches => {
        const owners = [...new Map(matches.filter(Boolean).map(match => [match.ownerId, match])).values()];
        if (owners.length > 1) throw deny('Several conversations match. Use -c with a unique conversation or owner ID.');
        return owners[0];
      };
      if (selector && (!isWakeConversationId(selector) || reservedSelector(selector))) throw deny('Invalid wait conversation.');
      if (selector && fullOwnerSelector.test(selector)) return identity.byOwner(selector.toLowerCase());
      if (selector) {
        // Full native IDs keep their original lookup and validation.
        const exact = identity.byConversation(selector);
        if (exact) return exact;
      } else {
        const agy = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
        const codex = process.env.CODEX_THREAD_ID?.trim();
        if ((agy && (!isWakeConversationId(agy) || reservedSelector(agy))) || (codex && !threadUuid.test(codex))) {
          throw deny('Invalid host conversation environment.');
        }
        const fromEnv = unique([
          agy && identity.byConversation(agy, ['antigravity']),
          codex && identity.byConversation(codex, ['codex-desktop']),
        ]);
        if (fromEnv) return fromEnv;
      }
      const owners = hasOwners ? db.prepare('SELECT id, body FROM owners').all() : [];
      if (selector) {
        const prefix = selector.toLowerCase().replace(/^owner-/, '');
        if ((prefix.match(/[\p{L}\p{N}_]/gu) ?? []).length >= 8) {
          const matches = [];
          for (const { id, body } of owners) {
            const owner = JSON.parse(body);
            if (id.slice(6).startsWith(prefix) || (!ownerSelector(selector)
                && [owner.threadId, owner.nativeSessionId, owner.conversationId]
                  .some(native => native?.toLowerCase().startsWith(prefix)))) {
              matches.push(identity.registered(id));
            }
          }
          const match = unique(matches);
          if (match) return match;
        }
        if (ownerSelector(selector)) throw deny('Select a registered owner with at least eight prefix characters.');
        return undefined;
      }
      const tables = new Set(db?.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
      const agents = tables.has('agents') ? db.prepare('SELECT body FROM agents WHERE owner=?') : undefined;
      const agentById = agents ? db.prepare('SELECT body FROM agents WHERE id=?') : undefined;
      const pending = agents && tables.has('submissions') ? db.prepare(`
        SELECT 1 FROM submissions AS s WHERE s.owner=?
          AND (s.state='pending' OR json_extract(s.delivery,'$.state') IN ('pending','pull_ready'))
          AND ((s.kind='report' AND s.final=1) OR (s.kind='ask' AND EXISTS (
            SELECT 1 FROM agents AS a WHERE a.id=s.agent AND a.owner=s.owner
              AND json_extract(a.body,'$.task.taskId')=s.task AND coalesce(json_extract(a.body,'$.closed'),0)=0
              AND coalesce(json_extract(a.body,'$.task.cancelRequested'),0)=0
              AND json_extract(a.body,'$.task.failure') IS NULL
              AND coalesce(json_extract(a.body,'$.state'),'') NOT IN ('completed','failed','cancelled','cleanup_failed')
              AND coalesce(json_extract(a.body,'$.task.state'),'') NOT IN ('completed','failed','cancelled')
          ))) LIMIT 1`) : undefined;
      const tracksFailureClaims = tables.has('task_keys') && db.prepare(
        "SELECT 1 FROM pragma_table_info('task_keys') WHERE name='waitFailureClaimed'",
      ).get();
      // Older rosters have task keys but no record of a failure claim.
      const unclaimedFailure = tables.has('task_keys') ? db.prepare(`
        SELECT 1 FROM task_keys AS k WHERE k.owner=? AND k.agent=? AND k.task=?
          AND (k.expiresAt IS NULL OR k.expiresAt>?) ${tracksFailureClaims ? `
          AND NOT EXISTS (SELECT 1 FROM task_keys WHERE owner=k.owner AND agent=k.agent AND task=k.task AND waitFailureClaimed=1)` : ''}
        LIMIT 1`) : undefined;
      const rootOf = record => {
        const seen = new Set();
        while (record.parentAgentId && !seen.has(record.agentId)) {
          seen.add(record.agentId);
          const parent = agentById.get(record.parentAgentId);
          if (!parent) break;
          record = JSON.parse(parent.body);
        }
        return record.ownerId;
      };
      const directory = pathKey(await realpath(workspace));
      const now = new Date().toISOString();
      const candidates = [];
      for (const { id, body } of owners) {
        const owner = JSON.parse(body);
        if (!owner.workspace || (owner.source != null && !hostSources.includes(owner.source))) continue;
        const resolved = await realpath(owner.workspace).catch(() => path.resolve(owner.workspace));
        if (pathKey(resolved) !== directory) continue;
        if (pending?.get(id) || agents?.all(id).some(({ body }) => {
          const agent = JSON.parse(body);
          if (agent.closed && agent.state !== 'cleanup_failed') return false;
          const state = agent.state === 'cleanup_failed' ? 'failed' : terminalRound(agent);
          return state === 'failed'
            ? agent.ownerId === id && agent.task?.taskId
              && unclaimedFailure?.get(agent.ownerId, agent.agentId, agent.task.taskId, now) && rootOf(agent) === id
            : waitStates.has(agent.state);
        })) candidates.push(identity.registered(id));
      }
      return unique(candidates);
    }
    const selected = ownerSelector(selector) ? identity.byOwner(selector)
      : identity.byConversation(selector, antigravityOnly ? ['antigravity'] : undefined);
    if (!selected && requireNative) throw deny('An urgent CLI board post requires the current team conversation.');
    return selected ?? { extra: identity.antigravityExtra(selector) };
  } finally { db?.close(); }
}

function waitSelectors(raw, { json = false } = {}) {
  if (raw === undefined) return undefined;
  let values;
  try { values = json && raw.trimStart().startsWith('[') ? JSON.parse(raw) : raw.split(',').map(value => value.trim()); }
  catch { throw invalid('Wait names must be a comma-separated list or a JSON string array.'); }
  if (!Array.isArray(values) || !values.length || values.length > 50
      || values.some(value => typeof value !== 'string' || !value.trim()) || new Set(values).size !== values.length) {
    throw invalid('Wait selectors must be nonempty, unique strings, with at most 50 values.');
  }
  return values;
}

async function loadScopedCliConfig({ wait = false } = {}) {
  if (!managed) return loadConfig(values.config, values.profile);
  const roster = process.env.FUTUREAIDE_ROSTER_PATH;
  if (!roster || !path.isAbsolute(roster) || path.basename(roster).toLowerCase() !== 'roster.sqlite') {
    throw deny('The managed caller is missing its bound roster.');
  }
  try {
    const config = await loadManagedRosterConfig(process.env.FUTUREAIDE_CONFIG, roster);
    const expected = path.join(config.stateDirectory, 'roster.sqlite');
    const info = pathKey(roster) === pathKey(expected) && await lstat(expected);
    if (!info?.isFile() || pathKey(await realpath(expected)) !== pathKey(expected)) throw deny('Invalid roster path.');
    // Authenticate before the writable roster can create tables or run migrations.
    const db = new DatabaseSync(expected, { readOnly: true });
    try {
      const caller = verifyManagedCaller({
        get(id) {
          const row = db.prepare('SELECT body FROM agents WHERE id=?').get(id);
          return row && JSON.parse(row.body);
        },
        submissions(agentId, taskId) {
          return db.prepare("SELECT kind, final FROM submissions WHERE agent=? AND task=? AND kind='report' AND final=1")
            .all(agentId, taskId);
        },
      }, managedBinding);
      if (wait && [values.conv, values.conversation]
          .some(value => value !== undefined && value.trim() !== caller.ownerId)) {
        throw deny('The wait conversation does not match the active dispatch.');
      }
    } finally { db.close(); }
    const { antigravityCallerTokenFile: _desktopToken, ...childConfig } = config;
    return { ...childConfig, workspace: managedBinding.workspace ?? config.workspace };
  } catch {
    throw deny('The managed caller has no active dispatch in its configured roster.');
  }
}

async function loginHomePath(home) {
  try { return await realpath(home); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return path.resolve(home);
  }
}

async function matchLoginHome(homes, selector, field, name) {
  if (!selector.trim()) throw invalid(`--${name.toLowerCase()}-home requires a path or configuration label.`);
  const labeled = path.isAbsolute(selector) ? [] : homes.filter(home => home.label === selector);
  if (labeled.length > 1) throw invalid(`The ${name} Home label matches multiple accounts. Select a path.`);
  const requested = await loginHomePath(resolveHomePath(selector));
  const selected = homes.find(home => pathKey(home[field]) === pathKey(requested));
  if (selected && labeled[0] && selected !== labeled[0]) {
    throw invalid(`The ${name} Home path and label match different accounts. Select an absolute path.`);
  }
  return { home: selected ?? labeled[0], viaLabel: !selected && labeled.length === 1, requested };
}

async function selectCodexLoginHome(config, env, selector, getPoolDefault) {
  const directory = config.configFile ? path.dirname(config.configFile) : process.cwd();
  const entries = resolveCodexFallbackHomes(config, env, directory);
  const canonical = await Promise.all((entries ?? []).map(async home => ({
    ...home, codexHome: await loginHomePath(home.codexHome),
  })));
  const configured = new Map();
  for (const home of canonical) {
    const key = pathKey(home.codexHome);
    if (!configured.has(key)) configured.set(key, home);
  }
  const homes = [...configured.values()].filter(home => home.enabled !== false);
  const explicit = usesExplicitCodexHomes(config, env);
  if (explicit && !homes.length) {
    throw Object.assign(new Error('No enabled Codex Home is available.'), { code: 'codex-cli-no-enabled-home' });
  }
  if (selector !== undefined) {
    const { home, viaLabel, requested } = await matchLoginHome(homes, selector, 'codexHome', 'Codex');
    if (viaLabel && !explicit && entries !== undefined && pathKey(requested) === pathKey(await getPoolDefault())) {
      throw invalid('The Codex Home path and label match different accounts. Select an absolute path.');
    }
    if (home) return home;
    if (!explicit) return { requestedDefault: requested, usePoolDefault: entries !== undefined };
    throw invalid('--codex-home must match an enabled Codex Home in the configuration.');
  }
  if (explicit && homes.length === 1) return homes[0];
  if (homes.length) {
    throw Object.assign(new Error('Choose the Codex account with --codex-home <path|label>.'),
      { code: 'codex-cli-login-home-required' });
  }
  if (entries !== undefined) return { usePoolDefault: true };
}

async function selectClaudeLoginHome(config, env, selector) {
  const { claudeHomeEntries } = await import('./claude-homes.mjs');
  const directory = config.configFile ? path.dirname(config.configFile) : process.cwd();
  const homes = await claudeHomeEntries(config, env, directory);
  if (!homes.length) throw Object.assign(new Error('No enabled Claude Home is available.'), { code: 'claude-cli-no-enabled-home' });
  let selected;
  if (selector !== undefined) {
    const { home } = await matchLoginHome(homes, selector, 'claudeConfigDir', 'Claude');
    if (!home) throw invalid('--claude-home must match an enabled Claude Home in the configuration.');
    selected = home;
  } else {
    if (homes.length > 1) throw Object.assign(new Error('Choose the Claude account with --claude-home <path|label>.'),
      { code: 'claude-cli-login-home-required' });
    selected = homes[0];
  }
  // An implicit default must keep Claude's native Keychain service name.
  if (!config.claudeConfigDir && resolveClaudeFallbackHomes(config, env, directory) === undefined) return undefined;
  return selected;
}

export async function loginWithCliRoute({ target, args = [], configFile, profile, codexHome, claudeHome }, {
  env = process.env, load = loadConfig, findCli, spawnChild = spawn, checkProxy, write = console.error,
} = {}) {
  const name = target?.endsWith('-cli') ? target : target + '-cli';
  if (!CLI_TARGETS.includes(name)) throw invalid('Usage: futureaide auth login <claude-cli|codex-cli|agy-cli> [-- CLI_ARGS]');
  if (name === 'agy-cli') throw Object.assign(new Error(cliLoginGuidance(name)), { code: 'agy-cli-login-unsupported' });
  const claude = name === 'claude-cli';
  if (claude && codexHome !== undefined) throw invalid('--codex-home applies to Codex login.');
  if (!claude && claudeHome !== undefined) throw invalid('--claude-home applies to Claude login.');

  const config = await load(configFile, profile);
  const { codexLaunchEnvironment, findCodexCli, normalizeCliSpec, resolveCodexHome } = await import('./codex-cli-runner.mjs');
  const routeOptions = { target: name, config, env,
    ...(checkProxy ? { checkProxy } : {}) };
  const getSharedRoute = () => resolveCliRoute(routeOptions);
  const getPoolDefault = async () => loginHomePath(path.resolve(config.workspace ?? process.cwd(),
    resolveCodexHome({ env })));
  const home = claude ? await selectClaudeLoginHome(config, env, claudeHome)
    : await selectCodexLoginHome(config, env, codexHome, getPoolDefault);
  const proxy = home?.proxy ?? home?.proxyPort;
  const getLoginRoute = () => proxy === undefined ? getSharedRoute() : resolveCliRoute({
    ...routeOptions,
    config: { ...config, cliRoutes: { ...config.cliRoutes, [name]: proxy } },
    env: Object.fromEntries(Object.entries(env).filter(([key]) =>
      !TARGET_ENV_KEYS[name].includes(key.toUpperCase()) && key.toUpperCase() !== FALLBACK_PROXY_ENV_KEY)),
  });
  const requireLoginRoute = async () => {
    const route = await getLoginRoute();
    if (!route.ok) throw Object.assign(new Error(route.error), { code: route.code });
    const direct = route.mode === 'direct' && !route.implicitDirect;
    if (route.mode !== 'proxy' && !direct) {
      throw Object.assign(new Error(`No bound proxy was found for ${name}. Configure cliRoutes.${name} before signing in.`),
        { code: 'proxy-required' });
    }
    return route;
  };
  await requireLoginRoute();
  const locate = findCli ?? (claude ? (await import('./claude-cli-locator.mjs')).findClaudeCli : findCodexCli);
  const claudeLaunchEnvironment = claude ? (await import('./claude-cli-runner.mjs')).claudeLaunchEnvironment : undefined;
  const cli = normalizeCliSpec(await locate({ explicit: claude ? config.claudeCliPath : config.codexCliPath, env }));
  if (!cli) throw Object.assign(new Error('The ' + name + ' executable was not found.'), { code: name + '-not-found' });

  const route = await requireLoginRoute();
  const boundHome = home?.codexHome ?? (home?.usePoolDefault ? resolveCodexHome({ env }) : undefined);
  const childEnv = claude ? claudeLaunchEnvironment(env, route, home?.claudeConfigDir) : codexLaunchEnvironment({
    workspace: config.workspace, route, codexHome: boundHome,
  }, env);
  if (home?.requestedDefault && pathKey(home.requestedDefault) !== pathKey(await loginHomePath(childEnv.CODEX_HOME))) {
    throw invalid('--codex-home must match the default Codex Home or an enabled Codex Home in the configuration.');
  }

  const summary = publicRouteSummary(route);
  write(name + ' route ' + (summary.proxy ?? summary.mode)
    + '. If browser OAuth opens, complete it in the isolated browser for this account.');
  const loginArgs = claude ? ['auth', 'login'] : ['login'];
  const [code] = await once(spawnChild(cli.command, [...cli.prefixArgs, ...loginArgs, ...args],
    { env: childEnv, stdio: 'inherit' }), 'exit');
  return code ?? 1;
}

const usage = `fac <team|board|wait|proxy|auth|models|profiles|profile-create|codex-status|cleanup>
  team run NAME --message TEXT [--target ${CLI_TARGETS.join('|')}] [--model ID] [--effort LEVEL]
    [--workdir DIRECTORY] [--worktree [--base-sha SHA] | --no-worktree]
  team answer NAME --message TEXT [--question-id ID ...]
  team stop NAME
  team delete NAME [--discard-worktree]
  team merge NAME --task-key KEY
  team <adopt|resume> [NAME] [--parent NAME]
  team <kick|reparent|strays|sweep> [NAME] [--parent NAME] [--kill-tree]
  board <post|read> [TEXT] [--conv ID|--owner OWNER-ID] [--author NAME] [--limit 50] [--after-seq 0]
  board post TEXT --urgent --conv ID
  wait [-c ID] [--task-keys K1,K2 [--follow-chain] | --names N1,N2] [--barrier any|all] [--timeout SECONDS] [--reports | --raw] [--after CURSOR]
  proxy status [codex-cli|claude-cli|agy-cli|all]
  proxy bind <codex-cli|claude-cli|agy-cli|all> <port|url|direct>
  auth login <claude-cli|codex-cli|agy-cli> [--claude-home PATH|LABEL | --codex-home PATH|LABEL] [-- CLI_ARGS]  （别名：claude、codex、agy）
    agy 可在 Antigravity 中登录。
  models
  models set <codex-cli|claude-cli|agy-cli> m1,m2
  models reset [codex-cli|claude-cli|agy-cli]
  profiles [--profile NAME]
  profile-create --profile NAME --workspace ABSOLUTE_PATH [--session-id ID] [--codex-thread-id ID]
  cleanup preview|approve|apply|archive|restore|revoke|vacuum|enable|disable|status
  cleanup cutover seal|status|start|open
  feedback-pending
  feedback-organize --id ID --through N --todo KEY --message-file FILE
  feedback-todos
  --config PATH             可选的本地配置文件
写入结果不明确时，命令不会自动重试。`;

if (import.meta.main && (values.help || !positionals.length)) {
  console.log(usage);
} else if (import.meta.main) {
  try {
    const command = positionals[0];
    if (command !== 'auth' && values['codex-home'] !== undefined) throw invalid('--codex-home applies to Codex login.');
    if (command !== 'auth' && values['claude-home'] !== undefined) throw invalid('--claude-home applies to Claude login.');
    if (managed && (command === 'cleanup' || command.startsWith('feedback-')
        || ['profiles', 'profile-create', 'codex-status', 'auth'].includes(command))) {
      throw deny('Host maintenance requires the owner.');
    }
    if (retiredTargetCommands.has(command)) throw retired('target-retired');
    if ((retiredCommands.has(command) && !['models', 'profiles', 'profile-create'].includes(command))
        || ['status', 'notify', 'await-exchange', 'await-inbox', 'desktop-config', 'desktop-host-install', 'host-install', 'host-status'].includes(command)) {
      throw retired();
    }
    if (command === 'wait' && (values['request-id'] !== undefined || values['session-id'] !== undefined)) throw retired('target-retired');
    if (managed && (values.owner || values.profile || values.workspace)) {
      throw deny('Managed callers are bound to their active dispatch and workspace.');
    }
    const feedback = command.startsWith('feedback-') ? await import('./feedback-inbox.mjs') : null;
    values.config = await maintenanceConfigPath(values.config || process.env.FUTUREAIDE_CONFIG, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
      .catch(error => {
        if (!['models', 'auth'].includes(command) || !error.message.startsWith('Installed runtime configuration not found.')) throw error;
      });
    const number = name => {
      if (values[name] === undefined) return undefined;
      const value = Number(values[name]);
      if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer.`);
      return value;
    };
    let result;
    const messageText = () => values['message-file'] ? readFile(values['message-file'], 'utf8') : values.message;
    switch (command) {
      case 'models': {
        if (managed && positionals[1] !== undefined) throw deny('Changing model settings requires the owner.');
        const { MODEL_TARGETS, modelsCommand } = await import('./visible-models.mjs');
        const config = await loadConfig(values.config, values.profile);
        result = await modelsCommand(config, positionals.slice(1));
        if (positionals.length === 1) {
          const { readStatusModels, resolveBackend } = await import('./agent-backend.mjs');
          const effective = await Promise.all(MODEL_TARGETS.map(async target => {
            if (Object.hasOwn(result.models, target)) return [target, result.models[target]];
            const catalog = await readStatusModels(async () => {
              const backend = await resolveBackend({ target, workspace: config.workspace }, { target, config });
              return backend.models();
            });
            return [target, catalog.models];
          }));
          result.effectiveModels = Object.fromEntries(effective);
        }
        break;
      }
      case 'feedback-pending':
        result = feedback.pendingFeedback((await loadConfig(values.config)).configFile);
        break;
      case 'feedback-organize':
        result = feedback.organizeFeedback((await loadConfig(values.config)).configFile, {
          id: values.id, through: number('through'), todo: values.todo,
          message: values['message-file'] ? await readFile(values['message-file'], 'utf8') : undefined,
        });
        break;
      case 'feedback-todos':
        result = feedback.feedbackTodos((await loadConfig(values.config)).configFile);
        break;
      case 'cleanup': {
        if (positionals[1] !== 'cutover') {
          result = await (await import('./cleanup-command.mjs')).cleanupCommand(positionals[1], values);
          break;
        }
        const [{ runMonitorHandover }, { RosterStore }] = await Promise.all([
          import('./monitor-handover.mjs'), import('./roster-store.mjs'),
        ]);
        const config = await loadConfig(values.config, values.profile);
        const store = new RosterStore(path.join(config.stateDirectory, 'roster.sqlite'));
        try { result = await runMonitorHandover(config, store, positionals[2]); }
        finally { store.close(); }
        break;
      }
      case 'profiles': result = await listProfiles(values.config, values.profile); break;
      case 'profile-create': result = await createProfile({ profile: values.profile, workspace: values.workspace, futureaideSessionId: values['session-id'], codexThreadId: values['codex-thread-id'] }, values.config); break;
      case 'wait': {
        lowerBackgroundProcessPriority({ cachedOnly: true });
        if (values.owner !== undefined) throw invalid('Use -c to select the wait owner.');
        if (values.conv !== undefined && values.conversation !== undefined
            && values.conv.trim() !== values.conversation.trim()) throw deny('Conflicting wait conversations.');
        const convId = (values.conv ?? values.conversation)?.trim();
        if (convId === '') throw invalid('Wait conversation must be nonempty.');
        const [{ createScopedAgents }, identities] = await Promise.all([
          import('./scoped-agents.mjs'),
          import('./calling-context.mjs'),
        ]);
        const { TRUSTED_CALLER } = identities;
        const config = await loadScopedCliConfig({ wait: true });
        const names = waitSelectors(values.names, { json: true });
        const legacyKeys = values.keys !== undefined;
        const rawKeys = values.keys ?? values['task-keys'];
        const taskKeys = waitSelectors(rawKeys);
        const followChain = values['follow-chain'] === true && Boolean(taskKeys);
        if ((names && taskKeys) || (legacyKeys && values['task-keys'] !== undefined)
            || (values['follow-chain'] && values['task-keys'] === undefined)) {
          throw invalid('Select names or keys. Use --task-keys with --follow-chain.');
        }
        if (values.reports && (values.raw || legacyKeys || followChain)) {
          throw invalid('--reports requires a compact wait without --keys or --follow-chain.');
        }
        const effectiveBarrier = values.barrier ?? ((names?.length ?? taskKeys?.length) === 1 ? 'any' : 'all');
        if (!['any', 'all'].includes(effectiveBarrier)) throw invalid('Wait barrier must be any or all.');
        const timeoutSec = values.timeout !== undefined ? number('timeout') : number('timeout-seconds');
        const host = managed ? undefined : await readHostSelector(config, identities, values.workspace || config.workspace, convId, { wait: true });
        if (!managed && !host) {
          if (taskKeys || names) throw Object.assign(new Error('Task receipt is unavailable for this owner.'), {
            code: 'task-receipt-unavailable',
          });
          result = values.raw ? { items: [], timedOut: false } : { done: true, results: [], timedOut: false };
          break;
        }
        const scoped = createScopedAgents(config);
        const keepAlive = setInterval(() => {}, 30000);
        let monitorSelfHeal;
        try {
          const verifiedCaller = managed ? verifyManagedCaller(scoped.store, managedBinding) : undefined;
          if (verifiedCaller && [values.conv, values.conversation]
            .some(value => value !== undefined && value.trim() !== verifiedCaller.ownerId)) {
            throw deny('The wait conversation does not match the active dispatch.');
          }
          // --keys uses the same per-task receipts and cursor in compact and raw output.
          const contract = legacyKeys ? {} : { contract: CURRENT_CONTRACT };
          const callerExtra = { ...(verifiedCaller
            ? { [TRUSTED_CALLER]: authorizeManagedTool(scoped.store, verifiedCaller,
              legacyKeys ? 'futureaide_wait_agents' : 'fac_wait', { names, taskKeys }, contract) }
            : host.extra), ...contract };
          const canSelfHealMonitor = () => {
            if (config.antigravityColdStartMonitor === false) return false;
            return Boolean(scoped.store.lease?.('idle-monitor')) || scoped.store.hasMonitorSelfHealWork();
          };
          if (!managed && timeoutSec !== 0 && canSelfHealMonitor()) {
            await scoped.ensureIdleMonitor?.().catch(() => {});
            monitorSelfHeal = setInterval(() => {
              if (canSelfHealMonitor()) void scoped.ensureIdleMonitor?.().catch(() => {});
            }, 15000);
            monitorSelfHeal.unref?.();
          }
          const waitOptions = {
            ...(names?.length ? { names } : {}),
            ...(taskKeys?.length ? { taskKeys } : {}),
            ...(values.after ? { after: values.after } : {}),
            barrier: effectiveBarrier,
            timeoutSeconds: timeoutSec,
            allowExtendedTimeout: true,
            legacyKeys,
            ...(values.raw ? { raw: true } : {}),
            ...(values.reports ? { includeReports: true } : {}),
            ...(names || followChain ? { surface: CURRENT_SURFACE, followChain } : {}),
          };
          const deadline = timeoutSec === undefined ? undefined : Date.now() + timeoutSec * 1000;
          let rawWait;
          while (true) {
            rawWait = await scoped.wait(waitOptions, callerExtra, host?.ownerId);
            const { events, items, nextCursor } = rawWait;
            if (values.reports || waitOptions.timeoutSeconds === 0 || rawWait.timedOut || rawWait.error || rawWait.settled
                || rawWait.notListed?.length || rawWait.parentAnswers?.length || !events?.length
                || events.some(event => event?.type !== 'report' || event.final === true || event.advance === false)
                || !items?.some(item => waitStates.has(item.state) || item.state === 'queued')
                || items.some(item => item.questions?.length)) break;
            // Compact waits omit the cursor. Their acknowledged progress is consumed by the pull.
            if (nextCursor ? nextCursor === waitOptions.after : events.some(event => event.delivery !== 'delivered')) break;
            waitOptions.after = nextCursor ?? waitOptions.after;
            if (deadline !== undefined) waitOptions.timeoutSeconds = Math.max(0, (deadline - Date.now()) / 1000);
          }
          const recheckReclaimed = values.raw && values['task-keys'] !== undefined
            ? (await import('./scoped-wait.mjs')).recheckRawWaitReclamation(scoped.store, rawWait.events) : undefined;
          await scoped.flushSettlements();
          recheckReclaimed?.();
          if (values.raw) {
            result = rawWait;
          } else {
            const events = (Array.isArray(rawWait.events) ? rawWait.events : []).map(event => event?.type === 'failed'
              ? { name: event.name, type: event.type, taskKey: event.taskKey, error: event.error ?? taskFailureError(event.reason) }
              : event);
            const failedEvents = events.filter(event => event?.type === 'failed');
            const questions = [];
            const results = [];
            const pendingRelease = evt => evt?.pendingRelease === true || evt?.advance === false;
            const pendingKeys = new Set(events.filter(pendingRelease).map(evt => evt.taskKey));
            const finalReportKeys = new Set(events.filter(evt => evt?.taskKey && (['final', 'delivered'].includes(evt.type)
              || (evt.type === 'report' && evt.final === true))).map(evt => evt.taskKey));
            for (const evt of events) {
              if (!evt) continue;
              if (pendingRelease(evt)) {
                results.push({
                  ...(evt.name ? { name: evt.name } : {}),
                  ...(evt.taskKey ? { taskKey: evt.taskKey } : {}),
                  state: 'delivery_pending',
                });
              } else if (evt.type === 'completed' && (pendingKeys.has(evt.taskKey) || finalReportKeys.has(evt.taskKey))) {
                continue;
              } else if (evt.type === 'question') {
                questions.push({
                  ...(evt.name ? { name: evt.name } : {}),
                  ...(evt.taskKey ? { taskKey: evt.taskKey } : {}),
                  message: evt.message ?? '',
                  ...((evt.questionId ?? evt.question_id ?? evt.submissionId) ? { questionId: evt.questionId ?? evt.question_id ?? evt.submissionId } : {}),
                  ...(evt.question_id ? { question_id: evt.question_id } : {}),
                });
              } else if (['final', 'delivered', 'completed'].includes(evt.type) || evt.type === 'report') {
                const final = evt.final === true || ['final', 'delivered', 'completed'].includes(evt.type);
                const showDelivery = final && evt.delivery
                  && (evt.type === 'delivered' || evt.reclaimed === true || evt.delivery !== 'delivered');
                results.push({
                  ...(evt.name ? { name: evt.name } : {}),
                  ...(evt.taskKey ? { taskKey: evt.taskKey } : {}),
                  type: evt.type,
                  final,
                  ...(typeof evt.message === 'string' ? { message: evt.message } : {}),
                  ...(evt.reportFile ? { reportFile: evt.reportFile } : {}),
                  ...(evt.submissionRef ? { submissionRef: evt.submissionRef } : {}),
                  ...(showDelivery ? { delivery: evt.delivery } : {}),
                  ...(evt.reclaimed === true ? { reclaimed: true } : {}),
                  ...(evt.reason ? { reason: evt.reason } : {}),
                });
              } else if (evt.type === 'failed') {
                const { error, ...failure } = evt;
                results.push({ ...failure, final: true, reason: error });
              } else if (evt.type === 'cancelled') {
                results.push({
                  ...(evt.name ? { name: evt.name } : {}),
                  ...(evt.taskKey ? { taskKey: evt.taskKey } : {}),
                  type: evt.type,
                  final: true,
                  ...(evt.reason ? { reason: evt.reason } : {}),
                  ...(evt.error ?? evt.reason ? { error: evt.error ?? evt.reason } : {}),
                });
              }
            }
            if (!questions.length) {
              for (const item of rawWait.items ?? []) {
                for (const q of item.questions ?? []) {
                  if (q?.message) {
                    questions.push({
                      name: item.name,
                      message: q.message,
                      ...(q.id ? { questionId: q.id } : {}),
                    });
                  }
                }
              }
            }
            if (!results.length && !questions.length) {
              for (const item of rawWait.items ?? []) {
                results.push({
                  name: item.name,
                  state: item.state,
                  ...(item.state === 'running' && item.activity ? { activity: item.activity } : {}),
                  ...(item.stalled ? { stalled: true } : {}),
                  ...(item.error ? { error: item.error } : {}),
                });
              }
            }
            const timedOut = rawWait.timedOut === true;
            const notListed = Array.isArray(rawWait.notListed) && rawWait.notListed.length ? rawWait.notListed : undefined;
            const anyStillRunning = (rawWait.items ?? []).some(item => item.state === 'running')
              && !results.some(r => r.final === true) && !events.length;
            const allResultsFinal = results.length > 0 && (rawWait.settled === true || results.every(r => r.final === true));
            const receiptProgress = rawWait.settled !== true
              && events.some(event => event?.type === 'report' && event.final !== true)
              && !events.some(event => ['failed', 'cancelled'].includes(event?.type));
            const noTargets = !names && !taskKeys && !results.length && !events.length && !rawWait.parentAnswers?.length;
            const done = !timedOut && questions.length === 0 && !notListed && !anyStillRunning && pendingKeys.size === 0
              && !receiptProgress
              && (noTargets || allResultsFinal || (effectiveBarrier === 'all' && rawWait.reason === 'event'));
            const legacyVerboseFlags = !values.reports && Boolean((values.conversation || values['task-keys']) && !values.conv && !values.keys);
            result = {
              done,
              results,
              ...(questions.length ? { questions } : {}),
              ...(notListed ? { notListed } : {}),
              timedOut,
              ...(rawWait.error ? { error: rawWait.error } : {}),
              ...(rawWait.parentAnswers?.length ? { parentAnswers: rawWait.parentAnswers } : {}),
              ...(legacyVerboseFlags ? {
                reason: rawWait.reason,
                events,
              } : failedEvents.length ? { events: failedEvents } : {}),
            };
          }
        } finally {
          clearInterval(monitorSelfHeal);
          clearInterval(keepAlive);
          scoped.close();
        }
        break;
      }
      case 'auth': {
        const separator = process.argv.indexOf('--', 2);
        const args = separator < 0 ? [] : process.argv.slice(separator + 1);
        const [action, target] = positionals.slice(1, positionals.length - args.length);
        if (action !== 'login' || !target || positionals.length !== 3 + args.length) {
          throw invalid('Usage: futureaide auth login <claude-cli|codex-cli|agy-cli> [-- CLI_ARGS]');
        }
        process.exitCode = await loginWithCliRoute({
          target, args, configFile: values.config, profile: values.profile, codexHome: values['codex-home'],
          claudeHome: values['claude-home'],
        });
        result = { ok: process.exitCode === 0 };
        break;
      }
      case 'proxy': {
        const { createScopedAgents } = await import('./scoped-agents.mjs');
        const config = await loadScopedCliConfig();
        const scoped = createScopedAgents(config);
        try {
          const action = positionals[1] ?? 'status';
          const target = values.target ?? positionals[2] ?? (action === 'status' ? 'all' : undefined);
          const proxy = values.proxy ?? positionals[3];
          if (!target || positionals.length > 4) throw invalid('Use proxy status [target] or proxy bind <target> <value>.');
          const args = parseInput(proxySchema, { action, target, ...(proxy === undefined ? {} : { proxy }) });
          if (managed) authorizeManagedTool(scoped.store, verifyManagedCaller(scoped.store, managedBinding), 'futureaide_cli_proxy',
            args);
          if (action === 'bind') scoped.store.assertIntakeOpen?.();
          result = await scoped.manageCliProxy(args);
        } finally {
          scoped.close();
        }
        break;
      }
      case 'board-post':
      case 'team':
      case 'board': {
        const selectors = managed ? undefined : hostSelectors();
        const [{ createScopedAgents }, identities] = await Promise.all([
          import('./scoped-agents.mjs'),
          import('./calling-context.mjs'),
        ]);
        const { TRUSTED_CALLER } = identities;
        const config = await loadScopedCliConfig();
        const ws = path.resolve(values.workspace || config.workspace || process.cwd());
        const selector = selectors?.owner || selectors?.conversation;
        const urgent = !managed && command !== 'team' && values.urgent === true;
        if (urgent && (selectors.owner || !selector || ownerSelector(selector))) {
          throw deny('An urgent CLI board post requires the current team conversation.');
        }
        const host = selector ? await readHostSelector(config, identities, ws, selector, {
          antigravityOnly: Boolean(selectors.owner), requireNative: urgent,
        }) : undefined;
        const scoped = createScopedAgents(config);
        const keepAlive = setInterval(() => {}, 30000);
        try {
          const normWs = process.platform === 'win32' ? ws.toLowerCase() : ws;
          const sameWs = candidate => {
            if (typeof candidate !== 'string' || !candidate) return false;
            const resolved = path.resolve(candidate);
            return (process.platform === 'win32' ? resolved.toLowerCase() : resolved) === normWs;
          };
          const identity = hostIdentity(scoped.store, identities, ws);
          const resolveCanvasCallerExtra = () => {
            // Auto-detect latest active owner in this workspace so Canvas UI buttons work out-of-the-box
            const identities = scoped.store.listMemberIdentities();
            const byId = new Map(identities.map(record => [record.agentId, record]));
            const openRecords = identities.filter(r => r && !r.closed && sameWs(r.rootWorkspace ?? r.workspace ?? ''));
            if (openRecords.length > 0) {
              const rank = r => (['running', 'awaiting_input', 'awaiting_report', 'idle'].includes(r.state) ? 1 : 0);
              openRecords.sort((a, b) => rank(b) - rank(a)
                || (Date.parse(b.updatedAt ?? b.createdAt ?? '') || 0) - (Date.parse(a.updatedAt ?? a.createdAt ?? '') || 0));
              let top = openRecords[0];
              const seen = new Set();
              while (top?.parentAgentId && !seen.has(top.agentId)) {
                seen.add(top.agentId);
                const p = byId.get(top.parentAgentId);
                if (!p) break;
                top = p;
              }
              if (top?.ownerId && scoped.store.owner(top.ownerId)) return identity.byOwner(top.ownerId).extra;
            }
            const wsOwners = scoped.store.listOwners()
              .filter(o => o?.ownerId && sameWs(o.workspace ?? ''))
              .sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0));
            if (wsOwners[0]?.ownerId) return identity.byOwner(wsOwners[0].ownerId).extra;
            const canvasConvId = 'canvas-' + createHash('sha256').update(normWs).digest('hex').slice(0, 12);
            return identity.antigravityExtra(canvasConvId);
          };

          const managedCaller = managed ? verifyManagedCaller(scoped.store, managedBinding) : undefined;
          const callerExtra = managedCaller ? { [TRUSTED_CALLER]: managedCaller } : host?.extra ?? resolveCanvasCallerExtra();
          const forTool = (tool, args) => managedCaller
            ? { [TRUSTED_CALLER]: authorizeManagedTool(scoped.store, managedCaller, tool, args, callerExtra) } : callerExtra;
          if (command === 'team') {
            const subAction = positionals[1];
            if (!subAction) {
              throw new Error('Usage: team <adopt|kick|merge|reparent|resume|strays|sweep> [target] [--parent <p>] [--kill-tree] [--message <msg>]');
            }
            const positionalTarget = positionals[2];
            const effectiveTarget = values.target ?? values.name ?? positionalTarget;
            const rawParent = values.parent ?? values['reparent-to'];
            const parsedParent = rawParent === undefined
              ? undefined
              : (['null', 'none', 'root'].includes(rawParent.trim().toLowerCase()) ? null : rawParent.trim());
            const keepChildren = values['kill-tree'] === true
              ? false
              : (values['keep-children'] !== undefined ? values['keep-children'] !== 'false' : undefined);
            const msg = await messageText();
            if (values['task-key'] !== undefined && subAction !== 'merge') throw invalid('--task-key applies only to team merge.');
            if (subAction === 'answer') {
              if (!effectiveTarget || !msg) throw new Error('team answer requires --target <name> and --message <text>.');
              const questionIds = normalizeQuestionIds({ questionIds: values['question-id'] });
              const args = { name: effectiveTarget, message: msg, ...(questionIds ? { questionIds } : {}) };
              result = { ok: true, action: 'answer', ...(await scoped.answer(args, forTool('FAC_answer', args))) };
            } else if (subAction === 'run') {
              const args = parseInput(runSchema, {
                name: values.name ?? positionalTarget, target: values.target,
                lifetime: values.lifetime, message: msg, model: values.model, effort: values.effort,
                workdir: values.workdir, worktree: values['no-worktree'] ? false : values.worktree, baseSha: values['base-sha'],
              });
              scoped.store.assertIntakeOpen?.();
              result = await scoped.run(args, forTool('FAC_new_A', args), { surface: CURRENT_SURFACE });
            } else if (subAction === 'delete') {
              const args = { name: effectiveTarget, discardWorktree: values['discard-worktree'] };
              scoped.store.assertIntakeOpen?.();
              result = await scoped.delete(args, forTool('FAC_team', { action: 'delete', name: effectiveTarget }));
            } else if (subAction === 'stop') {
              if (!effectiveTarget) throw invalid('team stop requires a member name.');
              scoped.store.assertIntakeOpen?.();
              result = await scoped.cancel({ name: effectiveTarget }, forTool('FAC_team', { action: 'stop', name: effectiveTarget }), { surface: CURRENT_SURFACE });
            } else {
              const args = {
                action: subAction,
                ...(effectiveTarget !== undefined ? { target: effectiveTarget } : {}),
                ...(parsedParent !== undefined ? { parent: parsedParent } : {}),
                ...(keepChildren !== undefined ? { keepChildren } : {}),
                ...(msg !== undefined ? { message: msg } : {}),
                ...(values['discard-worktree'] !== undefined ? { discardWorktree: values['discard-worktree'] } : {}),
                ...(values['task-key'] !== undefined ? { taskKey: parseInput(taskKey, values['task-key']) } : {}),
              };
              scoped.store.assertIntakeOpen?.();
              const authArgs = { ...args, action: subAction === 'kick' ? 'delete' : subAction,
                ...(effectiveTarget !== undefined ? { name: effectiveTarget } : {}) };
              result = await scoped.manageTeam(args, forTool('FAC_team', authArgs), { surface: args.taskKey ? CURRENT_SURFACE : LEGACY_SURFACE });
            }
          } else {
            const subAction = command === 'board-post' ? 'post' : (positionals[1] || 'read').toLowerCase();
            if (subAction === 'post') {
              const msg = (await messageText()) ?? positionals.slice(command === 'board-post' ? 1 : 2).join(' ').trim();
              if (!msg) throw new Error('board post requires a message (via positional argument or --message).');
              const args = {
                message: msg,
                ...(!managedCaller && values.author ? { author: values.author } : {}),
                ...(values.urgent === true ? { urgent: true } : {}),
              };
              result = await scoped.postBoard(args, callerExtra);
            } else if (subAction === 'read') {
              result = await scoped.readBoard({
                ...(values.limit !== undefined ? { limit: number('limit') } : {}),
                ...(values['after-seq'] !== undefined ? { afterSeq: number('after-seq') } : {}),
              }, callerExtra);
            } else {
              throw new Error('Unknown board action. Use: board post <message> | board read');
            }
          }
          await scoped.flushSettlements();
        } finally {
          clearInterval(keepAlive);
          scoped.close();
        }
        break;
      }
      case 'codex-status': {
        const config = await loadConfig(values.config, values.profile);
        const { discoverCodexBridge } = await import('./codex-notify.mjs');
        try {
          await discoverCodexBridge();
          result = { available: true, targetThreadId: config.codexThreadId, transport: 'Codex App Tools MCP' };
        } catch {
          result = { available: false, targetThreadId: config.codexThreadId };
        }
        break;
      }
      default: throw new Error('Unknown command. Use --help.');
    }
    console.log(command === 'wait' ? JSON.stringify(result)
      : command.startsWith('feedback-') ? JSON.stringify(result, null, 2) : boundedOutput(result));
    if (result?.error || result?.connected === false || result?.ready === false || result?.available === false || (result?.duplicate && !result?.delivered && !result?.accepted)) process.exitCode = 1;
  } catch (error) {
    const feedbackError = positionals[0]?.startsWith('feedback-') && error.code !== 'permission-denied';
    console.error(JSON.stringify(feedbackError ? { code: 'feedback-command-failed',
      message: 'Check the feedback ID, reviewed count, todo key, summary file and local inbox access.' } : { ...errorResult(error),
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(error.retryable === true && error.code === 'submission-delivery-changed' ? { retryable: true } : {}) }, null, 2));
    process.exitCode = 1;
  }
}
