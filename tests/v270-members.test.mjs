import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { CURRENT_SURFACE } from '../src/tool-contract.mjs';

const targets = ['codex-cli', 'claude-cli', 'agy-cli'];
const defaultModel = { provider: 'fixture', model: 'alpha' };

async function fixture(t, { createError, beforeProbe, beforeCreate, beforeDeliver } = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-members-v270-'));
  const stateDirectory = path.join(workspace, 'state');
  await mkdir(stateDirectory);
  const deliveries = [];
  const busy = new Set();
  const adapter = (_record, { load }) => ({
    probe: async () => {
      await beforeProbe?.(load());
      return { identity: { application: load().target }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 };
    },
    create: async () => {
      if (createError) throw createError;
      await beforeCreate?.(load());
      return { sessionId: load().sessionId, modelRequestsStarted: 0 };
    },
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    models: async () => ({ groups: [{ id: 'fixture', models: ['alpha', 'beta']
      .map(id => ({ id, reasoningEfforts: ['low', 'high'] })) }], default: defaultModel, routableProviders: ['fixture'] }),
    model: async () => defaultModel,
    selectModel: async () => defaultModel,
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
    observe: async () => {
      const record = load();
      const running = busy.has(record.agentId);
      return { sessionId: record.sessionId, taskId: record.task?.taskId, throughSeq: 0, running,
        reports: [], questions: [], changes: [], tree: { running, settled: !running, nodes: [] } };
    },
    deliver: async input => {
      await beforeDeliver?.(load(), input);
      const reason = input.writeBlockReason();
      if (reason) throw Object.assign(new Error('Fixture write refused.'), { code: reason, notSent: true, terminal: true });
      busy.add(load().agentId);
      deliveries.push(input);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
    turn: async () => ({ state: 'running', correlation: 'request-id' }),
  });
  const service = createScopedAgents({ workspace, stateDirectory, idleSessionCleanup: false,
    agentAutoCleanup: false, antigravityColdStartMonitor: false }, {
    backendAdapters: Object.fromEntries(targets.map(target => [target, adapter])),
    startSharedMonitor: async () => true,
  });
  t.after(async () => {
    await service.drainPolls();
    service.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  });
  const extra = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'v270-members', workspace } };
  const run = args => service.run(args, extra, { surface: CURRENT_SURFACE });
  return { service, store: service.store, extra, run, busy, workspace, deliveries };
}

test('legacy tier, minute and millisecond choices do not reach the delivery backend', async t => {
  const { run, store, service, deliveries } = await fixture(t);
  for (const [index, limits] of [{ timeout: 'medium' }, { timeout: 'max' }, { timeout: 1440 },
    { timeoutMs: 0, timeoutMinutes: 12 }, { timeoutMinutes: 0 }].entries()) {
    const name = 'legacy-limit-' + index;
    const receipt = await run({ name, message: 'offline fixture', ...limits });
    const member = store.list().find(record => record.name === name);
    await service.poll(member.agentId);
    assert.equal(receipt.timeoutMinutes, undefined);
    assert.equal(member.turnTimeoutMs, undefined);
    assert.equal(deliveries.at(-1).timeoutMs, undefined);
  }
});

test('dispatch requires explicit names and non-empty messages before accepting any item', async t => {
  const { run, store } = await fixture(t);
  for (const input of [
    { message: 'missing name' }, { name: 'unused' }, { name: ' ', message: 'empty name' },
    { name: 'unused', message: ' ' }, { tasks: [{ name: 'valid', message: 'test' }, { message: 'missing name' }] },
    { tasks: [{ name: 'valid', message: 'test' }, { name: 'unused' }] },
    { tasks: [{ name: 'valid', message: 'test' }, { name: 'valid', message: 'same member' }] },
  ]) {
    await assert.rejects(run(input));
    assert.equal(store.list().length, 0);
  }
  const batch = await run({ timeout: 'medium', tasks: [
    { name: 'lead1', message: 'one' }, { name: 'review2', message: 'two', timeout: 'max' },
  ] });
  assert.deepEqual(batch.items.map(item => [item.name, item.timeoutMinutes]), [['lead1', undefined], ['review2', undefined]]);
  assert.deepEqual(store.list().map(member => member.role), [undefined, undefined]);
});

