// Headless CLI routes require an explicit proxy binding or direct connection.
// Local endpoints must pass protocol and listener ownership checks.
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { probeProxyProtocol, PROXY_PROTOCOLS, proxyCredentials } from './cli-proxy-protocol.mjs';
import { ensureProxyLaunched, proxyLaunchFor } from './proxy-launch.mjs';

const exec = promisify(execFile);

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

const invalidProxy = message => Object.assign(new Error(message), { code: 'invalid-proxy-config' });
const unbracket = host => host.replace(/^\[|\]$/g, '');

function parseProxyEndpoint(value) {
  const parsed = URL.parse(value);
  if (!parsed) throw invalidProxy('Invalid proxy URL: ' + redactConfiguredProxyUrl(value));
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) throw invalidProxy(`Unsupported proxy protocol: ${parsed.protocol}`);
  const hostname = unbracket(parsed.hostname);
  const port = Number(parsed.port || { 'http:': 80, 'https:': 443 }[parsed.protocol]);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalidProxy('Proxy URL must specify a valid host and port: ' + redactConfiguredProxyUrl(value));
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash
      || !isValidProxyEndpoint(parsed.protocol + '//', parseConfiguredProxyUrl(value)?.endpoint)) {
    throw invalidProxy('Invalid proxy URL. Specify a proxy authority without a path, query or fragment.');
  }
  if (parsed.protocol === 'socks4:' && net.isIPv6(hostname)) {
    throw invalidProxy('SOCKS4 requires an IPv4 address or a hostname.');
  }
  if (isUnspecifiedAddress(canonicalAddress(hostname))) throw invalidProxy('Proxy URL must specify a destination address.');
  let credentials;
  try { credentials = proxyCredentials(parsed); }
  catch { throw invalidProxy('Invalid credentials for the configured proxy protocol.'); }
  return { hostname, port, protocol: parsed.protocol, credentials };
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
    if (trimmed.toLowerCase() === 'direct') {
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
      throw invalidProxy('Invalid proxy URL: ' + redactConfiguredProxyUrl(trimmed));
    }
    const { port } = parseProxyEndpoint(trimmed);
    if (authority.userInfo !== undefined && (!authority.userInfo || redactProxyCredentials(trimmed) !== redactConfiguredProxyUrl(trimmed))) {
      throw invalidProxy('Invalid proxy URL: ' + redactConfiguredProxyUrl(trimmed)
        + '. Encode spaces in credentials as %20 or enclose the password in single quotes.');
    }
    return { mode: 'proxy', proxyUrl: trimmed, port };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const mode = typeof value.mode === 'string' ? value.mode.trim().toLowerCase() : value.mode;
    if (mode === 'direct') {
      return { mode: 'direct', proxyUrl: null, port: null };
    }
    if (mode !== undefined && mode !== 'proxy') throw invalidProxy('Invalid proxy route mode.');
    const inner = value.proxyUrl ?? value.proxy ?? value.port;
    const spec = normalizeProxySpec(inner);
    if (mode === 'proxy' && spec?.mode !== 'proxy') throw invalidProxy('A proxy route requires an explicit proxy endpoint.');
    if (spec?.mode === 'proxy' && (value.proxyUrl != null || value.proxy != null) && value.port != null) {
      const port = typeof value.port === 'string' && /^\d{1,5}$/.test(value.port.trim()) ? Number(value.port) : value.port;
      if (port !== spec.port) throw invalidProxy('Proxy URL and route port disagree.');
    }
    return spec;
  }
  throw Object.assign(new Error('Proxy configuration must be a port, URL, "direct", or route object.'), { code: 'invalid-proxy-config' });
}

function canonicalAddress(host) {
  const address = unbracket(host).split('%')[0];
  if (!net.isIPv6(address)) return address;
  const canonical = unbracket(new URL(`http://[${address}]`).hostname);
  const mapped = /^::ffff:([a-f\d]+):([a-f\d]+)$/.exec(canonical);
  return mapped ? mapped.slice(1).flatMap(word => {
    const number = Number.parseInt(word, 16);
    return [number >> 8, number & 255];
  }).join('.') : canonical;
}

function isLocalAddress(address) {
  return address.startsWith('127.') || address === '::1'
    || Object.values(networkInterfaces()).some(entries => entries?.some(entry => canonicalAddress(entry.address) === address));
}

