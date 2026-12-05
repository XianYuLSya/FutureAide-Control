import test from 'node:test';
import assert from 'node:assert/strict';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedMonitor, owesFastPoll } from '../src/scoped-monitor.mjs';
import { createScopedReports } from '../src/scoped-reports.mjs';
import { createScopedProjections, publicResult } from '../src/scoped-projections.mjs';

const noop = () => {};
function member(id, state = 'running') {
  return { agentId: id, ownerId: 'owner', name: id, sessionId: 's-' + id, state, target: 'codex-cli',
    lifetime: 'persistent', created: true, task: { taskId: id + '-task', state, reportProtocol: 1, treeProtocol: 1,
      reports: [], answers: [], dispatches: [{ state: 'running', kind: 'task', accepted: true, requestId: id + '-r' }] } };
}

function monitor(store, extras = {}) {
  const runtime = { pollGeneration: 0 };
  const service = createScopedMonitor({
    store, runtime, config: { idleSessionCleanup: false }, baselineWrites: new Map(), settlementInflight: new Map(),
    firstDispatchDeferred: () => false, expireStaleWork: () => false, negotiateTree: noop,
    deliverReports: noop, drainSubmissions: noop, deliverQuestions: noop, answersMidTurn: () => false,
    recoverDispatch: noop, callTrySleep: noop, forgetBackend: noop, retainCancelError: noop,
    deferRetry: r => { throw Error(r.error.message); }, onPollComplete: noop,
    ...extras,
  });
  return { service, runtime };
}

test('P1 ten unchanged Codex polls preserve the write clock, show elapsed seconds, and wake only for work', async t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const row = member('child');
  store.insert(row);
  let clock = Date.now(), event = clock, step = 'reading', saves = 0, wakes = 0, cancelCalls = 0;
  const actualNow = Date.now;
  Date.now = () => clock;
  t.after(() => { Date.now = actualNow; });
  const backend = {
    observe: () => {
      const elapsed = Math.floor((clock - event) / 1000);
      const activity = elapsed >= 180 ? `⚠ 已静默 ${elapsed}s · ${step}` : `${elapsed}s前 · ${step}`;
      return { sessionId: row.sessionId, taskId: row.task.taskId, running: true,
        activityAt: new Date(event).toISOString(), activityStep: step, silentSeconds: elapsed, activity, stalled: elapsed >= 180,
        tree: { running: true, settled: false, nodes: [{ sessionId: row.sessionId, status: 'running', activity }] } };
    },
    turn: () => ({ state: 'running' }),
    cancel: () => { cancelCalls++; return { cancelRequested: true, cancelPending: true }; },
  };
  const originalSave = store.save.bind(store);
  store.save = (...args) => { saves++; return originalSave(...args); };
  const { service } = monitor(store, { checkHost: () => backend, backendFor: () => backend, onPollComplete: () => wakes++ });
  await service.entryPoll(row.agentId);
  saves = 0;
  const prior = store.get(row.agentId), changed = store.agentChanges();
  for (let n = 0; n < 10; n++) {
    clock += 1000;
    const view = await service.entryPoll(row.agentId);
    assert.equal(view.activity, `${n + 1}s前 · reading`);
    assert.equal(view.tree.nodes[0].activity, view.activity);
  }
  assert.deepEqual([saves, wakes, store.agentChanges() - changed], [0, 0, 0]);
  assert.equal(store.get(row.agentId).updatedAt, prior.updatedAt);
  event = clock; step = 'writing';
  await service.entryPoll(row.agentId);
  assert.equal(saves, 1);
  assert.equal(store.get(row.agentId).observation.activityStep, step);
  clock += 181000;
  await service.entryPoll(row.agentId);
  assert.equal(publicResult(store.get(row.agentId)).stalled, true);
  assert.equal(wakes, 0);
  assert.equal(store.requestCancel(store.get(row.agentId)), true);
  await service.entryPoll(row.agentId);
  assert.equal(store.get(row.agentId).task.cancelAccepted, true);
  saves = 0;
  await service.entryPoll(row.agentId);
  assert.equal(saves, 0);
  assert.equal(cancelCalls, 2);
});

