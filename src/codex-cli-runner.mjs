// Headless Codex CLI (`codex exec --json`) runner utilities for FutureAide Control.
//
// Runs one detached worker per turn inside the agent's private request directory,
// following the same durable snapshot, heartbeat, fail-closed proxy enforcement, and
// Windows CIM process-tree cancellation architecture as claude-cli-runner.mjs.
//
// Each probe and turn requires an explicit direct route or a verified proxy.
// buildCliProxyEnv isolates child proxy settings and preserves loopback NO_PROXY.
import { COMPACT_SWITCH_SERVER, managedCompactSwitchServer } from './compact-switch-managed.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, lstat, mkdir, open, readFile, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  buildCliProxyEnv, findCredentialedProxyUrls, redactConfiguredProxyUrl, redactProxyCredentials,
  publicRouteSummary, splitProxyUrlUserInfo,
} from './cli-proxy.mjs';
import { cliLaunchConfig, cliTurnConfig, loadConfig, prepareCliTurnRoute, recheckCliProbeRoute, resolveCliLaunchRoute, resolveCliTransientConfig, resolveCodexFallbackHomes,
  resolveCodexHomeCooldownMs, usesExplicitCodexHomes } from './config.mjs';
import { managedCliEnv } from './managed-cli-policy.mjs';
import { carryCliAttemptHistory, classifyCliFailure, cliCallbackTool, clearCliAttemptLogs, hasSpecificCliFailure } from './cli-transient-retry.mjs';
import { attachCurrentProcessToJobCage, headlessWorkerEnvironment, killProcessCage, killVerifiedProcessTree, spawnHeadlessWorker, withWorkerAdmission } from './process-cage.mjs';
import { replaceStateFile } from './replace-state-file.mjs';
import { modelTurnError } from './control-errors.mjs';
import {
  ANONYMOUS_WAIT_ID, addInFlightWait, clearInFlightWaits, isWaitInvocation, removeInFlightWait,
} from './wait-invocation.mjs';

const CODEX_QUOTA_PATTERN = /\b(?:insufficient_quota|hit your limit|out of extra usage|no_healthy_account|usage_limit_reached|billing_hard_limit_reached|quota_exceeded|(?:hit|reached) your (?:[\w-]+ )?limit|(?:usage|5-hour|weekly) limit reached|exceeded your current quota|out of credits|plan usage limit)\b/i;
const CODEX_RATE_LIMIT_PATTERN = /\b(?:rate_limit_exceeded|rate_limit_error)\b/i;
const CODEX_AUTH_FAILURE = /\b(?:not\s+logged\s+in|needs?\s+a\s+login|codex-cli-auth-required|authentication[_\s](?:required|error)|invalid_api_key|401\s+unauthorized)\b/i;
const CODEX_WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;

function validWeeklyReset(at, exhaustedAt) {
  return Number.isSafeInteger(at) && Number.isSafeInteger(exhaustedAt)
    && at > exhaustedAt && at <= exhaustedAt + CODEX_WEEKLY_WINDOW_MINUTES * 60_000;
}

function codexWeeklyReset(error, exhaustedAt) {
  if (error?.type !== 'usage_limit_reached' || error.limit_window_minutes !== CODEX_WEEKLY_WINDOW_MINUTES
      || !Number.isSafeInteger(error.resets_at)) return undefined;
  const at = error.resets_at * 1000;
  if (validWeeklyReset(at, exhaustedAt)) return at;
}

function codexWeeklyResetFromText(text, exhaustedAt) {
  if (typeof text !== 'string' || !text.includes('usage_limit_reached')) return undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('usage_limit_reached')) continue;
    const body = line.trim().replace(/^(?:HTTP\s+)?429\s*:\s*/i, '');
    try {
      const at = codexWeeklyReset(JSON.parse(body)?.error, exhaustedAt);
      if (at !== undefined) return at;
    } catch { /* The CLI can emit a human-readable retry hint instead of the response body. */ }
  }
}

function recordCodexWeeklyReset(state, error, text) {
  const exhaustedAt = Date.now();
  const reset = codexWeeklyReset(error, exhaustedAt) ?? codexWeeklyResetFromText(text, exhaustedAt);
  if (reset !== undefined && state.weeklyResetAt === undefined) {
    state.weeklyResetAt = reset;
    state.weeklyResetExhaustedAt = exhaustedAt;
  }
  return reset;
}

export function quotaTurnError(code, message, { explicitOnly = false } = {}) {
  const error = modelTurnError({ kind: 'error', error: { code, message } });
  if (CODEX_QUOTA_PATTERN.test(error.code) || CODEX_QUOTA_PATTERN.test(code) || CODEX_QUOTA_PATTERN.test(message)
      || (!explicitOnly && (code === 'rate_limit' || CODEX_RATE_LIMIT_PATTERN.test(code) || CODEX_RATE_LIMIT_PATTERN.test(message)))) {
    return { ...error, code: 'insufficient_quota', message: 'The model provider reports insufficient quota.' };
  }
}

export function previousTurnActivity(step) {
  return typeof step === 'string' && step && !/^(?:错误:|回合已完成)/u.test(step) ? step : undefined;
}

const execFileAsync = promisify(execFile);

export const CODEX_CLI_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const DEFAULT_CODEX_SERVICE_TIER = null;
export const CODEX_SERVICE_TIER_ENV = 'FUTUREAIDE_CODEX_SERVICE_TIER';
export const DEFAULT_CODEX_CALLBACK_SERVER = 'fac';
export const MAX_MESSAGE_TEXT = 8000;
export const MAX_LAST_STEP_CHARS = 50;
const MAX_SHELL_TOOL_COMMAND_CHARS = 80;
export const MAX_STORED_MESSAGES = 400;
export const WORKER_HEARTBEAT_MS = 2000;
export const LOST_HEARTBEAT_MS = 120000;
export const CANCEL_CONFIRM_MS = 10000;
export const PROBE_TIMEOUT_MS = 20000;
const IDENTITY_TIMEOUT_MS = 20000;

export const CODEX_TURN_FILES = Object.freeze({
  owner: 'owner.json',
  workerPid: 'worker-pid.json',
  turn: 'turn.json',
  prompt: 'prompt.txt',
  stdout: 'stdout.stream.jsonl',
  stderr: 'stderr.log',
  workerStderr: 'worker.stderr.log',
  state: 'state.json',
  terminal: 'terminal.json',
  cancel: 'cancel.json',
});

export const CODEX_WORKER_ERROR_PREFIX = 'codex-cli-worker: ';
export const TERMINAL_STATES = Object.freeze(['ended', 'completed', 'failed', 'cancelled']);

const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });

async function readJson(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error; }
}

function unreadableTurnRecord(file, error) {
  return fail(error.code, `Codex CLI ${file} record could not be read (${error.code ?? error.name}).`);
}

export async function readTurnRecord(directory, file, { required = false } = {}) {
  let text;
  try { text = await readFile(path.join(directory, file), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' && !required) return undefined;
    throw unreadableTurnRecord(file, error);
  }
  return parseTurnRecord(text, file);
}

function parseTurnRecord(text, file) {
  try { return JSON.parse(text); }
  catch {
    const error = new SyntaxError(`Codex CLI ${file} record contains invalid JSON.`);
    // These records are atomically replaced JSON objects. An unfinished object
    // can still be read again without deciding that the request has ended.
    const record = text.trim();
    if (record && (!record.startsWith('{') || record.endsWith('}'))) error.completeRecordFile = file;
    throw error;
  }
}

async function isRegularFile(candidate) {
  try { return (await lstat(candidate)).isFile(); }
  catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false; throw error; }
}

export function isCodexStateFileBusy(error) {
  return process.platform === 'win32' && error?.syscall === 'rename'
    && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
}

const codexAttemptState = new AsyncLocalStorage();

export async function writeJsonFile(directory, name, value, { retryMs = 0, mode, diagnostics } = {}) {
  // The single-attempt worker publishes here. Hold a retryable result until the
  // worker finishes cleaning up, so observers never see the logical turn end early.
  const attempt = codexAttemptState.getStore();
  if ((name === CODEX_TURN_FILES.state || name === CODEX_TURN_FILES.terminal) && typeof value.state === 'string') {
    if (attempt?.directory === directory) {
      if (await attempt.beforePublish?.(value)) return;
      diagnostics = attempt.diagnostics;
      if (value.phase === 'exited') diagnostics = await codexAttemptDiagnostics(directory, diagnostics);
    }
    if (!diagnostics) {
      const turn = await readTurnRecord(directory, CODEX_TURN_FILES.turn);
      diagnostics = await snapshotDiagnosticContext(directory, { ...turn, route: turn?.route ?? value.route }, value);
    }
    value = redactCodexSnapshot(value, diagnostics);
  }
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, name);
  const temporary = target + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {
      encoding: 'utf8',
      ...(mode !== undefined ? { mode } : {}),
    });
    const deadline = performance.now() + retryMs;
    for (;;) {
      try { return await replaceStateFile(temporary, target); }
      catch (error) {
        const remaining = deadline - performance.now();
        if (!isCodexStateFileBusy(error) || remaining <= 0) throw error;
        await delay(Math.min(100, remaining));
      }
    }
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function recordedWorkerPid(turn, state) {
  for (const value of [turn?.workerPid, state?.workerPid]) {
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return null;
}

export function normalizeCliSpec(cli) {
  if (typeof cli === 'string' && cli.trim()) {
    const trimmed = cli.trim();
    if (/\.(mjs|cjs|js)$/i.test(trimmed)) return { command: process.execPath, prefixArgs: [trimmed] };
    return { command: trimmed, prefixArgs: [] };
  }
  if (cli && typeof cli === 'object' && typeof cli.command === 'string' && cli.command.trim()) {
    const prefixArgs = Array.isArray(cli.prefixArgs) ? cli.prefixArgs.map(String) : [];
    return { command: cli.command.trim(), prefixArgs };
  }
  return undefined;
}


function toNonNegInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

export function normalizeCodexUsage(raw, prev = null, { startedAt, durationMs: explicitDurationMs, durationSec: explicitDurationSec, nowMs = Date.now() } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const inputTokens = toNonNegInt(
    src.input_tokens ?? src.inputTokens ?? src.prompt_tokens,
    prev?.inputTokens ?? 0,
  );
  const outputTokens = toNonNegInt(
    src.output_tokens ?? src.outputTokens ?? src.completion_tokens,
    prev?.outputTokens ?? 0,
  );
  const cachedTokens = toNonNegInt(
    src.cached_input_tokens ?? src.cache_read_tokens ?? src.cache_read_input_tokens ?? src.cachedTokens,
    prev?.cachedTokens ?? 0,
  );
  // A duration-only completion must not add cached input to the previous total.
  const rawTotal = src.total_tokens ?? src.totalTokens ?? (raw == null ? prev?.totalTokens : undefined);
  const cachedIsSubset = src.cached_input_tokens !== undefined
    && src.cache_read_tokens === undefined
    && src.cache_read_input_tokens === undefined;
  const totalTokens = Number.isFinite(Number(rawTotal)) && Number(rawTotal) >= 0
    ? Math.round(Number(rawTotal))
    : (cachedIsSubset ? Math.max(inputTokens, cachedTokens) + outputTokens : inputTokens + outputTokens + cachedTokens);

  let durationSec = prev?.durationSec ?? 0;
  const rawSec = explicitDurationSec ?? src.duration_seconds ?? src.durationSec;
  const rawMs = explicitDurationMs ?? src.duration_ms ?? src.durationMs;
  if (Number.isFinite(Number(rawSec)) && Number(rawSec) >= 0) {
    durationSec = Math.round(Number(rawSec) * 100) / 100;
  } else if (Number.isFinite(Number(rawMs)) && Number(rawMs) >= 0) {
    durationSec = Math.round((Number(rawMs) / 1000) * 100) / 100;
  } else if (typeof startedAt === 'string' && startedAt) {
    const parsedStart = Date.parse(startedAt);
    if (Number.isFinite(parsedStart)) {
      durationSec = Math.max(0, Math.round(((nowMs - parsedStart) / 1000) * 100) / 100);
    }
  }
  return { inputTokens, outputTokens, cachedTokens, totalTokens, durationSec };
}

// ---------------------------------------------------------------------------
// Discovery, auth & model catalog
// ---------------------------------------------------------------------------

/**
 * Locate codex.exe in strict precedence order:
 *   1. explicitPath / explicit
 *   2. env.CODEX_CLI
 *   3. PATH (codex.exe / codex)
 *   4. Newest `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` (shipped with Codex Desktop)
 */
export async function findCodexCli({
  explicitPath,
  explicit,
  env = process.env,
  isFile = isRegularFile,
  list = readdir,
  stat = lstat,
} = {}) {
  const direct = typeof explicitPath === 'string' && explicitPath.trim()
    ? explicitPath.trim()
    : (typeof explicit === 'string' && explicit.trim() ? explicit.trim() : '');
  if (direct) return direct;

  const envCli = typeof env?.CODEX_CLI === 'string' ? env.CODEX_CLI.trim() : '';
  if (envCli) return envCli;

  const rawPath = env?.PATH || env?.Path || '';
  const names = process.platform === 'win32' ? ['codex.exe', 'codex'] : ['codex'];
  for (const dir of String(rawPath).split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await isFile(candidate)) return candidate;
    }
  }

  const localAppData = env?.LOCALAPPDATA || env?.LocalAppData
    || (env === process.env && process.platform === 'win32' ? path.join(homedir(), 'AppData', 'Local') : '');
  if (localAppData) {
    const binRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    let subdirs = [];
    try { subdirs = await list(binRoot); } catch { subdirs = []; }
    const candidates = [];
    for (const sub of subdirs) {
      const candidate = path.join(binRoot, sub, process.platform === 'win32' ? 'codex.exe' : 'codex');
      try {
        const info = await stat(candidate);
        if (info.isFile()) candidates.push({ path: candidate, mtimeMs: info.mtimeMs ?? 0 });
      } catch { /* ignore */ }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (candidates[0]) return candidates[0].path;
  }
  return undefined;
}

export function resolveCodexHome({ route, env = process.env } = {}) {
  if (typeof route?.codexHome === 'string' && route.codexHome.trim()) return route.codexHome;
  if (typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) return env.CODEX_HOME;
  return path.join(homedir(), '.codex');
}

const BASE_CODEX_ROUTE = Symbol('baseCodexRoute');
const PROBED_CODEX_ACTIVE_HOME = Symbol('probedCodexActiveHome');
const CODEX_HOMES_STATE = 'codex-homes-state.json';
const CODEX_OWNED_THREADS = 'owned-threads.json';
const CODEX_THREAD_HOME_LIMIT = 500;
const CODEX_ROLLOUT_NAME = /^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?(.+)\.jsonl$/;
const CODEX_ROUTE_ENV = /^(?:FUTUREAIDE_CODEX_CLI_PROXY(?:_PORT)?|FUTUREAIDE_CLI_PROXY)$/i;
const INHERITED_PROXY_ENV = /^(?:https?|all)_proxy$/i;
const DIAGNOSTICS_REDACTION_VERSION = 5;
const PROXY_USERINFO_CLOCK = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const LEGACY_DIAGNOSTIC_OMITTED = 'Legacy diagnostic omitted.';

const codexHomeKey = home => process.platform === 'win32' ? home?.toLowerCase() : home;

function codexDiagnosticHomes(turn = {}, env = process.env) {
  const pool = turn.codexHomePool;
  const launchHome = env == null ? undefined : codexLaunchEnvironment(turn, env).CODEX_HOME;
  return [
    turn.route?.codexHome, turn.route?.[BASE_CODEX_ROUTE]?.codexHome, launchHome,
    env == null ? undefined : resolveCodexHome({ env }),
    pool?.baseRoute?.codexHome, pool?.defaultHome, ...(pool?.homes.map(home => home.codexHome) ?? []),
    turn.reportConfig?.callerEnv?.CODEX_HOME, turn.callerEnv?.CODEX_HOME, turn.reportConfig?.env?.CODEX_HOME,
  ].filter(home => typeof home === 'string' && home.trim())
    .map(home => path.resolve(turn.workspace ?? process.cwd(), home));
}

function turnProxyEnvironments(turn) {
  return [turn.callerEnv, turn.reportConfig?.callerEnv, turn.reportConfig?.env];
}

function diagnosticProxies(turn, env) {
  const pool = turn.codexHomePool;
  const proxies = [
    turn.route?.proxyUrl, turn.route?.[BASE_CODEX_ROUTE]?.proxyUrl, pool?.baseRoute?.proxyUrl,
    ...(pool?.homes.map(home => home.proxy) ?? []),
  ];
  for (const source of [env, ...turnProxyEnvironments(turn)]) {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (INHERITED_PROXY_ENV.test(key) || CODEX_ROUTE_ENV.test(key)) proxies.push(value);
    }
  }
  return proxies;
}