function isUnspecifiedAddress(address) {
  return address === '0.0.0.0' || address === '::';
}

async function listenerPid(address, port, signal) {
  const { stdout } = await exec('netstat.exe', ['-ano'], {
    signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  const wildcard = net.isIPv6(address) ? '::' : '0.0.0.0';
  const exact = new Set();
  const any = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const row = /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/i.exec(line);
    if (!row) continue;
    const endpoint = row[1];
    const colon = endpoint.lastIndexOf(':');
    const pid = Number(row[2]);
    if (Number(endpoint.slice(colon + 1)) !== port || pid <= 0) continue;
    const local = canonicalAddress(endpoint.slice(0, colon));
    if (local === address) exact.add(pid);
    else if (local === wildcard) any.add(pid);
  }
  const owners = new Set([...exact, ...any]);
  if (owners.size !== 1) return null;
  const [pid] = owners;
  try { process.kill(pid, 0); }
  catch { return null; }
  return pid;
}

function beforeAbort(pending, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

async function verifyEndpoint(proxyUrl, { timeoutMs = 8000, expectedPid, expectedPort, injectedProbe } = {}) {
  let endpoint;
  try {
    const spec = typeof proxyUrl === 'string' && normalizeProxySpec(proxyUrl);
    if (spec?.mode !== 'proxy' || !proxyUrl.includes('://')) throw invalidProxy('Invalid proxy URL.');
    endpoint = parseProxyEndpoint(spec.proxyUrl);
    if (expectedPort !== undefined && expectedPort !== endpoint.port) throw invalidProxy('Proxy URL and route port disagree.');
    if (expectedPid !== undefined && (!Number.isSafeInteger(expectedPid) || expectedPid <= 0)) {
      throw invalidProxy('The route requires a valid proxy PID.');
    }
  } catch (error) {
    return { ok: false, host: null, port: null, code: 'invalid-proxy-config', error: error.message };
  }
  const { hostname: host, port } = endpoint;
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.ceil(timeoutMs), 2 ** 31 - 1) : 8000;
  const signal = AbortSignal.timeout(budget);
  let listening = false;
  const unavailable = error => ({ ok: false, host, port, code: 'proxy-unavailable', error, ...(listening ? { listening } : {}) });
  const ready = listenerPid => ({ ok: true, host, port, error: null, ...(listenerPid ? { listenerPid } : {}) });
  async function simulateProbe() {
    const result = await beforeAbort(Promise.resolve().then(() => injectedProbe(proxyUrl)), signal);
    return result?.ok === true;
  }
  try {
    // Existing harnesses substitute a whole manual endpoint probe.
    if (injectedProbe && expectedPid === undefined) {
      return await simulateProbe() ? ready() : unavailable('The supplied proxy probe reported the endpoint unavailable.');
    }
    const records = net.isIP(host) ? [{ address: host }] : await beforeAbort(lookup(host, { all: true }), signal);
    const addresses = new Set(records.map(record => canonicalAddress(record.address)));
    let reason = 'The proxy hostname has no usable address.';
    for (const address of addresses) {
      if (isUnspecifiedAddress(address)) continue;
      const local = isLocalAddress(address);
      try {
        if (expectedPid !== undefined && !local) return unavailable('The expected proxy PID must own a local listener.');
        const owner = local ? await listenerPid(address, port, signal) : null;
        if (owner) listening = true;
        if (local && (!owner || (expectedPid !== undefined && owner !== expectedPid))) {
          reason = 'The local proxy listener has no verified owning PID.';
          continue;
        }
        if (injectedProbe) {
          if (!await simulateProbe()) return unavailable('The supplied proxy probe reported the endpoint unavailable.');
        } else {
          await probeProxyProtocol({ ...endpoint, address, local, signal });
        }
        if (local && await listenerPid(address, port, signal) !== owner) {
          return unavailable('The local proxy listener changed during the protocol probe.');
        }
        return ready(owner);
      } catch {
        reason = 'The endpoint did not complete the configured proxy protocol or listener verification.';
        if (signal.aborted) break;
      }
    }
    return unavailable(signal.aborted ? `Proxy readiness probe timed out after ${budget}ms.` : reason);
  } catch {
    return unavailable(signal.aborted ? `Proxy readiness probe timed out after ${budget}ms.` : 'Proxy readiness could not be verified.');
  }
}

/** Fresh readiness check. Pass expectedPid and expectedPort for a bound local route. */
export function checkProxyReachable(proxyUrl, options) {
  const { timeoutMs, expectedPid, expectedPort } = options ?? {};
  return verifyEndpoint(proxyUrl, { timeoutMs, expectedPid, expectedPort });
}

function findManualOverride(target, config, env) {
  const envKeys = TARGET_ENV_KEYS[target] ?? [];
  for (const key of envKeys) {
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

// A bound proxy on this machine with a proxyLaunch entry and no listener is started once;
// every route resolving it meanwhile waits for the same readiness probe.
async function startBoundProxy({ config, spec, probe, check, launchProxy, proxyLockDir }) {
  let launch;
  try { launch = proxyLaunchFor(config, spec.proxyUrl, spec.port); }
  catch (error) { return { probe, note: ` ${error.message}` }; }
  if (!launch) return { probe, note: '' };
  if (probe.listening) return { probe, note: ` Another process holds port ${spec.port}, so ${launch.command} was not started.` };
  const started = await ensureProxyLaunched({ port: spec.port, spec: launch, probe: check, lockDir: proxyLockDir,
    ...(launchProxy ? { launch: launchProxy } : {}) });
  const result = started.probe ?? probe;
  const proxyLaunched = started.launched ? { pid: started.launched.pid } : undefined;
  if (result.ok) return { probe: result, note: '', proxyLaunched };
  const note = started.launchError ? ` Starting ${launch.command} failed: ${started.launchError.message}`
    : started.launched ? ` Started ${launch.command}, but it was not ready within ${launch.startupTimeoutMs}ms.`
    : started.lockHeld ? ` Another process took port ${spec.port} but did not answer as a proxy within ${launch.startupTimeoutMs}ms.`
    : ` Another FutureAide process was starting ${launch.command}; it was not ready within ${launch.startupTimeoutMs}ms.`;
  return { probe: result, note, proxyLaunched };
}

/**
 * Resolve the effective network route for a headless CLI target.
 * Both a missing binding and an unready proxy fail closed; an unready local proxy with a
 * proxyLaunch entry is started first.
 */
export async function resolveCliRoute({
  target = 'codex-cli',
  config = {},
  env = process.env,
  checkProxy = checkProxyReachable,
  launchProxy,
  proxyLockDir = tmpdir(),
} = {}) {
  const injectedProbe = checkProxy === checkProxyReachable ? undefined : checkProxy;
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
    if (spec?.mode === 'direct') {
      return {
        ok: true,
        source: 'manual',
        configuredVia: manual.from,
        mode: 'direct',
        proxyUrl: null,
        port: null,
        proxyReachable: null,
        profileName: null,
        profileId: null,
      };
    }
    if (spec?.mode === 'proxy') {
      const check = () => verifyEndpoint(spec.proxyUrl, { expectedPort: spec.port, injectedProbe });
      let probe = await check();
      let note = '', proxyLaunched;
      if (!probe.ok && probe.code === 'proxy-unavailable') {
        ({ probe, note, proxyLaunched } = await startBoundProxy({ config, spec, probe, check, launchProxy, proxyLockDir }));
      }
      return {
        ok: probe.ok,
        source: 'manual',
        configuredVia: manual.from,
        mode: 'proxy',
        proxyUrl: spec.proxyUrl,
        port: spec.port,
        proxyReachable: probe.ok,
        profileName: null,
        profileId: null,
        ...(probe.listenerPid ? { proxyPid: probe.listenerPid } : {}),
        ...(proxyLaunched ? { proxyLaunched } : {}),
        ...(!probe.ok ? {
          code: probe.code,
          error: `Bound proxy ${redactConfiguredProxyUrl(spec.proxyUrl)} (${manual.from}) is not ready: ${probe.error}${note}`,
        } : {}),
      };
    }
  }

  return {
    ok: false,
    code: 'proxy-required',
    source: 'none',
    mode: 'none',
    proxyUrl: null,
    port: null,
    proxyReachable: false,
    error: `No proxy binding was found for ${target}. Bind an endpoint or explicitly select direct in cliRoutes.${target}.`,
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

/** Compact non-secret route summary suitable for `fac_status` diagnostics. */
export function publicRouteSummary(route) {
  if (!route || typeof route !== 'object') return undefined;
  const profile = route.profileName ?? route.profile;
  const proxy = route.proxyUrl ?? route.proxy;
  return {
    source: route.source ?? 'none',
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
