import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { createRosterCleanup } from '../src/cleanup-roster.mjs';
import { claimRosterTree, readInventoryTrees, readRosterTree } from '../src/cleanup-roster-transaction.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

test('explicit cold activation and rollback preserve the original UTF-8 cleanup evidence', t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const page = { messages: [{ text: 'preserved archive' }], hasMore: false };
  const node = { sessionId: 'old-session', archivedHistory: page };
  const snapshots = [{ agentId: 'child', taskId: 'old-task', nodes: [node] }];
  const record = { agentId: 'parent', ownerId: 'owner', name: 'parent', state: 'idle',
    target: 'codex-cli', task: { taskId: 'task', childSnapshots: snapshots, message: 'keep inline' },
    observation: { tree: { nodes: [node] } } };
  store.insert(record);
  const read = () => store.db.prepare('SELECT body FROM agents WHERE id=?').get(record.agentId).body;
  const before = read();
  assert.deepEqual(JSON.parse(before).task.childSnapshots, snapshots);
  store.setColdHistoryMode(true);
  const hot = JSON.parse(read());
  assert.equal(hot.task.childSnapshots, null);
  assert.equal(hot.observation.tree.nodes[0].archivedHistory, null);
  assert.equal(hot.task.message, 'keep inline');
  assert.deepEqual(store.childSnapshots(store.get('parent'), { history: true }), snapshots);
  const changes = store.db.prepare('SELECT total_changes() AS n').get().n;
  store.setColdHistoryMode(true);
  assert.equal(store.db.prepare('SELECT total_changes() AS n').get().n, changes);
  store.setColdHistoryMode(false);
  assert.equal(read(), before);
});

function phaseARoster(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roster-query-plan-'));
  const filename = join(dir, 'roster.sqlite');
  const store = new RosterStore(filename);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(store.db.prepare(`SELECT name FROM sqlite_schema WHERE type='index'
    AND name IN ('agents_parent','agents_parent_v2') ORDER BY name`).all().map(row => row.name),
  ['agents_parent', 'agents_parent_v2']);
  return { filename, store };
}

test('all four automatic cleanup holds seek roster rows by agent', t => {
  const { store } = phaseARoster(t);
  const prepare = t.mock.method(store.db, 'prepare');
  assert.deepEqual(store.autoCleanupHold('root'), { pending: 0, blocked: 0 });
  const queries = prepare.mock.calls.map(call => call.arguments[0]);
  assert.equal(queries.length, 4);
  const plans = queries.map(sql => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('root')
    .map(row => row.detail).join('\n'));
  for (const [index, plan] of plans.entries()) t.diagnostic(`Cleanup hold ${index + 1}\n${plan}`);
  assert.match(plans[3], /^SEARCH h USING PRIMARY KEY \(agent=\?\)$/m);
  for (const plan of plans) {
    assert.doesNotMatch(plan, /^SCAN (?!tree\b|rounds\b|CONSTANT ROW\b)/m);
  }
});

