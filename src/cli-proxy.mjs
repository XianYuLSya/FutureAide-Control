// Shared CLI network route & FAswitch profile resolver for headless CLI targets
// (codex-cli, antigravity, claude-cli).
//
// Resolution priority (highest to lowest):
//   1. Explicit manual binding (env override or config.cliRoutes.<target> / target-specific proxy/port)
//      - Port number (e.g. 17913) -> http://127.0.0.1:17913
//      - URL (e.g. http://127.0.0.1:17913, socks5://127.0.0.1:7897)
//      - "direct" -> explicitly disable proxy injection
//   2. FAswitch active profile & managed proxy route (read-only from FAswitch state/runtime):
//      - state/current-profile.json + state/current-accounts.json + runtime/proxy-activation.json
//      - Cross-checks profile_id consistency and fails closed on mismatch or inactive proxy
//   3. Fallback when FAswitch is absent: inherit current environment (or fail-closed if requireProxy=true)
//
// Whenever a proxy URL is resolved (manual or FAswitch), TCP reachability is verified
// fail-closed before any CLI process is spawned; it never falls back to direct egress.
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

const CONFIGURED_SCHEME = /^[a-z][a-z\d+.-]*$/i;
const CONFIGURED_AUTHORITY_END = /[/\\?#\r\n\u2028\u2029]/;
const PROXY_LINE_BREAK = /[\r\n\u2028\u2029]/;
const PROXY_CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;
const PROXY_SCHEME = /\b(?:https?|socks(?:4a?|5h?)?):\/\//gi;
const PROXY_AUTHORITY_END = /[/\\?#()|]/;
const PROXY_TOKEN_END = /[\s/\\?#()[\]{}|]/;
const PROXY_ENDPOINT_END = /[\s/\\?#()[\]{}<>"',;|@]/;
const PROXY_CLAUSE = /[:;,]\s/;

function isValidProxyEndpoint(scheme, endpoint) {
  if (!endpoint || /[\s@/\\?#<>"'()]/.test(endpoint)) return false;
  try {
    const url = new URL(scheme + endpoint);
    // An authority-only SOCKS URL has an empty pathname in WHATWG URL.
    if (url.username || url.password || !url.hostname || (url.pathname !== '/' && url.pathname !== '')
        || url.search || url.hash) return false;
    const colon = endpoint.lastIndexOf(':');
    if (colon <= endpoint.lastIndexOf(']')) return true;
    // WHATWG URL drops default ports and accepts a bare colon.
    const port = endpoint.slice(colon + 1);
    return /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  } catch {
    return false;
  }
}

function isProxyEndpointCandidate(scheme, endpoint) {
  if (isValidProxyEndpoint(scheme, endpoint)) return true;
  const colon = endpoint.lastIndexOf(':');
  return colon > endpoint.lastIndexOf(']') && /^\d+$/.test(endpoint.slice(colon + 1))
    && isValidProxyEndpoint(scheme, endpoint.slice(0, colon));
}

function parseConfiguredProxyUrl(value) {
  const schemeEnd = value.indexOf('://');
  if (schemeEnd < 0 || !CONFIGURED_SCHEME.test(value.slice(0, schemeEnd))) return undefined;
  const scheme = value.slice(0, schemeEnd + 3);
  let start = scheme.length;
  while (value[start] === '/' || value[start] === '\\') start++;
  const authorityEnd = scanToDelimiter(value, start, value.length, CONFIGURED_AUTHORITY_END);
  const authority = value.slice(start, authorityEnd);
  const at = authority.lastIndexOf('@');
  return {
    scheme,
    extraSlashes: start - scheme.length,
    userInfo: at < 0 ? undefined : authority.slice(0, at),
    endpoint: authority.slice(at + 1),
    suffix: value.slice(authorityEnd),
  };
}

/** Split userinfo from a configured proxy URL without re-encoding the endpoint. */
export function splitProxyUrlUserInfo(value) {
  const parts = typeof value === 'string' && parseConfiguredProxyUrl(value);
  if (!parts?.userInfo || !isValidProxyEndpoint(parts.scheme, parts.endpoint)) return undefined;
  return { userInfo: parts.userInfo, safe: parts.scheme + parts.endpoint + parts.suffix };
}

/** Strip userinfo from a standalone proxy setting, including invalid endpoints. */
export function redactConfiguredProxyUrl(value) {
  if (typeof value !== 'string') return redactProxyCredentials(value);
  const trimmed = value.trim();
  const parts = parseConfiguredProxyUrl(trimmed);
  if (parts?.userInfo !== undefined) return parts.scheme + parts.endpoint + parts.suffix;
  if (!parts) {
    const at = trimmed.lastIndexOf('@');
    if (at !== -1) return trimmed.slice(at + 1) || '[redacted]';
  }
  // A line break can split malformed userinfo before its final @.
  if (parts && PROXY_LINE_BREAK.test(parts.suffix[0] ?? '') && parts.suffix.includes('@')) {
    return parts.scheme + '[redacted]';
  }
  return redactProxyCredentials(value);
}

function rejectedProxyUrlDiagnostic(value) {
  return redactConfiguredProxyUrl(value);
}

function scanToDelimiter(text, start, limit, delimiter, quotes) {
  let end = start;
  while (end < limit) {
    const quoteEnd = quotes?.get(end);
    if (quoteEnd !== undefined) end = quoteEnd + 1;
    else if (delimiter.test(text[end])) break;
    else end++;
  }
  return end;
}

function scanProxyToken(text, start, limit, delimiter, quotes) {
  let end = start;
  if (text[start] === '[') {
    const bracket = scanToDelimiter(text, start + 1, limit, PROXY_ENDPOINT_END);
    if (bracket < limit && text[bracket] === ']') end = bracket + 1;
  }
  return scanToDelimiter(text, end, limit, delimiter, quotes);
}

function proxyEndpoint(text, scheme, start, limit, quotes) {
  const firstEnd = scanProxyToken(text, start, limit, PROXY_TOKEN_END, quotes);
  const firstToken = text.slice(start, firstEnd);
  if (!firstToken) return undefined;

  let at = scanToDelimiter(text, start, firstEnd, /@/, quotes);
  const compact = at < firstEnd;
  if (!compact && (isValidProxyEndpoint(scheme, firstToken)
      || (/[;,.]$/.test(firstToken) && /^\s/.test(text[firstEnd] ?? '')
        && isValidProxyEndpoint(scheme, firstToken.slice(0, -1))))) return undefined;
  if (compact) {
    const punctuation = scanToDelimiter(text, start, at, /[;,]/, quotes);
    if (punctuation < at) {
      const head = text.slice(start, punctuation);
      const bareHead = head.lastIndexOf(':') <= head.lastIndexOf(']');
      if ((bareHead || text.slice(punctuation + 1, at).includes(':')) && isValidProxyEndpoint(scheme, head)) {
        return undefined;
      }
    }
  }
  const authorityEnd = compact ? limit : scanToDelimiter(text, firstEnd, limit, PROXY_AUTHORITY_END, quotes);
  if (!compact) at = scanToDelimiter(text, firstEnd, authorityEnd, /@/, quotes);
  for (; at < authorityEnd; at = scanToDelimiter(text, at + 1, authorityEnd, /@/, quotes)) {
    const endpointStart = at + 1;
    const endpointEnd = scanProxyToken(text, endpointStart, authorityEnd, PROXY_ENDPOINT_END);
    if (text[endpointEnd] === '@') {
      at = endpointEnd - 1;
      continue;
    }
    if (compact) {
      // An invalid port can still appear in a diagnostic for a credentialed proxy.
      return endpointEnd > endpointStart ? { endpointStart, endpointEnd } : undefined;
    }
    if (isProxyEndpointCandidate(scheme, text.slice(endpointStart, endpointEnd))) {
      return PROXY_CLAUSE.test(text.slice(firstEnd, at)) ? undefined : { endpointStart, endpointEnd };
    }
    at = Math.max(at, endpointEnd - 1);
  }
  return undefined;
}

function* proxyCredentialSpans(text) {
  const schemes = [...text.matchAll(PROXY_SCHEME)];
  for (const [index, match] of schemes.entries()) {
    const [scheme] = match;
    const start = match.index + scheme.length;
    const end = scanToDelimiter(text, start, schemes[index + 1]?.index ?? text.length, PROXY_LINE_BREAK);
    const quotes = new Map();
    let limit = start;
    let inPath = false;
    for (; limit < end; limit++) {
      const char = text[limit];
      if (char === "'") {
        const close = scanToDelimiter(text, limit + 1, end, /'/);
        if (close === end) break;
        const afterClose = text[close + 1];
        if (text[match.index - 1] === "'") {
          if ((limit !== start && text[limit - 1] !== ':') || (afterClose !== '@' && afterClose !== ':')) break;
        } else if (!quotes.size && afterClose !== '@' && isValidProxyEndpoint(scheme, text.slice(start, limit))) break;
        quotes.set(limit, close);
        limit = close;
      } else if (char === '"') {
        const atStart = limit === start;
        if (inPath || (!atStart && text[limit - 1] !== ':')) break;
        const close = scanToDelimiter(text, limit + 1, end, /"/);
        const afterClose = text[close + 1];
        if (close === end || (afterClose !== '@' && !(atStart && afterClose === ':'))) break;
        quotes.set(limit, close);
        limit = close;
      } else if (/[<>]/.test(char)) break;
      else if (CONFIGURED_AUTHORITY_END.test(char)) inPath = true;
    }
    const endpoint = proxyEndpoint(text, scheme, start, limit, quotes);
    if (endpoint) yield { urlStart: match.index, start, ...endpoint };
  }
}

/** Find credentialed proxy authorities embedded in diagnostic text. */
export function* findCredentialedProxyUrls(text) {
  for (const { urlStart, endpointEnd } of proxyCredentialSpans(text)) {
    yield text.slice(urlStart, endpointEnd);
  }
}

/** Remove proxy URL user information wherever a route is displayed. */
export function redactProxyCredentials(value) {
  const text = String(value);
  const parts = [];
  let copiedThrough = 0;
  for (const { start, endpointStart } of proxyCredentialSpans(text)) {
    parts.push(text.slice(copiedThrough, start));
    copiedThrough = endpointStart;
  }
  parts.push(text.slice(copiedThrough));
  return parts.join('');
}

export const PROXY_ENV_KEY = /^(?:http|https|all|no)_proxy$/i;
export const FALLBACK_PROXY_ENV_KEY = 'FUTUREAIDE_CLI_PROXY';
const DIRECT_VALUES = new Set(['direct', 'none', 'off', 'false']);

export const TARGET_ENV_KEYS = Object.freeze({
  'codex-cli': ['FUTUREAIDE_CODEX_CLI_PROXY', 'FUTUREAIDE_CODEX_CLI_PROXY_PORT'],
  'claude-cli': ['FUTUREAIDE_CLAUDE_CLI_PROXY', 'FUTUREAIDE_CLAUDE_CLI_PROXY_PORT'],
  'agy-cli': ['FUTUREAIDE_AGY_CLI_PROXY', 'FUTUREAIDE_AGY_CLI_PROXY_PORT', 'FUTUREAIDE_ANTIGRAVITY_PROXY', 'FUTUREAIDE_ANTIGRAVITY_PROXY_PORT'],
  antigravity: ['FUTUREAIDE_ANTIGRAVITY_PROXY', 'FUTUREAIDE_ANTIGRAVITY_PROXY_PORT'],
});

const TARGET_CONFIG_KEYS = Object.freeze({
  'codex-cli': ['codexCliProxy', 'codexCliProxyPort'],
  'claude-cli': ['claudeCliProxy', 'claudeCliProxyPort'],
  'agy-cli': ['agyCliProxy', 'agyCliProxyPort', 'antigravityProxy', 'antigravityProxyPort'],
  antigravity: ['antigravityProxy', 'antigravityProxyPort'],
});

const TARGET_FASWITCH_CLIENT = Object.freeze({
  'codex-cli': 'codex',
  'claude-cli': 'claude',
  'agy-cli': 'antigravity',
  antigravity: 'antigravity',
});

async function readJsonOptional(filePath, read = readFile) {
  try { return JSON.parse(await read(filePath, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined; return undefined; }
}

/**
 * Default FAswitch installation/data root on Windows (`%LOCALAPPDATA%\Programs\FAswitch`).
 */
export function defaultFaswitchRoot(env = process.env) {
  const fromEnv = typeof env?.FASWITCH_HOME === 'string' && env.FASWITCH_HOME.trim()
    ? env.FASWITCH_HOME.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  const localAppData = env?.LOCALAPPDATA || env?.LocalAppData
    || (process.platform === 'win32' ? path.join(homedir(), 'AppData', 'Local') : '');
  if (!localAppData) return undefined;
  return path.join(localAppData, 'Programs', 'FAswitch');
}

/**
 * Parse a manual proxy specification: port number, numeric port string, full URL,
 * "direct", or `{ proxy?, proxyUrl?, port?, mode? }`.
 */
export function normalizeProxySpec(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw Object.assign(new Error(`Invalid proxy port: ${value}`), { code: 'invalid-proxy-config' });
    }
    return { mode: 'proxy', proxyUrl: `http://127.0.0.1:${value}`, port: value };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (DIRECT_VALUES.has(trimmed.toLowerCase())) {
      return { mode: 'direct', proxyUrl: null, port: null };
    }
    if (/^\d{1,5}$/.test(trimmed)) {
      const port = Number.parseInt(trimmed, 10);
      if (port < 1 || port > 65535) {
        throw Object.assign(new Error(`Invalid proxy port: ${trimmed}`), { code: 'invalid-proxy-config' });
      }
      return { mode: 'proxy', proxyUrl: `http://127.0.0.1:${port}`, port };
    }
    const authority = parseConfiguredProxyUrl(trimmed);
    if (!authority || authority.extraSlashes || PROXY_CONTROL_CHARACTER.test(value)) {
      throw Object.assign(new Error('Invalid proxy URL: ' + rejectedProxyUrlDiagnostic(trimmed)), { code: 'invalid-proxy-config' });
    }
    let parsed;
    try { parsed = new URL(trimmed); }
    catch {
      throw Object.assign(new Error(`Invalid proxy URL: ${rejectedProxyUrlDiagnostic(trimmed)}`), { code: 'invalid-proxy-config' });
    }
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:', 'socks:'].includes(parsed.protocol)) {
      throw Object.assign(new Error(`Unsupported proxy protocol: ${parsed.protocol}`), { code: 'invalid-proxy-config' });
    }
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : (parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : NaN);
    if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error(`Proxy URL must specify a valid host and port: ${rejectedProxyUrlDiagnostic(trimmed)}`), { code: 'invalid-proxy-config' });
    }
    if ((authority.userInfo !== undefined || parsed.username || parsed.password)
        && (authority.userInfo === undefined || redactProxyCredentials(trimmed) !== redactConfiguredProxyUrl(trimmed))) {
      throw Object.assign(new Error('Invalid proxy URL: ' + rejectedProxyUrlDiagnostic(trimmed)
        + '. Encode spaces in credentials as %20 or enclose the password in single quotes.'), { code: 'invalid-proxy-config' });
    }
    return { mode: 'proxy', proxyUrl: trimmed, port };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.mode === 'string' && DIRECT_VALUES.has(value.mode.trim().toLowerCase())) {
      return { mode: 'direct', proxyUrl: null, port: null };
    }
    const inner = value.proxyUrl ?? value.proxy ?? value.port;
    if (inner !== undefined) return normalizeProxySpec(inner);
    return undefined;
  }
  throw Object.assign(new Error('Proxy configuration must be a port, URL, "direct", or route object.'), { code: 'invalid-proxy-config' });
}

/**
 * Fail-closed TCP reachability check for a proxy endpoint (e.g. http://127.0.0.1:17913).
 */
export async function checkProxyReachable(proxyUrl, { timeoutMs = 1500 } = {}) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) {
    return { ok: false, host: null, port: null, error: 'Proxy URL is empty or missing.' };
  }
  let parsed;
  try { parsed = new URL(proxyUrl.trim()); }
  catch (error) {
    return { ok: false, host: null, port: null, error: `Invalid proxy URL: ${error?.message ?? error}` };
  }
  const host = parsed.hostname;
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : (parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : NaN);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, host: host || null, port: null, error: `Proxy URL must include a valid host and port: ${rejectedProxyUrlDiagnostic(proxyUrl.trim())}` };
  }
  const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1500;
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(boundedTimeout);
    socket.once('connect', () => finish({ ok: true, host, port, error: null }));
    socket.once('timeout', () => finish({
      ok: false, host, port,
      error: `Proxy TCP probe timed out after ${boundedTimeout}ms (${host}:${port}).`,
    }));
    socket.once('error', error => finish({
      ok: false, host, port,
      error: String(error?.message || error?.code || error),
    }));
  });
}

