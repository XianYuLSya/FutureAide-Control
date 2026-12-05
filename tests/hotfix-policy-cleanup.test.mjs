import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { authorizeManagedTool, managedBoardRoutes, restrictManagedRoster, verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { createRosterCleanup } from '../src/cleanup-roster.mjs';
import { claimRosterTree, completeRosterTicket, readRosterArchives, readRosterTree, recordRosterStep,
  releaseRosterTicket, verifyRosterTicket, voidRosterRecipient } from '../src/cleanup-roster-transaction.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { createScopedTeam } from '../src/scoped-team.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'c-roster-')), file = path.join(dir, 'roster.sqlite');
  const store = new RosterStore(file);
  t.after(() => { if (store.db.isOpen) store.close(); rmSync(dir, { recursive: true, force: true }); });
  const add = (id, values = {}) => {
    store.insert({ agentId: id, ownerId: 'owner', name: id, sessionId: 'session-' + id,
      lifetime: 'persistent', target: 'codex-cli', workspace: dir, state: 'running',
      task: { taskId: id + '-task', requestId: id + '-run', state: 'running',
        dispatches: [{ requestId: id + '-run', state: 'running', accepted: true }] }, ...values });
    return store.get(id);
  };
  return { dir, file, store, add };
}

test('managed selectors and board routes only open the active caller body', t => {
  const { store, add } = fixture(t);
  add('root');
  const lead = add('lead', { parentAgentId: 'root' });
  add('child', { name: 'worker', parentAgentId: 'lead' });
  add('foreign', { ownerId: 'outside' });
  add('outside-child', { ownerId: 'outside', name: 'worker', parentAgentId: 'foreign' });
  add('orphan', { parentAgentId: 'missing' });
  add('loop-one', { parentAgentId: 'loop-two' });
  add('loop-two', { parentAgentId: 'loop-one' });
  const original = store.get.bind(store), reads = [];
  store.get = id => { reads.push(id); assert.equal(id, 'lead'); return original(id); };
  store.list = () => assert.fail('full member bodies');
  const binding = { agentId: 'lead', taskId: lead.task.taskId, requestId: lead.task.requestId, target: 'codex-cli' };
  const caller = verifyManagedCaller(store, binding);
  authorizeManagedTool(store, caller, 'fac_wait', { names: ['root/lead/worker'] });
  assert.throws(() => authorizeManagedTool(store, caller, 'fac_wait', { names: ['foreign/worker'] }), { code: 'permission-denied' });
  assert.throws(() => verifyManagedCaller(store, { ...binding, requestId: 'expired' }), { code: 'permission-denied' });
  const routes = managedBoardRoutes(store, caller, { mentions: ['worker'] }).routed;
  assert.deepEqual(routes.map(r => [r.targetAgentId, r.taskId]), [['child', 'child-task']]);
  assert.throws(() => managedBoardRoutes(store, caller, { mentions: ['foreign/worker'] }), { code: 'permission-denied' });
  assert.throws(() => managedBoardRoutes(store, caller, { mentions: ['root'] }), { code: 'permission-denied' });
  const items = ['root/lead/worker', 'foreign/worker', 'orphan'].map(agentPath => ({ agentPath }));
  assert.deepEqual(restrictManagedRoster(store, caller, { scope: 'team', items }).items, [items[0]]);
  assert.ok(reads.length);
});

