import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { writeSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGY_TURN_FILES, processAlive, startAgyTurn } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { probeClaudeCli } from '../src/claude-cli-runner.mjs';
import { killProcessCage } from '../src/process-cage.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { CALLBACK_EXIT_GRACE_MS } from '../src/worker-exit-grace.mjs';

const init = { event: 'init', conversation_id: 'fixture-conversation' };
const failed = { event: 'result', status: 'FAILED', error: 'fixture model error' };
const succeeded = { event: 'result', status: 'SUCCESS', response: 'fixture reply' };
const agentId = 'fixture-agent';
const taskId = 'fixture-task';
const requestId = 'fixture-request';
const ownerId = 'fixture-owner';
const sessionId = 'fixture-session';
const directConfig = { cliRoutes: { 'claude-cli': 'direct', 'agy-cli': 'direct' } };
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:FUTUREAIDE|CODEX|ANTIGRAVITY|AGY|CLAUDE)_/i.test(key)));

test('Claude preserves native login evidence independently of execution readiness', async t => {
  const { directory } = await fixture(t);
  const script = path.join(directory, 'fake-claude-auth.mjs');
  await writeFile(script, String.raw`
const [reply, ...argv] = process.argv.slice(2);
const { status, raw, code, helpFailed } = JSON.parse(reply);
if (argv.join(' ') === 'auth status') {
  process.stdout.write(raw ?? JSON.stringify(status));
  process.exitCode = code ?? 0;
} else if (argv.join(' ') === '--help') {
  if (helpFailed) process.exitCode = 1;
  else console.log('--permission-mode <mode> (choices: "auto")\n--permission-prompts <target> (choices: "none")');
} else {
  process.exitCode = 2;
}
`);
  const signedIn = { loggedIn: true, authMethod: 'claude.ai' };
  const probe = reply => probeClaudeCli({ config: directConfig, env: cleanEnv, findCli: async () => ({
    command: process.execPath, prefixArgs: [script, JSON.stringify(reply)],
  }) });
  await t.test('signed in', async () => assert.equal((await probe({ status: signedIn })).authReady, true));

  for (const [label, reply, code, authReady] of [
    ['signed out', { status: { loggedIn: false }, code: 1 }, 'claude-cli-auth-required', false],
    ['missing loggedIn', { status: { authMethod: 'claude.ai' } }, 'claude-cli-auth-required', null],
    ['nonboolean loggedIn', { status: { loggedIn: 'false' } }, 'claude-cli-auth-required', null],
    ['bad JSON', { raw: 'not JSON' }, 'claude-cli-probe-failed', null],
    ['failed auth command', { status: signedIn, code: 2 }, 'claude-cli-probe-failed', null],
    ['failed command reports false', { status: { loggedIn: false }, code: 2 }, 'claude-cli-auth-required', null],
    ['unsupported auth method', { status: { ...signedIn, authMethod: 'apiKey' } }, 'claude-cli-auth-unsupported', true],
    ['failed permission probe', { status: signedIn, helpFailed: true }, 'claude-cli-probe-failed', true],
  ]) {
    await t.test(label, async () => assert.rejects(probe(reply), { code, authReady }));
  }

  await t.test('interrupted status with partial stdout', async () => assert.rejects(probeClaudeCli({
    config: directConfig, env: cleanEnv, findCli: async () => 'fixture.exe',
    exec: async () => { throw Object.assign(new Error('fixture timeout'), {
      killed: true, signal: 'SIGTERM', stdout: '{"loggedIn":false}',
    }); },
  }), { code: 'claude-cli-auth-required', authReady: null }));
  await t.test('missing CLI', async () => assert.rejects(probeClaudeCli({
    config: directConfig, env: cleanEnv, findCli: async () => undefined,
  }), { code: 'claude-cli-not-found', authReady: null }));
  await t.test('unreachable proxy', async () => assert.rejects(probeClaudeCli({
    env: cleanEnv, resolveRoute: async () => ({ ok: false, code: 'proxy-unavailable' }),
    findCli: async () => assert.fail('failed proxy must not reach discovery'),
  }), { code: 'proxy-unavailable', authReady: null }));
});

