import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { writeSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveCliTransientConfig, loadConfig } from '../src/config.mjs';
import { classifyCliFailure, isTransientCliFailure, TRANSIENT_RESUME_PROMPT } from '../src/cli-transient-retry.mjs';
import { AGY_TURN_FILES, readAgyTurn, startAgyTurn } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { CLAUDE_TURN_FILES, readClaudeTurn, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { CODEX_TURN_FILES, readCodexTurn, startCodexTurn } from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { homeKey } from '../src/claude-homes.mjs';

const targets = [
  ['claude-cli', startClaudeTurn, runClaudeTurn, CLAUDE_TURN_FILES],
  ['codex-cli', startCodexTurn, runCodexTurn, CODEX_TURN_FILES],
  ['agy-cli', startAgyTurn, runAgyTurn, AGY_TURN_FILES],
];
const turnReaders = { 'agy-cli': readAgyTurn, 'claude-cli': readClaudeTurn, 'codex-cli': readCodexTurn };
const transient = { code: 'temporary_failure', statusCode: 503, message: 'Try later.' };
const genericFailures = {
  'agy-cli': { event: 'result', status: 'FAILED', is_error: true },
  'claude-cli': { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Execution failed'] },
  'codex-cli': { type: 'turn.failed', error: { message: 'Turn failed' } },
};
const specificError = { code: 'fixture_rejected', message: 'Rejected by fixture' };
const message = 'Inspect the fixture.';
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(FUTUREAIDE_.*|PROXY|.*_PROXY|PROXY_.*)$/i.test(key)));

test('transient classification uses upstream, transport, and HTTP evidence', () => {
  for (const status of [429, 500, 502, 503, 504, ...Array.from({ length: 10 }, (_, i) => 520 + i)]) {
    assert.equal(isTransientCliFailure({ status }), true, status);
    assert.equal(isTransientCliFailure('HTTP ' + status), true, status);
  }
  for (const detail of ['overloaded', 'overloaded_error', 'model_overloaded', 'server_error', 'service_unavailable',
    'bad_gateway', 'gateway_timeout', 'temporarily_unavailable', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED',
    'EPIPE', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'ERR_STREAM_PREMATURE_CLOSE',
    'fetch failed', 'socket hang up', 'stream disconnected', 'unexpected eof', 'tls handshake timeout',
    '429 Too Many Requests', 'exceeded retry limit']) assert.equal(isTransientCliFailure(detail), true, detail);
  assert.equal(isTransientCliFailure(new Error('transport', { cause: { code: 'EPIPE' } })), true);
  for (const detail of ['127.0.0.1:503', 'http://status:503', '403 tokens', 'processed 502 tokens', 'configured port 520', { port: 504 },
    { output_tokens: 500 }, 'HTTP 404', 'HTTP 501', 'HTTP 530', 'HTTP 400']) {
    assert.equal(isTransientCliFailure(detail), false);
  }
  assert.equal(isTransientCliFailure('HTTP 503 after 401 tokens'), true);
  for (const detail of ['insufficient_quota', 'usage_limit_reached', '5-hour limit', 'weekly limit', 'out of credits',
    'billing_hard_limit_reached']) assert.equal(classifyCliFailure('HTTP 429 ' + detail), 'quota');
  for (const detail of ['HTTP 401', 'HTTP 403', 'not logged in', 'claude-cli-auth-required', 'codex-cli-auth-unsupported']) {
    assert.equal(classifyCliFailure(detail, 'fetch failed'), 'auth');
  }
  for (const detail of ['invalid configuration', 'permission denied', 'unknown option', 'MCP handshake failed',
    'codex-cli-spawn-failed', 'cross-provider error -32600']) {
    assert.equal(classifyCliFailure(detail, 'HTTP 503'), 'deterministic');
  }
});

test('the JSON config, profiles, environment and injected retry settings resolve independently', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-retry-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.json');
  await writeFile(file, JSON.stringify({ cliTransientRetries: 0, cliTransientRetryDelayMs: 24 }));
  await mkdir(path.join(directory, 'profiles'));
  await writeFile(path.join(directory, 'profiles', 'test.json'), JSON.stringify({ workspace: directory, cliTransientRetries: 20 }));
  const base = await loadConfig(file);
  const profile = await loadConfig(file, 'test');
  assert.equal(base.cliTransientRetries, 0);
  assert.equal(profile.cliTransientRetries, 20);
  assert.equal(profile.cliTransientRetryDelayMs, 24);
  assert.deepEqual(resolveCliTransientConfig(profile, { FUTUREAIDE_CLI_TRANSIENT_RETRIES: '2',
    FUTUREAIDE_CLI_TRANSIENT_RETRY_DELAY_MS: '0' }), { cliTransientRetries: 2, cliTransientRetryDelayMs: 0 });
  assert.throws(() => resolveCliTransientConfig({ cliTransientRetries: 21 }, {}), /cliTransientRetries/);
  assert.throws(() => resolveCliTransientConfig({}, { FUTUREAIDE_CLI_TRANSIENT_RETRY_DELAY_MS: '-1' }), /RETRY_DELAY_MS/);
  assert.equal(resolveCliTransientConfig({}, {}, { transientRetries: 0 }).cliTransientRetries, 0);
});

