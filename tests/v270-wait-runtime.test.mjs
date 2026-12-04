import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createScopedMonitor } from '../src/scoped-monitor.mjs';
import { createScopedWait, cliWaitDeadline } from '../src/scoped-wait.mjs';
import { createScopedDispatch } from '../src/scoped-dispatch.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';

async function fixture(t, target, { running = false, crash, ready = true } = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-v270-wait-'));
  const filename = path.join(workspace, 'roster.sqlite');
  const store = new RosterStore(filename), writer = new RosterStore(filename);
  t.after(async () => { writer.close(); store.close(); await rm(workspace, { force: true, recursive: true }); });
  const owner = { ownerId: 'owner-fixture', workspace };
  const startedAt = new Date().toISOString();
  const record = { ownerId: owner.ownerId, agentId: 'agent-fixture', sessionId: 'session-fixture',
    target, workspace, name: 'member', created: ready, lifetime: 'persistent', state: 'running',
    task: { taskId: 'task-fixture', requestId: 'request-fixture', state: 'running', startedAt,
      dispatches: ready ? [{ requestId: 'request-fixture', kind: 'task', accepted: true, startedAt,
        state: running || crash ? 'running' : 'completed' }] : [], reports: [], answers: [], reportProtocol: 1, treeProtocol: 1 } };
  store.insert(record);
  const key = store.saveTaskKey(owner.ownerId, record.agentId, record.task.requestId, record.task.taskId);
  assert.ok(key);
  const runtime = { pollGeneration: 0 };
  const wait = createScopedWait({
    config: {}, store, runtime, queryContext: async () => owner, context: async () => owner,
    resolveTeamRootOwnerId: () => owner.ownerId, rootOwnerIdForRecord: () => owner.ownerId,
    permittedRecords: () => store.list(owner.ownerId), managedPath: member => member.name,
    canAccessMember: () => true, acknowledgePulledDeliveries: () => undefined,
  });
  const notices = [];
  const backend = { observe: async () => ({
    sessionId: record.sessionId, taskId: record.task.taskId, running, questions: [],
    ...(crash ? { turnFailure: { requestId: record.task.requestId, code: crash, message: 'Worker crashed.' } } : {}),
    tree: { settled: !running, running, nodes: [{ sessionId: record.sessionId }] },
  }), turn: async () => running ? { state: 'running' }
    : { state: 'ended', correlation: 'request-id', completionReason: { kind: 'completed' } } };
  const monitor = createScopedMonitor({
    store, runtime, config: { idleSessionCleanup: false }, onPollComplete: () => {},
    wakeWaiters: wait.wakeWaiters, onWorkQueued: () => {}, drainSubmissions: async () => {},
    expireStaleWork: async () => false, firstDispatchDeferred: () => false, negotiateTree: async () => {},
    backendFor: async () => backend, checkHost: async () => backend, finishReports: async member => { store.save(member); },
    prepare: async () => { throw Object.assign(new Error('CLI could not start.'), { code: 'fixture-start-failed' }); },
    recoverDispatch: async () => {}, answersMidTurn: () => false, deliverQuestions: async () => {}, dispatchAnswers: async () => false,
    notifyFailure: async member => { notices.push(member.task.failure); }, deliverReports: async () => {},
    forgetBackend: () => {}, deferRetry: () => {},
  });
  return { key, record, store, writer, notices, wake: wait.wakeWaiters, poll: () => monitor.entryPoll(record.agentId),
    exit: () => { running = false; },
    raw: (opts = {}, extra = {}) => wait.entryWait({ timeoutSeconds: 2, taskKeys: [key], raw: true, ...opts }, { contract: '2.6', ...extra }) };
}

const flushWait = () => new Promise(resolve => setImmediate(resolve));

function watchCliWait(t, fixture, options) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const watch = {};
  watch.pending = fixture.raw({ timeoutSeconds: undefined, allowExtendedTimeout: true, ...options },
    { signal: controller.signal }).then(result => (watch.result = result));
  watch.pending.catch(() => {});
  return watch;
}

