import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RosterStore } from '../src/roster-store.mjs';

const cageCalls = [];
const processCageUrl = new URL('../src/process-cage.mjs', import.meta.url).href;
const worktreeGuardUrl = new URL('../src/worktree-guard.mjs', import.meta.url).href;
const hook = registerHooks({
  load(url, context, nextLoad) {
    const substitute = url === processCageUrl ? ['killProcessCage', 'exitFixtureCage']
      : url === worktreeGuardUrl ? ['commonDir', 'exitFixtureRepo'] : null;
    if (!substitute) return nextLoad(url, context);
    const [name, fixture] = substitute;
    return { format: 'module', shortCircuit: true, source:
      `export * from ${JSON.stringify(url + '?fixture-original')};
       export const ${name} = (...args) => globalThis.${fixture}(...args);` };
  },
});
globalThis.exitFixtureCage = async options => { cageCalls.push(options); return { ok: true }; };
globalThis.exitFixtureRepo = async workspace => path.join(workspace, '.git');
const { createScopedTeam } = await import('../src/scoped-team.mjs');
const { confirmedExitResult } = await import('../src/cli-callback-bridge.mjs');
hook.deregister();

const member = (agentId, extra = {}) => ({
  agentId, ownerId: 'owner', name: agentId, sessionId: `session-${agentId}`,
  target: 'claude-cli', state: 'idle', lifetime: 'persistent', history: [], ...extra,
});
const caller = { ownerId: 'owner' };
const request = () => randomUUID();
const metadata = id => ({ _meta: { 'futureaide/exitRequestId': id } });

async function fixture(t, controls = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'exit-fixture-'));
  const db = path.join(root, 'roster.sqlite');
  const store = new RosterStore(db);
  const reader = new RosterStore(db);
  const connections = [reader, store];
  t.after(async () => {
    for (const connection of connections) connection.close();
    await rm(root, { recursive: true, force: true });
  });
  const destroyed = [];
  const { entryManageTeam } = createScopedTeam({
    store, config: { workspace: root, stateDirectory: root }, canAccessMember: () => true,
    context: async () => caller, queryContext: async () => caller,
    resolveTeamRootOwnerId: owner => owner.ownerId, rootOwnerIdForRecord: record => record.ownerId,
    managedPath: record => record.name, named: (_owner, name) => store.get(name), forgetBackend() {}, wakeWaiters() {},
    resolveMember: (_owner, args) => ({ record: store.get(args.name ?? args.target) }),
    removeScopedDirectory: async directory => controls.remove?.(path.basename(directory)),
    agentDirectory: record => path.join(root, record.agentId),
    backendFor: async record => ({ destroy: async () => {
      destroyed.push(record.sessionId);
      await controls.stop?.(record);
      return { destroyed: true };
    } }),
  });
  return { store, reader, root, destroyed, entryManageTeam,
    restart() { const connection = new RosterStore(db); connections.push(connection); return connection; } };
}

test('H3-01 last original deletion commits the full exit result with the disposition', async t => {
  const { store, reader, entryManageTeam } = await fixture(t);
  store.insert(member('parent'));
  store.insert(member('child', { parentAgentId: 'parent' }));
  const id = request();
  const remove = store.remove.bind(store);
  const prepare = store.db.prepare.bind(store.db);
  let beforeCheckpoint;
  t.mock.method(store.db, 'prepare', sql => {
    if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)' && !reader.get('parent')) {
      beforeCheckpoint = reader.readExitReceipt(caller.ownerId, id);
    }
    return prepare(sql);
  });
  let atLastDeletion;
  t.mock.method(store, 'remove', (record, options) => {
    const result = remove(record, options);
    if (record.agentId === 'parent') atLastDeletion = reader.readExitReceipt(caller.ownerId, id);
    return result;
  });
  const result = await entryManageTeam({ action: 'kick', target: 'parent', keepChildren: false }, metadata(id));
  assert.deepEqual(beforeCheckpoint.result, result);
  assert.equal(beforeCheckpoint.status, 'cleanup_pending');
  assert.equal(confirmedExitResult(beforeCheckpoint, id, { action: 'kick', name: 'parent' }), undefined);
  assert.equal(atLastDeletion.status, 'completed');
  assert.deepEqual(atLastDeletion.result, result);
  assert.deepEqual(atLastDeletion.members.map(row => [row.agentId, row.process, row.worktree, row.roster]),
    [['parent', 'stopped', 'none', 'removed'], ['child', 'stopped', 'none', 'removed']]);
});