for (const target of targets) {
  test(target + ' inherits the selected model and effort and freezes each queue entry', async t => {
    const { run, store, service, busy, deliveries } = await fixture(t);
    const first = await run({ name: 'member', message: 'first', target, lifetime: 'persistent',
      model: 'alpha', effort: 'low', timeout: 'max' });
    const [record] = store.list();
    await service.poll(record.agentId);
    assert.equal(first.timeoutMinutes, undefined);
    assert.equal(deliveries[0].timeoutMs, undefined);

    const second = await run({ name: record.name, message: 'second', model: 'beta', effort: 'high', timeout: 300 });
    const third = await run({ name: record.name, message: 'third' });
    const fourth = await run({ name: record.name, message: 'fourth', effort: 'low', timeout: 'max' });
    const rows = [second, third, fourth].map(receipt => store.supplement(receipt.requestId));
    assert.deepEqual(rows.map(row => [row.selection.model, row.selection.reasoningEffort, row.timeout, row.timeoutMs]), [
      ['beta', 'high', undefined, undefined], ['beta', 'high', undefined, undefined], ['beta', 'low', undefined, undefined],
    ]);
    assert.equal(store.get(record.agentId).task.turnTimeoutMs, undefined);
    assert.equal(third.timeoutMinutes, undefined);
    for (let count = 0; count < 3; count++) {
      busy.delete(record.agentId);
      await service.poll(record.agentId);
    }
    assert.deepEqual(deliveries.slice(1).map(input => [input.model.model, input.model.reasoningEffort, input.timeoutMs]), [
      ['beta', 'high', undefined], ['beta', 'high', undefined], ['beta', 'low', undefined],
    ]);
    busy.delete(record.agentId);
    const completed = store.get(record.agentId);
    completed.state = 'idle';
    completed.task.state = 'completed';
    completed.observation.running = false;
    store.save(completed);
    const next = await run({ name: record.name, message: 'new round' });
    assert.equal(next.reused, true);
    assert.equal(next.timeoutMinutes, undefined);
    await service.poll(record.agentId);
    assert.deepEqual([deliveries.at(-1).model.model, deliveries.at(-1).model.reasoningEffort, deliveries.at(-1).timeoutMs],
      ['beta', 'low', undefined]);
  });
}

test('adopt and resume preserve saved settings while reading legacy role-labelled stubs', async t => {
  const { store, service, extra, run, workspace, deliveries } = await fixture(t);
  await run({ name: 'active', message: 'start' });
  const ownerId = store.list()[0].ownerId;
  assert.deepEqual(store.db.prepare("SELECT name FROM pragma_table_info('team_agent_stubs') WHERE name IN ('role','readOnlyScout')").all(), []);
  assert.deepEqual(store.db.prepare("SELECT name FROM pragma_table_info('team_board_messages') WHERE name='authorRole'").all(), []);
  store.db.exec('ALTER TABLE team_agent_stubs ADD COLUMN role TEXT');
  const archived = { agentId: 'archive', ownerId, rootOwnerId: ownerId, name: 'archive', agentPath: 'archive',
    target: 'agy-cli', workspace, resumeSessionId: 'preserved-native-session', model: 'alpha',
    modelPin: { provider: 'fixture', model: 'beta', reasoningEffort: 'low' }, timeout: 'max', turnTimeoutMs: 0 };
  for (const action of ['adopt', 'resume']) {
    const name = action + '-member';
    store.saveAgentStub({ ...archived, agentId: action, name, agentPath: name });
    store.db.prepare('UPDATE team_agent_stubs SET role=? WHERE agentId=?').run('legacy', action);
    assert.equal(store.agentStub(action).role, undefined);
    const restored = await service.manageTeam({ action, name, message: 'continue' }, extra);
    assert.ok(restored.taskKey, JSON.stringify(restored));
    const member = store.named(ownerId, name);
    await service.poll(member.agentId);
    assert.equal(member.turnTimeoutMs, undefined);
    assert.equal(store.backendState(member.agentId).conversationId, archived.resumeSessionId);
    assert.deepEqual([deliveries.at(-1).model.model, deliveries.at(-1).model.reasoningEffort, deliveries.at(-1).timeoutMs],
      ['beta', 'low', undefined]);
  }
});

