import { EFFORT_ORDER, FACTORY_MODEL_DEFAULT_EFFORTS } from './model-selection.mjs';
import { access, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir, totalmem } from 'node:os';
import path from 'node:path';
import { claudeCallbackReminderMs } from './claude-report-reminder.mjs';
import { DEFAULT_CLI_TRANSIENT_RETRIES, DEFAULT_CLI_TRANSIENT_RETRY_DELAY_MS } from './cli-transient-retry.mjs';
import { normalizeProxySpec, resolveCliRoute } from './cli-proxy.mjs';
import { normalizeProxyLaunch } from './proxy-launch.mjs';
import { replaceStateFile } from './replace-state-file.mjs';
import { randomBytes } from 'node:crypto';
import { loadModelSettings } from './visible-models.mjs';

export async function maintenanceConfigPath(explicit, sourceRoot) {
  if (explicit) return explicit;
  if (process.env.FUTUREAIDE_CONFIG) return undefined;
  const installed = path.join(sourceRoot, '.runtime', 'config.json');
  try { await access(installed); return installed; } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Installed runtime configuration not found. Install the plugin or provide --config explicitly.');
    throw error;
  }
}

export const defaultConfigPath = () => path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'futureaide-control', 'config.json');

const cliTargets = ['codex-cli', 'claude-cli', 'agy-cli'];
export const ACTIVE_TARGETS = Object.freeze(['codex-desktop', ...cliTargets]);
const configPath = filename => path.resolve(filename || process.env.FUTUREAIDE_CONFIG || defaultConfigPath());
const transportFields = ['reportPort'];
// Behaviour switches a named profile may set for itself. They are deliberately not
// transport fields: creating a profile copies only the connection, and a profile that
// says nothing inherits the base configuration.
const cleanupDefaults = {
  // Members are kept until someone deletes them; rule-based cleanup is opt-in.
  agentAutoCleanup: false,
  codexAutoCleanup: true,
  onceTerminalRetentionMs: 86400000,
  agentIdleRetentionMs: 43200000,
  diagnosticRetentionMs: 604800000,
  agentCleanupIntervalMs: 900000,
  cleanupGraceMs: 86400000,
};
// Keep the accepted ranges aligned with workerPolicy in process-cage.mjs.
const maxMemoryMB = Math.floor(Number.MAX_SAFE_INTEGER / 1024 ** 2);
export const DEFAULT_MIN_FREE_MEMORY_MB = 2048;
export const defaultMaxGlobalRunning = (totalMemoryBytes = totalmem()) =>
  Math.min(192, Math.max(32, Math.floor(totalMemoryBytes / 1024 ** 3 * 3)));
const resourceLimits = {
  cpuHardCapPercent: { defaultValue: 85, min: 1, max: 100 },
  maxGlobalRunning: { defaultValue: defaultMaxGlobalRunning(), min: 1, max: Number.MAX_SAFE_INTEGER },
  minFreePhysicalMemoryMB: { defaultValue: DEFAULT_MIN_FREE_MEMORY_MB, min: 0, max: maxMemoryMB },
  workerActiveProcessLimit: { defaultValue: 48, min: 1, max: 0xffffffff },
  workerMemoryLimitMB: { defaultValue: 4096, min: 1, max: maxMemoryMB },
};
const resourceFields = Object.keys(resourceLimits);
const resourceDefaults = Object.fromEntries(Object.entries(resourceLimits)
  .map(([field, { defaultValue }]) => [field, defaultValue]));
const cliRouteFields = ['cliRoutes', 'codexCliPath', 'claudeCliPath', 'claudeConfigDir', 'agyCliPath', 'codexCliProxy', 'codexCliProxyPort', 'claudeCliProxy', 'claudeCliProxyPort', 'agyCliProxy', 'agyCliProxyPort', 'antigravityProxy', 'antigravityProxyPort', 'requireProxy', 'proxyLaunch'];
const proxyFields = {
  'codex-cli': ['codexCliProxy', 'codexCliProxyPort'],
  'claude-cli': ['claudeCliProxy', 'claudeCliProxyPort'],
  'agy-cli': ['agyCliProxy', 'agyCliProxyPort', 'antigravityProxy', 'antigravityProxyPort'],
};
const codexServiceTierFields = ['codexServiceTier', 'codexCliServiceTier', 'serviceTier'];
const codexHomeFields = ['codexFallbackHomes', 'codexHomes', 'codexHomeCooldownMs'];
const claudeHomeFields = ['claudeFallbackHomes', 'claudeHomes', 'claudeHomeCooldownMs'];
// Preserve which field supplied the normalized list through profile inheritance.
const EXPLICIT_CODEX_HOMES = Symbol('explicitCodexHomes');
const EXPLICIT_CLAUDE_HOMES = Symbol('explicitClaudeHomes');
const retrySettings = {
  cliTransientRetries: ['FUTUREAIDE_CLI_TRANSIENT_RETRIES', DEFAULT_CLI_TRANSIENT_RETRIES, 20],
  cliTransientRetryDelayMs: ['FUTUREAIDE_CLI_TRANSIENT_RETRY_DELAY_MS', DEFAULT_CLI_TRANSIENT_RETRY_DELAY_MS, Number.MAX_SAFE_INTEGER],
};
const behaviorFields = ['idleSessionCleanup', 'teamBoard', 'compactSwitchMcpEntry', 'claudeCallbackReminderMs', 'disabledTargets', 'antigravityCallerTokenFile', 'antigravityColdStartMonitor', ...Object.keys(retrySettings), ...cliRouteFields, ...Object.keys(cleanupDefaults), ...resourceFields, ...codexServiceTierFields, ...codexHomeFields, ...claudeHomeFields, 'defaultEffort', 'modelDefaultEfforts', 'presets'];