/**
 * Read active profile & managed proxy route from FAswitch 3.2 runtime state (read-only).
 * Never reads or copies any account credentials.
 */
export async function readFaswitchRoute({
  client = 'codex',
  faswitchHome,
  env = process.env,
  read = readFile,
} = {}) {
  const root = (typeof faswitchHome === 'string' && faswitchHome.trim())
    ? path.resolve(faswitchHome.trim())
    : defaultFaswitchRoot(env);
  if (!root) return { present: false };

  const [currentProfile, currentAccounts, proxyActivation] = await Promise.all([
    readJsonOptional(path.join(root, 'state', 'current-profile.json'), read),
    readJsonOptional(path.join(root, 'state', 'current-accounts.json'), read),
    readJsonOptional(path.join(root, 'runtime', 'proxy-activation.json'), read),
  ]);

  if (!currentProfile && !currentAccounts && !proxyActivation) {
    return { present: false };
  }

  const active = currentProfile?.active && typeof currentProfile.active === 'object' ? currentProfile.active : null;
  const activeProfileId = typeof active?.profile_id === 'string' && active.profile_id.trim() ? active.profile_id.trim() : null;
  const activeProfileName = typeof active?.name === 'string' && active.name.trim() ? active.name.trim() : null;
  const activeProfileKey = typeof active?.profile_key === 'string' && active.profile_key.trim() ? active.profile_key.trim() : null;
  const codexHome = typeof currentProfile?.roots?.home === 'string' && path.isAbsolute(currentProfile.roots.home)
    ? currentProfile.roots.home : null;

  const clientAccount = client && currentAccounts && typeof currentAccounts[client] === 'object'
    ? currentAccounts[client] : null;
  if (client === 'antigravity' && !clientAccount) {
    // FAswitch profile proxies isolate OpenAI/Anthropic accounts unless an explicit
    // antigravity client entry is present; do not hijack agy-cli onto codex/claude routes.
    return { present: false };
  }
  const clientProfileId = typeof clientAccount?.profile_id === 'string' && clientAccount.profile_id.trim()
    ? clientAccount.profile_id.trim() : null;

  const expectedProfileId = clientProfileId ?? activeProfileId;
  const activationProfileId = typeof proxyActivation?.profile_id === 'string' && proxyActivation.profile_id.trim()
    ? proxyActivation.profile_id.trim() : null;
  const activationPort = Number(proxyActivation?.port);
  const activationState = typeof proxyActivation?.state === 'string' ? proxyActivation.state.trim().toLowerCase() : null;
  const node = typeof proxyActivation?.node === 'string' && proxyActivation.node.trim() ? proxyActivation.node.trim() : null;
  const proxyPid = Number.isSafeInteger(proxyActivation?.pid) ? proxyActivation.pid : null;

  if (!proxyActivation || activationState !== 'active' || !Number.isInteger(activationPort) || activationPort < 1 || activationPort > 65535) {
    return {
      present: true,
      ok: false,
      code: 'faswitch-proxy-inactive',
      source: 'faswitch',
      profileId: expectedProfileId,
      profileName: activeProfileName,
      profileKey: activeProfileKey,
      port: Number.isInteger(activationPort) ? activationPort : null,
      proxyUrl: null,
      node,
      codexHome,
      error: `FAswitch active proxy is not running for profile ${activeProfileName ?? expectedProfileId ?? '(unknown)'} (state=${activationState ?? 'missing'}). Open FAswitch and activate the profile proxy, or bind a manual port in config.json.`,
    };
  }

  if (expectedProfileId && activationProfileId && expectedProfileId !== activationProfileId) {
    return {
      present: true,
      ok: false,
      code: 'faswitch-profile-mismatch',
      source: 'faswitch',
      profileId: expectedProfileId,
      activeProxyProfileId: activationProfileId,
      profileName: activeProfileName,
      profileKey: activeProfileKey,
      port: activationPort,
      proxyUrl: null,
      node,
      codexHome,
      error: `FAswitch profile mismatch: active ${client} profile (${activeProfileName ?? expectedProfileId}) does not match active proxy profile (${activationProfileId}). Wait for profile switch to finish or re-activate in FAswitch.`,
    };
  }

  const proxyUrl = `http://127.0.0.1:${activationPort}`;
  return {
    present: true,
    ok: true,
    source: 'faswitch',
    mode: 'proxy',
    proxyUrl,
    port: activationPort,
    profileId: activationProfileId ?? expectedProfileId,
    profileName: activeProfileName,
    profileKey: activeProfileKey,
    node,
    proxyPid,
    codexHome,
  };
}