function monitorRoster(t) {
  const stateDirectory = mkdtempSync(join(tmpdir(), 'roster-board-poll-'));
  const store = new RosterStore(':memory:');
  const deliveries = [];
  const model = { provider: 'fixture', model: 'alpha' };
  const adapter = {
    ...Object.fromEntries(BACKEND_METHODS.map(method => [method, async () => assert.fail(`Unexpected ${method}`)])),
    probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1 }),
    observe: async () => ({ running: false, reports: [], questions: [], tree: { running: false, settled: true, nodes: [] } }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => model,
    models: async () => ({ groups: [], default: model, routableProviders: ['fixture'] }),
    deliver: async input => {
      assert.equal(input.writeBlockReason(), undefined);
      deliveries.push(input.requestId);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId };
    },
  };
  const service = createScopedAgents({ stateDirectory, idleSessionCleanup: false, agentAutoCleanup: false }, {
    store, startSharedMonitor: async () => true,
    backendAdapters: { 'codex-cli': () => adapter },
    checkWorkerCapacity: async () => {},
  });
  t.after(async () => {
    await service.drainPolls();
    service.close();
    rmSync(stateDirectory, { recursive: true, force: true });
  });
  const add = (agentId, state, fields = {}) => {
    const record = { agentId, name: agentId, ownerId: 'owner', state, target: 'codex-cli',
      sessionId: 'session-' + agentId, created: true, lifetime: 'persistent', workspace: stateDirectory,
      task: { taskId: 'task-' + agentId, state, reports: [], dispatches: [], answers: [] }, ...fields };
    store.insert(record);
    return record;
  };
  const post = (record, fields = {}) => store.postBoardMessage({ rootOwnerId: record.ownerId, text: 'Board update',
    routed: [{ action: 'deferred', targetAgentId: record.agentId, taskId: record.task.taskId }], ...fields });
  return { store, service, add, post, deliveries };
}

test('monitor closes all stale board routes without waking terminal targets', async t => {
  const { store, service, add, post } = monitorRoster(t);
  const retry = { nextAttemptAt: Date.now() + 60_000 };
  const author = add('author', 'running', retry);
  const otherParent = add('other-parent', 'running', retry);
  const cases = [
    ['closed', 'idle', { closed: true }], ['cleanup-failed', 'cleanup_failed'],
    ['cancelled', 'cancelled'], ['failed', 'failed'], ['task-changed', 'running'],
    ['outside-branch', 'delivery_pending', { parentAgentId: author.agentId }], ['wrong-owner', 'running'],
  ];
  for (const [name, state, fields] of cases) {
    const record = add(name, state, { nextAttemptAt: Date.now() + 60_000, ...fields });
    if (fields?.closed) {
      store.saveAgentStub({ agentId: record.agentId, name, agentPath: name, target: record.target,
        rootOwnerId: record.ownerId, ownerId: record.ownerId });
    }
    for (let n = 0; n < 2; n++) post(record, name === 'outside-branch' ? { authorAgentId: author.agentId } : {});
  }
  store.reparentAgent('outside-branch', otherParent.agentId);
  store.db.exec("UPDATE team_board_routes SET taskId='previous-task' WHERE targetAgent='task-changed'");
  store.db.exec("UPDATE team_board_routes SET rootOwner='other-owner' WHERE targetAgent='wrong-owner'");
  const save = t.mock.method(store, 'save');
  const replace = t.mock.method(store, 'replaceTask');
  assert.equal(store.boardRouteAgents().length, cases.length);
  await service.monitorScan();
  await yieldToIO();
  assert.deepEqual(store.boardRouteAgents(), []);
  for (const [agentId] of cases) await service.poll(agentId);
  const routes = store.listBoardMessages('owner').messages.flatMap(message => message.routed);
  assert.equal(routes.length, cases.length * 2);
  for (const route of routes) assert.deepEqual({ action: route.action, error: route.error },
    { action: 'failed', error: { code: 'board-route-stale' } });
  assert.equal(replace.mock.callCount(), 0);
  assert.deepEqual(save.mock.calls.filter(call => cases.some(([id]) => id === call.arguments[0].agentId)), []);
});

