import { COMPACT_SWITCH_SERVER, COMPACT_SWITCH_TOOLS, managedCompactSwitchServer } from './compact-switch-managed.mjs';
import { managedCliEnv, callableNames } from './managed-cli-policy.mjs';
// Headless Claude Code turns for the FutureAide shared state machine.
//
// Claude Desktop exposes no external session API, so a FutureAide target that runs
// Claude has to drive the real Claude Code CLI in print mode. This module owns exactly
// that: one request per private directory, one detached worker per request, and a
// normalized read model the shared layer can poll without knowing the CLI's event
// format. It never speaks to a model itself and never keeps a connection open, so a
// caller that disappears does not affect a running turn, and the turn does not depend
// on the FutureAide MCP connection staying up (the CLI runs its own MCP client).
//
// Files in one request directory (all written here, never in a shared location):
//   owner.json           claimed once with O_EXCL; a second dispatcher cannot take it
//   turn.json            the resolved command, argv, workspace and worker pid
//   prompt.txt           the exact message, passed on stdin (no argv length limit)
//   mcp.json             only when mcpConfig was given; that object, verbatim
//   stdout.stream.jsonl  raw CLI stdout, appended by the CLI itself
//   stderr.log           raw CLI stderr
//   state.json           normalized snapshot, replaced atomically by the worker
//   terminal.json        final snapshot, only when state.json stays locked on Windows
//   cancel.json          the cancel attempt and whether the whole tree really stopped
//
// Each CLI child uses the selected Home and its validated proxy binding. Readiness
// checks credential-file presence and delegates sign-in verification to `claude auth status`.
//
// Process ownership: the worker records its own pid the moment it starts (turn.json and
// state.json), so a caller that dies between spawning the worker and writing its own record
// cannot leave a turn nobody names; the CLI pid is recorded by the worker when it spawns it.
// A turn is settled only when its own record is terminal or every recorded pid is gone: a live
// CLI tree whose worker died stays open, because calling it failed would hand the caller a
// finished turn while its processes keep running. A recorded pid is killed only while the
// process behind it still names this request, so a number the system has since reused is never
// touched. The worker also stops the tree as soon as the first system/init proves the turn
// cannot honour its permission mode or its callback server (claudeInitError).
//
// Injection seams for tests (all optional, all defaulting to production behavior):
//   probeClaudeCli({ findCli, exec })        fake CLI discovery and command execution
//   startClaudeTurn(input, { spawnWorker })  fake detached spawn
//   readClaudeTurn(directory, { isAlive })   fake process liveness
//   cancelClaudeTurn(directory, { isAlive, killTree, commandLines })  fake kill tree and identity
//   `cli` may be a path string, or { command, prefixArgs } so a stand-in CLI can be run
//   by an interpreter. The real caller always passes the path string probeClaudeCli
//   returned.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { buildCliProxyEnv, publicRouteSummary } from './cli-proxy.mjs';
import { classifyCliFailure, cliCallbackTool, hasSpecificCliFailure } from './cli-transient-retry.mjs';
import { cliLaunchConfig, resolveCliLaunchRoute, resolveCliTransientConfig } from './config.mjs';
import { cliLoginGuidance } from './control-errors.mjs';
import { canResumeClaudeSession, claudeHomeEntries, claudeHomePool, claudeHomesStatePath, homeKey, isHomeReadinessError, noAvailableClaudeHome,
  readClaudeHomesState, resolveClaudeHome, resolveClaudeHomeRoute, selectClaudeHome } from './claude-homes.mjs';
import { previousTurnActivity, quotaTurnError, statusProbeRouteGuard } from './codex-cli-runner.mjs';
import { headlessWorkerEnvironment, killProcessCage, spawnHeadlessWorker, withWorkerAdmission } from './process-cage.mjs';
import * as processCage from './process-cage.mjs';
import { replaceStateFile } from './replace-state-file.mjs';
import {
  ANONYMOUS_WAIT_ID, addInFlightWait, clearInFlightWaits, isWaitInvocation, removeInFlightWait,
} from './wait-invocation.mjs';

const execFileAsync = promisify(execFile);

// The installer already owns the one CLI-discovery rule (explicit, CLAUDE_CLI, PATH, then
// the newest installed Claude build), so it is reused instead of copied. It is loaded on
// demand because the detached worker imports this module too and must stay cheap.
async function defaultFindClaudeCli(options) {
  const { findClaudeCli } = await import('./claude-cli-locator.mjs');
  return findClaudeCli(options);
}

/** Effort levels `--effort` accepts; anything else is refused before a process starts. */
export const CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
/** The MCP server whose two callback tools are the only ones pre-allowed. */
export const DEFAULT_MCP_SERVER_NAME = 'fac';
/** Callback tools pre-allowed non-interactively; nothing else is widened. */
export const REQUIRED_MCP_TOOLS = Object.freeze(['FAC_ask', 'FAC_report']);
/** Stored message text is bounded the same way the shared history view bounds it. */
export const MAX_MESSAGE_TEXT = 8000;
/** Concise live action label shown in observe() activity. */
export const MAX_LAST_STEP_CHARS = 50;
/** Oldest normalized messages are dropped beyond this, so a long turn cannot bloat state.json. */
export const MAX_STORED_MESSAGES = 400;
/** A live worker rewrites its heartbeat this often; a reader uses it to spot a killed worker. */
export const WORKER_HEARTBEAT_MS = 2000;
/** A running turn with no heartbeat for this long is reported failed, not "still running". */
export const LOST_HEARTBEAT_MS = 120000;
/** How long cancel keeps confirming that the whole tree is gone before admitting it is not. */
export const CANCEL_CONFIRM_MS = 10000;
/** A probe must never hang a status call: every CLI read is bounded by this. */
const PROBE_TIMEOUT_MS = 30000;

export const CLAUDE_TURN_FILES = Object.freeze({
  owner: 'owner.json', turn: 'turn.json', prompt: 'prompt.txt', mcp: 'mcp.json',
  stdout: 'stdout.stream.jsonl', stderr: 'stderr.log', workerStderr: 'worker.stderr.log',
  state: 'state.json', terminal: 'terminal.json', cancel: 'cancel.json',
});

export const CLAUDE_WORKER_ERROR_PREFIX = 'claude-cli-worker: ';
const TERMINAL_STATES = Object.freeze(['ended', 'failed', 'cancelled']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });
const isUuid = value => typeof value === 'string' && UUID.test(value);

async function readJson(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

export function isClaudeStateFileBusy(error) {
  return process.platform === 'win32' && error?.syscall === 'rename'
    && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
}

/** Keep the same complete snapshot through a rename retry. */
export async function writeJsonFile(directory, name, value, { retryMs = 0 } = {}) {
  const target = path.join(directory, name);
  const temporary = target + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8' });
    const deadline = performance.now() + retryMs;
    for (;;) {
      try { return await replaceStateFile(temporary, target); }
      catch (error) {
        const remaining = deadline - performance.now();
        if (!isClaudeStateFileBusy(error) || remaining <= 0) throw error;
        await delay(Math.min(100, remaining));
      }
    }
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

/**
 * The worker pid this turn recorded: the worker's own claim in turn.json first, then the copy
 * it keeps in state.json for the case where the caller died before writing anything.
 */
function recordedWorkerPid(turn, state) {
  for (const value of [turn?.workerPid, state?.workerPid]) {
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return null;
}

function cliCommand(cli) {
  if (typeof cli === 'string' && cli.trim()) {
    const trimmed = cli.trim();
    if (/\.(mjs|cjs|js)$/i.test(trimmed)) return { command: process.execPath, prefixArgs: [trimmed] };
    return { command: trimmed, prefixArgs: [] };
  }
  if (cli && typeof cli === 'object' && typeof cli.command === 'string' && cli.command.trim()) {
    const prefixArgs = Array.isArray(cli.prefixArgs) ? cli.prefixArgs.map(String) : [];
    return { command: cli.command.trim(), prefixArgs };
  }
  throw fail('invalid-cli', 'A Claude CLI path (or a {command, prefixArgs} stand-in) is required. Use probeClaudeCli() to resolve it.');
}


function toNonNegInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

export function normalizeClaudeUsage(raw, prev = null, { startedAt, durationMs, durationSec: explicitDurationSec, nowMs = Date.now() } = {}) {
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
    src.cache_read_input_tokens ?? src.cache_read_tokens ?? src.cached_input_tokens ?? src.cachedTokens,
    prev?.cachedTokens ?? 0,
  );
  const cacheCreation = toNonNegInt(src.cache_creation_input_tokens ?? src.cache_write_tokens, 0);
  const rawTotal = src.total_tokens ?? src.totalTokens;
  const totalTokens = Number.isFinite(Number(rawTotal)) && Number(rawTotal) >= 0
    ? Math.round(Number(rawTotal))
    : inputTokens + outputTokens + cachedTokens + cacheCreation;

  let durationSec = prev?.durationSec ?? 0;
  const rawSec = explicitDurationSec ?? src.duration_seconds ?? src.durationSec;
  const rawMs = durationMs ?? src.duration_ms ?? src.durationMs;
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

/** `mcp__<server>__<tool>`: the name the CLI exposes for one MCP tool. */
export const mcpToolName = (server, tool) => 'mcp__' + server + '__' + tool;

/**
 * The only tools pre-allowed without a prompt. Everything else stays under the session's
 * permission mode, and with --permission-prompts none anything that would ask is denied
 * instead of silently widening what the subagent may call.
 * @param {string} server MCP server name from mcpConfig.
 * @returns {string[]} Exact allowedTools values.
 */
export function allowedCallbackTools(server = DEFAULT_MCP_SERVER_NAME) {
  const name = String(server || DEFAULT_MCP_SERVER_NAME);
  return callableNames().map(tool => mcpToolName(name, tool));
}

/** The one MCP server name a config may declare, so no other server gets a say. */
export function mcpServerFromConfig(mcpConfig) {
  const servers = mcpConfig?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw fail('invalid-mcp-config', 'mcpConfig must be an object shaped {"mcpServers":{"<name>":{...}}}; it is passed to --mcp-config as given.');
  }
  const names = Object.keys(servers);
  if (names.length !== 1) {
    throw fail('invalid-mcp-config', `mcpConfig must declare exactly one MCP server so only its callback tools are pre-allowed; received ${names.length}.`);
  }
  return names[0];
}

/** System prompt that tells the model which two calls reach its parent. */
export function claudeSystemPrompt({ serverName = DEFAULT_MCP_SERVER_NAME, name, prompt } = {}) {
  const server = String(serverName || DEFAULT_MCP_SERVER_NAME);
  const lines = [
    '受管子代理' + (name ? '（' + name + '）' : '') + '。普通回复上级收不到。',
    `先完成授权内能独立做的事。只在必须由上级决定时调 ${mcpToolName(server, 'FAC_ask')}({ message }) 并停步。`,
    `进度用 final:false，完工调 ${mcpToolName(server, 'FAC_report')}({ message, final: true })。`,
  ];
  if (typeof prompt === 'string' && prompt.trim()) lines.push('', prompt.trim());
  return lines.join('\n');
}

/**
 * Print-mode argv for one turn. The prompt is deliberately absent: `-p` with no
 * positional prompt reads it from stdin, which keeps long tasks off the command line
 * and avoids Windows quoting entirely.
 * @param {object} input Turn options; sessionId is always required.
 * @param {boolean} [input.resume] Continue an existing session instead of creating it.
 * @returns {string[]} argv without the executable.
 */
export function claudeTurnArguments({ sessionId, resume = false, model, effort, systemPrompt, mcpFile, allowedTools, name } = {}) {
  if (!isUuid(sessionId)) throw fail('invalid-session-id', 'sessionId must be a UUID: the Claude CLI requires one for --session-id and --resume.');
  const args = ['-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'auto', '--permission-prompts', 'none',
    ...(resume === true ? ['--resume', sessionId] : ['--session-id', sessionId])];
  if (model) args.push('--model', String(model));
  if (effort) args.push('--effort', String(effort));
  if (systemPrompt) args.push('--append-system-prompt', String(systemPrompt));
  if (mcpFile) {
    args.push('--mcp-config', String(mcpFile));
    if (Array.isArray(allowedTools) && allowedTools.length) args.push('--allowedTools', allowedTools.join(','));
  }
  if (name) args.push('--name', String(name));
  return args;
}

export function claudeLaunchEnvironment(env, route, claudeConfigDir, ...extraEnvs) {
  const result = buildCliProxyEnv(env, route, ...extraEnvs);
  if (claudeConfigDir !== undefined) {
    for (const key of Object.keys(result)) {
      if (key.toUpperCase() === 'CLAUDE_CONFIG_DIR') delete result[key];
    }
    result.CLAUDE_CONFIG_DIR = claudeConfigDir;
  }
  return result;
}

/** Read a CLI's own model catalog without sending a user message. */
export async function discoverClaudeModels({
  cli,
  workspace,
  timeoutMs = PROBE_TIMEOUT_MS,
  route,
  config,
  home,
  env = process.env,
  resolveRoute,
  checkProxy,
  spawn: spawnImpl = spawn,
} = {}) {
  const command = cliCommand(cli);
  const resolvedRoute = await resolveClaudeHomeRoute(home, {
    config: cliLaunchConfig(config, route, 'claude-cli'), env, resolveRoute, checkProxy });
  if (!resolvedRoute.ok) throw fail(resolvedRoute.code || 'proxy-unavailable',
    resolvedRoute.error || 'Claude CLI proxy route is unavailable. Nothing was started.',
    { route: publicRouteSummary(resolvedRoute), authReady: null });
  const childEnv = claudeLaunchEnvironment(env, resolvedRoute, home?.claudeConfigDir ?? config?.claudeConfigDir);
  const child = spawnImpl(command.command, [...command.prefixArgs, '-p', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--verbose'], {
    cwd: workspace,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let seq = 0;
  const failure = error => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
  child.on('error', failure);
  child.stdin.on('error', failure);
  child.on('exit', () => failure(fail('claude-control-exited', 'Claude exited before its model capabilities were read.')));
  lines.on('line', line => {
    let value; try { value = JSON.parse(line); } catch { return; }
    if (value.type !== 'control_response') return;
    const response = value.response, waiter = pending.get(response?.request_id);
    if (!waiter) return;
    pending.delete(response.request_id);
    if (response.subtype !== 'success') waiter.reject(fail('claude-control-refused', String(response.error ?? 'Control request refused.')));
    else waiter.resolve(response.response ?? {});
  });
  async function request(subtype) {
    const id = `catalog-${++seq}`;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(fail('claude-control-timeout', `Claude did not answer ${subtype}.`)); }, timeoutMs);
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } }) + '\n');
    });
  }
  try {
    await request('initialize');
    const catalog = await request('list_models');
    const settings = await request('get_settings');
    return claudeCatalog(catalog, settings);
  } finally { child.stdin.destroy(); child.kill(); lines.close(); }
}

