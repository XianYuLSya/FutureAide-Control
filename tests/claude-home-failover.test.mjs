import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { homeKey, resolveClaudeHome } from '../src/claude-homes.mjs';
import { CLAUDE_TURN_FILES, applyClaudeLine, claudeTurnOutcome, createClaudeTurnState,
  probeClaudeCli, readClaudeTurn, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { RosterStore } from '../src/roster-store.mjs';

const fixture = fileURLToPath(new URL('../fixtures/claude-home-failover.mjs', import.meta.url));
const healthyProxyPort = 18081;
const healthyProxy = 'http://127.0.0.1:' + healthyProxyPort;
const scratch = fileURLToPath(new URL('../.work/tmp/claude-home-failover/', import.meta.url));
const cli = { command: process.execPath, prefixArgs: [fixture] };
const exec = promisify(execFile);
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const writeJson = async (file, data) => writeFile(file, JSON.stringify(data));
const message = 'Inspect the working tree.\n  Preserve this indentation.';

async function setup(t, ...scenarios) {
  await mkdir(scratch, { recursive: true });
  const workspace = await mkdtemp(path.join(scratch, 'pool-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
  const homes = scenarios.map((_, index) => path.join(workspace, 'home-' + index));
  for (const [index, home] of homes.entries()) {
    await mkdir(home);
    await writeJson(path.join(home, 'fixture-scenario.json'), scenarios[index]);
    await writeJson(path.join(home, '.credentials.json'), { claudeAiOauth: { accessToken: 'fixture-only' } });
  }
  const statePath = path.join(workspace, 'claude-homes-state.json');
  const config = { cliRoutes: { 'claude-cli': 'direct' }, claudeConfigDir: homes[0], cliTransientRetryDelayMs: 0,
    claudeFallbackHomes: homes.slice(1), claudeHomeCooldownMs: 1800000 };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FUTUREAIDE_|CLAUDE_|ANTHROPIC_|CODEX_|.*_PROXY$)/i.test(key)));
  Object.assign(env, { HOME: workspace, USERPROFILE: workspace, CLAUDE_CONFIG_DIR: homes[0] });
  const prepare = (directory, input = {}) => startClaudeTurn({ cli, workspace, config, message, directory,
    sessionId: randomUUID(), requestId: path.basename(directory), stagedControl: true,
    claudeHomesStatePath: statePath, ...input }, { env, spawnWorker: async () => ({}) });
  // Each foreground worker owns a CLI process and reads the persisted request.
  const execute = async directory => {
    await exec(process.execPath, [fixture, '--run-worker', directory, healthyProxy], { env, windowsHide: true, timeout: 60000 });
    return readClaudeTurn(directory);
  };
  const run = async (id, input = {}) => {
    const directory = path.join(workspace, id);
    await prepare(directory, input);
    return execute(directory);
  };
  const inputs = async () => {
    try {
      const log = await readFile(path.join(workspace, 'business-inputs.jsonl'), 'utf8');
      return log.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  };
  const probe = (options = {}) => probeClaudeCli({ config, env, claudeHomesStatePath: statePath,
    findCli: async () => cli, checkProxy: async url => ({ ok: url === healthyProxy }), ...options });
  return { homes, workspace, config, env, statePath, prepare, execute, run, inputs, probe };
}

async function transcript(home, id) {
  const directory = path.join(home, 'projects', 'fixture-project');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, id + '.jsonl'), '{}\n');
}