function mockAdmission(f) {
  const starts = [];
  let admitted = false;
  f.store.canStartQueuedWorker = () => admitted;
  const backend = {
    model: async () => undefined,
    receipt: async () => undefined,
    deliver: async input => {
      starts.push({ requestId: input.requestId, at: Date.now(), timeoutMs: input.timeoutMs });
      return { accepted: true };
    },
  };
  const dispatch = createScopedDispatch({ store: f.store, config: {}, backendFor: async () => backend,
    invalidateRelease: () => {}, supersededRead: () => false, announceWork: () => {}, pendingIn: () => [] });
  return { dispatch, starts, admit: () => { admitted = true; } };
}

for (const [target, createBackend] of [['codex-cli', createCodexCliBackend],
  ['claude-cli', createClaudeCliBackend], ['agy-cli', createAgyCliBackend]]) {
  test(`${target} receipt recovers the persisted execution start`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'fa-receipt-start-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    const requestId = 'request';
    const turn = path.join(root, target, 'turns', requestId);
    await mkdir(turn, { recursive: true });
    const startedAt = '2026-11-01T00:00:00.000Z';
    const executionStartedAt = '2026-11-01T00:00:01.802Z';
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(startedAt) });
    await writeFile(path.join(turn, 'turn.json'), JSON.stringify({ requestId, startedAt }));
    const statePath = path.join(turn, 'state.json');
    await writeFile(statePath, JSON.stringify({ requestId, startedAt, heartbeatAt: startedAt,
      state: 'running', phase: 'starting' }));
    const record = { agentId: 'agent', task: { taskId: 'task' } };
    let backendState = { active: requestId, requests: { [requestId]: { status: 'unknown' } } };
    const deps = { requestDirectory: () => root, readNativeState: () => structuredClone(backendState),
      writeNativeState: value => { backendState = value; } };
    const preparing = await createBackend(record, deps).receipt({ requestId });
    assert.equal(preparing.executionPending, true);
    assert.equal(preparing.startedAt, undefined);

    t.mock.timers.setTime(Date.parse(executionStartedAt));
    await writeFile(statePath, JSON.stringify({ requestId, startedAt, executionStartedAt,
      state: 'ended', phase: 'exited', businessAccepted: true }));
    const recovered = await createBackend(record, deps).receipt({ requestId });
    assert.equal(recovered.status, 'accepted');
    assert.equal(recovered.startedAt, executionStartedAt);
    const restarted = await createBackend(record, deps).receipt({ requestId });
    assert.equal(restarted.startedAt, executionStartedAt);
  });
}