async function fixture(t, [target, start, run, files], steps, { resume = false, roster = false,
  transientRetries, transientRetryDelayMs, stopDuringWait = false, receiveDuringWait = false, cageOk = true,
  staged = false, homePool = false } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-transient-'));
  let store;
  t.after(async () => {
    store?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const home = path.join(directory, 'home');
  const project = path.join(home, target === 'claude-cli' ? 'projects' : 'sessions', 'fixture');
  await mkdir(project, { recursive: true });
  const sessionId = randomUUID();
  const nativeId = target === 'claude-cli' ? sessionId : randomUUID();
  const nativeFile = id => path.join(project, target === 'claude-cli' ? id + '.jsonl'
    : 'rollout-2026-01-01T00-00-00-' + id + '.jsonl');
  if (resume && target !== 'agy-cli') await writeFile(nativeFile(nativeId), '{}\n');

  const env = { ...cleanEnv, HOME: directory, USERPROFILE: directory, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home };
  const requestId = randomUUID();
  const ownerId = 'fixture-owner';
  const agentId = 'fixture-agent';
  const taskId = 'fixture-task';
  store = roster ? new RosterStore(path.join(directory, 'roster.sqlite')) : null;
  const callerEnv = store ? { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: store.location, FUTUREAIDE_CALLER_OWNER_ID: ownerId,
    FUTUREAIDE_PARENT_AGENT_ID: agentId, FUTUREAIDE_PARENT_TASK_ID: taskId, FUTUREAIDE_PARENT_REQUEST_ID: requestId,
    FUTUREAIDE_SESSION_ID: sessionId } : undefined;
  store?.insert({ agentId, ownerId, sessionId, name: 'fixture', target, workspace: directory, state: 'running',
    task: { taskId, dispatches: [{ requestId }] } });
  const alternate = path.join(directory, 'alternate');
  const statePath = path.join(directory, 'homes-state.json');
  const config = { cliRoutes: { [target]: 'direct' } };
  let cli = 'fixture';
  if (homePool) {
    Object.assign(config, { claudeConfigDir: home, claudeFallbackHomes: [alternate] });
    for (const entry of [home, alternate]) {
      await mkdir(entry, { recursive: true });
      await writeFile(path.join(entry, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture' } }));
    }
    cli = { command: process.execPath, prefixArgs: ['--eval', 'console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }))'] };
  }
  await start({ cli, workspace: directory, directory, config, claudeHomesStatePath: statePath,
    message, sessionId, agentId, taskId, requestId, callerEnv, resume, stagedControl: staged,
    ...(resume && { resumeThreadId: nativeId, conversationId: nativeId }) }, { env, spawnWorker: async () => ({}) });
  const original = await readJson(path.join(directory, files.turn));
  assert.equal(original.callbackSessionId, sessionId);
  const launches = [];
  const sleeps = [];
  const heartbeats = [];
  const cleanup = [];
  const atCleanup = [];
  let clock = performance.now();
  if (steps.some(step => step.hang)) t.mock.method(performance, 'now', () => clock);
  let child;
  const running = run({ directory, env, transientRetries, transientRetryDelayMs,
    killTree: async () => child.emit('exit', 1),
    killCage: async () => {
      cleanup.push(launches.length);
      atCleanup.push(await readJson(path.join(directory, files.state)));
      if (cageOk && steps[launches.length - 1]?.hang) child.emit('exit', 1);
      return { ok: cageOk };
    },
    sleep: async ms => {
      clock += ms;
      const state = await readJson(path.join(directory, files.state));
      if (state.phase !== 'retrying') return;
      assert.equal(state.state, 'running');
      assert.equal(state.pid, null);
      assert.notEqual(state.heartbeatAt, null);
      sleeps.push(ms);
      heartbeats.push(state.heartbeatAt);
      if (stopDuringWait && sleeps.length === 2) {
        await delay(5);
        await writeFile(path.join(directory, files.cancel), JSON.stringify({ requestId, stopped: null }));
      }
      if (receiveDuringWait && sleeps.length === 1) {
        await delay(5);
        store.enqueueSubmission({ id: 'fixture-receipt', kind: 'report', final: true,
          ownerId, agentId, taskId, callbackRequest: receiveDuringWait === 'stale' ? 'stale-request' : requestId, message: 'completed' });
      }
    },
    spawn(command, args, { stdio, env: childEnv }) {
      child = new EventEmitter();
      child.pid = 1_234_567;
      const step = steps[launches.length] ?? steps.at(-1);
      const thisSession = target === 'claude-cli' ? args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
        : step.id ?? (resume || step.tool || step.save ? nativeId : randomUUID());
      const prompt = staged ? undefined : target === 'agy-cli' ? args[args.indexOf('-p') + 1] : readFileSync(stdio[0], 'utf8');
      if (step.save && target !== 'agy-cli') writeFileSync(nativeFile(thisSession), '{}\n');
      const launch = { args, prompt, thisSession, childEnv };
      launches.push(launch);
      const emit = value => writeSync(stdio[1], JSON.stringify(value) + '\n');
      if (!step.noId) {
        if (target === 'agy-cli') emit({ event: 'init', conversation_id: thisSession });
        else if (target === 'codex-cli') emit({ type: 'thread.started', thread_id: thisSession });
        else emit({ type: 'system', subtype: 'init', session_id: thisSession, permissionMode: 'auto' });
      }
      const deliver = () => {
        if (step.tool) {
          if (target === 'agy-cli') emit(step.tool === 'Bash' ? { event: 'step_update', step_update: { command: 'fixture', step_index: 1 } }
            : { event: 'tool_call', tool: { name: step.tool } });
          else if (target === 'codex-cli') emit({ type: 'item.started', item: { type: 'mcp_tool_call', id: 'tool', tool: step.tool } });
          else emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool', name: step.tool }] } });
        }
        for (const frame of step.frames ?? []) emit(frame);
        const fail = step.error || step.stderr || step.terminal?.is_error || step.terminal?.type === 'turn.failed';
        if (step.stderr) writeSync(stdio[2], step.stderr + '\n');
        if (step.terminal) emit(step.terminal);
        else if (!step.stderr && target === 'agy-cli') emit(fail ? { event: 'error', error: step.error }
          : { event: 'result', status: 'SUCCESS', response: 'done' });
        else if (!step.stderr && target === 'codex-cli') emit(fail ? { type: 'turn.failed', error: step.error }
          : { type: 'turn.completed' });
        else if (!step.stderr) emit(fail ? { type: 'result', subtype: 'error_during_execution', is_error: true, error: step.error, session_id: thisSession }
          : { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: thisSession });
        if (!step.hang) setImmediate(() => child.emit('exit', fail ? 1 : 0));
      };
      if (staged) {
        assert.equal(stdio[0], 'pipe');
        assert.ok(args.includes('--replay-user-messages'));
        launch.controls = [];
        child.stdin = new EventEmitter();
        child.stdin.write = data => {
          const frame = JSON.parse(data);
          const subtype = frame.request.subtype;
          launch.controls.push(subtype);
          const settings = { initialize: {}, list_models: { models: [{ resolvedModel: 'fixture-model', supportedEffortLevels: ['high'] }] },
            get_settings: { applied: { model: 'fixture-model', effort: 'high' } } };
          emit({ type: 'control_response', response: { request_id: frame.request_id,
            ...(step.handshakeError && subtype === 'initialize' ? { subtype: 'error', error: step.handshakeError }
              : { subtype: 'success', response: settings[subtype] }) } });
        };
        child.stdin.end = data => {
          const frame = JSON.parse(data);
          assert.equal(frame.type, 'user');
          launch.prompt = frame.message.content;
          launch.inputUuid = frame.uuid;
          assert.equal(frame.session_id, thisSession);
          if (!step.noReplay) emit(frame);
          deliver();
        };
        child.stdin.destroy = () => {};
      } else deliver();
      return child;
    },
  });
  const result = await running.then(outcome => ({ outcome }), error => ({ workerError: error }));
  const state = await readJson(path.join(directory, files.state));
  const reference = () => turnReaders[target](directory);
  return { state, reference, directory, statePath, home, alternate, requestId, atCleanup, ...result, turn: await readJson(path.join(directory, files.turn)),
    stdout: await readFile(path.join(directory, files.stdout), 'utf8'), stderr: await readFile(path.join(directory, files.stderr), 'utf8'),
    launches, sleeps, heartbeats, cleanup, original, nativeId };
}

for (const target of targets) {
  const [name] = target;
  test(name + ' caps at six attempts with a fresh session and the original prompt', async t => {
    const f = await fixture(t, target, [{ error: transient }]);
    assert.equal(f.state.state, 'failed');
    assert.equal(f.state.retryCount, 5);
    assert.equal(f.launches.length, 6);
    assert.deepEqual(f.cleanup, [1, 2, 3, 4, 5, 6]);
    assert.equal(f.sleeps.reduce((a, b) => a + b, 0), 50000);
    assert.ok(f.launches.every(call => call.prompt === f.original.prompt || call.prompt === message));
    assert.equal(new Set(f.launches.map(call => call.thisSession)).size, 6);
    assert.equal(f.turn.callbackSessionId, f.original.callbackSessionId);
    assert.equal((f.stdout.match(/temporary_failure/g) ?? []).length, 1);
  });
  test(name + ' retries an initial native resume with its ID and original prompt', async t => {
    const f = await fixture(t, target, [{ error: transient }, {}], { resume: true, transientRetryDelayMs: 0 });
    assert.equal(f.state.state, 'ended');
    assert.equal(f.launches.length, 2);
    assert.ok(f.launches.every(call => call.args.includes(f.nativeId)));
    assert.equal(f.launches[1].prompt, f.launches[0].prompt);
  });
  test(name + ' keeps the same native session and short prompt after a tool and subsequent stream failure', async t => {
    const f = await fixture(t, target, [{ tool: 'Bash', error: transient, save: true },
      { noId: true, stderr: 'socket hang up' }, {}], { transientRetryDelayMs: 0 });
    assert.equal(f.state.state, 'ended');
    assert.equal(f.launches.length, 3);
    for (const call of f.launches.slice(1)) {
      assert.ok(call.args.includes(f.launches[0].thisSession));
      assert.equal(call.prompt, TRANSIENT_RESUME_PROMPT);
    }
    assert.equal(f.stderr, '');
    assert.ok(f.state.toolCalls?.length || f.state.messages.some(item => item.tools?.length));
  });
  test(name + ' stops after missing session evidence, a callback, or a deterministic error', async t => {
    for (const step of [{ tool: 'Bash', noId: true, error: transient },
      { tool: 'mcp__fac__FAC_ask', save: true, error: transient },
      { tool: 'FAC_report', save: true, error: transient },
      { stderr: 'MCP handshake failed: HTTP 503' }, { stderr: 'cross-provider error -32600: fetch failed' }]) {
      const f = await fixture(t, target, [step], { transientRetryDelayMs: 0 });
      assert.equal(f.launches.length, 1);
      assert.equal(f.state.state, 'failed');
    }
    const disabled = await fixture(t, target, [{ error: transient }], { transientRetries: 0 });
    assert.equal(disabled.launches.length, 1);
  });
  test(name + ' heartbeats while waiting and honours cancellation before launching again', async t => {
    const f = await fixture(t, target, [{ error: transient }], { stopDuringWait: true });
    assert.equal(f.state.state, 'cancelled');
    assert.equal(f.launches.length, 1);
    assert.equal(f.heartbeats.length, 2);
    assert.ok(f.sleeps.every(ms => ms <= 250));
    assert.equal(f.state.endedAt, f.state.updatedAt);
    assert.ok(f.state.endedAt > f.heartbeats.at(-1));
  });
  test(name + ' accepts a final receipt arriving during the retry wait', async t => {
    const f = await fixture(t, target, [{ error: transient }], { roster: true, receiveDuringWait: true });
    assert.equal(f.state.state, 'ended');
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.sleeps, [250]);
    assert.equal(f.state.endedAt, f.state.updatedAt);
    assert.ok(f.state.endedAt > f.heartbeats[0]);
  });
}

test('Codex shares the transient budget across an immediate quota or auth Home switch', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-retry-pool-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const homes = [path.join(directory, 'first'), path.join(directory, 'second')];
  const statePath = path.join(directory, 'homes.json');
  for (const home of homes) {
    await mkdir(home);
    await writeFile(path.join(home, 'auth.json'), '{}');
  }
  const env = { ...cleanEnv, HOME: directory, USERPROFILE: directory, CODEX_HOME: homes[0] };
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const worker = new URL('../src/codex-cli-worker.mjs', import.meta.url).href;
  const program = `
    import { EventEmitter } from 'node:events';
    import { writeSync } from 'node:fs';
    import { runDetachedCodexTurn } from ${JSON.stringify(runner)};
    import { runCodexTurn } from ${JSON.stringify(worker)};
    let calls = 0;
    await runDetachedCodexTurn(process.argv[1], options => runCodexTurn({
      ...options, killCage: async cage => options.killCage({ ...cage, pids: [] }),
      spawn(_command, _args, { env, stdio }) {
        console.log(JSON.stringify(env.CODEX_HOME));
        const child = new EventEmitter();
        const frames = ++calls === 2 ? JSON.parse(process.argv[2])
          : [{ type: 'turn.failed', error: { status: 503, message: 'Temporary failure.' } }];
        for (const frame of frames) writeSync(stdio[1], JSON.stringify(frame) + '\\n');
        if (calls === 2 && process.argv[3]) writeSync(stdio[2], process.argv[3] + '\\n');
        setImmediate(() => child.emit('exit', 1));
        return child;
      },
    }));
  `;
  const cases = [
    { quota: true, error: { code: 'insufficient_quota', message: 'Account failed.' } },
    { error: { code: 403, message: 'Account failed.' }, stderr: 'socket hang up' },
    { quota: true, preceding: { type: 'usage_limit_reached', message: 'You hit your 5-hour limit' } },
    { preceding: { code: 'codex-cli-auth-required', message: 'Not logged in' } },
    { quota: true, stderr: "You've hit your usage limit" },
    { stderr: 'HTTP 401 Unauthorized' },
  ];
  for (const [index, { quota, error, preceding, stderr }] of cases.entries()) {
    const turn = path.join(directory, 'turn-' + index);
    const frames = [...(preceding ? [{ type: 'error', error: preceding }] : []),
      error ? { type: 'turn.failed', error } : genericFailures['codex-cli']];
    await writeFile(statePath, JSON.stringify({ activeHome: homes[0], exhaustedHomes: {}, threadHomes: {} }));
    await startCodexTurn({
      cli: 'fixture', directory: turn, workspace: directory, message, codexHomesStatePath: statePath,
      config: { cliRoutes: { 'codex-cli': 'direct' }, codexFallbackHomes: [homes[1]], cliTransientRetryDelayMs: 0,
        cliTransientRetries: 2 },
    }, { env, spawnWorker: async () => ({}) });
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--input-type=module', '--eval', program, turn, JSON.stringify(frames), stderr ?? ''],
      { env, windowsHide: true, timeout: 25000 });
    const calls = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls, [homes[0], homes[0], homes[1], homes[1]]);
    const state = await readJson(path.join(turn, CODEX_TURN_FILES.state));
    assert.equal(state.state, 'failed');
    assert.equal(state.retryCount, 2);
    const pool = await readJson(statePath);
    assert.deepEqual(Object.keys(pool.exhaustedHomes), quota ? [homes[0]] : []);
    assert.equal(pool.activeHome, homes[1]);
  }
});

