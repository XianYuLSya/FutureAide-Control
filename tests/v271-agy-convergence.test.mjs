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
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:FUTUREAIDE|CODEX|ANTIGRAVITY|AGY|CLAUDE|FASWITCH)_/i.test(key)));

async function fixture(t, roster = false) {
  const directory = await mkdtemp(path.join(tmpdir(), 'agy-convergence-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = roster ? new RosterStore(path.join(directory, 'roster.sqlite')) : null;
  const input = {
    directory, workspace: directory, cli: 'fixture', message: 'fixture', timeout: 'max',
    agentId, taskId, requestId, sessionId: 'fixture-session',
    ...(store ? { callerEnv: { FUTUREAIDE_ROSTER_PATH: store.location, FUTUREAIDE_CALLER_OWNER_ID: ownerId } } : {}),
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
  assert.equal(turn.timeoutMs, 0);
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

test('AGY reads a buffered success before declaring a finite timeout during stdout backoff', async t => {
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
    assert.equal((await f.read(AGY_TURN_FILES.state)).error, null);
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