function compileProxyRedactor(proxies) {
  // CLI diagnostics can show the configured URL or a decoded userinfo value.
  const redactions = new Map();
  for (const proxy of new Set(proxies)) {
    if (typeof proxy !== 'string' || !proxy.includes('@')) continue;
    const original = proxy.trim();
    const credentials = splitProxyUrlUserInfo(original);
    if (!credentials) continue;
    const { userInfo: rawUserInfo, safe } = credentials;
    redactions.set(original, safe);
    if (!PROXY_USERINFO_CLOCK.test(rawUserInfo)) redactions.set(rawUserInfo, '[redacted]');
    try {
      const parsed = new URL(original);
      const encoded = parsed.username + (parsed.password ? ':' + parsed.password : '');
      const userInfos = new Set([rawUserInfo, encoded]);
      try { userInfos.add(decodeURIComponent(encoded)); }
      catch { /* A malformed percent escape still has a raw representation. */ }
      const schemeEnd = safe.indexOf('://') + 3;
      const scheme = safe.slice(0, schemeEnd);
      const endpoint = safe.slice(schemeEnd);
      const canonicalEndpoint = endpoint.replace(/^(?:\[[^\]]+\]|[^:/\\?#]+)/, () => parsed.hostname);
      for (const userInfo of userInfos) {
        if (!userInfo) continue;
        if (!PROXY_USERINFO_CLOCK.test(userInfo)) redactions.set(userInfo, '[redacted]');
        redactions.set(scheme + userInfo + '@' + endpoint, safe);
        if (canonicalEndpoint !== endpoint) {
          redactions.set(scheme + userInfo + '@' + canonicalEndpoint, scheme + canonicalEndpoint);
        }
      }
    } catch { /* The original URL and userinfo are already covered. */ }
  }
  return compileDiagnosticReplacement(redactions);
}

function codexDiagnosticContext(turn = {}, env = process.env) {
  const proxies = diagnosticProxies(turn, env);
  return {
    proxies,
    redactProxies: compileProxyRedactor(proxies),
    redactHomes: compileHomeRedactor(codexDiagnosticHomes(turn, env)),
  };
}

function compileDiagnosticMatcher(patterns, { backwards = false, fold = char => char, prefixStart } = {}) {
  const root = { edges: new Map() };
  for (const [pattern, replacement] of patterns) {
    let node = root;
    const minimum = prefixStart ? prefixStart(pattern) : pattern.length;
    for (let length = 1; length <= pattern.length; length++) {
      const char = fold(pattern[backwards ? pattern.length - length : length - 1]);
      if (!node.edges.has(char)) node.edges.set(char, { edges: new Map() });
      node = node.edges.get(char);
      if (length >= minimum && (!prefixStart || length < pattern.length)) node.match ??= { length, replacement };
    }
  }
  if (!root.edges.size) return undefined;

  const advance = (node, char) => {
    while (node !== root && !node.edges.has(char)) node = node.failure;
    return node.edges.get(char) ?? root;
  };
  const queue = [...root.edges.values()];
  for (const node of queue) node.failure = root;
  for (const node of queue) {
    // Each failure link is shorter, so its longest match is already known.
    node.match ??= node.failure.match;
    for (const [char, child] of node.edges) {
      child.failure = advance(node.failure, char);
      queue.push(child);
    }
  }
  return { root, next: (node, char) => advance(node, fold(char)) };
}

function compileDiagnosticReplacement(patterns, fold) {
  const matcher = compileDiagnosticMatcher(patterns, { backwards: true, fold });
  if (!matcher) return text => text;

  return (text, tail, edit) => {
    let node = matcher.root;
    let matches;
    // Reading from the end yields only the longest match at each start, even
    // if many credential spellings overlap. Failure steps are amortized O(N).
    for (let start = text.length - 1; start >= 0; start--) {
      node = matcher.next(node, text[start]);
      const match = start === tail?.start && tail.length > (node.match?.length ?? 0) ? tail : node.match;
      if (match) (matches ??= [])[start] = match;
    }
    if (!matches) return text;
    const output = [];
    let copiedThrough = 0;
    for (let start = 0; start < matches.length; start++) {
      const match = matches[start];
      if (!match || start < copiedThrough) continue;
      output.push(text.slice(copiedThrough, start), match.replacement);
      copiedThrough = start + match.length;
      noteDiagnosticEdit(text, start, copiedThrough, match.replacement, edit);
    }
    output.push(text.slice(copiedThrough));
    return output.join('');
  };
}

function firstTruncatedHomeLength(variant) {
  const root = /^(?:file:\/\/\/|[a-z]:[\\/]+|\\{2,}|\/)/i.exec(variant)?.[0];
  if (!root) return Infinity;
  const separator = variant.slice(root.length).search(/[\\/]/);
  return Math.max(root.length + 1, Math.min(6, separator < 0 ? Infinity : root.length + separator + 1));
}

function compileHomeRedactor(homes) {
  const variants = new Map();
  const windows = process.platform === 'win32';
  for (const home of new Set(homes)) {
    if (home === path.parse(home).root) continue;
    const label = path.basename(home);
    const spellings = [pathToFileURL(home).href, home];
    if (windows) {
      spellings.push(JSON.stringify(home).slice(1, -1), home.replace(/\\/g, '/'));
    }
    for (const spelling of spellings) {
      const normalized = spelling.replace(/\s+/g, ' ');
      variants.set(spelling, label);
      if (normalized !== spelling) variants.set(normalized, label.replace(/\s+/g, ' '));
    }
  }
  // Keep the character offsets of the original text when folding Windows paths.
  const fold = windows ? char => {
    const upper = char.toUpperCase();
    return upper.length === 1 && !(upper < '\u0080' && char >= '\u0080') ? upper : char;
  } : undefined;
  const replace = compileDiagnosticReplacement(variants, fold);
  const prefixes = compileDiagnosticMatcher(variants, { fold, prefixStart: firstTruncatedHomeLength });
  if (!prefixes) return (text, { edit } = {}) => replace(text, undefined, edit);
  let maxLength = 0;
  for (const variant of variants.keys()) maxLength = Math.max(maxLength, variant.length);
  return (text, { allowTruncated = false, edit } = {}) => {
    if (!allowTruncated) return replace(text, undefined, edit);
    const end = text.endsWith('...') ? text.length - 3 : text.length;
    let node = prefixes.root;
    for (let index = Math.max(0, end - maxLength); index < end; index++) node = prefixes.next(node, text[index]);
    return replace(text, node.match && { ...node.match, start: end - node.match.length }, edit);
  };
}

const QUOTED_PROXY_VALUE = String.raw`(?:"(?:\\.|[^"\\\r\n\u2028\u2029])*"|'(?:\\.|[^'\\\r\n\u2028\u2029])*')`;
const PROXY_LABEL_USER = String.raw`(?:${QUOTED_PROXY_VALUE}|[\w.%+@-]+)`;
const BARE_PROXY_PASSWORD = String.raw`(?:[ \t]*[^\s"')\]}>）】]+)?`;
// A bracket bounds an empty or single-token bare password. At line end the value may be clipped.
const CLOSED_PROXY_LABEL_VALUE = String.raw`(?:\[redacted\]|${PROXY_LABEL_USER}[ \t]*:[ \t]*${QUOTED_PROXY_VALUE}|${QUOTED_PROXY_VALUE})(?![ \t]*:)(?=[\s)\]}>.,;!?，。；！？、）】]|$)|${PROXY_LABEL_USER}[ \t]*:${BARE_PROXY_PASSWORD}(?=[ \t]*[)\]}>）】])`;
const PROXY_LABEL_VALUE = String.raw`((${CLOSED_PROXY_LABEL_VALUE})|${QUOTED_PROXY_VALUE}[ \t]*:${BARE_PROXY_PASSWORD}(?=[ \t]*(?:[\r\n\u2028\u2029]|$))|[^\r\n\u2028\u2029]+)`;
const CLI_PROXY_LABEL = new RegExp(
  String.raw`((?:^|[\s[("'=])(?:--proxy-(?:user|pass)|-U)(?:[ \t]*=[ \t]*|[ \t]+|(?<=-U)(?=["']|\[redacted\]|[\w.%+@-]+:)))${PROXY_LABEL_VALUE}`, 'gm');
const DIAGNOSTIC_LINE_BREAK = String.raw`\r\n|[\r\n\u2028\u2029]`;
const PHYSICAL_LINE_BREAKS = new RegExp(DIAGNOSTIC_LINE_BREAK, 'g');
const DIAGNOSTIC_CONTAINER_START = String.raw`(?<![^\s:=])[\[{]`;
const AUTH_FOLD_START = /^[ \t]+/;
const PROXY_ARGUMENT_PREFIX = String.raw`((?:^|[\s[("'=])(?:--proxy(?:-(?:user|pass))?(?:[ \t]*=[ \t]*|[ \t]+)|-U[ \t]*=?[ \t]*))`;
const OPEN_PROXY_ARGUMENT = String.raw`${PROXY_ARGUMENT_PREFIX}(?:${PROXY_LABEL_USER}[ \t]*:[ \t]*)?(["'])(?:(?!\2)[^\\\r\n\u2028\u2029]|\\[^\r\n\u2028\u2029])*\\?(?=$)`;
const JSON_STRING_TOKEN = String.raw`"(?:\\(?:["\\/bfnrt]|u[\da-fA-F]{4})|[^"\\\x00-\x1f])*"`;
const VALID_JSON_STRING = new RegExp(`^${JSON_STRING_TOKEN}$`);
const DIAGNOSTIC_STRING_OMITTED = '[diagnostic omitted]';
const JSON_SPACE = String.raw`[ \t\r\n]*`;
const JSON_COLON = new RegExp(`${JSON_SPACE}:${JSON_SPACE}`, 'y');
const JSON_NUMBER_SUFFIX = String.raw`(?:\.\d+)?(?:[eE][+-]?\d+)?`;
const JSON_NUMBER = String.raw`-?\d+${JSON_NUMBER_SUFFIX}`;
const JSON_SCALAR = `true|false|null|${JSON_NUMBER}`;
const VALID_JSON_SCALAR = new RegExp(String.raw`^(?:true|false|null|-?(?:0|[1-9]\d*)${JSON_NUMBER_SUFFIX})$`);
const JSON_VALUE = new RegExp(`${JSON_STRING_TOKEN}|${JSON_SCALAR}`, 'y');
// Scan malformed strings and numbers for redaction. The grammar validates prefixes.
const JSON_CONTAINER_STRING = String.raw`"(?:\\[^\r\n]|[^"\\\r\n])*"?`;
const DIAGNOSTIC_STRING = String.raw`"(?:\\[^\r\n]|[^"\\\r\n])*"`;
const JSON_CONTAINER_TOKEN = new RegExp(String.raw`${JSON_CONTAINER_STRING}|${JSON_SCALAR}|[ \t\r\n]+|[\[\]{},:]`, 'y');
const AUTH_HEADER = String.raw`(?<![A-Za-z0-9_@:/.-])proxy-authorization[ \t]*[:=][ \t]*`;
const BASIC_AUTH_PREFIX = /^basic(?:[ \t]+|$)/i;
const AUTH_FOLD = new RegExp(String.raw`(?:${DIAGNOSTIC_LINE_BREAK})[ \t]+([^\r\n\u2028\u2029]*)`, 'y');
const DIAGNOSTIC_BOUNDARY = new RegExp(
  String.raw`${OPEN_PROXY_ARGUMENT}|(?<field>${DIAGNOSTIC_STRING})${JSON_COLON.source}|(?<header>${AUTH_HEADER})|(?<![^\s:=])(?:(?<container>[\[{])|(?<quoted>${DIAGNOSTIC_STRING}))`, 'gim');
const TEXT_PROXY_LABEL = new RegExp(
  String.raw`((?<![A-Za-z0-9_@:/.-])proxy-authorization(?:[ \t]*[:=][ \t]*|[ \t]+)|(?:(?<![A-Za-z0-9_@:/.-])proxy[ -]+(?:user(?:name)?|credentials?)|代理(?:用户(?:名)?|凭据))(?:[ \t]*[:=：][ \t]*|[ \t]+(?=["']|\[redacted\]|[\w.%+@-]+:(?!\/\/))))${PROXY_LABEL_VALUE}`, 'gi');

function noteDiagnosticEdit(text, start, end, replacement, edit) {
  if (!edit) return;
  let left = 0;
  let right = replacement.length;
  while (start < end && left < right && text[start] === replacement[left]) { start++; left++; }
  while (start < end && left < right && text[end - 1] === replacement[right - 1]) { end--; right--; }
  if (start !== end || left !== right) edit(start, end, replacement.slice(left, right));
}

function labelRedactor(pattern, onAmbiguous) {
  return (text, edit) => text.replace(pattern, (match, label, argument, closed, offset) => {
    if (closed === undefined) onAmbiguous?.();
    if (argument === '[redacted]') return match;
    const closing = (label.startsWith('[') ? /\][ \t]*$/.exec(argument)?.[0] : '') ?? '';
    noteDiagnosticEdit(text, offset + label.length, offset + match.length - closing.length, '[redacted]', edit);
    return label + '[redacted]' + closing;
  });
}

function diagnosticUrlRedactor(text, edit) {
  const safe = redactProxyCredentials(text);
  if (!edit || safe === text) return safe;
  const spans = [];
  let cursor = 0;
  let removed = 0;
  // The shared matcher yields through the endpoint, which cannot contain an @.
  for (const url of findCredentialedProxyUrls(text)) {
    const userStart = url.indexOf('://') + 3;
    const endpointStart = url.lastIndexOf('@') + 1;
    let at = text.indexOf(url, cursor);
    while (at !== -1 && safe.startsWith(url.slice(userStart), at + userStart - removed)) {
      at = text.indexOf(url, at + 1);
    }
    if (at === -1) break;
    spans.push([at + userStart, at + endpointStart, '']);
    removed += endpointStart - userStart;
    cursor = at + endpointStart;
  }
  if (renderDiagnosticEdits(text, undefined, spans) === safe) {
    for (const span of spans) edit(...span);
  } else {
    noteDiagnosticEdit(text, 0, text.length, safe, edit);
  }
  return safe;
}

function sourceSlice(text, view, start, end) {
  return view ? view.copy(start, end) : text.slice(start, end);
}

function shiftDiagnosticView(view, offset) {
  return view && { encode: view.encode, copy: (start, end) => view.copy(offset + start, offset + end) };
}

function renderDiagnosticEdits(text, view, edits, start = 0, end = text.length) {
  const parts = [];
  for (const [from, to, replacement] of edits) {
    parts.push(sourceSlice(text, view, start, from), view ? view.encode(replacement) : replacement);
    start = to;
  }
  parts.push(sourceSlice(text, view, start, end));
  return parts.join('');
}

function editDiagnosticView(view, edits, length) {
  // Each stage edits decoded coordinates. Carry the earlier source slices forward
  // so a later stage can still copy the original JSON escapes in untouched spans.
  const spans = [];
  let source = 0;
  let cursor = 0;
  function keep(until) {
    const offset = source - cursor;
    if (source < until) spans.push({ start: cursor, end: cursor + until - source,
      copy: (start, end) => view.copy(start + offset, end + offset) });
    cursor += until - source;
  }
  for (const [start, end, replacement] of edits) {
    keep(start);
    const offset = cursor;
    if (replacement) spans.push({ start: cursor, end: cursor + replacement.length,
      copy: (from, to) => view.encode(replacement.slice(from - offset, to - offset)) });
    cursor += replacement.length;
    source = end;
  }
  keep(length);
  return {
    encode: view.encode,
    copy(start, end) {
      let low = 0;
      let high = spans.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (spans[mid].end <= start) low = mid + 1;
        else high = mid;
      }
      const parts = [];
      for (let i = low; i < spans.length && spans[i].start < end; i++) {
        const span = spans[i];
        parts.push(span.copy(Math.max(start, span.start), Math.min(end, span.end)));
      }
      return parts.join('');
    },
  };
}

function transformDiagnostic(text, view, transforms) {
  for (const transform of transforms) {
    const edits = view && [];
    const safe = transform(text, edits && ((...edit) => edits.push(edit)));
    if (edits && safe !== text) {
      if (!edits.length) noteDiagnosticEdit(text, 0, text.length, safe, (...edit) => edits.push(edit));
      view = editDiagnosticView(view, edits, text.length);
    }
    text = safe;
  }
  return { text, view };
}

function redactPlainDiagnostic(text, diagnostics, { view, options, onAmbiguous, skipProxy = false } = {}) {
  return transformDiagnostic(text, view, [
    labelRedactor(CLI_PROXY_LABEL, onAmbiguous),
    labelRedactor(TEXT_PROXY_LABEL, onAmbiguous),
    ...(skipProxy ? [] : [(text, edit) => diagnostics.redactProxies?.(text, undefined, edit) ?? text]),
    diagnosticUrlRedactor,
    (text, edit) => diagnostics.redactHomes(text, { ...options, edit }),
  ]);
}

function redactCodexDiagnostic(value, diagnostics, options) {
  return redactDiagnosticText(String(value), (text, options, view) => {
    const safe = redactPlainDiagnostic(text, diagnostics, { view, options });
    return sourceSlice(safe.text, safe.view, 0, safe.text.length);
  }, options);
}

function jsonFieldValueStart(text, tokenEnd) {
  JSON_COLON.lastIndex = tokenEnd;
  return JSON_COLON.test(text) ? JSON_COLON.lastIndex : undefined;
}

function redactJsonToken(text, start, end, value, redact, view) {
  const token = text.slice(start, end);
  const offsets = [start + 1];
  const escapes = /\\(?:u[\da-fA-F]{4}|.)/g;
  let traversed = start + 1;
  for (const match of token.matchAll(escapes)) {
    const escapeStart = start + match.index;
    while (traversed < escapeStart) offsets.push(++traversed);
    traversed += match[0].length;
    offsets.push(traversed);
  }
  while (traversed < end - 1) offsets.push(++traversed);
  const nested = {
    copy: (from, to) => sourceSlice(text, view, offsets[from], offsets[to]),
    encode: replacement => {
      const encoded = JSON.stringify(replacement).slice(1, -1);
      return view ? view.encode(encoded) : encoded;
    },
  };
  return sourceSlice(text, view, start, start + 1) + redactDiagnosticText(value, redact, undefined, nested)
    + sourceSlice(text, view, end - 1, end);
}

function jsonValueTransitions(afterValue) {
  return { '{': [afterValue, 'objectStart'], '[': [afterValue, 'arrayStart'], string: [afterValue], scalar: [afterValue] };
}

const JSON_CONTAINER_GRAMMAR = {
  root: { '{': ['objectStart'], '[': ['arrayStart'] },
  objectStart: { string: ['objectColon'], '}': [] },
  objectKey: { string: ['objectColon'] },
  objectColon: { ':': ['objectValue'] },
  objectValue: jsonValueTransitions('objectSeparator'),
  objectSeparator: { ',': ['objectKey'], '}': [] },
  arrayStart: { ...jsonValueTransitions('arraySeparator'), ']': [] },
  arrayValue: jsonValueTransitions('arraySeparator'),
  arraySeparator: { ',': ['arrayValue'], ']': [] },
};

function advanceJsonGrammar(grammar, token) {
  const first = token[0];
  let kind;
  if ('[{]},:'.includes(first)) kind = first;
  else if (first === '"') kind = VALID_JSON_STRING.test(token) ? 'string' : 'invalid';
  else kind = VALID_JSON_SCALAR.test(token) ? 'scalar' : 'invalid';
  const next = JSON_CONTAINER_GRAMMAR[grammar.at(-1)][kind];
  if (next) grammar.splice(-1, 1, ...next);
  else grammar.length = 0;
}

function scanJsonTokens(text, start, depth = 0, grammar) {
  JSON_CONTAINER_TOKEN.lastIndex = start;
  let end = start;
  let canStartString = true;
  for (let match; (match = JSON_CONTAINER_TOKEN.exec(text)); ) {
    const token = match[0];
    // A quote adjacent to a scalar cannot open a JSON string.
    if (token[0] === '"' && !canStartString) break;
    end = JSON_CONTAINER_TOKEN.lastIndex;
    if (!/^[ \t\r\n]/.test(token)) {
      canStartString = token.length === 1 && '[{,:'.includes(token);
      // An invalid prefix can still contain credential strings that need lexical shielding.
      if (grammar?.length) advanceJsonGrammar(grammar, token);
    }
    if (token === '[' || token === '{') depth++;
    else if ((token === ']' || token === '}') && --depth === 0) return { end, depth, complete: true };
  }
  return { end, depth, pending: end === text.length };
}

function validJsonContainer(text, start, end) {
  try { JSON.parse(text.slice(start, end)); return true; }
  catch { return false; }
}

function scanJsonContainer(text, start, grammar) {
  const result = scanJsonTokens(text, start, 0, grammar);
  if (result.complete && !validJsonContainer(text, start, result.end)) {
    result.complete = false;
    const strings = text.slice(start, result.end).matchAll(new RegExp(JSON_CONTAINER_STRING, 'g'));
    result.malformedString = Array.from(strings).some(([token]) => !VALID_JSON_STRING.test(token));
  }
  return result;
}

function quotedProxyEnd(text, start, quote, { continuation = false, header = false } = {}) {
  const boundaries = new RegExp(String.raw`\\(?:${DIAGNOSTIC_LINE_BREAK}|[\s\S])|(?<line>${DIAGNOSTIC_LINE_BREAK})|${quote}|(?<container>${DIAGNOSTIC_CONTAINER_START})`, 'g');
  boundaries.lastIndex = start;
  let lineStart = continuation ? 0 : undefined;
  let separator = 0;
  let folded = header && (!continuation || AUTH_FOLD_START.test(text));
  let independent;
  for (let match; (match = boundaries.exec(text)); ) {
    if (match[0] === quote) return { end: boundaries.lastIndex, closed: true };
    if (match.groups.line || /[\r\n\u2028\u2029]$/.test(match[0])) {
      if (independent) return independent;
      if (header && match.groups.line && match.index === lineStart) {
        return { end: separator, lineStart, resume: lineStart, interrupted: true };
      }
      lineStart = boundaries.lastIndex;
      separator = lineStart - (match[0].endsWith('\r\n') ? 2 : 1);
      folded = folded && AUTH_FOLD_START.test(text.slice(lineStart, lineStart + 1));
    } else if (match.groups.container && lineStart !== undefined && !folded) {
      const scan = scanJsonContainer(text, match.index);
      if (!independent && scan.complete && /^(?:[\s,.;:!?)]|$)/.test(text.slice(scan.end, scan.end + 1))) {
        const prefix = text.slice(lineStart, match.index);
        // Keep indentation and the existing standalone diagnostic lead.
        const resume = /^[ \t]*(?:failed with[ \t]+)?$/.test(prefix) ? lineStart : match.index;
        // A real closing quote after the container on that line still ends the credential.
        independent = { end: separator, lineStart, resume, interrupted: true };
      }
      // Skip JSON string tokens, including those in malformed candidates.
      boundaries.lastIndex = Math.max(boundaries.lastIndex, scan.end);
      for (const line of text.slice(match.index, scan.end).matchAll(PHYSICAL_LINE_BREAKS)) {
        separator = match.index + line.index;
        lineStart = separator + line[0].length;
      }
    }
  }
  return independent ?? { end: text.length };
}

function quotedProxyEdits(result, start, field = false) {
  const edits = [[start + Number(field), result.end - Number(field && result.closed), '[redacted]']];
  if (result.resume > result.lineStart) edits.push([result.lineStart, result.resume, '']);
  return edits;
}

function scanAuthorizationOpening(value, pendingBasic = true) {
  if (!value) return { pendingBasic };
  const prefix = pendingBasic ? BASIC_AUTH_PREFIX.exec(value)?.[0] : undefined;
  const offset = prefix?.length ?? 0;
  if (offset === value.length) return { pendingBasic: false };
  if (value[offset] === '"' || value[offset] === "'") return { quoteOffset: offset };
  return {};
}

function diagnosticLineEnd(text, start) {
  PHYSICAL_LINE_BREAKS.lastIndex = start;
  const end = PHYSICAL_LINE_BREAKS.exec(text)?.index ?? text.length;
  PHYSICAL_LINE_BREAKS.lastIndex = 0;
  return end;
}

function scanAuthorizationHeader(text, start) {
  let end = diagnosticLineEnd(text, start);
  let value = text.slice(start, end);
  let pendingBasic = true;
  AUTH_FOLD.lastIndex = end;
  for (;;) {
    const opening = scanAuthorizationOpening(value, pendingBasic);
    if (opening.quoteOffset !== undefined) return { quoteStart: end - value.length + opening.quoteOffset };
    pendingBasic = opening.pendingBasic;
    const fold = pendingBasic !== undefined && AUTH_FOLD.exec(text);
    if (!fold) return { pendingBasic };
    value = fold[1];
    end = AUTH_FOLD.lastIndex;
  }
}