export function resolveCliTransientConfig(config = {}, env = process.env, { transientRetries, transientRetryDelayMs } = {}) {
  const settings = {};
  for (const [field, [variable, fallback, maximum]] of Object.entries(retrySettings)) {
    const injected = field === 'cliTransientRetries' ? transientRetries : transientRetryDelayMs;
    const override = env?.[variable]?.trim();
    const fromEnv = injected == null && Boolean(override);
    const configured = config?.[field];
    const value = fromEnv ? (/^\d+$/.test(override) ? Number(override) : NaN)
      : injected ?? (configured === undefined ? fallback : configured);
    if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
      const source = fromEnv ? variable : field;
      throw Object.assign(new Error(source + ' must be an integer between 0 and ' + maximum + '.'), {
        code: 'invalid-transient-retry-config', terminal: true, notSent: true,
      });
    }
    settings[field] = value;
  }
  return settings;
}

export function normalizeDisabledTargets(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(entry => typeof entry === 'string')
    .map(entry => entry.trim().toLowerCase())
    .filter(target => ACTIVE_TARGETS.includes(target)))];
}

// Persist binding inputs, including a low-level caller's explicit launch request.
export function cliLaunchConfig(config, route, target) {
  if (config != null) {
    const binding = config.cliRoutes?.[target] ?? (target === 'agy-cli' ? config.cliRoutes?.antigravity : undefined);
    return { ...pick(config, ['requireProxy', 'proxyLaunch', ...proxyFields[target]]),
      ...(binding !== undefined ? { cliRoutes: { [target]: binding } } : {}) };
  }
  const explicit = route && (route.source === undefined || route.source === 'explicit')
    && route.ok !== false && !route.implicitDirect;
  if (!explicit) return {};
  const binding = route.mode === 'direct' ? 'direct' : route.mode === 'proxy' ? route.proxyUrl : undefined;
  return binding === undefined ? {} : { cliRoutes: { [target]: binding } };
}

export async function resolveCliLaunchRoute({ target, config, env, checkProxy, resolveRoute = resolveCliRoute }) {
  const binding = cliLaunchConfig(config, undefined, target);
  const resolved = await resolveRoute({ target, config: binding, env, requireProxy: binding.requireProxy === true,
    ...(checkProxy ? { checkProxy } : {}) });
  if (!resolved.ok || resolved.mode === 'proxy' || (resolved.mode === 'direct' && !resolved.implicitDirect)) return resolved;
  return { ok: false, code: 'proxy-required', mode: 'none', source: 'none', proxyReachable: false,
    error: 'An explicit direct route or a verified proxy is required for ' + target + '.' };
}

// A managed turn resolves and persists the same binding inputs. The worker
// can then repeat the protocol and listener checks from that snapshot.
export async function prepareCliTurnRoute({ target, config, inputRoute, env, resolveRoute, checkProxy }) {
  if (resolveRoute?.prepareTurn) {
    ({ config, resolveRoute } = await resolveRoute.prepareTurn());
  }
  const routeConfig = cliLaunchConfig(config, inputRoute, target);
  const route = await resolveCliLaunchRoute({ target, config: routeConfig, env, resolveRoute, checkProxy });
  return { config, routeConfig, route };
}

export async function recheckCliProbeRoute(resolve, expected) {
  const current = await resolve();
  if (!current.ok) return current;
  const bindingFields = ['mode', 'source', 'configuredVia', 'proxyUrl', 'port', 'proxyPid', 'codexHome'];
  if (bindingFields.every(key => current[key] === expected[key])) return current;
  return { ...current, ok: false, code: 'proxy-unavailable', proxyReachable: false,
    error: 'The CLI route changed during the status probe. Retry status for the current route.' };
}