test('valid deferred routes wait for real debt and ignore historical running dispatches', async t => {
  const { store, service, add, post, deliveries } = monitorRoster(t);
  const record = add('settled', 'idle');
  record.task.state = 'completed';
  record.task.reportProtocol = 1;
  record.task.result = { state: 'completed' };
  record.task.reports = [{ id: 'final', final: true, treeSettledConfirmed: true, delivery: { state: 'delivered' } }];
  record.task.dispatches = [{ requestId: 'old-request', state: 'running', accepted: true }];
  record.observation = { questions: [{ id: 'question', state: 'pending' }], tree: { settled: true } };
  record.task.questionNotices = { question: { state: 'delivered' } };
  store.save(record);
  post(record);
  const retryAt = Date.now() + 60_000;
  const running = add('running', 'running', { nextAttemptAt: retryAt });
  post(running);

  const save = t.mock.method(store, 'save');
  const replace = t.mock.method(store, 'replaceTask');
  assert.equal(await service.monitorScan(), false);
  await service.poll(record.agentId);
  await yieldToIO();
  assert.equal(service.releaseWakeAt(), retryAt);
  assert.equal(await service.monitorScan({ sweep: false }), false);
  assert.equal(deliveries.length, 0);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(replace.mock.callCount(), 0);
  assert.deepEqual(store.boardRouteAgents().sort(), [running.agentId, record.agentId]);

  const settled = store.get(record.agentId);
  settled.observation.questions = [];
  store.save(settled);
  save.mock.resetCalls();
  replace.mock.mockImplementationOnce(() => false);
  await service.poll(record.agentId);
  assert.equal(replace.mock.callCount(), 1, 'the historical running dispatch cannot block a new turn');
  assert.equal(save.mock.callCount(), 0, 'an unconsumed route cannot re-settle the finished round');
  const [route] = store.boardRoutes(record.agentId);
  await service.poll(record.agentId);
  assert.notEqual(store.get(record.agentId).task.taskId, record.task.taskId);
  assert.deepEqual(deliveries, [route.requestId]);
  assert.deepEqual(store.boardRouteAgents(), [running.agentId]);
  assert.equal(store.listBoardMessages('owner').messages[0].routed[0].action, 'woken');
});

test('board recovery resumes the task written before its first dispatch was saved', async t => {
  const { store, service, add, post, deliveries } = monitorRoster(t);
  const replace = t.mock.method(store, 'replaceTask');
  const expected = [];
  for (const [name, urgent, allowed] of [['ordinary', false, true], ['urgent', true, true], ['wrong-owner', false, false]]) {
    const previous = add(name, 'idle');
    post(previous, { urgent });
    const [route] = store.boardRoutes(name);
    const task = { taskId: 'resumed-' + name, requestId: route.requestId, state: 'starting', startedAt: new Date().toISOString(),
      message: 'Board update', mode: 'steer', boardOnly: true, boardAction: urgent ? 'woken-urgent' : 'woken',
      reports: [], answers: [], dispatches: [], modelSelection: null };
    assert.equal(store.replaceTask({ ...previous, state: 'running', task }, previous, previous.task,
      { existingIntake: true, boardRoute: route }), true);
    if (allowed) expected.push(route.requestId);
    else store.db.prepare('UPDATE team_board_routes SET rootOwner=? WHERE requestId=?').run('other-owner', route.requestId);
  }
  for (const name of ['ordinary', 'urgent', 'wrong-owner']) {
    await service.poll(name);
    await service.poll(name);
  }
  assert.deepEqual(deliveries, expected);
  assert.equal(replace.mock.callCount(), 3, 'recovery keeps the already committed tasks');
  assert.deepEqual(store.boardRouteAgents(), []);
  const routes = store.listBoardMessages('owner').messages.map(message => message.routed[0]);
  assert.deepEqual(routes.map(route => route.action), ['woken', 'woken-urgent', 'failed']);
  assert.equal(routes[2].error.code, 'board-route-stale');
  for (const route of routes.slice(0, 2)) assert.ok(route.taskKey);
});