async function waitForBusinessInput(pool, requestId) {
  const deadline = Date.now() + 20000;
  do {
    if ((await pool.inputs()).some(input => input.requestId === requestId)) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('No CLI received business input ' + requestId);
}

test('quota after a read replays the exact prompt in a fresh session and persists the winning home', async t => {
  const pool = await setup(t, { tool: 'Read', stderr: "You've hit your limit" }, {});
  const [first, second] = pool.homes;
  const id = randomUUID();
  await transcript(first, id);
  const native = await pool.run('retry', { sessionId: id, resume: true });
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.equal(native.businessAccepted, true);
  const attempts = await pool.inputs();
  assert.deepEqual(attempts.map(a => [a.home, a.resumed, a.prompt, a.requestId]), [
    [first, true, message, 'retry'], [second, false, message, 'retry'],
  ]);
  assert.equal(attempts[0].sessionId, id);
  assert.notEqual(attempts[1].sessionId, id);
  assert.match(attempts[1].sessionId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  assert.equal(native.cliSessionId, attempts[1].sessionId);
  const state = await readJson(pool.statePath);
  assert.equal(state.activeHome, second);
  assert.equal(state.hasSwitched, true);
  assert.equal(state.sessionHomes[attempts[1].sessionId], second);
  const exhausted = state.exhaustedHomes[homeKey(first)];
  assert.equal(exhausted.cooldownUntil - exhausted.exhaustedAt, 1800000);
});

for (const [toolType, tool] of [
  ['tool_use', 'Bash'], ['tool_use', 'Write'], ['tool_use', 'mcp__service__publish'],
  ['mcp_tool_use', 'publish'], ['server_tool_use', 'code_execution'],
]) {
  test('quota after ' + toolType + ' does not replay ' + tool, async t => {
    const pool = await setup(t, { toolType, tool, error: 'out of extra usage' }, {});
    const native = await pool.run('side-effect');
    assert.equal(native.error?.code, 'insufficient_quota');
    assert.deepEqual((await pool.inputs()).map(item => item.home), [pool.homes[0]]);
  });
}

test('an assistant rate limit followed by a successful result completes on the original home', async t => {
  const pool = await setup(t, { assistantError: 'rate_limit_error' }, {});
  const native = await pool.run('internal-recovery');
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.deepEqual((await pool.inputs()).map(input => input.home), [pool.homes[0]]);
  assert.deepEqual((await readJson(pool.statePath)).exhaustedHomes, {});
});

test('an unconfigured CLI uses its implicit Home without setting CLAUDE_CONFIG_DIR', async t => {
  const pool = await setup(t, {});
  const defaultHome = path.join(pool.workspace, '.claude');
  await rename(pool.homes[0], defaultHome);
  delete pool.config.claudeFallbackHomes;
  delete pool.config.claudeConfigDir;
  delete pool.env.CLAUDE_CONFIG_DIR;
  const native = await pool.run('default');
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.equal(native.claudeConfigDir, resolveClaudeHome({ config: pool.config, env: pool.env }));
  assert.deepEqual((await pool.inputs()).map(input => [input.home, input.configDirEnv]), [[defaultHome, null]]);
});

test('preemption saves the resumable native session and its home together or clears both', async () => {
  const sessionId = randomUUID();
  const workspace = path.resolve('fixture-workspace');
  const first = path.join(workspace, 'first');
  const second = path.join(workspace, 'second');
  const record = { agentId: 'member', ownerId: 'owner', name: 'member', sessionId: 'logical-session',
    workspace, target: 'claude-cli', task: { taskId: 'task' } };
  for (const resumable of [true, false]) {
    let saved = { active: 'request', sessionId: randomUUID(), started: resumable, claudeConfigDir: first,
      requests: { request: { taskId: 'task', status: 'accepted' } } };
    const backend = createClaudeCliBackend(record, {
      load: () => record, requestDirectory: () => workspace, readNativeState: () => saved,
      writeNativeState: value => { saved = structuredClone(value); return true; },
      runner: {
        cancelClaudeTurn: async () => ({ ok: true, stopped: true }),
        readClaudeTurn: async () => ({ cliSessionId: resumable ? sessionId : null,
          sessionStarted: resumable, claudeConfigDir: second }),
      },
    });
    assert.equal((await backend.preemptTurn(record, { expectedRequestId: 'request' })).sessionResumable, resumable);
    assert.equal(saved.sessionId, resumable ? sessionId : undefined);
    assert.equal(saved.claudeConfigDir, resumable ? second : undefined);
    assert.equal(saved.started, resumable ? true : undefined);
  }
});

test('each exhausted home is tried once and the final error retains insufficient_quota', async t => {
  const pool = await setup(t, { error: 'Claude AI usage limit reached' }, { stderr: 'rate_limit_exceeded' });
  const native = await pool.run('exhausted');
  assert.equal(native.state, 'failed');
  assert.equal(native.error?.code, 'insufficient_quota');
  assert.deepEqual((await pool.inputs()).map(item => item.home), pool.homes);
  assert.deepEqual(Object.keys((await readJson(pool.statePath)).exhaustedHomes).sort(), pool.homes.map(homeKey).sort());
  await assert.rejects(pool.probe(), { code: 'insufficient_quota' });
});

test('cooldown errors reflect the current pool even when a former home exhausted its quota', async t => {
  const pool = await setup(t, {}, {});
  const [current, former] = pool.homes;
  delete pool.config.claudeFallbackHomes;
  pool.config.claudeHomes = [current];
  const now = Date.now();
  await writeJson(pool.statePath, { exhaustedHomes: {
    [former]: { code: 'insufficient_quota', exhaustedAt: now - 3000, cooldownUntil: now - 1000 },
    [current]: { code: 'proxy-unavailable', exhaustedAt: now, cooldownUntil: now + 60000 },
  } });
  await assert.rejects(pool.probe(), { code: 'proxy-unavailable' });
  const native = await pool.run('cooling');
  assert.equal(native.error?.code, 'proxy-unavailable');
  assert.equal(native.error?.notSent, true);
  assert.deepEqual(await pool.inputs(), []);
});

test('a later round selects the active home, replaces a foreign session and then resumes the owned session', async t => {
  const pool = await setup(t, {}, {});
  const [first, second] = pool.homes;
  const oldId = randomUUID();
  await transcript(first, oldId);
  await writeJson(pool.statePath, { activeHome: second, hasSwitched: true, exhaustedHomes: {},
    sessionHomes: { [oldId]: first } });
  let saved = { started: true, sessionId: oldId, claudeConfigDir: first };
  const record = { agentId: 'member', ownerId: 'owner', name: 'member', sessionId: 'logical-session',
    workspace: pool.workspace, target: 'claude-cli', created: true, task: { taskId: 'task' } };
  const backend = createClaudeCliBackend(record, {
    config: pool.config, requestDirectory: () => pool.workspace, load: () => record,
    readNativeState: () => saved, writeNativeState: value => { saved = structuredClone(value); return true; },
    readParentSubmissions: async () => ({ questions: [], reports: [] }), claudeReportConfig: () => ({
      mcpServers: { fac: { command: 'fixture' } } }),
    runner: { probeClaudeCli: pool.probe, startClaudeTurn: input => pool.prepare(input.directory, input), readClaudeTurn },
  });
  await backend.beginTask();
  for (const requestId of ['switch', 'continue']) {
    await backend.deliver({ requestId, message });
    const native = await pool.execute(path.join(pool.workspace, 'claude-cli', 'turns', requestId));
    assert.equal(native.state, 'ended', JSON.stringify(native.error));
    assert.equal((await backend.turn({ requestId })).completionReason.kind, 'completed');
    assert.equal(saved.sessionId, native.cliSessionId);
    assert.equal(saved.claudeConfigDir, second);
  }
  const [switched, continued] = await pool.inputs();
  assert.equal(switched.home, second);
  assert.equal(switched.resumed, false);
  assert.notEqual(switched.sessionId, oldId);
  assert.equal(continued.home, second);
  assert.equal(continued.resumed, true);
  assert.equal(continued.sessionId, switched.sessionId);
});

test('leaving a pool preserves recorded ownership even when the new home has a copied transcript', async t => {
  const pool = await setup(t, {}, {});
  const [first, second] = pool.homes;
  const { cliSessionId: sessionId } = await pool.run('pooled');
  assert.equal((await readJson(pool.statePath)).sessionHomes[sessionId], first);
  await transcript(second, sessionId);
  delete pool.config.claudeFallbackHomes;
  pool.config.claudeConfigDir = second;
  for (const [requestId, previousHome] of [['leave', first], ['legacy-leave', undefined]]) {
    const native = await pool.run(requestId, { sessionId, resume: true, previousHome });
    assert.equal(native.state, 'ended', JSON.stringify(native.error));
    assert.notEqual(native.cliSessionId, sessionId);
    const last = (await pool.inputs()).at(-1);
    assert.deepEqual([last.home, last.resumed, last.sessionId], [second, false, native.cliSessionId]);
  }
});

test('entering a pool consults native ownership before trusting a copied transcript', async t => {
  const pool = await setup(t, {}, {});
  const [first, second] = pool.homes;
  delete pool.config.claudeFallbackHomes;
  const prior = await pool.run('single');
  assert.equal(prior.claudeConfigDir, first);
  await transcript(second, prior.cliSessionId);
  pool.config.claudeHomes = [second];
  const native = await pool.run('enter', { sessionId: prior.cliSessionId, resume: true, previousHome: prior.claudeConfigDir });
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  const last = (await pool.inputs()).at(-1);
  assert.deepEqual([last.home, last.resumed, last.sessionId], [second, false, native.cliSessionId]);
  assert.notEqual(native.cliSessionId, prior.cliSessionId);
});

test('auth status rejects stale credentials, skips a signed-out home and sends only through the healthy one', async t => {
  const pool = await setup(t, { signedOut: true }, { signedOut: true }, {});
  await rm(path.join(pool.homes[1], '.credentials.json'));
  const probed = await pool.probe();
  assert.equal(probed.authReady, true);
  assert.equal(probed.home.claudeConfigDir, pool.homes[2]);
  const native = await pool.run('signed-in');
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.deepEqual((await pool.inputs()).map(item => item.home), [pool.homes[2]]);
});

test('macOS probes a backup Keychain sign-in without credentials files', async t => {
  const pool = await setup(t, { signedOut: true }, { keychainSignIn: true });
  for (const home of pool.homes) await rm(path.join(home, '.credentials.json'));
  const probed = await pool.probe({ platform: 'darwin' });
  assert.equal(probed.authReady, true);
  assert.equal(probed.home.claudeConfigDir, pool.homes[1]);
  for (const platform of ['linux', 'win32']) {
    await assert.rejects(pool.probe({ platform }), { code: 'claude-cli-auth-required' });
  }
});

test('a refused per-home proxy fails over before sending and the backup CLI receives its own proxy', async t => {
  const pool = await setup(t, {}, {});
  pool.config.claudeFallbackHomes = [{ home: pool.homes[0], proxy: 'http://127.0.0.1:18080' },
    { home: pool.homes[1], proxyPort: healthyProxyPort }];
  const probed = await pool.probe();
  assert.equal(probed.route.port, healthyProxyPort);
  const native = await pool.run('proxy');
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.deepEqual((await pool.inputs()).map(item => [item.home, item.proxy]), [[pool.homes[1], healthyProxy]]);
  assert.equal((await readJson(pool.statePath)).exhaustedHomes[homeKey(pool.homes[0])].code, 'proxy-unavailable');
});

test('success clears an expired mark but an older successful worker preserves a later worker’s quota mark', async t => {
  const pool = await setup(t, {}, {});
  const [first, second] = pool.homes;
  const past = Date.now() - 3600000;
  await writeJson(pool.statePath, { activeHome: first, sessionHomes: {}, exhaustedHomes: {
    [first]: { exhaustedAt: past, cooldownUntil: past + 1800000, code: 'insufficient_quota' },
  } });
  assert.equal((await pool.run('recovered')).state, 'ended');
  assert.equal((await readJson(pool.statePath)).exhaustedHomes[homeKey(first)], undefined);
  const scenario = path.join(first, 'fixture-scenario.json');
  await writeJson(scenario, { waitForRelease: true });
  const original = pool.run('older');
  let later;
  try {
    await waitForBusinessInput(pool, 'older');
    await writeJson(scenario, { error: 'rate_limit_exceeded' });
    later = await pool.run('newer');
    assert.equal(later.state, 'ended', JSON.stringify(later.error));
  } finally {
    await writeFile(path.join(pool.workspace, 'release-turn'), '');
    await original;
  }
  const earlier = await original;
  assert.equal(earlier.state, 'ended', JSON.stringify(earlier.error));
  const state = await readJson(pool.statePath);
  assert.equal(state.exhaustedHomes[homeKey(first)].code, 'insufficient_quota');
  assert.equal(state.sessionHomes[earlier.cliSessionId], first);
  assert.equal(state.sessionHomes[later.cliSessionId], second);
});

test('overloaded and successful text that quotes a usage error leave the business input on its original home', async t => {
  const pool = await setup(t, { error: 'overloaded_error: server is busy' }, {});
  const native = await pool.run('busy');
  assert.equal(native.state, 'failed');
  assert.notEqual(native.error?.code, 'insufficient_quota');
  assert.deepEqual((await pool.inputs()).map(item => item.home), Array(6).fill(pool.homes[0]));
  assert.deepEqual((await readJson(pool.statePath)).exhaustedHomes, {});

  const state = createClaudeTurnState({ sessionId: randomUUID() });
  applyClaudeLine(state, JSON.stringify({ type: 'system', subtype: 'init', session_id: state.sessionId, permissionMode: 'auto' }));
  applyClaudeLine(state, JSON.stringify({ type: 'assistant', error: 'rate_limit', message: { content: [] } }));
  applyClaudeLine(state, JSON.stringify({ type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'text', text: 'The manual mentions "out of extra usage".' }] } }));
  applyClaudeLine(state, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: "You've hit your limit" }));
  assert.equal(claudeTurnOutcome({ state, exitCode: 0 }).state, 'ended');
  assert.equal(claudeTurnOutcome({ state, exitCode: 1, stderrTail: 'Error flushing transcript: EIO' }).error?.code, 'claude-exit-nonzero');
  assert.equal(claudeTurnOutcome({ state, exitCode: 1, stderrTail: 'out of extra usage' }).error?.code, 'insufficient_quota');
});