function findManualOverride(target, config, env) {
  const envKeys = TARGET_ENV_KEYS[target] ?? [];
  for (const key of [...envKeys, FALLBACK_PROXY_ENV_KEY]) {
    const raw = env?.[key];
    if (typeof raw === 'string' && raw.trim()) {
      return { raw: raw.trim(), from: `env:${key}` };
    }
  }
  const routeEntry = config?.cliRoutes?.[target]
    ?? (target === 'agy-cli' ? config?.cliRoutes?.antigravity : undefined);
  if (routeEntry !== undefined) {
    return {
      raw: routeEntry,
      from: config?.cliRoutes?.[target] !== undefined ? `config:cliRoutes.${target}` : 'config:cliRoutes.antigravity',
    };
  }
  const cfgKeys = TARGET_CONFIG_KEYS[target] ?? [];
  for (const key of cfgKeys) {
    if (config?.[key] !== undefined) {
      return { raw: config[key], from: `config:${key}` };
    }
  }
}

/**
 * Resolve the effective network route & FAswitch profile for a headless CLI target.
 * Enforces fail-closed TCP reachability whenever a proxy URL is selected.
 */
export async function resolveCliRoute({
  target = 'codex-cli',
  client = TARGET_FASWITCH_CLIENT[target] ?? 'codex',
  config = {},
  env = process.env,
  checkProxy = checkProxyReachable,
  read = readFile,
  requireProxy = false,
} = {}) {
  const manual = findManualOverride(target, config, env);
  if (manual) {
    let spec;
    try { spec = normalizeProxySpec(manual.raw); }
    catch (error) {
      return {
        ok: false,
        code: error.code ?? 'invalid-proxy-config',
        source: 'manual',
        configuredVia: manual.from,
        error: error.message,
      };
    }
    if (spec?.mode === 'direct' || (!spec && !requireProxy)) {
      return {
        ok: true,
        source: 'manual',
        configuredVia: manual.from,
        mode: 'direct',
        ...(!spec ? { implicitDirect: true } : {}),
        proxyUrl: null,
        port: null,
        proxyReachable: null,
        profileName: null,
        profileId: null,
      };
    }
    if (spec?.mode === 'proxy') {
      const probe = await checkProxy(spec.proxyUrl);
      const reachable = Boolean(probe.ok);
      return {
        ok: reachable,
        source: 'manual',
        configuredVia: manual.from,
        mode: 'proxy',
        proxyUrl: spec.proxyUrl,
        port: spec.port,
        proxyReachable: reachable,
        profileName: null,
        profileId: null,
        ...(!reachable ? {
          code: 'proxy-unavailable',
          error: `Bound proxy ${redactConfiguredProxyUrl(spec.proxyUrl)} (${manual.from}) is unreachable: ${redactProxyCredentials(probe.error)}`,
        } : {}),
      };
    }
  }

  const faswitch = await readFaswitchRoute({
    client,
    faswitchHome: config?.faswitchHome,
    env,
    read,
  });
  if (faswitch.present) {
    if (!faswitch.ok) return faswitch;
    const probe = await checkProxy(faswitch.proxyUrl);
    if (!probe.ok) {
      return {
        ...faswitch,
        ok: false,
        code: 'proxy-unavailable',
        proxyReachable: false,
        error: `FAswitch profile ${faswitch.profileName ?? faswitch.profileId ?? ''} proxy ${redactConfiguredProxyUrl(faswitch.proxyUrl)} is unreachable: ${redactProxyCredentials(probe.error)}`,
      };
    }
    return { ...faswitch, ok: true, proxyReachable: true };
  }

  if (!requireProxy && (target === 'agy-cli' || target === 'antigravity')
      && env === process.env && checkProxy === checkProxyReachable) {
    const hasExistingEnvProxy = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']
      .some(key => typeof env?.[key] === 'string' && env[key].trim());
    if (!hasExistingEnvProxy) {
      const localClashUrl = 'http://127.0.0.1:7897';
      const localProbe = await checkProxy(localClashUrl, { timeoutMs: 300 });
      if (localProbe.ok) {
        return {
          ok: true,
          source: 'local-proxy',
          mode: 'proxy',
          proxyUrl: localClashUrl,
          port: 7897,
          proxyReachable: true,
          profileName: null,
          profileId: null,
        };
      }
    }
  }

  if (requireProxy) {
    return {
      ok: false,
      code: 'proxy-required',
      source: 'none',
      mode: 'none',
      proxyUrl: null,
      port: null,
      proxyReachable: false,
      error: `No manual proxy or FAswitch active route was found for ${target}. Bind a port in config.json (cliRoutes.${target}) or activate a profile in FAswitch.`,
    };
  }

  return {
    ok: true,
    source: 'inherit',
    mode: 'inherit',
    proxyUrl: null,
    port: null,
    proxyReachable: null,
    profileName: null,
    profileId: null,
  };
}