test('permanent statuses and codes win over transient diagnostics', () => {
  for (const status of [400, 404, 405, 409, 413, 415, 422, 499]) {
    assert.equal(classifyCliFailure({ response: { status } }, 'fetch failed'), 'deterministic');
    assert.equal(classifyCliFailure('HTTP ' + status, 'stream disconnected'), 'deterministic');
  }
  for (const detail of ['context_length_exceeded', 'INVALID_ARGUMENT', 'content_policy_violation',
    'content_filter', 'modelProviderNotConfigured', "Cannot change this thread's model provider"]) {
    assert.equal(classifyCliFailure(detail, 'HTTP 503'), 'deterministic');
  }
  assert.equal(classifyCliFailure({ response: 'HTTP 401 HTTP 503 insufficient_quota' }), undefined);
  assert.equal(classifyCliFailure({ response: { status: 503 } }), 'transient');
});

const reconnect = {
  'codex-cli': { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' },
  'claude-cli': { type: 'assistant', error: 'overloaded_error', message: { content: [] } },
  'agy-cli': { event: 'error', error: { status: 503, message: 'Reconnecting' } },
};

const handshake = 'MCP server futureaide_report handshake failed';
const failedEvidence = {
  'agy-cli': [
    ['insufficient_quota', { frames: [{ event: 'error', error: { code: 'RESOURCE_EXHAUSTED' } }] }],
    ['agy-cli-auth-required', { frames: [{ event: 'error', error: { code: 'UNAUTHENTICATED' } }] }],
    ['agy-cli-callback-handshake-failed', { frames: [{ event: 'error', error: handshake }] }],
    ['insufficient_quota', { stderr: 'insufficient_quota' }],
    ['agy-cli-auth-required', { stderr: 'UNAUTHENTICATED' }],
    ['agy-cli-callback-handshake-failed', { stderr: handshake }],
  ],
  'claude-cli': [
    ['insufficient_quota', { frames: [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }] }],
    ['insufficient_quota', { frames: [{ type: 'assistant', error: 'rate_limit' }] }],
    ['claude-cli-auth-required', { frames: [{ type: 'assistant', error: 'authentication_failed' }] }],
    ['insufficient_quota', { stderr: "You've hit your limit" }],
    ['claude-cli-auth-required', { stderr: 'OAuth token has expired' }],
  ],
  'codex-cli': [
    ['insufficient_quota', { frames: [{ type: 'error', error: { type: 'usage_limit_reached', message: 'You hit your 5-hour limit' } }] }],
    ['insufficient_quota', { frames: [{ type: 'error', error: { code: 'rate_limit_exceeded' } }] }],
    ['codex-cli-auth-required', { frames: [{ type: 'error', error: { code: 'codex-cli-auth-required', message: 'Not logged in' } }] }],
    ['insufficient_quota', { stderr: "You've hit your usage limit" }],
    ['codex-cli-auth-required', { stderr: 'HTTP 401 Unauthorized' }],
  ],
};