for (const followChain of [false, true]) {
  test(`CLI ${followChain ? 'chain' : 'raw'} wait recovers a lost reply without startedAt`, async t => {
    const start = Date.parse('2026-11-01T00:00:00Z');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    const f = await fixture(t, 'codex-cli', { ready: false });
    f.record.created = true;
    f.record.task.turnTimeoutMs = 1000;
    f.store.save(f.record);
    f.store.canStartQueuedWorker = () => true;
    let receipt;
    let admit;
    const admission = new Promise(resolve => { admit = resolve; });
    const backend = { model: async () => undefined, receipt: async () => receipt,
      deliver: async () => {
        await admission;
        receipt = { status: 'accepted' };
        throw Object.assign(new Error('Lost original reply.'), { uncertain: true });
      } };
    const dispatch = createScopedDispatch({ store: f.store, config: {}, backendFor: async () => backend,
      invalidateRelease: () => {}, supersededRead: () => false, announceWork: () => {} });
    const send = dispatch.sendDispatch(f.record, 'fixture', 'task', [], f.record.task.requestId, { throughSeq: 0 });
    await flushWait();
    const waiting = watchCliWait(t, f, { followChain });
    await flushWait();

    t.mock.timers.tick(1802);
    admit();
    await send;
    const recovered = f.store.get(f.record.agentId);
    await dispatch.recoverDispatch(recovered, recovered.task.dispatches[0]);
    dispatch.saveDispatch(recovered);
    f.wake();
    await flushWait();

    t.mock.timers.tick(559);
    await flushWait();
    assert.equal(waiting.result?.timedOut, undefined, 'CLI is still waiting at 2361 ms');
    t.mock.timers.tick(441);
    assert.equal(Date.now(), start + 2802);
    const late = watchCliWait(t, f, { followChain });
    await flushWait();
    t.mock.timers.tick(1349);
    await flushWait();
    assert.equal(waiting.result, undefined);
    assert.equal(late.result, undefined);
    t.mock.timers.tick(1);
    await flushWait();
    assert.equal(waiting.result?.timedOut, true);
    assert.equal(late.result?.timedOut, true, 'late waiter shares the recovered deadline');
  });

  test(`CLI ${followChain ? 'chain' : 'raw'} wait gives a queued first turn its full execution budget`, async t => {
    const start = Date.parse('2026-11-01T00:00:00Z');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    const f = await fixture(t, 'codex-cli', { ready: false });
    f.record.created = true;
    f.record.task.turnTimeoutMs = 1000;
    f.store.save(f.record);
    const { dispatch, starts, admit } = mockAdmission(f);
    await dispatch.sendDispatch(f.record, 'fixture', 'task', [], f.record.task.requestId, { throughSeq: 0 });
    assert.equal(f.store.get(f.record.agentId).task.dispatches[0].state, 'queued');
    const waiting = watchCliWait(t, f, { followChain });
    await flushWait();

    t.mock.timers.tick(1802);
    admit();
    const admitted = f.store.get(f.record.agentId);
    await dispatch.recoverDispatch(admitted, admitted.task.dispatches[0]);
    await dispatch.saveDispatch(admitted);
    assert.deepEqual(starts, [{ requestId: f.record.task.requestId, at: start + 1802, timeoutMs: 1000 }]);
    f.wake();
    await flushWait();

    t.mock.timers.tick(559);
    await flushWait();
    assert.equal(waiting.result?.timedOut, undefined, 'CLI is still waiting at 2361 ms');

    t.mock.timers.tick(441);
    const finished = f.writer.get(f.record.agentId);
    finished.state = finished.task.state = 'failed';
    finished.error = finished.task.failure = { code: 'fixture-turn-timeout', message: 'Worker turn expired.' };
    assert.equal(Date.now(), starts[0].at + starts[0].timeoutMs);
    f.writer.save(finished);
    f.wake();
    const result = await waiting.pending;
    assert.equal(result.timedOut, false);
    assert.equal(result.events.find(event => event.type === 'failed')?.error.code, 'fixture-turn-timeout');
  });

  test(`CLI ${followChain ? 'chain' : 'raw'} wait follows a queued supplement alongside max`, async t => {
    const start = Date.parse('2026-11-01T00:00:00Z');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    const f = await fixture(t, 'codex-cli');
    f.record.task.dispatches[0].timeoutMs = 1000;
    f.store.save(f.record);
    const unlimited = structuredClone(f.record);
    Object.assign(unlimited, { agentId: 'max-agent', sessionId: 'max-session', name: 'unlimited' });
    Object.assign(unlimited.task, { taskId: 'max-task', requestId: 'max-request' });
    Object.assign(unlimited.task.dispatches[0], { requestId: 'max-request', timeoutMs: 0, state: 'running' });
    f.store.insert(unlimited);
    const maxKey = f.store.saveTaskKey(unlimited.ownerId, unlimited.agentId, unlimited.task.requestId, unlimited.task.taskId);
    const requestId = 'supplement-request';
    assert.ok(f.store.enqueueSupplement(f.record, requestId, 'fixture', undefined, { mode: 'queue', timeoutMs: 1000 }));
    const taskKey = f.store.saveTaskKey(f.record.ownerId, f.record.agentId, requestId);
    const { dispatch, starts, admit } = mockAdmission(f);
    const options = { followChain, taskKeys: [taskKey] };
    const waiting = watchCliWait(t, f, options);
    const mixed = watchCliWait(t, f, { ...options, taskKeys: [taskKey, maxKey] });
    const byName = followChain ? watchCliWait(t, f, { names: [f.record.name], taskKeys: undefined }) : undefined;
    await flushWait();

    t.mock.timers.tick(2410);
    await flushWait();
    assert.equal(waiting.result?.timedOut, undefined, 'supplement does not inherit the previous finite deadline');
    assert.equal(byName?.result?.timedOut, undefined, 'name waits for the queued supplement after the preceding turn ends');
    const queued = f.store.get(f.record.agentId);
    await dispatch.drainSupplements(queued, { view: { running: false, throughSeq: 0 } });
    assert.equal(f.store.get(f.record.agentId).task.dispatches.at(-1).state, 'queued');
    t.mock.timers.tick(590);
    admit();
    const admitted = f.store.get(f.record.agentId);
    await dispatch.recoverDispatch(admitted, admitted.task.dispatches.at(-1));
    await dispatch.saveDispatch(admitted);
    assert.deepEqual(starts, [{ requestId, at: start + 3000, timeoutMs: 1000 }]);
    f.wake();
    await flushWait();

    t.mock.timers.tick(1500);
    const late = watchCliWait(t, f, options);
    await flushWait();
    t.mock.timers.tick(849);
    await flushWait();
    assert.equal(waiting.result, undefined);
    assert.equal(late.result, undefined);
    t.mock.timers.tick(1);
    await flushWait();
    assert.equal(waiting.result?.timedOut, true);
    assert.equal(late.result?.timedOut, true, 'a late waiter uses the same finite deadline');
    if (byName) assert.equal(byName.result?.timedOut, true);
    assert.equal(mixed.result, undefined, 'max keeps the mixed wait open');

    unlimited.state = unlimited.task.state = 'completed';
    unlimited.task.dispatches[0].state = 'completed';
    f.writer.save(unlimited);
    f.wake();
    await flushWait();
    assert.equal(mixed.result?.timedOut, true, 'settling max exposes the original finite deadline');
  });
}

