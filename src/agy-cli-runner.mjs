// Headless Google Antigravity CLI (`agy -p ... --output-format stream-json`) runner utilities.
//
// Runs one detached worker per turn inside the agent's private request directory with:
//   - Atomic snapshot & heartbeat (`state.json` / `terminal.json`)
//   - Fail-closed proxy verification via `cli-proxy.mjs`
//   - Win32 Job Object process cage & orphan tree cleanup via `process-cage.mjs`
//   - Official `agy` NDJSON stream folding (`init`, `step_update`, `result`)
//   - Normalized token billing (`usage`)
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildCliProxyEnv, publicRouteSummary, redactProxyCredentials } from './cli-proxy.mjs';
import { classifyCliFailure, cliCallbackTool, hasSpecificCliFailure } from './cli-transient-retry.mjs';
import { cliLaunchConfig, prepareCliTurnRoute, resolveCliLaunchRoute, resolveCliTransientConfig } from './config.mjs';
import { previousTurnActivity, quotaTurnError, statusProbeRouteGuard } from './codex-cli-runner.mjs';
import { managedCliEnv } from './managed-cli-policy.mjs';
import { headlessWorkerEnvironment, killProcessCage, spawnHeadlessWorker, withWorkerAdmission } from './process-cage.mjs';
import * as processCage from './process-cage.mjs';
import { replaceStateFile } from './replace-state-file.mjs';
import { confirmTurnCage } from './worker-exit-grace.mjs';
import { agyWireModel } from './model-selection.mjs';
import {
  ANONYMOUS_WAIT_ID, addInFlightWait, clearInFlightWaits, isWaitInvocation, removeInFlightWait,
} from './wait-invocation.mjs';

export { confirmTurnCage };

const execFileAsync = promisify(execFile);

export const AGY_CLI_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const AGY_MODEL_TIER_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
export const MAX_MESSAGE_TEXT = 8000;
export const MAX_LAST_STEP_CHARS = 50;
export const MAX_STORED_MESSAGES = 400;
export const WORKER_HEARTBEAT_MS = 2000;
export const LOST_HEARTBEAT_MS = 120000;
export const CANCEL_CONFIRM_MS = 10000;
export const PROBE_TIMEOUT_MS = 20000;
const IDENTITY_TIMEOUT_MS = 20000;

/**
 * Built-in fallback catalog ordered with `-high` first per model family so substring
 * queries such as `'neon'`, `'carbon'`, or `'flash'` resolve deterministically to
 * `gemini-4-neon-high`, `gemini-4-carbon-high`, and `gemini-3.8-flash-high`.
 */