export async function cliTurnConfig(turn, env) {
  // Older turn.route values are observations. Only binding inputs may authorize a launch.
  if (turn.routeConfig != null) return turn.routeConfig;
  if (env?.FUTUREAIDE_CONFIG) {
    return loadManagedRosterConfig(env.FUTUREAIDE_CONFIG, env.FUTUREAIDE_ROSTER_PATH);
  }
}

function validateOptionalPath(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} must be a non-empty string path.`);
  }
  return value.trim();
}

export const DEFAULT_CODEX_HOME_COOLDOWN_MS = 1800000;
export const DEFAULT_CLAUDE_HOME_COOLDOWN_MS = DEFAULT_CODEX_HOME_COOLDOWN_MS;

export function resolveHomePath(home, directory = process.cwd()) {
  return /^~[\\/]/.test(home) ? path.resolve(homedir(), home.slice(2)) : path.resolve(directory, home);
}

export function resolveCodexFallbackHomes(config = {}, env = process.env, directory = process.cwd()) {
  return parseHomeEntries(config.codexFallbackHomes ?? config.codexHomes, 'codexFallbackHomes', 'codexHome',
    env, 'FUTUREAIDE_CODEX_FALLBACK_HOMES', directory);
}

export function resolveClaudeFallbackHomes(config = {}, env = process.env, directory = process.cwd()) {
  return parseHomeEntries(config.claudeFallbackHomes ?? config.claudeHomes, 'claudeFallbackHomes', 'claudeConfigDir',
    env, 'FUTUREAIDE_CLAUDE_FALLBACK_HOMES', directory);
}

function parseHomeEntries(entries, listField, pathField, env, envKey, directory) {
  const fromEnv = env[envKey]?.trim();
  if (fromEnv?.startsWith('[')) {
    try { entries = JSON.parse(fromEnv); }
    catch { throw new Error(envKey + ' must contain a valid JSON array or semicolon-separated paths.'); }
  } else if (fromEnv) {
    entries = fromEnv.split(';').map(value => value.trim()).filter(Boolean);
  }
  if (entries === undefined) return undefined;
  if (!Array.isArray(entries)) throw new Error(listField + ' must be an array.');
  return entries.map((value, index) => {
    const field = `${listField}[${index}]`;
    const entry = typeof value === 'string' ? { [pathField]: value } : value;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${field} must be a path or object.`);
    const home = validateOptionalPath(entry[pathField] ?? entry.home ?? entry.path ?? null, `${field}.${pathField}`);
    const { label, proxy, proxyPort, enabled } = entry;
    if (label !== undefined && typeof label !== 'string') throw new Error(`${field}.label must be a string.`);
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error(`${field}.enabled must be true or false.`);
    if (proxyPort !== undefined && (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535)) {
      throw new Error(`${field}.proxyPort must be an integer between 1 and 65535.`);
    }
    if (proxy !== undefined) {
      if (typeof proxy !== 'string' || !/^[a-z][a-z\d+.-]*:\/\//i.test(proxy.trim())) {
        throw new Error(`${field}.proxy must be a proxy URL.`);
      }
      const spec = normalizeProxySpec(proxy);
      if (proxyPort !== undefined && spec.port !== proxyPort) {
        throw new Error(`${field}.proxy and proxyPort specify different ports.`);
      }
    }
    const absolute = resolveHomePath(home, directory);
    return { [pathField]: absolute, ...pick({ label, proxy: proxy?.trim(), proxyPort, enabled }, ['label', 'proxy', 'proxyPort', 'enabled']) };
  });
}

export function usesExplicitCodexHomes(config = {}, env = process.env) {
  return !env.FUTUREAIDE_CODEX_FALLBACK_HOMES?.trim()
    && (config[EXPLICIT_CODEX_HOMES] ?? (config.codexFallbackHomes == null && config.codexHomes != null));
}

export function usesExplicitClaudeHomes(config = {}, env = process.env) {
  return !env.FUTUREAIDE_CLAUDE_FALLBACK_HOMES?.trim()
    && (config[EXPLICIT_CLAUDE_HOMES] ?? (config.claudeFallbackHomes == null && config.claudeHomes != null));
}

function homeSettings(field, explicitKey, envHomes, ...configs) {
  const source = configs.find(config => config[field] !== undefined);
  const homes = envHomes ?? source?.[field];
  return homes === undefined ? {} : {
    [field]: homes,
    [explicitKey]: envHomes === undefined && source[explicitKey],
  };
}

export function resolveCodexHomeCooldownMs(config = {}) {
  return homeCooldownMs(config.codexHomeCooldownMs, 'codexHomeCooldownMs', DEFAULT_CODEX_HOME_COOLDOWN_MS);
}