export function claudeCatalog(catalog, settings) {
  if (!Array.isArray(catalog?.models) || typeof settings?.applied?.model !== 'string') {
    throw fail('claude-capabilities-unavailable', 'Claude did not report model capabilities and applied model.');
  }
  const entries = catalog.models.filter(row => !row.disabled && typeof row.resolvedModel === 'string')
    .map(row => ({ id: row.resolvedModel, name: row.displayName ?? row.value ?? row.resolvedModel,
      reasoning: Array.isArray(row.supportedEffortLevels) ? { efforts: row.supportedEffortLevels.map(id => ({ id })) }
        : row.supportsEffort === false ? { efforts: [] } : {},
      effortCapabilityKnown: Array.isArray(row.supportedEffortLevels) || row.supportsEffort === false }));
  const defaultModelExplicit = Boolean(process.env.ANTHROPIC_MODEL)
    || (Array.isArray(settings.sources) && settings.sources.some(source => typeof source?.settings?.model === 'string'));
  return { defaultModelExplicit, default: { provider: 'claude-cli', model: settings.applied.model,
    ...(settings.applied.effort ? { reasoningEffort: settings.applied.effort } : {}) },
  routableProviders: ['claude-cli'], groups: [{ id: 'claude-cli', models: entries }] };
}

// ---------------------------------------------------------------------------
// Discovery and readiness
// ---------------------------------------------------------------------------

/** Parse the `--permission-mode` / `--permission-prompts` capability out of `claude --help`. */
export function permissionSupportFromHelp(help) {
  const text = String(help ?? '');
  const modeFlag = /--permission-mode\s+<mode>/.test(text);
  const promptsHelp = text.match(/--permission-prompts\s+<target>([^\n]*(?:\r?\n[ \t]{4,}(?!-)[^\n]*)*)/)?.[1] ?? '';
  const promptsFlag = /\bnone\b/i.test(promptsHelp);
  const choices = text.match(/--permission-mode\s+<mode>[\s\S]{0,400}?\(choices:\s*([^)]*)\)/)?.[1] ?? '';
  const modes = choices.split(',').map(value => value.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  return { modeFlag, promptsFlag, modes, auto: modeFlag && modes.includes('auto') };
}

async function runCli(cli, args, { exec = execFileAsync, env } = {}) {
  const spec = cliCommand(cli);
  try {
    const { stdout, stderr } = await exec(spec.command, [...spec.prefixArgs, ...args], { encoding: 'utf8', windowsHide: true,
      ...(env ? { env } : {}),
      maxBuffer: 8 * 1024 * 1024, timeout: PROBE_TIMEOUT_MS });
    return { code: 0, exited: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    return {
      code: Number.isFinite(error?.code) ? Number(error.code) : 1,
      exited: Number.isInteger(error?.code) && !error.killed && !error.signal,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    };
  }
}

/**
 * Parse the CLI's JSON answer. The real `claude auth status` prints an indented object over
 * several lines, so a line-only reader would miss it.
 */
function readJsonAnswer(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  try { return JSON.parse(raw); }
  catch { /* fall through to the embedded object */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); }
    catch { /* fall through to a line scan */ }
  }
  for (const line of raw.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try { return JSON.parse(trimmed); }
    catch { /* keep looking */ }
  }
  return undefined;
}

// A managed Claude turn must run on the account the CLI itself signed in to. The FutureAide
// target calls the user's own Claude subscription, so an API-key, cloud or gateway auth path
// is refused instead of silently billing another route. Only the reported method is read;
// no credential file, key or desktop cache is ever opened.
const AUTH_METHOD_REJECTED = /api[-_ ]?key|bedrock|vertex|foundry|gateway|azur|iam|service[-_ ]?account|cloud/i;
const AUTH_METHOD_OAUTH = /oauth|claude\.ai|subscription/i;

/** Classify the CLI's reported auth method: 'oauth', 'unsupported' or 'unknown'. */
export function authMethodKind(method) {
  const value = String(method ?? '').trim();
  if (!value) return 'unknown';
  if (AUTH_METHOD_REJECTED.test(value)) return 'unsupported';
  if (AUTH_METHOD_OAUTH.test(value)) return 'oauth';
  return 'unsupported';
}

/**
 * Resolve the Claude CLI and prove it can run a non-interactive turn.
 * Reads nothing but the CLI's own output: no .credentials, no Desktop cache, no proxy
 * configuration. Every failure carries a concrete code so the caller can show the reason.
 * `--permission-mode auto` and `--permission-prompts none` are requirements, not
 * preferences: a CLI that cannot do both is refused instead of being run permissively.
 * @param {object} [options] Test seams and an explicit CLI path.
 * @returns {Promise<{cli: string, authReady: boolean|null, auth: object, permissions: object}>}
 */
export async function probeClaudeHome({
  explicit,
  cliPath,
  config,
  env = process.env,
  findCli = defaultFindClaudeCli,
  resolveRoute,
  exec, home, guard, checkProxy, workspace = process.cwd(), verifyPermissions = true,
} = {}) {
  guard ??= await statusProbeRouteGuard({ target: 'claude-cli', config, env, resolveRoute });
  const resolve = () => resolveClaudeHomeRoute(home, { config: guard.config, env, resolveRoute, checkProxy });
  const binding = async disk => (await claudeHomeEntries(disk, env, workspace))
    .find(item => homeKey(item.claudeConfigDir) === homeKey(home.claudeConfigDir));
  const recheck = expected => guard.recheck(resolve, expected, home, binding, resolveClaudeHomeRoute);
  const route = await resolve();
  const requireRoute = current => {
    if (!current.ok) throw fail(current.code || 'proxy-unavailable',
      current.error || 'Claude CLI proxy route is unavailable. Nothing was started.',
      { route: publicRouteSummary(current), authReady: null });
  };
  requireRoute(route);
  const childEnv = claudeLaunchEnvironment(env, route, home?.claudeConfigDir ?? config?.claudeConfigDir);
  const cli = await findCli({ explicit: explicit ?? cliPath ?? config?.claudeCliPath, env: childEnv });
  requireRoute(await recheck(route));
  if (!cli) {
    throw fail('claude-cli-not-found', 'The Claude Code CLI was not found: put claude on PATH, install Claude Code, or pass an explicit path. Nothing was started.',
      { authReady: null });
  }
  const auth = await runCli(cli, ['auth', 'status'], { exec, ...(childEnv !== process.env ? { env: childEnv } : {}) });
  const status = readJsonAnswer(auth.stdout);
  const loggedIn = Object.hasOwn(status ?? {}, 'loggedIn') ? status.loggedIn : undefined;
  // A signed-out CLI reports its status with exit 1. A killed or failed probe is not evidence.
  const authReady = auth.exited && (auth.code === 0 || (auth.code === 1 && loggedIn === false))
    && typeof loggedIn === 'boolean' ? loggedIn : null;
  const probeFailure = (code, message, extra) => fail(code, message, { ...extra, authReady });
  if (!status) {
    throw probeFailure('claude-cli-probe-failed', '`claude auth status` did not return JSON, so this CLI cannot be used. Nothing was started.');
  }
  if (status.loggedIn !== true) {
    throw probeFailure('claude-cli-auth-required', 'The Claude Code CLI is not signed in. '
      + cliLoginGuidance('claude-cli'), { route: publicRouteSummary(route) });
  }
  if (auth.code !== 0) throw probeFailure('claude-cli-probe-failed',
    `claude auth status exited with code ${auth.code}; login could not be verified.`);
  const kind = authMethodKind(status.authMethod);
  if (kind !== 'oauth') {
    throw probeFailure('claude-cli-auth-unsupported', 'This managed Claude turn has to use the subscription the CLI signed in to itself, '
      + 'but `claude auth status` reports authMethod ' + JSON.stringify(status.authMethod ?? null)
      + ', which is not that sign-in. ' + cliLoginGuidance('claude-cli'), { route: publicRouteSummary(route) });
  }
  requireRoute(await recheck(route));
  if (!verifyPermissions) return { cli, authReady, route, home };
  const help = await runCli(cli, ['--help'], { exec, ...(childEnv !== process.env ? { env: childEnv } : {}) });
  if (help.code !== 0 || !help.stdout.trim()) {
    throw probeFailure('claude-cli-probe-failed', 'This Claude CLI did not print its help, so its permission flags cannot be verified. Nothing was started.'
      + (help.stderr.trim() ? ' It said: ' + help.stderr.trim().slice(0, 300) : ''));
  }
  const support = permissionSupportFromHelp(help.stdout);
  if (!support.modeFlag) {
    throw probeFailure('claude-cli-permission-mode-unavailable', 'This Claude CLI has no --permission-mode flag, so a non-interactive turn cannot be bounded. Nothing was started.');
  }
  if (!support.auto) {
    throw probeFailure('claude-cli-permission-mode-unavailable', 'This Claude CLI does not offer --permission-mode auto'
      + (support.modes.length ? ` (it lists: ${support.modes.join(', ')})` : '') + '. Nothing was started; a turn that would prompt has no one to answer it.');
  }
  if (!support.promptsFlag) {
    throw probeFailure('claude-cli-permission-prompts-unavailable', 'This Claude CLI has no --permission-prompts flag, so permission prompts in print mode cannot be refused deterministically. Nothing was started.');
  }
  return {
    cli,
    authReady,
    auth: {
      loggedIn: true,
      authMethod: status.authMethod ?? null,
      subscriptionType: status.subscriptionType ?? null,
    },
    permissions: { mode: 'auto', prompts: 'none', modes: support.modes },
    route,
    ...(home && { home }),
  };
}

