import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { originalRosterBody, RosterStore } from '../src/roster-store.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { createScopedMonitor } from '../src/scoped-monitor.mjs';

const page = { messages: [{ text: '相同 archive 🪴' }], hasMore: true };
const snapshot = (agentId, message = page) => ({ agentId, taskId: 'child-task', nodes: [
  { sessionId: 's', archivedHistory: message, status: 'done' }, { sessionId: 's', archivedHistory: null },
  { archivedHistory: message }, { sessionId: 'without' },
] });
const member = agentId => ({ agentId, ownerId: 'owner', name: agentId, target: 'codex-cli', state: 'idle',
  task: { taskId: 'turn', message: 'inline task', childSnapshots: [snapshot('c'), snapshot('c')],
    result: { reply: 'inline result' }, dispatches: [{ requestId: 'run', message: 'inline dispatch' }] },
  observation: { tree: { nodes: snapshot('c').nodes } },
});
const body = (store, id) => store.db.prepare('SELECT body FROM agents WHERE id=?').get(id)?.body;
const exact = (store, id) => originalRosterBody(store.db, 'agents', { id, body: body(store, id) });
const count = (db, table) => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'roster-cold-'));
  const file = path.join(dir, 'roster.sqlite');
  const stores = [];
  const open = () => {
    const store = new RosterStore(file);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const openReader = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    stores.push({ db, close: () => db.close() });
    return db;
  };
  return { file, open, openReader, store: open() };
}