test('terminal nonurgent board routes close queued intents and preserve dispatch receipts', async t => {
  const { store, service, add, post, deliveries } = monitorRoster(t);
  for (const state of ['cancelled', 'failed']) {
    const record = add(state, 'running');
    for (const dispatch of [
      { state: 'queued', accepted: false },
      { state: 'completed', accepted: true, boardAction: 'woken' },
      { state: 'failed', accepted: false, error: { code: 'fixture-refused' } },
    ]) {
      post(record);
      const route = store.boardRoutes(state).at(-1);
      record.task.dispatches.push({ requestId: route.requestId, kind: 'board', ...dispatch });
    }
    record.state = record.task.state = state;
    store.save(record);
  }
  const save = t.mock.method(store, 'save');
  await service.monitorScan();
  await yieldToIO();
  assert.deepEqual(store.boardRouteAgents(), []);
  await service.poll('cancelled');
  await service.poll('failed');
  const routes = store.listBoardMessages('owner').messages.map(({ routed: [route] }) => [route.action, route.error?.code]);
  const expected = [['failed', 'board-route-stale'], ['woken', undefined], ['failed', 'fixture-refused']];
  assert.deepEqual(routes, [...expected, ...expected]);
  assert.deepEqual(deliveries, []);
  assert.equal(save.mock.callCount(), 0);
});

test('a completed persistent member can take a deferred board route without resettling its round', async t => {
  const { store, service, add, post, deliveries } = monitorRoster(t);
  const record = add('historical-completed', 'completed');
  record.task.reportProtocol = 1;
  record.task.result = { state: 'completed' };
  record.task.reports = [{ id: 'final', final: true, treeSettledConfirmed: true, delivery: { state: 'delivered' } }];
  record.task.dispatches = [{ requestId: 'historical-request', state: 'running', accepted: true }];
  record.observation = { questions: [{ id: 'question', state: 'pending' }], tree: { settled: true } };
  record.task.questionNotices = { question: { state: 'delivered' } };
  store.save(record);
  post(record);
  const [route] = store.boardRoutes(record.agentId);
  const save = t.mock.method(store, 'save');
  const replace = t.mock.method(store, 'replaceTask');
  await service.monitorScan();
  await service.poll(record.agentId);
  await yieldToIO();
  assert.equal(replace.mock.callCount(), 0, 'an unanswered question still gates the route');
  assert.equal(save.mock.callCount(), 0);

  const settled = store.get(record.agentId);
  settled.observation.questions = [];
  store.save(settled);
  save.mock.resetCalls();
  replace.mock.mockImplementationOnce(() => false);
  await service.poll(record.agentId);
  assert.equal(save.mock.callCount(), 0, 'a failed replacement must leave the completed row quiet');
  await service.monitorScan();
  await service.poll(record.agentId);
  await service.poll(record.agentId);
  assert.deepEqual(deliveries, [route.requestId]);
  assert.equal(replace.mock.callCount(), 2, 'the monitor retries the replacement once');
  assert.deepEqual(store.boardRouteAgents(), []);
  assert.equal(store.listBoardMessages('owner').messages[0].routed[0].action, 'woken');
});