for (const target of targets) {
  const [name, start, , files] = target;
  const failure = error => name === 'codex-cli' ? { type: 'turn.failed', error }
    : name === 'agy-cli' ? { event: 'result', status: 'FAILED', is_error: true, error }
      : { type: 'result', subtype: 'error_during_execution', is_error: true, error };

  test(name + ' publishes a live protocol success before attempting cage cleanup', async t => {
    for (const cageOk of [false, true]) {
      const f = await fixture(t, target, [{ hang: true }], { cageOk });
      assert.equal(f.launches.length, 1);
      assert.equal(f.cleanup.length, cageOk ? 1 : 3);
      assert.ok(f.atCleanup.every(state => state.state === 'ended' && state.phase === 'exited' && state.exitCode === null));
      const recorded = await f.reference();
      assert.equal(recorded.state, 'ended');
      assert.equal(f.state.exitCode, null);
      if (cageOk) assert.deepEqual(f.outcome, { state: 'ended', exitCode: null });
      else assert.match(f.workerError?.message ?? '', /cleanup could not be confirmed/);
    }
  });

  test(name + ' only retries a live failed attempt after cage cleanup is confirmed', async t => {
    for (const cageOk of [false, true]) {
      const f = await fixture(t, target, [{ terminal: failure(transient), hang: true }, {}],
        { cageOk, transientRetryDelayMs: 0 });
      assert.deepEqual(f.cleanup, cageOk ? [1, 2] : [1, 1, 1]);
      assert.ok(f.atCleanup.filter((_, index) => !cageOk || index === 0).every(state => state.state === 'running'));
      assert.equal(f.launches.length, cageOk ? 2 : 1);
      assert.equal(f.state.retryCount ?? 0, cageOk ? 1 : 0);
      if (cageOk) assert.equal(f.state.state, 'ended');
      else if (name === 'agy-cli') {
        assert.equal(f.state.phase, 'cleanup-pending');
        assert.equal(f.workerError?.code, 'agy-cage-unverified');
      } else if (name === 'claude-cli') {
        assert.equal(f.state.state, 'running');
        assert.equal(f.state.warnings.at(-1).code, 'claude-cli-stop-unconfirmed');
      } else assert.equal(f.state.state, 'failed');
    }
  });

  test(name + ' uses the terminal failure ahead of reconnect and stderr diagnostics', async t => {
    for (const error of [{ status: 400, message: 'Bad Request' },
      { code: 'context_length_exceeded', message: 'Input exceeds max tokens' },
      "Cannot change this thread's model provider", specificError, 'Rejected by fixture']) {
      const f = await fixture(t, target, [{ frames: [reconnect[name]], stderr: 'socket hang up', terminal: failure(error) }],
        { transientRetryDelayMs: 0 });
      assert.equal(f.launches.length, 1);
      assert.equal(f.state.state, 'failed');
      assert.equal(Boolean(f.state.transientFailure), false);
      const expected = error === specificError || error === 'Rejected by fixture' ? undefined : 'deterministic';
      assert.equal(f.state.terminalFailureKind, expected);
      assert.match(f.state.error.code, /turn-failed$/);
    }
  });

  test(name + ' preserves account and callback evidence under generic and unclassified terminal failures', async t => {
    for (const [code, step] of failedEvidence[name]) {
      for (const terminal of [genericFailures[name], failure(specificError)]) {
        const f = await fixture(t, target, [{ ...step, terminal, frames: [reconnect[name], ...(step.frames ?? [])] }],
          { transientRetryDelayMs: 0 });
        assert.equal(f.launches.length, 1);
        assert.equal(f.state.terminalFailureKind, undefined);
        if (name === 'codex-cli' && code === 'codex-cli-auth-required') {
          assert.equal(f.state.failureAuth, true);
          assert.equal(f.state.error.code, 'codex-cli-turn-failed');
        } else {
          assert.equal(f.state.error.code, code);
        }
      }
    }
  });

  test(name + ' uses a known terminal classification over preceding failure evidence', async t => {
    const [, quotaEvent] = failedEvidence[name][0];
    const f = await fixture(t, target, [{ ...quotaEvent, stderr: 'insufficient_quota',
      terminal: failure({ status: 400, message: 'Bad Request' }) }], { transientRetryDelayMs: 0 });
    assert.equal(f.launches.length, 1);
    assert.equal(f.state.terminalFailureKind, 'deterministic');
    assert.match(f.state.error.code, /turn-failed$/);
  });

  test(name + ' retries HTTP 503 from events or stderr under a generic terminal failure', async t => {
    const error = { status: 503 };
    const event = name === 'codex-cli' ? { type: 'error', error }
      : name === 'agy-cli' ? { event: 'error', error } : { type: 'assistant', error };
    const terminal = genericFailures[name];
    for (const step of [{ frames: [event] }, { stderr: 'HTTP 503' }]) {
      const failed = await fixture(t, target, [{ ...step, terminal }], { transientRetries: 0 });
      assert.equal(failed.state.terminalFailureKind, undefined);
      assert.equal(failed.launches.length, 1);
      const retried = await fixture(t, target, [{ ...step, terminal }, {}], { transientRetryDelayMs: 0 });
      assert.equal(retried.launches.length, 2);
      assert.equal(retried.state.retryCount, 1);
      assert.equal(retried.state.state, 'ended');
    }
  });

  test(name + ' rejects invalid retry config as terminal before sending', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'fa-retry-invalid-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'turn');
    await assert.rejects(start({ cli: 'fixture', directory, workspace: root, message, sessionId: randomUUID(),
      config: { cliRoutes: { [name]: 'direct' } }, transientRetries: -1 }, {
      env: { ...cleanEnv, FUTUREAIDE_CLI_TRANSIENT_RETRIES: '5' },
      spawnWorker: () => assert.fail('A turn with invalid config spawned a worker'),
    }), { code: 'invalid-transient-retry-config', terminal: true, notSent: true, message: /^cliTransientRetries / });
    await assert.rejects(readFile(path.join(directory, files.turn)), { code: 'ENOENT' });
  });

  if (name !== 'claude-cli') test(name + ' preserves the worker claim and retry fields after spawn', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'fa-retry-claim-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, files.turn);
    const advanced = { workerPid: 12345, retryCount: 2, resume: true, resumeOnly: true,
      [name === 'codex-cli' ? 'threadId' : 'conversationId']: randomUUID() };
    await start({ cli: 'fixture', directory, workspace: directory, message, sessionId: randomUUID(),
      config: { cliRoutes: { [name]: 'direct' } } }, { env: cleanEnv, spawnWorker: async () => {
      const turn = await readJson(file);
      await writeFile(file, JSON.stringify({ ...turn, ...advanced }));
      return { pid: 54321 };
    } });
    const turn = await readJson(file);
    for (const [key, expected] of Object.entries(advanced)) assert.equal(turn[key], expected, key);
  });
}