async function fixture(t, roster = false) {
  const directory = await mkdtemp(path.join(tmpdir(), 'agy-convergence-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = roster ? new RosterStore(path.join(directory, 'roster.sqlite')) : null;
  store?.insert({ agentId, ownerId, sessionId, name: 'fixture', target: 'agy-cli', workspace: directory,
    state: 'running', task: { taskId, dispatches: [{ requestId }] } });
  const input = {
    config: directConfig, directory, workspace: directory, cli: 'fixture', message: 'fixture', timeout: 'max',
    agentId, taskId, requestId, sessionId,
    ...(store ? { callerEnv: { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: store.location,
      FUTUREAIDE_CALLER_OWNER_ID: ownerId, FUTUREAIDE_PARENT_AGENT_ID: agentId, FUTUREAIDE_PARENT_TASK_ID: taskId,
      FUTUREAIDE_PARENT_REQUEST_ID: requestId, FUTUREAIDE_SESSION_ID: sessionId } } : {}),
  };
  const read = async file => JSON.parse(await readFile(path.join(directory, file), 'utf8'));
  const marker = id => writeFile(path.join(directory, AGY_TURN_FILES.cancel), JSON.stringify({ requestId: id, stopped: true }));
  const report = (id, overrides) => store.enqueueSubmission({ id, ownerId, agentId, taskId,
    kind: 'report', final: true, message: 'fixture final', ...overrides });
  return { directory, input, store, read, marker, report };
}

async function runFixture(f, { stdout = '', stderr = '', onPoll, onReap, killResult = { ok: true }, timeoutMs } = {}) {
  let reaped = 0;
  let stdio;
  const child = Object.assign(new EventEmitter(), { pid: 1_234_567, exitCode: null, signalCode: null });
  await startAgyTurn(f.input, { spawnWorker: async () => ({ pid: process.pid }), env: cleanEnv });
  const turn = await f.read(AGY_TURN_FILES.turn);
  assert.ok(!Object.hasOwn(turn, 'timeoutMs'));
  if (timeoutMs) {
    await writeFile(path.join(f.directory, AGY_TURN_FILES.turn), JSON.stringify({ ...turn, timeoutMs }));
  }
  const started = performance.now();
  const result = await runAgyTurn({
    directory: f.directory, env: cleanEnv, pollMs: 20,
    spawn: (_command, _args, options) => {
      stdio = options.stdio;
      writeSync(stdio[1], JSON.stringify(init) + '\n' + stdout);
      writeSync(stdio[2], stderr);
      return child;
    },
    sleep: async ms => {
      assert.ok(ms <= 2 ** 31 - 1);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 3000, 'the worker should converge before the test deadline');
      await onPoll?.({ child, stdout: stdio[1], elapsed });
      await delay(ms);
    },
    killCage: async ({ pids }) => {
      assert.equal(pids[0], child.pid, 'the hanging process was handed to the cage cleanup');
      reaped++;
      await onReap?.();
      return killResult;
    },
  });
  assert.equal(reaped, 1);
  return result;
}

test('AGY max keeps running through progress and an unrelated MCP error', async t => {
  const f = await fixture(t);
  const result = await runFixture(f, {
    stderr: 'MCP server unrelated failed to initialize\n',
    onPoll: ({ child, stdout, elapsed }) => {
      if (elapsed < CALLBACK_EXIT_GRACE_MS + 80) return;
      writeSync(stdout, JSON.stringify(succeeded));
      child.emit('exit', 0);
    },
  });
  assert.equal(result.state, 'ended');
  assert.equal((await f.read(AGY_TURN_FILES.state)).resultText, 'fixture reply');
});

test('AGY reads a buffered success across an old finite cutoff during stdout backoff', async t => {
  const f = await fixture(t);
  let polls = 0;
  const result = await runFixture(f, {
    timeoutMs: 110,
    onPoll({ child, stdout, elapsed }) {
      if (++polls === 2) writeSync(stdout, JSON.stringify(succeeded) + '\n');
      if (elapsed >= 140) child.emit('exit', 0);
    },
  });
  assert.equal(result.state, 'ended');
  assert.equal((await f.read(AGY_TURN_FILES.state)).resultText, 'fixture reply');
});

for (const [name, resultFrame, expected] of [
  ['without a native result', '', 'failed'],
  ['with an accepted native result snapshot', JSON.stringify(succeeded) + '\n', 'ended'],
]) {
  test(`AGY records the actual native exit ${name}`, async t => {
    const f = await fixture(t);
    let beforeExit;
    let afterExit;
    const result = await runFixture(f, {
      stdout: resultFrame,
      onPoll({ child }) {
        beforeExit = Date.now();
        child.emit('exit', 0);
        afterExit = Date.now();
      },
      onReap: () => delay(80),
    });
    assert.equal(result.state, expected);
    const snapshot = await f.read(AGY_TURN_FILES.state);
    const ended = Date.parse(snapshot.executionEndedAt);
    assert.ok(Date.parse(snapshot.executionStartedAt) <= ended);
    assert.ok(beforeExit <= ended && ended <= afterExit);
    assert.ok(Date.parse(snapshot.endedAt) - ended >= 75, 'terminal publication followed slow cleanup');
  });
}

for (const [name, stdout, stderr, code] of [
  ['failed result', JSON.stringify(failed), '', 'agy-cli-turn-failed'],
  ['quota error', JSON.stringify({ event: 'error', error: { code: 'quota_exceeded', message: 'quota exceeded' } }), '', 'insufficient_quota'],
  ['MCP bootstrap failure', '', '[futureaide-antigravity-bridge] bootstrap failed: fixture failure\n', 'agy-cli-callback-handshake-failed'],
  ['MCP init refusal', JSON.stringify({ event: 'init', mcp_servers: [{ name: 'futureaide_report', status: 'failed' }] }), '', 'agy-cli-callback-handshake-failed'],
  ['MCP handshake failure', '', 'MCP server futureaide_report failed to initialize\n', 'agy-cli-callback-handshake-failed'],
]) {
  test(`AGY max reaps a hanging CLI after ${name}`, async t => {
    const f = await fixture(t);
    const result = await runFixture(f, { stdout, stderr });
    assert.equal(result.state, 'failed');
    assert.equal(result.error.code, code);
    const snapshot = await f.read(AGY_TURN_FILES.state);
    assert.equal(snapshot.phase, 'exited');
    assert.equal(snapshot.conversationId, init.conversation_id);
  });
}

test('AGY max only reaps on its own final submission and accepts an already consumed final', async t => {
  const f = await fixture(t, true);
  try {
    f.report('foreign-owner', { ownerId: 'another-owner' });
    f.report('foreign-agent', { agentId: 'another-agent' });
    f.report('old-task', { taskId: 'another-task' });
    f.report('progress', { final: false });
    let inserted = false;
    const result = await runFixture(f, {
      onPoll: ({ elapsed }) => {
        if (inserted || elapsed < CALLBACK_EXIT_GRACE_MS + 80) return;
        f.report('final', { silent: true });
        inserted = true;
      },
      onReap: () => assert.ok(inserted, 'no other submission triggered reaping'),
    });
    assert.equal(result.state, 'ended');
    const state = await f.read(AGY_TURN_FILES.state);
    assert.equal(state.error, null);
    assert.equal(state.executionEndedAt, undefined);
  } finally {
    f.store.close();
  }
});

test('AGY keeps the turn open if reaping after a terminal failure cannot be confirmed', async t => {
  const f = await fixture(t);
  await assert.rejects(runFixture(f, {
    stdout: JSON.stringify(failed) + '\n', killResult: { ok: false },
  }), { code: 'agy-cage-unverified' });
  const snapshot = await f.read(AGY_TURN_FILES.state);
  assert.equal(snapshot.state, 'running');
  assert.equal(snapshot.phase, 'cleanup-pending');
  assert.equal(snapshot.pid, 1_234_567);
});

for (const [id, expected] of [[requestId, 'cancelled'], ['stale-request', 'ended']]) {
  test(`AGY max checks a late final and ${expected === 'cancelled' ? 'current' : 'stale'} cancellation before publishing`, async t => {
    const f = await fixture(t, true);
    try {
      const result = await runFixture(f, {
        stdout: JSON.stringify(failed) + '\n',
        onReap: async () => {
          f.report('late-final');
          await f.marker(id);
        },
      });
      assert.equal(result.state, expected);
      assert.equal((await f.read(AGY_TURN_FILES.state)).error, null);
    } finally {
      f.store.close();
    }
  });
}

test('AGY max reaps a real hanging CLI after a committed SQLite final without a result frame', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  const script = path.join(f.directory, 'fake-agy.mjs');
  const worker = fileURLToPath(new URL('../src/agy-cli-worker.mjs', import.meta.url));
  await writeFile(script, `console.log(${JSON.stringify(JSON.stringify(init))}); setInterval(() => {}, 1000);`);
  let child;
  let closed;
  const reap = () => killProcessCage({ pids: [child?.pid], turnDir: f.directory, runId: requestId });
  const until = Date.now() + 10000;
  try {
    await startAgyTurn({ ...f.input, cli: script }, {
      env: cleanEnv,
      spawnWorker: async directory => {
        child = spawn(process.execPath, [worker, '--turn', directory], { env: cleanEnv, windowsHide: true });
        closed = once(child, 'close');
        return child;
      },
    });
    while (Date.now() < until) {
      const state = await f.read(AGY_TURN_FILES.state);
      if (state.conversationId === init.conversation_id) {
        assert.ok(processAlive(state.pid));
        f.report('final');
        break;
      }
      await delay(25);
    }
    const [code, signal] = await Promise.race([closed, delay(Math.max(1, until - Date.now()), [], { ref: false })]);
    assert.equal(code, 0);
    assert.equal(signal, null);
    const state = await f.read(AGY_TURN_FILES.state);
    assert.equal(state.state, 'ended');
    assert.equal(state.resultSeen, false);
    assert.ok(!processAlive(state.pid));
  } finally {
    if (child?.exitCode == null && child?.signalCode == null && child) {
      await reap();
      await closed;
    }
    f.store.close();
  }
});