export function resolveClaudeHomeCooldownMs(config = {}) {
  return homeCooldownMs(config.claudeHomeCooldownMs, 'claudeHomeCooldownMs', DEFAULT_CLAUDE_HOME_COOLDOWN_MS);
}

function homeCooldownMs(value, field, defaultMs) {
  if (value === undefined) return defaultMs;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(field + ' must be a non-negative safe integer.');
  }
  return value;
}

function validateCliRoutes(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('cliRoutes must be an object mapping target names to a port, proxy URL, "direct", or route object.');
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) throw new Error('cliRoutes contains an empty target key.');
    if (entry !== undefined && entry !== null) normalizeProxySpec(entry);
  }
  return value;
}

function cleanupSettings(base, overrides = {}) {
  const result = { ...cleanupDefaults, ...pick(base, Object.keys(cleanupDefaults)), ...pick(overrides, Object.keys(cleanupDefaults)) };
  for (const [key, value] of Object.entries(result)) {
    if (typeof cleanupDefaults[key] === 'boolean' ? typeof value !== 'boolean' : !(Number.isSafeInteger(value) && value > 0)) {
      return { ...cleanupDefaults, cleanupConfigurationError: key };
    }
  }
  return result;
}
const targetFields = ['futureaideSessionId', 'codexThreadId'];
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const presetFields = ['target', 'model', 'effort', 'prompt', 'lifetime', 'worktree'];

function validatePresetEntry(prefix, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${prefix} must be an object.`);
  }
  const { timeout, ...preset } = entry;
  for (const name of Object.keys(preset)) {
    if (!presetFields.includes(name)) throw new Error(`${prefix}.${name} is not a supported preset field.`);
  }
  const { target, model, effort, prompt, lifetime, worktree } = preset;
  if (target !== undefined && !cliTargets.includes(target)) {
    throw new Error(`${prefix}.target must be codex-cli, claude-cli, or agy-cli.`);
  }
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) {
    throw new Error(`${prefix}.model must be a non-empty string.`);
  }
  if (effort !== undefined && (typeof effort !== 'string' || !effort.trim())) {
    throw new Error(`${prefix}.effort must be a non-empty string.`);
  }
  if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim())) {
    throw new Error(`${prefix}.prompt must be a non-empty string.`);
  }
  if (lifetime !== undefined && !['once', 'persistent'].includes(lifetime)) {
    throw new Error(`${prefix}.lifetime must be once or persistent.`);
  }
  if (worktree !== undefined && typeof worktree !== 'boolean') {
    throw new Error(`${prefix}.worktree must be true or false.`);
  }
  return preset;
}

function validatePresetKey(field, key) {
  if (typeof key !== 'string' || !key.trim() || /[/\p{Cc}]/u.test(key)) {
    throw new Error(`${field} key ${JSON.stringify(key)} must be non-empty and contain no slash or control characters.`);
  }
}

function validatePresets(value = {}, profile) {
  const field = profile === undefined ? 'presets' : `profiles.${profile}.presets`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object mapping names to presets.`);
  }
  const presets = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    validatePresetKey(field, key);
    if (entry === null && profile !== undefined) {
      presets[key] = null;
      continue;
    }
    presets[key] = validatePresetEntry(`${field}.${key}`, entry);
  }
  return presets;
}

export function matchPreset(assignedName, presets = {}) {
  const leaf = String(assignedName ?? '').split('/').pop();
  if (!leaf || !presets || typeof presets !== 'object') return undefined;
  if (Object.hasOwn(presets, leaf)) return { key: leaf, preset: presets[leaf] };
  let numbered;
  let prefixMatch;
  for (const key of Object.keys(presets)) {
    if (!leaf.startsWith(key)) continue;
    const suffix = leaf.slice(key.length);
    if (/^(?:[-_])?\d+$/.test(suffix)) {
      if (numbered === undefined || key.length > numbered.length) numbered = key;
    }
    if (prefixMatch === undefined || key.length > prefixMatch.length) prefixMatch = key;
  }
  const key = numbered ?? prefixMatch;
  return key === undefined ? undefined : { key, preset: presets[key] };
}