test('null inputs and blank environment entries fall back to configured retry settings', () => {
  assert.deepEqual(resolveCliTransientConfig(null, null), { cliTransientRetries: 5, cliTransientRetryDelayMs: 10_000 });
  assert.deepEqual(resolveCliTransientConfig({ cliTransientRetries: 0, cliTransientRetryDelayMs: 12 }, {
    FUTUREAIDE_CLI_TRANSIENT_RETRIES: '', FUTUREAIDE_CLI_TRANSIENT_RETRY_DELAY_MS: '   ',
  }), { cliTransientRetries: 0, cliTransientRetryDelayMs: 12 });
  assert.throws(() => resolveCliTransientConfig(null, { FUTUREAIDE_CLI_TRANSIENT_RETRIES: 'junk' }),
    { code: 'invalid-transient-retry-config', terminal: true, notSent: true, message: /^FUTUREAIDE_CLI_TRANSIENT_RETRIES / });
});

test('Agy keeps quoted diagnostics in assistant text out of failure attribution', async t => {
  for (const text of ['HTTP 503 and socket hang up', 'HTTP 401 unauthorized', 'insufficient_quota', handshake]) {
    const terminal = { event: 'result', status: 'FAILED', is_error: true };
    for (const stream of [false, true]) {
      const step = stream ? { terminal, frames: [{ event: 'step_update', step_update: { text_delta: text } }] }
        : { terminal: { ...terminal, response: text, error: { code: 'CONTEXT_LENGTH_EXCEEDED', message: 'Input too long' } } };
      const f = await fixture(t, targets[2], [step], { transientRetryDelayMs: 0 });
      assert.equal(f.launches.length, 1);
      assert.equal(f.state.resultText, text);
      assert.equal(f.state.error.code, 'agy-cli-turn-failed');
      assert.equal(f.state.accountError, undefined);
    }
  }
  const f = await fixture(t, targets[2], [{ terminal: { event: 'result', status: 'FAILED',
    response: { status: 503 } } }, {}], { transientRetryDelayMs: 0 });
  assert.equal(f.launches.length, 2);
  assert.equal(f.state.state, 'ended');
});