function redactAuthorizationValue(text, start, { field = false, header = false, quoteStart = start } = {}) {
  const first = text[start];
  if (first === '[' || first === '{') {
    const { end, complete, malformedString } = scanJsonContainer(text, start);
    if (malformedString) return { end, edits: [[start, end, JSON.stringify(DIAGNOSTIC_STRING_OMITTED)]] };
    const last = text[end] === '"' ? text.slice(end).search(/[\r\n\u2028\u2029]/) : 0;
    const cutoff = last < 0 ? text.length : end + last;
    const container = text.slice(start, cutoff);
    const values = new RegExp(String.raw`${JSON_STRING_TOKEN}|${JSON_NUMBER}|"(?:\\[^\r\n]|[^"\\\r\n])*(?=$)`, 'gm');
    const edits = [];
    for (const match of container.matchAll(values)) {
      const token = match[0];
      const from = start + match.index;
      const to = from + token.length;
      if (!token.startsWith('"')) edits.push([from, to, '"[redacted]"']);
      else if (jsonFieldValueStart(text, to) === undefined) {
        const closed = token.length > 1 && token.endsWith('"');
        edits.push([from + 1, to - Number(closed), '[redacted]']);
      }
    }
    if (field || complete || edits.length) return { end: cutoff, edits };
    return undefined;
  }
  const quote = text[quoteStart];
  if (quote === '"' || (!field && quote === "'")) {
    const result = quotedProxyEnd(text, quoteStart + 1, quote, { header });
    // Keep masking the entire value of a single-line Basic header.
    if (quoteStart !== start && result.closed && !/[\r\n\u2028\u2029]/.test(text.slice(quoteStart, result.end))) {
      return undefined;
    }
    return { ...result, end: result.resume ?? result.end, edits: quotedProxyEdits(result, start, field), quote };
  }
  if (header && (first === undefined || /[\r\n\u2028\u2029]/.test(first))) {
    return { end: start, edits: [[start, start, '[redacted]']] };
  }
  if (!field) return undefined;
  JSON_VALUE.lastIndex = start;
  const scalar = JSON_VALUE.exec(text)?.[0];
  if (scalar !== undefined) {
    const end = JSON_VALUE.lastIndex;
    return { end, edits: ['null', 'false', 'true'].includes(scalar) ? [] : [[start, end, '"[redacted]"']] };
  }
  const remainder = /^[^\r\n\u2028\u2029]+/.exec(text.slice(start))?.[0];
  if (remainder) return { end: start + remainder.length, edits: [[start, start + remainder.length, '"[redacted]"']] };
}

function redactJsonStrings(text, redact, view) {
  const strings = new RegExp(JSON_STRING_TOKEN, 'g');
  let start = 0;
  let safe = '';
  for (let match; (match = strings.exec(text)); ) {
    const token = match[0];
    const value = decodeDiagnosticString(token);
    if (value === undefined) return omittedDiagnostic(view);
    const valueStart = jsonFieldValueStart(text, strings.lastIndex);
    if (valueStart !== undefined && value.toLowerCase() === 'proxy-authorization') {
      const { end, edits } = redactAuthorizationValue(text, valueStart, { field: true });
      safe += renderDiagnosticEdits(text, view, edits, start, end);
      start = strings.lastIndex = end;
    } else {
      safe += sourceSlice(text, view, start, match.index) + redactJsonToken(text, match.index, strings.lastIndex, value, redact, view);
      start = strings.lastIndex;
    }
  }
  return safe + sourceSlice(text, view, start, text.length);
}

function decodeDiagnosticString(token) {
  try { return JSON.parse(token); }
  catch { return undefined; }
}

function omittedDiagnostic(view) {
  return view?.encode(DIAGNOSTIC_STRING_OMITTED) ?? DIAGNOSTIC_STRING_OMITTED;
}

function foldedAuthorizationEdit(text, start) {
  const lineEnd = diagnosticLineEnd(text, start);
  AUTH_FOLD.lastIndex = lineEnd;
  let end = lineEnd;
  while (AUTH_FOLD.test(text)) end = AUTH_FOLD.lastIndex;
  return { lineEnd, end };
}

function redactDiagnosticText(text, redact, options, view) {
  const boundaries = new RegExp(DIAGNOSTIC_BOUNDARY);
  const continued = options?.raw;
  let start = 0;
  let safe = '';
  if (continued?.quote) {
    const { quote, header } = continued.quote;
    const ending = quotedProxyEnd(text, 0, quote, { continuation: true, header });
    if (!ending.closed && !ending.interrupted) return '';
    delete continued.quote;
    if (header && ending.closed) continued.header = {};
    if (ending.interrupted) safe = sourceSlice(text, view, ending.end, ending.lineStart);
    start = boundaries.lastIndex = ending.resume ?? ending.end;
  }
  for (let match; (match = boundaries.exec(text)); ) {
    const { field, header, container, quoted } = match.groups;
    const valueStart = boundaries.lastIndex;
    let replacement;
    if (match[1] !== undefined) {
      const ending = quotedProxyEnd(text, valueStart, match[2]);
      const end = ending.resume ?? ending.end;
      const edits = quotedProxyEdits(ending, match.index + match[1].length);
      replacement = { ...ending, end, quote: match[2], safe: renderDiagnosticEdits(text, view, edits, match.index, end) };
    } else if (container) {
      const { end, complete, malformedString } = scanJsonContainer(text, match.index);
      if (complete) replacement = { end, safe: redactJsonStrings(text.slice(match.index, end), redact, shiftDiagnosticView(view, match.index)) };
      else if (malformedString) replacement = { end, safe: omittedDiagnostic(view) };
    } else if (quoted) {
      const value = decodeDiagnosticString(quoted);
      if (value === undefined) {
        // Assistant text has already been decoded from its event or snapshot.
        if (options?.decodedAssistantText) continue;
        return omittedDiagnostic(view);
      }
      if (value.includes('"')) {
        const safe = redactJsonToken(text, match.index, valueStart, value, redact, view);
        if (safe !== sourceSlice(text, view, match.index, valueStart)) replacement = { end: valueStart, safe };
      }
    } else {
      const name = header ? 'proxy-authorization' : decodeDiagnosticString(field)?.toLowerCase();
      if (name === undefined) {
        if (options?.decodedAssistantText) continue;
        return omittedDiagnostic(view);
      }
      if (name !== 'proxy-authorization') continue;
      const opening = header && scanAuthorizationHeader(text, valueStart);
      const value = redactAuthorizationValue(text, valueStart, {
        field: Boolean(field), header: Boolean(header), quoteStart: opening?.quoteStart,
      });
      const fold = header && foldedAuthorizationEdit(text, value?.end ?? valueStart);
      const initialFold = header && value?.closed && foldedAuthorizationEdit(text, valueStart);
      const closedInFold = initialFold && value.end > initialFold.lineEnd && value.end <= initialFold.end;
      if (fold && continued && fold.end === text.length && !value?.interrupted) {
        continued.header = { pendingBasic: opening.pendingBasic };
      }
      if (fold && (fold.end > fold.lineEnd || closedInFold) && !value?.interrupted) {
        const edits = closedInFold || !value ? [[valueStart, fold.lineEnd, '[redacted]']] : value.edits;
        if (fold.end > fold.lineEnd) edits.push([fold.lineEnd, fold.end, '']);
        replacement = { end: fold.end, safe: renderDiagnosticEdits(text, view, edits, match.index, fold.end) };
      } else if (value) {
        replacement = { ...value, safe: renderDiagnosticEdits(text, view, value.edits, match.index, value.end) };
      }
    }
    if (!replacement) {
      if (container) boundaries.lastIndex = match.index + 1;
      continue;
    }
    safe += redact(text.slice(start, match.index), undefined, shiftDiagnosticView(view, start)) + replacement.safe;
    start = boundaries.lastIndex = replacement.end;
    if (continued && replacement.quote && !replacement.closed && !replacement.interrupted) {
      continued.quote = { quote: replacement.quote, header: Boolean(header) };
    }
  }
  return safe + redact(text.slice(start), options, shiftDiagnosticView(view, start));
}

function redactLegacySnapshotText(text, diagnostics, options) {
  let omitted = false;
  const redactLines = (value, options, view) => {
    const prepared = transformDiagnostic(value, view, [
      (text, edit) => options?.allowTruncatedProxy
        ? text.replace(/(\b(?:https?|socks(?:4a?|5h?)?):\/\/)[^/\\?#\r\n\u2028\u2029]*$/i, (match, scheme, at) => {
          const replacement = '[redacted]' + (options.truncationSuffix ?? '');
          noteDiagnosticEdit(text, at + scheme.length, at + match.length, replacement, edit);
          return scheme + replacement;
        })
        : text,
      (text, edit) => diagnostics.redactProxies(text, undefined, edit),
    ]);
    const lines = prepared.text.split(/(\r\n|[\r\n\u2028\u2029])/);
    let offset = 0;
    for (let index = 0; index < lines.length; index += 2) {
      const line = lines[index];
      let ambiguous = false;
      const safe = redactPlainDiagnostic(line, diagnostics, {
        view: shiftDiagnosticView(prepared.view, offset),
        options: index === lines.length - 1 ? options : undefined,
        onAmbiguous: () => { ambiguous = true; },
        skipProxy: true,
      });
      offset += line.length;
      if (ambiguous || hasUnresolvedProxyCredentials(safe.text)) {
        omitted = true;
        lines[index] = prepared.view?.encode(LEGACY_DIAGNOSTIC_OMITTED) ?? LEGACY_DIAGNOSTIC_OMITTED;
      } else {
        lines[index] = sourceSlice(safe.text, safe.view, 0, safe.text.length);
      }
      if (index + 1 < lines.length) {
        const separator = lines[index + 1];
        lines[index + 1] = sourceSlice(prepared.text, prepared.view, offset, offset + separator.length);
        offset += separator.length;
      }
    }
    return lines.join('');
  };
  const safe = redactDiagnosticText(text, redactLines, options);
  return { text: safe, omitted };
}

function redactSnapshotText(value, diagnostics, options, prefix = '') {
  if (typeof value !== 'string') return value;
  if (!diagnostics.checkLegacyCredentials) {
    return redactCodexDiagnostic(value, diagnostics, options);
  }
  return prefix + redactLegacySnapshotText(value.slice(prefix.length), diagnostics, options).text;
}

function redactSnapshotDiagnostic(value, diagnostics, options) {
  if (typeof value !== 'string') return value;
  return diagnostics.omitLegacyDiagnostics ? LEGACY_DIAGNOSTIC_OMITTED : redactSnapshotText(value, diagnostics, options);
}

function redactActivity(value, diagnostics) {
  const hasEllipsis = typeof value === 'string' && value.endsWith('...');
  return redactSnapshotDiagnostic(value, diagnostics, {
    allowTruncated: hasEllipsis && value.length >= MAX_LAST_STEP_CHARS,
    allowTruncatedProxy: hasEllipsis && value.length === MAX_LAST_STEP_CHARS && value.startsWith('shell: '),
    truncationSuffix: '...',
  });
}

function redactToolName(value, diagnostics) {
  if (typeof value !== 'string') return value;
  const prefix = value.startsWith('shell:') ? 'shell:' : '';
  return redactSnapshotText(value, diagnostics, {
    allowTruncated: prefix !== '' && value.length >= prefix.length + MAX_SHELL_TOOL_COMMAND_CHARS,
    allowTruncatedProxy: prefix !== '' && value.length === prefix.length + MAX_SHELL_TOOL_COMMAND_CHARS,
  }, prefix);
}

function redactMessages(messages, diagnostics) {
  return messages.map(message => {
    const tool = typeof message?.tool === 'string';
    const text = typeof message?.text === 'string';
    if (!tool && !text) return message;
    const safe = { ...message };
    if (tool) safe.tool = redactToolName(message.tool, diagnostics);
    if (text) safe.text = redactSnapshotText(message.text, diagnostics, {
      decodedAssistantText: message.role === 'assistant',
      allowTruncated: message.textTruncated === true,
      allowTruncatedProxy: message.textTruncated === true,
    });
    return safe;
  });
}

function redactSnapshotError(error, diagnostics) {
  if (!error || !Object.hasOwn(error, 'message')) return error;
  if (diagnostics.omitLegacyDiagnostics) {
    const message = error.code ? `Legacy diagnostic omitted (${error.code}).` : LEGACY_DIAGNOSTIC_OMITTED;
    return { ...error, message };
  }
  const checked = diagnostics.legacyErrorMessage;
  const message = checked && checked.source === error.message
    ? checked.safe : redactSnapshotDiagnostic(error.message, diagnostics);
  return { ...error, message };
}

function redactCodexSnapshot(snapshot, diagnostics) {
  const safe = { ...snapshot, diagnosticsRedacted: DIAGNOSTICS_REDACTION_VERSION };
  if (typeof safe.workspace === 'string') safe.workspace = diagnostics.redactHomes(safe.workspace);
  delete safe.codexAccount;
  delete safe.codexProxyRoute;
  delete safe.observedThreadId;
  const diagnostic = value => redactSnapshotDiagnostic(value, diagnostics);
  const withMessage = entry => entry && { ...entry, message: diagnostic(entry.message) };
  for (const key of ['lastStep', 'lastActivity']) {
    if (Object.hasOwn(safe, key)) safe[key] = redactActivity(safe[key], diagnostics);
  }
  if (Object.hasOwn(safe, 'failureMessage')) safe.failureMessage = diagnostic(safe.failureMessage);
  if (Object.hasOwn(safe, 'error')) safe.error = redactSnapshotError(safe.error, diagnostics);
  if (Object.hasOwn(safe, 'rawQuota')) safe.rawQuota = withMessage(safe.rawQuota);
  if (safe.rawTail) safe.rawTail = safe.rawTail.map(diagnostic);
  if (safe.warnings) safe.warnings = safe.warnings.map(withMessage);
  if (safe.toolCalls) safe.toolCalls = safe.toolCalls.map(call => ({ ...call, name: redactToolName(call.name, diagnostics) }));
  if (safe.messages) safe.messages = redactMessages(safe.messages, diagnostics);
  if (safe.route) {
    safe.route = { ...safe.route };
    if (safe.route.error) safe.route.error = diagnostic(safe.route.error);
    // The executable route still lives in turn.json.
    if (safe.route.proxyUrl) safe.route.proxyUrl = redactConfiguredProxyUrl(safe.route.proxyUrl);
    if (typeof safe.route.codexHome === 'string') safe.route.codexHome = diagnostics.redactHomes(safe.route.codexHome);
  }
  return safe;
}

async function codexAttemptDiagnostics(directory, diagnostics) {
  const logProxies = await readDiagnosticLogProxies(directory);
  return logProxies.size ? { ...diagnostics,
    redactProxies: compileProxyRedactor([...diagnostics.proxies, ...logProxies]) } : diagnostics;
}

export async function carryCodexAttemptHistory(directory, turn, state, previous) {
  const diagnostics = await codexAttemptDiagnostics(directory, codexDiagnosticContext(turn));
  return carryCliAttemptHistory(state, redactCodexSnapshot(previous, diagnostics));
}

export function codexStateDiagnostic(value, state, diagnostics = codexAttemptState.getStore()?.diagnostics, options) {
  return redactCodexDiagnostic(value, diagnostics ?? codexDiagnosticContext(state), options);
}

function resolveCodexHomesStatePath(codexHome, configFile, statePath) {
  const root = configFile ? path.dirname(path.resolve(configFile)) : path.join(codexHome, 'futureaide-control');
  return path.resolve(statePath ?? path.join(root, CODEX_HOMES_STATE));
}

export function codexLaunchEnvironment({ workspace, route, reportConfig, callerEnv, codexHomePool, codexHome }, env, directory) {
  const launchEnv = buildCliProxyEnv(env, route, reportConfig?.callerEnv, callerEnv, reportConfig?.env);
  const windows = process.platform === 'win32';
  // Node passes the first lexically sorted spelling of a Windows environment key.
  const keys = windows ? Object.keys(launchEnv).sort() : [];
  const value = name => launchEnv[windows ? keys.find(key => key.toUpperCase() === name) : name];
  const home = codexHome ?? ((codexHomePool && route?.codexHome) || value('CODEX_HOME'));
  const profile = value(windows ? 'USERPROFILE' : 'HOME') || homedir();
  const selected = typeof home === 'string' && home.trim() ? home : path.join(profile, '.codex');
  for (const key of codexHome === undefined ? keys : Object.keys(launchEnv)) {
    if (key !== 'CODEX_HOME' && key.toUpperCase() === 'CODEX_HOME') delete launchEnv[key];
  }
  launchEnv.CODEX_HOME = path.resolve(workspace || directory || process.cwd(), selected);
  return launchEnv;
}

async function codexHomePool(entries, { route, env, directory, config, statePath, explicitHomes, allowPartial = false }) {
  if (entries === undefined) return undefined;
  const noEnabledHomes = () => fail('codex-cli-no-enabled-home',
    'No enabled Codex Home is available.', { terminal: true, notSent: true });
  const hasEnabledEntries = entries.some(entry => entry.enabled !== false);
  if (explicitHomes && !hasEnabledEntries) throw noEnabledHomes();
  let validationError;
  const validHome = async (home, requireAuth = true) => {
    let resolved;
    try {
      resolved = await realpath(home);
      const stat = await lstat(requireAuth ? path.join(resolved, 'auth.json') : resolved);
      return (requireAuth ? stat.isFile() : stat.isDirectory()) ? resolved : undefined;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return undefined;
      error.message = redactCodexDiagnostic(error.message, { redactHomes: compileHomeRedactor(resolved ? [home, resolved] : [home]) });
      if (!allowPartial) throw error;
      validationError ??= error;
      return undefined;
    }
  };
  const defaultPath = path.resolve(directory, resolveCodexHome({ route, env }));
  const [authenticatedHome, ...configured] = await Promise.all([
    validHome(defaultPath),
    ...entries.map(async entry => ({ ...entry, codexHome: await validHome(entry.codexHome) })),
  ]);
  let defaultHome = authenticatedHome;
  if (!defaultHome && !explicitHomes) {
    defaultHome = entries.length === 0 ? defaultPath : await validHome(defaultPath, false);
  }
  const unique = new Map();
  for (const entry of configured) {
    const key = codexHomeKey(entry.codexHome);
    if (key && !unique.has(key)) unique.set(key, entry);
  }
  const primaryKey = codexHomeKey(defaultHome);
  const configuredPrimary = unique.get(primaryKey);
  const primary = !explicitHomes && defaultHome && (!configuredPrimary || configuredPrimary.enabled === false)
    ? { codexHome: defaultHome } : configuredPrimary;
  unique.delete(primaryKey);
  const homes = [primary, ...unique.values()].filter(entry => entry && entry.enabled !== false);
  if (!homes.length) throw validationError ?? noEnabledHomes();
  const configFile = config.configFile || env.FUTUREAIDE_CONFIG;
  return {
    homes,
    validationError,
    defaultHome: defaultHome ?? defaultPath,
    baseRoute: route,
    cooldownMs: resolveCodexHomeCooldownMs(config),
    statePath: resolveCodexHomesStatePath(defaultHome ?? defaultPath, configFile, statePath),
  };
}

async function readCodexHomesState(filename) {
  const saved = await readJson(filename);
  return { activeHome: null, exhaustedHomes: {}, threadHomes: {}, ...saved };
}

function hasCodexHomeSwitched(state, codexHome) {
  const isOtherHome = candidate => candidate && codexHomeKey(candidate) !== codexHomeKey(codexHome);
  return state.hasSwitched || isOtherHome(state.activeHome)
    || Object.keys(state.exhaustedHomes).some(isOtherHome) || Object.values(state.threadHomes).some(isOtherHome);
}

export async function updateLockedHomeFile(filename, read, update) {
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true });
  // Hold an interprocess lock across the JSON read/modify/write. SQLite releases
  // its lock even if a detached worker is killed while updating the file.
  const lock = new DatabaseSync(filename + '.lock');
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (![5, 6].includes(error.errcode) || Date.now() >= deadline) throw error;
        await delay(30);
      }
    }
    const state = await read(filename);
    const result = update(state);
    await writeJsonFile(directory, path.basename(filename), state, { retryMs: 3000, mode: 0o600 });
    return result;
  } finally { lock.close(); }
}

function updateCodexHomesState(filename, update) {
  return updateLockedHomeFile(filename, readCodexHomesState, update);
}

function ownedCodexThreadsPath(codexHome) {
  return path.join(codexHome, 'futureaide-control', CODEX_OWNED_THREADS);
}

async function readOwnedCodexThreads(filename) {
  const saved = await readJson(filename);
  if (saved === undefined) return [];
  if (!Array.isArray(saved) || saved.some(threadId => typeof threadId !== 'string' || !threadId.trim())) {
    throw new Error('Invalid Codex thread ownership record.');
  }
  return saved;
}

function recordOwnedCodexThreads(codexHome) {
  let recordedThread;
  let ownershipWarning;
  return async snapshot => {
    const threadId = snapshot.observedThreadId;
    const isNewThread = snapshot.sessionStarted && threadId && threadId !== recordedThread;
    if (isNewThread) {
      recordedThread = threadId;
      if (!ownershipWarning) {
        try {
          await updateLockedHomeFile(ownedCodexThreadsPath(codexHome), readOwnedCodexThreads, owned => {
            const previous = owned.indexOf(threadId);
            if (previous !== -1) owned.splice(previous, 1);
            owned.push(threadId);
            if (owned.length > CODEX_THREAD_HOME_LIMIT) owned.splice(0, owned.length - CODEX_THREAD_HOME_LIMIT);
          });
        } catch {
          ownershipWarning = {
            code: 'codex-thread-ownership-unavailable', message: 'Could not record this Codex thread in its Home.',
            time: new Date().toISOString(),
          };
        }
      }
    }
    // Exit grace can publish a clone taken before the running snapshot was written.
    if (ownershipWarning && !snapshot.warnings?.some(warning => warning.code === ownershipWarning.code)) {
      snapshot.warnings = [...(snapshot.warnings ?? []), ownershipWarning];
    }
    return isNewThread ? threadId : undefined;
  };
}

async function hasNativeCodexThread(directory, threadId) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && CODEX_ROLLOUT_NAME.exec(entry.name)?.[1] === threadId) return true;
    if (entry.isDirectory() && await hasNativeCodexThread(path.join(directory, entry.name), threadId)) return true;
  }
  return false;
}