function cliConfig(value, filename, profile) {
  resolveCliTransientConfig(value, {});
  for (const [field, { min, max }] of Object.entries(resourceLimits)) {
    const limit = value[field];
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < min || limit > max)) {
      throw new Error(`${field} must be an integer between ${min} and ${max}.`);
    }
  }
  if (value.defaultEffort !== undefined && (typeof value.defaultEffort !== 'string' || !EFFORT_ORDER.includes(value.defaultEffort.toLowerCase()))) throw new Error('defaultEffort must be a valid effort.');
  if (value.modelDefaultEfforts !== undefined) {
    if (!value.modelDefaultEfforts || typeof value.modelDefaultEfforts !== 'object' || Array.isArray(value.modelDefaultEfforts)) throw new Error('modelDefaultEfforts must be an object.');
    for (const [key, effort] of Object.entries(value.modelDefaultEfforts)) {
      if (!key.trim()) throw new Error('modelDefaultEfforts contains an empty model key.');
      if (typeof effort !== 'string' || !EFFORT_ORDER.includes(effort.toLowerCase())) throw new Error('modelDefaultEfforts.' + key + ' must be a valid effort.');
    }
  }
  if (value.reportPort !== undefined && (!Number.isInteger(value.reportPort) || value.reportPort < 0 || value.reportPort > 65535)) throw new Error('The loopback report port must be an integer between 0 and 65535.');
  if (value.idleSessionCleanup !== undefined && typeof value.idleSessionCleanup !== 'boolean') throw new Error('idleSessionCleanup must be true or false.');
  if (value.teamBoard !== undefined && typeof value.teamBoard !== 'boolean') throw new Error('teamBoard must be true or false.');
  if (value.antigravityColdStartMonitor !== undefined && typeof value.antigravityColdStartMonitor !== 'boolean') throw new Error('antigravityColdStartMonitor must be true or false.');
  const compactSwitchMcpEntry = validateOptionalPath(value.compactSwitchMcpEntry, 'compactSwitchMcpEntry');
  if (value.antigravityCallerTokenFile !== undefined) validateOptionalPath(value.antigravityCallerTokenFile, 'antigravityCallerTokenFile');
  if (value.codexCliPath !== undefined) validateOptionalPath(value.codexCliPath, 'codexCliPath');
  if (value.claudeCliPath !== undefined) validateOptionalPath(value.claudeCliPath, 'claudeCliPath');
  const claudeConfigDir = validateOptionalPath(value.claudeConfigDir, 'claudeConfigDir');
  if (value.agyCliPath !== undefined) validateOptionalPath(value.agyCliPath, 'agyCliPath');
  if (value.cliRoutes !== undefined) validateCliRoutes(value.cliRoutes);
  if (value.requireProxy !== undefined && typeof value.requireProxy !== 'boolean') throw new Error('requireProxy must be true or false.');
  for (const field of ['codexCliProxy', 'codexCliProxyPort', 'claudeCliProxy', 'claudeCliProxyPort', 'agyCliProxy', 'agyCliProxyPort', 'antigravityProxy', 'antigravityProxyPort']) {
    if (value[field] !== undefined) normalizeProxySpec(value[field]);
  }
  // A wait that is not a whole number of milliseconds cannot be scheduled; 0 is allowed
  // and means the first definite absence is enough.
  if (value.claudeCallbackReminderMs !== undefined) claudeCallbackReminderMs(value.claudeCallbackReminderMs);
  const active = pick(value, ['workspace', ...targetFields, ...transportFields, ...behaviorFields]);
  delete active.codexHomes; // Account homes are normalized below.
  delete active.claudeHomes;
  const codexFallbackHomes = resolveCodexFallbackHomes(value, {}, path.dirname(filename));
  const claudeFallbackHomes = resolveClaudeFallbackHomes(value, {}, path.dirname(filename));
  if (value.codexHomeCooldownMs !== undefined) resolveCodexHomeCooldownMs(value);
  if (value.claudeHomeCooldownMs !== undefined) resolveClaudeHomeCooldownMs(value);
  const proxyLaunch = normalizeProxyLaunch(value.proxyLaunch, path.dirname(filename));
  return { ...active, presets: validatePresets(value.presets, profile),
    ...(proxyLaunch !== undefined ? { proxyLaunch } : {}),
    ...(claudeConfigDir !== undefined ? { claudeConfigDir: resolveHomePath(claudeConfigDir, path.dirname(filename)) } : {}),
    ...(codexFallbackHomes !== undefined ? { codexFallbackHomes, [EXPLICIT_CODEX_HOMES]: usesExplicitCodexHomes(value, {}) } : {}),
    ...(claudeFallbackHomes !== undefined ? { claudeFallbackHomes, [EXPLICIT_CLAUDE_HOMES]: usesExplicitClaudeHomes(value, {}) } : {}),
    ...(compactSwitchMcpEntry !== undefined
      ? { compactSwitchMcpEntry: path.resolve(path.dirname(filename), compactSwitchMcpEntry) } : {}) };
}

/** Defaults on for unsubscribe, EOF shutdown, cold reads and monitor recovery.
 * Cancelled-round rejection and inbox delivery apply at either setting. */
const idleSessionCleanup = (value, fallback = true) => typeof value === 'boolean' ? value : fallback;
const antigravityColdStartMonitor = (value, fallback = true) => typeof value === 'boolean' ? value : fallback;