test('targeted and global inventory preserve the six-table fingerprint and exclude unrelated bodies', async t => {
  const { dir, file, store, add } = fixture(t);
  add('root'); add('z-child', { parentAgentId: 'root' }); add('a-child', { parentAgentId: 'root' });
  add('other', { ownerId: 'other' });
  store.appendHistory('other', { message: 'unrelated transcript' });
  store.appendHistory('a-child', { message: 'related transcript' });
  const sources = ['agents', 'owners', 'backend_state', 'submissions', 'supplements', 'agent_history'];
  const expected = Object.fromEntries(sources.map(table => [table, store.db.prepare('SELECT * FROM ' + table).all()
    .filter(row => row.id !== 'other' && row.agent !== 'other').map(row => JSON.stringify(row)).sort().map(s => JSON.parse(s))]));
  const digest = createHash('sha256').update(JSON.stringify(expected)).digest('hex');
  let targeted = true;
  const whole = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function(sql) {
    if (/^SELECT \* FROM (agents|owners|backend_state|submissions|supplements|agent_history)\b/i.test(sql)) {
      if (targeted) assert.match(sql, /WHERE/);
      else if (!sql.includes('WHERE')) whole.push(sql);
    }
    return prepare.call(this, sql);
  });
  const api = createRosterCleanup({ stateDirectory: dir });
  assert.equal(readRosterTree(file, 'root').fingerprint, digest);
  const single = await api.inventory({ agentId: 'root' });
  assert.equal(single.complete, true, single.reason);
  assert.deepEqual(single.items[0].records.map(r => r.agentId), ['root', 'z-child', 'a-child']);
  targeted = false;
  const full = await api.inventory();
  assert.equal(whole.length, 6);
  assert.equal(full.complete, true, full.reason);
  assert.deepEqual(full.items.find(i => i.id === 'root'), single.items[0]);
  assert.equal(single.items[0].rosterFingerprint, digest);
  assert.equal((await api.inventory({ agentId: 'a-child' })).complete, false);
  add('cycle', { parentAgentId: 'cycle' });
  assert.equal((await api.inventory()).complete, false);
});

test('old and new cleanup tickets survive cold conversion, void, release and final archival', t => {
  const { store, file, add } = fixture(t);
  const page = { messages: [{ id: 'message', message: '原始页 🪴' }], hasMore: false };
  const childSnapshots = [{ agentId: 'old', nodes: [{ sessionId: 'old', archivedHistory: page }] }];
  const record = add('root', { task: { taskId: 'task', childSnapshots, reports: [{ delivery: { state: 'queued' } }] },
    observation: { tree: { nodes: [{ sessionId: 'old', archivedHistory: page }] } } });
  store.appendHistory('root', { taskId: 'earlier', childSnapshots });
  const before = readRosterTree(file, 'root');
  const ticket = () => claimRosterTree(file, { rootId: 'root', fingerprint: readRosterTree(file, 'root').fingerprint }).id;
  const old = ticket();
  store.setColdHistoryMode(true);
  assert.equal(verifyRosterTicket(file, old).valid, true);
  releaseRosterTicket(file, old);
  assert.equal(readRosterTree(file, 'root').fingerprint, before.fingerprint);
  const id = ticket();
  assert.equal(verifyRosterTicket(file, id).valid, true);
  voidRosterRecipient(file, id, 'owner');
  assert.equal(verifyRosterTicket(file, id).valid, true);
  assert.equal(store.get('root').task.childSnapshots, null);
  assert.deepEqual(store.childSnapshots(store.get('root'), { history: true }), childSnapshots);
  assert.equal(store.get('root').task.reports[0].delivery.state, 'blocked');
  assert.deepEqual(readRosterArchives(file, { agentId: 'root' }).filter(row => row.source === 'history').map(row => row.payload.body),
    before.records.agent_history.map(row => row.body));
  recordRosterStep(file, id, 'root', 'native-complete', { removed: true });
  recordRosterStep(file, id, 'root', 'private-complete', { removed: true });
  assert.equal(completeRosterTicket(file, id).completed, true);
  assert.equal(store.get(record.agentId), undefined);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM roster_cold_refs').get().n, 0);
});

