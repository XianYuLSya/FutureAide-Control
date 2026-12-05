import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createScopedMonitor } from '../src/scoped-monitor.mjs';
import { createScopedWait } from '../src/scoped-wait.mjs';
import { createScopedDispatch } from '../src/scoped-dispatch.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { ownerIdForSource } from '../src/calling-context.mjs';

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
  const { drainSupplements } = createScopedDispatch({ store, config: {}, backendFor: async () => backend });
  const monitor = createScopedMonitor({
    store, runtime, config: { idleSessionCleanup: false }, onPollComplete: () => {},
    wakeWaiters: wait.wakeWaiters, onWorkQueued: () => {}, drainSubmissions: async () => {}, drainSupplements,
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
    t.mock.timers.tick(60_000);
    await flushWait();
    assert.equal(waiting.result, undefined);
    assert.equal(late.result, undefined);
    const failed = f.writer.get(f.record.agentId);
    failed.state = failed.task.state = 'failed';
    failed.task.failure = { code: 'turn-timeout', message: 'Worker reported inactivity.' };
    assert.equal(f.writer.save(failed), true);
    f.wake();
    for (const result of await Promise.all([waiting.pending, late.pending])) {
      assert.equal(result.timedOut, false);
      assert.equal(result.events.find(event => event.type === 'failed')?.error.code, 'turn-timeout');
    }
  });

  test(`CLI ${followChain ? 'chain' : 'raw'} wait keeps a queued first turn live past its old task deadline`, async t => {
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
    assert.deepEqual(starts, [{ requestId: f.record.task.requestId, at: start + 1802, timeoutMs: undefined }]);
    f.wake();
    await flushWait();

    t.mock.timers.tick(559);
    await flushWait();
    assert.equal(waiting.result?.timedOut, undefined, 'CLI is still waiting at 2361 ms');

    t.mock.timers.tick(441);
    const finished = f.writer.get(f.record.agentId);
    finished.state = finished.task.state = 'failed';
    finished.error = finished.task.failure = { code: 'fixture-turn-timeout', message: 'Worker turn expired.' };
    assert.equal(Date.now(), starts[0].at + 1000);
    assert.equal(waiting.result, undefined);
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
    assert.deepEqual(starts, [{ requestId, at: start + 3000, timeoutMs: undefined }]);
    f.wake();
    await flushWait();

    t.mock.timers.tick(1500);
    const late = watchCliWait(t, f, options);
    await flushWait();
    t.mock.timers.tick(60_000);
    await flushWait();
    for (const watch of [waiting, late, mixed, ...(byName ? [byName] : [])]) assert.equal(watch.result, undefined);

    unlimited.state = unlimited.task.state = 'completed';
    unlimited.task.dispatches[0].state = 'completed';
    f.writer.save(unlimited);
    f.wake();
    await flushWait();
    assert.equal(mixed.result, undefined, 'the finite supplement is still active after max finishes');
    const failed = f.writer.get(f.record.agentId);
    failed.state = failed.task.state = 'failed';
    failed.task.failure = { code: 'turn-timeout', message: 'Worker reported inactivity.' };
    assert.equal(f.writer.save(failed), true);
    f.wake();
    for (const { pending } of [waiting, late, mixed, ...(byName ? [byName] : [])]) {
      const result = await pending;
      assert.equal(result.timedOut, false);
      assert.equal(result.events.find(event => event.type === 'failed')?.error.code, 'turn-timeout');
    }
  });

  test(`CLI ${followChain ? 'chain' : 'raw'} wait honors an explicit deadline independent of the turn tier`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-01T00:00:00Z') });
    const f = await fixture(t, 'codex-cli', { running: true });
    f.record.task.turnTimeoutMs = 0;
    assert.equal(f.store.save(f.record), true);
    const waiting = watchCliWait(t, f, { followChain, timeoutSeconds: 0.5 });
    await flushWait();
    t.mock.timers.tick(499);
    await flushWait();
    assert.equal(waiting.result, undefined);
    t.mock.timers.tick(1);
    const result = await waiting.pending;
    assert.equal(result.timedOut, true);
    assert.deepEqual(result.events, []);
    assert.equal(f.store.get(f.record.agentId).state, 'running');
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

test('CLI wait has no implicit deadline and honors zero and explicit deadlines beyond the timer range', { timeout: 15000 }, async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-cli-clock-'));
  const roster = path.join(workspace, 'state', 'roster.sqlite');
  const configFile = path.join(workspace, 'config.json');
  const store = new RosterStore(roster);
  const children = [];
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    store.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await writeFile(configFile, JSON.stringify({ workspace,
    antigravityColdStartMonitor: false, idleSessionCleanup: false }));
  const conversationId = 'cli-clock-fixture';
  const ownerId = ownerIdForSource('antigravity', conversationId);
  store.saveOwner({ ownerId, source: 'antigravity', conversationId, workspace });
  const start = Date.parse('2026-11-01T00:00:00Z');
  const startedAt = new Date(start).toISOString();
  const [finite, unlimited] = [['finite', 'low', 1000], ['unlimited', 'max', 0]].map(([name, timeout, timeoutMs]) => {
    const agentId = 'agent-' + name, taskId = 'task-' + name, requestId = 'request-' + name;
    store.insert({ agentId, ownerId, name, sessionId: 'session-' + name, workspace, target: 'agy-cli',
      created: true, lifetime: 'persistent', state: 'running',
      task: { taskId, requestId, state: 'running', startedAt, timeout, turnTimeoutMs: timeoutMs,
        dispatches: [{ requestId, kind: 'task', state: 'running', accepted: true, admittedAt: startedAt, timeoutMs }],
        reports: [], answers: [] } });
    return { agentId, taskId, requestId, key: store.saveTaskKey(ownerId, agentId, requestId, taskId) };
  });

  // Drive only the CLI process clock. The wait and its WAL notifications use the real roster.
  const source = `
    import { mock } from 'node:test';
    import { RosterStore } from ${JSON.stringify(new URL('../src/roster-store.mjs', import.meta.url).href)};
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: ${start} });
    const schedule = globalThis.setTimeout;
    const dataVersion = RosterStore.prototype.dataVersion;
    const delays = [];
    const report = () => process.send(delays.splice(0));
    RosterStore.prototype.dataVersion = function () {
      RosterStore.prototype.dataVersion = dataVersion;
      globalThis.setTimeout = (callback, delay, ...args) => {
        delays.push(delay);
        return schedule(callback, delay, ...args);
      };
      setImmediate(report);
      return dataVersion.call(this);
    };
    process.on('message', elapsed => {
      mock.timers.tick(elapsed);
      setImmediate(report);
    });
    process.channel.unref();
  `;
  const preload = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC)$/i.test(key)));
  function startWait(barrier, ...timeout) {
    const child = fork(fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), [
      'wait', '--config', configFile, '--conv', conversationId, '--task-keys', [finite.key, unlimited.key].join(','),
      '--barrier', barrier, '--raw', ...timeout,
    ], { execArgv: ['--import', preload], silent: true, windowsHide: true,
      env: { ...env, HOME: workspace, USERPROFILE: workspace, APPDATA: workspace, LOCALAPPDATA: workspace,
        TEMP: workspace, TMP: workspace, TMPDIR: workspace, CODEX_HOME: path.join(workspace, '.codex'),
        FUTUREAIDE_ROSTER_PATH: roster, FUTUREAIDE_TEST_ADMISSION_BASE: path.join(workspace, 'admission') } });
    const closed = once(child, 'close');
    children.push({ child, closed });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    const result = closed.then(([code, signal]) => {
      assert.equal(signal, null, stderr);
      assert.equal(code, 0, stderr);
      assert.doesNotMatch(stderr, /TimeoutOverflowWarning/);
      return JSON.parse(stdout);
    });
    result.catch(() => {});
    const scheduled = () => Promise.race([
      once(child, 'message').then(([delays]) => delays),
      result.then(() => assert.fail('CLI exited before it acknowledged the clock')),
    ]);
    return { child, scheduled, result, advance(elapsed) {
      const next = scheduled();
      child.send(elapsed);
      return next;
    } };
  }

  const zero = startWait('all', '--timeout', '0');
  assert.deepEqual(await zero.scheduled(), []);
  const snapshot = await zero.result;
  assert.equal(snapshot.timedOut, true);
  assert.deepEqual(snapshot.events, []);
  assert.deepEqual(snapshot.items.map(item => item.name).sort(), ['finite', 'unlimited']);

  const maximumTimer = 2 ** 31 - 1;
  const seconds = Math.ceil((maximumTimer + 5000) / 1000);
  const remainder = seconds * 1000 - maximumTimer;
  const explicit = startWait('all', '--timeout', String(seconds));
  assert.deepEqual(await explicit.scheduled(), [maximumTimer]);
  assert.deepEqual(await explicit.advance(60_000), []);
  assert.deepEqual(await explicit.advance(maximumTimer - 60_000), [remainder]);
  assert.deepEqual(await explicit.advance(remainder - 1), []);
  explicit.child.send(1);
  const expired = await explicit.result;
  assert.equal(expired.timedOut, true);
  assert.deepEqual(expired.events, []);

  const mixed = startWait('any');
  assert.deepEqual(await mixed.scheduled(), []);
  assert.deepEqual(await mixed.advance(60_000), []);
  const idle = store.get(unlimited.agentId);
  idle.state = idle.task.state = idle.task.dispatches[0].state = 'completed';
  assert.equal(store.save(idle), true);
  const mixedResult = await mixed.result;
  assert.equal(mixedResult.timedOut, false);
  assert.ok(mixedResult.events.some(event => event.type === 'completed' && event.taskKey === unlimited.key));
  const open = startWait('all');
  assert.deepEqual(await open.scheduled(), []);
  assert.deepEqual(await open.advance(60_000), []);
  const message = 'Final from the original request.';
  const { submissionId } = store.submitParentMessage(finite.agentId, { kind: 'report', final: true, message });
  const completed = store.get(finite.agentId);
  completed.state = 'delivery_pending';
  completed.task.state = completed.task.dispatches[0].state = 'completed';
  assert.equal(store.save(completed), true);
  const delivered = await open.result;
  assert.equal(delivered.timedOut, false);
  const final = delivered.events.find(event => event.type === 'final');
  assert.equal(final?.taskKey, finite.key);
  assert.equal(final?.submissionId, submissionId);
  assert.equal(final?.message, message);
  assert.equal(store.resolveTaskKey(ownerId, finite.key).requestId, finite.requestId);
  assert.equal(store.storedReportBody(ownerId, finite.key, submissionId, { readOnly: true }).body, message);
  t.diagnostic(`Explicit ${seconds * 1000} ms armed ${maximumTimer} + ${remainder} ms; zero and default armed no deadline.`);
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
        timeoutMs, prompt: 'fixture', routeConfig: { cliRoutes: { [`${target}-cli`]: 'direct' } },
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