/**
 * The team board is a viewer, not a feature of the monitor: it stays off unless the
 * installation asks for it, and off means the listener never registers a board route,
 * never imports the board module and never reads a projection for it.
 */
const teamBoard = (value, fallback = false) => typeof value === 'boolean' ? value : fallback;

function mergeEfforts(...tables) {
  return Object.assign({}, ...tables.filter(Boolean).map(table => Object.fromEntries(Object.entries(table).map(([key, value]) => [key.trim().toLowerCase(), value.toLowerCase()]))));
}

function validateProfileName(profile) {
  if (typeof profile !== 'string' || !PROFILE_NAME_PATTERN.test(profile)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(profile)) {
    throw new Error('Profile names must contain 1-64 lowercase letters, digits, underscores, or hyphens, start with a letter or digit, and not be a reserved device name.');
  }
  return profile;
}

function pick(source, fields) {
  return Object.fromEntries(fields.filter(field => source[field] !== undefined).map(field => [field, source[field]]));
}

async function readConfiguration(filename, { optional = false } = {}) {
  let content;
  try {
    content = await readFile(filename, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return {};
    if (error.code === 'ENOENT') throw new Error('FutureAide profile does not exist.');
    throw new Error('Cannot read FutureAide control configuration.');
  }
  try {
    const value = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.');
    return value;
  } catch {
    throw new Error('Cannot parse FutureAide control configuration.');
  }
}

function validateProfile(value) {
  const workspace = value.workspace;
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)
    || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(workspace))) {
    throw new Error('Profile workspace must be a fully qualified absolute path.');
  }
  if (value.futureaideSessionId !== undefined && (typeof value.futureaideSessionId !== 'string'
    || !value.futureaideSessionId.trim() || value.futureaideSessionId.length > 200)) {
    throw new Error('FutureAide session ID must contain 1-200 characters.');
  }
  if (value.codexThreadId !== undefined && (typeof value.codexThreadId !== 'string' || !UUID.test(value.codexThreadId))) {
    throw new Error('Configure a valid target Codex task ID.');
  }
  return { ...pick(value, [...transportFields, ...targetFields, ...behaviorFields]), workspace: path.resolve(workspace) };
}

async function profileDirectory(filename, { create = false } = {}) {
  const directory = path.join(path.dirname(filename), 'profiles');
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!create) return directory;
    await mkdir(directory, { recursive: true });
    metadata = await lstat(directory);
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('Profiles directory must be a local directory, not a link.');
  return directory;
}

/**
 * Load the default connection or a named profile without changing either selection.
 * @param {string} [filename] Base configuration path; defaults to the configured Codex location.
 * @param {string} [profile] Named connection; omission retains the original default.
 * @returns {Promise<object>} Connection settings with an isolated receipt directory.
 */