export async function canResumeCodexThread(codexHome, threadId, threadHomes) {
  if (Object.hasOwn(threadHomes ?? {}, threadId) && typeof threadHomes[threadId] === 'string'
      && codexHomeKey(threadHomes[threadId]) === codexHomeKey(codexHome)) return true;
  const owned = await readOwnedCodexThreads(ownedCodexThreadsPath(codexHome)).catch(() => []);
  return owned.includes(threadId) || hasNativeCodexThread(path.join(codexHome, 'sessions'), threadId);
}

function evidencedWeeklyReset(record) {
  if (validWeeklyReset(record?.weeklyResetAt, record?.exhaustedAt)) return record.weeklyResetAt;
}

function selectCodexHome(pool, state, { attempted = new Set(), allowCooling = false, readinessOnly = false, preferredHome } = {}) {
  const now = Date.now();
  const available = pool.homes.filter(({ codexHome }) => !attempted.has(codexHome));
  const healthy = available.filter(({ codexHome }) => {
    const exhausted = state.exhaustedHomes[codexHome];
    return !((evidencedWeeklyReset(exhausted) ?? exhausted?.cooldownUntil) > now);
  });
  const preferred = healthy.find(({ codexHome }) => codexHomeKey(codexHome) === codexHomeKey(preferredHome))
    ?? healthy.find(({ codexHome }) => codexHomeKey(codexHome) === codexHomeKey(state.activeHome));
  if (preferred || healthy.length || !allowCooling) return preferred ?? healthy[0];
  const shortCooling = available.filter(({ codexHome }) => !(evidencedWeeklyReset(state.exhaustedHomes[codexHome]) > now));
  const candidates = readinessOnly && !shortCooling.length ? available : shortCooling;
  const exhaustedAt = ({ codexHome }) => state.exhaustedHomes[codexHome].exhaustedAt
    ?? state.exhaustedHomes[codexHome].cooldownUntil;
  return candidates.sort((a, b) => exhaustedAt(a) - exhaustedAt(b))[0];
}

function resolveCodexHomeRoute(home, { config, env = process.env, resolveRoute, checkProxy } = {}) {
  const override = home?.proxy ?? home?.proxyPort;
  if (override !== undefined) {
    config = { ...config, cliRoutes: { ...config?.cliRoutes, 'codex-cli': override } };
    env = Object.fromEntries(Object.entries(env).filter(([key]) => !CODEX_ROUTE_ENV.test(key)));
  }
  return resolveCliLaunchRoute({ target: 'codex-cli', config, env, checkProxy,
    resolveRoute: resolveRoute && (options => resolveRoute({ ...options, codexHome: home?.codexHome })) });
}

export async function resolveCodexTurnRoute(turn, { env, checkProxy, home } = {}) {
  const config = await cliTurnConfig(turn, env);
  const route = await resolveCodexHomeRoute(home, { config, env, checkProxy });
  return home ? { ...route, codexHome: home.codexHome } : route;
}

function parseTopLevelTomlString(content, key) {
  let inSection = false;
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) { inSection = true; continue; }
    if (inSection) continue;
    const match = line.match(new RegExp(`^${key}\\s*=\\s*"([^"]+)"`));
    if (match) return match[1].trim();
  }
  return null;
}

/**
 * Read available Codex models and default selection from `$CODEX_HOME/models_cache.json`
 * and `$CODEX_HOME/config.toml` with zero model turns and zero subprocess overhead.
 */
export async function readCodexCliModels({ codexHome, read = readFile, configuredModels = [] } = {}) {
  const home = codexHome || path.join(homedir(), '.codex');
  let defaultModel = null;
  let defaultEffort = null;
  try {
    const toml = await read(path.join(home, 'config.toml'), 'utf8');
    defaultModel = parseTopLevelTomlString(toml, 'model');
    defaultEffort = parseTopLevelTomlString(toml, 'model_reasoning_effort');
  } catch { /* config.toml optional */ }

  let cache;
  try { cache = JSON.parse(await read(path.join(home, 'models_cache.json'), 'utf8')); }
  catch { cache = null; }

  const rawModels = Array.isArray(cache?.models) ? cache.models : [];
  const configured = new Set(configuredModels.map(id => id.toLowerCase()));
  const visible = rawModels.filter(item => item && typeof item.slug === 'string'
    && (item.visibility === undefined || item.visibility === 'list' || item.slug === defaultModel
      || configured.has(item.slug.toLowerCase())));

  const models = visible.map(item => {
    const efforts = Array.isArray(item.supported_reasoning_levels) && item.supported_reasoning_levels.length
      ? item.supported_reasoning_levels
        .map(level => (typeof level === 'string' ? level : level?.effort))
        .filter(Boolean)
        .map(id => ({ id }))
      : CODEX_CLI_EFFORTS.map(id => ({ id }));
    return {
      id: item.slug,
      name: item.display_name || item.slug,
      reasoning: {
        efforts,
        ...(typeof item.default_reasoning_level === 'string' ? { defaultEffort: item.default_reasoning_level } : {}),
      },
    };
  });

  if (defaultModel && !models.some(model => model.id === defaultModel)) {
    models.unshift({
      id: defaultModel,
      name: defaultModel,
      reasoning: { efforts: CODEX_CLI_EFFORTS.map(id => ({ id })) },
    });
  }
  for (const id of configuredModels) {
    if (!models.some(model => model.id.toLowerCase() === id.toLowerCase())) {
      models.push({ id, name: id, reasoningEfforts: CODEX_CLI_EFFORTS });
    }
  }

  return {
    groups: [{ id: 'openai', models }],
    ...(defaultModel ? {
      default: {
        provider: 'openai',
        model: defaultModel,
        ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
      },
    } : {}),
    note: 'Models loaded from local Codex CLI catalog ($CODEX_HOME/models_cache.json).',
  };
}