/** A complete injected backend: only destroy is under test. */
function fullBackend(record, destroy) {
  return { labels: { host: 'test' }, probe: async () => ({ identity: {}, methods: [], treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: record.sessionId }), beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1 }),
    observe: async () => ({ sessionId: record.sessionId, taskId: record.task?.taskId, running: false, questions: [], reports: [],
      tree: { settled: true, running: false, nodes: [{ sessionId: record.sessionId, status: 'idle', changes: [] }] } }),
    history: async () => ({ messages: [], hasMore: false }), answer: async () => ({ consumedQuestionIds: [] }),
    deliver: async () => ({ accepted: true }), receipt: async () => undefined, turn: async () => ({ state: 'ended' }),
    models: async () => ({ groups: [] }), model: async () => undefined, selectModel: async () => ({ accepted: true }),
    cancel: async () => ({ cancelRequested: true }), destroy, cursor: async () => ({ offset: 0 }) };
}

function cleanupHarness({ store, dir }, destroy, probe = async () => {}) {
  const backend = { destroy };
  return createScopedTeam({ store, config: { workspace: dir, stateDirectory: dir },
    managedPath: r => r.name, rootOwnerIdForRecord: r => r.ownerId, checkHost: async () => { await probe(); return backend; },
    backendFor: async () => backend, baselineWrites: new Map(), removeScopedDirectory: async () => {},
    agentDirectory: r => path.join(dir, r.agentId), wakeWaiters: () => {}, forgetBackend: () => {}, keepChildSnapshot: async () => {},
    deferRetry: r => { r.nextAttemptAt = Date.now() + 1000; }, context: async () => ({ ownerId: 'owner' }),
    resolveTeamRootOwnerId: r => r.ownerId, named: (_owner, name) => store.get(name) });
}

test('P3 a missing retained worktree backs off after native deletion without replaying cleanup', async t => {
  const { store, dir, add } = fixture(t);
  const row = add('retained', { state: 'cleaning', closed: true, autoCleanupClosed: true,
    nativeDestroyed: true, retryAttempts: 0, unmergedWorktree: true, worktreePath: path.join(dir, 'missing') });
  let destroys = 0;
  const agents = createScopedAgents({ workspace: dir, stateDirectory: dir, idleSessionCleanup: false }, {
    store, startSharedMonitor: async () => {}, backendAdapters: {
      'codex-cli': record => fullBackend(record, async () => { destroys++; assert.fail('native deletion was already confirmed'); }),
    },
  });
  t.after(() => assert.equal(destroys, 0, 'native deletion is never replayed'));
  try {
    const first = await agents.poll(row.agentId);
    assert.equal(first.error?.code, 'worktree-retained');
    const retained = store.get(row.agentId);
    assert.ok(retained.nextAttemptAt > Date.now() + 60_000);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (let second = 0; second < 60; second++) {
      t.mock.timers.tick(1000);
      await agents.poll(row.agentId);
    }
    assert.deepEqual(store.get(row.agentId), retained);
    assert.equal(retained.state, 'cleaning');
    assert.equal(retained.nativeDestroyed, true);
    assert.equal(retained.cleanupDestroyIntent, undefined);
    assert.equal(retained.retryAttempts, 0);
    t.mock.timers.setTime(retained.nextAttemptAt);
    assert.equal((await agents.poll(row.agentId)).error?.code, 'worktree-retained');
    assert.ok(store.get(row.agentId).nextAttemptAt > retained.nextAttemptAt);
  } finally { agents.close(); }
});