test('all seven Phase A recursive roster queries seek agents_parent_v2 with the legacy index present', t => {
  const { filename, store } = phaseARoster(t);
  const ownerId = 'owner';
  const parent = { agentId: 'parent', ownerId, name: 'parent', state: 'idle', target: 'codex-cli',
    task: { taskId: 'task' } };
  const peerPair = store.db.prepare('INSERT INTO team_board_peer_pairs VALUES (?,?,?,?,?)');
  for (const [agentId, parentAgentId] of [['parent'], ['child', 'parent'], ['grandchild', 'child'], ['unrelated']]) {
    store.insert({ ...parent, agentId, name: agentId, parentAgentId });
    if (agentId !== 'unrelated') peerPair.run(ownerId, agentId, 'unrelated', agentId, 1);
  }

  // Capture the SQL from the callers, including the cleanup reader's separate connection.
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  assert.deepEqual(readRosterTree(filename, parent.agentId).treeIds, ['child', 'grandchild', 'parent']);
  store.postBoardMessage({ rootOwnerId: ownerId, authorAgentId: parent.agentId, text: 'Reset peer pairs' });
  const pairs = store.db.prepare('SELECT firstAgent,secondAgent FROM team_board_peer_pairs').all();
  assert.deepEqual(pairs.map(row => [row.firstAgent, row.secondAgent]), [['parent', 'unrelated']]);

  assert.equal(store.claimAutoCleanup(parent), true);
  const closed = store.db.prepare("SELECT id FROM agents WHERE json_extract(body,'$.autoCleanupClosed')=1 ORDER BY id").all();
  assert.deepEqual(closed.map(row => row.id), ['child', 'grandchild', 'parent']);
  store.db.exec(`UPDATE agents SET body=json_set(body,'$.expired.retainBody',json('true'))
    WHERE id IN ('grandchild','unrelated')`);
  assert.deepEqual(store.autoCleanupHold(parent.agentId), { pending: 0, blocked: 1 });

  const statements = [...new Set(prepare.mock.calls.map(call => call.arguments[0]))];
  for (const [cte, alias, count, bindings] of [
    ['tree', 'child', 5, [parent.agentId]],
    ['descendants', 'agent', 1, [parent.agentId, ownerId, parent.agentId, parent.agentId]],
    ['subtree', 'child', 1, [parent.agentId]],
  ]) {
    const queries = statements.filter(sql => sql.startsWith(`WITH RECURSIVE ${cte}(id)`));
    assert.equal(queries.length, count, cte);
    for (const sql of queries) {
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings).map(row => row.detail);
      assert.doesNotMatch(plan.join('\n'), /^SCAN (?:child|agent|agents|a)\b/m);
      const parentLookups = plan.filter(detail => new RegExp(`^SEARCH ${alias}\\b`).test(detail));
      t.diagnostic(`${cte}: ${parentLookups.join(' | ')}`);
      assert.ok(parentLookups.some(detail => new RegExp(
        `^SEARCH ${alias} USING (?:COVERING )?INDEX agents_parent_v2 \\(<expr>=\\?\\)$`).test(detail)), plan.join('\n'));
      for (const detail of parentLookups) assert.match(detail, new RegExp(
        `^SEARCH ${alias} USING (?:COVERING )?INDEX agents_parent_v2 \\(`));
    }
  }
});

for (const legacyIndex of [false, true]) {
  test(`direct cleanup reads and claims a numeric parent tree ${legacyIndex ? 'with the legacy index' : 'without parent indexes'}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-cleanup-legacy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const filename = join(dir, 'roster.sqlite');
    const db = new DatabaseSync(filename);
    const schema = () => db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all();
    try {
      db.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE owners (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        INSERT INTO owners VALUES ('owner','{}');
        INSERT INTO agents VALUES ('42','owner','root','{}'),
          ('child','owner','child','{"parentAgentId":42}'),
          ('grandchild','owner','grandchild','{"parentAgentId":"child"}'),
          ('other','owner','other','{}');`);
      if (legacyIndex) db.exec(`CREATE INDEX agents_parent ON agents(json_extract(body,'$.parentAgentId'),name)`);
      const originalSchema = schema();
      const order = ['42', 'child', 'grandchild'];
      const tree = readRosterTree(filename, '42');
      assert.deepEqual(tree.treeIds, order);
      const inventory = readInventoryTrees(filename, '42');
      assert.equal(inventory.complete, true);
      assert.deepEqual(inventory.trees.map(({ rootId, order }) => [rootId, order]), [['42', order]]);
      assert.equal(inventory.trees[0].rosterFingerprint, tree.fingerprint);

      const cleanup = createRosterCleanup({ stateDirectory: dir });
      const targeted = await cleanup.inventory({ agentId: '42' });
      assert.equal(targeted.complete, true, targeted.reason);
      assert.equal(targeted.items.length, 1);
      const item = targeted.items[0];
      assert.deepEqual(item.records.map(record => record.agentId), order);
      assert.equal(item.rosterFingerprint, tree.fingerprint);
      const full = await cleanup.inventory();
      assert.equal(full.complete, true, full.reason);
      assert.deepEqual(full.items.find(entry => entry.id === '42'), item);
      assert.deepEqual(schema(), originalSchema);

      const ticket = claimRosterTree(filename, { rootId: '42', fingerprint: item.rosterFingerprint });
      assert.equal(ticket.status, 'claimed');
      assert.deepEqual(JSON.parse(ticket.tree_ids), order);
      assert.deepEqual(db.prepare("SELECT id FROM agents WHERE json_extract(body,'$.cleanupRosterTicket')=? ORDER BY id")
        .all(ticket.id).map(row => row.id), order);
      assert.deepEqual(schema().filter(row => row.name.startsWith('agents_parent')),
        originalSchema.filter(row => row.name.startsWith('agents_parent')));
    } finally { db.close(); }
  });
}