export async function probeClaudeCli(options = {}) {
  const { config, env = process.env, resolveRoute, workspace, claudeHomesStatePath } = options;
  const guard = await statusProbeRouteGuard({ target: 'claude-cli', config, env, resolveRoute });
  const pool = await claudeHomePool({ config: guard.config, env, directory: workspace,
    statePath: claudeHomesStatePath, platform: options.platform });
  if (!pool) return probeClaudeHome({ ...options, guard });
  const state = await readClaudeHomesState(pool.statePath);
  const attempted = new Set();
  let last;
  for (let home; (home = selectClaudeHome(pool, state, attempted));) {
    attempted.add(homeKey(home.claudeConfigDir));
    try { return await probeClaudeHome({ ...options, home, guard }); }
    catch (error) {
      if (!isHomeReadinessError(error)) throw error;
      last = error;
    }
  }
  throw last ?? noAvailableClaudeHome(pool, state);
}

// ---------------------------------------------------------------------------
// Normalization (pure, shared with the worker)
// ---------------------------------------------------------------------------

/** Fresh normalized state for one request. `model` stays null until the CLI reports it. */
export function createClaudeTurnState({ requestId, sessionId, workspace, message, mcpRequired } = {}) {
  const time = new Date().toISOString();
  const state = {
    version: 2, requestId: requestId ?? null, sessionId: sessionId ?? null, cliSessionId: null,
    workspace: workspace ?? null, state: 'running', phase: 'starting',
    startedAt: time, updatedAt: time, heartbeatAt: time, lastEventAt: time, lastStep: null,
    waitingInFlight: false, inFlightWaits: [], endedAt: null,
    model: null, permissionMode: null, sessionStarted: false,
    messages: [], messagesDropped: 0,
    warnings: [], mcp: { required: mcpRequired ?? null, servers: [], errors: [] },
    denials: [], rawTail: [],
    usage: null,
    resultSeen: false, resultSubtype: null, resultIsError: false, resultText: null,
    resultErrors: [], turns: null, durationMs: null, costUsd: null, stopReason: null,
    pid: null, exitCode: null, error: null,
  };
  if (typeof message === 'string' && message) {
    pushClaudeMessage(state, { role: 'user', kind: 'dispatch', text: message });
  }
  return state;
}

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

function describeClaudeToolStep(rawName, input) {
  const name = String(rawName ?? '').trim();
  if (!name) return '调工具';
  if (/^mcp__[^_]+__(.+)$/.test(name)) {
    return clipLastStep(`mcp: ${name.replace(/^mcp__[^_]+__/, '')}`);
  }
  if (/^(?:bash|shell)$/i.test(name)) {
    const cmd = typeof input?.command === 'string' ? input.command.replace(/\s+/g, ' ').trim() : '';
    return clipLastStep(cmd ? `shell: ${cmd}` : 'shell');
  }
  if (/^(?:edit|multiedit|write|notebookedit)$/i.test(name)) {
    const file = input?.file_path ?? input?.path ?? input?.notebook_path;
    return clipLastStep(file ? `改文件 ${path.basename(String(file))}` : '改文件');
  }
  if (/^(?:read|glob|grep)$/i.test(name)) {
    const target = input?.file_path ?? input?.pattern ?? input?.path;
    return clipLastStep(target ? `读查: ${path.basename(String(target))}` : `tool: ${name}`);
  }
  return clipLastStep(`tool: ${name}`);
}

function pushClaudeMessage(state, message) {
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
  state.rawTail = [...(state.rawTail ?? []), value.slice(0, 500)].slice(-20);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => {
    if (typeof part === 'string') return part;
    if (typeof part?.text === 'string') return part.text;
    if (typeof part?.content === 'string') return part.content;
    if (part?.type) return '[' + part.type + ']';
    return '';
  }).filter(Boolean).join('\n');
}

const AUTH_ERROR = /\b(?:authentication_(?:failed|error)|failed to authenticate|unauthorized|invalid (?:auth(?:entication)? (?:token|credentials)|oauth token)|not (?:logged|signed) in|please run \/login|oauth token (?:has )?(?:expired|revoked))\b/i;

function claudeFailureKind(state, ...diagnostics) {
  return state.terminalFailureKind ?? classifyCliFailure(...diagnostics)
    ?? (state.deterministicFailure ? 'deterministic' : state.transientFailure ? 'transient' : undefined);
}

function noteClaudeFailure(state, code, detail, diagnostics, terminal = false) {
  const kind = classifyCliFailure({ code, message: detail }, ...diagnostics);
  const authentication = AUTH_ERROR.test(code) || AUTH_ERROR.test(detail);
  const quota = quotaTurnError(code, detail, { explicitOnly: true });
  const rateLimited = quota || quotaTurnError(code, detail);
  if (terminal) {
    const terminalKind = kind ?? (authentication ? 'auth' : rateLimited ? 'quota' : undefined);
    if (terminalKind) {
      state.terminalFailureKind = terminalKind;
      delete state.transientRetrySuppressed;
      state.failureQuota = undefined;
      state.failureAuth = undefined;
      state.transientFailure = false;
      state.deterministicFailure = false;
      state.rateLimitRejected = false;
    } else if (hasSpecificCliFailure(code, ...diagnostics)) {
      state.transientRetrySuppressed = true;
      state.transientFailure = false;
    }
  }
  state.failureQuota ??= quota;
  if (kind === 'quota') state.failureQuota ??= quotaTurnError('insufficient_quota');
  if (kind === 'auth' || authentication) state.failureAuth = true;
  if (kind === 'transient' && !state.transientRetrySuppressed) state.transientFailure = true;
  if (kind === 'deterministic') state.deterministicFailure = true;
  if (rateLimited) state.rateLimitRejected = true;
}

function claudeFailureQuota(state, evidence, kind) {
  if (state.failureQuota) return state.failureQuota;
  if (kind === 'quota') return quotaTurnError('insufficient_quota');
  const unclassifiedResult = state.resultIsError && !state.terminalFailureKind;
  if (unclassifiedResult) {
    const quota = quotaTurnError(undefined, evidence, { explicitOnly: true });
    if (quota) return quota;
  }
  const useRateLimit = !kind || (unclassifiedResult && state.rateLimitRejected);
  if (useRateLimit && !state.failureAuth && kind !== 'auth' && !AUTH_ERROR.test(evidence)) {
    return quotaTurnError(state.rateLimitRejected ? 'rate_limit' : undefined, evidence);
  }
}

export function claudePreSendError(state, stderr, controlError) {
  const evidence = [stderr, controlError?.message, ...(state.rawTail ?? []),
    ...(state.resultIsError ? [state.resultText, ...(state.resultErrors ?? [])] : [])].filter(Boolean).join(' ');
  const kind = claudeFailureKind(state, evidence);
  const quota = claudeFailureQuota(state, evidence, kind);
  if (quota) return { ...quota, notSent: true };
  if (state.failureAuth || kind === 'auth' || (!state.terminalFailureKind && AUTH_ERROR.test(evidence))) {
    return { code: 'claude-cli-auth-required', message: 'Claude rejected the subscription sign-in before receiving the task.', notSent: true };
  }
  return controlError;
}

const PERMISSION_DENIED_TEXT = /permission|not allowed|not permitted|denied|prohibited|blocked|requires (?:your )?approval|needs approval/i;

function applySystemEvent(state, value) {
  // Only the init event may set the model: it is the one place the CLI states which model
  // the turn actually runs, so a caller-supplied model id can never be reported back as fact.
  if (value.subtype !== 'init') return;
  state.sessionStarted = true;
  if (state.phase === 'starting') state.phase = 'streaming';
  state.lastActivity ??= state.lastStep ??= '会话已启动';
  if (typeof value.session_id === 'string' && value.session_id) state.cliSessionId = value.session_id;
  if (typeof value.claude_code_version === 'string') state.cliVersion = value.claude_code_version;
  if (typeof value.model === 'string' && value.model) state.model = value.model;
  // Some hosts publish the effective next-message effort in init. Absence is
  // unknown, not confirmation that the requested command-line value applied.
  if (Object.hasOwn(value, 'effort') && (value.effort === null || CLAUDE_EFFORTS.includes(value.effort))) {
    state.actualEffort = value.effort;
  }
  if (typeof value.permissionMode === 'string' && value.permissionMode) state.permissionMode = value.permissionMode;
  const servers = Array.isArray(value.mcp_servers)
    ? value.mcp_servers.map(entry => ({ name: String(entry?.name ?? ''), status: String(entry?.status ?? 'unknown') }))
    : [];
  const errors = Array.isArray(value.mcp_server_errors)
    ? value.mcp_server_errors.map(entry => ({
      name: String(entry?.name ?? ''), type: String(entry?.type ?? 'unknown'),
      message: String(entry?.message ?? '').slice(0, 400) }))
    : [];
  state.mcp = { required: state.mcp?.required ?? null, servers, errors };
  applyMcpWarnings(state, servers, errors);
}

