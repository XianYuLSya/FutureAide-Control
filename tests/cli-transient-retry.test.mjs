import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { writeSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveCliTransientConfig, loadConfig } from '../src/config.mjs';
import { classifyCliFailure, isTransientCliFailure, TRANSIENT_RESUME_PROMPT } from '../src/cli-transient-retry.mjs';
import { AGY_TURN_FILES, startAgyTurn } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { CLAUDE_TURN_FILES, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { CODEX_TURN_FILES, startCodexTurn } from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { RosterStore } from '../src/roster-store.mjs';

const targets = [
  ['claude-cli', startClaudeTurn, runClaudeTurn, CLAUDE_TURN_FILES],
  ['codex-cli', startCodexTurn, runCodexTurn, CODEX_TURN_FILES],
  ['agy-cli', startAgyTurn, runAgyTurn, AGY_TURN_FILES],
];
const transient = { code: 'temporary_failure', statusCode: 503, message: 'Try later.' };
const message = 'Inspect the fixture.';
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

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
  transientRetries, transientRetryDelayMs, stopDuringWait = false, receiveDuringWait = false, cageOk = true } = {}) {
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

  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home };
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
  await start({ cli: 'fixture', workspace: directory, directory, config: { cliRoutes: { [target]: 'direct' } },
    message, sessionId, agentId, taskId, requestId, callerEnv, resume,
    ...(resume && { resumeThreadId: nativeId, conversationId: nativeId }) }, { env, spawnWorker: async () => ({}) });
  const original = await readJson(path.join(directory, files.turn));
  assert.equal(original.callbackSessionId, sessionId);
  const launches = [];
  const sleeps = [];
  const heartbeats = [];
  const cleanup = [];
  const outcome = await run({ directory, env, transientRetries, transientRetryDelayMs,
    killCage: async () => { cleanup.push(launches.length); return { ok: cageOk }; },
    sleep: async ms => {
      const state = await readJson(path.join(directory, files.state));
      if (state.phase !== 'retrying') return;
      assert.equal(state.state, 'running');
      assert.equal(state.pid, null);
      assert.notEqual(state.heartbeatAt, null);
      sleeps.push(ms);
      heartbeats.push(state.heartbeatAt);
      if (stopDuringWait && sleeps.length === 2) {
        await writeFile(path.join(directory, files.cancel), JSON.stringify({ requestId, stopped: null }));
      }
      if (receiveDuringWait && sleeps.length === 1) {
        store.enqueueSubmission({ id: 'fixture-receipt', kind: 'report', final: true,
          ownerId, agentId, taskId, callbackRequest: requestId, message: 'completed' });
      }
    },
    spawn(command, args, { stdio, env: childEnv }) {
      const child = new EventEmitter();
      const step = steps[launches.length] ?? steps.at(-1);
      const thisSession = target === 'claude-cli' ? args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
        : step.id ?? (resume || step.tool || step.save ? nativeId : randomUUID());
      const prompt = target === 'agy-cli' ? args[args.indexOf('-p') + 1] : readFileSync(stdio[0], 'utf8');
      if (step.save && target !== 'agy-cli') writeFileSync(nativeFile(thisSession), '{}\n');
      launches.push({ args, prompt, thisSession, childEnv });
      const emit = value => writeSync(stdio[1], JSON.stringify(value) + '\n');
      if (!step.noId) {
        if (target === 'agy-cli') emit({ event: 'init', conversation_id: thisSession });
        else if (target === 'codex-cli') emit({ type: 'thread.started', thread_id: thisSession });
        else emit({ type: 'system', subtype: 'init', session_id: thisSession, permissionMode: 'auto' });
      }
      if (step.tool) {
        if (target === 'agy-cli') emit(step.tool === 'Bash' ? { event: 'step_update', step_update: { command: 'fixture', step_index: 1 } }
          : { event: 'tool_call', tool: { name: step.tool } });
        else if (target === 'codex-cli') emit({ type: 'item.started', item: { type: 'mcp_tool_call', id: 'tool', tool: step.tool } });
        else emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool', name: step.tool }] } });
      }
      const fail = step.error || step.stderr;
      if (step.stderr) writeSync(stdio[2], step.stderr + '\n');
      else if (target === 'agy-cli') emit(fail ? { event: 'error', error: step.error }
        : { event: 'result', status: 'SUCCESS', response: 'done' });
      else if (target === 'codex-cli') emit(fail ? { type: 'turn.failed', error: step.error }
        : { type: 'turn.completed' });
      else emit(fail ? { type: 'result', subtype: 'error_during_execution', is_error: true, error: step.error }
        : { type: 'result', subtype: 'success', is_error: false, result: 'done' });
      setImmediate(() => child.emit('exit', fail ? 1 : 0));
      return child;
    },
  });
  return { state: await readJson(path.join(directory, files.state)), turn: await readJson(path.join(directory, files.turn)),
    stdout: await readFile(path.join(directory, files.stdout), 'utf8'), stderr: await readFile(path.join(directory, files.stderr), 'utf8'),
    launches, sleeps, heartbeats, cleanup, original, outcome, nativeId };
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
  });
  test(name + ' accepts a final receipt arriving during the retry wait', async t => {
    const f = await fixture(t, target, [{ error: transient }], { roster: true, receiveDuringWait: true, transientRetryDelayMs: 1 });
    assert.equal(f.state.state, 'ended');
    assert.equal(f.launches.length, 1);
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
  const env = { ...process.env, CODEX_HOME: homes[0] };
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
        const error = ++calls === 2 ? { code: JSON.parse(process.argv[2]), message: 'Account failed.' }
          : { status: 503, message: 'Temporary failure.' };
        writeSync(stdio[1], JSON.stringify({ type: 'turn.failed', error }) + '\\n');
        if (error.code === 403) writeSync(stdio[2], 'socket hang up\\n');
        setImmediate(() => child.emit('exit', 1));
        return child;
      },
    }));
  `;
  for (const code of ['insufficient_quota', 403]) {
    const turn = path.join(directory, 'turn-' + code);
    await writeFile(statePath, JSON.stringify({ activeHome: homes[0], exhaustedHomes: {}, threadHomes: {} }));
    await startCodexTurn({
      cli: 'fixture', directory: turn, workspace: directory, message, codexHomesStatePath: statePath,
      config: { cliRoutes: { 'codex-cli': 'direct' }, codexFallbackHomes: [homes[1]], cliTransientRetryDelayMs: 0,
        cliTransientRetries: 2 },
    }, { env, spawnWorker: async () => ({}) });
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--input-type=module', '--eval', program, turn, JSON.stringify(code)], { env, windowsHide: true, timeout: 25000 });
    const calls = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls, [homes[0], homes[0], homes[1], homes[1]]);
    const state = await readJson(path.join(turn, CODEX_TURN_FILES.state));
    assert.equal(state.state, 'failed');
    assert.equal(state.retryCount, 2);
    const pool = await readJson(statePath);
    assert.deepEqual(Object.keys(pool.exhaustedHomes), code === 'insufficient_quota' ? [homes[0]] : []);
    assert.equal(pool.activeHome, homes[1]);
  }
});