test('H3-01 a WAL cleanup failure retains the original result and is a confirmed error during readback', async t => {
  const { store, reader, entryManageTeam } = await fixture(t);
  store.insert(member('parent'));
  const id = request();
  const remove = store.remove.bind(store);
  t.mock.method(store, 'remove', (record, options) => {
    reader.db.exec('BEGIN');
    reader.db.prepare('SELECT body FROM agents WHERE id=?').get(record.agentId);
    try {
      store.db.exec('PRAGMA busy_timeout=0');
      return remove(record, options);
    } finally {
      reader.db.exec('ROLLBACK');
    }
  });
  await assert.rejects(entryManageTeam({ action: 'kick', target: 'parent' }, metadata(id)), /cleanup is still pending/);
  const receipt = reader.readExitReceipt(caller.ownerId, id);
  assert.equal(reader.get('parent').state, 'cleanup_failed');
  assert.equal(receipt.status, 'cleanup_failed');
  assert.equal(receipt.result.agentId, 'parent');
  const confirmed = confirmedExitResult(receipt, id, { action: 'kick', name: 'parent' });
  assert.equal(confirmed.isError, true);
  assert.equal(JSON.parse(confirmed.content[0].text).error.code, 'cleanup-failed');
});

test('H3-04 sweep skips a session replaced after the initial preflight and before locking', async t => {
  const { store, reader, entryManageTeam, destroyed } = await fixture(t);
  store.insert(member('stray', { parentAgentId: 'missing' }));
  const matches = store.cleanupTreeMatches.bind(store);
  const remove = t.mock.method(store, 'remove');
  const previousCageCalls = cageCalls.length;
  let replaced;
  t.mock.method(store, 'cleanupTreeMatches', (record, verified) => {
    const result = matches(record, verified);
    if (record.sessionId === 'session-stray' && replaced === undefined) {
      assert.equal(result, true);
      queueMicrotask(() => {
        const original = reader.get(record.agentId);
        replaced = reader.save({ ...original, sessionId: 'replacement-session' }, { expectedTurn: original });
      });
    }
    return result;
  });

  const result = await entryManageTeam({ action: 'sweep' });
  assert.equal(replaced, true);
  assert.deepEqual(destroyed, []);
  assert.equal(cageCalls.length, previousCageCalls);
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(result.sweptNames, []);
  assert.equal(reader.get('stray').sessionId, 'replacement-session');
});

test('H3-04 sweep reads eligibility under the original lock and skips a changed session', async t => {
  const { store, reader, entryManageTeam, destroyed } = await fixture(t);
  store.insert(member('stray', { parentAgentId: 'missing' }));
  const lock = store.locked.bind(store);
  const previousCageCalls = cageCalls.length;
  t.mock.method(store, 'locked', (key, action, options) => lock(key, () => {
    const current = reader.get(key);
    current.sessionId = 'replacement-session';
    reader.save(current);
    return action();
  }, options));
  const result = await entryManageTeam({ action: 'sweep' });
  assert.deepEqual(result.sweptNames, []);
  assert.deepEqual(destroyed, []);
  assert.equal(cageCalls.length, previousCageCalls);
  assert.equal(reader.get('stray').sessionId, 'replacement-session');
});

test('H3-04 roster removal compares the original binding at deletion time', async t => {
  const { store, reader } = await fixture(t);
  store.insert(member('stray', { parentAgentId: 'missing' }));
  const old = store.get('stray');
  const previous = reader.get('stray');
  assert.equal(reader.save({ ...previous, sessionId: 'replacement-session' }, { expectedTurn: previous }), true);
  assert.throws(() => store.remove(old), { code: 'worktree-binding-changed' });
  assert.equal(reader.get('stray').sessionId, 'replacement-session');
});