test('raw output, structured assistant error and stderr on a non-zero exit preserve the quota code', () => {
  const samples = [
    ["Claude AI usage limit reached", ''],
    ['5-hour limit reached', ''], ['', 'Weekly limit reached'],
    [JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true,
      result: "You've reached your usage limit." }), ''],
    [JSON.stringify({ type: 'assistant', error: 'rate_limit_error', message: { content: [] } }), ''],
    [JSON.stringify({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'Try again later.' }] } }), ''],
    ['', 'insufficient_quota'],
  ];
  for (const [line, stderrTail] of samples) {
    const state = createClaudeTurnState({ sessionId: randomUUID() });
    if (line) applyClaudeLine(state, line);
    assert.equal(claudeTurnOutcome({ state, exitCode: 1, stderrTail }).error?.code, 'insufficient_quota');
  }
});

test('a rejected rate limit event classifies a failed turn while status updates and successful turns stay usable', () => {
  const state = createClaudeTurnState({ sessionId: randomUUID() });
  const status = value => applyClaudeLine(state, JSON.stringify({ type: 'rate_limit_event',
    rate_limit_info: { status: value, rateLimitType: 'five_hour' } }));
  status('rejected');
  assert.equal(claudeTurnOutcome({ state, exitCode: 1 }).error?.code, 'insufficient_quota');
  applyClaudeLine(state, JSON.stringify({ type: 'system', subtype: 'init', session_id: state.sessionId, permissionMode: 'auto' }));
  applyClaudeLine(state, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.' }));
  assert.equal(claudeTurnOutcome({ state, exitCode: 0 }).state, 'ended');
  for (const value of ['allowed_warning', 'allowed']) {
    status(value);
    assert.equal(claudeTurnOutcome({ state, exitCode: 1 }).error?.code, 'claude-exit-nonzero');
  }
});

test('a confirmed cancellation prevents quota replay', async t => {
  const pool = await setup(t, { waitForRelease: true, error: 'hit your limit' }, {});
  const directory = path.join(pool.workspace, 'cancelled');
  await pool.prepare(directory);
  const work = pool.execute(directory);
  try {
    await waitForBusinessInput(pool, 'cancelled');
    await writeJson(path.join(directory, CLAUDE_TURN_FILES.cancel), { requestId: 'cancelled', stopped: true });
  } finally {
    await writeFile(path.join(pool.workspace, 'release-turn'), '');
    await work;
  }
  assert.equal((await readClaudeTurn(directory)).state, 'cancelled');
  assert.deepEqual((await pool.inputs()).map(item => item.home), [pool.homes[0]]);
});

test('an authorized compact switch consumes its grant once across the quota retry', async t => {
  const pool = await setup(t, { error: 'out of extra usage' }, {});
  const rosterPath = path.join(pool.workspace, 'roster.sqlite');
  const record = { agentId: 'member', name: 'member', ownerId: 'owner', target: 'claude-cli',
    workspace: pool.workspace, sessionId: randomUUID(), state: 'running', task: {
      taskId: 'task', state: 'running', dispatches: [{ requestId: 'old', accepted: true }] } };
  const store = new RosterStore(rosterPath);
  try {
    store.insert(record);
    assert.equal(store.queueCompactSwitch(store.get(record.agentId), 'old', { compactSwitchFrom: 'old',
      compactSwitchTicket: 'fixture-ticket', requestId: 'next', state: 'queued' }), true);
  } finally { store.close(); }
  const native = await pool.run('next', { compactSwitchFrom: 'old', callerEnv: {
    FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: rosterPath, FUTUREAIDE_PARENT_AGENT_ID: record.agentId,
    FUTUREAIDE_PARENT_TASK_ID: record.task.taskId, FUTUREAIDE_PARENT_REQUEST_ID: 'next',
    FUTUREAIDE_SESSION_ID: record.sessionId, FUTUREAIDE_MANAGED_TARGET: record.target,
  } });
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.deepEqual((await pool.inputs()).map(item => item.home), pool.homes);
  const reopened = new RosterStore(rosterPath);
  try { assert.equal(reopened.get(record.agentId).task.compactSwitchGrantedRun, 'next'); }
  finally { reopened.close(); }
});

test('a revoked OAuth token reported after turn launch fails over to the next subscribed Home', async t => {
  const pool = await setup(t, {
    assistantError: 'authentication_failed',
    error: 'Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.',
  }, {});
  const native = await pool.run('revoked-auth');
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.deepEqual((await pool.inputs()).map(item => item.home), pool.homes);
});

test('an emptied credentials shell file is skipped by claudeHomePool and 5-hour limit phrasing normalizes to insufficient_quota', async t => {
  const pool = await setup(t, {}, {});
  await writeJson(path.join(pool.homes[0], '.credentials.json'), {
    claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: null },
  });
  const native = await pool.run('empty-shell');
  assert.equal(native.state, 'ended', JSON.stringify(native.error));
  assert.deepEqual((await pool.inputs()).map(item => item.home), [pool.homes[1]]);

  const state = createClaudeTurnState({ sessionId: randomUUID() });
  applyClaudeLine(state, JSON.stringify({
    type: 'result', subtype: 'success', is_error: true,
    result: "You've hit your 5-hour limit · resets 4:30pm (America/New_York)",
  }));
  assert.equal(claudeTurnOutcome({ state, exitCode: 1 }).error?.code, 'insufficient_quota');
});