export async function loadConfig(filename, profile) {
  const useDefaultModels = !filename && !process.env.FUTUREAIDE_CONFIG;
  filename = configPath(filename);
  if (profile !== undefined) validateProfileName(profile);
  const supplied = cliConfig(await readConfiguration(filename, { optional: true }), filename);
  const envCodexHomes = resolveCodexFallbackHomes({}, process.env, path.dirname(filename));
  const envClaudeHomes = resolveClaudeFallbackHomes({}, process.env, path.dirname(filename));
  const envCallerTokenFile = typeof process.env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE === 'string' && process.env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE.trim()
    ? process.env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE.trim() : undefined;
  if (profile !== undefined) {
    const profileFile = path.join(await profileDirectory(filename), `${profile}.json`);
    try {
      if ((await lstat(profileFile)).isSymbolicLink()) throw new Error('Profile configuration must not be a link.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const selectedValue = validateProfile(await readConfiguration(profileFile));
    const selected = cliConfig(selectedValue, profileFile, profile);
    const selectedDisabled = normalizeDisabledTargets(selected.disabledTargets);
    const overridesDisabled = selectedDisabled.length > 0
      || (Array.isArray(selected.disabledTargets) && selected.disabledTargets.length === 0);
    const disabledTargets = overridesDisabled
      ? selectedDisabled : normalizeDisabledTargets(supplied.disabledTargets);
    const antigravityCallerTokenFile = validateOptionalPath(
      selected.antigravityCallerTokenFile ?? supplied.antigravityCallerTokenFile, 'antigravityCallerTokenFile')
      ?? envCallerTokenFile;
    const mergedCliRoutes = (supplied.cliRoutes || selected.cliRoutes)
      ? { ...(supplied.cliRoutes ?? {}), ...(selected.cliRoutes ?? {}) } : undefined;
    const mergedProxyLaunch = (supplied.proxyLaunch || selected.proxyLaunch)
      ? { ...(supplied.proxyLaunch ?? {}), ...(selected.proxyLaunch ?? {}) } : undefined;
    const inheritedServiceTiers = codexServiceTierFields.some(field => Object.hasOwn(selectedValue, field))
      ? {} : pick(supplied, codexServiceTierFields);
    return {
      hostBridgeFile: path.join(path.dirname(filename), 'state', 'futureaide-local.json'),
      ...resourceDefaults,
      ...pick(supplied, [...transportFields, ...cliRouteFields, ...resourceFields, ...Object.keys(retrySettings), 'compactSwitchMcpEntry']),
      ...inheritedServiceTiers,
      ...selected,
      ...resolveCliTransientConfig({ ...supplied, ...selected }),
      ...homeSettings('codexFallbackHomes', EXPLICIT_CODEX_HOMES, envCodexHomes, selected, supplied),
      ...homeSettings('claudeFallbackHomes', EXPLICIT_CLAUDE_HOMES, envClaudeHomes, selected, supplied),
      codexHomeCooldownMs: resolveCodexHomeCooldownMs({ ...supplied, ...selected }),
      claudeHomeCooldownMs: resolveClaudeHomeCooldownMs({ ...supplied, ...selected }),
      ...await loadModelSettings({ filename, profileFile, useDefault: useDefaultModels }),
      ...(mergedCliRoutes ? { cliRoutes: mergedCliRoutes } : {}),
      ...(mergedProxyLaunch ? { proxyLaunch: mergedProxyLaunch } : {}),
      requireProxy: selected.requireProxy ?? supplied.requireProxy ?? true,
      ...cleanupSettings(supplied, selectedValue), profile,
      // A selected profile overrides the base value it inherits; the switch is on by
      // default so an older configuration keeps releasing.
      idleSessionCleanup: idleSessionCleanup(selected.idleSessionCleanup, idleSessionCleanup(supplied.idleSessionCleanup)),
      teamBoard: teamBoard(selected.teamBoard, teamBoard(supplied.teamBoard)),
      claudeCallbackReminderMs: claudeCallbackReminderMs(selected.claudeCallbackReminderMs,
        claudeCallbackReminderMs(supplied.claudeCallbackReminderMs)),
      disabledTargets,
      antigravityColdStartMonitor: antigravityColdStartMonitor(selected.antigravityColdStartMonitor,
        antigravityColdStartMonitor(supplied.antigravityColdStartMonitor)),
      ...(antigravityCallerTokenFile !== undefined ? { antigravityCallerTokenFile } : {}),
      presets: Object.fromEntries(Object.entries({ ...supplied.presets, ...selected.presets })
        .filter(([, entry]) => entry !== null)),
      defaultEffort: selected.defaultEffort ?? supplied.defaultEffort ?? 'max',
      modelDefaultEfforts: mergeEfforts(FACTORY_MODEL_DEFAULT_EFFORTS, supplied.modelDefaultEfforts, selected.modelDefaultEfforts),
      stateDirectory: path.join(path.dirname(filename), 'state', 'profiles', profile),
      registryDirectory: path.join(path.dirname(filename), 'agents'),
      configFile: filename,
    };
  }
  const antigravityCallerTokenFile = validateOptionalPath(supplied.antigravityCallerTokenFile, 'antigravityCallerTokenFile')
    ?? envCallerTokenFile;
  return {
    hostBridgeFile: path.join(path.dirname(filename), 'state', 'futureaide-local.json'),
    workspace: process.cwd(),
    ...resourceDefaults,
    ...supplied,
    ...resolveCliTransientConfig(supplied),
    ...homeSettings('codexFallbackHomes', EXPLICIT_CODEX_HOMES, envCodexHomes, supplied),
    ...homeSettings('claudeFallbackHomes', EXPLICIT_CLAUDE_HOMES, envClaudeHomes, supplied),
    codexHomeCooldownMs: resolveCodexHomeCooldownMs(supplied),
    claudeHomeCooldownMs: resolveClaudeHomeCooldownMs(supplied),
    ...await loadModelSettings({ filename, useDefault: useDefaultModels }),
    ...cleanupSettings(supplied), profile: null,
    requireProxy: supplied.requireProxy ?? true,
    idleSessionCleanup: idleSessionCleanup(supplied.idleSessionCleanup),
    teamBoard: teamBoard(supplied.teamBoard),
    claudeCallbackReminderMs: claudeCallbackReminderMs(supplied.claudeCallbackReminderMs),
    disabledTargets: normalizeDisabledTargets(supplied.disabledTargets),
    antigravityColdStartMonitor: antigravityColdStartMonitor(supplied.antigravityColdStartMonitor),
    ...(antigravityCallerTokenFile !== undefined ? { antigravityCallerTokenFile } : {}),
    defaultEffort: supplied.defaultEffort ?? 'max',
    modelDefaultEfforts: mergeEfforts(FACTORY_MODEL_DEFAULT_EFFORTS, supplied.modelDefaultEfforts),
    stateDirectory: path.join(path.dirname(filename), 'state'),
    registryDirectory: path.join(path.dirname(filename), 'agents'),
    configFile: filename,
  };
}

/** A managed launch binds the connection to the roster chosen by its parent. */
export async function loadManagedRosterConfig(filename, roster) {
  const base = await loadConfig(filename);
  if (!roster || !path.isAbsolute(roster)) return base;
  const stateDirectory = path.dirname(path.resolve(roster));
  const [group, profile, ...rest] = path.relative(base.stateDirectory, stateDirectory).split(path.sep);
  if (group?.toLowerCase() === 'profiles' && profile && !rest.length) return loadConfig(filename, profile);
  return base;
}

function profileSummary(config, profile = null) {
  return {
    profile, workspace: config.workspace,
    futureaideSessionId: config.futureaideSessionId || null,
    codexThreadId: config.codexThreadId || null,
    callbacksConfigured: UUID.test(config.codexThreadId || ''),
  };
}

/**
 * List connection targets only; transport configuration and credentials are omitted.
 * @param {string} [filename] Base configuration path.
 * @param {string} [profile] Optional exact profile filter.
 * @returns {Promise<object>} Named targets, plus the default target when unfiltered.
 */
export async function listProfiles(filename, profile) {
  filename = configPath(filename);
  if (profile !== undefined) return { items: [profileSummary(await loadConfig(filename, profile), profile)] };
  let entries = [];
  try {
    entries = await readdir(await profileDirectory(filename), { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const names = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name.slice(0, -5)).filter(name => PROFILE_NAME_PATTERN.test(name)).sort();
  const items = [];
  for (const name of names) items.push(profileSummary(await loadConfig(filename, name), name));
  return { defaultProfile: profileSummary(await loadConfig(filename)), items };
}

/**
 * Create a named connection exclusively, inheriting shared transport fields but no task targets.
 * @param {object} input Profile name, absolute workspace, and optional explicit task targets.
 * @param {string} [filename] Base configuration path.
 * @returns {Promise<object>} Created profile target metadata without transport details.
 */
export async function createProfile({ profile, workspace, futureaideSessionId, codexThreadId }, filename) {
  validateProfileName(profile);
  filename = configPath(filename);
  const selected = validateProfile({ workspace, futureaideSessionId, codexThreadId });
  const supplied = cliConfig(await readConfiguration(filename, { optional: true }), filename);
  const value = { ...pick(supplied, transportFields), ...selected };
  const profileFile = path.join(await profileDirectory(filename, { create: true }), `${profile}.json`);
  try {
    await writeFile(profileFile, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('FutureAide profile already exists. Choose a new profile name.');
    throw error;
  }
  return { created: true, ...profileSummary(value, profile) };
}

export function requireWorkspace(candidate, workspace) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const relative = path.relative(path.resolve(workspace), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const LEGACY_PROXY_KEYS = {
  'codex-cli': ['codexCliProxy', 'codexCliProxyPort'],
  'claude-cli': ['claudeCliProxy', 'claudeCliProxyPort'],
  'agy-cli': ['agyCliProxy', 'agyCliProxyPort'],
  antigravity: ['antigravityProxy', 'antigravityProxyPort'],
};

/**
 * Atomically persist CLI route bindings into `config.configFile` and synchronize
 * the in-memory configuration.
 */
export async function updateCliRoutes(config, { targets = [], value } = {}) {
  const filename = configPath(config?.configFile);
  const raw = await readConfiguration(filename, { optional: true });
  const nextRoutes = raw.cliRoutes && typeof raw.cliRoutes === 'object' && !Array.isArray(raw.cliRoutes)
    ? { ...raw.cliRoutes }
    : {};
  normalizeProxySpec(value);
  for (const target of targets) {
    nextRoutes[target] = value;
    for (const key of LEGACY_PROXY_KEYS[target] ?? []) delete raw[key];
  }
  if (Object.keys(nextRoutes).length > 0) {
    raw.cliRoutes = nextRoutes;
  } else {
    delete raw.cliRoutes;
  }
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temp = `${filename}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  await replaceStateFile(temp, filename);
  if (config && typeof config === 'object') {
    for (const target of targets) {
      for (const key of LEGACY_PROXY_KEYS[target] ?? []) delete config[key];
    }
    if (Object.keys(nextRoutes).length > 0) config.cliRoutes = { ...nextRoutes };
    else delete config.cliRoutes;
  }
  return nextRoutes;
}