async function runCliCommand(cliSpec, args, { cwd, env, exec = execFileAsync, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const { stdout, stderr } = await exec(cliSpec.command, [...cliSpec.prefixArgs, ...args], {
      encoding: 'utf8',
      cwd,
      env,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return { code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    return {
      code: Number.isFinite(error?.code) ? Number(error.code) : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? ''),
      fallbackError: error?.stderr == null ? String(error?.message ?? '') : undefined,
      interrupted: !Number.isInteger(error?.code) || Boolean(error?.killed || error?.signal),
    };
  }
}

function codexLoginEvidence({ code, stdout, stderr, interrupted }) {
  if (interrupted || (code !== 0 && code !== 1)) return null;
  // Codex can print the status to stderr. Both streams can also carry diagnostics.
  const lines = `${stdout}\n${stderr}`.split(/\r?\n/).map(line => line.trim());
  const loggedOut = lines.some(line => /^not logged in$/i.test(line));
  const loggedIn = lines.some(line => /^logged in(?: as \S+| using \S.*)?$/i.test(line));
  if (loggedOut === loggedIn) return null;
  if (loggedOut) return false;
  return code === 0 ? true : null;
}

export function resolveCodexProbeRoute({ config, env, resolveRoute } = {}) {
  return resolveCliLaunchRoute({ target: 'codex-cli', config, env,
    ...(resolveRoute ? { resolveRoute: options => resolveRoute({ ...options, client: 'codex' }) } : {}) });
}

export async function statusProbeRouteGuard({ target, config, env, resolveRoute }) {
  const filename = config?.configFile || env.FUTUREAIDE_CONFIG;
  if (!filename) return { config, recheck: recheckCliProbeRoute };
  const configPath = path.resolve(filename);
  const read = () => lstat(configPath).then(() => loadConfig(configPath, config?.profile ?? undefined)).catch(() => undefined);
  const initial = await read();
  const withMemberOverride = disk => {
    const override = config?.readMemberProxyOverride?.();
    return override === undefined ? disk : { ...disk, cliRoutes: { ...disk.cliRoutes, [target]: override } };
  };
  const homeBinding = (snapshot, home) => {
    const entry = resolveCodexFallbackHomes(snapshot, env, path.dirname(configPath))
      ?.find(entry => codexHomeKey(entry.codexHome) === codexHomeKey(home.codexHome));
    return entry && { enabled: entry.enabled !== false, proxy: entry.proxy ?? entry.proxyPort };
  };
  return {
    config: initial ? withMemberOverride(initial) : {},
    async recheck(resolve, expected, home, binding = homeBinding, resolveHome = resolveCodexHomeRoute) {
      const current = await recheckCliProbeRoute(resolve, expected);
      if (!current.ok) return current;
      const disk = await read();
      if (initial && disk && isDeepStrictEqual(
        cliLaunchConfig(initial, undefined, target), cliLaunchConfig(disk, undefined, target),
      ) && (!home || isDeepStrictEqual(await binding(initial, home), await binding(disk, home)))) {
        if (!resolveRoute) return current;
        // A custom resolver can close over a superseded binding. Check its actual
        // result against the authorized route without invoking that resolver.
        const authorized = withMemberOverride(disk);
        return recheckCliProbeRoute(() => home
          ? resolveHome(home, { config: authorized, env })
          : resolveCliLaunchRoute({ target, config: authorized, env }), current);
      }
      return { ...current, ok: false, code: 'proxy-unavailable', proxyReachable: false,
        error: 'The CLI route configuration changed or could not be read during the status probe. Retry status for the current route.' };
    },
  };
}

function codexProbeHomePool({ route, config, workspace, env, codexHomesStatePath, allowPartial }) {
  const configFile = config.configFile || env.FUTUREAIDE_CONFIG;
  const entries = resolveCodexFallbackHomes(config, env, configFile ? path.dirname(path.resolve(configFile)) : workspace);
  return codexHomePool(entries, {
    route, env, directory: workspace, config, statePath: codexHomesStatePath,
    explicitHomes: usesExplicitCodexHomes(config, env), allowPartial,
  });
}

export async function resolveCodexPoolHome({
  route, config = {}, workspace = config.workspace ?? process.cwd(), env = process.env, threadId, ownedOnly = false,
} = {}) {
  const pool = await codexProbeHomePool({
    route: route?.[BASE_CODEX_ROUTE] ?? route, config, workspace, env, allowPartial: Boolean(threadId),
  });
  if (!pool) return undefined;
  const state = await readCodexHomesState(pool.statePath).catch(() => undefined);
  const threadHomes = state?.threadHomes ?? {};
  const threadHome = threadId && Object.hasOwn(threadHomes, threadId) ? threadHomes[threadId] : undefined;
  const owned = threadHome && pool.homes.find(({ codexHome }) => codexHomeKey(codexHome) === codexHomeKey(threadHome));
  if (owned) return owned.codexHome;
  if (pool.validationError) throw pool.validationError;
  if (ownedOnly) return undefined;
  const home = state ? selectCodexHome(pool, state, { allowCooling: true, readinessOnly: true }) : pool.homes[0];
  return home.codexHome;
}

/**
 * Probe Codex CLI readiness:
 *   1. Resolve and verify network route (manual proxy or explicit direct) FAIL-CLOSED.
 *   2. Discover codex.exe binary.
 *   3. Check `codex --version` and `codex login status` with clean proxy env.
 */
export async function probeCodexCli({
  cliPath,
  cli,
  config = {},
  workspace = config.workspace ?? process.cwd(),
  env = process.env,
  findCli = findCodexCli,
  resolveRoute,
  exec = execFileAsync,
  read = readFile,
  timeoutMs = PROBE_TIMEOUT_MS,
  codexHomesStatePath,
} = {}) {
  const guard = await statusProbeRouteGuard({ target: 'codex-cli', config, env, resolveRoute });
  const resolveBase = () => resolveCodexProbeRoute({ config: guard.config, env, resolveRoute });
  const baseRoute = await resolveBase();
  let pool;
  try {
    pool = await codexProbeHomePool({ route: baseRoute, config: guard.config, workspace, env, codexHomesStatePath });
  } catch (error) {
    if (error.code !== 'codex-cli-no-enabled-home') throw error;
    return { ok: false, code: error.code, error: error.message, cli: null, version: null, authReady: null };
  }
  let spec = normalizeCliSpec(cli ?? cliPath);
  const getSpec = async () => spec ??= normalizeCliSpec(await findCli({
    explicitPath: typeof cliPath === 'string' ? cliPath : undefined, env,
  }));
  const probeRoute = (route, resolve, binding = route, home) =>
    probeCodexRoute(route, { pool, workspace, env, getSpec, exec, read, timeoutMs,
      recheck: () => guard.recheck(resolve, binding, home) });
  if (!pool) return probeRoute(baseRoute, resolveBase);

  const homesState = await readCodexHomesState(pool.statePath);
  const attempted = new Set();
  let firstFailure;
  while (attempted.size < pool.homes.length) {
    const home = selectCodexHome(pool, homesState, { attempted, allowCooling: true, readinessOnly: true });
    attempted.add(home.codexHome);
    const hasOverride = (home.proxy ?? home.proxyPort) !== undefined;
    const resolve = hasOverride ? () => resolveCodexHomeRoute(home, { config: guard.config, env, resolveRoute }) : resolveBase;
    const binding = hasOverride ? await resolve() : baseRoute;
    const route = { ...binding, codexHome: home.codexHome, [BASE_CODEX_ROUTE]: baseRoute,
      [PROBED_CODEX_ACTIVE_HOME]: homesState.activeHome };
    const result = await probeRoute(route, resolve, binding, home);
    if (result.ok || result.code === 'codex-cli-not-found' || (route.ok && result.route?.ok === false)) return result;
    firstFailure ??= result;
  }
  return firstFailure;
}

async function probeCodexRoute(route, { pool, workspace, env, getSpec, exec, read, timeoutMs, recheck }) {
  const launch = { route, workspace, codexHomePool: pool };
  const diagnostics = codexDiagnosticContext(launch, env);
  const diagnostic = value => redactCodexDiagnostic(value, diagnostics);
  const routeFailure = current => {
    const error = diagnostic(current.error || 'Codex CLI proxy route is unavailable.');
    return {
      ok: false,
      code: current.code || 'proxy-unavailable',
      error,
      route: { ...current, error },
      cli: null,
      version: null,
      authReady: null,
    };
  };
  if (!route.ok) return routeFailure(route);

  const spec = await getSpec();
  const beforeVersion = await recheck();
  if (!beforeVersion.ok) return routeFailure(beforeVersion);
  if (!spec) {
    return {
      ok: false,
      code: 'codex-cli-not-found',
      error: 'The Codex CLI (codex.exe) was not found.',
      route,
      cli: null,
      version: null,
      authReady: null,
    };
  }

  const childEnv = codexLaunchEnvironment(launch, env);
  const ver = await runCliCommand(spec, ['--version'], { env: childEnv, exec, timeoutMs });
  if (ver.code !== 0 || !ver.stdout.trim()) {
    return {
      ok: false,
      code: 'codex-cli-probe-failed',
      error: `codex --version failed (code ${ver.code}): ${diagnostic(ver.fallbackError || ver.stderr || ver.stdout || 'no output').trim().slice(0, 400)}`,
      route,
      cli: spec.command,
      version: null,
      authReady: null,
      codexHome: childEnv.CODEX_HOME,
    };
  }
  const version = diagnostic(ver.stdout).trim().split(/\r?\n/).find(line => line.trim())?.trim() ?? null;

  const beforeAuth = await recheck();
  if (!beforeAuth.ok) return routeFailure(beforeAuth);
  const auth = await runCliCommand(
    spec,
    ['login', 'status'],
    { env: childEnv, exec, timeoutMs },
  );
  const authReady = codexLoginEvidence(auth);
  const authText = `${auth.stdout}\n${auth.fallbackError ?? auth.stderr}`.trim();
  if (auth.code !== 0 || /not\s+logged\s+in/i.test(authText)) {
    if (readNonEmptyEnv(childEnv, 'OPENAI_API_KEY')) {
      return {
        ok: true,
        code: 'ok',
        cli: spec.command,
        spec,
        version,
        authReady,
        auth: { loggedIn: true, detail: 'env:OPENAI_API_KEY' },
        route,
        codexHome: childEnv.CODEX_HOME,
      };
    }
    const customProvider = await readCustomModelProviderAuth(childEnv.CODEX_HOME, childEnv, read);
    if (customProvider) {
      return {
        ok: true,
        code: 'ok',
        cli: spec.command,
        spec,
        version,
        authReady,
        auth: { loggedIn: true, detail: `model_provider:${customProvider.provider}` },
        route,
        codexHome: childEnv.CODEX_HOME,
      };
    }
    return {
      ok: false,
      code: 'codex-cli-auth-required',
      error: `Codex CLI is not signed in (${diagnostic(authText).slice(0, 300) || 'run codex login'}).`,
      route,
      cli: spec.command,
      version,
      authReady,
      ...(childEnv.CODEX_HOME ? { codexHome: childEnv.CODEX_HOME } : {}),
    };
  }

  return {
    ok: true,
    code: 'ok',
    cli: spec.command,
    spec,
    version,
    authReady,
    auth: { loggedIn: true, detail: diagnostic(authText).split(/\r?\n/)[0]?.trim() ?? 'Logged in' },
    route,
    codexHome: childEnv.CODEX_HOME,
  };
}

// ---------------------------------------------------------------------------
// Prompt, callback MCP config & argv construction
// ---------------------------------------------------------------------------

/** Encode a TOML string literal safely (handles Windows backslashes and quotes). */
export function tomlString(value) {
  return JSON.stringify(String(value ?? ''));
}

const bareTomlKey = value => /^[A-Za-z0-9_-]+$/.test(value);
const tomlKey = value => bareTomlKey(value) ? value : tomlString(value);
const tomlTable = entries => `{${entries.map(([key, value]) => `${tomlKey(key)}=${value}`).join(',')}}`;

const unreadableMcpConfig = () => fail('codex-config-unreadable',
  'Could not read the Codex MCP configuration for this managed turn.', { terminal: true, notSent: true });

function* lexToml(source) {
  const delimiter = /[ \t\r\n#"'[\]{},.=]/;
  let at = source.startsWith('\uFEFF') ? 1 : 0;
  while (at < source.length) {
    const char = source[at];
    if (char === ' ' || char === '\t' || char === '\r') {
      at++;
    } else if (char === '#') {
      at = source.indexOf('\n', at);
      if (at === -1) return;
    } else if (char === '"' || char === "'") {
      const triple = char.repeat(3);
      const multiline = source.startsWith(triple, at);
      const closing = multiline ? triple : char;
      const start = at + closing.length;
      let end = start;
      while (end < source.length && !source.startsWith(closing, end)) {
        if (!multiline && source[end] === '\n') throw unreadableMcpConfig();
        end += char === '"' && source[end] === '\\' ? 2 : 1;
      }
      if (end >= source.length) throw unreadableMcpConfig();
      at = end + closing.length;
      // One or two quotes immediately before a multiline terminator belong to the string.
      if (multiline) while (at < end + 5 && source[at] === char) at++;
      yield { kind: 'string', text: source.slice(start, at - closing.length), quote: char, multiline };
    } else if ('\n[]{},.='.includes(char)) {
      at++;
      yield { kind: char };
    } else {
      const start = at++;
      while (at < source.length && !delimiter.test(source[at])) at++;
      yield { kind: 'bare', text: source.slice(start, at) };
    }
  }
}

const TOML_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

function tomlTokenText({ text, quote, multiline }) {
  if (multiline) text = text.replace(/^\r?\n/, '').replace(/\r\n/g, '\n');
  if (quote !== '"') return text;
  return text.replace(/\\([ \t]*\n[ \t\n]*|x[\dA-Fa-f]{2}|u[\dA-Fa-f]{4}|U[\dA-Fa-f]{8}|[\s\S])/g, (_, escape) => {
    if (escape.includes('\n') && multiline) return '';
    if (escape.length > 1 && /^[xuU]/.test(escape)) {
      const codePoint = Number.parseInt(escape.slice(1), 16);
      if (codePoint > 0x10ffff) throw unreadableMcpConfig();
      return String.fromCodePoint(codePoint);
    }
    if (!Object.hasOwn(TOML_ESCAPES, escape)) throw unreadableMcpConfig();
    return TOML_ESCAPES[escape];
  });
}

// Project the MCP registrations and their bridge arguments. Other TOML values
// are skipped with their string and container boundaries intact.
function scanCodexMcpServers(content) {
  const tokens = lexToml(content.toString('utf8'));
  let token = tokens.next().value;
  const advance = () => { token = tokens.next().value; };
  const take = kind => {
    if (token?.kind !== kind) return false;
    advance();
    return true;
  };
  const expect = kind => { if (!take(kind)) throw unreadableMcpConfig(); };
  const skipLines = () => { while (take('\n')) { /* line break */ } };
  const servers = new Map();
  const arrayServers = new Set();

  function register(name) {
    if (!servers.has(name)) servers.set(name, []);
    return servers.get(name);
  }

  function readKeyPath() {
    const keys = [];
    do {
      if (!token || token.multiline || (token.kind !== 'string'
          && (token.kind !== 'bare' || !bareTomlKey(token.text)))) throw unreadableMcpConfig();
      keys.push(tomlTokenText(token));
      advance();
    } while (take('.'));
    return keys;
  }

  function readItems(close, readItem) {
    skipLines();
    while (token && token.kind !== close) {
      readItem();
      skipLines();
      if (!take(',')) break;
      skipLines();
    }
    expect(close);
  }

  function skipValue() {
    const closing = [];
    while (token) {
      const { kind } = token;
      if (!closing.length && '\n,]}'.includes(kind)) return;
      if (kind === '[') closing.push(']');
      if (kind === '{') closing.push('}');
      if ((kind === ']' || kind === '}') && closing.pop() !== kind) throw unreadableMcpConfig();
      advance();
    }
    if (closing.length) throw unreadableMcpConfig();
  }

  function readAssignment(section) {
    const keys = [...section, ...readKeyPath()];
    expect('=');
    const [root, name, field] = keys;
    if (root === 'mcp_servers' && !arrayServers.has(name)) {
      if (keys.length <= 2 && take('{')) {
        if (name !== undefined) register(name);
        return readItems('}', () => readAssignment(keys));
      }
      if (keys.length > 2) {
        const scripts = register(name);
        if (keys.length === 3 && field === 'args' && take('[')) {
          return readItems(']', () => {
            if (token.kind !== 'string') return skipValue();
            const arg = tomlTokenText(token);
            if (/\.mjs$/i.test(arg)) scripts.push(arg);
            advance();
          });
        }
      }
    }
    skipValue();
  }

  let section = [];
  skipLines();
  while (token) {
    if (take('[')) {
      const array = take('[');
      section = readKeyPath();
      expect(']');
      if (array) expect(']');
      const [root, name] = section;
      if (root === 'mcp_servers' && name !== undefined) {
        if (array && section.length === 2) arrayServers.add(name);
        else if (!arrayServers.has(name)) register(name);
      }
    } else {
      readAssignment(section);
    }
    if (token) expect('\n');
    skipLines();
  }
  return [...servers];
}

function readNonEmptyEnv(env, key) {
  if (!env || typeof key !== 'string' || !key.trim()) return '';
  const direct = env[key];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (process.platform === 'win32') {
    const upper = key.toUpperCase();
    for (const [entryKey, value] of Object.entries(env)) {
      if (entryKey.toUpperCase() === upper && typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  }
  return '';
}

async function readCustomModelProviderAuth(home, env, read) {
  let content;
  try { content = await read(path.join(home, 'config.toml'), 'utf8'); }
  catch { return null; }
  return detectCustomModelProviderAuth(content, env);
}

function detectCustomModelProviderAuth(content, env) {
  const source = Buffer.isBuffer(content) ? content.toString('utf8') : String(content ?? '');
  if (!source.trim()) return null;
  try {
    const tokens = lexToml(source);
    let token = tokens.next().value;
    const advance = () => { token = tokens.next().value; };
    const take = kind => {
      if (token?.kind !== kind) return false;
      advance();
      return true;
    };
    const expect = kind => { if (!take(kind)) throw new Error('invalid toml'); };
    const skipLines = () => { while (take('\n')) { /* line break */ } };

    let topLevelProvider = null;
    const providers = new Map();
    const arrayProviders = new Set();

    function registerProvider(name) {
      if (!providers.has(name)) {
        providers.set(name, {
          experimentalBearerToken: '',
          apiKey: '',
          requiresOpenaiAuth: null,
          envKey: '',
        });
      }
      return providers.get(name);
    }

    function readKeyPath() {
      const keys = [];
      do {
        if (!token || token.multiline || (token.kind !== 'string'
            && (token.kind !== 'bare' || !bareTomlKey(token.text)))) throw new Error('invalid key');
        keys.push(tomlTokenText(token));
        advance();
      } while (take('.'));
      return keys;
    }

    function readItems(close, readItem) {
      skipLines();
      while (token && token.kind !== close) {
        readItem();
        skipLines();
        if (!take(',')) break;
        skipLines();
      }
      expect(close);
    }

    function skipValue() {
      const closing = [];
      while (token) {
        const { kind } = token;
        if (!closing.length && '\n,]}'.includes(kind)) return;
        if (kind === '[') closing.push(']');
        if (kind === '{') closing.push('}');
        if ((kind === ']' || kind === '}') && closing.pop() !== kind) throw new Error('invalid value');
        advance();
      }
      if (closing.length) throw new Error('unterminated value');
    }

    function readAssignment(section) {
      const keys = [...section, ...readKeyPath()];
      expect('=');
      if (keys.length === 1 && keys[0] === 'model_provider') {
        if (token?.kind === 'string') {
          topLevelProvider = tomlTokenText(token).trim();
          advance();
          return;
        }
        return skipValue();
      }
      const [root, name, field] = keys;
      if (root === 'model_providers' && !arrayProviders.has(name)) {
        if (keys.length <= 2 && take('{')) {
          if (name !== undefined) registerProvider(name);
          return readItems('}', () => readAssignment(keys));
        }
        if (keys.length >= 2 && name !== undefined) {
          const entry = registerProvider(name);
          if (keys.length === 3) {
            if (field === 'experimental_bearer_token' && token?.kind === 'string') {
              entry.experimentalBearerToken = tomlTokenText(token).trim();
              advance();
              return;
            }
            if (field === 'api_key' && token?.kind === 'string') {
              entry.apiKey = tomlTokenText(token).trim();
              advance();
              return;
            }
            if (field === 'env_key' && token?.kind === 'string') {
              entry.envKey = tomlTokenText(token).trim();
              advance();
              return;
            }
            if (field === 'requires_openai_auth' && token?.kind === 'bare'
                && (token.text === 'true' || token.text === 'false')) {
              entry.requiresOpenaiAuth = token.text === 'true';
              advance();
              return;
            }
          }
        }
      }
      skipValue();
    }

    let section = [];
    skipLines();
    while (token) {
      if (take('[')) {
        const array = take('[');
        section = readKeyPath();
        expect(']');
        if (array) expect(']');
        const [root, name] = section;
        if (root === 'model_providers' && name !== undefined) {
          if (array && section.length === 2) arrayProviders.add(name);
          else if (!arrayProviders.has(name)) registerProvider(name);
        }
      } else {
        readAssignment(section);
      }
      if (token) expect('\n');
      skipLines();
    }

    if (!topLevelProvider || topLevelProvider.toLowerCase() === 'openai') return null;
    const providerConfig = providers.get(topLevelProvider);
    if (!providerConfig) return null;
    const ready = Boolean(providerConfig.experimentalBearerToken)
      || Boolean(providerConfig.apiKey)
      || providerConfig.requiresOpenaiAuth === false
      || Boolean(providerConfig.envKey && readNonEmptyEnv(env, providerConfig.envKey));
    return ready ? { provider: topLevelProvider } : null;
  } catch {
    return null;
  }
}

function globalCodexMcpServers(codexHome) {
  let content;
  try { content = readFileSync(path.join(codexHome, 'config.toml')); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw unreadableMcpConfig();
  }
  return scanCodexMcpServers(content);
}

const hasCallbackCommand = config => typeof config?.command === 'string' && Boolean(config.command.trim());
const isFutureaideRegistration = (scripts, reportScript) => scripts.some(script => script === reportScript
  || /(?:^|[\\/])futureaide-control(?:[\\/][^\\/]+)?[\\/]src[\\/](?:mcp-server|cli-callback-bridge)\.mjs$/i.test(script));

/** Build concise callback instructions prepended to the first managed turn. */
export function codexCallbackPrompt({ serverName = DEFAULT_CODEX_CALLBACK_SERVER, name, message, isResume = false, prompt } = {}) {
  if (isResume) return String(message ?? '');
  const server = String(serverName || DEFAULT_CODEX_CALLBACK_SERVER);
  const lines = [
    name ? '受管子代理（' + name + '）。普通回复上级收不到。' : '受管子代理。普通回复上级收不到。',
    '先完成授权内能独立做的事。只在必须由上级决定时调 ' + server + ' 的 FAC_ask({ message }) 并停步。进度报 FAC_report({ message, final: false })，完工调 FAC_report({ message, final: true })。',
  ];
  if (typeof prompt === 'string' && prompt.trim()) lines.push('', prompt.trim());
  lines.push('', String(message ?? ''));
  return lines.join('\n');
}

/**
 * Resolve the Codex CLI `service_tier` override for a managed turn.
 * Precedence: explicit `serviceTier` > `env.FUTUREAIDE_CODEX_SERVICE_TIER` > `config`.
 * The default and an explicit `false` leave the service tier to Codex CLI.
 */
export function resolveCodexServiceTier({ serviceTier, config, env = process.env } = {}) {
  const behavior = config?.behavior && typeof config.behavior === 'object' ? config.behavior : undefined;
  const candidates = [
    serviceTier,
    readNonEmptyEnv(env, CODEX_SERVICE_TIER_ENV),
    config?.codexServiceTier,
    config?.codexCliServiceTier,
    config?.serviceTier,
    behavior?.codexServiceTier,
    behavior?.codexCliServiceTier,
    behavior?.serviceTier,
  ];
  for (const candidate of candidates) {
    if (candidate === false) return null;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().toLowerCase();
    }
  }
  return DEFAULT_CODEX_SERVICE_TIER;
}

/**
 * Build argv for `codex exec` (fresh turn) or `codex exec resume` (subsequent turns).
 * Prompt is passed on stdin (`-`), avoiding Windows 8191-char command line limits.
 * Turn-scoped callback MCP server is injected via `-c mcp_servers.<server>...` with
 * zero edits to `~/.codex/config.toml` or workspace files.
 */
export function buildCodexCliArgs({
  workspace,
  threadId,
  resume = false,
  model,
  effort,
  serviceTier,
  config,
  env = process.env,
  reportConfig,
  turnDir,
  codexHome = resolveCodexHome(),
  mcpServers,
  compactSwitch,
} = {}) {
  const args = ['exec'];
  if (resume && threadId) {
    args.push('resume');
  }
  args.push('--json', '--skip-git-repo-check');
  if (!resume && workspace) {
    args.push('--cd', String(workspace));
  }
  if (typeof model === 'string' && model.trim()) {
    args.push('--model', model.trim());
  }
  if (typeof effort === 'string' && effort.trim()) {
    const normalized = effort.trim().toLowerCase();
    args.push('-c', `model_reasoning_effort=${tomlString(normalized)}`);
  }
  const resolvedServiceTier = resolveCodexServiceTier({ serviceTier, config, env });
  if (resolvedServiceTier) {
    args.push('-c', `service_tier=${tomlString(resolvedServiceTier)}`);
  }
  if (hasCallbackCommand(reportConfig)) {
    const serverName = (typeof reportConfig.serverName === 'string' && reportConfig.serverName.trim())
      || DEFAULT_CODEX_CALLBACK_SERVER;
    const serverArgs = Array.isArray(reportConfig.args) ? reportConfig.args.map(String) : [];
    const dottedOverrides = [], tableOverrides = [];
    const override = (name, settings) => {
      if (bareTomlKey(name)) {
        for (const [key, value] of settings) dottedOverrides.push(`mcp_servers.${name}.${key}=${value}`);
      } else {
        // The native CLI splits -c paths at every dot, including quoted keys.
        // A table value merges into mcp_servers and preserves the exact name.
        tableOverrides.push([name, tomlTable(settings)]);
      }
    };
    if (reportConfig.disableGlobalFutureaide !== false) {
      for (const [name, scripts] of mcpServers ?? globalCodexMcpServers(codexHome)) {
        if (name !== serverName && isFutureaideRegistration(scripts, serverArgs[0])) {
          override(name, [['enabled', 'false']]);
        }
      }
    }
    const mergedServerEnv = new Map();
    for (const sourceEnv of [reportConfig.callerEnv, reportConfig.env]) {
      if (sourceEnv && typeof sourceEnv === 'object' && !Array.isArray(sourceEnv)) {
        for (const [key, val] of Object.entries(sourceEnv)) {
          if (val !== undefined && val !== null) mergedServerEnv.set(key, tomlString(val));
        }
      }
    }
    if (turnDir) {
      // Carry turnDir in a harmless env key on the callback server so Windows CIM
      // identity checks can always match this codex.exe process to its exact turnDir.
      mergedServerEnv.set('FUTUREAIDE_TURN_DIR', tomlString(turnDir));
    }
    const injection = [
      ['command', tomlString(reportConfig.command.trim())],
      ['args', `[${serverArgs.map(tomlString).join(',')}]`],
      ['enabled', 'true'],
    ];
    if (mergedServerEnv.size) {
      if (bareTomlKey(serverName) && [...mergedServerEnv.keys()].every(bareTomlKey)) {
        for (const [key, value] of mergedServerEnv) injection.push([`env.${key}`, value]);
      } else injection.push(['env', tomlTable([...mergedServerEnv])]);
    }
    override(serverName, injection);
    if (compactSwitch) override(COMPACT_SWITCH_SERVER, [
      ['command', tomlString(compactSwitch.command)],
      ['args', `[${compactSwitch.args.map(tomlString).join(',')}]`],
      ['env', tomlTable(Object.entries(compactSwitch.env).map(([key, value]) => [key, tomlString(value)]))],
      ['enabled', 'true'],
    ]);
    if (tableOverrides.length) args.push('-c', `mcp_servers=${tomlTable(tableOverrides)}`);
    for (const value of dottedOverrides) args.push('-c', value);
  }
  if (resume && threadId) {
    args.push(String(threadId));
  }
  args.push('-');
  return args;
}

// ---------------------------------------------------------------------------
// JSONL event folding
// ---------------------------------------------------------------------------

function bounded(text) {
  const value = String(text ?? '');
  return { text: value.slice(0, MAX_MESSAGE_TEXT), truncated: value.length > MAX_MESSAGE_TEXT };
}

function clipLastStep(value) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > MAX_LAST_STEP_CHARS
    ? normalized.slice(0, MAX_LAST_STEP_CHARS - 3) + '...'
    : normalized;
}

function pushMessage(state, message, diagnostics) {
  const { text, truncated } = bounded(codexStateDiagnostic(message.text, state, diagnostics, {
    decodedAssistantText: message.role === 'assistant',
  }));
  state.messages ??= [];
  state.messages.push({ time: new Date().toISOString(), ...message, text,
    ...(truncated ? { textTruncated: true } : {}),
  });
  const overflow = state.messages.length - MAX_STORED_MESSAGES;
  if (overflow > 0) {
    state.messages.splice(0, overflow);
    state.messagesDropped = (state.messagesDropped ?? 0) + overflow;
  }
}

const rawDiagnosticContexts = new WeakMap();
const RAW_DIAGNOSTIC_CHARS = 500;
const RAW_JSON_START = new RegExp(DIAGNOSTIC_CONTAINER_START, 'g');

function startRawJson(text) {
  for (const match of text.matchAll(RAW_JSON_START)) {
    const grammar = ['root'];
    const scan = scanJsonContainer(text, match.index, grammar);
    if (scan.complete || scan.pending) return { ...scan, grammar };
  }
}

function previewRawDiagnostic(value) {
  return value.split(/(\r\n|[\r\n\u2028\u2029])/)
    .map((part, index) => index % 2 ? part : part.slice(0, RAW_DIAGNOSTIC_CHARS))
    .join('').slice(0, MAX_MESSAGE_TEXT);
}

function buffersEventLine(raw, line) {
  if (raw?.header && AUTH_FOLD_START.test(line)) return true;
  const expected = raw?.json?.grammar.at(-1);
  // A Codex event is a complete object. Buffer it only in a JSON value slot.
  return expected !== undefined && Boolean(JSON_CONTAINER_GRAMMAR[expected]['{']);
}

function recordRawLine(state, text, separator) {
  const raw = rawDiagnosticContexts.get(state) ?? {};
  if (raw.header) {
    const indent = AUTH_FOLD_START.exec(text)?.[0].length;
    if (indent) {
      if (indent === text.length) return;
      let start = 0;
      let quote = raw.quote?.quote;
      if (!quote && raw.header.pendingBasic !== undefined) {
        const opening = scanAuthorizationOpening(text.slice(indent), raw.header.pendingBasic);
        raw.header.pendingBasic = opening.pendingBasic;
        if (opening.quoteOffset !== undefined) {
          start = indent + opening.quoteOffset + 1;
          quote = text[start - 1];
        }
      }
      if (quote) {
        if (quotedProxyEnd(text, start, quote).closed) delete raw.quote;
        else raw.quote = { quote, header: true };
      }
      return;
    }
    delete raw.header;
  }
  if (!text && raw.quote?.header) delete raw.quote;
  let value = text;
  if (raw.json) {
    const { lines, depth, grammar } = raw.json;
    const scan = scanJsonTokens(text, 0, depth, grammar);
    lines.push(raw.json.separator, text);
    if (scan.pending) {
      raw.json.depth = scan.depth;
      raw.json.separator = separator;
      return;
    }
    value = lines.join('');
    delete raw.json;
  } else {
    const json = startRawJson(text);
    if (json?.pending) {
      raw.json = { depth: json.depth, grammar: json.grammar, lines: [text], separator };
      rawDiagnosticContexts.set(state, raw);
      return;
    }
  }
  appendRawDiagnostic(state, value, raw);
}

function appendRawDiagnostic(state, value, raw) {
  const output = codexStateDiagnostic(value, state, undefined, { raw });
  const first = output.search(/\S/);
  const indentedJson = first > 0 && /[\[{]/.test(output[first]) && scanJsonContainer(output, first).complete;
  const safe = indentedJson ? output.trimEnd() : output.trim();
  if (raw.quote || raw.header) rawDiagnosticContexts.set(state, raw);
  else rawDiagnosticContexts.delete(state);
  if (!safe) return;
  const reset = recordCodexWeeklyReset(state, undefined, value);
  if (reset || CODEX_QUOTA_PATTERN.test(safe)) state.rawQuota ??= quotaTurnError(undefined, reset ? value : safe);
  if (CODEX_RATE_LIMIT_PATTERN.test(safe)) state.failureRateLimit = true;
  if (!state.terminalFailureKind) noteCodexFailureKind(state, classifyCliFailure(value));
  state.rawTail = [...(state.rawTail ?? []), previewRawDiagnostic(safe)].slice(-20);
}

function flushRawJson(state, raw) {
  const { lines } = raw.json;
  delete raw.json;
  appendRawDiagnostic(state, lines.join(''), raw);
}

export function createCodexTurnState({
  requestId,
  agentId,
  taskId,
  sessionId,
  threadId,
  workspace,
  message,
  requestedModel,
  requestedEffort,
  route,
} = {}, diagnostics) {
  const time = new Date().toISOString();
  const state = {
    version: 1,
    requestId: requestId ?? null,
    agentId: agentId ?? null,
    taskId: taskId ?? null,
    sessionId: sessionId ?? null,
    threadId: threadId ?? null,
    workspace: workspace ?? null,
    state: 'running',
    phase: 'starting',
    startedAt: time,
    updatedAt: time,
    heartbeatAt: time,
    lastEventAt: time,
    lastStep: null,
    waitingInFlight: false,
    inFlightWaits: [],
    endedAt: null,
    model: null,
    requestedModel: requestedModel ?? null,
    requestedEffort: requestedEffort ?? null,
    actualEffort: null,
    route: route ?? null,
    sessionStarted: false,
    messages: [],
    messagesDropped: 0,
    toolCalls: [],
    warnings: [],
    rawTail: [],
    usage: null,
    usageScope: null,
    turnCompleted: false,
    turnFailed: false,
    failureMessage: null,
    workerPid: null,
    pid: null,
    exitCode: null,
    error: null,
  };
  if (typeof message === 'string' && message) {
    pushMessage(state, { role: 'user', kind: 'dispatch', text: message }, diagnostics);
  }
  return state;
}

/**
 * Fold one JSONL event from `codex exec --json` into normalized turn state.
 * Unknown or non-JSON lines never throw and are kept in `rawTail`.
 */
function noteCodexFailureKind(state, kind) {
  if (kind === 'quota') state.failureQuota ??= quotaTurnError('insufficient_quota');
  if (kind === 'auth') state.failureAuth = true;
  if (kind === 'deterministic') state.deterministicFailure = true;
  if (kind === 'transient' && !state.transientRetrySuppressed) state.transientFailure = true;
}

export function applyCodexLine(state, line) {
  line = String(line ?? '');
  const separator = line.endsWith('\r') ? '\r\n' : '\n';
  if (separator === '\r\n') line = line.slice(0, -1);
  const raw = rawDiagnosticContexts.get(state);
  if (buffersEventLine(raw, line)) {
    recordRawLine(state, line, separator);
    return { kind: 'raw' };
  }
  let value;
  try { value = JSON.parse(line); }
  catch { /* Raw diagnostics may span physical lines. */ }
  if (!value || typeof value !== 'object' || typeof value.type !== 'string') {
    recordRawLine(state, line, separator);
    return { kind: 'raw' };
  }
  if (raw?.json) flushRawJson(state, raw);
  if (raw) rawDiagnosticContexts.delete(state);
  state.updatedAt = new Date().toISOString();
  state.lastEventAt = state.updatedAt;
  const type = value.type;
  const tool = value.item ?? value;
  const toolType = tool.type ?? '';
  if (/^(?:command_execution|file_change|.*(?:tool_(?:call|use)|function_call))$/.test(toolType)) {
    state.toolMayHaveSideEffects = true;
    const names = [tool.tool, tool.tool?.name, tool.name, tool.tool_name, tool.function?.name];
    if (names.some(cliCallbackTool)) {
      state.callbackInvoked = true;
    }
  }

  if (type === 'thread.started' || type === 'session_configured') {
    state.sessionStarted = true;
    if (state.phase === 'starting') state.phase = 'streaming';
    state.lastActivity ??= state.lastStep ??= '会话已启动';
    const tid = value.thread_id ?? value.threadId ?? value.session_id;
    if (typeof tid === 'string' && tid.trim()) {
      state.threadId = tid.trim();
      state.observedThreadId = state.threadId;
    }
    const model = value.model ?? value.config?.model;
    if (typeof model === 'string' && model.trim()) state.model = model.trim();
    const effort = value.reasoning_effort ?? value.effort ?? value.config?.model_reasoning_effort;
    if (typeof effort === 'string' && effort.trim()) state.actualEffort = effort.trim().toLowerCase();
    return { kind: 'init' };
  }

  if (type === 'turn.started') {
    state.sessionStarted = true;
    if (state.phase === 'starting') state.phase = 'streaming';
    state.lastStep ??= '会话已启动';
    if (typeof value.model === 'string' && value.model.trim()) state.model = value.model.trim();
    if (typeof value.reasoning_effort === 'string' && value.reasoning_effort.trim()) {
      state.actualEffort = value.reasoning_effort.trim().toLowerCase();
    }
    return { kind: 'turn_started' };
  }

  if (type === 'item.completed' || type === 'item.updated' || type === 'item.started') {
    const item = value.item && typeof value.item === 'object' ? value.item : value;
    const itemType = item.type ?? '';
    if (itemType === 'agent_message' || itemType === 'assistant_message') {
      removeInFlightWait(state, ANONYMOUS_WAIT_ID);
      state.lastActivity = state.lastStep = '输出回复中';
      if (type === 'item.completed') {
        const text = typeof item.text === 'string' ? item.text
          : Array.isArray(item.content) ? item.content.map(c => c?.text ?? '').join('') : '';
        if (text.trim()) pushMessage(state, { role: 'assistant', text });
        return { kind: 'assistant' };
      }
      return { kind: 'item' };
    }
    if (itemType === 'reasoning') {
      removeInFlightWait(state, ANONYMOUS_WAIT_ID);
      state.lastActivity = state.lastStep = '思考推理中';
      return { kind: 'item' };
    }
    if (itemType === 'mcp_tool_call' || itemType === 'command_execution' || itemType === 'file_change') {
      const isWaitItem = itemType === 'command_execution'
        ? isWaitInvocation({ command: item.command })
        : itemType === 'mcp_tool_call'
          ? isWaitInvocation({ tool: item.tool ?? item.name, arguments: item.arguments ?? item.args ?? item.input })
          : false;
      let command;
      if (itemType === 'command_execution') {
        command = codexStateDiagnostic(item.command ?? '', state);
        const cmd = command.replace(/\s+/g, ' ').trim();
        state.lastActivity = state.lastStep = clipLastStep(cmd ? 'shell: ' + cmd : 'shell');
      } else if (itemType === 'mcp_tool_call') {
        state.lastActivity = state.lastStep = clipLastStep(`mcp: ${item.tool ?? item.name ?? 'mcp'}`);
      } else {
        const firstChange = Array.isArray(item.changes) ? item.changes[0] : undefined;
        const changedPath = firstChange?.path ?? item.path;
        state.lastActivity = state.lastStep = clipLastStep(changedPath ? `改文件 ${path.basename(String(changedPath))}` : '改文件');
      }
      const toolName = itemType === 'mcp_tool_call'
        ? `${item.server ? `mcp_${item.server}_` : ''}${item.tool ?? 'mcp'}`
        : itemType === 'command_execution'
          ? 'shell:' + command.slice(0, MAX_SHELL_TOOL_COMMAND_CHARS)
          : 'file_change';
      state.toolCalls ??= [];
      const existing = item.id ? state.toolCalls.find(call => call.id === item.id) : undefined;
      const callStatus = item.status ?? (type === 'item.completed' ? 'completed' : 'in_progress');
      const isTerminalCall = type === 'item.completed'
        || /^(?:completed|complete|done|failed|error|cancelled|canceled|aborted|declined)$/i.test(String(callStatus));
      if (isTerminalCall) {
        if (item.id !== undefined && item.id !== null && String(item.id).trim() !== '') {
          removeInFlightWait(state, String(item.id));
        } else {
          removeInFlightWait(state, ANONYMOUS_WAIT_ID);
        }
      } else if (isWaitItem) {
        const key = item.id !== undefined && item.id !== null && String(item.id).trim() !== ''
          ? String(item.id)
          : ANONYMOUS_WAIT_ID;
        addInFlightWait(state, key);
      } else if (item.id === undefined || item.id === null || String(item.id).trim() === '') {
        removeInFlightWait(state, ANONYMOUS_WAIT_ID);
      }
      if (!existing) {
        state.toolCalls.push({ ...(item.id ? { id: item.id } : {}), name: toolName, state: String(callStatus) });
        if (state.toolCalls.length > 200) state.toolCalls.splice(0, state.toolCalls.length - 200);
      } else {
        existing.state = String(callStatus);
      }
      if (type === 'item.completed') {
        const summary = itemType === 'command_execution'
          ? (item.aggregated_output || `$ ${item.command ?? ''}`)
          : itemType === 'mcp_tool_call'
            ? (typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? item.error ?? `[${toolName}]`))
            : JSON.stringify(item.changes ?? `[${toolName}]`);
        pushMessage(state, {
          role: 'tool',
          tool: toolName,
          text: summary,
          ...(item.error || item.status === 'failed' ? { isError: true } : {}),
        });
      }
      return { kind: 'tool' };
    }
    return { kind: 'item' };
  }

  if (type === 'token_count') {
    const rawUsage = value.info?.total_token_usage ?? value.usage;
    if (rawUsage && typeof rawUsage === 'object') {
      state.usageScope = value.info?.total_token_usage ? 'thread' : 'request';
      state.usage = normalizeCodexUsage(rawUsage, state.usage, { startedAt: state.startedAt });
    }
    return { kind: 'usage' };
  }

  if (type === 'turn.completed' || type === 'task_complete') {
    clearInFlightWaits(state);
    state.turnCompleted = true;
    state.lastStep = '回合已完成';
    const rawUsage = value.usage ?? value.token_usage ?? value.info?.total_token_usage;
    if (rawUsage && typeof rawUsage === 'object') {
      // Native codex exec --json emits thread totals on resume. Compatibility
      // formats (e.g. prompt_tokens/completion_tokens) retain request semantics.
      state.usageScope = rawUsage === value.info?.total_token_usage
        || (type === 'turn.completed' && rawUsage === value.usage && rawUsage.input_tokens != null && rawUsage.output_tokens != null
          && rawUsage.cache_read_tokens == null && rawUsage.cache_read_input_tokens == null)
        ? 'thread' : 'request';
    }
    if (rawUsage || value.duration_seconds !== undefined || value.duration_ms !== undefined
        || value.durationSec !== undefined || value.durationMs !== undefined || state.usage) {
      state.usage = normalizeCodexUsage(rawUsage, state.usage, {
        startedAt: state.startedAt,
        durationMs: value.duration_ms ?? value.durationMs,
        durationSec: value.duration_seconds ?? value.durationSec,
      });
    }
    if (typeof value.model === 'string' && value.model.trim()) state.model = value.model.trim();
    return { kind: 'result' };
  }

  if (type === 'turn.failed' || type === 'error') {
    clearInFlightWaits(state);
    const message = typeof value.error === 'string'
      ? value.error
      : (typeof value.error?.message === 'string' ? value.error.message : (typeof value.message === 'string' ? value.message : 'Codex turn failed.'));
    if (type === 'turn.failed') state.turnFailed = true;
    const nativeError = value.error && typeof value.error === 'object' ? value.error : value;
    if (type === 'error' && state.terminalFailureKind) return { kind: 'error' };
    if (state.weeklyResetAt === undefined) recordCodexWeeklyReset(state, nativeError, message);
    const quotaCode = value.error?.code ?? value.code ?? (nativeError === value ? undefined : nativeError.type);
    const kind = classifyCliFailure(nativeError, value, message);
    const authFailed = [quotaCode, nativeError.type, message].some(detail => CODEX_AUTH_FAILURE.test(detail));
    const terminalKind = kind ?? (quotaTurnError(quotaCode, message) ? 'quota'
      : authFailed ? 'auth' : undefined);
    if (type === 'turn.failed') {
      if (terminalKind) {
        state.terminalFailureKind = terminalKind;
        delete state.transientRetrySuppressed;
        state.transientFailure = terminalKind === 'transient';
        state.deterministicFailure = terminalKind === 'deterministic';
        delete state.failureAuth;
        delete state.failureQuota;
        delete state.failureRateLimit;
      } else if (hasSpecificCliFailure({ ...value, type: undefined })) {
        state.transientRetrySuppressed = true;
        state.transientFailure = false;
      }
    }
    state.failureQuota ??= quotaTurnError(quotaCode, message, { explicitOnly: true });
    if (!state.failureQuota && quotaTurnError(quotaCode, message)) state.failureRateLimit = true;
    if (authFailed) state.failureAuth = true;
    noteCodexFailureKind(state, type === 'turn.failed' ? terminalKind : kind);
    state.failureMessage = codexStateDiagnostic(message, state).slice(0, 1200);
    state.lastStep = clipLastStep(`错误: ${state.failureMessage}`);
    return { kind: 'error' };
  }

  return { kind: 'other' };
}

// Blank physical lines update the raw parser without producing a reader event.
applyCodexLine.onBlankLine = applyCodexLine;
applyCodexLine.onWhitespaceLine = (state, line) => {
  const raw = rawDiagnosticContexts.get(state);
  if (raw?.json || (raw?.header && AUTH_FOLD_START.test(line))) applyCodexLine(state, line);
};
// A cloned state does not carry the context used to classify folds or JSON continuations.
applyCodexLine.canReadLiveLine = (state, line) => !buffersEventLine(rawDiagnosticContexts.get(state), line);

function tailText(state, stderrTail) {
  return [
    ...(state.rawTail ?? []).slice(-2),
    codexStateDiagnostic(stderrTail ?? '', state).trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' '),
  ].filter(Boolean).join(' | ');
}

export function codexTurnOutcome({ state, exitCode = null, cancelled = false, stderrTail = '' } = {}) {
  if (cancelled) return { state: 'cancelled' };
  const pending = rawDiagnosticContexts.get(state);
  if (pending?.json) flushRawJson(state, pending);
  const terminalKind = state.terminalFailureKind;
  // A generic server failure can still have explicit quota evidence on stderr.
  const useFallback = !terminalKind || terminalKind === 'transient';
  const kind = useFallback ? classifyCliFailure(stderrTail) : terminalKind;
  const transient = !state.transientRetrySuppressed && !state.deterministicFailure
    && (kind === 'transient' || (!kind && state.transientFailure));
  if (state.turnFailed || (!state.turnCompleted && (exitCode !== 0 || transient))) {
    if (useFallback && state.weeklyResetAt === undefined) recordCodexWeeklyReset(state, undefined, stderrTail);
    if (useFallback) state.failureQuota ??= state.rawQuota ?? quotaTurnError(undefined, stderrTail, { explicitOnly: true });
    if (kind === 'quota') state.failureQuota ??= quotaTurnError('insufficient_quota');
  }
  const authFailed = kind === 'auth' || (useFallback && (state.failureAuth || CODEX_AUTH_FAILURE.test(stderrTail)));
  const quota = state.failureQuota ?? (!authFailed && ((!terminalKind && state.turnFailed)
    || (!transient && !state.deterministicFailure && !kind))
    && (state.failureRateLimit || CODEX_RATE_LIMIT_PATTERN.test(stderrTail)) ? quotaTurnError('rate_limit') : undefined);
  if (quota && (useFallback || terminalKind === 'quota') && (state.turnFailed || !state.turnCompleted)) {
    return { state: 'failed', error: quota };
  }
  if (authFailed && (state.turnFailed || !state.turnCompleted)) state.failureAuth = true;
  const tail = codexStateDiagnostic(tailText(state, stderrTail), state).slice(0, 700);
  const failure = state.failureMessage && codexStateDiagnostic(state.failureMessage, state);
  if (state.turnFailed || ((transient || authFailed) && !state.turnCompleted && exitCode === 0)) {
    return {
      state: 'failed',
      error: {
        code: 'codex-cli-turn-failed',
        message: (failure || 'Codex CLI reported turn failure.') + (tail ? ` Output: ${tail}` : ''),
      },
    };
  }
  if (exitCode !== 0) {
    return {
      state: 'failed',
      error: {
        code: 'codex-cli-exit-nonzero',
        message: `Codex CLI exited with code ${exitCode ?? 'unknown'}.`
          + (failure ? ` It reported: ${failure}` : '')
          + (tail ? ` Output: ${tail}` : ''),
      },
    };
  }
  if (!state.sessionStarted && !state.turnCompleted) {
    return {
      state: 'failed',
      error: {
        code: 'codex-cli-no-events',
        message: 'Codex CLI exited without emitting session events.' + (tail ? ` Output: ${tail}` : ''),
      },
    };
  }
  return { state: 'ended' };
}

// ---------------------------------------------------------------------------
// Start, read, and CIM-verified cancel
// ---------------------------------------------------------------------------

function defaultSpawnWorker(turnDir, { priority, ...options } = {}) {
  const workerScript = fileURLToPath(new URL('./codex-cli-worker.mjs', import.meta.url));
  return spawnHeadlessWorker(
    workerScript,
    turnDir,
    priority === undefined ? options : { ...options, priority },
  );
}

function rememberCodexThread(state, threadId, home) {
  const entries = Object.entries(state.threadHomes).filter(([id]) => id !== threadId);
  entries.push([threadId, home]);
  state.threadHomes = Object.fromEntries(entries.slice(-CODEX_THREAD_HOME_LIMIT));
}

async function readTurnCancellation(directory) {
  return readTurnRecord(directory, CODEX_TURN_FILES.cancel);
}

function withoutCodexRouteEnv(env) {
  if (!env) return env;
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^CODEX_HOME$/i.test(key)
    && !/^(?:http|https|all|no)_proxy$/i.test(key)));
}

async function prepareCodexSnapshot(directory, snapshot) {
  const generic = ['codex-cli-turn-failed', 'codex-cli-exit-nonzero', 'codex-cli-no-events'].includes(snapshot.error?.code);
  if (snapshot.phase === 'exited' && (generic || (snapshot.error?.code === 'insufficient_quota' && !snapshot.weeklyResetAt))) {
    // The worker supplies a bounded stderr tail. Classify and redact with the
    // full text so earlier quota evidence and complete URLs are available.
    const stderr = await readFile(path.join(directory, CODEX_TURN_FILES.stderr), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const outcome = codexTurnOutcome({ state: snapshot, exitCode: snapshot.exitCode, stderrTail: stderr });
    if (generic) snapshot.error = outcome.error;
  }
}

async function runCodexHomeTurn(directory, turn, runCodexTurn) {
  const pool = turn.codexHomePool;
  const attempted = new Set();
  const initial = await updateCodexHomesState(pool.statePath, state => {
    // Readiness may have completed before another process selected a healthy Home.
    const currentSelection = !Object.hasOwn(turn, 'probedActiveHome')
      || codexHomeKey(turn.probedActiveHome) === codexHomeKey(state.activeHome);
    const preferredHome = currentSelection && turn.route?.ok ? turn.route.codexHome : undefined;
    const home = selectCodexHome(pool, state, { allowCooling: true, preferredHome });
    if (!home) return undefined;
    const switched = hasCodexHomeSwitched(state, pool.defaultHome)
      || codexHomeKey(home.codexHome) !== codexHomeKey(pool.defaultHome);
    if (switched) state.hasSwitched = true;
    state.activeHome = home.codexHome;
    return { home, threadHomes: state.threadHomes };
  });
  if (!initial) {
    const cancelled = await readTurnCancellation(directory);
    const now = new Date().toISOString();
    const state = createCodexTurnState({ ...turn, message: turn.rawMessage });
    await writeJsonFile(directory, CODEX_TURN_FILES.state, {
      ...state, workerPid: process.pid, startedAt: turn.startedAt, phase: 'exited',
      state: cancelled ? 'cancelled' : 'failed', endedAt: now, updatedAt: now,
      ...(cancelled ? {} : { error: { ...quotaTurnError('insufficient_quota'), notSent: true } }),
    }, { retryMs: 3000, diagnostics: codexDiagnosticContext(turn) });
    return;
  }
  let home = initial.home;
  let resume = Boolean(turn.resume && turn.threadId
    && await canResumeCodexThread(home.codexHome, turn.threadId, initial.threadHomes));
  let anyLaunched = false;
  let previousAttempt;
  for (;;) {
    const codexHome = home.codexHome;
    const route = { ...(pool.baseRoute ?? {}), codexHome };
    const diagnostics = codexDiagnosticContext({ ...turn, route });
    const reportConfig = turn.reportConfig && {
      ...turn.reportConfig,
      callerEnv: withoutCodexRouteEnv(turn.reportConfig.callerEnv),
      env: withoutCodexRouteEnv(turn.reportConfig.env),
    };
    const callerEnv = withoutCodexRouteEnv(turn.callerEnv);
    const threadId = resume ? turn.threadId : null;
    const state = createCodexTurnState({ ...turn, threadId, message: turn.rawMessage, route,
      requestedModel: turn.model, requestedEffort: turn.effort }, diagnostics);
    state.startedAt = turn.startedAt;
    state.workerPid = process.pid;
    if (previousAttempt) {
      await carryCodexAttemptHistory(directory, { ...turn, route: previousAttempt.route }, state, previousAttempt);
      state.retryCount = previousAttempt.retryCount ?? 0;
    }
    if (await readTurnCancellation(directory)) {
      const now = new Date().toISOString();
      await writeJsonFile(directory, CODEX_TURN_FILES.state, {
        ...state, phase: 'exited', state: 'cancelled', endedAt: now, updatedAt: now,
      }, { retryMs: 3000, diagnostics });
      return;
    }

    const args = buildCodexCliArgs({ ...turn, threadId, resume, codexHome, reportConfig,
      turnDir: directory, serviceTier: turn.serviceTier ?? false });
    const prompt = codexCallbackPrompt({
      serverName: reportConfig?.serverName, name: turn.name, message: turn.rawMessage, isResume: resume,
      prompt: turn.presetPrompt,
    });
    const attemptStarted = Date.now();
    const isRetry = anyLaunched;
    attempted.add(codexHome);
    if (isRetry) {
      // The worker's reader starts at byte zero on each attempt.
      await clearCliAttemptLogs(directory, CODEX_TURN_FILES);
    }
    await writeJsonFile(directory, CODEX_TURN_FILES.turn, {
      ...turn, workerPid: process.pid, args, route, threadId, resume, prompt, reportConfig, retryCount: state.retryCount,
      callerEnv,
      // The initial attempt already claimed the one-shot compact-switch grant.
      ...(isRetry ? { compactSwitchFrom: undefined } : {}),
    }, { retryMs: 3000 });
    await writeJsonFile(directory, CODEX_TURN_FILES.state, state, { retryMs: 3000, diagnostics });

    const recordOwnedThread = recordOwnedCodexThreads(codexHome);
    let nextHome;
    let deferredState;
    let cageStopped = false;
    const beforePublish = async snapshot => {
      const newThread = await recordOwnedThread(snapshot);
      const terminal = snapshot.phase === 'exited';
      await prepareCodexSnapshot(directory, snapshot);
      const notSent = snapshot.notSent === true || snapshot.error?.notSent === true;
      if (terminal && !notSent) anyLaunched = true;
      const quota = terminal && snapshot.error?.code === 'insufficient_quota';
      const succeeded = terminal && snapshot.state === 'ended';
      const authFailed = terminal && snapshot.state === 'failed' && (snapshot.failureAuth
        || snapshot.error?.code === 'codex-cli-auth-required'
        || (!snapshot.terminalFailureKind && CODEX_AUTH_FAILURE.test(snapshot.error?.message)));
      const proxyNotSent = terminal && snapshot.state === 'failed' && ['proxy-unavailable', 'proxy-required', 'invalid-proxy-config'].includes(snapshot.error?.code)
        && notSent && !snapshot.sessionStarted;
      const canRetry = (quota || authFailed || proxyNotSent) && !snapshot.toolMayHaveSideEffects
        && !snapshot.callbackInvoked && !snapshot.resumeOnly && !snapshot.streamReadFailed
        && !(await readTurnCancellation(directory));
      if (terminal && notSent && anyLaunched) {
        if (snapshot.notSent === true) snapshot.notSent = false;
        if (snapshot.error?.notSent === true) snapshot.error = { ...snapshot.error, notSent: false };
      }
      if (!newThread && !quota && !authFailed && !succeeded && !canRetry) return false;
      nextHome = await updateCodexHomesState(pool.statePath, state => {
        if (newThread) rememberCodexThread(state, newThread, codexHome);
        const previous = state.exhaustedHomes[codexHome];
        const recordedAt = previous?.exhaustedAt ?? previous?.cooldownUntil;
        if (succeeded && Number.isFinite(recordedAt) && recordedAt <= attemptStarted) {
          delete state.exhaustedHomes[codexHome];
        }
        if (quota) {
          const now = Date.now();
          const received = { weeklyResetAt: snapshot.weeklyResetAt, exhaustedAt: snapshot.weeklyResetExhaustedAt };
          const previousReset = evidencedWeeklyReset(previous) ?? 0;
          const receivedReset = evidencedWeeklyReset(received) ?? 0;
          const reset = Math.max(receivedReset, previousReset);
          const evidence = receivedReset >= previousReset ? received : previous;
          state.exhaustedHomes[codexHome] = {
            code: snapshot.error.code,
            ...(reset > now
              ? { exhaustedAt: evidence.exhaustedAt, cooldownUntil: reset, weeklyResetAt: reset }
              : { exhaustedAt: now, cooldownUntil: now + pool.cooldownMs }),
          };
        }
        const next = canRetry ? selectCodexHome(pool, state, { attempted }) : undefined;
        const active = next ?? (quota ? selectCodexHome(pool, state) : undefined);
        if (active) {
          state.activeHome = active.codexHome;
          if (codexHomeKey(active.codexHome) !== codexHomeKey(pool.defaultHome)) state.hasSwitched = true;
        }
        return next;
      });
      if (nextHome) deferredState = snapshot;
      return Boolean(nextHome);
    };

    await codexAttemptState.run({ directory, diagnostics, beforePublish }, () => runCodexTurn({
      directory, home,
      onLaunch: () => { anyLaunched = true; },
      killCage: async options => {
        const result = await killProcessCage(options);
        cageStopped = result.ok === true;
        return result;
      },
    }));
    if (!nextHome) return;
    if (await readTurnCancellation(directory)) {
      await writeJsonFile(directory, CODEX_TURN_FILES.state, { ...deferredState, state: 'cancelled', error: null },
        { retryMs: 3000, diagnostics });
      return;
    }
    if (!cageStopped) {
      await writeJsonFile(directory, CODEX_TURN_FILES.state, deferredState, { retryMs: 3000, diagnostics });
      return;
    }
    previousAttempt = deferredState;
    home = nextHome;
    resume = false;
  }
}

export function startCodexTurn(input = {}, deps = {}) {
  const priority = input?.priority ?? deps?.priority;
  const admissionInput = priority === undefined ? input : { ...input, priority };
  const admissionDeps = priority === undefined ? deps : { ...deps, priority };
  return withWorkerAdmission(admissionInput, admissionDeps, startCodexTurnWithSlot);
}

async function startCodexTurnWithSlot({
  cli,
  directory,
  workspace,
  name,
  presetPrompt,
  resumeThreadId,
  threadId = resumeThreadId,
  resume = Boolean(resumeThreadId),
  message,
  model,
  effort,
  serviceTier,
  reportConfig,
  callerEnv,
  requestId,
  compactSwitchFrom,
  agentId,
  taskId,
  sessionId,
  route: inputRoute,
  config,
  codexHomesStatePath,
  managedResources,
  priority,
  writeBlockReason,
  transientRetries,
  transientRetryDelayMs,
} = {}, { spawnWorker = defaultSpawnWorker, env = process.env, admission, priority: depsPriority,
  codexHomesStatePath: depsStatePath, resolveRoute, checkProxy,
  transientRetries: depsRetries = transientRetries, transientRetryDelayMs: depsRetryDelay = transientRetryDelayMs, sleep } = {}) {
  const spec = normalizeCliSpec(cli);
  if (!spec) throw fail('invalid-cli', 'A Codex CLI path is required.');
  if (!directory || !path.isAbsolute(directory)) throw fail('invalid-turn-dir', 'Turn directory must be an absolute path.');
  if (!workspace || !path.isAbsolute(workspace)) throw fail('invalid-workspace', 'Workspace must be an absolute path.');

  const checkWrite = () => {
    const blocked = typeof writeBlockReason === 'function' ? writeBlockReason() : undefined;
    if (blocked) throw fail(blocked, `Nothing was dispatched: ${blocked}.`, { terminal: true, notSent: true });
  };
  checkWrite();

  const promptInput = {
    serverName: reportConfig?.serverName ?? DEFAULT_CODEX_CALLBACK_SERVER,
    name,
    message,
    prompt: presetPrompt,
  };
  const requestedPrompt = codexCallbackPrompt({ ...promptInput, isResume: resume });
  const resolvedCallerEnv = callerEnv ?? reportConfig?.callerEnv ?? null;
  const { routeConfig, route: baseRoute, config: launchConfig } = await prepareCliTurnRoute({
    target: 'codex-cli', config, inputRoute, env, resolveRoute, checkProxy });
  const route = inputRoute?.[BASE_CODEX_ROUTE] && inputRoute.codexHome ? { ...baseRoute, codexHome: inputRoute.codexHome } : baseRoute;
  const configFile = config?.configFile || env.FUTUREAIDE_CONFIG;
  const entries = resolveCodexFallbackHomes(launchConfig, env, configFile ? path.dirname(path.resolve(configFile)) : workspace);
  const transientConfig = resolveCliTransientConfig(launchConfig, env, {
    transientRetries: depsRetries, transientRetryDelayMs: depsRetryDelay,
  });
  const routeFailure = failed => fail(failed.code || 'proxy-unavailable',
    failed.error || 'Codex CLI proxy route is unavailable.',
    { terminal: true, notSent: true, route: publicRouteSummary(failed) });
  if (entries === undefined && route.ok === false) throw routeFailure(route);

  const baseWorkerEnv = headlessWorkerEnvironment(managedCliEnv(env));
  const extraEnv = { ...reportConfig?.callerEnv, ...resolvedCallerEnv, ...reportConfig?.env };
  const launchEnv = codexLaunchEnvironment({ workspace, route, reportConfig, callerEnv: resolvedCallerEnv }, baseWorkerEnv);
  const codexHome = launchEnv.CODEX_HOME;
  const resolvedServiceTier = resolveCodexServiceTier({ serviceTier, config, env: launchEnv });
  if (baseRoute.ok === false && entries?.every(home => home.enabled === false || (home.proxy ?? home.proxyPort) === undefined)) {
    throw routeFailure(baseRoute);
  }
  const pool = await codexHomePool(entries, { route: baseRoute, env: { ...baseWorkerEnv, ...extraEnv }, directory: workspace,
    config: launchConfig ?? {}, statePath: codexHomesStatePath ?? depsStatePath, explicitHomes: usesExplicitCodexHomes(launchConfig, env) });
  if (baseRoute.ok === false && pool?.homes.every(home => (home.proxy ?? home.proxyPort) === undefined)) {
    throw routeFailure(baseRoute);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({
    workspace, fullPrompt: requestedPrompt, model: model ?? null, effort: effort ?? null,
    threadId: threadId ?? null, resume, command: spec,
  })).digest('hex');
  resume = Boolean(resume && threadId);
  if (!pool && resume) {
    const statePath = resolveCodexHomesStatePath(codexHome, configFile, codexHomesStatePath ?? depsStatePath);
    const state = await readJson(statePath).catch(() => undefined);
    resume = await canResumeCodexThread(codexHome, threadId, state?.threadHomes);
  }
  if (!resume) threadId = null;
  const fullPrompt = codexCallbackPrompt({ ...promptInput, isResume: resume });
  const compactSwitch = managedCompactSwitchServer(config, resolvedCallerEnv, directory, env);
  const args = pool ? [] : buildCodexCliArgs({ workspace, threadId, resume: Boolean(resume && threadId), model, effort,
    serviceTier: resolvedServiceTier ?? false,
    reportConfig, turnDir: directory, codexHome,
    compactSwitch });
  await mkdir(directory, { recursive: true });
  const startedAt = new Date().toISOString();
  const ownerPath = path.join(directory, CODEX_TURN_FILES.owner);
  let claimed = true;
  try {
    await writeFile(ownerPath, JSON.stringify({
      version: 1, requestId, agentId, taskId, fingerprint, workspace, createdAt: startedAt,
    }, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    claimed = false;
  }

  if (!claimed) {
    const owner = await readJson(ownerPath);
    if (owner?.fingerprint !== fingerprint) {
      throw fail('request-id-conflict', 'Turn directory already belongs to a different request.', { terminal: true });
    }
    const existing = await readCodexTurn(directory).catch(() => null);
    return { accepted: existing ? existing.state === 'running' : true, duplicate: true, workerPid: existing?.workerPid ?? null };
  }

  const turn = {
    version: 1,
    requestId: requestId ?? null,
    ...(compactSwitchFrom ? { compactSwitchFrom } : {}),
    agentId: agentId ?? null,
    taskId: taskId ?? null,
    sessionId: sessionId ?? null,
    callbackSessionId: sessionId ?? null,
    workspace,
    name, compactSwitch,
    ...(typeof presetPrompt === 'string' && presetPrompt.trim() ? { presetPrompt: presetPrompt.trim() } : {}),
    ...(pool ? { codexHomePool: pool } : { preparedCodexHome: codexHome }),
    ...(pool && Object.hasOwn(inputRoute ?? {}, PROBED_CODEX_ACTIVE_HOME)
      ? { probedActiveHome: inputRoute[PROBED_CODEX_ACTIVE_HOME] } : {}),
    prompt: fullPrompt,
    rawMessage: message,
    threadId: threadId ?? null,
    resume: Boolean(resume && threadId),
    model: model ?? null,
    effort: effort ?? null,
    serviceTier: resolvedServiceTier,
    reportConfig: reportConfig ?? null,
    args,
    callerEnv: resolvedCallerEnv,
    route, routeConfig,
    ...transientConfig,
    command: spec.command,
    prefixArgs: spec.prefixArgs,
    startedAt,
    workerPid: null,
  };

  const diagnostics = codexDiagnosticContext(turn, env);
  const state = createCodexTurnState({
    requestId, agentId, taskId, sessionId, threadId, workspace,
    message, requestedModel: model ?? null, requestedEffort: effort ?? null, route,
  }, diagnostics);
  await writeFile(path.join(directory, CODEX_TURN_FILES.prompt), fullPrompt, 'utf8');
  await writeJsonFile(directory, CODEX_TURN_FILES.turn, turn);
  await writeJsonFile(directory, CODEX_TURN_FILES.state, state, { diagnostics });

  const effectivePriority = priority ?? depsPriority;
  let worker;
  try {
    worker = await spawnWorker(directory, {
      env: pool ? baseWorkerEnv : buildCliProxyEnv(baseWorkerEnv, { ...route, codexHome: undefined }),
      route,
      config,
      managedResources,
      admission,
      writeBlockReason,
      ...(sleep && { sleep }),
      ...(effectivePriority !== undefined ? { priority: effectivePriority } : {}),
    });
  } catch (error) {
    error.message = redactCodexDiagnostic(error.message, diagnostics);
    if (!error.notSent && (error.syscall?.startsWith('spawn') || error.code === 'ENOENT')) {
      Object.assign(state, { state: 'failed', phase: 'exited', endedAt: new Date().toISOString(),
        error: { code: 'codex-cli-spawn-failed', message: 'The detached Codex CLI worker did not start: '
          + String(error.message).slice(0, 400) } });
      await writeJsonFile(directory, CODEX_TURN_FILES.state, state, { diagnostics });
    }
    throw error;
  }
  const claimedTurn = await readJson(path.join(directory, CODEX_TURN_FILES.turn));
  const workerPid = (Number.isSafeInteger(claimedTurn?.workerPid) && claimedTurn.workerPid > 0)
    ? claimedTurn.workerPid
    : (Number.isSafeInteger(worker?.pid) ? worker.pid : null);
  turn.workerPid = workerPid;
  if (pool) {
    // The child owns the per-attempt Home and thread binding in turn.json.
    // Keep the launch acknowledgement separate until it passes admission.
    if (workerPid > 0) await writeJsonFile(directory, CODEX_TURN_FILES.workerPid, { requestId, workerPid }, { retryMs: 3000 });
  } else {
    await writeJsonFile(directory, CODEX_TURN_FILES.turn, { ...turn, ...(claimedTurn ?? {}), workerPid }).catch(() => undefined);
  }

  return { accepted: true, duplicate: false, workerPid };
}

// Only read-side lifecycle projections enter this cache. A small projection must
// also own its strings, without retaining a sliced string from a large JSONL file.
const pollFiles = new Map();
const MAX_POLL_FILES = 64;
const MAX_POLL_FILE_BYTES = 16 * 1024;

async function pollFileVersion(filename) {
  const info = await stat(filename, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') throw error;
    return null; // Read without reuse if the filesystem cannot establish identity.
  });
  if (!info?.isFile() || !info.ino || info.mtimeNs % 1_000_000n === 0n) return null;
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join(':');
}

async function readPollFile(filename, requestId, project) {
  const read = async () => project(await readFile(filename, 'utf8'));
  try {
    let version = typeof requestId === 'string' ? await pollFileVersion(filename) : null;
    const cached = pollFiles.get(filename);
    if (version && cached?.version === version && cached.requestId === requestId) {
      pollFiles.delete(filename);
      pollFiles.set(filename, cached);
      return structuredClone(cached.value);
    }
    pollFiles.delete(filename);
    // Retry a concurrent atomic publish. If publication continues or the clock
    // is coarse, serve an uncached read and try the identity again next poll.
    for (let attempt = 0; version && attempt < 2; attempt++) {
      const value = await read();
      const after = await pollFileVersion(filename);
      if (after === version) {
        const entry = { requestId, value };
        const json = JSON.stringify(entry);
        const keyBytes = 2 * (filename.length + version.length);
        const textBytes = Math.max(2 * json.length, Buffer.byteLength(json));
        if (keyBytes + textBytes <= MAX_POLL_FILE_BYTES) {
          if (pollFiles.size >= MAX_POLL_FILES) pollFiles.delete(pollFiles.keys().next().value);
          pollFiles.set(filename, { version, ...structuredClone(entry) });
        }
        return value;
      }
      version = after;
    }
    return await read();
  } catch (error) {
    pollFiles.delete(filename);
    throw error;
  }
}

const POLL_STATE_FIELDS = [
  'requestId', 'sessionId', 'threadId', 'state', 'phase', 'workerPid', 'pid',
  'heartbeatAt', 'updatedAt', 'startedAt', 'lastEventAt', 'executionStartedAt', 'endedAt',
  'waitingInFlight', 'lastStep', 'lastActivity', 'error', 'notSent', 'sessionStarted',
  'model', 'requestedModel', 'actualEffort', 'requestedEffort', 'usage', 'usageScope', 'diagnosticsRedacted',
];

function publishedLegacySnapshot(version) {
  return Number.isInteger(version) && version >= 2 && version < DIAGNOSTICS_REDACTION_VERSION;
}

function lifecycleState(state) {
  if (!state || typeof state !== 'object') return state;
  const result = {};
  for (const key of POLL_STATE_FIELDS) {
    if (Object.hasOwn(state, key)) result[key] = state[key];
  }
  if (state.diagnosticsRedacted !== DIAGNOSTICS_REDACTION_VERSION) {
    // Old snapshots may record a proxy only in a message or tool invocation.
    // Preserve exactly the evidence the full reader uses, without retaining the messages.
    const proxies = new Set();
    collectDiagnosticProxies(state, proxies);
    result.snapshotProxies = [...proxies];
    if (!publishedLegacySnapshot(state.diagnosticsRedacted)) {
      result.rawTail = state.rawTail;
      result.failureMessage = state.failureMessage;
    }
  }
  return result;
}

async function readLifecycleState(directory, file, { requestId } = {}) {
  try {
    return await readPollFile(path.join(directory, file), requestId, text => lifecycleState(parseTurnRecord(text, file)));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw error;
    throw unreadableTurnRecord(file, error);
  }
}

async function readTerminalSnapshot(directory, turn, readState) {
  const terminal = await readState(directory, CODEX_TURN_FILES.terminal, { requestId: turn?.requestId }).catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
  });
  if (!terminal || terminal.phase !== 'exited' || !TERMINAL_STATES.includes(terminal.state)) return undefined;
  if (!turn || !Object.hasOwn(turn, 'requestId') || terminal.requestId !== turn.requestId) return undefined;
  return terminal;
}

async function readTurnState(directory, turn, { checkTerminal = false, readState = readTurnRecord } = {}) {
  let state;
  try { state = await readState(directory, CODEX_TURN_FILES.state, { requestId: turn?.requestId }); }
  catch (error) {
    const terminal = await readTerminalSnapshot(directory, turn, readState);
    if (terminal) return terminal;
    throw error;
  }
  if (state && (!turn || !Object.hasOwn(turn, 'requestId') || state.requestId !== turn.requestId)) {
    return readTerminalSnapshot(directory, turn, readState);
  }
  if (checkTerminal && !TERMINAL_STATES.includes(state?.state)) {
    return await readTerminalSnapshot(directory, turn, readState) ?? state;
  }
  return state;
}

function codexUsageInfo(turn, state) {
  return {
    threadId: state.threadId ?? turn?.threadId,
    newThread: turn?.resume === false && !turn.threadId,
    scope: state.usageScope,
  };
}

// Older receipts lack per-request thread identity and usage scope. Replay
// only a matching closed turn, never the member's current thread or clock.
export async function readCodexArchivedUsage(directory, requestId, taskId) {
  if (!await isRegularFile(path.join(directory, CODEX_TURN_FILES.turn))) return undefined;
  const turn = await readTurnRecord(directory, CODEX_TURN_FILES.turn);
  if (turn?.requestId !== requestId || turn.taskId !== taskId) return undefined;
  const state = await readTurnState(directory, turn, { checkTerminal: true });
  if (!TERMINAL_STATES.includes(state?.state) || (state.taskId && state.taskId !== taskId)) return undefined;
  if (state.usageScope) return { info: codexUsageInfo(turn, state), usage: state.usage };
  const stream = path.join(directory, CODEX_TURN_FILES.stdout);
  const replay = createCodexTurnState();
  replay.startedAt = null;
  if (await isRegularFile(stream)) {
    const input = await open(stream, 'r');
    try {
      for await (const line of input.readLines()) {
        if (/"(?:thread\.started|session_configured|turn\.completed|task_complete|token_count)"/.test(line)) applyCodexLine(replay, line);
      }
    } finally {
      await input.close();
    }
  }
  if (replay.threadId && state.threadId && replay.threadId !== state.threadId) return undefined;
  replay.threadId ??= state.threadId;
  return { info: codexUsageInfo(turn, replay), usage: { ...replay.usage, durationSec: state.usage?.durationSec } };
}

function collectDiagnosticProxies(value, proxies) {
  if (typeof value === 'string') {
    for (const proxy of findCredentialedProxyUrls(value)) {
      if (splitProxyUrlUserInfo(proxy)) proxies.add(proxy);
    }
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectDiagnosticProxies(entry, proxies);
  }
}

async function readDiagnosticLogProxies(directory, poll) {
  const evidence = await Promise.all([CODEX_TURN_FILES.stderr, CODEX_TURN_FILES.stdout].map(async name => {
    const filename = path.join(directory, name);
    const project = text => {
      const proxies = new Set();
      if (name === CODEX_TURN_FILES.stderr) collectDiagnosticProxies(text, proxies);
      else for (const line of text.split(/\r?\n/)) {
        if (!line.includes('://') || !line.includes('@')) continue;
        let event;
        try { event = JSON.parse(line); }
        catch { event = line; }
        collectDiagnosticProxies(event, proxies);
      }
      return [...proxies];
    };
    if (poll) {
      try { return await readPollFile(filename, poll.requestId, project); }
      catch (error) { if (error?.syscall) return []; throw error; }
    }
    return project(await readFile(filename, 'utf8').catch(() => ''));
  }));
  return new Set(evidence.flat());
}

async function snapshotDiagnosticContext(directory, turn, state, { poll, recoveredTurn = false } = {}) {
  // The matching snapshot is the remaining route evidence when turn.json is damaged.
  if (recoveredTurn) turn = { ...turn, route: state.route };
  const version = state.diagnosticsRedacted;
  if (version === DIAGNOSTICS_REDACTION_VERSION) return codexDiagnosticContext(turn, null);

  const published = publishedLegacySnapshot(version);
  const logProxies = await readDiagnosticLogProxies(directory, poll);
  const snapshotProxies = poll ? state.snapshotProxies : new Set();
  if (!poll) collectDiagnosticProxies(state, snapshotProxies);

  const hasTurnInheritedProxy = turnProxyEnvironments(turn ?? {}).some(env =>
    Object.entries(env ?? {}).some(([key, value]) => INHERITED_PROXY_ENV.test(key)
      && typeof value === 'string' && splitProxyUrlUserInfo(value.trim())));
  const needsEvidence = recoveredTurn || (Boolean(turn?.route?.mode && turn.route.mode !== 'inherit') && !hasTurnInheritedProxy);
  const turnProxies = diagnosticProxies(turn ?? {}, published || needsEvidence ? undefined : process.env);
  const attributableProxies = [...turnProxies, ...logProxies];
  const diagnostics = {
    redactProxies: compileProxyRedactor([...attributableProxies, ...snapshotProxies]),
    redactHomes: compileHomeRedactor(codexDiagnosticHomes(turn)),
    checkLegacyCredentials: true,
  };
  if (needsEvidence && (!published || (recoveredTurn && !turn.route?.mode))) {
    const errorMessage = state.error?.message;
    const rawSnapshotTexts = [errorMessage, state.lastStep, state.lastActivity, state.failureMessage, ...(state.rawTail ?? [])]
      .filter(text => typeof text === 'string');
    const redactAttributed = compileProxyRedactor(attributableProxies);
    diagnostics.omitLegacyDiagnostics = !rawSnapshotTexts.some(text => redactAttributed(text) !== text)
      || rawSnapshotTexts.some(text => {
        const result = redactLegacySnapshotText(text, diagnostics);
        if (text === errorMessage) diagnostics.legacyErrorMessage = { source: text, safe: result.text };
        return result.omitted;
      });
  }
  return diagnostics;
}

function hasUnresolvedProxyCredentials(text) {
  // A mixed legacy diagnostic can contain bare userinfo from a second proxy.
  // Recognize ordinary URL, email, drive-path and TLS alert syntax first.
  if (/(?:^|[\s<>"'|()[\]{},;=])(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')[ \t]*:[ \t]*[^\s]/.test(text)) return true;
  if (/(?:^|[\s<>"'|()[\]{},;=])[\w.%+@-]+:'/.test(text)) return true;
  const prose = text.replace(/\bTLS alert:[a-z_]+\b/gi, '')
    .replace(/(?<![A-Za-z0-9_@:/.-])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![A-Za-z0-9_@:/.-])/g, ' ');
  for (const [token] of prose.matchAll(/[^\s<>"'|()[\]{},;]+/g)) {
    if (!token.includes(':')) continue;
    const candidate = /(?:^|[^\w.%+@-])([\w.%+@-]+:.+)/.exec(token)?.[1];
    if (!candidate) continue;
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(candidate)) {
      if (redactConfiguredProxyUrl(candidate) !== candidate) return true;
    } else if (!/^[a-z]:[/\\]/i.test(candidate) && !/^[\w-]+:[\w.+-]+@[\w.-]+\.[a-z]+$/i.test(candidate)) {
      return true;
    }
  }
  return false;
}

async function workerLostError(directory, message, diagnostics, poll) {
  const filename = path.join(directory, CODEX_TURN_FILES.workerStderr);
  const firstError = text => text.split(/\r?\n/).find(line => line.startsWith(CODEX_WORKER_ERROR_PREFIX)) ?? '';
  const line = poll ? await readPollFile(filename, poll.requestId, firstError).catch(() => '')
    : firstError(await readFile(filename, 'utf8').catch(() => ''));
  const diagnostic = line && redactCodexDiagnostic(line.slice(CODEX_WORKER_ERROR_PREFIX.length), diagnostics).slice(0, 400);
  return { code: 'codex-turn-worker-lost', message: diagnostic ? `${message} Worker error: ${diagnostic}` : message };
}

async function pooledWorkerLaunch(directory, turn, state) {
  if (!turn?.codexHomePool || !turn.requestId || state?.requestId !== turn.requestId
      || TERMINAL_STATES.includes(state.state)) return undefined;
  const launch = await readTurnRecord(directory, CODEX_TURN_FILES.workerPid).catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
  });
  return launch?.requestId === turn.requestId ? launch : undefined;
}

function turnLiveness(turn, state, isAlive) {
  const workerPid = recordedWorkerPid(turn, state);
  const codexPid = Number.isSafeInteger(state.pid) && state.pid > 0 ? state.pid : null;
  const owned = [...new Set([workerPid, codexPid].filter(pid => pid !== null))];
  const alivePids = owned.filter(pid => isAlive(pid));
  const heartbeat = Date.parse(state.heartbeatAt ?? state.updatedAt ?? state.startedAt ?? '');
  const fresh = Number.isFinite(heartbeat) && Date.now() - heartbeat <= LOST_HEARTBEAT_MS;
  return { workerPid, codexPid, owned, alivePids, fresh };
}

export async function readCodexTurn(directory, { isAlive = processAlive, expectedRequestId, view } = {}) {
  let turn, state, alive, recordError;
  const lifecycle = view === 'lifecycle';
  let readState = lifecycle ? readLifecycleState : readTurnRecord;
  let recoveredTurn = false;
  let callbackImpossible = false;
  try {
    turn = await readTurnRecord(directory, CODEX_TURN_FILES.turn);
  } catch (error) {
    if (!error.completeRecordFile) throw error;
    if (typeof expectedRequestId === 'string' && expectedRequestId) {
      turn = { requestId: expectedRequestId };
      // Recovery needs the full snapshot's route and legacy diagnostic evidence.
      readState = readTurnRecord;
      state = await readTurnState(directory, turn, { readState, checkTerminal: true }).catch(stateError => {
        if (!(stateError instanceof SyntaxError)) throw stateError;
      });
      recoveredTurn = Boolean(state);
    }
    if (!state) recordError = { code: 'codex-turn-worker-lost', message: error.message };
  }
  const currentRequest = !recoveredTurn && typeof expectedRequestId === 'string' && Boolean(expectedRequestId)
    && turn?.requestId === expectedRequestId;
  const poll = lifecycle ? { requestId: turn?.requestId ?? expectedRequestId } : undefined;
  if (!state && !recordError) {
    try {
      state = await readTurnState(directory, turn, { readState });
      alive = !state && Number.isSafeInteger(turn?.workerPid) && isAlive(turn.workerPid);
      if (!state && turn && !alive) state = await readTurnState(directory, turn, { readState, checkTerminal: true });
    } catch (error) {
      const workerPid = recordedWorkerPid(turn);
      if (!error.completeRecordFile || (workerPid !== null && isAlive(workerPid))
          || (expectedRequestId !== undefined && expectedRequestId !== turn?.requestId)) throw error;
      recordError = { code: 'codex-turn-worker-lost', message: error.message };
      // A readable receipt ties this per-request state file to its exited worker.
      callbackImpossible = currentRequest && error.completeRecordFile === CODEX_TURN_FILES.state && workerPid !== null;
    }
  }
  if (turn && expectedRequestId !== undefined && turn.requestId !== expectedRequestId) {
    throw fail('codex-turn-request-mismatch', 'The recorded Codex CLI turn belongs to a different request.');
  }
  if (!state) {
    if (!turn && !recordError) throw fail('codex-turn-not-found', `No Codex CLI turn is recorded in ${directory}.`);
    return {
      directory,
      state: alive ? 'running' : 'failed',
      requestId: turn?.requestId ?? expectedRequestId ?? null,
      sessionId: turn?.sessionId ?? null,
      threadId: turn?.threadId ?? null,
      model: null,
      actualEffort: null,
      usage: null,
      ...(poll ? {} : { messages: [], messagesDropped: 0 }),
      sessionStarted: false,
      ...(alive ? {} : {
        error: recordError ?? await workerLostError(directory, 'The detached Codex CLI worker exited before writing state.json.',
          codexDiagnosticContext(turn), poll),
      }),
      ...(callbackImpossible ? { callbackImpossible: true } : {}),
      workerPid: turn?.workerPid ?? null,
      codexPid: null,
      waitingInFlight: false,
      lastStep: null,
      lastEventAt: turn?.startedAt ?? null,
      startedAt: turn?.startedAt ?? null,
      ...(alive ? { executionPending: true } : {}),
      endedAt: null,
    };
  }

  const marker = await readTurnCancellation(directory).catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
  });
  let evidence = turnLiveness(turn, state, isAlive);
  if ((!evidence.alivePids.includes(evidence.workerPid) || !evidence.fresh) && !TERMINAL_STATES.includes(state.state)) {
    const latest = await readTurnState(directory, turn, { readState, checkTerminal: true }).catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
      if (!evidence.alivePids.length && error.completeRecordFile) {
        recordError = { code: 'codex-turn-worker-lost', message: error.message };
        callbackImpossible = currentRequest && evidence.workerPid !== null;
      }
    });
    if (latest) {
      state = latest;
      // A worker can claim the turn or publish a heartbeat between the two reads.
      if (!TERMINAL_STATES.includes(state.state)) evidence = turnLiveness(turn, state, isAlive);
    }
  }
  if (!evidence.owned.length) {
    const launch = await pooledWorkerLaunch(directory, turn, state);
    if (launch) evidence = turnLiveness(launch, state, isAlive);
  }
  const { workerPid, codexPid, owned, alivePids, fresh } = evidence;

  const diagnostics = await snapshotDiagnosticContext(directory, turn, state, {
    poll: recoveredTurn ? undefined : poll, recoveredTurn,
  });
  let reported = state.state === undefined ? 'running' : state.state;
  let error = state.error ?? undefined;
  if (!TERMINAL_STATES.includes(reported)) {
    if (marker?.requestId === turn?.requestId && marker?.stopped === true && !alivePids.length) {
      reported = 'cancelled';
      error = undefined;
    } else if (alivePids.length) {
      // At least one owned process is still running.
    } else if (recordError) {
      reported = 'failed';
      error = recordError;
    } else if (owned.length) {
      reported = 'failed';
      error = await workerLostError(directory,
        'The detached Codex CLI worker exited without recording a final state, and no owned process remains.', diagnostics, poll);
    } else if (!fresh) {
      reported = 'failed';
      error = await workerLostError(directory,
        'The detached Codex CLI worker missed its heartbeat window and is treated as gone.', diagnostics, poll);
    }
  }

  const lastActivity = state.lastActivity ?? previousTurnActivity(state.lastStep);
  return {
    directory,
    state: reported === 'completed' ? 'ended' : reported,
    requestId: state.requestId ?? turn?.requestId ?? null,
    sessionId: state.sessionId ?? turn?.sessionId ?? null,
    threadId: state.threadId ?? turn?.threadId ?? null,
    model: state.model ?? null,
    requestedModel: state.requestedModel ?? turn?.model ?? null,
    actualEffort: state.actualEffort ?? state.requestedEffort ?? turn?.effort ?? null,
    usage: state.usage ?? null,
    ...(Object.hasOwn(state, 'usageScope') ? { usageInfo: codexUsageInfo(turn, state) } : {}),
    ...(poll ? {} : { messages: redactMessages(state.messages ?? [], diagnostics), messagesDropped: state.messagesDropped ?? 0 }),
    ...(error ? { error: redactSnapshotError(error, diagnostics) } : {}),
    ...(callbackImpossible && error === recordError ? { callbackImpossible: true } : {}),
    sessionStarted: state.sessionStarted === true,
    notSent: state.notSent === true || state.error?.notSent === true,
    workerPid,
    codexPid,
    waitingInFlight: reported === 'running' && state.waitingInFlight === true,
    lastStep: state.lastStep ? redactActivity(String(state.lastStep), diagnostics) : null,
    lastActivity: redactActivity(lastActivity, diagnostics),
    lastEventAt: state.lastEventAt ?? state.updatedAt ?? state.startedAt ?? turn?.startedAt ?? null,
    startedAt: state.startedAt ?? turn?.startedAt ?? null,
    executionStartedAt: state.executionStartedAt ?? null,
    ...(reported === 'running' && state.phase === 'starting' ? { executionPending: true } : {}),
    endedAt: state.endedAt ?? null,
  };
}

export async function killProcessTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: true };
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGKILL'); return { ok: true }; }
    catch (error) { return { ok: error?.code === 'ESRCH', code: error?.code }; }
  }
  const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  const code = await new Promise(resolve => {
    child.once('exit', value => resolve(value ?? null));
    child.once('error', () => resolve(-1));
  });
  return { ok: code === 0, code };
}

