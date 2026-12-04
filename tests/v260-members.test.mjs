import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { authorizeManagedTool, verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import * as toolContract from '../src/tool-contract.mjs';
import { createWorktree, git, registered } from '../src/worktree-guard.mjs';

const contract = { contract: '2.6' };
const fixtureModel = { provider: 'openai', model: 'fixture-model' };

function fixtureCodex(observe = () => ({ running: false, tree: { settled: true, nodes: [] } })) {
  return { 'codex-cli': (_record, { load }) => ({
    requiredMethods: BACKEND_METHODS,
    probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    models: async () => ({ groups: [{ id: 'openai', models: [{ id: fixtureModel.model, reasoningEfforts: ['low'] }] }],
      routableProviders: ['openai'], default: fixtureModel }),
    model: async () => fixtureModel,
    selectModel: async () => fixtureModel,
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
    observe: async () => {
      const current = load();
      return { sessionId: current.sessionId, taskId: current.task?.taskId, reports: [], questions: [], changes: [],
        ...observe(current) };
    },
    deliver: async input => ({ accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 }),
    receipt: async () => undefined,
    turn: async () => ({ state: 'running', correlation: 'request-id' }),
  }) };
}

async function fixture(t, options) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-members-')));
  const config = { stateDirectory: directory, workspace: directory, idleSessionCleanup: false };
  const store = new RosterStore(path.join(directory, 'roster.sqlite'));
  const conversationId = 'members-owner';
  const ownerId = ownerIdForSource('antigravity', conversationId);
  const extra = { ...contract, [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: directory } };
  const service = createScopedAgents(config, { ...options, store, startSharedMonitor: async () => true });
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup) await close();
      await service.drainPolls();
    } finally {
      service.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const add = (id, fields = {}) => {
    const agentId = 'agent-' + id;
    const taskId = 'task-' + id;
    const requestId = 'request-' + id;
    const row = {
      agentId, name: id, ownerId, sessionId: 'session-' + id, workspace: directory,
      lifetime: 'once', target: 'codex-cli', state: 'running', history: [],
      task: { taskId, requestId, state: 'running', reports: [], dispatches: [
        { requestId, state: 'running', accepted: true },
      ] },
      ...fields,
    };
    store.insert(row);
    const key = store.saveTaskKey(row.ownerId, agentId, requestId, taskId);
    return { row, key };
  };
  const managed = ({ row }) => verifyManagedCaller(store, { agentId: row.agentId,
    taskId: row.task.taskId, requestId: row.task.requestId, target: row.target });
  return { store, service, extra, ownerId, add, managed, directory, cleanup };
}