test('migration preserves raw bytes, duplicate and anonymous nodes, inline business text and shared page lifetime', t => {
  const { store, open } = setup(t);
  const record = member('a');
  store.insert(record);
  const other = member('b');
  other.task.childSnapshots = [];
  delete other.observation;
  store.insert(other);
  store.insert({ ...member('c'), task: { taskId: 'turn', childSnapshots: null } });
  const odd = body(store, 'c').replace('{"agentId"', '{  "agentId"');
  store.db.prepare('UPDATE agents SET body=? WHERE id=?').run(odd, 'c');
  const history = { ...record.task, tree: { nodes: snapshot('c').nodes } };
  const historicalSeq = store.appendHistory('a', history);
  const before = ['a', 'b', 'c'].map(id => body(store, id));
  const started = store.setColdHistoryMode(true, { maxRows: 1 });
  assert.equal(started.complete, false);
  const peer = open();
  assert.equal(JSON.parse(body(peer, 'a')).task.childSnapshots, null);
  assert.deepEqual(JSON.parse(body(peer, 'b')).task.childSnapshots, []);
  assert.equal(peer.setColdHistoryMode(true).preservedLegacy, 1);
  assert.deepEqual(['a', 'b', 'c'].map(id => exact(peer, id)), before);
  const hot = peer.get('a');
  assert.equal(hot.task.childSnapshots, null);
  assert.equal(hot.observation.tree.nodes[0].archivedHistory, null);
  assert.equal(hot.task.result.reply, 'inline result');
  assert.equal(hot.task.dispatches[0].message, 'inline dispatch');
  assert.deepEqual(peer.childSnapshots(hot, { history: true }), record.task.childSnapshots);
  assert.equal(peer.childSnapshots(hot)[0].nodes[0].archivedHistory, undefined);
  assert.deepEqual(peer.observationWithHistory(hot), record.observation);
  assert.deepEqual(peer.historyFor('a'), [history]);
  assert.deepEqual(peer.historyTask('a', 'turn'), history);
  assert.equal(peer.db.prepare('SELECT count(*) AS n FROM roster_cold_values WHERE body=?').get(JSON.stringify(page)).n, 1);
  assert.equal(peer.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('agents_parent','agents_lifecycle')").get().n, 0);
  const changes = peer.changed();
  peer.setColdHistoryMode(true);
  assert.equal(peer.changed(), changes);
  peer.db.prepare('DELETE FROM agent_history WHERE agent=? AND seq=?').run('a', historicalSeq);
  assert.deepEqual(peer.childSnapshots(hot, { history: true }), record.task.childSnapshots);
  peer.remove(hot);
  assert.equal(peer.db.prepare('SELECT 1 FROM roster_cold_values WHERE body=?').get(JSON.stringify(page)), undefined);
  assert.equal(peer.setColdHistoryMode(false).complete, true);
  assert.equal(body(peer, 'c'), odd);
  assert.equal(body(peer, 'b'), before[1]);
  assert.equal(count(peer.db, 'roster_cold_refs'), 0);
  assert.equal(count(peer.db, 'roster_cold_values'), 0);
  assert.equal(peer.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('agents_parent','agents_lifecycle')").get().n, 2);
});

test('cross-connection handoff, turn replacement, reparent, reopen and inverse migration retain later writes', t => {
  const { store, open } = setup(t);
  const peer = open();
  store.insert(member('p'));
  store.setColdHistoryMode(true);
  const stale = store.get('p');
  const freshArchive = snapshot('c2', { messages: [{ text: 'later' }], hasMore: false });
  peer.saveChildSnapshot('p', 'turn', freshArchive);
  assert.equal(peer.saveChildSnapshot('p', 'wrong', snapshot('lost')), false);
  const beforeReplay = peer.changed();
  peer.saveChildSnapshot('p', 'turn', freshArchive);
  assert.equal(peer.changed(), beforeReplay);
  stale.lastEventAt = 'new-event';
  assert.equal(store.save(stale), true);
  const expected = [...member('p').task.childSnapshots, freshArchive];
  assert.deepEqual(store.childSnapshots(store.get('p'), { history: true }), expected);
  peer.insert({ ...member('parent'), ownerId: 'owner-two' });
  peer.reparentAgent('p', 'parent');
  stale.lastEventAt = 'later-event';
  assert.equal(store.save(stale), true);
  assert.equal(store.get('p').parentAgentId, 'parent');
  const prior = peer.get('p');
  const next = { ...prior, observation: undefined, task: { taskId: 'next', requestId: 'next-run', childSnapshots: [snapshot('next-child')] } };
  assert.equal(peer.replaceTask(next, prior, { ...prior.task }), true);
  stale.stale = 'must fail';
  assert.equal(store.save(stale), false);
  assert.deepEqual(store.historyTask('p', 'turn').childSnapshots, expected);
  assert.equal(store.get('p').task.childSnapshots, null);
  assert.deepEqual(store.childSnapshots(store.get('p'), { history: true }), next.task.childSnapshots);
  assert.equal(peer.setColdHistoryMode(false, { maxRows: 1 }).complete, false);
  const during = store.get('parent');
  during.extra = 'new business write during rollback';
  assert.equal(store.save(during), true);
  const submission = { id: 'post-split', agentId: 'p', ownerId: 'owner', taskId: 'next', kind: 'report', message: 'new report', final: false };
  store.enqueueSubmission(submission);
  store.insert(member('added'));
  const reopened = open();
  assert.equal(reopened.setColdHistoryMode(false).complete, true);
  assert.equal(reopened.get('parent').extra, during.extra);
  assert.deepEqual(reopened.get('parent').observation.tree.nodes[0].archivedHistory, page);
  assert.deepEqual(reopened.get('added').task.childSnapshots, member('added').task.childSnapshots);
  assert.deepEqual(reopened.get('p').task.childSnapshots, next.task.childSnapshots);
  assert.deepEqual(reopened.historyFor('p')[0].childSnapshots, expected);
  assert.equal(reopened.submissions('p', 'next')[0].message, submission.message);
  const key = reopened.taskKeyForRequest('owner', 'next-run', 'p');
  assert.equal(reopened.resolveTaskKey('owner', key).taskId, 'next');
  assert.equal(count(reopened.db, 'roster_cold_values'), 0);
  const changed = reopened.changed();
  reopened.setColdHistoryMode(false);
  assert.equal(reopened.changed(), changed);
});

test('a lightweight observed node follows its immutable child position across concurrent archive replacement and rollback', t => {
  const { store, open } = setup(t);
  const peer = open();
  const record = member('a');
  record.task.childSnapshots = [snapshot('c')];
  delete record.observation;
  store.insert(record);
  store.setColdHistoryMode(true);
  const observed = store.get('a');
  const compose = () => ({ tree: { nodes: store.childSnapshots(store.get('a'))[0].nodes.map(n => ({
    ...n, sessionId: 'child:' + (n.sessionId ?? 'anonymous'), archived: true,
  })) } });
  observed.observation = compose();
  const later = { messages: ['new archive'], hasMore: false };
  peer.saveChildSnapshot('a', 'turn', snapshot('c', later));
  assert.equal(store.save(observed), true);
  assert.deepEqual(store.observationWithHistory(store.get('a')).tree.nodes[0].archivedHistory, later);
  const stale = store.get('a');
  stale.observation = compose();
  const last = { messages: ['at rollback'], hasMore: true };
  peer.saveChildSnapshot('a', 'turn', snapshot('c', last));
  peer.setColdHistoryMode(false);
  stale.other = 'changed';
  assert.equal(store.save(stale), true);
  assert.deepEqual(store.get('a').observation.tree.nodes[0].archivedHistory, last);

  store.setColdHistoryMode(true);
  const explicitNull = snapshot('c', null);
  store.saveChildSnapshot('a', 'turn', explicitNull);
  assert.deepEqual(store.childSnapshots(store.get('a'), { history: true }), [explicitNull]);
});

test('a frozen reader sees the old commit, writer contention yields, and an interrupted row rolls back', t => {
  const { store, open, openReader, file } = setup(t);
  store.insert(member('p'));
  const before = body(store, 'p');
  const reader = openReader();
  reader.exec('BEGIN');
  assert.equal(reader.prepare('SELECT body FROM agents').get().body, before);
  const locker = open();
  locker.db.exec('BEGIN IMMEDIATE');
  const start = performance.now();
  assert.equal(store.setColdHistoryMode(true).deferred, 'database-busy');
  assert.ok(performance.now() - start < 15000);
  locker.db.exec('ROLLBACK');
  const source = new URL('../src/roster-store.mjs', import.meta.url).href;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {RosterStore} from ${JSON.stringify(source)};
    const store = new RosterStore(process.argv[1]);
    store.db.function('cut_power', () => process.exit(38));
    store.db.exec("CREATE TEMP TRIGGER stop_at_hot_update BEFORE UPDATE OF body ON agents BEGIN SELECT cut_power(); END");
    store.setColdHistoryMode(true);
  `, file], { timeout: 10000, windowsHide: true, encoding: 'utf8' });
  assert.equal(killed.status, 38, killed.stderr);
  assert.equal(body(store, 'p'), before);
  assert.equal(count(store.db, 'roster_cold_values'), 0);
  assert.equal(store.setColdHistoryMode(true).checkpointDeferred, true);
  assert.equal(reader.prepare('SELECT body FROM agents').get().body, before);
  reader.exec('COMMIT');
  assert.equal(store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(exact(store, 'p'), before);
});

test('identity and self-heal reads, GC and bounded LRU work before migration', t => {
  const { store, open } = setup(t);
  const stamp = '2020-01-01T00:00:00.000Z';
  for (let i = 0; i < 10; i++) store.insert({ ...member('m' + i), createdAt: stamp, worktreePath: 'protected' });
  store.insert({ ...member('old'), createdAt: stamp });
  store.list = () => { throw new Error('unbounded list'); };
  assert.equal(store.hasMonitorSelfHealWork(), false);
  store.saveBackendState('m1', { request: 'x' });
  assert.equal(store.hasMonitorSelfHealWork(), true);
  assert.equal(store.listMemberIdentities().every(row => !('observation' in row) && row.task.taskId === 'turn'), true);
  for (let i = 0; i < 8; i++) store.get('m' + i);
  store.get('m0');
  store.get('m8');
  assert.equal(store.bodies.size, 8);
  assert.equal(store.bodies.has('m0'), true);
  assert.equal(store.bodies.has('m1'), false);
  const peer = open();
  peer.db.prepare("UPDATE agents SET body=json_set(body,'$.big',?) WHERE id=?").run('界'.repeat(400000), 'm0');
  assert.equal(store.get('m0').big.length, 400000);
  assert.equal(store.bodies.has('m0'), false);
  const biggest = store.get('m2');
  for (const size of [100000, 320000, 120000]) {
    biggest.payload = 'x'.repeat(size);
    assert.equal(store.save(biggest), true);
    assert.ok(store.bodies.bytes <= 1024 * 1024);
    assert.equal(store.bodies.bytes, [...store.bodies.values()].reduce((sum, e) => sum + Math.max(Buffer.byteLength(e.text), e.text.length * 2), 0));
  }
  store.bodies.clear();
  assert.equal(store.bodies.bytes, 0);
  assert.deepEqual(store.gcStaleAgents().map(r => r.agentId), ['old']);
});

// --- T1-BLK-01: observe() must read every child snapshot saved before it starts ---

function observeHarness(store) {
  const backend = record => ({
    labels: { host: 'test' },
    probe: async () => ({ identity: {}, methods: [] }),
    observe: async () => ({ sessionId: record.sessionId, taskId: record.task?.taskId, running: false,
      tree: { settled: true, running: false, nodes: [{ sessionId: record.sessionId, status: 'idle', changes: [] }] } }),
  });
  return createScopedMonitor({ config: {}, store, checkHost: async record => backend(record),
    backendFor: async record => backend(record) });
}
const kidSnapshot = (agentId, text) => ({ agentId, taskId: 'kid-task', nodes: [
  { sessionId: 'native-' + agentId, status: 'done', changes: [{ path: agentId + '.txt', operation: 'write' }],
    archivedHistory: { messages: [{ text }], hasMore: false } }] });
const archivedOf = composed => composed.tree.nodes.filter(node => node.archived).map(node => node.sessionId).sort();

for (const cold of [false, true]) {
  test(`observe reads same- and cross-connection child snapshots saved after the parent was loaded (${cold ? 'active cold' : 'legacy'})`, async t => {
    const { store, open } = setup(t);
    const peer = open();
    store.insert({ agentId: 'parent', ownerId: 'owner', name: 'parent', sessionId: 'session-parent', target: 'codex-cli',
      state: 'running', task: { taskId: 'turn', state: 'running', dispatches: [] } });
    if (cold) assert.equal(store.setColdHistoryMode(true).complete, true);
    const monitor = observeHarness(store);
    // A quiet observation of a freshly read body never re-reads it.
    const reads = [];
    const get = store.get.bind(store);
    store.get = id => { reads.push(id); return get(id); };
    let parent = get('parent');
    assert.equal(store.isCurrentBody(parent), true);
    assert.deepEqual(archivedOf(await monitor.observe(parent)), []);
    assert.deepEqual(reads, []);
    for (const [writer, kids] of [[store, ['first']], [peer, ['first', 'second']], [store, ['first', 'second', 'third']]]) {
      const kid = kids.at(-1);
      parent = get('parent');
      writer.saveChildSnapshot('parent', 'turn', kidSnapshot(kid, kid + ' history 🪴'));
      assert.equal(store.isCurrentBody(parent), false, 'a snapshot written after the read makes the copy stale');
      const composed = await monitor.observe(parent);
      assert.deepEqual(archivedOf(composed), kids.map(id => `${id}:native-${id}`).sort());
      for (const id of kids) {
        const node = composed.tree.nodes.find(item => item.sessionId === `${id}:native-${id}`);
        assert.deepEqual(node.changes, [{ path: id + '.txt', operation: 'write' }]);
        assert.ok(node.archivePageHash, 'the archived page is identified');
      }
      const restored = store.childSnapshots(store.get('parent'), { history: true });
      assert.deepEqual(restored.map(item => item.nodes[0].archivedHistory.messages[0].text), kids.map(id => id + ' history 🪴'));
    }
    // A record whose save could not prove it is the stored body is never trusted.
    const stale = get('parent');
    peer.saveChildSnapshot('parent', 'turn', kidSnapshot('fourth', 'fourth history'));
    assert.equal(store.save(stale), true);
    assert.equal(store.isCurrentBody(stale), false);
    assert.equal(archivedOf(await monitor.observe(stale)).length, 4);
  });

  test(`a three-level once cleanup keeps the grandchild tree, changes and history in the root (${cold ? 'active cold' : 'legacy'})`, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'once-tree-'));
    const store = new RosterStore(path.join(dir, 'roster.sqlite'));
    const owner = ownerIdForSource('antigravity', 'once-tree-owner');
    const host = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'once-tree-owner', workspace: dir } };
    const destroyed = [];
    const adapter = record => ({
      labels: { host: 'test' },
      create: async () => ({ sessionId: record.sessionId }), beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1 }),
      answer: async () => ({ consumedQuestionIds: [] }), deliver: async () => ({ accepted: true }), receipt: async () => undefined,
      turn: async () => ({ state: 'ended' }), models: async () => ({ groups: [] }), model: async () => undefined,
      selectModel: async () => ({ accepted: true }), cancel: async () => ({ cancelRequested: true }), cursor: async () => ({ offset: 0 }),
      probe: async () => ({ identity: { workspace: dir }, methods: [], treeProtocol: 1, reportProtocol: 1 }),
      observe: async () => ({ sessionId: record.sessionId, taskId: record.task?.taskId, running: false, questions: [], reports: [],
        tree: { settled: true, running: false, nodes: [{ sessionId: record.sessionId, parentSessionId: null, name: record.name,
          status: 'idle', activity: 'idle', changes: [{ path: record.name + '.txt', operation: 'write' }], coverage: 'Observed' }] } }),
      history: async ({ targetSessionId }) => ({ messages: [{ role: 'assistant', content: 'history:' + targetSessionId }], hasMore: false }),
      destroy: async () => { destroyed.push(record.agentId); return { destroyed: true }; },
    });
    const service = createScopedAgents({ stateDirectory: dir, workspace: dir, idleSessionCleanup: false }, {
      store, startSharedMonitor: async () => true, backendAdapters: { 'codex-cli': adapter } });
    t.after(() => { service.close(); if (store.db.isOpen) store.close(); rmSync(dir, { recursive: true, force: true }); });
    const add = (agentId, values) => store.insert({ agentId, ownerId: owner, name: agentId, sessionId: 'session-' + agentId,
      target: 'codex-cli', workspace: dir, state: 'idle', created: true, lifetime: 'once',
      task: { taskId: agentId + '-task', state: 'completed', dispatches: [], answers: [], reports: [] }, ...values });
    add('g', { lifetime: 'persistent' });
    add('c', { parentAgentId: 'g' });
    add('gc', { parentAgentId: 'c' });
    if (cold) assert.equal(store.setColdHistoryMode(true).complete, true);
    const queued = await service.delete({ name: 'g/c' }, host);
    assert.equal(queued.queued, true, JSON.stringify(queued));
    const removed = await service.poll('c');
    assert.equal(store.get('c'), undefined, JSON.stringify(removed));
    assert.equal(store.get('gc'), undefined);
    assert.deepEqual(destroyed.sort(), ['c', 'gc']);
    const [snapshot] = store.childSnapshots(store.get('g'), { history: true });
    assert.equal(snapshot.agentId, 'c');
    const byName = Object.fromEntries(snapshot.nodes.map(node => [node.name, node]));
    assert.deepEqual(Object.keys(byName).sort(), ['c', 'gc']);
    assert.deepEqual(byName.gc.changes, [{ path: 'gc.txt', operation: 'write' }]);
    assert.equal(byName.gc.archivedHistory.messages[0].content, 'history:session-gc');
    assert.equal(byName.c.archivedHistory.messages[0].content, 'history:session-c');
  });
}