function mergeNoProxy(existing, proxied) {
  const parts = ['127.0.0.1', 'localhost', '::1'];
  if (typeof existing === 'string' && existing.trim()) {
    for (const item of existing.split(',').map(s => s.trim()).filter(Boolean)) {
      if (proxied && (item.includes('*') || item === '.' || /\/0+$/.test(item))) continue;
      if (!parts.some(p => p.toLowerCase() === item.toLowerCase())) parts.push(item);
    }
  }
  return parts.join(',');
}

/**
 * Construct a clean child environment for a CLI process based on its resolved route.
 * Strips all proxy variable case variants when route is `proxy` or `direct`, sets both
 * uppercase and lowercase proxy vars for Rust/Go/Node CLIs, and pins loopback NO_PROXY.
 * Only the base environment supplies bypass entries for a bound route.
 */
export function buildCliProxyEnv(baseEnv = process.env, route = {}, ...extraEnvs) {
  const result = {};
  const stripExisting = route?.mode === 'proxy' || route?.mode === 'direct';
  let existingNoProxy = '';
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (/^no_proxy$/i.test(key) && typeof value === 'string' && value.trim()) {
      existingNoProxy = existingNoProxy ? `${existingNoProxy},${value.trim()}` : value.trim();
    }
    if (/^futureaide_antigravity_caller_token_file$/i.test(key)) continue;
    if (stripExisting && PROXY_ENV_KEY.test(key)) continue;
    if (value !== undefined) result[key] = value;
  }
  if (typeof route?.codexHome === 'string' && route.codexHome.trim() && !result.CODEX_HOME) {
    result.CODEX_HOME = route.codexHome;
  }
  for (const extra of extraEnvs) {
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) continue;
    for (const [key, value] of Object.entries(extra)) {
      if (/^futureaide_antigravity_caller_token_file$/i.test(key)) continue;
      if (stripExisting && PROXY_ENV_KEY.test(key)) continue;
      if (value != null) result[key] = String(value);
    }
  }
  const noProxy = mergeNoProxy(existingNoProxy, route?.mode === 'proxy');
  if (route?.mode === 'proxy' && typeof route.proxyUrl === 'string' && route.proxyUrl.trim()) {
    const proxy = route.proxyUrl.trim();
    result.HTTP_PROXY = proxy;
    result.HTTPS_PROXY = proxy;
    result.ALL_PROXY = proxy;
    result.http_proxy = proxy;
    result.https_proxy = proxy;
    result.all_proxy = proxy;
    result.NO_PROXY = noProxy;
    result.no_proxy = noProxy;
  } else if (route?.mode === 'direct') {
    result.NO_PROXY = noProxy;
    result.no_proxy = noProxy;
  }
  return result;
}

/** Compact non-secret route summary suitable for `futureaide_status` diagnostics. */
export function publicRouteSummary(route) {
  if (!route || typeof route !== 'object') return undefined;
  const profile = route.profileName ?? route.profile;
  const proxy = route.proxyUrl ?? route.proxy;
  return {
    source: route.source ?? 'inherit',
    mode: route.mode ?? null,
    ...(profile ? { profile } : {}),
    ...(route.profileId ? { profileId: route.profileId } : {}),
    ...(route.port ? { port: route.port } : {}),
    ...(proxy ? { proxy: redactConfiguredProxyUrl(proxy) } : {}),
    ...(route.node ? { node: route.node } : {}),
    ...(route.configuredVia ? { configuredVia: route.configuredVia } : {}),
    ...(route.proxyReachable !== undefined && route.proxyReachable !== null ? { proxyReachable: route.proxyReachable } : {}),
  };
}
