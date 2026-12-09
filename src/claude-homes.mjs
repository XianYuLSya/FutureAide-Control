import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveClaudeFallbackHomes, resolveClaudeHomeCooldownMs, resolveCliLaunchRoute, resolveHomePath,
  usesExplicitClaudeHomes } from './config.mjs';
import { updateLockedHomeFile } from './codex-cli-runner.mjs';

export const homeKey = value => process.platform === 'win32' ? value?.toLowerCase() : value;
export const resolveClaudeHome = ({ config, env = process.env } = {}) =>
  resolveHomePath(config?.claudeConfigDir || env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'));

async function canonical(home) {
  try { return await realpath(home); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return path.resolve(home);
    throw error;
  }
}

export async function claudeHomeEntries(config = {}, env = process.env, directory = process.cwd()) {
  const configFile = config.configFile || env.FUTUREAIDE_CONFIG;
  const base = configFile ? path.dirname(path.resolve(configFile)) : directory;
  const entries = resolveClaudeFallbackHomes(config, env, base) ?? [];
  const primary = await canonical(resolveClaudeHome({ config, env }));
  const homes = new Map();
  for (const entry of entries) {
    const claudeConfigDir = await canonical(entry.claudeConfigDir);
    const key = homeKey(claudeConfigDir);
    if (!homes.has(key)) homes.set(key, { ...entry, claudeConfigDir });
  }
  const enabled = entry => entry.enabled !== false;
  if (usesExplicitClaudeHomes(config, env)) return [...homes.values()].filter(enabled);
  const configuredPrimary = homes.get(homeKey(primary));
  const first = configuredPrimary && enabled(configuredPrimary) ? configuredPrimary : { claudeConfigDir: primary };
  homes.delete(homeKey(primary));
  return [first, ...homes.values()].filter(enabled);
}

export function claudeHomesStatePath({ config, env = process.env, defaultHome, statePath }) {
  if (statePath) return statePath;
  const filename = config?.configFile || env.FUTUREAIDE_CONFIG;
  const root = filename ? path.dirname(path.resolve(filename)) : path.join(defaultHome, 'futureaide-control');
  return path.join(root, 'claude-homes-state.json');
}

async function hasStoredClaudeSignIn(home) {
  try {
    const file = path.join(home, '.credentials.json');
    if (!(await lstat(file)).isFile()) return false;
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Object.hasOwn(parsed, 'claudeAiOauth')) return true;
    const oauth = parsed.claudeAiOauth;
    return Boolean(oauth && typeof oauth === 'object'
      && [oauth.accessToken, oauth.refreshToken].some(token => typeof token === 'string' && token.trim().length > 0));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return false;
    if (error instanceof SyntaxError) return true;
    throw error;
  }
}

export async function claudeHomePool({ config = {}, env = process.env, directory = process.cwd(), statePath, platform = process.platform }) {
  if (resolveClaudeFallbackHomes(config, env, directory) === undefined) return undefined;
  const defaultHome = await canonical(resolveClaudeHome({ config, env }));
  const entries = await claudeHomeEntries(config, env, directory);
  const homes = [];
  for (const home of entries) {
    // macOS can store any Home's sign-in in Keychain. Probe auth status for each.
    if (platform === 'darwin') {
      homes.push(home);
      continue;
    }
    if (await hasStoredClaudeSignIn(home.claudeConfigDir)) homes.push(home);
  }
  if (!homes.length) throw Object.assign(new Error('No enabled Claude Home has a subscription sign-in. Run fac auth login claude-cli --claude-home PATH|LABEL.'), {
    code: entries.length ? 'claude-cli-auth-required' : 'claude-cli-no-enabled-home', authReady: false, terminal: true, notSent: true,
  });
  return { homes, defaultHome, statePath: claudeHomesStatePath({ config, env, defaultHome, statePath }),
    cooldownMs: resolveClaudeHomeCooldownMs(config) };
}

export async function readClaudeHomesState(filename) {
  let saved;
  try { saved = JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const state = { activeHome: null, exhaustedHomes: {}, sessionHomes: {}, hasSwitched: false, ...saved };
  if (process.platform === 'win32') {
    // Earlier workers kept the original path casing. Concurrent marks for the
    // same Home can therefore appear under more than one key.
    const normalized = {};
    for (const [home, mark] of Object.entries(state.exhaustedHomes)) {
      const key = homeKey(home);
      const previous = normalized[key];
      const time = mark.exhaustedAt ?? mark.cooldownUntil;
      const previousTime = previous?.exhaustedAt ?? previous?.cooldownUntil;
      if (!previous || time > previousTime || (time === previousTime && mark.cooldownUntil >= previous.cooldownUntil)) {
        normalized[key] = mark;
      }
    }
    state.exhaustedHomes = normalized;
  }
  return state;
}

export const updateClaudeHomesState = (filename, update) =>
  updateLockedHomeFile(filename, readClaudeHomesState, update);

export function selectClaudeHome(pool, state, attempted = new Set()) {
  const now = Date.now();
  const healthy = pool.homes.filter(home => !attempted.has(homeKey(home.claudeConfigDir))
    && !(state.exhaustedHomes[homeKey(home.claudeConfigDir)]?.cooldownUntil > now));
  return healthy.find(home => homeKey(home.claudeConfigDir) === homeKey(state.activeHome)) ?? healthy[0];
}

export function noAvailableClaudeHome(pool, state) {
  const now = Date.now();
  const codes = pool.homes.map(home => state.exhaustedHomes[homeKey(home.claudeConfigDir)])
    .filter(entry => entry?.cooldownUntil > now).map(entry => entry.code);
  const code = codes.includes('insufficient_quota') ? 'insufficient_quota' : codes[0] ?? 'claude-cli-no-enabled-home';
  return Object.assign(new Error('No Claude Home is available until its cooldown expires.'), { code, terminal: true, notSent: true });
}

export async function canResumeClaudeSession(home, sessionId, sessionHomes = {}, previousHome) {
  if (Object.hasOwn(sessionHomes, sessionId)) return homeKey(sessionHomes[sessionId]) === homeKey(home);
  if (previousHome) return homeKey(previousHome) === homeKey(home);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) return false;
  const projects = path.join(home, 'projects');
  let dirs;
  try { dirs = await readdir(projects, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    try { if ((await lstat(path.join(projects, dir.name, sessionId + '.jsonl'))).isFile()) return true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return false;
}

export function resolveClaudeHomeRoute(home, { config, env = process.env, resolveRoute, checkProxy } = {}) {
  const override = home?.proxy ?? home?.proxyPort;
  if (override !== undefined) {
    config = { ...config, cliRoutes: { ...config?.cliRoutes, 'claude-cli': override } };
    env = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^(?:FUTUREAIDE_CLAUDE_CLI_PROXY(?:_PORT)?|FUTUREAIDE_CLI_PROXY)$/i.test(key)));
  }
  const resolver = resolveRoute && (options => resolveRoute({ ...options, ...(home && { claudeConfigDir: home.claudeConfigDir }) }));
  return resolveCliLaunchRoute({ target: 'claude-cli', config, env, checkProxy, resolveRoute: resolver });
}

export function isHomeReadinessError(error) {
  return ['claude-cli-auth-required', 'claude-cli-auth-unsupported', 'proxy-unavailable',
    'proxy-required', 'invalid-proxy-config'].includes(error?.code);
}