test('staged Claude opens a fresh session and input UUID after a transient failure', async t => {
  const f = await fixture(t, targets[0], [{ error: transient }, {}], { staged: true, transientRetryDelayMs: 0 });
  const recorded = await f.reference();
  assert.equal(recorded.businessAccepted, true);
  assert.equal(recorded.state, 'ended');
  assert.deepEqual(f.launches.map(call => call.prompt), [message, message]);
  assert.notEqual(f.launches[0].thisSession, f.launches[1].thisSession);
  assert.notEqual(f.launches[0].inputUuid, f.launches[1].inputUuid);
  assert.equal(f.turn.inputUuid, f.launches[1].inputUuid);
});

test('staged Claude resumes the original session after tool activity', async t => {
  const f = await fixture(t, targets[0], [{ tool: 'Bash', save: true, error: transient }, {}],
    { staged: true, transientRetryDelayMs: 0 });
  assert.equal((await f.reference()).state, 'ended');
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[0].thisSession, f.launches[1].thisSession);
  assert.notEqual(f.launches[0].inputUuid, f.launches[1].inputUuid);
  assert.ok(f.launches[1].args.includes('--resume'));
  assert.equal(f.launches[1].prompt, TRANSIENT_RESUME_PROMPT);
});

test('staged Claude retries an initialize 503 before delivering any input', async t => {
  const f = await fixture(t, targets[0], [{ handshakeError: transient }, {}],
    { staged: true, transientRetryDelayMs: 0 });
  assert.equal((await f.reference()).state, 'ended');
  assert.deepEqual(f.launches.map(call => call.controls), [['initialize'], ['initialize', 'list_models', 'get_settings']]);
  assert.deepEqual(f.launches.map(call => call.prompt), [undefined, message]);
  assert.equal(f.state.retryCount, 1);
});