test('P1 an input arriving after observation invalidates that member’s running snapshot', async t => {
  for (const event of ['lease', 'other-member', 'report', 'ask', 'cancel']) {
    const store = new RosterStore(':memory:');
    t.after(() => store.close());
    const row = member('current'), other = member('other');
    store.insert(row);
    store.insert(other);
    store.owner = () => ({ ownerId: 'owner', source: 'managed-cli' });
    const reports = createScopedReports({ store, config: {}, claudeInbox: {}, runtime: { pollGeneration: 1 },
      notifyDesktop: noop, invalidateRelease: noop, wakeWaiters: noop });
    const token = {}, received = [];
    const backend = {
      observe() {
        store.claimLease('host', 'fixture', 1000);
        store.releaseLease('host', 'fixture');
        if (event === 'cancel') assert.ok(store.requestCancel(store.get(row.agentId)));
        if (['report', 'ask', 'other-member'].includes(event)) {
          const target = event === 'other-member' ? other : row;
          assert.ok(store.enqueueSubmission({ id: event, ownerId: target.ownerId, agentId: target.agentId,
            taskId: target.task.taskId, kind: event === 'ask' ? 'ask' : 'report', message: 'fixture' }));
        }
        return { sessionId: row.sessionId, taskId: row.task.taskId, running: true,
          tree: { running: true, settled: false, nodes: [] } };
      },
      takeObservedTurnSnapshot: () => token,
      turn({ observationSnapshot }) { received.push(observationSnapshot); return { state: 'running' }; },
    };
    const { service } = monitor(store, { checkHost: () => backend, backendFor: () => backend,
      drainSubmissions: reports.drainSubmissions, finishReports: publicResult });
    await service.entryPoll(row.agentId);
    assert.deepEqual(received, [['lease', 'other-member'].includes(event) ? token : undefined], event);
    if (event === 'ask' || event === 'report') assert.equal(store.submissionForDelivery(event).state, 'consumed');
    if (event === 'cancel') assert.equal(store.get(row.agentId).task.cancelRequested, true);
  }
});

test('P3 quiet states, destructive receipts and independent delivery fences determine the next deadline', async t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const start = Date.now(), due = start + 45000;
  for (const [id, intent] of [['orphan', undefined], ['unknown', 'unknown'], ['sending', 'sending']]) {
    const row = member(id, 'cleaning');
    Object.assign(row, { closed: true, autoCleanupClosed: true, cleanupDestroyIntent: intent });
    store.insert(row);
  }
  const pull = member('pull', 'delivery_pending');
  pull.task.dispatches = [];
  pull.task.reports = [{ id: 'r', final: true, delivery: { state: 'pull_ready' } }];
  store.insert(pull);
  const failed = member('failure', 'cleanup_failed');
  failed.closed = true;
  failed.task.reports = [{ id: 'f', failure: true, delivery: { state: 'pending', nextAttemptAt: start + 1000, transportNextAttemptAt: due } },
    { id: 'ordinary', delivery: { state: 'pending' } }];
  store.insert(failed);
  const polls = [];
  const { service, runtime } = monitor(store, { callPoll: async id => { polls.push(id); },
    clearRecord: () => { throw Error('unknown deletion attempted'); } });
  assert.equal(await service.entryMonitorScan(), false);
  assert.equal(service.entryReleaseWakeAt(), due);
  assert.deepEqual(service.entryFastPollNames(), []);
  await service.entryPoll('unknown');
  const ready = store.get('failure');
  delete ready.task.reports[0].delivery.transportNextAttemptAt;
  ready.task.reports[0].delivery.nextAttemptAt = start - 10;
  store.save(ready);
  assert.equal(await service.entryMonitorScan(), true);
  await service.entryDrainPolls();
  assert.deepEqual(polls, ['failure']);
  runtime.draining = false;
  const resumed = store.get('orphan');
  resumed.cleanupDestroyIntent = 'ready'; store.save(resumed);
  await service.entryMonitorScan(); await service.entryDrainPolls();
  assert.ok(polls.includes('orphan'));
  assert.equal(owesFastPoll(pull), false);
});