test('manual, recursive, automatic and interrupted native deletion keep the durable sending fence', async t => {
  const f = fixture(t), { store, add } = f;
  const root = add('parent'), child = add('child', { parentAgentId: 'parent' });
  const sends = [];
  const fail = cleanupHarness(f, async () => {
    assert.equal(store.get('child').cleanupDestroyIntent, 'sending');
    sends.push('child');
    throw Object.assign(new Error('lost reply'), { uncertain: true });
  });
  assert.ok(store.requestCleanup(root, [root, child]));
  assert.equal((await fail.clearRecord(store.get('parent'))).deleted, false);
  assert.equal(store.get('child').cleanupDestroyIntent, 'unknown');
  assert.ok(store.requestCleanup(store.get('parent'), [store.get('parent'), store.get('child')]));
  assert.equal((await fail.clearRecord(store.get('parent'))).deleted, false);
  assert.deepEqual(sends, ['child']);
  add('interrupted', { state: 'cleaning', closed: true, autoCleanupClosed: true, cleanupDestroyIntent: 'sending' });
  const noSend = cleanupHarness(f, () => assert.fail('repeated native deletion'));
  assert.equal((await noSend.clearRecord(store.get('interrupted'), { autoRetry: true })).error.code, 'native-outcome-unconfirmed');
  const legacy = add('legacy', { state: 'cleaning', closed: true });
  assert.equal((await noSend.clearRecord(legacy)).error.code, 'cleanup-authorization-missing');
  const claimed = add('ticket', { cleanupRosterTicket: 'approved' });
  assert.equal((await noSend.clearRecord(claimed)).error.code, 'cleanup-tree-changed');

  const safe = add('retry');
  assert.ok(store.requestCleanup(safe, [safe]));
  let attempts = 0;
  const retrier = cleanupHarness(f, async () => {
    assert.equal(store.get('retry').cleanupDestroyIntent, 'sending');
    if (++attempts === 1) throw Object.assign(new Error('preflight offline'), { cleanupNotSent: true });
    return { destroyed: true, nativeSessionRetained: true };
  });
  assert.equal((await retrier.clearRecord(store.get('retry'))).deleted, false);
  assert.equal(store.get('retry').cleanupDestroyIntent, 'ready');
  assert.equal((await retrier.clearRecord(store.get('retry'))).deleted, true);
  assert.equal(attempts, 2);
});

test('claimed automatic deletion preserves the Codex preflight retry limit and unknown-write fence', async t => {
  const f = fixture(t), { store, add } = f;
  for (const phase of ['probe', 'preflight', 'persistent', 'unknown']) {
    const record = add(phase, { state: 'idle', target: 'codex-desktop' });
    assert.ok(store.claimAutoCleanup(record, [record]));
    let probes = 0, sends = 0;
    const timeout = fields => Object.assign(new Error('Desktop timeout'), { code: 'codex-native-rpc-response-timeout', ...fields });
    const team = cleanupHarness(f, async () => {
      sends++;
      assert.equal(store.get(phase).cleanupDestroyIntent, 'sending');
      if (phase === 'unknown') throw timeout();
      if (phase === 'preflight' && sends === 1) throw timeout({ cleanupNotSent: true });
      return { destroyed: true };
    }, async () => {
      probes++;
      if (phase === 'persistent' || phase === 'probe' && probes === 1) throw timeout();
    });
    const poll = () => team.clearRecord(store.get(phase), { autoRetry: true });
    const first = await poll();
    if (phase === 'unknown') {
      assert.equal(first.state, 'cleanup_failed');
      assert.equal((await poll()).error.code, 'native-outcome-unconfirmed');
      assert.equal(sends, 1);
    } else {
      assert.equal(first.queued, true);
      assert.equal(store.get(phase).cleanupDestroyIntent, 'ready');
      if (phase === 'persistent') {
        assert.equal((await poll()).queued, true);
        assert.equal((await poll()).state, 'cleanup_failed');
        assert.equal(sends, 0);
      } else {
        assert.equal((await poll()).deleted, true);
        assert.equal(sends, phase === 'probe' ? 1 : 2);
      }
    }
  }
});