export async function readProcessIdentities(pids) {
  const lines = new Map();
  const ids = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  if (!ids.length) return lines;
  if (process.platform !== 'win32') {
    for (const pid of ids) {
      try {
        const text = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').join(' ').trim();
        lines.set(pid, { text, creationDate: null, ok: true });
      } catch (error) {
        lines.set(pid, { text: null, creationDate: null, ok: error?.code === 'ENOENT' });
      }
    }
    return lines;
  }
  const filter = ids.map(pid => `ProcessId=${pid}`).join(' OR ');
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    '$ErrorActionPreference = "SilentlyContinue"',
    `foreach ($p in @(Get-CimInstance Win32_Process -Filter "${filter}")) { if ($p) { $dt = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { "" }; "$($p.ProcessId)" + [char]9 + $dt + [char]9 + $p.CommandLine } }`,
  ].join('\n');
  try {
    const { stdout } = await execFileAsync('powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: IDENTITY_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    for (const pid of ids) lines.set(pid, { text: null, creationDate: null, ok: true });
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      const firstTab = line.indexOf('\t');
      if (firstTab <= 0) continue;
      const pid = Number.parseInt(line.slice(0, firstTab), 10);
      if (!Number.isSafeInteger(pid) || !lines.has(pid)) continue;
      const rest = line.slice(firstTab + 1);
      const secondTab = rest.indexOf('\t');
      const creationDate = secondTab >= 0 ? (rest.slice(0, secondTab).trim() || null) : null;
      const text = secondTab >= 0 ? rest.slice(secondTab + 1).trim() : rest.trim();
      lines.set(pid, { text, creationDate, ok: true });
    }
  } catch {
    for (const pid of ids) lines.set(pid, { text: null, creationDate: null, ok: false });
  }
  return lines;
}