test('adopt ignores archived time limits on immediate and later dispatch', async t => {
  const { store, service, extra, run, workspace, deliveries } = await fixture(t);
  const server = new McpServer({ name: 'archive-fixture', version: '2.7.0' });
  registerScopedTools(server, { service, extraFor: () => extra });
  const client = new Client({ name: 'archive-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });

  await run({ name: 'active', message: 'start' });
  const [{ ownerId }] = store.list();
  for (const [name, options] of [
    ['immediate', { name: 'immediate', timeout: 'medium', message: 'continue' }, 120],
    ['deferred', { target: 'deferred', timeout_minutes: 71 }, 71],
  ]) {
    store.saveAgentStub({ agentId: name, ownerId, rootOwnerId: ownerId, name, target: 'claude-cli', workspace,
      resumeSessionId: `session-${name}`, timeout: 'max', turnTimeoutMs: 0 });
    const rejectedAction = JSON.parse((await client.callTool({ name: 'FAC_team', arguments: { action: 'adopt', name } })).content[0].text);
    assert.equal(rejectedAction.error.code, 'invalid-arguments');
    const rejectedTool = JSON.parse((await client.callTool({ name: 'fac_team', arguments: { action: 'adopt', name } })).content[0].text);
    assert.equal(rejectedTool.error.code, 'unknown-tool');
    const adopted = await service.manageTeam({ action: 'adopt', ...options }, extra);
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    assert.equal(adopted.name, name);
    const member = store.named(ownerId, name);
    assert.equal(store.agentStub(name), undefined);
    assert.equal(member.turnTimeoutMs, undefined);
    assert.equal(store.backendState(member.agentId).sessionId, `session-${name}`);
    if (options.message) {
      assert.ok(adopted.taskKey);
    } else {
      assert.equal(adopted.taskKey, undefined);
      assert.equal(member.task, undefined);
      const next = await run({ name, message: 'continue later' });
      assert.equal(next.timeoutMinutes, undefined);
    }
    assert.equal(store.get(member.agentId).task.turnTimeoutMs, undefined);
    await service.poll(member.agentId);
    assert.equal(deliveries.at(-1).timeoutMs, undefined);
  }
});

test('adopt keeps the transferred running round and ignores a legacy time limit', async t => {
  const { store, service, extra, run, busy, deliveries } = await fixture(t);
  const started = await run({ name: 'transferred', message: 'first', lifetime: 'persistent', timeout: 'medium' });
  const [member] = store.list();
  await service.poll(member.agentId);
  assert.equal(deliveries.at(-1).timeoutMs, undefined);

  const recipient = { ...extra, [TRUSTED_CALLER]: { ...extra[TRUSTED_CALLER], conversationId: 'adopt-recipient' } };
  const adopted = await service.manageTeam({ action: 'adopt', name: member.name, timeout: 'max' }, recipient);
  assert.equal(adopted.mode, 'agent');
  const transferred = store.get(member.agentId);
  assert.notEqual(transferred.ownerId, member.ownerId);
  assert.equal(transferred.turnTimeoutMs, undefined);
  assert.equal(transferred.task.taskId, member.task.taskId);
  assert.equal(transferred.task.turnTimeoutMs, undefined);
  assert.ok(store.resolveTaskKey(transferred.ownerId, started.taskKey, { readOnly: true }));
  assert.equal(store.resolveTaskKey(member.ownerId, started.taskKey, { readOnly: true }), null);

  busy.delete(member.agentId);
  transferred.state = 'idle';
  transferred.task.state = 'completed';
  transferred.observation.running = false;
  store.save(transferred);
  const next = await service.run({ name: member.name, message: 'next round' }, recipient, { surface: CURRENT_SURFACE });
  assert.equal(next.timeoutMinutes, undefined);
  await service.poll(member.agentId);
  assert.equal(deliveries.at(-1).timeoutMs, undefined);
});

test('whole-team adoption ignores legacy time limits and preserves the managed ownership boundary', async t => {
  const { store, service, extra, run, workspace } = await fixture(t);
  await run({ name: 'old-member', message: 'first', lifetime: 'persistent', timeout: 'max' });
  await service.poll(store.list()[0].agentId);
  const [member] = store.list();
  const managed = { ...extra, [TRUSTED_CALLER]: verifyManagedCaller(store, {
    agentId: member.agentId, taskId: member.task.taskId, requestId: member.task.requestId, target: member.target,
  }) };
  store.saveAgentStub({ agentId: 'saved', ownerId: member.ownerId, rootOwnerId: member.ownerId, name: 'saved',
    target: 'claude-cli', workspace, timeout: 'max', turnTimeoutMs: 0, modelPin: defaultModel });
  await assert.rejects(service.manageTeam({ action: 'adopt', name: 'saved', timeout: 14 }, managed), { code: 'permission-denied' });
  assert.equal(store.agentStub('saved').turnTimeoutMs, undefined);

  const recipient = { ...extra, [TRUSTED_CALLER]: { ...extra[TRUSTED_CALLER], conversationId: 'team-recipient' } };
  const adopted = await service.manageTeam({ action: 'adopt', target: member.ownerId, timeout: 14 }, recipient);
  assert.equal(adopted.mode, 'owner');
  assert.equal(adopted.adoptedCount, 1);
  assert.equal(adopted.stubsTransferred, 1);
  const transferred = store.get(member.agentId);
  assert.equal(transferred.ownerId, adopted.ownerId);
  assert.equal(transferred.turnTimeoutMs, undefined);
  assert.equal(transferred.task.turnTimeoutMs, undefined);
  const stub = store.agentStub('saved');
  assert.equal(stub.rootOwnerId, adopted.ownerId);
  assert.equal(stub.turnTimeoutMs, undefined);
  assert.deepEqual(stub.modelPin, defaultModel);
  const revived = await service.manageTeam({ action: 'adopt', name: 'saved', message: 'continue' }, recipient);
  assert.ok(revived.taskKey);
  assert.equal(store.named(adopted.ownerId, 'saved').task.turnTimeoutMs, undefined);
});

test('a startup failure retains the full error for the owner task key', async t => {
  const createError = Object.assign(new Error('The fixture could not start. Restart the fixture process.'), { code: 'fixture-launch' });
  const { run, store, service, extra } = await fixture(t, { createError });
  const result = await run({ name: 'failed-member', message: 'begin' });
  const [record] = store.list();
  assert.equal(record.state, 'failed');
  assert.equal(record.task.failure.message, createError.message);
  assert.equal(result.error.code, createError.code);
  assert.ok(result.taskKey);
  const waited = await service.wait({ taskKeys: [result.taskKey], timeoutSeconds: 0 }, extra);
  const failure = waited.events.find(event => event.type === 'failed');
  assert.equal(failure?.taskKey, result.taskKey);
  assert.equal(failure?.error?.code, createError.code);
  assert.equal(failure?.error?.message, createError.message);
  store.remove(record, { deliveredReceipt: true });
  const retained = store.resolveTaskKey(record.ownerId, result.taskKey, { readOnly: true });
  assert.deepEqual(retained.failure, record.task.failure);
});

test('both task-key waits retain a vanished once member and its original failure', async t => {
  const createError = Object.assign(new Error('Startup failed. The fixture socket is missing.'), { code: 'fixture-launch' });
  const { run, store, service, extra, workspace } = await fixture(t, { createError });
  const result = await run({ name: 'failed-once', message: 'begin', lifetime: 'once' });
  const [record] = store.list();
  const original = { ...record.task.failure, action: 'Start the fixture listener and retry.', detail: { phase: 'startup' } };
  record.task.failure = original;
  store.save(record);
  store.remove(record, { deliveredReceipt: true });
  assert.equal(store.get(record.agentId), undefined);
  assert.equal(store.agentStub(record.agentId), undefined);
  for (const followChain of [false, true]) {
    const args = { taskKeys: [result.taskKey], timeoutSeconds: 0, raw: true, followChain };
    const output = await service.wait(args, extra);
    assert.equal(output.timedOut, false);
    const [event] = output.events;
    assert.equal(output.events.length, 1);
    assert.deepEqual({ name: event.name, taskKey: event.taskKey, type: event.type, error: event.error },
      { name: record.name, taskKey: result.taskKey, type: 'failed', error: original });
    const foreign = { ...extra, [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'foreign', workspace } };
    await assert.rejects(service.wait(args, foreign), { code: 'task-receipt-unavailable' });
  }
  store.db.prepare("UPDATE task_keys SET failure=NULL, baseline=json_remove(baseline,'$.failureName') WHERE key=?")
    .run(result.taskKey);
  for (const followChain of [false, true]) {
    const output = await service.wait({ taskKeys: [result.taskKey], timeoutSeconds: 0, raw: true, followChain }, extra);
    const [event] = output.events;
    assert.equal(event.type, 'failed');
    assert.equal(event.name, record.name);
    assert.equal(event.error.code, original.code);
    assert.equal(event.error.message, 'The dispatched input failed.');
  }
});

async function boardFixture(t, hooks) {
  const f = await fixture(t, hooks);
  const { run, store, service, workspace, busy } = f;
  await run({ name: 'root', message: 'begin', lifetime: 'persistent' });
  const root = store.list()[0];
  await service.poll(root.agentId);
  const add = (name, parent, { running = false } = {}) => {
    const id = 'board-fixture-' + name;
    const requestId = 'request-' + name;
    const member = {
      agentId: id, ownerId: root.ownerId, name, workspace, created: true, target: 'codex-cli',
      lifetime: 'persistent', state: running ? 'running' : 'idle', parentAgentId: parent.agentId, sessionId: 'session-' + name,
      ...(running ? { task: { taskId: 'task-' + name, requestId, state: 'running', startedAt: new Date().toISOString(),
        reports: [], answers: [], dispatches: [{ requestId, accepted: true, kind: 'task', state: 'running' }] } } : {}),
    };
    store.insert(member);
    if (running) busy.add(id);
    return member;
  };
  const caller = member => ({ contract: '2.6', [TRUSTED_CALLER]: verifyManagedCaller(store, {
    agentId: member.agentId, taskId: member.task.taskId, requestId: member.task.requestId, target: member.target,
  }) });
  const ready = member => {
    const current = store.get(member.agentId);
    current.task.dispatches[0].state = 'completed';
    store.save(current);
    busy.delete(member.agentId);
  };
  const lastRoute = () => store.listBoardMessages(root.ownerId).messages.at(-1).routed[0];
  return { ...f, root, add, caller, ready, lastRoute };
}

test('ordinary board routes allow descendants and active same-parent siblings while blocking urgent or outside branches', async t => {
  const { service, store, root, add, caller, ready, extra, deliveries, busy } = await boardFixture(t);
  const parent = add('parent', root, { running: true });
  const peer = add('peer', root);
  const nephew = add('nephew', peer);
  const child = add('child', parent);
  for (const name of [root.name, nephew.name]) {
    await assert.rejects(service.postBoard({ message: '@child @' + name + ' check' }, caller(parent)),
      { code: 'permission-denied' });
  }
  await assert.rejects(service.postBoard({ message: '@peer urgent denied', urgent: true }, caller(parent)),
    { code: 'permission-denied' });
  assert.deepEqual(store.listBoardMessages(root.ownerId).messages, []);
  store.reparentAgent(child.agentId, peer.agentId);
  assert.throws(() => store.postBoardMessage(() => ({
    rootOwnerId: root.ownerId, authorAgentId: parent.agentId, text: 'previously checked',
    routed: [{ action: 'deferred', targetAgentId: child.agentId }],
  })), { code: 'permission-denied' });
  assert.deepEqual(store.boardRouteAgents(), []);
  store.reparentAgent(child.agentId, parent.agentId);
  const sent = await service.postBoard({ message: '@child authorized' }, caller(parent));
  assert.equal(sent.routed[0].action, 'woken');
  assert.ok(sent.routed[0].taskKey);

  const makeIdle = member => {
    const current = store.get(member.agentId);
    current.state = 'idle';
    delete current.task;
    store.save(current);
    busy.delete(member.agentId);
  };
  const makeRunning = member => {
    const current = store.get(member.agentId);
    const req = 'req-active-' + member.name;
    current.state = 'running';
    current.task = {
      taskId: 'task-active-' + member.name, requestId: req, state: 'running', startedAt: new Date().toISOString(),
      reports: [], answers: [], dispatches: [{ requestId: req, accepted: true, kind: 'task', state: 'running' }],
    };
    store.save(current);
    busy.add(member.agentId);
    return current;
  };
  const sib1 = await service.postBoard({ message: '@peer r1' }, caller(parent));
  assert.equal(sib1.routed[0].action, 'woken');
  makeIdle(parent);
  const runningPeer = makeRunning(peer);
  const sib2 = await service.postBoard({ message: '@parent r2' }, caller(runningPeer));
  assert.equal(sib2.routed[0].action, 'woken');
  makeIdle(peer);
  const runningParent = makeRunning(parent);
  const sib3 = await service.postBoard({ message: '@peer r3' }, caller(runningParent));
  assert.equal(sib3.routed[0].action, 'woken');
  makeIdle(parent);
  const runningPeerAgain = makeRunning(peer);
  const sib4 = await service.postBoard({ message: '@parent r4 capped' }, caller(runningPeerAgain));
  assert.equal(sib4.routed[0].action, 'silent');

  makeIdle(peer);
  const posted = await service.postBoard({ message: '@peer owner authorization' }, extra);
  assert.equal(posted.message.author, 'owner');
  assert.equal(posted.routed[0].action, 'woken');
  assert.ok(deliveries.some(input => input.message.includes('authorized')));
  assert.ok(deliveries.some(input => input.message.includes('owner authorization')));
});

test('deferred and pre-upgrade board routes cannot wake a non-sibling branch or an urgent sibling', async t => {
  const { service, store, root, add, caller, extra, ready, lastRoute, deliveries } = await boardFixture(t);
  const parent = add('parent', root, { running: true });
  const uncle = add('uncle', root, { running: true });
  const child = add('child', parent, { running: true });
  const initial = await service.postBoard({ message: '@child delayed' }, caller(parent));
  assert.equal(initial.routed[0].action, 'deferred');
  store.reparentAgent(child.agentId, uncle.agentId);
  ready(child);
  await service.poll(child.agentId);
  assert.equal(lastRoute().error.code, 'board-route-stale');
  assert.deepEqual(store.boardRouteAgents(), []);

  const nephew = add('nephew', uncle, { running: true });
  const legacy = await service.postBoard({ message: '@nephew old rule' }, extra);
  assert.equal(legacy.routed[0].action, 'deferred');
  store.db.prepare('UPDATE team_board_messages SET authorAgentId=? WHERE seq=?').run(parent.agentId, legacy.seq);
  ready(nephew);
  await service.poll(nephew.agentId);
  assert.equal(lastRoute().error.code, 'board-route-stale');
  assert.deepEqual(store.boardRouteAgents(), []);
  assert.equal(deliveries.length, 1);
});

test('native write and route settlement recheck ancestry after asynchronous work', async t => {
  let move;
  const { service, store, root, add, caller, ready, lastRoute, deliveries } = await boardFixture(t, {
    beforeDeliver: (_record, input) => { if (input.kind === 'board') move?.(); },
  });
  const parent = add('parent', root, { running: true });
  const branch = add('branch', parent);
  const target = add('target', branch, { running: true });
  const current = store.get(target.agentId);
  current.task.dispatches[0].state = 'completed';
  store.save(current);
  const f = await service.postBoard({ message: '@target queued' }, caller(parent));
  assert.equal(f.routed[0].action, 'deferred');
  const route = store.boardRoutes(target.agentId)[0];
  store.reparentAgent(branch.agentId, root.agentId);
  store.finishBoardRoute(route, { action: 'woken' }, { taskId: current.task.taskId });
  assert.equal(lastRoute().error.code, 'board-route-stale');
  assert.equal(store.taskKeyForRequest(target.ownerId, route.requestId), undefined);
  store.reparentAgent(branch.agentId, parent.agentId);

  const late = await service.postBoard({ message: '@target race' }, caller(parent));
  assert.equal(late.routed[0].action, 'deferred');
  const peerConnection = new RosterStore(store.location);
  try {
    move = () => peerConnection.reparentAgent(branch.agentId, root.agentId);
    ready(target);
    await service.poll(target.agentId);
  } finally { peerConnection.close(); }
  assert.equal(lastRoute().error.code, 'board-route-stale');
  assert.equal(deliveries.length, 1);
});

test('archived board revival rechecks the saved branch in the insert transaction', async t => {
  let move;
  const { service, store, root, add, caller, extra, deliveries } = await boardFixture(t, {
    beforeProbe: record => { if (record.revivedFrom) move?.(); },
  });
  const parent = add('parent', root, { running: true });
  const branch = add('branch', parent);
  const stub = { agentId: 'old-archive', rootOwnerId: root.ownerId, ownerId: root.ownerId, name: 'archive',
    agentPath: 'root/parent/branch/archive', parentAgentId: branch.agentId, target: 'codex-cli', workspace: root.workspace };
  store.saveAgentStub(stub);
  move = () => store.reparentAgent(branch.agentId, root.agentId);
  const stale = await service.postBoard({ message: '@archive stale restore' }, caller(parent));
  assert.equal(stale.routed[0].error.code, 'board-route-stale');
  assert.ok(store.agentStub(stub.agentId));
  assert.equal(store.named(root.ownerId, stub.name), undefined);
  assert.equal(deliveries.length, 1);
  move = undefined;
  const restored = await service.postBoard({ message: '@archive restore' }, extra);
  assert.equal(restored.routed[0].action, 'revived');
  assert.equal(store.named(root.ownerId, stub.name).parentAgentId, branch.agentId);
  assert.equal(store.agentStub(stub.agentId), undefined);
});

test('archive retargeting settles stale routes when the branch moves after member insertion', async t => {
  let move;
  const { service, store, root, add, caller, deliveries } = await boardFixture(t, {
    beforeCreate: record => { if (record.revivedFrom) move(); },
  });
  const parent = add('parent', root, { running: true });
  const branch = add('branch', parent);
  const stub = { agentId: 'archive-before-retarget', rootOwnerId: root.ownerId, ownerId: root.ownerId, name: 'archive',
    agentPath: 'root/parent/branch/archive', parentAgentId: branch.agentId, target: 'codex-cli', workspace: root.workspace };
  store.saveAgentStub(stub);
  move = () => store.reparentAgent(branch.agentId, root.agentId);
  const stale = await service.postBoard({ message: '@archive stale retarget' }, caller(parent));
  assert.equal(stale.routed[0].error.code, 'board-route-stale');
  assert.ok(store.agentStub(stub.agentId));
  assert.equal(store.named(root.ownerId, stub.name).task, undefined);
  assert.deepEqual(store.boardRouteAgents(), []);
  assert.equal(deliveries.length, 1);
});