test('strays read identities and sweep retains an unverified worktree and its descendants', async t => {
  const f = fixture(t), { store, add, dir } = f;
  add('present');
  add('lost', { state: 'idle', parentAgentId: 'missing', worktreePath: path.join(dir, 'unverified') });
  add('nested', { state: 'idle', parentAgentId: 'lost' });
  const team = cleanupHarness(f, () => assert.fail('worktree proof is missing'));
  store.list = () => assert.fail('full list');
  const get = store.get.bind(store);
  store.get = () => assert.fail('stray discovery opened a member body');
  const result = await team.entryManageTeam({ action: 'strays' });
  assert.deepEqual(result.strays.map(r => [r.name, r.strayReason]), [['lost', 'broken-parent']]);
  store.get = get;
  const swept = await team.entryManageTeam({ action: 'sweep' });
  assert.deepEqual(swept.sweptNames, []);
  assert.equal(store.get('nested').parentAgentId, 'lost');
});

test('ticket release refuses a different dispatch without changing its hot or cold evidence', t => {
  const { store, file, add } = fixture(t);
  const childSnapshots = [{ agentId: 'child', nodes: [{ archivedHistory: { messages: ['original'] } }] }];
  add('root', { task: { taskId: 'task', childSnapshots, dispatches: [{ requestId: 'first' }] } });
  store.setColdHistoryMode(true);
  const id = claimRosterTree(file, { rootId: 'root', fingerprint: readRosterTree(file, 'root').fingerprint }).id;
  store.db.prepare("UPDATE agents SET body=json_set(body,'$.task.dispatches[0].requestId','later') WHERE id='root'").run();
  assert.throws(() => releaseRosterTicket(file, id), /ticket-tree-generation-changed/);
  const row = store.db.prepare("SELECT body FROM agents WHERE id='root'").get();
  assert.equal(JSON.parse(row.body).cleanupRosterTicket, id);
  assert.equal(JSON.parse(row.body).task.childSnapshots, null);
  assert.deepEqual(JSON.parse(readRosterTree(file, 'root').records.agents[0].body).task.childSnapshots, childSnapshots);
});

test('only an explicit, authorized public kick selects its interrupted single-member operation', async t => {
  const f = fixture(t), { store, dir, add } = f;
  const conversationId = 'recovery-owner', ownerId = ownerIdForSource('antigravity', conversationId);
  const host = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: dir } };
  const lead = add('lead', { ownerId });
  const pending = add('pending', { ownerId, name: 'worker', parentAgentId: 'lead', state: 'cleaning', closed: true,
    cleanupSingleOnly: true, cleanupDestroyIntent: 'unknown' });
  add('survivor', { ownerId, parentAgentId: 'pending' });
  add('foreign', { ownerId: 'outside', name: 'foreign-worker', cleanupSingleOnly: true, cleanupDestroyIntent: 'unknown', closed: true });
  const key = store.saveTaskKey(ownerId, pending.agentId, pending.task.requestId, pending.task.taskId);
  const caller = verifyManagedCaller(store, { agentId: 'lead', taskId: lead.task.taskId, requestId: lead.task.requestId, target: lead.target });
  const managed = { contract: '2.6', [TRUSTED_CALLER]: caller };
  const service = createScopedAgents({ stateDirectory: dir, workspace: dir, idleSessionCleanup: false }, {
    store, startSharedMonitor: async () => true });
  try {
    for (const [selectors, extra] of [[{ name: 'lead/worker' }, host], [{ task_key: key }, managed]]) {
      await assert.rejects(service.manageTeam({ action: 'kick', ...selectors }, extra), { code: 'native-outcome-unconfirmed' });
    }
    assert.throws(() => authorizeManagedTool(store, caller, 'fac_team', { action: 'kick', name: 'foreign-worker' }),
      { code: 'permission-denied' });
    const noSend = cleanupHarness(f, () => assert.fail('ordinary recovery sent native destroy'));
    assert.equal((await noSend.clearRecord(store.get('pending'))).error.code, 'cleanup-single-operation-pending');
    store.db.prepare("UPDATE agents SET body=json_set(body,'$.nativeDestroyed',json('true')) WHERE id='pending'").run();
    store.touched('pending');
    assert.equal((await noSend.clearRecord(store.get('pending'))).error.code, 'cleanup-single-operation-pending');
    assert.equal(store.get('survivor').parentAgentId, 'pending');
  } finally { service.close(); }
});