for (const target of ['codex-cli', 'claude-cli', 'agy-cli']) {
  test(target + ' wakes an in-flight wait on exit without a callback and keeps the failure', async t => {
    const { key, notices, poll, raw, store, record } = await fixture(t, target);
    const pending = raw();
    await poll();
    const live = await pending;
    for (const result of [live, await raw({ timeoutSeconds: 0, followChain: true })]) {
      assert.equal(result.timedOut, false);
      const failure = result.events.find(event => event.type === 'failed');
      assert.equal(failure.name, record.name);
      assert.equal(failure.taskKey, key);
      assert.equal(failure.error.code, 'headless-callback-missing');
      assert.match(failure.error.action, /report_parent.*Resume/);
    }
    assert.equal(notices.length, 1);
    assert.equal(store.get(record.agentId).task.reports.filter(report => report.failure).length, 1);
  });
}

for (const target of ['codex-cli', 'claude-cli', 'agy-cli']) {
  test(target + ' fails a progress-only exit and wakes a resumed wait', async t => {
    const { key, record, store, writer, notices, poll, exit, raw } = await fixture(t, target, { running: true });
    writer.enqueueSubmission({ id: 'progress', ownerId: record.ownerId, agentId: record.agentId,
      taskId: record.task.taskId, kind: 'report', message: 'Still working', final: false, silent: true });
    await poll();
    assert.equal(store.get(record.agentId).state, 'running');
    assert.deepEqual(notices, []);
    const before = await raw({ timeoutSeconds: 0, followChain: true });
    assert.deepEqual(before.events, []);

    const pending = raw({ timeoutSeconds: 2, followChain: true, after: before.nextCursor });
    void pending.catch(() => {});
    exit();
    const polling = poll();
    await new Promise(resolve => setTimeout(resolve, 100));
    writer.enqueueSubmission({ id: 'late-progress', ownerId: record.ownerId, agentId: record.agentId,
      taskId: record.task.taskId, kind: 'report', message: 'Progress during exit', final: false, silent: true });
    await polling;
    const result = await pending;
    const saved = store.get(record.agentId);
    assert.equal(saved.state, 'failed');
    assert.equal(saved.task.failure.code, 'headless-callback-missing');
    assert.equal(result.timedOut, false);
    assert.deepEqual(result.events.map(({ name, type, taskKey, error }) => ({ name, type, taskKey, error })),
      [{ name: record.name, type: 'failed', taskKey: key, error: saved.task.failure }]);
    assert.deepEqual(notices, [saved.task.failure]);
    assert.deepEqual(store.submissionsInOrder(record.agentId, record.task.taskId).map(report => report.message),
      ['Still working', 'Progress during exit']);
  });
}

test('each headless exit still accepts a final or question during callback grace', async t => {
  for (const [target, kind, final, crash] of [
    ...['codex-cli', 'claude-cli', 'agy-cli'].flatMap(target => [[target, 'report', true], [target, 'ask', false]]),
    ['claude-cli', 'report', true, 'claude-turn-worker-lost'],
  ]) {
    const f = await fixture(t, target, { crash });
    const polling = f.poll();
    await new Promise(resolve => setTimeout(resolve, 100));
    f.writer.enqueueSubmission({ id: 'accepted-callback', ownerId: f.record.ownerId,
      agentId: f.record.agentId, taskId: f.record.task.taskId, kind, message: 'Callback', final });
    await polling;
    assert.notEqual(f.store.get(f.record.agentId).state, 'failed');
    assert.deepEqual(f.notices, []);
  }
});