function applyMcpWarnings(state, servers, errors) {
  const warn = (code, message) => {
    const text = String(message).slice(0, 700);
    if (state.warnings.some(entry => entry.code === code && entry.message === text)) return;
    state.warnings.push({ code, message: text, time: new Date().toISOString() });
  };
  for (const entry of errors) {
    warn('claude-mcp-config-rejected', `The CLI skipped ${JSON.stringify(entry.name)} from --mcp-config (${entry.type})`
      + (entry.message ? ': ' + entry.message : '') + '. That server is absent from the session.');
  }
  const required = state.mcp?.required;
  if (!required) return;
  const entry = servers.find(server => server.name === required);
  if (!entry) {
    warn('claude-mcp-server-missing', `The required MCP server ${JSON.stringify(required)} is not in this CLI session, so FAC_ask and FAC_report cannot be called this turn.`);
  } else if (entry.status !== 'connected') {
    warn('claude-mcp-server-not-connected', `The required MCP server ${JSON.stringify(required)} reported status ${JSON.stringify(entry.status)}, so FAC_ask and FAC_report may be unavailable this turn.`);
  }
}

function isClaudeWaitToolUse(part) {
  const name = String(part?.name ?? '').trim();
  if (!name) return false;
  if (/^(?:bash|shell)$/i.test(name)) {
    return isWaitInvocation({ command: part?.input?.command });
  }
  return isWaitInvocation({ tool: name, input: part?.input });
}

function applyAssistantEvent(state, value) {
  const content = Array.isArray(value.message?.content) ? value.message.content : [];
  const raw = content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n');
  const rawToolUses = content.filter(part => part?.type === 'tool_use');
  if (rawToolUses.length) {
    const latestTool = rawToolUses.at(-1);
    state.lastActivity = state.lastStep = describeClaudeToolStep(latestTool.name, latestTool.input);
    for (const part of rawToolUses) {
      if (isClaudeWaitToolUse(part)) {
        addInFlightWait(state, part.id ? String(part.id) : ANONYMOUS_WAIT_ID);
      } else if (!part.id) {
        removeInFlightWait(state, ANONYMOUS_WAIT_ID);
      }
    }
  } else if (raw.trim()) {
    removeInFlightWait(state, ANONYMOUS_WAIT_ID);
    state.lastActivity = state.lastStep = '输出回复中';
  } else if (content.some(part => part?.type === 'thinking')) {
    removeInFlightWait(state, ANONYMOUS_WAIT_ID);
    state.lastActivity = state.lastStep = '思考推理中';
  }
  if (value.message?.usage && typeof value.message.usage === 'object') {
    state.usage = normalizeClaudeUsage(value.message.usage, state.usage, { startedAt: state.startedAt });
  }
  const tools = rawToolUses.slice(0, 24)
    .map(part => ({ name: String(part.name ?? '').slice(0, 160), id: String(part.id ?? '').slice(0, 200) }));
  if (!raw && !tools.length) return;
  const text = bounded(raw);
  pushClaudeMessage(state, {
    role: 'assistant', text: text.text, ...(text.truncated ? { textTruncated: true } : {}),
    ...(tools.length ? { tools } : {}),
  });
}

function applyUserEvent(state, value) {
  const content = value.message?.content;
  const parts = Array.isArray(content) ? content : (typeof content === 'string' ? [{ type: 'text', text: content }] : []);
  for (const part of parts) {
    if (part?.type === 'tool_result') {
      const raw = contentText(part.content);
      const text = bounded(raw);
      const isError = part.is_error === true;
      const denied = isError && PERMISSION_DENIED_TEXT.test(raw);
      const toolUseId = typeof part.tool_use_id === 'string' ? part.tool_use_id : undefined;
      if (toolUseId) removeInFlightWait(state, toolUseId);
      else removeInFlightWait(state, ANONYMOUS_WAIT_ID);
      if (denied) {
        // The tool name lives on the assistant message that requested it; a denial is
        // recorded by name so the caller can see which call was refused.
        const name = toolUseId
          ? state.messages.flatMap(message => message.tools ?? []).find(tool => tool.id === toolUseId)?.name ?? null
          : null;
        state.denials.push({ tool: name, ...(toolUseId ? { toolUseId } : {}), source: 'tool_result' });
      }
      pushClaudeMessage(state, {
        role: 'tool', text: text.text, ...(text.truncated ? { textTruncated: true } : {}),
        ...(toolUseId ? { toolUseId } : {}), ...(isError ? { isError: true } : {}),
        ...(denied ? { permissionDenied: true } : {}),
      });
    } else if (part?.type === 'text' && typeof part.text === 'string') {
      const text = bounded(part.text);
      pushClaudeMessage(state, { role: 'user', text: text.text, ...(text.truncated ? { textTruncated: true } : {}) });
    }
  }
}

function resultErrorCode(subtype) {
  if (subtype === 'error_max_turns') return 'claude-max-turns';
  if (subtype === 'error_max_budget_usd') return 'claude-budget-exceeded';
  return 'claude-turn-failed';
}

function applyResultEvent(state, value) {
  const subtype = typeof value.subtype === 'string' ? value.subtype : null;
  const isError = value.is_error === true || Boolean(subtype && subtype !== 'success');
  if (!isError && (subtype !== 'success' || value.is_error !== false || typeof value.result !== 'string')) return false;

  clearInFlightWaits(state);
  state.resultSeen = true;
  state.resultSubtype = subtype;
  state.resultIsError = isError;
  if (isError) {
    const code = value.api_error ?? value.api_error_type ?? value.error?.code ?? value.error?.type ?? value.error_code ?? subtype;
    const detail = [value.result, value.error?.message, ...(Array.isArray(value.errors) ? value.errors : [])].filter(Boolean).join(' ');
    noteClaudeFailure(state, code, detail,
      [{ ...value, type: undefined }, value.result, ...(Array.isArray(value.errors) ? value.errors : [])], true);
  } else {
    // Claude can recover from a rejected request inside the same process.
    delete state.terminalFailureKind;
    delete state.transientRetrySuppressed;
    delete state.failureQuota;
    delete state.failureAuth;
    delete state.transientFailure;
    delete state.deterministicFailure;
    state.rateLimitRejected = false;
  }
  state.lastStep = state.resultIsError
    ? clipLastStep(`错误: ${state.resultSubtype || '执行失败'}`)
    : '回合已完成';
  if (typeof value.result === 'string') state.resultText = value.result.slice(0, MAX_MESSAGE_TEXT);
  if (Number.isSafeInteger(value.num_turns)) state.turns = value.num_turns;
  if (Number.isFinite(value.duration_ms)) state.durationMs = value.duration_ms;
  if (Number.isFinite(value.total_cost_usd)) state.costUsd = value.total_cost_usd;
  if ((value.usage && typeof value.usage === 'object') || state.usage) {
    state.usage = normalizeClaudeUsage(value.usage, state.usage, {
      startedAt: state.startedAt,
      durationMs: value.duration_ms,
      durationSec: value.duration_seconds,
    });
  }
  if (typeof value.stop_reason === 'string') state.stopReason = value.stop_reason;
  if (Array.isArray(value.errors) && value.errors.length) {
    state.resultErrors = value.errors.slice(0, 4).map(entry => String(entry).slice(0, 400));
  }
  for (const denial of Array.isArray(value.permission_denials) ? value.permission_denials : []) {
    const tool = String(denial?.tool_name ?? denial?.toolName ?? 'unknown');
    const toolUseId = denial?.tool_use_id ?? denial?.toolUseId;
    // A refusal already visible as a tool_result must not appear twice in history.
    if (toolUseId && state.messages.some(message => message.permissionDenied && message.toolUseId === toolUseId)) continue;
    state.denials.push({ tool, ...(toolUseId ? { toolUseId: String(toolUseId) } : {}), source: 'result' });
    pushClaudeMessage(state, {
      role: 'tool', text: `Permission denied for ${tool}; the CLI did not run it.`,
      permissionDenied: true, tool, ...(toolUseId ? { toolUseId: String(toolUseId) } : {}),
    });
  }
  return true;
}

/**
 * Fold one CLI stdout line into the normalized state.
 * Unknown shapes are kept as raw tail, never thrown: a new CLI event type must not lose a turn.
 * @param {object} state Mutable state from createClaudeTurnState.
 * @param {string} line One raw line.
 * @returns {{kind: 'raw'|'system'|'assistant'|'user'|'result'|'other'}}
 */
export function applyClaudeLine(state, line) {
  let value;
  try { value = JSON.parse(line); }
  catch { recordRawLine(state, line); return { kind: 'raw' }; }
  if (!value || typeof value !== 'object' || typeof value.type !== 'string') {
    recordRawLine(state, line);
    return { kind: 'raw' };
  }
  state.updatedAt = new Date().toISOString();
  state.lastEventAt = state.updatedAt;
  if (value.type === 'system') { applySystemEvent(state, value); return { kind: 'system' }; }
  if (value.type === 'rate_limit_event') {
    if (!state.terminalFailureKind) {
      state.rateLimitRejected = value.rate_limit_info?.status === 'rejected';
      if (state.rateLimitRejected) noteClaudeFailure(state, undefined, '', [value.rate_limit_info]);
    }
    return { kind: 'other' };
  }
  const businessSession = state.cliSessionId ?? state.sessionId;
  if (value.type === 'user' && state.businessSubmitted === true && state.inputUuid
      && value.uuid === state.inputUuid && value.session_id === businessSession) state.businessAccepted = true;
  if (value.type === 'assistant') {
    if (value.isReplay !== true && Array.isArray(value.message?.content)) {
      for (const part of value.message.content) {
        if (!['tool_use', 'mcp_tool_use', 'server_tool_use'].includes(part?.type)) continue;
        state.toolActivitySeen = true;
        if (part.type !== 'tool_use' || !['Read', 'Glob', 'Grep'].includes(part.name)) state.toolMayHaveSideEffects = true;
        if (cliCallbackTool(part.name)) state.callbackToolSeen = true;
      }
    }
    const error = value.error ?? value.message?.error;
    if (error && !state.terminalFailureKind) {
      clearInFlightWaits(state);
      const code = error?.code ?? error?.type ?? error;
      const detail = [error?.message, contentText(value.message?.content)].filter(Boolean).join(' ');
      noteClaudeFailure(state, code, detail, [error, value]);
    }
    if (!error) applyAssistantEvent(state, value);
    return { kind: 'assistant' };
  }
  if (value.type === 'user') { applyUserEvent(state, value); return { kind: 'user' }; }
  if (value.type === 'result' && state.businessSubmitted === true
      && value.session_id !== businessSession && (value.session_id || value.subtype === 'success')) {
    return { kind: 'other' };
  }
  if (value.type === 'result' && applyResultEvent(state, value)) {
    if (!state.resultIsError && state.businessSubmitted === true && state.inputUuid
        && value.session_id === businessSession) state.businessResultSeen = true;
    return { kind: 'result' };
  }
  return { kind: 'other' };
}