test('a lost kick receipt retains the single target and its surviving children', async t => {
  const f = fixture(t), { store, add } = f;
  add('root'); add('child', { parentAgentId: 'root' });
  let sends = 0;
  const team = cleanupHarness(f, async () => {
    assert.equal(store.get('root').cleanupDestroyIntent, 'sending');
    assert.equal(store.get('root').cleanupSingleOnly, true);
    assert.equal(Boolean(store.get('child').closed), false);
    sends++;
    throw Object.assign(new Error('lost kick reply'), { uncertain: true });
  });
  await assert.rejects(team.entryManageTeam({ action: 'kick', target: 'root', keepChildren: true }), /lost kick reply/);
  await assert.rejects(team.entryManageTeam({ action: 'kick', target: 'root', keepChildren: true }), { code: 'native-outcome-unconfirmed' });
  assert.equal(sends, 1);
  assert.equal(store.get('child').parentAgentId, 'root');
});

// --- BLK-01..03: an interrupted single-member kick never lets another entry remove its survivors ---

function pendingTree(f, ownerId, intent, state = 'idle') {
  const { store, add } = f;
  const lead = add('lead', { ownerId });
  const pending = add('pending', { ownerId, name: 'worker', parentAgentId: 'lead', state: 'cleaning', closed: true,
    cleanupSingleOnly: true, ...(intent === 'nativeDestroyed' ? { cleanupDestroyIntent: 'sending', nativeDestroyed: true }
      : { cleanupDestroyIntent: intent }) });
  const survivor = add('survivor', { ownerId, parentAgentId: 'pending', state });
  const grand = add('grand', { ownerId, parentAgentId: 'survivor', state });
  return { lead, pending, survivor, grand, all: () => ['lead', 'pending', 'survivor', 'grand'].map(id => store.get(id)) };
}
const survivorsIntact = (store, state = 'idle', ids = ['survivor', 'grand']) => {
  for (const id of ids) {
    const row = store.get(id);
    assert.ok(row, id + ' survives');
    assert.equal(row.closed, undefined, id + ' stays open');
    assert.equal(row.cleanupDestroyIntent, undefined, id + ' has no destroy authorization');
    assert.equal(row.state, state);
  }
  assert.equal(store.get('survivor').parentAgentId, 'pending');
  assert.equal(store.get('grand').parentAgentId, 'survivor');
};

for (const intent of ['unknown', 'ready']) {
  test(`delete, requestCleanup and the cleanup CAS refuse a pending single-member kick (${intent})`, async t => {
    const f = fixture(t), { store, dir, add } = f;
    const conversationId = 'single-owner-' + intent, ownerId = ownerIdForSource('antigravity', conversationId);
    const host = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: dir } };
    const tree = pendingTree(f, ownerId, intent, 'running');
    // A row an older build already closed under that parent: the parent clause must not authorize it.
    const stale = add('stale', { ownerId, parentAgentId: 'pending', state: 'idle', closed: true });
    let destroys = 0;
    const service = createScopedAgents({ stateDirectory: dir, workspace: dir, idleSessionCleanup: false }, {
      store, startSharedMonitor: async () => true,
      backendAdapters: { 'codex-cli': record => fullBackend(record, async () => { destroys++; return { destroyed: true }; }) } });
    try {
      const deleted = await service.delete({ name: 'lead/worker' }, host);
      assert.notEqual(deleted.state, 'removed');
      assert.notEqual(deleted.queued, true);
      assert.equal(deleted.error?.code, 'cleanup-single-operation-pending', JSON.stringify(deleted));
      assert.equal(store.requestCleanup(store.get('pending'), tree.all()), false);
      assert.equal(store.compareAndSetCleanupIntent(store.get('stale'), null, 'ready'), false);
      assert.equal(store.get('stale').cleanupDestroyIntent, undefined);
      assert.equal(destroys, 0);
      survivorsIntact(store, 'running');
      for (const id of ['survivor', 'grand']) {
        const row = store.get(id);
        assert.equal(verifyManagedCaller(store, { agentId: id, taskId: row.task.taskId, requestId: row.task.requestId, target: row.target }).callerAgentId, id);
      }
      const listed = await service.list(host, { scope: 'team' });
      const names = JSON.stringify(listed);
      assert.ok(names.includes('survivor') && names.includes('grand'), names);
      const inspected = await service.inspect({ name: 'lead/worker/survivor', view: 'summary' }, host);
      assert.ok(JSON.stringify(inspected).includes('survivor'));
    } finally { service.close(); }
    assert.ok(stale);
  });
}