test('H3-02 exit reservation fences member and parent changes while sharing an untouched ancestor', async t => {
  const { store, reader } = await fixture(t);
  for (const record of [member('ancestor'), member('carry', { parentAgentId: 'ancestor' }),
    member('slot', { parentAgentId: 'carry' }), member('other', { parentAgentId: 'ancestor' }), member('new')]) {
    store.insert(record);
  }
  const reserve = (ids, repo) => store.reserveExitPlan?.(ids.map(id => store.get(id)), [repo]) ?? { release() {} };
  const first = reserve(['slot', 'carry'], 'repo-a');
  try {
    const other = reserve(['other'], 'repo-b');
    other.release();
    assert.throws(() => reserve(['other'], 'repo-a'), { code: 'agent-busy' });
    assert.equal(reader.leaseHeld('slot', first.holder), true);
    assert.equal(reader.leaseHeld('carry', first.holder), true);
    assert.equal(reader.lease('ancestor'), undefined);
    assert.throws(() => reader.reparentAgent('new', 'slot'), { code: 'agent-busy' });
    assert.throws(() => reader.reparentAgent('slot', null), { code: 'agent-busy' });
    assert.throws(() => reader.transferAgentsToOwner(['carry'], 'new-owner'), { code: 'agent-busy' });
    assert.throws(() => reader.insert(member('new-child', { parentAgentId: 'carry' })), { code: 'agent-busy' });
    const newRecord = reader.get('new');
    assert.throws(() => reader.save({ ...newRecord, parentAgentId: 'carry' }, { expectedTurn: newRecord }), { code: 'agent-busy' });
  } finally {
    first.release();
  }
  assert.equal(reader.reparentAgent('new', 'slot').parentAgentId, 'slot');
});

test('H3-02 batch keeps the original promotion and roster bindings through cleanup', async t => {
  const controls = {};
  const { store, reader, root, entryManageTeam } = await fixture(t, controls);
  const add = (id, extra) => store.insert(member(id, { workspace: path.join(root, id), ...extra }));
  add('ancestor');
  add('carry', { parentAgentId: 'ancestor' });
  add('parent', { parentAgentId: 'carry' });
  add('child', { ownerId: 'previous', parentAgentId: 'parent' });
  add('unrelated', { parentAgentId: 'ancestor' });
  add('new');
  controls.stop = record => {
    if (record.agentId === 'parent') assert.throws(() => reader.reparentAgent('new', 'carry'), { code: 'agent-busy' });
  };
  const id = request();
  const args = { action: 'kick', name: ['parent', 'unrelated'], keepChildren: true };
  const extra = { contract: '2.6', ...metadata(id) };
  const result = await entryManageTeam(args, extra);
  assert.deepEqual(result.items.map(item => [item.agentId, item.ok]), [['parent', true], ['unrelated', true]]);
  assert.equal(reader.get('child').parentAgentId, 'carry');
  assert.equal(reader.get('child').ownerId, caller.ownerId);
  assert.deepEqual(await entryManageTeam(args, extra), result);
});

test('H3-02 promotion rechecks the destination common directory before the roster write', async t => {
  const controls = {};
  const { store, reader, root, entryManageTeam } = await fixture(t, controls);
  const add = (id, extra) => store.insert(member(id, { workspace: path.join(root, id), ...extra }));
  add('carry');
  add('parent', { parentAgentId: 'carry' });
  add('child', { parentAgentId: 'parent' });
  let changed = false;
  t.mock.method(globalThis, 'exitFixtureRepo', async workspace =>
    path.join(workspace, changed && workspace === path.join(root, 'carry') ? 'changed.git' : '.git'));
  controls.stop = () => { changed = true; };
  const { items } = await entryManageTeam({ action: 'kick', name: ['parent'], keepChildren: true }, { contract: '2.6' });
  assert.equal(items[0].error?.code, 'worktree-binding-changed');
  assert.equal(reader.get('child').parentAgentId, 'parent');
  assert.equal(reader.get('parent').sessionId, 'session-parent');
});

test('H3-02 the last deletion compares the original promotion parent binding in its transaction', async t => {
  const controls = {};
  const { store, reader, root, entryManageTeam } = await fixture(t, controls);
  const add = (id, extra) => store.insert(member(id, { workspace: path.join(root, id), ...extra }));
  add('carry');
  add('parent', { parentAgentId: 'carry' });
  add('child', { parentAgentId: 'parent' });
  controls.remove = id => {
    assert.equal(id, 'parent');
    const carry = reader.get('carry');
    assert.equal(reader.save({ ...carry, sessionId: 'replacement-session' }, { expectedTurn: carry }), true);
  };
  const { items } = await entryManageTeam({ action: 'kick', name: ['parent'], keepChildren: true }, { contract: '2.6' });
  assert.equal(items[0].error?.code, 'worktree-binding-changed');
  assert.equal(reader.get('parent').sessionId, 'session-parent');
  assert.equal(reader.get('carry').sessionId, 'replacement-session');
});