test('P2 scope all reads only the selected bodies and preserves parent paths and worktree references', async t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const root = member('root'), nested = member('leaf'), foreign = member('foreign');
  nested.parentAgentId = root.agentId;
  Object.assign(foreign, { closed: true, callerWorkspace: 'caller', worktreePath: 'path',
    worktreeMerge: { path: 'merge', isolation: { tree: 'isolated' } } });
  for (const row of [root, nested, foreign]) store.insert(row);
  const { entryList } = createScopedProjections({ store, config: {}, queryContext: () => ({}),
    resolveTeamRootOwnerId: () => undefined });
  const get = store.get.bind(store), seen = [];
  store.get = id => { seen.push(id); return get(id); };
  store.list = () => assert.fail('full census');
  const result = await entryList({}, { scope: 'all', name: 'root/leaf', surface: 'v2.5' });
  assert.deepEqual([result.total, result.teams[0].ownerId, result.teams[0].members[0].agentPath], [1, root.ownerId, 'root/leaf']);
  assert.deepEqual(seen, [nested.agentId]);
  assert.deepEqual(store.listMemberIdentities({ openOnly: true }).map(r => r.agentId), ['leaf', 'root']);
  assert.deepEqual(store.listWorktreeReferences().find(r => r.agentId === 'foreign').worktreeMerge, foreign.worktreeMerge);
  const { service } = monitor(store);
  assert.deepEqual(await service.entryGc(), { enabled: true, removed: [] });
});

test('P3 an earlier report advances during a later host retry without calling the host', async t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const row = member('retry', 'reconnecting');
  row.task.dispatches = [];
  row.nextAttemptAt = Date.now() + 90000;
  row.task.reports = [{ id: 'early', delivery: { state: 'pending' } },
    { id: 'later', delivery: { state: 'pending', nextAttemptAt: Date.now() + 30000 } }];
  store.insert(row);
  let deliveries = 0;
  const { service } = monitor(store, { deliverReports: () => { deliveries++; } });
  await service.entryPoll(row.agentId);
  assert.equal(deliveries, 1);
  assert.equal(store.get(row.agentId).nextAttemptAt, row.nextAttemptAt);
});