test('Phase A cleanup preserves numeric parent affinity while board pair resets preserve the original comparison', t => {
  const { filename, store } = phaseARoster(t);
  const ownerId = 'owner';
  const record = { ownerId, state: 'idle', target: 'codex-cli', task: { taskId: 'task' } };
  const cases = [
    ['42', '42', true],
    ['42.0', '42', false],
    ['42.0', '42.0', true],
    ['042', '42', false],
    ['42.5', '42.5', true],
    ['1.23456789012346', '1.234567890123456', true],
    ['-1.23456789012346', '-1.234567890123456', true],
    ['1.79769313486232e+308', '1.7976931348623157e308', true],
    ['4.94065645841247e-324', '5e-324', true],
    ['Inf', '1e400', true],
    ['-Inf', '-1e400', true],
    ['-42', '-42', true],
    ['0', '0', true],
    ['1', 'true', true],
    ['text', '"text"', true],
  ];
  const addParent = store.db.prepare("UPDATE agents SET body=json_set(body,'$.parentAgentId',json(?)) WHERE id=?");
  const pair = store.db.prepare('INSERT INTO team_board_peer_pairs VALUES (?,?,?,?,?)');
  const originalTree = store.db.prepare(`WITH RECURSIVE subtree(id) AS (
    SELECT id FROM agents WHERE id=?
    UNION SELECT child.id FROM subtree JOIN agents AS child ON json_extract(child.body,'$.parentAgentId')=subtree.id
  ) SELECT id FROM subtree ORDER BY id`);
  const originalPairReset = store.db.prepare(`WITH RECURSIVE descendants(id) AS (
      SELECT ? UNION
      SELECT agent.id FROM descendants JOIN agents AS agent ON json_extract(agent.body,'$.parentAgentId')=descendants.id
      UNION SELECT stub.agentId FROM descendants JOIN team_agent_stubs AS stub ON stub.parentAgentId=descendants.id
    ) DELETE FROM team_board_peer_pairs WHERE rootOwner=? AND (
      firstAgent IN (SELECT id FROM descendants WHERE id<>?) OR secondAgent IN (SELECT id FROM descendants WHERE id<>?)
    )`);
  const pairs = () => store.db.prepare(`SELECT firstAgent FROM team_board_peer_pairs
    WHERE rootOwner=? ORDER BY firstAgent`).all(ownerId).map(row => row.firstAgent);
  for (const [id, parentJson, matches] of cases) {
    const root = { ...record, agentId: id, name: id };
    const child = `child-of-${id}`;
    const grandchild = `grandchild-of-${id}`;
    store.insert(root);
    store.insert({ ...record, agentId: child, name: child });
    addParent.run(parentJson, child);
    store.insert({ ...record, agentId: grandchild, name: grandchild, parentAgentId: child });
    store.db.prepare(`INSERT INTO supplements(requestId,owner,agent,session,task,message,status,created)
      VALUES (?,?,?,'session','task','keep','queued','2000-01-01')`).run(child, ownerId, child);

    assert.deepEqual(store.autoCleanupHold(id), { pending: Number(matches), blocked: 0 }, id);
    const treeIds = originalTree.all(id).map(row => row.id);
    assert.deepEqual(treeIds, [id, ...(matches ? [child, grandchild] : [])].sort(), id);
    assert.deepEqual(readRosterTree(filename, id).treeIds, treeIds, id);
    assert.equal(store.claimAutoCleanup(root), !matches, id);
    store.db.prepare('DELETE FROM supplements WHERE requestId=?').run(child);
    if (matches) assert.equal(store.claimAutoCleanup(root), true, id);
    for (const member of [child, grandchild]) {
      assert.equal(store.get(member).autoCleanupClosed, matches ? true : undefined, member);
    }

    // Run the original board DELETE on the same rows before invoking the live caller.
    const seedPairs = () => { for (const member of [id, child, grandchild]) pair.run(ownerId, member, 'peer', id, 1); };
    seedPairs();
    store.postBoardMessage({ rootOwnerId: ownerId, authorAgentId: id, text: 'Reset peer pairs' });
    const actual = pairs();
    store.db.prepare('DELETE FROM team_board_peer_pairs WHERE rootOwner=?').run(ownerId);
    seedPairs();
    originalPairReset.run(id, ownerId, id, id);
    assert.deepEqual(actual, pairs(), id);
    assert.deepEqual(actual, (parentJson.startsWith('"') ? [id] : [id, child, grandchild]).sort(), id);
    store.db.prepare('DELETE FROM team_board_peer_pairs WHERE rootOwner=?').run(ownerId);
    store.db.prepare('DELETE FROM agents').run();
  }
});