for (const intent of [false, true]) {
  test(`H1-01 original final handoff and queued input retain exact expiry after restart (intent: ${intent})`, async t => {
    const { store, reader, restart } = await fixture(t);
    const record = member('helper', { state: 'running', task: {
      taskId: 'task-1', requestId: 'original', state: 'running', dispatches: [
        { requestId: 'original', kind: 'task', state: 'completed', accepted: true },
      ],
    } });
    store.insert(record);
    const originalKey = store.saveTaskKey(caller.ownerId, record.agentId, 'original', record.task.taskId);
    assert.equal(store.enqueueSupplement(record, 'queued', 'fixture input', undefined, { mode: 'queue' }), true);
    const queuedKey = store.taskKeyForRequest(caller.ownerId, 'queued', record.agentId);
    assert.throws(() => reader.submitParentMessage(record.agentId, { kind: 'report', final: true, message: 'fixture final' },
      { taskId: record.task.taskId, requestId: 'original' }), { code: 'supplement-undelivered' });
    if (intent) {
      const current = store.get(record.agentId);
      current.task.dispatches.push({ requestId: 'queued', kind: 'supplement', state: 'blocked', expired: 'dispatch-expired' });
      store.save(current);
    }
    store.setSupplement('queued', 'blocked', 'dispatch-expired', { verifiedNotSent: true });
    const restarted = restart();
    const current = restarted.get(record.agentId);
    assert.deepEqual(restarted.readCliHandoff?.(current)?.supplements.map(item => item.requestId), ['queued']);
    const failure = { code: 'dispatch-expired', message: 'Fixture input expired without being sent.' };
    const settle = () => restarted.failExhaustedCliHandoff(current, {
      requestId: 'original', failure, saveFailure: live => {
        assert.equal(restarted.db.isTransaction, true);
        live.state = live.task.state = 'failed';
        live.task.failure = { ...failure, requestId: 'original' };
        return restarted.save(live);
      },
    });
    assert.equal(reader.enqueueSupplement(reader.get(record.agentId), 'still-valid', 'fresh input', undefined, { mode: 'queue' }), true);
    assert.equal(settle(), false);
    assert.equal(reader.resolveTaskKey(caller.ownerId, originalKey).failure, undefined);
    reader.setSupplement('still-valid', 'blocked', 'task-cancelled');
    assert.equal(settle(), true);
    assert.equal(settle(), false);
    assert.equal(reader.resolveTaskKey(caller.ownerId, originalKey).failure.requestId, 'original');
    assert.equal(reader.resolveTaskKey(caller.ownerId, queuedKey).failure.requestId, 'queued');
  });
}

test('H1-01 a replacement native round prevents an exhausted old handoff from failing the task', async t => {
  const { store, reader } = await fixture(t);
  const record = member('helper', { state: 'running', task: {
    taskId: 'task-1', requestId: 'original', state: 'running', dispatches: [
      { requestId: 'original', kind: 'task', state: 'completed', accepted: true },
    ],
  } });
  store.insert(record);
  store.enqueueSupplement(record, 'queued', 'fixture input', undefined, { mode: 'queue' });
  assert.throws(() => reader.submitParentMessage(record.agentId, { kind: 'report', final: true, message: 'fixture final' },
    { taskId: record.task.taskId, requestId: 'original' }), { code: 'supplement-undelivered' });
  assert.equal(store.readCliHandoff?.(record)?.requestId, 'original');
  store.setSupplement('queued', 'blocked', 'dispatch-expired', { verifiedNotSent: true });
  const active = store.get(record.agentId);
  active.task.dispatches.push({ requestId: 'native-next', kind: 'supplement', state: 'running', accepted: true });
  assert.equal(store.save(active), true);
  assert.equal(reader.failExhaustedCliHandoff(reader.get(record.agentId), {
    requestId: 'original', failure: { code: 'dispatch-expired' }, saveFailure: () => assert.fail('active round was failed'),
  }), false);
  assert.equal(reader.get(record.agentId).task.dispatches.at(-1).state, 'running');
});