function ownsTurnProcess(identity, { directory, threadId, requestId, startedAt }) {
  const text = String(identity?.text ?? '').toLowerCase();
  if (!text) return false;
  if (identity?.creationDate && startedAt) {
    const createdMs = Date.parse(identity.creationDate);
    const turnMs = Date.parse(startedAt);
    if (Number.isFinite(createdMs) && Number.isFinite(turnMs) && createdMs < turnMs - 120000) return false;
  }
  const normalizedDir = directory ? path.resolve(directory).toLowerCase() : '';
  const markers = [normalizedDir, directory, threadId, requestId]
    .filter(marker => typeof marker === 'string' && marker.length > 8);
  return markers.some(marker => text.includes(marker.toLowerCase()));
}

async function markCancelled(directory, turn, state) {
  const time = new Date().toISOString();
  await writeJsonFile(directory, CODEX_TURN_FILES.state, {
    ...state,
    state: 'cancelled',
    phase: 'exited',
    updatedAt: time,
    heartbeatAt: time,
    endedAt: state.endedAt ?? time,
    error: null,
  }, { diagnostics: await snapshotDiagnosticContext(directory, turn, state) });
}

export async function cancelCodexTurn(directory, { expectedRequestId,
  isAlive = processAlive,
  killTree = killProcessTree,
  killCage = killTree === killProcessTree ? killProcessCage : async () => ({ ok: true, killed: [] }),
  commandLines = readProcessIdentities,
  confirmMs = CANCEL_CONFIRM_MS,
} = {}) {
  const turn = await readTurnRecord(directory, CODEX_TURN_FILES.turn);
  if (expectedRequestId !== undefined && turn?.requestId !== expectedRequestId) {
    return { ok: false, stopped: false, note: 'The original turn request does not match.' };
  }
  const state = await readTurnState(directory, turn, { checkTerminal: true });
  const pids = {
    worker: recordedWorkerPid(turn, state),
    codex: Number.isSafeInteger(state?.pid) && state.pid > 0 ? state.pid : null,
  };
  if (!state && !turn) {
    return { ok: true, cancelled: false, stopped: true, state: null, pids, remaining: [] };
  }
  const recorded = [...new Set([pids.worker, pids.codex].filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  const exited = new Set();
  const reused = [];
  const markReused = pid => { if (!reused.includes(pid)) reused.push(pid); };
  const blocking = (pids = recorded) => pids.filter(pid => {
    if (!isAlive(pid)) { exited.add(pid); return false; }
    if (exited.has(pid)) markReused(pid);
    return !exited.has(pid) && !reused.includes(pid);
  });
  const requestedAt = new Date().toISOString();
  const requestId = state?.requestId ?? turn?.requestId ?? null;
  const sessionId = state?.sessionId ?? turn?.sessionId ?? null;
  // A session survives multiple turns. Scope preemption to the original request.
  const cageMarkers = { turnDir: directory, runId: requestId,
    sessionId: expectedRequestId === undefined ? sessionId : undefined };
  const stopCage = async () => {
    blocking();
    const result = await killCage({ pids: [], ...cageMarkers });
    if (result?.ok !== false) return;
    const note = 'The original process cage could not be reaped.';
    if (expectedRequestId !== undefined) throw fail('preempt-cage-still-running', note);
    return { ok: false, cancelled: false, stopped: false, cleanupPending: true, state: state?.state ?? 'running',
      pids, remaining: blocking(), reusedPids: reused, note };
  };
  const markers = {
    directory,
    threadId: expectedRequestId === undefined ? state?.threadId ?? turn?.threadId ?? null : undefined,
    requestId,
    startedAt: state?.startedAt ?? turn?.startedAt ?? null,
  };
  const killOwnedTrees = async ours => {
    const firstPid = ours.keys().next().value;
    for (const [pid, initialIdentity] of ours) {
      if (!blocking([pid]).length) continue;
      let identity = initialIdentity;
      if (pid !== firstPid) {
        // Killing an earlier tree can free this pid before the next kill.
        try { identity = (await commandLines([pid]))?.get?.(pid); } catch { identity = null; }
        if (!blocking([pid]).length) continue;
        if (!identity?.ok || !identity.text) continue;
        if (!ownsTurnProcess(identity, markers) || (initialIdentity.creationDate && identity.creationDate
            && initialIdentity.creationDate !== identity.creationDate)) {
          markReused(pid);
          continue;
        }
      }
      if (killTree !== killProcessTree) {
        await killTree(pid);
      } else {
        const result = await killVerifiedProcessTree(pid, { ...cageMarkers, creationDate: identity.creationDate });
        if (result.reused) markReused(pid);
        if (result.exited) exited.add(pid);
      }
    }
  };
  const terminal = TERMINAL_STATES.includes(state?.state);
  if (!terminal && !recorded.length) {
    const pending = await stopCage();
    if (pending) return pending;
    return { ok: false, cancelled: false, stopped: false, state: 'running', pids, remaining: [],
      note: 'Worker has not recorded any pid yet; retry cancel shortly.' };
  }

  if (!terminal) {
    await writeJsonFile(directory, CODEX_TURN_FILES.cancel, { requestId, requestedAt, stopped: null, pids });
  }
  const targets = blocking();
  const ours = new Map();
  if (targets.length) {
    let identities;
    try { identities = await commandLines(targets); } catch { /* ownership remains unknown */ }
    for (const pid of blocking(targets)) {
      const identity = identities?.get?.(pid);
      if (!identity?.ok || !identity.text) continue;
      if (ownsTurnProcess(identity, markers)) ours.set(pid, identity);
      else markReused(pid);
    }
  }
  await killOwnedTrees(ours);
  const pending = await stopCage();
  if (pending) return pending;

  const deadline = Date.now() + confirmMs;
  let remaining = blocking();
  const shouldWait = () => terminal ? remaining.some(pid => ours.has(pid))
    : remaining.length > 0 && (ours.size > 0 || reused.length > 0);
  while (shouldWait() && Date.now() < deadline) {
    await delay(100);
    remaining = blocking();
  }
  const toRecheck = remaining.filter(pid => ours.has(pid));
  if (toRecheck.length) {
    try {
      const identities = await commandLines(toRecheck);
      for (const pid of toRecheck) {
        const identity = identities?.get?.(pid);
        const initial = ours.get(pid);
        if (identity?.ok && identity.text && (!ownsTurnProcess(identity, markers)
            || (initial.creationDate && identity.creationDate && initial.creationDate !== identity.creationDate))) {
          markReused(pid);
        }
      }
    } catch { /* ownership remains unknown */ }
    remaining = blocking();
  }
  if (terminal) {
    if (remaining.length) {
      return { ok: false, cancelled: false, stopped: false, state: state.state, pids, remaining, reusedPids: reused,
        note: `Processes still alive after terminal cleanup: ${remaining.join(', ')}.` };
    }
    return { ok: true, cancelled: state.state === 'cancelled', stopped: true, state: state.state, pids, remaining: [], reusedPids: reused };
  }
  if (remaining.length) {
    await writeJsonFile(directory, CODEX_TURN_FILES.cancel, { requestId, requestedAt, stopped: false, remaining, pids });
    const note = ours.size || reused.length ? `Processes still alive after kill attempt: ${remaining.join(', ')}.`
      : `Process identity for (${remaining.join(', ')}) could not be verified. Retry cancel shortly.`;
    return { ok: false, cancelled: false, stopped: false, state: 'running', pids, remaining, reusedPids: reused, note };
  }

  const latest = await readTurnState(directory, turn, { checkTerminal: true });
  const current = TERMINAL_STATES.includes(latest?.state) ? latest.state : 'cancelled';
  await writeJsonFile(directory, CODEX_TURN_FILES.cancel, { requestId, requestedAt, stopped: true, remaining: [], pids });
  if (!TERMINAL_STATES.includes(latest?.state) && (latest ?? state)) {
    await markCancelled(directory, turn, latest ?? state);
  }
  return { ok: true, cancelled: targets.length > 0 || current === 'cancelled', stopped: true, state: current,
    pids, remaining: [], reusedPids: reused };
}

export async function runDetachedCodexTurn(directory, runSingleTurn) {
  await attachCurrentProcessToJobCage().catch(() => undefined);
  let turn;
  try {
    turn = await readTurnRecord(directory, CODEX_TURN_FILES.turn, { required: true });
    if (turn.codexHomePool) {
      turn.workerPid = process.pid;
      await writeJsonFile(directory, CODEX_TURN_FILES.turn, turn, { retryMs: 3000 });
      await runCodexHomeTurn(directory, turn, runSingleTurn);
    } else {
      let recordOwnedThread;
      await codexAttemptState.run({
        directory, diagnostics: codexDiagnosticContext(turn), beforePublish: async snapshot => {
          await recordOwnedThread?.(snapshot);
          await prepareCodexSnapshot(directory, snapshot);
        },
      }, () => runSingleTurn({ directory, onLaunch: home => { recordOwnedThread = recordOwnedCodexThreads(home); } }));
    }
    process.exit(0);
  } catch (error) {
    await killProcessCage({ pids: [], turnDir: directory }).catch(() => undefined);
    const diagnostics = codexDiagnosticContext(turn, process.env);
    const diagnostic = CODEX_WORKER_ERROR_PREFIX + redactCodexDiagnostic(error?.message ?? error, diagnostics);
    await appendFile(path.join(directory, CODEX_TURN_FILES.workerStderr), diagnostic + '\n', { mode: 0o600 })
      .catch(() => undefined);
    console.error(diagnostic);
    process.exit(1);
  }
}