test('ordinary text roots skip unrelated numeric parents in the Phase A cleanup hold', t => {
  const { store } = phaseARoster(t);
  store.db.exec(`INSERT INTO agents VALUES
    ('agent-uuid','owner','root','{}'),
    ('child-uuid','owner','child','{"parentAgentId":"agent-uuid","expired":{"retainBody":true}}');
    WITH RECURSIVE sample(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sample WHERE n<25000)
    INSERT INTO agents(id,owner,name,body)
    SELECT 'unrelated-'||n,'owner','unrelated-'||n,json_object('parentAgentId',n+0.5) FROM sample;`);
  const hold = () => store.autoCleanupHold('agent-uuid');
  for (let i = 0; i < 10; i++) assert.deepEqual(hold(), { pending: 0, blocked: 1 });
  const samples = Array.from({ length: 51 }, () => {
    const start = performance.now();
    const result = hold();
    const elapsed = performance.now() - start;
    assert.deepEqual(result, { pending: 0, blocked: 1 });
    return elapsed;
  }).sort((a, b) => a - b);
  const median = samples[25];
  t.diagnostic(`Cleanup hold with 25,000 unrelated REAL parents: median ${median.toFixed(3)} ms, p95 ${samples[48].toFixed(3)} ms`);
  assert.ok(median < 1, `median cleanup hold took ${median.toFixed(3)} ms`);
});