export const AGY_CLI_FALLBACK_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }),
  Object.freeze({ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' }),
  Object.freeze({ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' }),
  Object.freeze({ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' }),
  Object.freeze({ id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' }),
  Object.freeze({ id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }),
  Object.freeze({ id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' }),
  Object.freeze({ id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' }),
  Object.freeze({ id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }),
  Object.freeze({ id: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)' }),
  Object.freeze({ id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' }),
  Object.freeze({ id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }),
  Object.freeze({ id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' }),
  Object.freeze({ id: 'pro', name: 'Antigravity Pro' }),
  Object.freeze({ id: 'flash', name: 'Antigravity Flash' }),
  Object.freeze({ id: 'flash_lite', name: 'Antigravity Flash Lite' }),
]);

export const AGY_TURN_FILES = Object.freeze({
  owner: 'owner.json',
  turn: 'turn.json',
  prompt: 'prompt.txt',
  stdout: 'stdout.stream.jsonl',
  stderr: 'stderr.log',
  workerStderr: 'worker.stderr.log',
  state: 'state.json',
  terminal: 'terminal.json',
  cancel: 'cancel.json',
});

export const AGY_WORKER_ERROR_PREFIX = 'agy-cli-worker: ';
export const TERMINAL_STATES = Object.freeze(['ended', 'completed', 'failed', 'cancelled']);

const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });

async function readJson(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error; }
}

async function isRegularFile(candidate) {
  try { return (await lstat(candidate)).isFile(); }
  catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false; throw error; }
}

export function isAgyStateFileBusy(error) {
  return process.platform === 'win32' && error?.syscall === 'rename'
    && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
}

export async function writeJsonFile(directory, name, value, { retryMs = 0, mode } = {}) {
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
        if (!isAgyStateFileBusy(error) || remaining <= 0) throw error;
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


function toNonNegInt(value, fallback) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : fallback;
}

export const AGY_TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens'];

function agyCounters(src = {}) {
  return {
    inputTokens: toNonNegInt(src.input_tokens ?? src.inputTokens ?? src.prompt_tokens),
    outputTokens: toNonNegInt(src.output_tokens ?? src.outputTokens ?? src.completion_tokens),
    cachedTokens: toNonNegInt(src.cache_read_tokens ?? src.cache_read_input_tokens ?? src.cached_input_tokens ?? src.cachedTokens),
    totalTokens: toNonNegInt(src.total_tokens ?? src.totalTokens),
  };
}

export function normalizeAgyUsage(raw, prev = null, { startedAt, durationSec: explicitDurationSec, nowMs = Date.now() } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const counters = agyCounters(src);
  const inputTokens = counters.inputTokens ?? prev?.inputTokens ?? 0;
  const outputTokens = counters.outputTokens ?? prev?.outputTokens ?? 0;
  const cachedTokens = counters.cachedTokens ?? prev?.cachedTokens ?? 0;
  const cacheWrite = toNonNegInt(src.cache_creation_input_tokens ?? src.cache_write_tokens, 0);
  const totalTokens = counters.totalTokens ?? inputTokens + outputTokens + cachedTokens + cacheWrite;

  let durationSec = prev?.durationSec ?? 0;
  const rawSec = explicitDurationSec ?? src.duration_seconds ?? src.durationSec;
  const rawMs = src.duration_ms ?? src.durationMs;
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

const usageByStep = new WeakMap();

function nativeUsageSample(state, cid) {
  const conversationId = typeof cid === 'string' && cid.trim() ? cid.trim() : undefined;
  if (conversationId && state.usageSample?.conversationId && state.usageSample.conversationId !== conversationId) {
    delete state.usageSample;
    usageByStep.delete(state);
  }
  const sample = state.usageSample ??= { stepTotals: {} };
  if (conversationId) sample.conversationId = conversationId;
  return sample;
}

function recordStepUsage(state, sample, stepKey, raw) {
  let byStep = usageByStep.get(state);
  if (!byStep) usageByStep.set(state, byStep = new Map());
  const prior = byStep.get(stepKey) ?? {};
  const counters = agyCounters(raw);
  for (const field of AGY_TOKEN_FIELDS) {
    if (counters[field] === undefined) continue;
    sample.stepTotals[field] = (sample.stepTotals[field] ?? 0) + counters[field] - (prior[field] ?? 0);
    prior[field] = counters[field];
  }
  byStep.set(stepKey, prior);
}

// ---------------------------------------------------------------------------
// Discovery & model catalog
// ---------------------------------------------------------------------------

/**
 * Locate `agy` in strict precedence order:
 *   1. explicitPath / explicit (`config.agyCliPath`)
 *   2. `env.AGY_CLI`
 *   3. `PATH` (`agy.exe` / `agy` / `agy.cmd` on Windows, `agy` on POSIX)
 *   4. `%LOCALAPPDATA%\agy\bin\agy.exe`
 *   5. `~/.local/bin/agy` (and `agy.exe` on Windows)
 */
export async function findAgyCli({
  explicitPath,
  explicit,
  env = process.env,
  isFile = isRegularFile,
} = {}) {
  const direct = typeof explicitPath === 'string' && explicitPath.trim()
    ? explicitPath.trim()
    : (typeof explicit === 'string' && explicit.trim() ? explicit.trim() : '');
  if (direct) return direct;

  const envCli = typeof env?.AGY_CLI === 'string' ? env.AGY_CLI.trim() : '';
  if (envCli) return envCli;

  const rawPath = env?.PATH || env?.Path || '';
  const names = process.platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
  for (const dir of String(rawPath).split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await isFile(candidate)) return candidate;
    }
  }

  const localAppData = env?.LOCALAPPDATA || env?.LocalAppData
    || (env === process.env && process.platform === 'win32' ? path.join(homedir(), 'AppData', 'Local') : '');
  if (localAppData) {
    const winCandidate = path.join(localAppData, 'agy', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
    if (await isFile(winCandidate)) return winCandidate;
  }

  const home = homedir();
  const localBinCandidates = process.platform === 'win32'
    ? [path.join(home, '.local', 'bin', 'agy.exe'), path.join(home, '.local', 'bin', 'agy')]
    : [path.join(home, '.local', 'bin', 'agy')];
  for (const candidate of localBinCandidates) {
    if (await isFile(candidate)) return candidate;
  }

  return undefined;
}

const TIER_RANK = Object.freeze({ high: 0, xhigh: 1, max: 2, medium: 3, low: 4 });

function tierRankOf(id) {
  const match = AGY_MODEL_TIER_SUFFIX.exec(id);
  if (!match) return 5;
  return TIER_RANK[match[1].toLowerCase()] ?? 5;
}

function familyPrefixOf(id) {
  return String(id ?? '').toLowerCase().replace(AGY_MODEL_TIER_SUFFIX, '');
}

/**
 * Parse `agy models` stdout (`<model_id>\t<Display Name>` per line).
 * Keeps family order while placing `-high` first within each family so substring
 * queries like `'neon'` always select `gemini-4-neon-high` first.
 */
export function parseAgyModelsOutput(stdout) {
  const rawEntries = [];
  const seen = new Set();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || line.startsWith('#')) continue;
    let id = '';
    let name = '';
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      name = line.slice(tabIdx + 1).trim();
    } else {
      const match = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\s{2,}(.+))?$/.exec(line);
      if (match) {
        id = match[1].trim();
        name = (match[2] ?? '').trim();
      }
    }
    if (!id || /\s/.test(id)) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    rawEntries.push({ id, name: name || id });
  }

  const familyOrder = new Map();
  for (const item of rawEntries) {
    const fam = familyPrefixOf(item.id);
    if (!familyOrder.has(fam)) familyOrder.set(fam, familyOrder.size);
  }
  rawEntries.sort((a, b) => {
    const famDiff = (familyOrder.get(familyPrefixOf(a.id)) ?? 0) - (familyOrder.get(familyPrefixOf(b.id)) ?? 0);
    if (famDiff !== 0) return famDiff;
    return tierRankOf(a.id) - tierRankOf(b.id);
  });
  return rawEntries;
}

function buildCatalogModelEntry({ id, name }) {
  return {
    id,
    name: name || id,
    reasoning: {
      efforts: AGY_CLI_EFFORTS.map(eff => ({ id: eff })),
      defaultEffort: 'high',
    },
  };
}

export async function readAgyCliModels({
  cli,
  route,
  config,
  resolveRoute,
  env = process.env,
  exec = execFileAsync,
  read = readFile,
  settingsPath = path.join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
  extraModels = [],
  discoveredModels = [],
  liveDiscovery = false,
  timeoutMs = 8000,
} = {}) {
  let defaultModel = 'gemini-4-neon-high';
  let defaultModelExplicit = false;
  let defaultEffort = 'high';
  try {
    const rawSettings = JSON.parse(await read(settingsPath, 'utf8'));
    if (typeof rawSettings?.model === 'string' && rawSettings.model.trim()) {
      defaultModel = rawSettings.model.trim();
      defaultModelExplicit = true;
    }
    if (typeof rawSettings?.effort === 'string' && rawSettings.effort.trim()) {
      defaultEffort = rawSettings.effort.trim().toLowerCase();
    }
  } catch { /* optional settings.json */ }

  let discovered = discoveredModels;
  if (liveDiscovery && cli) {
    const spec = normalizeCliSpec(cli);
    if (spec) {
      const activeRoute = await resolveCliLaunchRoute({ target: 'agy-cli',
        config: cliLaunchConfig(config, route, 'agy-cli'), env, resolveRoute });
      if (!activeRoute.ok) throw fail(activeRoute.code, activeRoute.error, {
        route: publicRouteSummary(activeRoute), authReady: null,
      });
      const childEnv = buildCliProxyEnv(env, activeRoute);
      const res = await runCliCommand(spec, ['models'], { env: childEnv, exec, timeoutMs });
      if (res.code === 0 && res.stdout.trim()) {
        discovered = parseAgyModelsOutput(res.stdout);
      }
    }
  }

  const merged = [];
  const seen = new Set();
  const pushItem = item => {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) return;
    const key = item.id.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(buildCatalogModelEntry({ id: item.id.trim(), name: item.name || item.id.trim() }));
  };

  for (const item of discovered) pushItem(item);
  for (const item of AGY_CLI_FALLBACK_MODELS) pushItem(item);
  if (defaultModel) pushItem({ id: defaultModel, name: defaultModel });
  for (const dynamicId of extraModels) {
    if (typeof dynamicId === 'string' && dynamicId.trim()) {
      const cleaned = dynamicId.trim();
      // Keep family substrings like 'neon' / 'carbon' / 'flash' resolving to their `-high` full IDs
      const lower = cleaned.toLowerCase();
      const matchesExistingSubstring = merged.some(entry => entry.id.toLowerCase().includes(lower));
      if (!matchesExistingSubstring) {
        pushItem({ id: cleaned, name: cleaned });
      }
    }
  }

  const effectiveDefault = merged.some(m => m.id.toLowerCase() === defaultModel.toLowerCase())
    ? merged.find(m => m.id.toLowerCase() === defaultModel.toLowerCase()).id
    : (merged[0]?.id ?? 'gemini-4-neon-high');

  return {
    groups: [{ id: 'antigravity', models: merged }],
    routableProviders: ['antigravity'],
    agyCatalog: true,
    defaultModelExplicit,
    default: {
      provider: 'antigravity',
      model: effectiveDefault,
      reasoningEffort: defaultEffort,
    },
    note: discovered.length
      ? 'Models loaded from `agy models`.'
      : 'Models loaded from built-in Antigravity CLI catalog.',
  };
}

async function runCliCommand(cliSpec, args, { env, exec = execFileAsync, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const { stdout, stderr } = await exec(cliSpec.command, [...cliSpec.prefixArgs, ...args], {
      encoding: 'utf8',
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
      stderr: String(error?.stderr ?? error?.message ?? ''),
    };
  }
}

export async function probeAgyCli({
  cliPath,
  cli,
  config = {},
  env = process.env,
  findCli = findAgyCli,
  resolveRoute,
  exec = execFileAsync,
  timeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  const guard = await statusProbeRouteGuard({ target: 'agy-cli', config, env, resolveRoute });
  const resolve = () => resolveCliLaunchRoute({ target: 'agy-cli', config: guard.config, env, resolveRoute });
  const route = await resolve();
  const routeFailure = current => ({
    ok: false,
    code: current.code || 'proxy-unavailable',
    error: current.error || 'Antigravity CLI proxy route is unavailable.',
    route: current,
    cli: null,
    version: null,
    authReady: null,
  });
  if (!route.ok) return routeFailure(route);

  let spec = normalizeCliSpec(cli ?? cliPath ?? config?.agyCliPath);
  if (!spec) {
    const found = await findCli({
      explicitPath: typeof (cliPath ?? config?.agyCliPath) === 'string' ? (cliPath ?? config?.agyCliPath) : undefined,
      env,
    });
    spec = normalizeCliSpec(found);
  }
  const current = await guard.recheck(resolve, route);
  if (!current.ok) return routeFailure(current);
  if (!spec) {
    return {
      ok: false,
      code: 'agy-cli-not-found',
      error: 'The Antigravity CLI (agy) was not found.',
      route,
      cli: null,
      version: null,
      authReady: null,
    };
  }

  const childEnv = buildCliProxyEnv(env, route);
  const ver = await runCliCommand(spec, ['--version'], { env: childEnv, exec, timeoutMs });
  if (ver.code !== 0 || !(ver.stdout.trim() || ver.stderr.trim())) {
    return {
      ok: false,
      code: 'agy-cli-probe-failed',
      error: `agy --version failed (code ${ver.code}): ${(ver.stderr || ver.stdout || 'no output').trim().slice(0, 400)}`,
      route,
      cli: spec.command,
      version: null,
      authReady: null,
    };
  }
  const version = (ver.stdout || ver.stderr).trim().split(/\r?\n/).find(line => line.trim())?.trim() ?? null;

  return {
    ok: true,
    code: 'ok',
    cli: spec.command,
    spec,
    version,
    // The version response establishes CLI availability; it carries no login state.
    auth: { loggedIn: null, detail: 'Antigravity CLI ready' },
    authReady: null,
    route,
  };
}

// ---------------------------------------------------------------------------
// Prompt & argv construction
// ---------------------------------------------------------------------------

export function agyCallbackPrompt({ name, message, isResume = false, prompt } = {}) {
  if (isResume) return String(message ?? '');
  const lines = [
    `受管子代理${name ? `（${name}）` : ''}。普通回复上级收不到。`,
    '先完成授权内能独立做的事。只在必须由上级决定时调 FAC_ask({ message }) 并停步。进度报 FAC_report({ message, final: false })，完工调 FAC_report({ message, final: true })。',
  ];
  if (typeof prompt === 'string' && prompt.trim()) lines.push('', prompt.trim());
  lines.push('', String(message ?? ''));
  return lines.join('\n');
}

export function hasAgyModelTierSuffix(model) {
  return typeof model === 'string' && AGY_MODEL_TIER_SUFFIX.test(model.trim());
}

/**
 * Build argv for `agy -p <prompt> --output-format stream-json --dangerously-skip-permissions`.
 * When `model` already carries an Antigravity tier suffix (e.g. `gemini-4-neon-high`),
 * `--effort` is omitted so the CLI never rejects duplicate/conflicting effort flags.
 */
export function buildAgyCliArgs({
  prompt,
  conversationId,
  resume = false,
  model,
  effort,
} = {}) {
  const args = [
    '-p',
    String(prompt ?? ''),
    '--output-format',
    'stream-json',
    '--dangerously-skip-permissions',
  ];
  if (resume && typeof conversationId === 'string' && conversationId.trim()) {
    args.push('--conversation', conversationId.trim());
  }
  const trimmedEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  const wireModel = typeof model === 'string' ? agyWireModel(model.trim(), trimmedEffort) : '';
  if (wireModel) args.push('--model', wireModel);
  if (trimmedEffort && !hasAgyModelTierSuffix(wireModel)) {
    const cliEffort = trimmedEffort === 'ultra' ? 'max' : trimmedEffort;
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(cliEffort)) {
      args.push('--effort', cliEffort);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Official NDJSON stream folding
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

function pushMessage(state, message) {
  state.messages ??= [];
  state.messages.push({ time: new Date().toISOString(), ...message });
  const overflow = state.messages.length - MAX_STORED_MESSAGES;
  if (overflow > 0) {
    state.messages.splice(0, overflow);
    state.messagesDropped = (state.messagesDropped ?? 0) + overflow;
  }
}

function recordRawLine(state, line) {
  const value = String(line ?? '').trim();
  if (!value) return;
  state.rawTail = [...(state.rawTail ?? []), redactProxyCredentials(value).slice(0, 500)].slice(-20);
}

export function agyAccountError(code, message, kind = classifyCliFailure({ code, message })) {
  if (kind === 'auth' || /^(?:401|403|UNAUTHENTICATED|PERMISSION_DENIED|invalid_api_key)$/i.test(code)
    || /\b(?:UNAUTHENTICATED|invalid[_ ]api[_ ]key|authentication (?:failed|required)|not (?:logged|signed) in|(?:HTTP(?: status(?: code)?)?|status(?: code)?)\s*[:=]?\s*(?:401|403))\b/i.test(message)) {
    return { code: 'agy-cli-auth-required', message: 'Antigravity CLI authentication is required.' };
  }
  if (kind === 'quota' || (kind !== 'transient' && /^(?:RESOURCE_EXHAUSTED|QUOTA_EXCEEDED)$/i.test(code))
    || /\b(?:insufficient[ _-]quota|quota[ _-]exceeded|exceeded (?:your |the )?(?:current )?quota|out of credits|billing_hard_limit_reached|usage_limit_reached)\b/i.test(message)) {
    return quotaTurnError('insufficient_quota', message);
  }
}

function noteAgyTool(state, ...names) {
  state.toolMayHaveSideEffects = true;
  if (names.some(cliCallbackTool)) {
    state.callbackToolCalled = true;
  }
}

function noteAgyFailure(state, { code, message, terminal = false, ...diagnostics }) {
  const evidence = { code, message, ...diagnostics };
  const kind = classifyCliFailure(evidence);
  const accountError = agyAccountError(code, message, kind);
  if (terminal) {
    const terminalKind = kind ?? (accountError && (accountError.code === 'insufficient_quota' ? 'quota' : 'auth'));
    if (terminalKind) {
      state.terminalFailureKind = terminalKind;
      state.accountError = accountError;
      delete state.callbackError;
      state.transientFailure = terminalKind === 'transient';
      state.deterministicFailure = terminalKind === 'deterministic';
    } else if (hasSpecificCliFailure(evidence)) {
      state.transientRetrySuppressed = true;
      state.transientFailure = false;
    }
    return;
  }
  state.accountError ??= accountError;
  if (kind === 'transient' && !state.transientRetrySuppressed) state.transientFailure = true;
  if (kind === 'deterministic') state.deterministicFailure = true;
}

export function agyCallbackHandshakeError(stderr) {
  const failed = /\b(?:failed|failure|error|timed out|timeout|refused)\b/i;
  const handshake = /\b(?:handshake|initializ\w*|connect\w*|start\w*)\b/i;
  if (stderr.split(/\r?\n/).some(text => /\[futureaide-antigravity-bridge\] bootstrap failed:/i.test(text)
    || (/\bMCP\b/i.test(text) && /(?:^|[^\w-])(?:fac|futureaide(?:[_-]report)?)(?![\w-])/i.test(text)
      && handshake.test(text) && failed.test(text)))) return callbackHandshakeError();
}

function callbackHandshakeError() {
  return { code: 'agy-cli-callback-handshake-failed',
    message: 'Antigravity CLI could not start the FutureAide callback MCP server. Check its registration before resuming.' };
}

export function createAgyTurnState({
  requestId,
  agentId,
  taskId,
  sessionId,
  conversationId,
  workspace,
  message,
  requestedModel,
  requestedEffort,
  route,
} = {}) {
  const time = new Date().toISOString();
  const state = {
    version: 1,
    requestId: requestId ?? null,
    agentId: agentId ?? null,
    taskId: taskId ?? null,
    sessionId: sessionId ?? null,
    conversationId: conversationId ?? null,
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
    resultSeen: false,
    resultStatus: null,
    resultText: null,
    turnCompleted: false,
    turnFailed: false,
    failureMessage: null,
    workerPid: null,
    pid: null,
    exitCode: null,
    error: null,
  };
  if (typeof message === 'string' && message) {
    const text = bounded(message);
    pushMessage(state, {
      role: 'user',
      kind: 'dispatch',
      text: text.text,
      ...(text.truncated ? { textTruncated: true } : {}),
    });
  }
  return state;
}

/**
 * Fold one NDJSON line from `agy --output-format stream-json`:
 *   - `{"event":"init","conversation_id":"...","init":{"model":"..."}}`
 *   - `{"event":"step_update","step_update":{"step_type":"...","text_delta":"...","usage":{...}}}`
 *   - `{"event":"result","result":{"conversation_id":"...","status":"SUCCESS","response":"...","duration_seconds":...,"usage":{...}}}`
 */
export function applyAgyLine(state, line) {
  let value;
  try { value = JSON.parse(line); }
  catch { recordRawLine(state, line); return { kind: 'raw' }; }
  if (!value || typeof value !== 'object') {
    recordRawLine(state, line);
    return { kind: 'raw' };
  }
  const eventType = typeof value.event === 'string'
    ? value.event
    : (typeof value.type === 'string' ? value.type : '');
  if (!eventType) {
    recordRawLine(state, line);
    return { kind: 'raw' };
  }

  state.updatedAt = new Date().toISOString();
  state.lastEventAt = state.updatedAt;

  if (eventType === 'init') {
    state.sessionStarted = true;
    if (state.phase === 'starting') state.phase = 'streaming';
    state.lastActivity ??= state.lastStep ??= '会话已启动';
    const initObj = value.init && typeof value.init === 'object' ? value.init : value;
    const servers = initObj.mcp_servers ?? value.mcp_servers;
    if (Array.isArray(servers) && servers.some(server =>
      /^(?:fac|futureaide|futureaide[_-]report)$/i.test(server?.name)
      && /^(?:failed|error|disconnected|timed[_ -]?out|rejected)$/i.test(server.status))) {
      state.callbackError = callbackHandshakeError();
    }
    const cid = value.conversation_id ?? initObj.conversation_id ?? value.conversationId ?? initObj.conversationId;
    if (typeof cid === 'string' && cid.trim()) state.conversationId = cid.trim();
    if (!state.resultSeen) nativeUsageSample(state, cid);
    const model = initObj.model ?? value.model;
    if (typeof model === 'string' && model.trim()) {
      state.model = model.trim();
      const suffixMatch = AGY_MODEL_TIER_SUFFIX.exec(state.model);
      if (suffixMatch && !state.actualEffort) state.actualEffort = suffixMatch[1].toLowerCase();
    }
    const effort = initObj.effort ?? value.effort;
    if (typeof effort === 'string' && effort.trim()) state.actualEffort = effort.trim().toLowerCase();
    return { kind: 'init' };
  }

  if (eventType === 'step_update') {
    state.sessionStarted = true;
    if (state.phase === 'starting') state.phase = 'streaming';
    const cid = value.conversation_id ?? value.conversationId ?? value.step_update?.conversation_id ?? value.step_update?.conversationId;
    if (typeof cid === 'string' && cid.trim()) state.conversationId = cid.trim();
    const step = value.step_update && typeof value.step_update === 'object' ? value.step_update : value;
    const stepType = String(step.step_type ?? (step !== value ? step.type : '') ?? '').trim();
    const tool = step.tool ?? step.tool_info ?? step.toolInfo ?? step.tool_call ?? step.toolCall;
    const hasCommand = [step.command, step.command_line, step.commandLine, step.cmd, step.CommandLine].some(Boolean);
    const toolName = step.tool_name ?? step.toolName ?? (typeof tool === 'string' ? tool : undefined)
      ?? tool?.name ?? tool?.tool_name ?? tool?.toolName ?? tool?.function?.name ?? null;
    const stepKeyRaw = step.step_index !== undefined && step.step_index !== null ? step.step_index
      : value.step_index !== undefined && value.step_index !== null ? value.step_index
      : step.stepIndex !== undefined && step.stepIndex !== null ? step.stepIndex
      : value.stepIndex !== undefined && value.stepIndex !== null ? value.stepIndex
      : step.step_id ?? step.stepId ?? step.id ?? value.step_id ?? value.stepId ?? value.id ?? null;
    const stepKey = typeof stepKeyRaw === 'string' && stepKeyRaw.trim() !== ''
      ? stepKeyRaw.trim()
      : (typeof stepKeyRaw === 'number' && Number.isFinite(stepKeyRaw) ? String(stepKeyRaw) : null);
    if (!state.resultSeen) {
      const sample = nativeUsageSample(state, cid);
      if (stepKey !== null && step.usage && typeof step.usage === 'object') {
        recordStepUsage(state, sample, stepKey, step.usage);
      }
    }
    const stepStatus = String(step.status ?? step.state ?? value.status ?? value.state ?? 'running').trim();
    const isTerminalStep = /^(?:completed|complete|done|succeeded|success|failed|error|errored|fatal|cancelled|canceled|aborted)$/i.test(stepStatus);
    const isWaitStep = isWaitInvocation({
      tool_name: toolName ?? (/^(?:command|exec|shell)$/i.test(stepType) ? stepType : undefined),
      tool_info: step.tool_info ?? step.toolInfo,
      parameters: step.parameters,
      arguments: step.arguments,
      input: step.input,
      args: step.args,
      CommandLine: step.CommandLine,
      command: step.command ?? step.command_line ?? step.commandLine,
      cmd: step.cmd,
    });
    if (isTerminalStep) {
      if (stepKey !== null) removeInFlightWait(state, stepKey);
      else removeInFlightWait(state, ANONYMOUS_WAIT_ID);
    } else if (isWaitStep) {
      addInFlightWait(state, stepKey ?? ANONYMOUS_WAIT_ID);
    } else if (stepKey === null && (toolName || stepType || (typeof step.text_delta === 'string' && step.text_delta.length > 0))) {
      removeInFlightWait(state, ANONYMOUS_WAIT_ID);
    }

    if (tool || toolName || isWaitStep || hasCommand || cliCallbackTool(step.name) || /tool|command|exec|shell/i.test(stepType)) {
      noteAgyTool(state, toolName, step.name, step.tool_name, step.toolName, tool?.name, tool?.tool_name,
        tool?.toolName, tool?.function?.name, stepType);
      const label = redactProxyCredentials(toolName || step.name || stepType || 'tool');
      state.lastActivity = state.lastStep = clipLastStep(`tool: ${label}`);
      state.toolCalls ??= [];
      state.toolCalls.push({ name: label.slice(0, 120), state: stepStatus || 'running' });
      if (state.toolCalls.length > 200) state.toolCalls.splice(0, state.toolCalls.length - 200);
    } else if (/think|reason|thought/i.test(stepType)) {
      state.lastActivity = state.lastStep = '思考推理中';
    } else if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
      state.lastActivity = state.lastStep = '输出回复中';
      state._streamingText = `${state._streamingText ?? ''}${step.text_delta}`.slice(-MAX_MESSAGE_TEXT * 2);
    } else if (stepType) {
      state.lastActivity = state.lastStep = clipLastStep(stepType);
    }

    if (step.usage && typeof step.usage === 'object') {
      state.usage = normalizeAgyUsage(step.usage, state.usage, { startedAt: state.startedAt });
    }
    return { kind: 'step_update' };
  }

  if (eventType === 'result') {
    const res = value.result && typeof value.result === 'object' ? value.result : value;
    const status = typeof res.status === 'string' ? res.status.trim().toUpperCase() : '';
    const error = typeof res.error === 'string' ? res.error : res.error?.message;
    const code = res.error?.code ?? res.error?.status ?? res.error?.statusCode ?? res.error_code;
    const response = res.response && typeof res.response === 'object' ? res.response : undefined;
    const diagnostic = { code: code ?? res.code, status: res.status, statusCode: res.statusCode, status_code: res.status_code,
      httpStatus: res.httpStatus, http_status: res.http_status, error: res.error, response };
    const isError = res.is_error === true || (res.error != null && res.error !== '') || code != null
      || (status !== '' && !['SUCCESS', 'OK', 'COMPLETED', 'DONE'].includes(status))
      || classifyCliFailure(diagnostic) !== undefined;
    if (!isError && (!status || typeof res.response !== 'string')) return { kind: 'other' };
    if (state.resultSeen) return { kind: 'result' };

    clearInFlightWaits(state);
    state.sessionStarted = true;
    state.resultSeen = true;
    const cid = res.conversation_id ?? value.conversation_id ?? res.conversationId;
    if (typeof cid === 'string' && cid.trim()) state.conversationId = cid.trim();
    const sample = nativeUsageSample(state, cid);
    sample.counters = agyCounters(res.usage && typeof res.usage === 'object' ? res.usage : undefined);
    sample.resultAt = state.updatedAt;
    if (typeof res.model === 'string' && res.model.trim()) state.model = res.model.trim();

    const responseText = typeof res.response === 'string' && res.response.trim()
      ? res.response
      : (typeof state._streamingText === 'string' && state._streamingText.trim() ? state._streamingText : '');
    delete state._streamingText;
    if (responseText) {
      const clipped = bounded(isError ? redactProxyCredentials(responseText) : responseText);
      state.resultText = clipped.text;
      pushMessage(state, {
        role: 'assistant',
        text: clipped.text,
        ...(clipped.truncated ? { textTruncated: true } : {}),
      });
    }

    state.resultStatus = status || null;

    if (isError) {
      state.turnFailed = true;
      const errMsg = (typeof error === 'string' && error.trim() ? error : '')
        || (status ? `Antigravity CLI finished with status ${status}.` : 'Antigravity CLI reported turn failure.');
      state.failureMessage = redactProxyCredentials(errMsg).slice(0, 1200);
      noteAgyFailure(state, { ...diagnostic, code: diagnostic.code ?? status, message: error, terminal: true });
      state.callbackError ??= agyCallbackHandshakeError(errMsg);
      state.lastStep = clipLastStep(`错误: ${state.failureMessage}`);
    } else {
      state.turnCompleted = true;
      state.lastStep = '回合已完成';
    }

    if (res.usage || res.duration_seconds !== undefined || state.usage) {
      state.usage = normalizeAgyUsage(res.usage, state.usage, {
        startedAt: state.startedAt,
        durationSec: res.duration_seconds,
      });
    }
    return { kind: 'result' };
  }

  if (eventType === 'error') {
    clearInFlightWaits(state);
    const errMsg = typeof value.error === 'string'
      ? value.error
      : (typeof value.error?.message === 'string'
        ? value.error.message
        : (typeof value.message === 'string' ? value.message : 'Antigravity CLI error.'));
    state.turnFailed = true;
    if (!state.terminalFailureKind) {
      state.failureMessage = redactProxyCredentials(errMsg).slice(0, 1200);
      noteAgyFailure(state, { code: value.error?.code ?? value.error?.status ?? value.error?.statusCode
        ?? value.error_code ?? value.code ?? value.status, message: errMsg, error: value.error,
      status: value.status, statusCode: value.statusCode, status_code: value.status_code,
      httpStatus: value.httpStatus, http_status: value.http_status,
      response: value.response && typeof value.response === 'object' ? value.response : undefined });
      state.callbackError ??= agyCallbackHandshakeError(errMsg);
    }
    state.lastStep = clipLastStep(`错误: ${state.failureMessage}`);
    return { kind: 'error' };
  }

  if (/^(?:(?:mcp[_.-])?tool|command|shell|exec)(?:[_.-](?:use|call|result|start(?:ed)?|update(?:d)?|end(?:ed)?|execution|completed))?$/i.test(eventType)) {
    const tool = value[eventType] ?? value.tool ?? value.tool_info ?? value.toolInfo ?? value.tool_call ?? value.toolCall ?? value.command ?? value.item;
    noteAgyTool(state, value.name, value.tool_name, value.toolName, typeof tool === 'string' ? tool : tool?.name,
      tool?.tool_name, tool?.toolName, tool?.function?.name);
  }
  return { kind: 'other' };
}

function tailText(state, stderrTail) {
  return [
    ...(state.rawTail ?? []).slice(-2),
    String(stderrTail ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' '),
  ].filter(Boolean).join(' | ').slice(0, 700);
}

export function agyTurnOutcome({ state, exitCode = null, cancelled = false, stderrTail = '' } = {}) {
  if (cancelled) return { state: 'cancelled' };
  const tail = tailText(state, stderrTail);
  const accountError = state.accountError ?? (state.terminalFailureKind ? undefined
    : state.failureQuota ?? agyAccountError(undefined, [stderrTail, ...(state.rawTail ?? [])].join('\n')));
  if (accountError) return { state: 'failed', error: accountError };
  if (state.callbackError) return { state: 'failed', error: state.callbackError };
  if (state.turnFailed) {
    return {
      state: 'failed',
      error: {
        code: 'agy-cli-turn-failed',
        message: (state.failureMessage || 'Antigravity CLI reported turn failure.') + (tail ? ` Output: ${tail}` : ''),
      },
    };
  }
  if (exitCode !== 0) {
    return {
      state: 'failed',
      error: {
        code: 'agy-cli-exit-nonzero',
        message: `Antigravity CLI exited with code ${exitCode ?? 'unknown'}.`
          + (state.failureMessage ? ` It reported: ${state.failureMessage}` : '')
          + (tail ? ` Output: ${tail}` : ''),
      },
    };
  }
  if (!state.sessionStarted && !state.turnCompleted && !state.resultSeen) {
    return {
      state: 'failed',
      error: {
        code: 'agy-cli-no-events',
        message: 'Antigravity CLI exited without emitting stream-json events.' + (tail ? ` Output: ${tail}` : ''),
      },
    };
  }
  if (!state.turnCompleted) return { state: 'failed', error: { code: 'agy-cli-result-missing',
    message: 'Antigravity CLI exited without a complete result event.' + (tail ? ` Output: ${tail}` : '') } };
  return { state: 'ended' };
}

// ---------------------------------------------------------------------------
// Start, read, and CIM-verified cancel
// ---------------------------------------------------------------------------

function defaultSpawnWorker(turnDir, options) {
  const workerScript = fileURLToPath(new URL('./agy-cli-worker.mjs', import.meta.url));
  return spawnHeadlessWorker(workerScript, turnDir, options);
}

export function startAgyTurn(input = {}, deps = {}) {
  return withWorkerAdmission(input, deps, startAgyTurnWithSlot);
}

async function startAgyTurnWithSlot({
  cli,
  directory,
  workspace,
  name,
  presetPrompt,
  conversationId,
  resume = false,
  message,
  model,
  effort,
  reportConfig,
  callerEnv,
  requestId,
  compactSwitchFrom,
  agentId,
  taskId,
  sessionId,
  route: inputRoute,
  config,
  managedResources,
  priority,
  writeBlockReason,
  transientRetries,
  transientRetryDelayMs,
} = {}, { spawnWorker = defaultSpawnWorker, env = process.env, admission,
  resolveRoute, checkProxy, transientRetries: depsRetries = transientRetries,
  transientRetryDelayMs: depsRetryDelay = transientRetryDelayMs, sleep } = {}) {
  const spec = normalizeCliSpec(cli);
  if (!spec) throw fail('invalid-cli', 'An Antigravity CLI (agy) path is required.');
  if (!directory || !path.isAbsolute(directory)) throw fail('invalid-turn-dir', 'Turn directory must be an absolute path.');
  if (!workspace || !path.isAbsolute(workspace)) throw fail('invalid-workspace', 'Workspace must be an absolute path.');

  const blocked = typeof writeBlockReason === 'function' ? writeBlockReason() : undefined;
  if (blocked) {
    throw fail(blocked, `Nothing was dispatched: ${blocked}.`, { terminal: true, notSent: true });
  }

  const { routeConfig, route, config: launchConfig } = await prepareCliTurnRoute({ target: 'agy-cli', config, inputRoute, env, resolveRoute, checkProxy });
  if (route.ok === false) {
    throw fail(route.code || 'proxy-unavailable', route.error || 'Antigravity CLI proxy route is unavailable.',
      { terminal: true, notSent: true, route: publicRouteSummary(route) });
  }

  const transientConfig = resolveCliTransientConfig(launchConfig, env, {
    transientRetries: depsRetries, transientRetryDelayMs: depsRetryDelay,
  });
  const fullPrompt = agyCallbackPrompt({
    name,
    message,
    isResume: Boolean(resume && conversationId),
    prompt: presetPrompt,
  });
  const fingerprint = createHash('sha256').update(JSON.stringify({
    workspace, fullPrompt, model: model ?? null, effort: effort ?? null,
    conversationId: conversationId ?? null, resume: Boolean(resume && conversationId), command: spec,
  })).digest('hex');

  await mkdir(directory, { recursive: true });
  const startedAt = new Date().toISOString();
  const ownerPath = path.join(directory, AGY_TURN_FILES.owner);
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
    const existing = await readAgyTurn(directory).catch(() => null);
    return { accepted: existing ? existing.state === 'running' : true, duplicate: true, workerPid: existing?.workerPid ?? null };
  }

  const state = createAgyTurnState({
    requestId, agentId, taskId, sessionId, conversationId, workspace,
    message, requestedModel: model ?? null, requestedEffort: effort ?? null, route,
  });
  const resolvedCallerEnv = callerEnv ?? reportConfig?.callerEnv ?? null;
  const turn = {
    version: 1,
    requestId: requestId ?? null,
    ...(compactSwitchFrom ? { compactSwitchFrom } : {}),
    agentId: agentId ?? null,
    taskId: taskId ?? null,
    sessionId: sessionId ?? null,
    callbackSessionId: sessionId ?? null,
    workspace,
    prompt: fullPrompt,
    rawMessage: message,
    conversationId: conversationId ?? null,
    resume: Boolean(resume && conversationId),
    model: model ?? null,
    effort: effort ?? null,
    reportConfig: reportConfig ?? null,
    callerEnv: resolvedCallerEnv,
    route, routeConfig,
    ...transientConfig,
    command: spec.command,
    prefixArgs: spec.prefixArgs,
    startedAt,
    workerPid: null,
  };

  await writeFile(path.join(directory, AGY_TURN_FILES.prompt), fullPrompt, 'utf8');
  await writeJsonFile(directory, AGY_TURN_FILES.turn, turn);
  await writeJsonFile(directory, AGY_TURN_FILES.state, state);

  const workerEnv = headlessWorkerEnvironment(buildCliProxyEnv(managedCliEnv(env), route));
  let worker;
  try {
    worker = await spawnWorker(directory, { env: workerEnv, route, config, managedResources, admission, priority,
      writeBlockReason, ...(sleep && { sleep }) });
  } catch (error) {
    if (!error.notSent && (error.syscall?.startsWith('spawn') || error.code === 'ENOENT')) {
      Object.assign(state, { state: 'failed', phase: 'exited', endedAt: new Date().toISOString(),
        error: { code: 'agy-cli-spawn-failed', message: 'The detached Antigravity CLI worker did not start: '
          + String(error.message).slice(0, 400) } });
      await writeJsonFile(directory, AGY_TURN_FILES.state, state);
    }
    throw error;
  }
  const claimedTurn = await readJson(path.join(directory, AGY_TURN_FILES.turn));
  const workerPid = (Number.isSafeInteger(claimedTurn?.workerPid) && claimedTurn.workerPid > 0)
    ? claimedTurn.workerPid
    : (Number.isSafeInteger(worker?.pid) ? worker.pid : null);
  turn.workerPid = workerPid;
  await writeJsonFile(directory, AGY_TURN_FILES.turn, { ...turn, ...(claimedTurn ?? {}), workerPid }).catch(() => undefined);

  return { accepted: true, duplicate: false, workerPid };
}

async function readTerminalSnapshot(directory, turn) {
  const terminal = await readJson(path.join(directory, AGY_TURN_FILES.terminal));
  if (!terminal || terminal.phase !== 'exited' || !TERMINAL_STATES.includes(terminal.state)) return undefined;
  if (!turn || !Object.hasOwn(turn, 'requestId') || terminal.requestId !== turn.requestId) return undefined;
  return terminal;
}

async function readTurnState(directory, turn, { checkTerminal = false } = {}) {
  let state;
  try { state = await readJson(path.join(directory, AGY_TURN_FILES.state)); }
  catch (error) {
    const terminal = await readTerminalSnapshot(directory, turn);
    if (terminal) return terminal;
    throw error;
  }
  if (state && (!turn || !Object.hasOwn(turn, 'requestId') || state.requestId !== turn.requestId)) {
    return readTerminalSnapshot(directory, turn);
  }
  if (checkTerminal && !TERMINAL_STATES.includes(state?.state)) {
    return await readTerminalSnapshot(directory, turn) ?? state;
  }
  return state;
}

function usageSampleForTurn(turn, state, sample, { replayed = false } = {}) {
  const startedAt = state.executionStartedAt;
  const startedMs = Date.parse(startedAt);
  let executionEndedAt;
  let durationSource;
  const ends = [
    [state.executionEndedAt, 'worker-exit'],
    [replayed ? undefined : sample?.resultAt, 'native-result-receipt'],
  ];
  for (const [endedAt, source] of ends) {
    const endedMs = Date.parse(endedAt);
    if (endedMs >= startedMs && (!executionEndedAt || endedMs < Date.parse(executionEndedAt))) {
      executionEndedAt = endedAt;
      durationSource = source;
    }
  }
  if (!sample && !executionEndedAt) return undefined;
  return {
    conversationId: sample?.conversationId,
    newConversation: turn?.resume === false && !turn.conversationId,
    counters: sample?.counters,
    stepTotals: sample?.stepTotals,
    executionStartedAt: startedAt,
    executionEndedAt,
    durationSource,
  };
}

// Closed legacy turns can still prove their counters from their own stream.
// The legacy normalized usage may already contain fabricated zeros or cumulative seconds.
export async function readAgyArchivedUsage(directory, requestId, taskId) {
  const turn = await readJson(path.join(directory, AGY_TURN_FILES.turn));
  if (turn?.requestId !== requestId || turn.taskId !== taskId) return undefined;
  const terminal = await readTurnState(directory, turn, { checkTerminal: true });
  if (!TERMINAL_STATES.includes(terminal?.state)) return undefined;
  if (terminal.usageSample) return usageSampleForTurn(turn, terminal, terminal.usageSample);
  const stream = path.join(directory, AGY_TURN_FILES.stdout);
  if (!await isRegularFile(stream)) return usageSampleForTurn(turn, terminal);
  const replay = createAgyTurnState();
  const input = await open(stream, 'r');
  try {
    for await (const line of input.readLines()) {
      if (applyAgyLine(replay, line).kind === 'result') break;
    }
  } finally {
    await input.close();
  }
  return usageSampleForTurn(turn, terminal, replay.usageSample, { replayed: true });
}

async function workerLostError(directory, message, target) {
  const stderr = await readFile(path.join(directory, AGY_TURN_FILES.workerStderr), 'utf8').catch(() => '');
  const prefix = target + '-worker: ';
  const diagnostic = stderr.split(/\r?\n/).find(line => line.startsWith(prefix))?.slice(prefix.length, prefix.length + 400);
  return { code: target.replace(/-cli$/, '') + '-turn-worker-lost',
    message: diagnostic ? message + ' Worker error: ' + redactProxyCredentials(diagnostic) : message };
}

export async function persistTurnCleanupPending(directory, state, hostCode, host) {
  const error = fail(hostCode + '-cage-unverified', host + ' process cleanup could not be confirmed.');
  const heartbeatAt = new Date().toISOString();
  clearInFlightWaits(state);
  Object.assign(state, { state: 'running', phase: 'cleanup-pending', cleanupPending: true, heartbeatAt,
    error: { code: error.code, message: error.message } });
  await writeJsonFile(directory, AGY_TURN_FILES.state, state, { mode: 0o600, retryMs: 5000 });
  return error;
}

export async function readAgyTurn(directory, { isAlive = processAlive } = {}) {
  const target = 'agy-cli';
  const host = 'Antigravity CLI';
  const turn = await readJson(path.join(directory, AGY_TURN_FILES.turn));
  const marker = await readJson(path.join(directory, AGY_TURN_FILES.cancel));
  const sameMarker = Boolean(marker && turn && Object.hasOwn(turn, 'requestId') && marker.requestId === turn.requestId);
  let state = await readTurnState(directory, turn);
  const alive = !state && Number.isSafeInteger(turn?.workerPid) && isAlive(turn.workerPid);
  if (!state && turn && !alive) state = await readTurnState(directory, turn, { checkTerminal: true });
  if (!state) {
    if (!turn) throw fail(target.replace(/-cli$/, '') + '-turn-not-found', `No ${host} turn is recorded in ${directory}.`);
    const pending = sameMarker && marker.cleanupPending === true;
    const stopped = sameMarker && marker.stopped === true && !alive;
    return {
      directory,
      state: pending || alive ? 'running' : stopped ? 'cancelled' : 'failed',
      requestId: turn.requestId ?? null,
      sessionId: turn.sessionId ?? null,
      conversationId: turn.conversationId ?? null,
      model: null,
      actualEffort: null,
      usage: null,
      messages: [],
      messagesDropped: 0,
      sessionStarted: false,
      ...(pending ? { cleanupPending: true, error: marker.error } : alive || stopped ? {} : {
        error: await workerLostError(directory, `The detached ${host} worker exited before writing state.json.`, target),
      }),
      workerPid: turn.workerPid ?? null,
      agyPid: null,
      waitingInFlight: false,
      lastStep: null,
      lastEventAt: turn.startedAt ?? null,
      startedAt: turn.startedAt ?? null,
      ...(alive ? { executionPending: true } : {}),
      endedAt: null,
    };
  }

  const workerPid = recordedWorkerPid(turn, state);
  const agyPid = Number.isSafeInteger(state.pid) && state.pid > 0 ? state.pid : null;
  const owned = [...new Set([workerPid, agyPid].filter(pid => pid !== null))];
  const live = new Map(owned.map(pid => [pid, isAlive(pid)]));
  const alivePids = owned.filter(pid => live.get(pid));
  const workerAlive = workerPid !== null && live.get(workerPid) === true;
  const heartbeat = Date.parse(state.heartbeatAt ?? state.updatedAt ?? state.startedAt ?? '');
  const fresh = Number.isFinite(heartbeat) && Date.now() - heartbeat <= LOST_HEARTBEAT_MS;

  if ((!workerAlive || !fresh) && !TERMINAL_STATES.includes(state.state)) {
    const latest = await readTurnState(directory, turn, { checkTerminal: true });
    if (TERMINAL_STATES.includes(latest?.state)) state = latest;
  }

  let reported = state.state === undefined ? 'running' : state.state;
  let error = state.error ?? undefined;
  const stopped = sameMarker && marker.stopped === true;
  const cleanupPending = !stopped && (state.cleanupPending === true
    || (sameMarker && marker.cleanupPending === true));
  if (cleanupPending) {
    reported = 'running';
    error = state.cleanupPending ? state.error : marker.error;
  } else if (!TERMINAL_STATES.includes(reported)) {
    if (stopped && !alivePids.length) {
      reported = 'cancelled';
      error = undefined;
    } else if (alivePids.length) {
      // At least one owned process is still running.
    } else if (owned.length) {
      reported = 'failed';
      error = await workerLostError(directory,
        `The detached ${host} worker exited without recording a final state, and no owned process remains.`, target);
    } else if (!fresh) {
      reported = 'failed';
      error = await workerLostError(directory,
        `The detached ${host} worker missed its heartbeat window and is treated as gone.`, target);
    }
  }

  return {
    directory,
    state: reported === 'completed' ? 'ended' : reported,
    ...(cleanupPending ? { cleanupPending: true } : {}),
    requestId: state.requestId ?? turn?.requestId ?? null,
    sessionId: state.sessionId ?? turn?.sessionId ?? null,
    conversationId: state.conversationId ?? turn?.conversationId ?? null,
    model: state.model ?? null,
    requestedModel: state.requestedModel ?? turn?.model ?? null,
    actualEffort: state.actualEffort ?? state.requestedEffort ?? turn?.effort ?? null,
    usage: state.usage ?? null,
    usageSample: usageSampleForTurn(turn, state, state.usageSample),
    ...(state.usageDetails ? { usageDetails: state.usageDetails } : {}),
    ...(state.sessionCwd ? { sessionCwd: state.sessionCwd } : {}),
    messages: state.messages ?? [],
    messagesDropped: state.messagesDropped ?? 0,
    ...(error ? { error } : {}),
    sessionStarted: state.sessionStarted === true,
    notSent: state.notSent === true || state.error?.notSent === true,
    workerPid,
    agyPid,
    waitingInFlight: reported === 'running' && !cleanupPending && state.waitingInFlight === true,
    lastStep: state.lastStep ?? null,
    lastActivity: state.lastActivity ?? previousTurnActivity(state.lastStep),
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

function ownsTurnProcess(identity, { directory, conversationId, requestId, startedAt }) {
  const text = String(identity?.text ?? '').toLowerCase();
  if (!text) return false;
  if (identity?.creationDate && startedAt) {
    const createdMs = Date.parse(identity.creationDate);
    const turnMs = Date.parse(startedAt);
    if (Number.isFinite(createdMs) && Number.isFinite(turnMs) && createdMs < turnMs - 120000) return false;
  }
  const normalizedDir = directory ? path.resolve(directory).toLowerCase() : '';
  const markers = [normalizedDir, directory, conversationId, requestId]
    .filter(marker => typeof marker === 'string' && marker.length > 8);
  return markers.some(marker => text.includes(marker.toLowerCase()));
}

async function markCancelled(directory, state) {
  const time = new Date().toISOString();
  await writeJsonFile(directory, AGY_TURN_FILES.state, {
    ...state,
    state: 'cancelled',
    phase: 'exited',
    cleanupPending: false,
    updatedAt: time,
    heartbeatAt: time,
    endedAt: state.endedAt ?? time,
    error: null,
  });
}

export async function cancelAgyTurn(directory, options = {}) {
  try { return await stopAgyTurn(directory, options); }
  catch (error) {
    if (error?.code !== 'preempt-cage-still-running' && error?.code !== 'turn-cage-unverified') throw error;
    if (options.expectedRequestId !== undefined) throw error;
    return { ok: false, cancelled: false, stopped: false, cleanupPending: true, state: 'running',
      pids: error.pids, remaining: error.remaining, note: error.message };
  }
}

async function stopAgyTurn(directory, { expectedRequestId,
  isAlive = processAlive,
  killTree = killProcessTree,
  killCage = killTree === killProcessTree ? killProcessCage : async () => ({ ok: true, killed: [] }),
  commandLines = readProcessIdentities,
  confirmMs = CANCEL_CONFIRM_MS,
} = {}) {
  const turn = await readJson(path.join(directory, AGY_TURN_FILES.turn));
  if (expectedRequestId !== undefined && turn?.requestId !== expectedRequestId) {
    return { ok: false, stopped: false, note: 'The original turn request does not match.' };
  }
  // A native session survives multiple turns. Scope preemption to this request.
  const state = await readTurnState(directory, turn, { checkTerminal: true });
  const pids = {
    worker: recordedWorkerPid(turn, state),
    agy: Number.isSafeInteger(state?.pid) && state.pid > 0 ? state.pid : null,
  };
  if (!state && !turn) {
    return { ok: true, cancelled: false, stopped: true, state: null, pids, remaining: [] };
  }
  const recorded = [...new Set([pids.worker, pids.agy].filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  const exited = new Set();
  const reused = [];
  const markReused = pid => { if (!reused.includes(pid)) reused.push(pid); };
  const isStillActive = pid => {
    if (reused.includes(pid)) return false;
    if (!isAlive(pid)) {
      exited.add(pid);
      return false;
    }
    if (!exited.has(pid)) return true;
    markReused(pid);
    return false;
  };
  const requestedAt = new Date().toISOString();
  const requestId = state?.requestId ?? turn?.requestId ?? null;
  const sessionId = state?.sessionId ?? turn?.sessionId ?? null;
  const marker = await readJson(path.join(directory, AGY_TURN_FILES.cancel));
  const pendingStop = marker?.requestId === requestId && marker?.cleanupPending === true;
  const cleanupCode = expectedRequestId === undefined ? 'turn-cage-unverified' : 'preempt-cage-still-running';
  const writeStop = (stopped, remaining = [], fields = {}) => writeJsonFile(directory, AGY_TURN_FILES.cancel,
    { requestId, requestedAt, stopped, remaining, pids, ...fields });
  const unverifiedStop = async (remaining, message) => {
    await writeStop(false, remaining, { cleanupPending: true, error: { code: cleanupCode, message } });
    return { ok: false, cancelled: false, stopped: false, cleanupPending: true, state: 'running', pids, remaining, note: message };
  };
  const stopCage = async () => {
    const proved = await confirmTurnCage(killCage, { pids: [], turnDir: directory, runId: requestId,
      sessionId: expectedRequestId === undefined ? sessionId : undefined });
    if (proved) return;
    const pending = await unverifiedStop(recorded.filter(isStillActive), 'The original process cage could not be reaped.');
    throw fail(cleanupCode, pending.note, { pids, remaining: pending.remaining });
  };
  const markers = {
    directory,
    conversationId: expectedRequestId === undefined ? state?.conversationId ?? turn?.conversationId ?? null : undefined,
    requestId,
    startedAt: state?.startedAt ?? turn?.startedAt ?? null,
  };
  const sameCreationDate = (a, b) => !(a?.creationDate && b?.creationDate && a.creationDate !== b.creationDate);
  const killOwnedTrees = async (ours, initialIdentities) => {
    for (const [index, pid] of ours.entries()) {
      if (!isStillActive(pid)) continue;
      let identity = index === 0 ? initialIdentities.get(pid) : undefined;
      if (index > 0) {
        // A prior kill can exit this process and leave its PID available for reuse.
        try { identity = (await commandLines([pid]))?.get?.(pid); } catch { /* leave it to the cage sweep */ }
        if (!isStillActive(pid) || !identity?.ok || !identity.text) continue;
        if (!ownsTurnProcess(identity, markers) || !sameCreationDate(initialIdentities?.get?.(pid), identity)) {
          markReused(pid);
          continue;
        }
      }
      if (killTree === killProcessTree && typeof processCage.killVerifiedProcessTree === 'function') {
        const result = await processCage.killVerifiedProcessTree(pid, { creationDate: identity?.creationDate,
          turnDir: directory, runId: requestId, sessionId: expectedRequestId === undefined ? sessionId : undefined });
        if (result?.reused === true) markReused(pid);
        if (result?.exited === true) exited.add(pid);
      } else {
        await killTree(pid);
      }
      isStillActive(pid);
    }
  };
  const waitForStop = async (waitFor, initialIdentities) => {
    const deadline = Date.now() + confirmMs;
    let remaining = recorded.filter(isStillActive);
    while (remaining.some(pid => waitFor.includes(pid)) && Date.now() < deadline) {
      await delay(100);
      remaining = recorded.filter(isStillActive);
    }
    const toRecheck = remaining.filter(pid => waitFor.includes(pid));
    if (!toRecheck.length) return remaining;

    let identities;
    try { identities = await commandLines(toRecheck); } catch { /* ownership remains unknown */ }
    for (const pid of toRecheck) {
      const identity = identities?.get?.(pid);
      if (identity?.ok && identity.text
        && (!ownsTurnProcess(identity, markers) || !sameCreationDate(initialIdentities?.get?.(pid), identity))) {
        markReused(pid);
      }
    }
    return recorded.filter(isStillActive);
  };

  if (TERMINAL_STATES.includes(state?.state)) {
    const surviving = recorded.filter(isStillActive);
    const ours = [];
    let identities;
    if (surviving.length) {
      try { identities = await commandLines(surviving); } catch { /* ownership remains unknown */ }
      for (const pid of surviving) {
        const identity = identities?.get?.(pid) ?? { text: null, creationDate: null, ok: false };
        if (!identity.ok || !identity.text) continue;
        if (ownsTurnProcess(identity, markers)) ours.push(pid);
        else markReused(pid);
      }
      await killOwnedTrees(ours, identities);
    }
    await stopCage();
    const remaining = await waitForStop(ours, identities);
    const stillOurs = remaining.filter(pid => ours.includes(pid));
    if (stillOurs.length) {
      return unverifiedStop(stillOurs, `Processes still alive after terminal cleanup: ${stillOurs.join(', ')}.`);
    }
    if (remaining.length) {
      return unverifiedStop(remaining, 'Recorded processes are still alive and their ownership could not be verified.');
    }
    if (pendingStop) await writeStop(true);
    return { ok: true, cancelled: state.state === 'cancelled', stopped: true, state: state.state, pids, remaining: [],
      ...(surviving.length || reused.length ? { reusedPids: reused } : {}) };
  }

  if (!recorded.length && !state?.cleanupPending && !pendingStop) {
    await stopCage();
    return { ok: false, cancelled: false, stopped: false, state: 'running', pids, remaining: [],
      note: 'Worker has not recorded any pid yet; retry cancel shortly.' };
  }

  if (!pendingStop) await writeStop(null);
  const targets = recorded.filter(isStillActive);
  if (!targets.length) {
    await stopCage();
    for (const pid of recorded) isStillActive(pid);
    const latest = await readTurnState(directory, turn, { checkTerminal: true });
    const current = TERMINAL_STATES.includes(latest?.state) ? latest.state : 'cancelled';
    if (!TERMINAL_STATES.includes(latest?.state) && (latest ?? state)) {
      await markCancelled(directory, latest ?? state);
    }
    await writeStop(true);
    return { ok: true, cancelled: current === 'cancelled', stopped: true, state: current, pids, remaining: [],
      ...(reused.length ? { reusedPids: reused } : {}) };
  }

  let identities;
  try { identities = await commandLines(targets); } catch { /* ownership remains unknown */ }
  const ours = [];
  for (const pid of targets) {
    const identity = identities?.get?.(pid) ?? { text: null, creationDate: null, ok: false };
    if (!identity.ok || !identity.text) continue;
    if (ownsTurnProcess(identity, markers)) ours.push(pid);
    else markReused(pid);
  }
  await killOwnedTrees(ours, identities);
  await stopCage();
  const remaining = await waitForStop(ours, identities);
  if (remaining.length && !ours.length && !reused.length) {
    return unverifiedStop(remaining, `Process identity for (${remaining.join(', ')}) could not be verified. Retry cancel shortly.`);
  }
  if (remaining.length) {
    return unverifiedStop(remaining, `Processes still alive after kill attempt: ${remaining.join(', ')}.`);
  }

  const latest = await readTurnState(directory, turn, { checkTerminal: true });
  await writeStop(true);
  if (!TERMINAL_STATES.includes(latest?.state) && (latest ?? state)) {
    await markCancelled(directory, latest ?? state);
  }
  return { ok: true, cancelled: true, stopped: true, state: TERMINAL_STATES.includes(latest?.state) ? latest.state : 'cancelled', pids, remaining: [], reusedPids: reused };
}