function tailText(state, stderrTail) {
  return [...(state.rawTail ?? []).slice(-2),
    String(stderrTail ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ')]
    .filter(Boolean).join(' | ').slice(0, 700);
}

/**
 * A turn whose permission mode is not the auto mode we asked for, or whose CLI said the flag
 * is not usable, is not a safe or a complete turn: report it as a capability failure even when
 * the CLI exited 0 and printed a normal result, because the CLI can report the refusal inside
 * its own JSON output instead of on stderr.
 */
function permissionFailure(state, stderrTail, exitCode) {
  // A successful result contains the assistant's prose. It may even be an
  // explanation of these very flags and is never a CLI rejection diagnostic.
  if (exitCode === 0 && !state.resultIsError) return undefined;
  const evidence = [String(stderrTail ?? ''), ...(state.rawTail ?? []), state.resultText ?? '',
    ...(state.resultErrors ?? [])].filter(Boolean).join(' ');
  if (/--permission-mode|--permission-prompts/i.test(evidence)
    && /invalid|unknown option|not supported|unsupported|unrecognized|unavailable|denied/i.test(evidence)) {
    return { code: 'claude-cli-permission-mode-unavailable',
      message: 'This Claude CLI rejected --permission-mode auto / --permission-prompts none, so the turn could not run non-interactively. Nothing was delivered. Claude said: '
        + evidence.slice(0, 600) };
  }
  return undefined;
}

/**
 * A turn that could not call its parent is a failed turn, not a quiet success: the parent is
 * waiting for a report that can never arrive. The required server's status and any rejected
 * --mcp-config entry are therefore terminal errors, with the details in the error itself.
 */
function mcpFailure(state) {
  if (!state.sessionStarted || !state.mcp?.required) return undefined;
  const required = state.mcp.required;
  const detail = (state.warnings ?? []).filter(entry => entry.code.startsWith('claude-mcp'))
    .map(entry => entry.message).join(' ');
  const entry = (state.mcp.servers ?? []).find(server => server.name === required);
  if (!entry) {
    return { code: 'claude-mcp-server-missing',
      message: `The required MCP server ${JSON.stringify(required)} was not in this Claude session, so FAC_ask and FAC_report could not be called and the parent would wait for a report that never comes. `
        + detail };
  }
  if (entry.status !== 'connected') {
    return { code: 'claude-mcp-server-not-connected',
      message: `The required MCP server ${JSON.stringify(required)} reported status ${JSON.stringify(entry.status)}, so FAC_ask and FAC_report could not be called and the parent would wait for a report that never comes. `
        + detail };
  }
  const rejected = (state.mcp.errors ?? []).find(error => error.name === required);
  if (rejected) {
    return { code: 'claude-mcp-config-rejected',
      message: `Claude rejected the required MCP server ${required}: ${rejected.message || rejected.type}.` };
  }
  return undefined;
}

/** Validate the first system/init before the worker lets the turn continue. */
export function claudeInitError(state) {
  if (!state.permissionMode) return { code: 'claude-permission-mode-unconfirmed',
    message: 'Claude did not report its effective permission mode in system/init.' };
  if (state.permissionMode !== 'auto') return { code: 'claude-permission-mode-downgraded',
    message: 'Claude selected permission mode ' + JSON.stringify(state.permissionMode) + '. The managed turn requires auto.' };
  return mcpFailure(state);
}

/**
 * Terminal state for one finished CLI process.
 * Every reason the caller must know about is returned as an error with its detail, never only
 * as a warning: a turn that cannot reach its parent, or that ran with the wrong permission
 * mode, or that printed an error result, did not succeed even when the exit code was 0.
 * @param {object} input Normalized state, exit code, cancel confirmation, stderr tail.
 * @returns {{state: 'ended'|'failed'|'cancelled', error?: {code: string, message: string}}}
 */
export function claudeTurnOutcome({ state, exitCode = null, cancelled = false, stderrTail = '' } = {}) {
  if (cancelled) return { state: 'cancelled' };
  const tail = tailText(state, stderrTail);
  const reported = state.resultIsError
    ? [state.resultText, ...(state.resultErrors ?? [])].filter(Boolean).join(' ')
    : '';
  if (exitCode !== 0 || state.resultIsError || !state.resultSeen) {
    const evidence = [stderrTail, ...(state.rawTail ?? []), reported].filter(Boolean).join(' ');
    const kind = claudeFailureKind(state, evidence);
    const quota = claudeFailureQuota(state, evidence, kind);
    if (quota) return { state: 'failed', error: quota };
    if (state.failureAuth || kind === 'auth' || (!state.terminalFailureKind && AUTH_ERROR.test(evidence))) {
      return { state: 'failed', error: { code: 'claude-cli-auth-required',
        message: 'Claude rejected the subscription sign-in' + (reported ? ': ' + reported.slice(0, 600) : '.') } };
    }
  }
  const permission = permissionFailure(state, stderrTail, exitCode);
  if (permission) return { state: 'failed', error: permission };
  if (state.resultSeen && state.resultIsError) {
    return { state: 'failed', error: { code: resultErrorCode(state.resultSubtype),
      message: `Claude reported ${state.resultSubtype ?? 'an error'}`
        + (reported ? ': ' + reported.slice(0, 1200) : '') + (tail ? ' Output: ' + tail : '') } };
  }
  if (exitCode === 0 && !state.resultSeen) {
    return { state: 'failed', error: { code: 'claude-result-missing',
      message: 'Claude exited without a result event, so the turn has no usable outcome.' + (tail ? ' Output: ' + tail : '') } };
  }
  if (exitCode !== 0) {
    // A non-zero exit can still carry a result on stdout; its text is what explains the failure.
    const detail = (state.resultText || (state.resultErrors ?? []).join(' '))
      || (state.resultSeen ? '' : 'no result event');
    return { state: 'failed', error: { code: 'claude-exit-nonzero',
      message: `Claude exited with code ${exitCode ?? 'unknown'}.` + (detail ? ' It reported: ' + detail.slice(0, 1200) : '')
        + (tail ? ' Output: ' + tail : '') } };
  }
  if (!state.sessionStarted) return { state: 'failed', error: { code: 'claude-init-missing',
    message: 'Claude exited without system/init. Its session and callback server could not be verified.' } };
  const initError = claudeInitError(state);
  if (initError) return { state: 'failed', error: initError };
  return { state: 'ended' };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** Spawn the detached, windowless worker that outlives this call. */
function startDetachedWorker(directory, options) {
  const worker = fileURLToPath(new URL('./claude-cli-worker.mjs', import.meta.url));
  return spawnHeadlessWorker(worker, directory, options);
}

/**
 * Start one headless turn in its own private directory.
 * The call returns as soon as the detached worker owns the request; it never waits for the
 * model. A second call for the same directory and the same request is idempotent and never
 * starts a second CLI process, which is what stops a re-read from double-dispatching. A
 * directory whose claim exists but whose worker could not start is recorded failed here, so
 * it never looks busy forever.
 * @param {object} input directory, cli, workspace, sessionId, resume, message, model, effort, mcpConfig, name.
 * @param {object} [deps] Test seam: spawnWorker.
 * @returns {Promise<object>} {accepted, duplicate, state, directory, requestId, sessionId, workerPid?, startedAt}
 */
export function startClaudeTurn(input = {}, deps = {}) {
  return withWorkerAdmission(input, deps, startClaudeTurnWithSlot);
}

async function startClaudeTurnWithSlot(input, deps) {
  const {
    directory, cli, workspace, sessionId, resume = false, message, model, effort,
    mcpConfig, name, presetPrompt, requestId: originalRequestId, callerEnv, reportConfig, route: inputRoute, config, compactSwitchFrom,
  } = input;
  const explicitRoute = inputRoute ?? deps?.route;
  if (typeof directory !== 'string' || !directory.trim() || !path.isAbsolute(directory)) {
    throw fail('invalid-directory', 'directory must be an absolute per-request path; the caller owns one private directory per request.');
  }
  if (typeof workspace !== 'string' || !workspace.trim() || !path.isAbsolute(workspace)) {
    throw fail('invalid-workspace', 'workspace must be an absolute path: it is the working directory of the turn.');
  }
  if (!isUuid(sessionId)) throw fail('invalid-session-id', 'sessionId must be the UUID the shared layer assigned to this managed Claude session.');
  if (typeof message !== 'string' || !message.trim()) throw fail('invalid-message', 'A non-empty message is required for a Claude turn.');
  const effortValue = effort === undefined || effort === null || effort === '' ? undefined : String(effort);
  if (effortValue !== undefined && !CLAUDE_EFFORTS.includes(effortValue)) {
    throw fail('invalid-effort', `effort must be one of ${CLAUDE_EFFORTS.join(' / ')}; received ${JSON.stringify(effort)}.`);
  }
  const modelValue = model === undefined || model === null || model === '' ? undefined : String(model);
  const nameValue = name === undefined || name === null || name === '' ? undefined : String(name);
  const presetPromptValue = typeof presetPrompt === 'string' && presetPrompt.trim() ? presetPrompt.trim() : undefined;
  const command = cliCommand(cli);
  const serverName = mcpConfig === undefined || mcpConfig === null ? undefined : mcpServerFromConfig(mcpConfig);

  const baseEnv = deps.env ?? process.env;
  const prepared = deps.resolveRoute?.prepareTurn ? await deps.resolveRoute.prepareTurn() : { config, resolveRoute: deps.resolveRoute };
  const launchConfig = prepared.config;
  const transientConfig = resolveCliTransientConfig(launchConfig, baseEnv, {
    transientRetries: deps.transientRetries ?? input.transientRetries,
    transientRetryDelayMs: deps.transientRetryDelayMs ?? input.transientRetryDelayMs,
  });
  const routeConfig = cliLaunchConfig(launchConfig, explicitRoute, 'claude-cli');
  const statePath = input.claudeHomesStatePath ?? deps.claudeHomesStatePath;
  const pool = await claudeHomePool({ config: launchConfig, env: baseEnv, directory: workspace, statePath });
  // A pool authorizes a route per attempt. Its shared default may be down.
  const resolvedRoute = pool ? undefined : await resolveCliLaunchRoute({ target: 'claude-cli',
    config: routeConfig, env: baseEnv, resolveRoute: prepared.resolveRoute, checkProxy: deps.checkProxy });
  if (!pool && !resolvedRoute.ok) throw fail(resolvedRoute.code || 'proxy-unavailable',
    resolvedRoute.error || 'Claude CLI proxy route is unavailable. Nothing was dispatched.',
    { terminal: true, notSent: true, route: publicRouteSummary(resolvedRoute) });

  const requestId = originalRequestId ?? createHash('sha256').update(JSON.stringify([directory, workspace, sessionId, message])).digest('hex');
  const fingerprint = createHash('sha256').update(JSON.stringify({
    workspace, sessionId, resume: resume === true, message, model: modelValue ?? null,
    effort: effortValue ?? null, name: nameValue ?? null,
    ...(presetPromptValue ? { presetPrompt: presetPromptValue } : {}), command,
    mcp: mcpConfig === undefined || mcpConfig === null ? null : createHash('sha256').update(JSON.stringify(mcpConfig)).digest('hex'),
  })).digest('hex');

  await mkdir(directory, { recursive: true });
  const startedAt = new Date().toISOString();
  const ownerFile = path.join(directory, CLAUDE_TURN_FILES.owner);
  let claimed = true;
  try {
    await writeFile(ownerFile, JSON.stringify({ version: 1, requestId, fingerprint, workspace, sessionId, createdAt: startedAt }, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    claimed = false;
  }
  if (!claimed) {
    // The exclusive create makes the owner file visible before its JSON is written.
    // Verify the completed claim before accepting the other dispatcher's turn.
    let owner;
    let current;
    for (let attempt = 0; !current && attempt <= 100; attempt++) {
      if (attempt) await delay(20);
      if (owner === undefined) {
        owner = await readJson(ownerFile).catch(error => {
          if (!(error instanceof SyntaxError)) throw error;
        });
        if (owner === undefined) continue;
        if (owner?.fingerprint !== fingerprint) {
          throw fail('claude-request-conflict', 'This directory already belongs to a different request; give each request its own private directory.');
        }
      }
      current = await readClaudeTurn(directory, deps).catch(() => undefined);
    }
    if (!current) {
      throw fail('claude-turn-not-ready', 'This directory was claimed by another dispatcher that has not recorded its turn yet; read it again shortly.');
    }
    return { accepted: current.state === 'running', duplicate: true, state: current.state, directory, requestId, sessionId,
      workerPid: current.workerPid ?? null, startedAt: current.startedAt ?? startedAt,
      ...(current.state === 'running' ? {} : { note: 'This request already ran in this directory; nothing was dispatched again.' }) };
  }

  const mcpFile = serverName === undefined ? undefined : path.join(directory, CLAUDE_TURN_FILES.mcp);
  const resolvedCallerEnv = callerEnv ?? mcpConfig?.callerEnv ?? reportConfig?.callerEnv ?? null;
  const resolvedReportConfig = reportConfig ?? null;
  const compactSwitch = serverName && managedCompactSwitchServer(config, resolvedCallerEnv, directory, baseEnv);
  const currentHome = resolveClaudeHome({ config: launchConfig, env: baseEnv });
  let boundSession = sessionId, boundResume = resume === true;
  const state = createClaudeTurnState({ requestId, sessionId: boundSession, workspace, message, mcpRequired: serverName });
  state.claudeConfigDir = currentHome;
  let turn;
  try {
    if (!pool && boundResume) {
      // Pool settings can be removed between turns; its recorded owner still applies.
      const { sessionHomes } = await readClaudeHomesState(claudeHomesStatePath({
        config: launchConfig, env: baseEnv, defaultHome: currentHome, statePath,
      }));
      if ((input.previousHome || Object.hasOwn(sessionHomes, sessionId))
          && !await canResumeClaudeSession(currentHome, sessionId, sessionHomes, input.previousHome)) {
        boundSession = randomUUID();
        state.sessionId = boundSession;
        boundResume = false;
      }
    }
    if (mcpFile) {
      let mcpDocument = mcpConfig;
      if (mcpConfig && Object.hasOwn(mcpConfig, 'callerEnv')) {
        const { callerEnv: _ignoredCallerEnv, ...restMcp } = mcpConfig;
        mcpDocument = restMcp;
      }
      if (serverName && (resolvedCallerEnv || resolvedReportConfig?.env) && mcpDocument?.mcpServers?.[serverName]) {
        const serverEntry = mcpDocument.mcpServers[serverName];
        const extraServerEnv = {};
        for (const src of [resolvedCallerEnv, resolvedReportConfig?.env, serverEntry.env]) {
          if (src && typeof src === 'object' && !Array.isArray(src)) {
            for (const [key, val] of Object.entries(src)) {
              if (val !== undefined && val !== null) extraServerEnv[key] = String(val);
            }
          }
        }
        mcpDocument = {
          ...mcpDocument,
          mcpServers: {
            ...mcpDocument.mcpServers,
            [serverName]: { ...serverEntry, env: extraServerEnv },
          },
        };
      }
      if (compactSwitch) mcpDocument = {
        ...mcpDocument,
        mcpServers: { ...mcpDocument.mcpServers, [COMPACT_SWITCH_SERVER]: { type: 'stdio', ...compactSwitch } },
      };
      await writeFile(mcpFile, JSON.stringify(mcpDocument, null, 2) + '\n', { encoding: 'utf8' });
    }
    await writeFile(path.join(directory, CLAUDE_TURN_FILES.prompt), message, { encoding: 'utf8' });
    turn = {
      version: 1, requestId, sessionId: boundSession, callbackSessionId: sessionId, resume: boundResume, workspace, name: nameValue ?? null,
      ...(compactSwitchFrom ? { compactSwitchFrom } : {}),
      command: command.command, prefixArgs: command.prefixArgs,
      args: claudeTurnArguments({
        sessionId: boundSession, resume: boundResume, model: modelValue, effort: effortValue,
        systemPrompt: claudeSystemPrompt({ serverName, name: nameValue, prompt: presetPromptValue }),
        mcpFile, allowedTools: mcpFile ? [...allowedCallbackTools(serverName), ...(compactSwitch ? COMPACT_SWITCH_TOOLS.map(tool => mcpToolName(COMPACT_SWITCH_SERVER, tool)) : [])] : undefined,
        name: nameValue,
      }),
      selectedModel: modelValue ?? null, selectedEffort: effortValue ?? null,
      stagedControl: input.stagedControl === true,
      inputUuid: input.stagedControl === true ? randomUUID() : null,
      mcpServer: serverName ?? null,
      route: resolvedRoute, routeConfig,
      ...transientConfig,
      // An implicit default selects Claude's default Keychain service on macOS.
      ...(pool || launchConfig?.claudeConfigDir || baseEnv.CLAUDE_CONFIG_DIR ? { claudeConfigDir: currentHome } : {}),
      ...(pool ? { claudeHomePool: pool, previousHome: input.previousHome } : {}),
      ...(resolvedCallerEnv ? { callerEnv: resolvedCallerEnv } : {}),
      ...(resolvedReportConfig ? { reportConfig: resolvedReportConfig } : {}),
      startedAt, workerPid: null,
      files: { prompt: CLAUDE_TURN_FILES.prompt, mcp: mcpFile ? CLAUDE_TURN_FILES.mcp : null,
        stdout: CLAUDE_TURN_FILES.stdout, stderr: CLAUDE_TURN_FILES.stderr },
    };
    await writeJsonFile(directory, CLAUDE_TURN_FILES.turn, turn);
    await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state);
  } catch (error) {
    // The claim exists but the request was never written: record that instead of leaving a
    // directory that looks busy for a turn that does not exist.
    Object.assign(state, { state: 'failed', phase: 'exited', endedAt: new Date().toISOString(),
      error: { code: 'claude-turn-not-prepared',
        message: 'The request files could not be written, so this turn never began: ' + String(error?.message ?? error).slice(0, 400) } });
    await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state).catch(() => undefined);
    throw fail('claude-turn-not-prepared', state.error.message);
  }

  // The turn is fully prepared and no process exists yet: the last moment at which a
  // refusal leaves nothing running. The shared layer asks this gate synchronously after
  // all of its own awaiting, so a task whose round finished or whose dispatch expired
  // while this call was preparing is refused here. The claim is recorded as terminal, so
  // the directory never looks busy for a turn that never began.
  const blocked = typeof input.writeBlockReason === 'function' ? input.writeBlockReason() : undefined;
  if (blocked) {
    Object.assign(state, { state: 'failed', phase: 'exited', endedAt: new Date().toISOString(),
      error: { code: blocked, notSent: true,
        message: `Nothing was dispatched: ${blocked === 'round-finished'
          ? 'this task round already finished' : blocked === 'dispatch-expired'
            ? 'this dispatch is older than its task permits' : `the dispatch was refused (${blocked})`}.` } });
    await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state).catch(() => undefined);
    throw fail(blocked, state.error.message, { terminal: true, notSent: true });
  }

  const workerEnv = headlessWorkerEnvironment(pool ? managedCliEnv(baseEnv) : buildCliProxyEnv(managedCliEnv(baseEnv), resolvedRoute));
  let worker;
  try {
    worker = await (deps.spawnWorker ?? startDetachedWorker)(directory, {
      env: workerEnv, route: resolvedRoute, config, managedResources: input.managedResources,
      admission: deps.admission, priority: input.priority, writeBlockReason: input.writeBlockReason,
      ...(deps.sleep && { sleep: deps.sleep }),
    });
  } catch (error) {
    if (error.notSent === true) throw error;
    // The request is claimed but nothing runs it. Record that instead of leaving a turn that
    // looks busy until its heartbeat goes stale.
    Object.assign(state, { state: 'failed', phase: 'exited', endedAt: new Date().toISOString(),
      error: { code: 'claude-cli-spawn-failed',
        message: 'The detached Claude worker could not be started, so this turn never began: '
          + String(error?.message ?? error).slice(0, 400) } });
    await writeJsonFile(directory, CLAUDE_TURN_FILES.state, state);
    throw fail('claude-cli-spawn-failed', state.error.message);
  }
  // The worker writes its own pid the moment it starts, so any pid already in the record is the
  // live process that owns this turn and outranks the one this call spawned. Writing the record
  // back this way keeps a claim the caller never got to write, and merges instead of replacing.
  const claimedTurn = await readJson(path.join(directory, CLAUDE_TURN_FILES.turn));
  const workerPid = recordedWorkerPid(claimedTurn, undefined)
    ?? (Number.isSafeInteger(worker?.pid) ? worker.pid : null);
  turn.workerPid = workerPid;
  if (pool) {
    // Only the worker may replace an attempt's native session binding. Record
    // the launch PID separately for cancellation before its first heartbeat.
    if (workerPid) await writeJsonFile(directory, 'worker-pid.json', { requestId, workerPid });
  } else {
    await writeJsonFile(directory, CLAUDE_TURN_FILES.turn, { ...turn, ...claimedTurn, workerPid });
  }
  return { accepted: true, duplicate: false, state: 'running', directory, requestId, sessionId,
    workerPid, startedAt, mcpServer: serverName ?? null };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function readClaimedTurn(directory) {
  const turn = await readJson(path.join(directory, CLAUDE_TURN_FILES.turn));
  if (turn?.claudeHomePool && !turn.workerPid) {
    const launch = await readJson(path.join(directory, 'worker-pid.json'));
    if (launch?.requestId === turn.requestId) turn.workerPid = launch.workerPid;
  }
  return turn;
}

async function readTerminalSnapshot(directory, turn) {
  if (!turn?.requestId || !turn.sessionId) return undefined;
  const terminal = await readJson(path.join(directory, CLAUDE_TURN_FILES.terminal));
  if (terminal?.requestId === turn.requestId && terminal.sessionId === turn.sessionId
    && terminal.phase === 'exited' && TERMINAL_STATES.includes(terminal.state)) return terminal;
  return undefined;
}

async function readTurnState(directory, turn, { checkTerminal = false } = {}) {
  let state;
  try {
    state = await readJson(path.join(directory, CLAUDE_TURN_FILES.state));
  } catch (error) {
    const terminal = await readTerminalSnapshot(directory, turn);
    if (terminal) return terminal;
    throw error;
  }
  if (state && (!turn || !Object.hasOwn(turn, 'requestId') || state.requestId !== turn.requestId
      || (turn.sessionId && state.sessionId !== turn.sessionId))) {
    return readTerminalSnapshot(directory, turn);
  }
  if (checkTerminal && !TERMINAL_STATES.includes(state?.state)) {
    return await readTerminalSnapshot(directory, turn) ?? state;
  }
  return state;
}

async function workerLostError(directory, message) {
  const stderr = await readFile(path.join(directory, CLAUDE_TURN_FILES.workerStderr), 'utf8').catch(() => '');
  const diagnostic = stderr.split(/\r?\n/).find(line => line.startsWith(CLAUDE_WORKER_ERROR_PREFIX))
    ?.slice(CLAUDE_WORKER_ERROR_PREFIX.length, CLAUDE_WORKER_ERROR_PREFIX.length + 400);
  return { code: 'claude-turn-worker-lost', message: diagnostic ? message + ' Worker error: ' + diagnostic : message };
}

async function legacyBusinessResult(directory, sessionId) {
  const input = createReadStream(path.join(directory, CLAUDE_TURN_FILES.stdout));
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      if (value?.type === 'result' && value.subtype === 'success' && value.is_error === false
          && typeof value.result === 'string' && value.session_id === sessionId) return true;
    }
  } catch {
    // An unreadable legacy log cannot establish input acceptance.
  } finally {
    lines.close();
    input.destroy();
  }
  return false;
}

/**
 * Read one turn. Read-only: it never dispatches and never writes.
 * A worker that died without finalizing is reported failed (or cancelled) instead of
 * looking alive forever, so a caller polling this can always reach a terminal state.
 * `model` is only ever what the CLI's init event reported; it is never an echo of what
 * the caller asked for.
 * @param {string} directory The request's private directory.
 * @param {object} [deps] Test seam: isAlive.
 * @returns {Promise<object>} {state, model, messages, error?, sessionStarted, ...}
 */
export async function readClaudeTurn(directory, { isAlive = processAlive } = {}) {
  const turn = await readClaimedTurn(directory);
  let state = await readTurnState(directory, turn);
  const alive = !state && Number.isSafeInteger(turn?.workerPid) && isAlive(turn.workerPid);
  if (!state && turn && !alive) state = await readTurnState(directory, turn, { checkTerminal: true });
  if (!state) {
    if (!turn) throw fail('claude-turn-not-found', `No Claude turn is recorded in ${directory}.`);
    return {
      directory, state: alive ? 'running' : 'failed', requestId: turn.requestId ?? null,
      sessionId: turn.sessionId ?? null, cliSessionId: null, model: null, usage: null, messages: [], sessionStarted: false,
      ...(alive ? {} : { error: await workerLostError(directory,
        'The detached Claude worker is gone and never wrote a state file. Nothing can be recovered from this turn.') }),
      workerPid: turn.workerPid ?? null, waitingInFlight: false, lastStep: null, lastEventAt: turn.startedAt ?? null,
      startedAt: turn.startedAt ?? null, endedAt: null,
      ...(alive ? { executionPending: true } : {}),
    };
  }
  const marker = await readJson(path.join(directory, CLAUDE_TURN_FILES.cancel));
  const workerPid = recordedWorkerPid(turn, state);
  const claudePid = Number.isSafeInteger(state.pid) && state.pid > 0 ? state.pid : null;
  const owned = [...new Set([workerPid, claudePid].filter(pid => pid !== null))];
  const live = new Map(owned.map(pid => [pid, isAlive(pid)]));
  const alivePids = owned.filter(pid => live.get(pid));
  const workerAlive = workerPid !== null && live.get(workerPid) === true;
  const heartbeat = Date.parse(state.heartbeatAt ?? state.updatedAt ?? state.startedAt ?? '');
  const fresh = Number.isFinite(heartbeat) && Date.now() - heartbeat <= LOST_HEARTBEAT_MS;
  // The worker may publish the final state between the first read and the PID
  // checks. After an exit, check both snapshots before classifying the turn.
  const claudeExited = claudePid !== null && live.get(claudePid) === false;
  if ((!workerAlive || claudeExited || !fresh) && !TERMINAL_STATES.includes(state.state)) {
    const latest = await readTurnState(directory, turn, { checkTerminal: true });
    if (TERMINAL_STATES.includes(latest?.state)) state = latest;
  }
  let reported = state.state === undefined ? 'running' : state.state;
  let error = state.error ?? undefined;
  let orphaned;
  if (!TERMINAL_STATES.includes(reported)) {
    if (marker?.requestId === turn?.requestId && marker?.stopped === true && !alivePids.length) {
      // Only a cancel that was confirmed against the whole tree makes a dead worker's turn
      // read as cancelled.
      reported = 'cancelled'; error = undefined;
    } else if (alivePids.length) {
      // Something this record owns is still running, so the turn is not settled, whatever
      // happened to the worker. Reporting a terminal state here is what loses ownership of a
      // live CLI tree and lets cancel and delete claim a stop that never happened.
      if (!workerAlive) {
        orphaned = await workerLostError(directory,
          'The detached Claude worker is gone, but the CLI process tree it started is still running, so this turn is not settled. Cancel it to stop that whole tree.');
      }
    } else if (owned.length) {
      // Every process this turn recorded is gone: the worker died mid-turn.
      reported = 'failed';
      error = await workerLostError(directory,
        'The detached Claude worker exited without recording a final state, and no process it started is still running. The turn has no recorded outcome. Nothing was resent.');
    } else if (!fresh) {
      // No process was ever recorded and nothing is beating: the worker never got that far.
      reported = 'failed';
      error = await workerLostError(directory,
        'The detached Claude worker stopped updating this turn for longer than the heartbeat window, so it is treated as gone.');
    }
  }
  // The dedicated stream carries one business input. A session-matched success
  // proves it ran even if Claude omitted the replay of that input. Keep the
  // outcome separate from the parent callback, which the monitor settles.
  const staged = turn?.stagedControl === true;
  const matchingInput = staged && reported === 'ended' && state.businessSubmitted === true
    && typeof state.inputUuid === 'string' && state.inputUuid === turn.inputUuid;
  const businessSession = state.cliSessionId ?? state.sessionId;
  const legacySessionChanged = state.version === 1 && businessSession !== state.sessionId;
  const receiptConfirmed = typeof turn?.requestId === 'string' && turn.requestId !== ''
    && state.requestId === turn.requestId && state.finalReceiptRequestId === turn.requestId;
  const businessAccepted = receiptConfirmed || (!legacySessionChanged && state.businessAccepted === true) || (matchingInput && (
    (!legacySessionChanged && state.businessResultSeen === true)
    || (state.version === 1 && (legacySessionChanged || state.businessResultSeen === undefined)
      && await legacyBusinessResult(directory, businessSession))));
  if (staged && reported === 'ended' && !businessAccepted) {
    reported = 'failed';
    error = { code: 'claude-input-unconfirmed', message: 'Claude exited without confirming the submitted task input.' };
  }
  return {
    directory,
    state: reported,
    requestId: state.requestId ?? null,
    sessionId: state.sessionId ?? null,
    cliSessionId: state.cliSessionId ?? null,
    ...(state.claudeConfigDir ?? turn?.claudeConfigDir ? { claudeConfigDir: state.claudeConfigDir ?? turn.claudeConfigDir } : {}),
    cliVersion: state.cliVersion ?? null,
    model: state.model ?? null,
    actualEffort: state.actualEffort ?? null,
    ...(state.capabilities ? { capabilities: state.capabilities } : {}),
    ...(state.applied ? { applied: state.applied } : {}),
    ...(state.effortAdjustment ? { effortAdjustment: state.effortAdjustment } : {}),
    businessAccepted,
    ...(state.businessAccepted === true && state.inputUuid ? { inputUuid: state.inputUuid } : {}),
    messages: state.messages ?? [],
    ...(error ? { error } : {}),
    notSent: state.notSent === true || state.error?.notSent === true,
    sessionStarted: state.sessionStarted === true,
    warnings: [...(state.warnings ?? []), ...(orphaned ? [orphaned] : [])],
    mcp: state.mcp ?? { required: null, servers: [], errors: [] },
    denials: state.denials ?? [],
    permissionMode: state.permissionMode ?? null,
    turns: state.turns ?? null,
    costUsd: state.costUsd ?? null,
    durationMs: state.durationMs ?? null,
    usage: state.usage ?? null,
    resultText: state.resultText ?? null,
    phase: state.phase ?? null,
    waitingInFlight: reported === 'running' && state.waitingInFlight === true,
    lastStep: state.lastStep ?? null,
    lastActivity: state.lastActivity ?? previousTurnActivity(state.lastStep),
    lastEventAt: state.lastEventAt ?? state.updatedAt ?? state.startedAt ?? turn?.startedAt ?? null,
    startedAt: state.startedAt ?? null,
    executionStartedAt: state.executionStartedAt ?? null,
    ...(reported === 'running' && state.phase === 'starting' ? { executionPending: true } : {}),
    endedAt: state.endedAt ?? null,
    exitCode: state.exitCode ?? null,
    messagesDropped: state.messagesDropped ?? 0,
    workerPid, claudePid: state.pid ?? null,
  };
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/** Kill this pid and every process started under it. Shared with the worker, which stops its
 *  own CLI tree when system/init proves the turn cannot run as asked. */
export async function stopClaudeTree(pid) {
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGKILL'); return { ok: true }; }
    catch (error) { return { ok: error.code === 'ESRCH', code: error.code }; }
  }
  const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  const code = await new Promise(resolve => {
    child.once('exit', value => resolve(value ?? null));
    child.once('error', () => resolve(-1));
  });
  return { ok: code === 0, code };
}

/** Identity reads are only on the cancel path and never on a poll, so they may take a moment. */
const IDENTITY_TIMEOUT_MS = 20000;

/**
 * Identity of each pid that is still there: `{ text, creationDate, ok }`, where `ok` says the
 * identity request itself could be answered and `text` is the command line (null when the
 * process is already gone). Node has no pid→command-line read on Windows, and CIM is where this
 * project already reads process identity; every pid is answered by one call because the whole
 * decision needs them together.
 */
async function readCommandLines(pids) {
  const lines = new Map();
  const ids = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  if (!ids.length) return lines;
  if (process.platform !== 'win32') {
    for (const pid of ids) {
      try { lines.set(pid, { text: (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0').join(' '), ok: true }); }
      catch (error) { lines.set(pid, { text: null, ok: error.code === 'ENOENT' }); }
    }
    return lines;
  }
  const script = [
    // A command line can hold a path outside the console code page (any non-ASCII request
    // directory), so this one child is told to write UTF-8, which is what Node decodes here.
    // If that cannot be set up the whole read has to fail instead of quietly returning text in
    // another encoding: a badly decoded command line would look like a stranger's process.
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    '$ErrorActionPreference = "SilentlyContinue"',
    ...ids.map(pid =>
      `$process = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($process) { $dt = if ($process.CreationDate) { $process.CreationDate.ToUniversalTime().ToString("o") } else { "" }; "${pid}" + [char]9 + $dt + [char]9 + $process.CommandLine }`),
  ].join('\n');
  try {
    const { stdout } = await execFileAsync('powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: IDENTITY_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    for (const pid of ids) lines.set(pid, { text: null, ok: true });
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      const firstTab = line.indexOf('\t');
      const secondTab = line.indexOf('\t', firstTab + 1);
      if (firstTab <= 0 || secondTab < 0) continue;
      const pid = Number.parseInt(line.slice(0, firstTab), 10);
      if (!lines.has(pid)) continue;
      const creationDate = line.slice(firstTab + 1, secondTab).trim() || null;
      lines.set(pid, { text: line.slice(secondTab + 1).trim(), creationDate, ok: true });
    }
  } catch {
    // An answer that never came proves nothing, so every pid stays unknown rather than trusted.
    for (const pid of ids) lines.set(pid, { text: null, ok: false });
  }
  return lines;
}

/**
 * Does this process still name the request that recorded its pid? The worker is started with
 * `--turn <directory>` and the CLI with this session's id, so a process that answers to neither
 * is some other program that inherited the number.
 */
function ownsRequest(commandLine, { directory, sessionId, requestId }) {
  const text = String(commandLine ?? '').toLowerCase();
  if (!text) return false;
  const normalizedDir = directory ? path.resolve(directory).toLowerCase() : '';
  return [normalizedDir, directory, sessionId, requestId]
    .filter(marker => typeof marker === 'string' && marker.length > 8)
    .some(marker => text.includes(marker.toLowerCase()));
}

async function markCancelled(directory, state) {
  const time = new Date().toISOString();
  await writeJsonFile(directory, CLAUDE_TURN_FILES.state, {
    ...state, state: 'cancelled', phase: 'exited', updatedAt: time, heartbeatAt: time,
    endedAt: state.endedAt ?? time, error: null,
  });
}

/**
 * Stop one turn's whole process tree and confirm it is gone.
 * The CLI is started by the worker, so killing either root (taskkill /T) takes both.
 * A turn is only ever recorded cancelled when every process it owns is confirmed gone; while
 * anything survives, the turn keeps running and the call can simply be repeated. A turn that
 * already reached a terminal state is never killed again, and a pid is only ever killed after
 * its own process is shown to still name this request: the same number may belong to another
 * program by now, and that one is neither killed nor mistaken for a running turn.
 * @param {string} directory The request's private directory.
 * @param {object} [deps] Test seams: isAlive, killTree, commandLines (pid → {text, ok}).
 * @returns {Promise<{cancelled: boolean, stopped: boolean, state: string, pids: object, remaining: number[], note?: string}>}
 */
export async function cancelClaudeTurn(directory, options = {}) {
  try { return await stopClaudeTurn(directory, options); }
  catch (error) {
    if (error.code !== 'turn-cage-unverified' || options.expectedRequestId !== undefined) throw error;
    return { ok: false, cancelled: false, stopped: false, cleanupPending: true, state: 'running', note: error.message };
  }
}

async function stopClaudeTurn(directory, { expectedRequestId, isAlive = processAlive, killTree = stopClaudeTree,
  killCage = killTree === stopClaudeTree ? killProcessCage : async () => ({ ok: true, killed: [] }),
  commandLines = readCommandLines } = {}) {
  const turn = await readClaimedTurn(directory);
  if (expectedRequestId !== undefined && turn?.requestId !== expectedRequestId) {
    return { ok: false, stopped: false, note: 'The original turn request does not match.' };
  }
  // A native session survives multiple turns. Scope preemption to this request.
  const stopCage = async () => {
    const result = await killCage({ pids: [], turnDir: directory, runId: requestId,
      sessionId: expectedRequestId === undefined ? sessionId : undefined });
    if (result?.ok !== true) {
      throw fail(expectedRequestId === undefined ? 'turn-cage-unverified' : 'preempt-cage-still-running',
        'The original process cage could not be reaped.');
    }
    return result;
  };
  const state = await readTurnState(directory, turn, { checkTerminal: true });
  const pids = { worker: recordedWorkerPid(turn, state),
    claude: Number.isSafeInteger(state?.pid) && state.pid > 0 ? state.pid : null };
  if (!state && !turn) {
    return { ok: true, cancelled: false, stopped: true, state: null, pids, remaining: [],
      note: 'No Claude turn is recorded in this directory, so there is nothing to stop.' };
  }
  const recorded = [...new Set([pids.worker, pids.claude].filter(pid => Number.isSafeInteger(pid) && pid > 0))];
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
  const markers = { directory, sessionId: expectedRequestId === undefined ? sessionId : undefined, requestId };
  const sameCreationDate = (a, b) => !(a?.creationDate && b?.creationDate && a.creationDate !== b.creationDate);
  const killOwnedTrees = async (ours, initialIdentities) => {
    for (const [index, pid] of ours.entries()) {
      if (!isStillActive(pid)) continue;
      let identity = index === 0 ? initialIdentities.get(pid) : undefined;
      if (index > 0) {
        // Killing an earlier tree can free this pid before the next kill.
        try { identity = (await commandLines([pid]))?.get?.(pid); } catch { /* leave to the cage sweep */ }
        if (!isStillActive(pid) || !identity?.ok || !identity.text) continue;
        if (!ownsRequest(identity.text, markers) || !sameCreationDate(initialIdentities?.get?.(pid), identity)) {
          markReused(pid);
          continue;
        }
      }
      if (killTree === stopClaudeTree && typeof processCage.killVerifiedProcessTree === 'function') {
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
    const deadline = Date.now() + CANCEL_CONFIRM_MS;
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
        && (!ownsRequest(identity.text, markers) || !sameCreationDate(initialIdentities?.get?.(pid), identity))) {
        markReused(pid);
      }
    }
    return recorded.filter(isStillActive);
  };

  if (TERMINAL_STATES.includes(state?.state)) {
    const surviving = recorded.filter(isStillActive);
    const ours = [];
    let lines;
    if (surviving.length) {
      try { lines = await commandLines(surviving); } catch { /* ownership remains unknown */ }
      for (const pid of surviving) {
        const identity = lines?.get?.(pid) ?? { text: null, ok: false };
        if (!identity.ok || !identity.text) continue;
        if (ownsRequest(identity.text, markers)) ours.push(pid);
        else markReused(pid);
      }
      await killOwnedTrees(ours, lines);
    }
    const swept = await stopCage();
    const remaining = await waitForStop(ours, lines);
    const stillOurs = remaining.filter(pid => ours.includes(pid));
    if (stillOurs.length) {
      return { ok: false, cancelled: false, stopped: false, state: state.state, pids, remaining: stillOurs,
        note: 'Still running and not confirmed stopped: ' + stillOurs.join(', ') + '.' };
    }
    if (remaining.length) {
      return { ok: false, cancelled: false, stopped: false, state: state.state, pids, remaining,
        note: 'This turn already reached a terminal state; its recorded processes are alive but are never killed by pid again. Retry with a fresh request.' };
    }
    return { ok: true, cancelled: state.state === 'cancelled', stopped: true, state: state.state, pids, remaining: [],
      ...(surviving.length || reused.length ? { reusedPids: reused } : {}),
      ...(state.state === 'cancelled' || ours.length || swept.killed?.length ? {} : { note: 'This turn already ended; nothing was killed.' }) };
  }

  if (!recorded.length) {
    // The claim exists but the worker never recorded a pid: it may be starting right now.
    await stopCage();
    return { ok: false, cancelled: false, stopped: false, state: 'running', pids, remaining: [],
      note: 'The worker has not recorded any process yet, so nothing can be confirmed stopped. Retry cancel shortly.' };
  }

  await writeJsonFile(directory, CLAUDE_TURN_FILES.cancel, { requestId, requestedAt, stopped: null, pids });
  const targets = recorded.filter(isStillActive);
  if (!targets.length) {
    // Every recorded process is already gone: sweep any broken-chain orphans, then record stopped.
    await stopCage();
    for (const pid of recorded) isStillActive(pid);
    const latest = await readTurnState(directory, turn, { checkTerminal: true });
    const current = TERMINAL_STATES.includes(latest?.state) ? latest.state : 'cancelled';
    if (!TERMINAL_STATES.includes(latest?.state)) await markCancelled(directory, latest ?? state ?? createClaudeTurnState({ requestId, sessionId, workspace: turn?.workspace }));
    await writeJsonFile(directory, CLAUDE_TURN_FILES.cancel, { requestId, requestedAt, stopped: true, remaining: [], pids });
    return { ok: true, cancelled: current === 'cancelled', stopped: true, state: current, pids, remaining: [],
      ...(reused.length ? { reusedPids: reused } : {}) };
  }

  // Every recorded pid is judged on its own, and only a pid that still names this request is
  // killed. A pid whose process answers to something else has been reused, so it is left alone
  // and counts as "the original process has left"; a pid whose identity cannot be read yet
  // proves nothing and is neither killed nor counted as stopped.
  let lines;
  try { lines = await commandLines(targets); } catch { /* ownership remains unknown */ }
  const ours = [];
  const unknown = [];
  for (const pid of targets) {
    const identity = lines?.get?.(pid) ?? { text: null, ok: false };
    if (!identity.ok) { unknown.push(pid); continue; }
    if (!identity.text) continue;                                    // gone while it was read
    if (ownsRequest(identity.text, markers)) ours.push(pid);
    else markReused(pid);                                            // another program holds this pid now
  }
  await killOwnedTrees(ours, lines);
  await stopCage();
  const remaining = await waitForStop(ours, lines);
  if (remaining.length && !ours.length && !reused.length) {
    await writeJsonFile(directory, CLAUDE_TURN_FILES.cancel,
      { requestId, requestedAt, stopped: false, remaining, pids, unknown });
    return { ok: false, cancelled: false, stopped: false, state: 'running', pids, remaining,
      note: 'The identity of the recorded processes (' + remaining.join(', ') + ') could not be read. Retry cancel shortly.' };
  }

  if (remaining.length) {
    // Nothing is recorded as cancelled while a process still runs; the marker says the
    // attempt failed so a retry is the obvious next step.
    await writeJsonFile(directory, CLAUDE_TURN_FILES.cancel, { requestId, requestedAt, stopped: false,
      remaining, pids, ...(reused.length ? { reused } : {}), ...(unknown.length ? { unknown } : {}) });
    return { ok: false, cancelled: false, stopped: false, state: 'running', pids, remaining,
      note: 'Still running and not confirmed stopped: ' + remaining.join(', ')
        + (unknown.some(pid => remaining.includes(pid)) ? ' (its identity could not be read yet, so it was not killed)' : '')
        + '. The turn stays running and cancel can be retried.' };
  }
  const latest = await readTurnState(directory, turn, { checkTerminal: true });
  const reusedNote = reused.length
    ? { note: 'Left alone because these pids now belong to other processes, so the original processes had already left: '
      + reused.join(', ') + '.' }
    : {};
  if (TERMINAL_STATES.includes(latest?.state)) {
    await writeJsonFile(directory, CLAUDE_TURN_FILES.cancel, { requestId, requestedAt, stopped: true, remaining: [], pids });
    return { ok: true, cancelled: latest.state === 'cancelled', stopped: true, state: latest.state, pids, remaining: [], reusedPids: reused, ...reusedNote };
  }
  await writeJsonFile(directory, CLAUDE_TURN_FILES.cancel, { requestId, requestedAt, stopped: true, remaining: [], pids });
  await markCancelled(directory, latest ?? state ?? createClaudeTurnState({ requestId, sessionId, workspace: turn?.workspace }));
  return { ok: true, cancelled: true, stopped: true, state: 'cancelled', pids, remaining: [], reusedPids: reused, ...reusedNote };
}