test('staged Claude shares its budget across Homes and locks a tool resume to its Home', async t => {
  const quota = { code: 'insufficient_quota', status: 429, message: 'No remaining quota' };
  const options = { staged: true, homePool: true, transientRetries: 2, transientRetryDelayMs: 0 };
  const f = await fixture(t, targets[0], [{ error: transient }, { error: quota }, { error: transient }], options);
  assert.deepEqual(f.launches.map(call => call.childEnv.CLAUDE_CONFIG_DIR), [f.home, f.home, f.alternate, f.alternate]);
  assert.equal(f.state.state, 'failed');
  assert.equal(f.state.retryCount, 2);
  const pool = await readJson(f.statePath);
  assert.deepEqual(Object.keys(pool.exhaustedHomes), [homeKey(f.home)]);
  const locked = await fixture(t, targets[0], [{ tool: 'Bash', error: transient, save: true }, { error: quota }, {}], options);
  assert.deepEqual(locked.launches.map(call => call.childEnv.CLAUDE_CONFIG_DIR), [locked.home, locked.home]);
  assert.equal(locked.launches[1].thisSession, locked.launches[0].thisSession);
  assert.equal(locked.state.error.code, 'insufficient_quota');
  assert.equal(locked.state.retryCount, 1);
});

test('staged Claude switches Homes on account evidence followed by a generic result', async t => {
  for (const [code, step] of failedEvidence['claude-cli']) {
    const f = await fixture(t, targets[0], [{ ...step, terminal: genericFailures['claude-cli'] }, {}],
      { staged: true, homePool: true, transientRetryDelayMs: 0 });
    assert.deepEqual(f.launches.map(call => call.childEnv.CLAUDE_CONFIG_DIR), [f.home, f.alternate]);
    assert.deepEqual(f.launches.map(call => call.prompt), [message, message]);
    assert.equal(f.state.state, 'ended');
    assert.equal(f.state.retryCount ?? 0, 0);
    const pool = await readJson(f.statePath);
    assert.equal(pool.activeHome, f.alternate);
    assert.equal(pool.exhaustedHomes[homeKey(f.home)].code, code);
  }
});