test('P3 background delivery reads and writes only due notices while explicit reconciliation can read ahead', async t => {
  for (const sibling of ['none', 'future', 'pull_ready', 'expired']) {
    const store = new RosterStore(':memory:');
    t.after(() => store.close());
    const row = member('delivery', 'cleanup_failed'), at = Date.now();
    row.closed = true;
    const created = new Date(at - 30000).toISOString();
    const report = (id, nextAttemptAt) => ({ id, message: 'fixture', failure: true, createdAt: created,
      delivery: { id, state: 'unknown', attemptedAt: created, createdAt: created, attempts: 1, nextAttemptAt } });
    const early = report('early', at - 1000);
    row.task.reports = [early];
    if (sibling !== 'none') {
      const later = report(sibling, at - 1000);
      later.delivery.transportNextAttemptAt = at + 60000;
      if (sibling === 'pull_ready') Object.assign(later.delivery, { state: 'pull_ready', readyAt: created });
      if (sibling === 'expired') later.delivery.attemptedAt = new Date(at - 31 * 60000).toISOString();
      row.task.reports.push(later);
    }
    store.insert(row);
    store.owner = () => ({ ownerId: row.ownerId, source: sibling === 'pull_ready' ? 'managed-cli' : 'codex', threadId: 'fixture' });
    let reads = 0, saves = 0, writes = 0, polls = 0;
    const save = store.save.bind(store);
    store.save = (...args) => {
      saves++;
      const before = store.agentChanges(), result = save(...args);
      if (store.agentChanges() !== before) writes++;
      return result;
    };
    const runtime = { pollGeneration: 0 };
    const reports = createScopedReports({ store, config: {}, runtime, claudeInbox: {}, notifyDesktop: noop,
      codexOwnerCall: async (_id, method) => { assert.equal(method, 'read_thread'); reads++; return {}; } });
    const { service } = monitor(store, { runtime, deliverReports: reports.deliverReports,
      callPoll: (...args) => { polls++; return service.entryPoll(...args); } });
    assert.equal(await service.entryMonitorScan(), true, sibling);
    await service.entryDrainPolls();
    const expectedWrites = sibling === 'expired' ? 2 : 1;
    assert.deepEqual([polls, reads, saves, writes], [1, 1, expectedWrites, expectedWrites], sibling);
    const latest = store.get(row.agentId);
    assert.equal(latest.task.reports[0].delivery.readbackGeneration, 1);
    if (sibling === 'expired') assert.equal(latest.task.reports[1].delivery.error.code, 'delivery-unconfirmed');
    if (sibling === 'future' || sibling === 'pull_ready') {
      assert.deepEqual(latest.task.reports[1], row.task.reports[1]);
      if (sibling === 'future') {
        await reports.deliverReports(latest, { readOnDemand: true });
        assert.deepEqual([reads, saves, writes], [2, 2, 2]);
      }
    }
    const settled = store.get(row.agentId);
    for (const notice of settled.task.reports.map(report => report.delivery)) {
      if (notice.id === 'early') notice.state = 'delivered';
    }
    save(settled);
    runtime.draining = false;
    const previous = [polls, reads, saves, writes];
    assert.equal(await service.entryMonitorScan(), false, sibling);
    assert.deepEqual(service.entryFastPollNames(), []);
    assert.deepEqual([polls, reads, saves, writes], previous);
  }
});

test('P3 a future release beside an active dispatch does not postpone the turn', async t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const row = member('desktop');
  row.target = 'codex-desktop';
  row.nextAttemptAt = Date.now() + 300000;
  row.releaseState = { taskId: row.task.taskId, nextCheckAt: row.nextAttemptAt };
  store.insert(row);
  const ids = [];
  const { service } = monitor(store, { config: { idleSessionCleanup: true }, callPoll: async id => ids.push(id) });
  assert.equal(await service.entryMonitorScan(), true);
  await service.entryDrainPolls();
  assert.deepEqual(ids, ['desktop']);
});

test('P3 archive pages follow the composed child only for the history consumer', async t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const parent = member('root');
  const snapshot = { agentId: 'gone', taskId: 'finished', nodes: [{ sessionId: 'archived',
    archivedHistory: { messages: ['first', 'second'], hasMore: true } }] };
  parent.task.childSnapshots = [snapshot];
  store.insert(parent);
  const own = { sessionId: parent.sessionId, taskId: parent.task.taskId, running: false,
    tree: { settled: true, running: false, nodes: [{ sessionId: parent.sessionId }] } };
  const backend = { observe: () => own };
  const { service } = monitor(store, { checkHost: () => backend, backendFor: () => backend });
  for (const cold of [false, true]) {
    if (cold) store.setColdHistoryMode(true);
    const row = store.get(parent.agentId);
    const view = await service.observe(row);
    assert.equal(view.tree.nodes.at(-1).archivedHistory, undefined);
    assert.deepEqual(store.observationWithHistory({ ...row, observation: view }).tree.nodes.at(-1).archivedHistory,
      snapshot.nodes[0].archivedHistory);
    store.save(row);
    assert.deepEqual(store.observationWithHistory(store.get(parent.agentId)).tree.nodes.at(-1).archivedHistory,
      snapshot.nodes[0].archivedHistory);
  }
});