test('startup and worker crashes expose their original errors, and cleanup failures remain visible', async t => {
  for (const options of [{ ready: false }, { crash: 'codex-turn-worker-lost' }]) {
    const f = await fixture(t, 'codex-cli', options);
    await f.poll();
    const result = await f.raw({ timeoutSeconds: 0 });
    assert.equal(result.events.find(event => event.type === 'failed').error.code, options.crash ?? 'fixture-start-failed');
  }
  const f = await fixture(t, 'agy-cli');
  const record = f.store.get(f.record.agentId);
  record.state = 'cleanup_failed';
  record.closed = true;
  record.task.state = 'completed';
  record.error = { code: 'disk-busy', message: 'Remove failed.' };
  f.store.save(record);
  const result = await f.raw({ timeoutSeconds: 0 });
  const failure = result.events.find(event => event.type === 'failed');
  assert.equal(failure.error.code, 'disk-busy');
  assert.match(failure.error.action, /retry cleanup/);
});

test('a task-key wait reads the failure of its original round after the member runs again', async t => {
  const f = await fixture(t, 'codex-cli', { crash: 'codex-turn-worker-lost' });
  await f.poll();
  const old = f.store.get(f.record.agentId);
  f.store.appendHistory(old.agentId, old.task);
  const current = { ...old, error: undefined, state: 'running',
    task: { taskId: 'new-task', requestId: 'new-request', state: 'running', dispatches: [], reports: [] } };
  assert.equal(f.store.save(current, { expectedTurn: old, advanceTurn: true }), true);
  for (const options of [{}, { followChain: true }]) {
    const result = await f.raw({ ...options, timeoutSeconds: 0 });
    assert.equal(result.events.find(event => event.type === 'failed').error.code, 'codex-turn-worker-lost');
  }
});

test('CLI default deadline uses the maximum active turn and honors zero without timer overflow', () => {
  const startedAt = Date.now();
  const make = timeoutMs => ({ state: 'running', task: { turnTimeoutMs: timeoutMs } });
  const veryLong = (2 ** 31) * 3;
  assert.ok(cliWaitDeadline([make(1000), make(veryLong)], startedAt) >= startedAt + veryLong);
  assert.equal(cliWaitDeadline([make(1000), make(0)], startedAt), Infinity);
  assert.ok(Number.isFinite(cliWaitDeadline([make(1000), { ...make(0), state: 'failed' }], startedAt)));
  assert.ok(cliWaitDeadline([{ ...make(1), task: { turnTimeoutMs: 1, dispatches: [{ timeoutMs: 0 }] } }],
    startedAt) === Infinity);
});

for (const [target, run] of [['codex', runCodexTurn], ['claude', runClaudeTurn], ['agy', runAgyTurn]]) {
  test(target + ' worker does not trip the turn fuse for zero or a delay above Node timer range', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'fa-v270-worker-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    for (const timeoutMs of [0, 2 ** 31 + 1000]) {
      const directory = path.join(root, String(timeoutMs));
      await mkdir(directory);
      await writeFile(path.join(directory, 'turn.json'), JSON.stringify({
        requestId: 'req', sessionId: 'session', workspace: directory, command: 'fixture', args: ['fixture'],
        timeoutMs, prompt: 'fixture',
      }));
      await writeFile(path.join(directory, 'prompt.txt'), 'fixture');
      let processKills = 0;
      const child = new EventEmitter();
      child.stdin = { end() {}, on() {}, destroy() {} };
      child.pid = 1234;
      child.kill = () => { processKills++; };
      const result = await run({ directory, spawn: () => child, pollMs: 5, killTree: async () => { processKills++; },
        killCage: async () => ({ ok: true }), sleep: async ms => {
          assert.ok(ms <= 2 ** 31 - 1);
          setTimeout(() => child.emit('exit', 7), 5);
          await new Promise(resolve => setTimeout(resolve, ms));
        } });
      assert.equal(processKills, 0);
      assert.equal(result.state, 'failed');
      const state = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
      assert.notEqual(state.error.code, 'turn-timeout');
      assert.ok(Number.isFinite(Date.parse(state.executionStartedAt)));
    }
  });
}
