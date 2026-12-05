import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnvironment } from '../test/isolated-env.mjs';
import { CODEX_TURN_FILES, cancelCodexTurn, startCodexTurn } from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { CLAUDE_TURN_FILES, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { AGY_TURN_FILES, startAgyTurn } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';

const claude = fileURLToPath(new URL('../fixtures/claude-cli.mjs', import.meta.url));
const targets = [
  ['codex-cli', startCodexTurn, runCodexTurn, CODEX_TURN_FILES,
    { type: 'thread.started', thread_id: 'fixture-thread' }, { type: 'turn.completed' }],
  ['claude-cli', startClaudeTurn, runClaudeTurn, CLAUDE_TURN_FILES],
  ['agy-cli', startAgyTurn, runAgyTurn, AGY_TURN_FILES,
    { event: 'init', conversation_id: 'fixture-conversation' }, { event: 'result', status: 'SUCCESS', response: 'done' }],
];

for (const [target, start, run, files, initial, final] of targets) {
  for (const legacy of ['launch', 'persisted']) {
    test(`T1/T2 ${target} completes after the old ${legacy} deadline`, { timeout: 12_000 }, async t => {
      const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-t-'));
      let child;
      let exited;
      let release;
      t.after(async () => {
        clearTimeout(release);
        if (child?.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const directory = path.join(root, 'turn');
      const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex'),
        FAKE_CLAUDE_SCENARIO: 'wait-to-finish' };
      const cli = initial ? path.join(root, 'fake.mjs') : claude;
      if (initial) await writeFile(cli, `
        import { existsSync } from 'node:fs';
        import { setTimeout as pause } from 'node:timers/promises';
        console.log(${JSON.stringify(JSON.stringify(initial))});
        const deadline = Date.now() + 8000;
        while (!existsSync(${JSON.stringify(path.join(root, 'finish-claude'))})) {
          if (Date.now() >= deadline) throw new Error('fixture was never released');
          await pause(25);
        }
        console.log(${JSON.stringify(JSON.stringify(final))});
      `);
      const oldMs = 450;
      await start({ cli, directory, workspace: root, message: 'Offline fixture',
        requestId: 'fixture-request', sessionId: '11111111-2222-4333-8444-555555555555',
        config: { cliRoutes: { [target]: 'direct' } },
        ...(legacy === 'launch' ? { timeoutMs: oldMs } : {}),
      }, { env, spawnWorker: async () => ({ pid: process.pid }) });
      if (legacy === 'persisted') {
        const record = path.join(directory, files.turn);
        const old = JSON.parse(await readFile(record, 'utf8'));
        await writeFile(record, JSON.stringify({ ...old, timeoutMs: oldMs, timeoutMinutes: oldMs / 60_000 }));
      }

      const outcome = await run({ directory, env, pollMs: 25, spawn(command, args, options) {
        child = spawn(command, args, { ...options, windowsHide: true });
        exited = once(child, 'exit');
        child.once('spawn', () => {
          release = setTimeout(() => {
            // A native result is possible only after the former idle deadline has passed.
            writeFile(path.join(root, 'finish-claude'), '').catch(() => child.kill());
          }, 4 * oldMs);
        });
        return child;
      } });
      assert.ok(child?.pid, `${target} did not launch the fake CLI`);
      assert.deepEqual({ state: outcome.state, failure: outcome.error?.code },
        { state: 'ended', failure: undefined }, `old ${legacy} fields must not kill the native CLI`);
    });
  }
}

test('T2 explicit stop still terminates a live offline Codex child', { timeout: 12_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-stop-'));
  const directory = path.join(root, 'turn');
  const cli = path.join(root, 'fake.mjs');
  const requestId = 'explicit-stop-fixture';
  const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex') };
  let child;
  let pending;
  let exited;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    try { await pending; }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  await writeFile(cli, `
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fixture-thread' }));
    setTimeout(() => process.exit(3), 8000);
  `);
  await startCodexTurn({ cli, directory, workspace: root, requestId, message: 'Offline stop control',
    config: { cliRoutes: { 'codex-cli': 'direct' } }, timeout: 'max' },
  { env, spawnWorker: async () => ({ pid: process.pid }) });
  pending = runCodexTurn({ directory, env, pollMs: 25, spawn(command, args, options) {
    child = spawn(command, args, { ...options, windowsHide: true });
    exited = once(child, 'exit');
    return child;
  } });
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const state = JSON.parse(await readFile(path.join(directory, CODEX_TURN_FILES.state), 'utf8'));
    if (child && state.pid === child.pid && state.threadId === 'fixture-thread') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(child?.pid && child.exitCode === null && child.signalCode === null);
  const stopped = await cancelCodexTurn(directory, {
    // The worker runs in the test process; the CLI is the only child owned by this test.
    isAlive: pid => pid === child.pid && child.exitCode === null && child.signalCode === null,
    commandLines: async () => new Map([[child.pid, { ok: true, text: directory }]]),
    killTree: async pid => { assert.equal(pid, child.pid); child.kill(); await exited; },
  });
  assert.equal(stopped.stopped, true);
  assert.deepEqual(stopped.remaining, []);
  await exited;
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});