test('opening a Phase A WAL database defers the report expiry index under a concurrent write lock', t => {
  const dir = mkdtempSync(join(tmpdir(), 'roster-expiry-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'roster.sqlite');
  const setup = new RosterStore(filename);
  try {
    setup.db.exec('DROP INDEX report_bodies_expiry; DROP INDEX supplements_by_agent');
  } finally { setup.close(); }

  const writer = new DatabaseSync(filename);
  let store;
  try {
    writer.exec('BEGIN IMMEDIATE');
    const at = performance.now();
    store = new RosterStore(filename);
    const elapsed = performance.now() - at;
    t.diagnostic(`Opened under BEGIN IMMEDIATE in ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < 1500, `opening took ${elapsed.toFixed(1)} ms`);
    const indexes = () => store.db.prepare(`SELECT name FROM sqlite_schema
      WHERE type='index' AND name IN ('report_bodies_expiry','supplements_by_agent') ORDER BY name`)
      .all().map(row => row.name);
    const timeout = () => store.db.prepare('PRAGMA busy_timeout').get().timeout;
    const hold = () => assert.deepEqual(store.autoCleanupHold('agent'), { pending: 0, blocked: 0 });
    assert.deepEqual(indexes(), []);
    hold();
    assert.deepEqual(indexes(), []);
    assert.equal(timeout(), 5000);
    writer.exec('ROLLBACK');

    store.db.exec('BEGIN');
    store.saveTaskKey('owner', 'agent', 'request');
    store.saveReportBody({ ownerId: 'owner', agentId: 'agent', taskId: 'task', submissionId: 'report', body: 'report' });
    hold();
    assert.deepEqual(indexes(), []);
    store.db.exec('ROLLBACK');

    const prepare = t.mock.method(store.db, 'prepare');
    hold();
    assert.deepEqual(indexes(), ['supplements_by_agent']);
    const supplements = prepare.mock.calls.map(call => call.arguments[0]).find(sql => sql.includes('supplements AS sup'));
    assert.ok(supplements);
    const holdPlan = store.db.prepare(`EXPLAIN QUERY PLAN ${supplements}`).all('agent').map(row => row.detail).join('\n');
    t.diagnostic(holdPlan);
    assert.match(holdPlan, /^SEARCH sup USING INDEX supplements_by_agent \(agent=\?\)$/m);
    assert.doesNotMatch(holdPlan, /^SCAN sup\b/m);

    store.pruneExpiredTaskKeys();
    assert.deepEqual(indexes(), ['report_bodies_expiry', 'supplements_by_agent']);
    assert.equal(timeout(), 5000);
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN DELETE FROM report_bodies
      WHERE expires IS NOT NULL AND expires<=?`).get('2000-01-02T00:00:00.000Z').detail;
    t.diagnostic(plan);
    assert.match(plan, /^SEARCH report_bodies USING INDEX report_bodies_expiry\b/);
  } finally {
    store?.close();
    writer.close();
  }
});

test('task key and report body writes retry the expiry index before starting a transaction', t => {
  const dir = mkdtempSync(join(tmpdir(), 'roster-expiry-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = { ownerId: 'owner', agentId: 'agent', taskId: 'task', submissionId: 'report', body: 'report' };
  for (const [name, write] of [
    ['key', store => store.saveTaskKey(report.ownerId, report.agentId, 'request')],
    ['report', store => store.saveReportBody(report)],
  ]) {
    const filename = join(dir, `${name}.sqlite`);
    new RosterStore(filename).close();
    const writer = new DatabaseSync(filename);
    let store;
    try {
      writer.exec('DROP INDEX report_bodies_expiry; BEGIN IMMEDIATE');
      store = new RosterStore(filename);
      writer.exec('ROLLBACK');
      write(store);
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='report_bodies_expiry'").get(), name);
    } finally {
      store?.close();
      writer.close();
    }
  }
});

test('report body expiry pruning uses its partial index', t => {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const report = store.db.prepare(`INSERT INTO report_bodies (agent,task,submission,owner,body,created,expires)
    VALUES ('agent','task',?,'owner','report','2000-01-01T00:00:00.000Z',?)`);
  report.run('expired', '2000-01-02T00:00:00.000Z');
  report.run('future', '9999-01-01T00:00:00.000Z');
  report.run('retained', null);

  const prepare = t.mock.method(store.db, 'prepare');
  store.pruneExpiredTaskKeys();
  const retained = store.db.prepare('SELECT submission FROM report_bodies ORDER BY submission').all();
  assert.deepEqual(retained.map(row => row.submission), ['future', 'retained']);
  const sql = prepare.mock.calls.map(call => call.arguments[0]).find(sql => sql.startsWith('DELETE FROM report_bodies '));
  assert.ok(sql);
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('2000-01-02T00:00:00.000Z').map(row => row.detail).join('\n');
  t.diagnostic(plan);
  assert.doesNotMatch(plan, /^SCAN report_bodies\b/m);
  assert.match(plan, /^SEARCH report_bodies USING INDEX report_bodies_expiry\b/m);
});