test('entryDelete refuses the pending single-member row explicitly without closing its survivors', async t => {
  const f = fixture(t), { store } = f;
  pendingTree(f, 'owner', 'unknown');
  const team = cleanupHarness(f, () => assert.fail('delete sent native destroy'));
  const result = await team.entryDelete({ name: 'pending' }, {});
  assert.equal(result.error?.code, 'cleanup-single-operation-pending');
  assert.notEqual(result.state, 'removed');
  survivorsIntact(store);
});

for (const intent of ['unknown', 'ready', 'nativeDestroyed']) {
  for (const removal of [{ keep_children: false }, { kill_tree: true }, { keepChildren: false }]) {
    test(`a tree-removing kick never selects a pending single-member row (${intent}, ${JSON.stringify(removal)})`, async t => {
      const f = fixture(t), { store, dir } = f;
      const conversationId = 'kick-owner', ownerId = ownerIdForSource('antigravity', conversationId);
      const host = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: dir } };
      pendingTree(f, ownerId, intent);
      let destroys = 0;
      const service = createScopedAgents({ stateDirectory: dir, workspace: dir, idleSessionCleanup: false }, {
        store, startSharedMonitor: async () => true,
        backendAdapters: { 'codex-cli': record => fullBackend(record, async () => { destroys++; return { destroyed: true }; }) } });
      try {
        await assert.rejects(service.manageTeam({ action: 'kick', name: 'lead/worker', ...removal }, host),
          { code: 'cleanup-single-operation-pending' });
        // The pre-2.6 contract selects through named(): the lock refuses it there too.
        const legacy = cleanupHarness(f, async () => { destroys++; return { destroyed: true }; });
        await assert.rejects(legacy.entryManageTeam({ action: 'kick', target: 'pending',
          ...(removal.kill_tree ? { killTree: true } : { keepChildren: false }) }), { code: 'cleanup-single-operation-pending' });
        assert.equal(destroys, 0);
        survivorsIntact(store);
        assert.ok(store.get('pending'));
      } finally { service.close(); }
    });
  }
}

test('strays and sweep keep the idle children of an interrupted single-member kick', async t => {
  const f = fixture(t), { store, add } = f;
  pendingTree(f, 'owner', 'unknown');
  add('orphan', { state: 'idle', parentAgentId: 'gone' });
  let destroys = 0;
  const team = cleanupHarness(f, async () => { destroys++; return { destroyed: true }; });
  const strays = await team.entryManageTeam({ action: 'strays' });
  assert.deepEqual(strays.strays.map(r => [r.name, r.strayReason]), [['orphan', 'broken-parent']]);
  const swept = await team.entryManageTeam({ action: 'sweep' });
  assert.equal(JSON.stringify(swept).includes('survivor'), false, JSON.stringify(swept));
  assert.equal(store.get('orphan'), undefined, 'a real stray is still swept');
  survivorsIntact(store);
  assert.equal(destroys, 1);
});