test('staged Claude accepts only a request-bound final receipt without a user replay', async t => {
  const options = { staged: true, roster: true, transientRetries: 1 };
  const f = await fixture(t, targets[0], [{ error: transient, noReplay: true }], { ...options, receiveDuringWait: true });
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.sleeps, [250]);
  assert.equal(f.state.businessAccepted, undefined);
  assert.equal(f.state.finalReceiptRequestId, f.requestId);
  assert.equal((await f.reference()).state, 'ended');
  assert.equal((await f.reference()).businessAccepted, true);
  const stale = await fixture(t, targets[0], [{ error: transient, noReplay: true }], { ...options, receiveDuringWait: 'stale' });
  assert.equal(stale.launches.length, 2);
  assert.equal(stale.state.finalReceiptRequestId, undefined);
  assert.equal((await stale.reference()).state, 'failed');
  await writeFile(path.join(f.directory, CLAUDE_TURN_FILES.state), JSON.stringify({ ...f.state, finalReceiptRequestId: 'stale-request' }));
  const unconfirmed = await f.reference();
  assert.equal(unconfirmed.state, 'failed');
  assert.equal(unconfirmed.error.code, 'claude-input-unconfirmed');
});

test('Codex skips a failed backup proxy after a transient retry and quota failure', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-retry-three-homes-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const homes = ['first', 'second', 'third'].map(name => path.join(directory, name));
  const statePath = path.join(directory, 'homes.json');
  for (const home of homes) {
    await mkdir(home);
    await writeFile(path.join(home, 'auth.json'), '{}');
  }
  const env = { ...cleanEnv, HOME: directory, USERPROFILE: directory, CODEX_HOME: homes[0] };
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const worker = new URL('../src/codex-cli-worker.mjs', import.meta.url).href;
  const program = [
    "import { EventEmitter } from 'node:events';",
    "import { writeSync } from 'node:fs';",
    'import { runDetachedCodexTurn } from ' + JSON.stringify(runner) + ';',
    'import { runCodexTurn } from ' + JSON.stringify(worker) + ';',
    'let calls = 0;',
    'await runDetachedCodexTurn(process.argv[1], options => runCodexTurn({',
    '  ...options, killCage: async cage => options.killCage({ ...cage, pids: [] }),',
    '  checkProxy: async url => {',
    '    console.log(JSON.stringify({ proxy: new URL(url).port }));',
    "    return { ok: new URL(url).port === '18083' && process.argv[2] === 'healthy' };",
    '  },',
    '  spawn(_command, _args, { env, stdio }) {',
    '    console.log(JSON.stringify({ home: env.CODEX_HOME }));',
    '    const child = new EventEmitter();',
    "    const frame = ++calls === 1 ? { type: 'turn.failed', error: { status: 503 } }",
    "      : calls === 2 ? { type: 'turn.failed', error: { code: 'insufficient_quota' } } : { type: 'turn.completed' };",
    "    writeSync(stdio[1], JSON.stringify(frame) + '\\n');",
    "    setImmediate(() => child.emit('exit', calls <= 2 ? 1 : 0));",
    '    return child;',
    '  },',
    '}));',
  ].join('\n');
  for (const third of ['healthy', 'unavailable']) {
    const turn = path.join(directory, third);
    await writeFile(statePath, JSON.stringify({ activeHome: homes[0], exhaustedHomes: {}, threadHomes: {} }));
    await startCodexTurn({
      cli: 'fixture', directory: turn, workspace: directory, message, codexHomesStatePath: statePath,
      config: { cliRoutes: { 'codex-cli': 'direct' }, cliTransientRetryDelayMs: 0,
        codexFallbackHomes: [{ home: homes[1], proxy: 'http://127.0.0.1:18082' },
          { home: homes[2], proxy: 'http://127.0.0.1:18083' }] },
    }, { env, spawnWorker: async () => ({}) });
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--input-type=module', '--eval', program, turn, third], { env, windowsHide: true, timeout: 25000 });
    const events = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events, [{ home: homes[0] }, { home: homes[0] }, { proxy: '18082' }, { proxy: '18083' },
      ...(third === 'healthy' ? [{ home: homes[2] }] : [])]);
    const state = await readJson(path.join(turn, CODEX_TURN_FILES.state));
    assert.equal(state.retryCount, 1);
    if (third === 'healthy') assert.equal(state.state, 'ended');
    else assert.deepEqual([state.state, state.error.code, state.error.notSent], ['failed', 'proxy-unavailable', false]);
  }
});