async function mcpFixture(t, options) {
  if (toolContract.CURRENT_CONTRACT !== contract.contract) {
    t.skip('Requires the v2.6 public MCP registration.');
    return;
  }
  const f = await fixture(t, options);
  let caller = f.extra[TRUSTED_CALLER];
  const server = new McpServer({ name: 'members-test', version: '1.0.0' });
  registerScopedTools(server, { ...contract, service: f.service,
    extraFor: () => ({ [TRUSTED_CALLER]: caller }) });
  const client = new Client({ name: 'members-client', version: '1.0.0' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  f.cleanup.push(() => client.close(), () => server.close());
  await server.connect(serverSide);
  await client.connect(clientSide);
  return { ...f, actAs: member => { caller = f.managed(member); },
    call: async (tool, args) => {
      const result = await client.callTool({ name: 'futureaide_' + tool, arguments: args });
      return { ...JSON.parse(result.content[0].text), wireError: result.isError === true };
    } };
}

test('A2 inspect resolves aliases and reports failed members as data', async t => {
  const { add, service, extra } = await fixture(t);
  const { row: lead } = add('lead');
  const { row, key } = add('worker', { parentAgentId: lead.agentId, state: 'failed', error: { code: 'quota-exhausted' } });
  for (const selector of [{ name: 'worker' }, { target: 'lead/worker' }, { target: row.agentId },
    { name: key }, { task_key: key }, { taskKey: key }, { name: 'worker', target: 'lead/worker', taskKey: key }]) {
    const result = await service.inspect({ ...selector, view: 'summary' }, extra);
    assert.equal(result.name, 'worker');
    assert.equal(result.error.code, 'quota-exhausted');
    assert.deepEqual(result.reports.items, []);
  }
  await assert.rejects(service.inspect({ name: 'lead', target: 'worker', view: 'summary' }, extra),
    { code: 'member-selector-conflict' });
});

test('A2 public inspect resolves all four selector fields by the supplied value', async t => {
  const f = await mcpFixture(t);
  if (!f) return;
  const lead = f.add('lead', { roleTier: 'lead' });
  const { row, key } = f.add('worker', { parentAgentId: lead.row.agentId, state: 'failed',
    error: { code: 'quota-exhausted', message: 'Fixture quota' } });
  for (const field of ['name', 'target', 'task_key', 'taskKey']) {
    for (const address of ['worker', 'lead/worker', row.agentId, key]) {
      const result = await f.call('inspect', { [field]: address, view: 'summary' });
      assert.deepEqual([result.name, result.error?.code, result.wireError], ['worker', 'quota-exhausted', false],
        JSON.stringify({ field, address, result }));
    }
  }
  const consistent = await f.call('inspect', { name: 'worker', target: 'lead/worker', taskKey: key });
  assert.equal(consistent.wireError, false);
  const conflict = await f.call('inspect', { name: 'lead', taskKey: key });
  assert.equal(conflict.wireError, true);
  assert.equal(conflict.error?.code, 'member-selector-conflict');
});

test('A2 writes reject a prior round before changing the member', async t => {
  const { add, service, store, extra } = await fixture(t);
  const { row, key } = add('worker');
  const next = { ...row, task: { ...row.task, taskId: 'task-next', requestId: 'request-next' } };
  assert.equal(store.replaceTask(next, row), true);
  for (const action of ['stop', 'kick', 'reparent', 'resume', 'merge']) {
    await assert.rejects(service.manageTeam({ action, name: 'worker', task_key: key }, extra),
      error => ['round-finished', 'invalid-task-key'].includes(error.code), action);
  }
  await assert.rejects(service.answer({ task_key: key, message: 'answer' }, extra),
    error => ['round-finished', 'invalid-task-key'].includes(error.code));
  assert.equal(store.get(row.agentId).task.taskId, next.task.taskId);
  assert.equal(store.get(row.agentId).task.cancelRequested, undefined);
});

test('A1 managed current wait may omit a selector after binding verification', async t => {
  const { add, store, managed } = await fixture(t);
  const lead = add('lead', { roleTier: 'lead' });
  const review = add('review', { roleTier: 'review' });
  const scout = add('scout', { parentAgentId: review.row.agentId, roleTier: 'scout', readOnlyScout: true });
  const peer = add('peer', { parentAgentId: review.row.agentId });
  const outside = add('outside', { parentAgentId: lead.row.agentId });
  const authorize = (caller, tool = 'futureaide_wait', args = {}) =>
    authorizeManagedTool(store, caller, tool, args, contract);
  assert.equal(authorize(managed(lead)).callerAgentId, lead.row.agentId);
  assert.equal(authorize(managed(review)).callerAgentId, review.row.agentId);
  assert.equal(authorize(managed(review), 'futureaide_wait', { taskKeys: [scout.key] }).callerAgentId, review.row.agentId);
  assert.equal(authorize(managed(review), 'futureaide_wait', { taskKeys: [peer.key] }).callerAgentId, review.row.agentId);
  assert.throws(() => authorize(managed(review), 'futureaide_wait', { taskKeys: [outside.key] }), { code: 'permission-denied' });
  assert.equal(authorize(managed(lead), 'futureaide_wait_agents').callerAgentId, lead.row.agentId);
  assert.equal(authorize(managed(lead), 'futureaide_wait', { raw: true }).callerAgentId, lead.row.agentId);
  assert.equal(authorizeManagedTool(store, managed(lead), 'futureaide_wait', {}).callerAgentId, lead.row.agentId);
  assert.throws(() => authorize({ ...managed(lead), callerRequestId: 'other' }), { code: 'permission-denied' });
  assert.throws(() => authorize({ ...managed(lead), workspace: undefined }), { code: 'permission-denied' });
});

test('A2 ambiguous short names require a path and managed callers cannot read siblings', async t => {
  const { add, managed, extra, service, ownerId } = await fixture(t);
  const left = add('left', { roleTier: 'lead' });
  const right = add('right', { roleTier: 'lead' });
  add('left-worker', { name: 'worker', parentAgentId: left.row.agentId,
    ownerId: ownerIdForSource('managed-cli', left.row.agentId) });
  const foreign = add('right-worker', { name: 'worker', parentAgentId: right.row.agentId,
    ownerId: ownerIdForSource('managed-cli', right.row.agentId) });
  const outsider = add('outsider', { ownerId: ownerId + '-other' });
  await assert.rejects(service.inspect({ name: 'worker' }, extra), error =>
    error.code === 'node-ambiguous' && error.paths.length === 2);
  assert.equal((await service.inspect({ name: 'left/worker' }, extra)).name, 'worker');
  await assert.rejects(service.inspect({ task_key: outsider.key }, extra), { code: 'permission-denied' });
  const caller = { ...contract, [TRUSTED_CALLER]: managed(left) };
  await assert.rejects(service.inspect({ task_key: foreign.key }, caller), { code: 'permission-denied' });
  await assert.rejects(service.manageTeam({ action: 'reparent', target: 'left/worker', parent: right.row.agentId }, caller),
    { code: 'permission-denied' });
});

test('A2 reparent checks the new parent and rechecks the original turn under lock', async t => {
  const { add, service, extra, store } = await fixture(t);
  const { row: lead } = add('lead', { roleTier: 'lead' });
  const { row: scout } = add('scout', { roleTier: 'scout' });
  const { row, key } = add('worker');
  const movedToScout = await service.manageTeam({ action: 'reparent', task_key: key, parent: scout.agentId }, extra);
  assert.equal(movedToScout.agentPath, 'scout/worker');
  const moved = await service.manageTeam({ action: 'reparent', taskKey: key, parent: lead.agentId }, extra);
  assert.equal(moved.agentPath, 'lead/worker');
  const original = store.get(row.agentId);
  const locked = store.locked.bind(store);
  store.locked = (agentId, action, options) => locked(agentId, () => {
    if (agentId === row.agentId) {
      const updated = { ...original, task: { ...original.task, taskId: 'task-replacement', requestId: 'request-replacement' } };
      assert.equal(store.replaceTask(updated, original), true);
    }
    return action();
  }, options);
  await assert.rejects(service.manageTeam({ action: 'reparent', target: row.agentId, parent: null }, extra),
    { code: 'round-finished' });
  assert.equal(store.get(row.agentId).parentAgentId, lead.agentId);
});

test('A2 public reparent rejects a path whose ancestor moves while waiting for the member lock', async t => {
  const f = await mcpFixture(t);
  if (!f) return;
  const { add, call, store } = f;
  const { row: left } = add('left', { roleTier: 'lead' });
  const { row: right } = add('right', { roleTier: 'lead' });
  const { row: destination } = add('destination', { roleTier: 'lead' });
  const { row: section } = add('section', { parentAgentId: left.agentId, roleTier: 'lead' });
  const { row: worker } = add('worker', { parentAgentId: section.agentId });
  const locked = store.locked.bind(store);
  store.locked = (id, action, options) => locked(id, () => {
    if (id === worker.agentId) store.reparentAgent(section.agentId, right.agentId);
    return action();
  }, options);
  const result = await call('team', { action: 'reparent', target: 'left/section/worker', parent: destination.agentId });
  assert.deepEqual([result.wireError, result.error?.code], [true, 'round-finished']);
  assert.equal(store.get(section.agentId).parentAgentId, right.agentId);
  assert.equal(store.get(worker.agentId).parentAgentId, section.agentId);
});

test('A2 stop uses the current task key and leaves the member in place', async t => {
  const { add, service, store, extra } = await fixture(t);
  const { row: lead } = add('lead');
  const { row, key } = add('worker', { parentAgentId: lead.agentId });
  const other = add('peer');
  const result = await service.manageTeam({ action: 'stop', target: 'lead/worker', task_key: key }, extra);
  assert.equal(result.name, 'worker');
  assert.equal(result.queued, true);
  assert.equal(store.get(row.agentId).task.cancelRequested, true);
  assert.equal(store.get(other.row.agentId).task.cancelRequested, undefined);
});

test('A2 public merge counts registered rounds that can merge and applies the unique one', async t => {
  const observations = [];
  let runningUnderLock = true;
  const f = await mcpFixture(t, { backendAdapters: fixtureCodex(record => {
    const locked = Boolean(f.store.lease(record.agentId));
    const running = record.name === 'worker' && (record.state === 'failed' || (locked && runningUnderLock));
    observations.push({ agentId: record.agentId, locked, running });
    return { running, tree: { settled: !running, nodes: [] } };
  }) });
  if (!f) return;
  const { add, call, store, directory } = f;
  const repo = path.join(directory, 'repo');
  await mkdir(repo);
  const g = (...args) => git(repo, args, { timeout: 10_000 });
  await g('init', '-q');
  await g('config', 'user.name', 'Members Fixture');
  await g('config', 'user.email', 'members@example.invalid');
  await writeFile(path.join(repo, '.gitignore'), '.work/\n');
  await writeFile(path.join(repo, 'tracked.txt'), 'base\n');
  await g('add', '.');
  await g('commit', '-qm', 'base');
  const lead = add('lead', { roleTier: 'lead', workspace: repo });
  const { row: left } = add('left', { roleTier: 'lead', workspace: repo, parentAgentId: lead.row.agentId });
  const { row: right } = add('right', { roleTier: 'lead', workspace: repo, parentAgentId: lead.row.agentId });
  f.actAs(lead);
  const merge = args => call('team', { action: 'merge', ...args });
  assert.equal((await merge({ name: 'worker' })).error?.code, 'permission-denied');
  const addTree = async (id, parent) => add(id, {
    name: 'worker', state: 'completed', lifetime: 'persistent', parentAgentId: parent.agentId,
    ownerId: ownerIdForSource('managed-cli', parent.agentId),
    ...await createWorktree(repo, id),
    task: { taskId: 'task-' + id, requestId: 'request-' + id, state: 'completed', reports: [] },
  });
  const ready = await addTree('left-worker', left);
  const busy = await addTree('right-worker', right);
  assert.equal((await merge({ target: 'worker' })).error?.code, 'node-ambiguous');
  const pending = store.get(busy.row.agentId);
  pending.state = 'delivery_pending';
  pending.task.reports = [{ id: 'waiting', final: true, message: 'pending final', delivery: { state: 'pending' } }];
  assert.equal(store.save(pending), true);
  assert.equal((await merge({ task_key: busy.key })).error?.code, 'agent-running');
  const stoppedCache = store.get(ready.row.agentId);
  stoppedCache.observation = { running: true, tree: { settled: false } };
  assert.equal(store.save(stoppedCache), true);
  await writeFile(path.join(ready.row.worktreePath, 'tracked.txt'), 'ready change\n');
  const raced = await merge({ name: 'worker' });
  assert.equal(raced.error?.code, 'agent-running');
  assert.deepEqual(observations, [
    { agentId: ready.row.agentId, locked: false, running: false },
    { agentId: ready.row.agentId, locked: true, running: true },
  ]);
  assert.equal(await readFile(path.join(repo, 'tracked.txt'), 'utf8'), 'base\n');
  assert.equal(await registered(repo, ready.row.worktreePath), true);
  assert.equal(store.get(ready.row.agentId).observation.running, true);
  assert.equal(store.get(busy.row.agentId).task.reports[0].delivery.state, 'pending');

  pending.state = pending.task.state = 'failed';
  pending.task.reports[0].delivery.state = 'delivered';
  assert.equal(store.save(pending), true);
  runningUnderLock = false;
  assert.equal((await merge({ task_key: busy.key })).error?.code, 'agent-running');
  observations.length = 0;
  const result = await merge({ task_key: 'worker' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(observations.some(item => item.agentId === ready.row.agentId && item.locked && !item.running));
  assert.ok(observations.some(item => item.agentId === busy.row.agentId && !item.locked && item.running));
  assert.equal(await readFile(path.join(repo, 'tracked.txt'), 'utf8'), 'ready change\n');
  assert.equal(await registered(repo, ready.row.worktreePath), false);
  assert.equal(await registered(repo, busy.row.worktreePath), true);
  assert.equal(store.get(busy.row.agentId).state, 'failed');
});

test('A2 live report catalog is read-only and preserves code points and paging', async t => {
  const { add, service, store, extra } = await fixture(t);
  const { row, key } = add('worker');
  const body = '文\n😀"'.repeat(6250);
  const save = (id, message, final = true) => {
    const current = store.get(row.agentId);
    current.task.reports.push({ id, message, final, delivery: { state: 'pending' } });
    assert.equal(store.save(current), true);
    store.saveReportBody({ ownerId: row.ownerId, agentId: row.agentId,
      taskId: row.task.taskId, submissionId: id, body: message });
  };
  save('report-full', body);
  const summary = await service.inspect({ taskKey: key, view: 'summary' }, extra);
  assert.deepEqual(summary.reports.items, [{ submission_ref: 'submission:report-full', final: true, characters: 25_000 }]);
  assert.equal((await service.readReport({ target: 'worker' }, extra)).text, body);
  const page = await service.readReport({ taskKey: key, submissionId: 'submission:report-full', offset: 1, limit: 4 }, extra);
  assert.equal(page.text, '\n😀"');
  assert.equal(page.characters, body.length);
  await assert.rejects(service.readReport({ taskKey: key, submissionId: 'submission:unknown' }, extra),
    { code: 'report-body-unavailable' });
  save('report-large', body + '尾');
  const large = await service.inspect({ name: 'worker', view: 'report' }, extra);
  assert.equal(large.characters, 25_001);
  assert.equal(large.submissionRef, 'submission:report-large');
  assert.equal(large.text, undefined);
  assert.equal(store.get(row.agentId).task.reports[0].delivery.state, 'pending');
});

test('A2 current inspect prefers live members and then the latest retained once generation', async t => {
  const f = await mcpFixture(t);
  if (!f) return;
  const { add, call, store, ownerId } = f;
  if (!store.archivedReportMembers) return t.skip('Requires the delivery package archive APIs.');
  const left = add('left', { roleTier: 'lead' }).row;
  const right = add('right', { roleTier: 'lead' }).row;
  const close = (id, body, closedAt, fields, agentPath) => {
    const { row, key } = add(id, { name: 'worker', state: 'completed', ...fields });
    const current = store.get(row.agentId);
    current.task.state = 'completed';
    current.task.reports = [{ id, message: body, final: true, delivery: { state: 'delivered', deliveredAt: closedAt } }];
    assert.equal(store.save(current), true);
    store.saveAgentStub({ ...row, rootOwnerId: fields.parentAgentId ? ownerId : row.ownerId, agentPath, closedAt });
    store.remove(current, { deliveredReceipt: true });
    return key;
  };
  const childOf = parent => ({ parentAgentId: parent.agentId, ownerId: ownerIdForSource('managed-cli', parent.agentId) });
  const first = close('first', '第一轮', '2026-11-28T10:00:00.000Z', childOf(left), 'left/worker');
  const second = close('second', '第二轮\n😀', '2026-11-28T11:00:00.000Z', childOf(right), 'right/worker');
  close('foreign', '其他团队', '2026-11-28T12:00:00.000Z', { ownerId: ownerId + '-other' }, 'worker');
  const latest = await call('inspect', { name: 'worker' });
  assert.deepEqual([latest.text, latest.taskKey, latest.wireError], ['第二轮\n😀', second, false]);
  assert.equal((await call('inspect', { target: 'left/worker' })).text, '第一轮');
  assert.equal((await call('inspect', { task_key: first, view: 'report' })).text, '第一轮');
  const summary = await call('inspect', { name: 'worker', view: 'summary' });
  assert.deepEqual(summary.reports.items, [{ submission_ref: 'submission:second', final: true, characters: 5 }]);
  add('live', { name: 'worker' });
  assert.equal((await call('inspect', { name: 'worker' })).state, 'running');
});

test('A2 public historical inspect reports the old round without the current round error', async t => {
  const f = await mcpFixture(t);
  if (!f) return;
  const { add, store, call } = f;
  const { row, key } = add('worker', { lifetime: 'persistent', state: 'completed' });
  row.task.state = 'completed';
  row.task.reports = [{ id: 'old-final', message: 'old success', final: true,
    delivery: { state: 'delivered', deliveredAt: new Date().toISOString() } }];
  assert.equal(store.save(row), true);
  const error = { code: 'quota-exhausted', message: 'Current round quota' };
  const next = { ...row, state: 'failed', error, task: { taskId: 'task-next', requestId: 'request-next',
    state: 'failed', error, reports: [] } };
  assert.equal(store.replaceTask(next, row, row.task), true);
  const current = await call('inspect', { name: 'worker' });
  assert.deepEqual([current.state, current.error?.code, current.wireError], ['failed', error.code, false]);
  const previous = await call('inspect', { task_key: key, view: 'report' });
  assert.deepEqual([previous.text, previous.state, previous.error, previous.wireError], ['old success', 'completed', undefined, false]);
  const summary = await call('inspect', { task_key: key, view: 'summary' });
  assert.deepEqual([summary.state, summary.task?.state, summary.error, summary.wireError], ['completed', 'completed', undefined, false]);
});

test('A2 archived paths require the saved parent chain for managed readers', async t => {
  const { add, service, store, managed, ownerId, extra } = await fixture(t);
  if (!store.archivedReportMembers) return t.skip('Requires the delivery package archive APIs.');
  const left = add('left', { roleTier: 'lead' });
  const right = add('right', { roleTier: 'lead' });
  const child = add('worker', { parentAgentId: left.row.agentId,
    ownerId: ownerIdForSource('managed-cli', left.row.agentId), state: 'completed' });
  const current = store.get(child.row.agentId);
  current.task.state = 'completed';
  current.task.reports = [{ id: 'final', message: 'archived report', final: true,
    delivery: { state: 'delivered', deliveredAt: new Date().toISOString() } }];
  assert.equal(store.save(current), true);
  store.saveAgentStub({ ...current, rootOwnerId: ownerId, agentPath: 'left/worker' });
  store.remove(current, { deliveredReceipt: true });
  const leftExtra = { ...contract, [TRUSTED_CALLER]: managed(left) };
  const rightExtra = { ...contract, [TRUSTED_CALLER]: managed(right) };
  assert.equal(authorizeManagedTool(store, managed(left), 'futureaide_inspect', { name: 'left/worker' }, contract).callerAgentId,
    left.row.agentId);
  assert.equal((await service.inspect({ target: 'left/worker' }, leftExtra)).text, 'archived report');
  await assert.rejects(service.readReport({ taskKey: child.key }, rightExtra), { code: 'permission-denied' });
  assert.equal((await service.inspect({ name: 'left/worker' }, extra)).text, 'archived report');
});

test('A2 public owner resume revives only its own archived member and returns a new task key', async t => {
  const f = await mcpFixture(t, { backendAdapters: fixtureCodex() });
  if (!f) return;
  const { call, directory, ownerId, store } = f;
  const stub = { agentId: 'agent-archived', name: 'archived', agentPath: 'archived', ownerId, rootOwnerId: ownerId,
    roleTier: 'base', target: 'codex-cli', workspace: directory };
  assert.equal(store.saveAgentStub(stub), true);
  const oldKey = store.saveTaskKey(ownerId, stub.agentId, 'request-old-archive', 'task-old-archive');
  assert.equal(store.saveAgentStub({ ...stub, agentId: 'agent-foreign', name: 'foreign', agentPath: 'foreign',
    ownerId: ownerId + '-foreign', rootOwnerId: ownerId + '-foreign' }), true);
  const blocked = await call('team', { action: 'resume', name: 'foreign' });
  assert.deepEqual([blocked.wireError, blocked.error?.code], [true, 'agent-not-found']);
  const resumed = await call('team', { action: 'resume', task_key: 'archived', model: fixtureModel.model, effort: 'low', detail: true });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.wireError, false);
  assert.equal(typeof resumed.taskKey, 'string');
  const mapping = store.resolveTaskKey(ownerId, resumed.taskKey, { readOnly: true });
  const current = store.named(ownerId, stub.name);
  assert.equal(mapping?.agentId, current?.agentId);
  assert.equal(mapping?.taskId, current?.task?.taskId);
  assert.equal(store.agentStub(stub.agentId), undefined);
  const stale = await call('team', { action: 'resume', name: stub.name, task_key: oldKey });
  assert.deepEqual([stale.wireError, stale.error?.code], [true, 'permission-denied']);
  assert.equal(store.get(current.agentId).task.taskId, mapping.taskId);
});

test('A2 public resume lists distinct archived paths before allowing a full-path choice', async t => {
  const f = await mcpFixture(t, { backendAdapters: fixtureCodex() });
  if (!f) return;
  const { add, call, directory, ownerId, store } = f;
  for (const branch of ['left', 'right']) {
    const { row: parent } = add(branch, { roleTier: 'lead' });
    const memberDirectory = path.join(directory, branch, 'worker');
    await mkdir(memberDirectory, { recursive: true });
    const agentPath = path.relative(directory, memberDirectory).split(path.sep).join(path.posix.sep);
    assert.equal(store.saveAgentStub({ agentId: 'agent-archive-' + branch,
      ownerId: ownerIdForSource('managed-cli', parent.agentId), rootOwnerId: ownerId, name: 'worker',
      agentPath, parentAgentId: parent.agentId, target: 'codex-cli', workspace: directory }), true);
  }
  const before = store.listAgentStubs(ownerId, { readOnly: true });
  const resume = target => call('team', { action: 'resume', target, model: fixtureModel.model, effort: 'low', detail: true });
  const denied = await resume('worker');
  assert.deepEqual([denied.wireError, denied.error?.code], [true, 'node-ambiguous']);
  assert.match(denied.error.message, /left\/worker, right\/worker/);
  assert.deepEqual(store.listAgentStubs(ownerId, { readOnly: true }), before);
  assert.equal(store.named(ownerId, 'worker'), undefined);
  const chosen = await resume('left/worker');
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(store.resolveTaskKey(ownerId, chosen.taskKey, { readOnly: true })?.agentId, store.named(ownerId, 'worker').agentId);
  assert.deepEqual(store.listAgentStubs(ownerId, { readOnly: true }).map(stub => stub.agentPath), ['right/worker']);
});
