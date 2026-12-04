import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { checkWorkerCapacity as checkSlots, getWorkerCapacitySnapshot, withWorkerAdmission } from '../src/process-cage.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { currentTeamSchema, runSchema } from '../src/tool-contract.mjs';
import { compactBatchReceipts, compactRun, compactStatus } from '../src/tool-view.mjs';

const workspace = process.cwd();
const conversationId = 'v261-test';
const rootOwnerId = ownerIdForSource('antigravity', conversationId);
const extra = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace } };
const at = new Date().toISOString();
const targets = ['codex-cli', 'claude-cli', 'agy-cli'];
const tmp = path.join(tmpdir(), 'v261-priority-service');

function member(name, fields = {}) {
  return { agentId: 'agent-' + name, ownerId: rootOwnerId, name, sessionId: 'session-' + name,
    target: 'codex-cli', lifetime: 'persistent', state: 'idle', created: true, createdAt: at, updatedAt: at,
    workspace, history: [], ...fields };
}

function fixture(t, { deliver, checkWorkerCapacity, history, config = {}, snapshot,
  store = new RosterStore(':memory:') } = {}) {
  t.after(() => store.close());
  const adapter = record => ({
    ...Object.fromEntries(BACKEND_METHODS.map(method => [method, async () => undefined])),
    probe: async () => ({ identity: { application: record.target }, methods: [], treeProtocol: 1, reportProtocol: 1 }),
    models: async () => ({ defaultModel: 'fixture-model',
      groups: [{ id: 'fixture', models: [{ id: 'fixture-model', reasoningEfforts: ['max'] }] }] }),
    create: async () => ({ sessionId: record.sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1 }),
    observe: async () => ({ sessionId: record.sessionId, taskId: record.task?.taskId,
      running: false, throughSeq: 0, messages: [], questions: [], reports: [],
      tree: { nodes: [], settled: false, running: false } }),
    history: async () => ({ messages: history ?? [], hasMore: false }),
    cursor: async () => ({ throughSeq: 0 }),
    turn: async () => ({ state: 'running' }),
    deliver: async input => {
      await deliver?.(record, input);
      return { accepted: true, delivery: 'new-turn', turnId: input.requestId };
    },
    destroy: async () => ({ destroyed: true }),
  });
  mkdirSync(tmp, { recursive: true });
  const stateDirectory = mkdtempSync(path.join(tmp, 'service-'));
  const service = createScopedAgents({ workspace, stateDirectory, disabledTargets: ['codex-desktop'], ...config }, {
    store, backendAdapters: Object.fromEntries(targets.map(target => [target, adapter])),
    startSharedMonitor: async () => true, captureFiles: async () => ({}),
    getWorkerCapacitySnapshot: snapshot ?? (async () => ({ freeMemoryMB: 456, runningCount: 1, maxRunning: 4 })),
    checkWorkerCapacity: checkWorkerCapacity ?? (async () => {}),
  });
  return { service, store };
}

function assertWatermarks(result, queuedCount) {
  for (const [key, value] of Object.entries({ freeMemoryMB: 456, runningCount: 1, maxRunning: 4, queuedCount })) {
    assert.equal(result[key], value, key);
  }
}

test('run persists priorities and leaves capacity telemetry to status', async t => {
  const { service, store } = fixture(t);
  const args = runSchema.parse({ target: 'codex-cli', priority: 'low', tasks: [
    { name: 'Low', message: 'one' }, { name: 'High', message: 'two', priority: 'high' },
  ] });
  store.insert(member('Low'));
  store.insert(member('High'));
  store.insert(member('Urgent'));
  const result = await service.run(args, extra, { surface: 'v2.5' });
  assert.deepEqual(result.items.map(item => item.priority), ['low', 'high']);
  const batchReceipt = { items: result.items.map(({ name, taskKey }) => ({ name, taskKey })), wakeCmd: result.wakeCmd };
  assert.deepEqual(compactRun(result, { current: true }), batchReceipt);
  assert.deepEqual(compactBatchReceipts(result, { current: true }), batchReceipt);
  assertWatermarks(compactRun(result), 2);
  const urgent = await service.run({ name: 'Urgent', message: 'three', mode: 'urgent' }, extra, { surface: 'v2.5' });
  assert.equal(urgent.priority, 'high');
  assert.equal(store.get('agent-Low').task.priority, 'low');
  assert.equal(store.get('agent-High').task.priority, 'high');
  assert.deepEqual(compactRun(urgent, { current: true }), { name: 'Urgent', taskKey: urgent.taskKey, wakeCmd: urgent.wakeCmd });
  assert.equal(runSchema.safeParse({ name: 'Reserved', target: 'codex-cli', priority: 'normal' }).success, false);
  assertWatermarks(compactStatus(await service.status(extra)).capacity, 3);
  assert.equal(runSchema.safeParse({ name: 'Bad', message: 'task', priority: 'surge' }).success, false);
});

test('managed callers use normal priority unless a run selects explicit priority or urgent mode', async t => {
  const { service, store } = fixture(t);
  const lead = member('Lead', { roleTier: 'lead', priority: 'low', state: 'running',
    task: { taskId: 'lead-task', state: 'running', dispatches: [{ requestId: 'lead-request', accepted: true }] } });
  store.insert(lead);
  for (const name of ['Default', 'Urgent', 'Explicit']) store.insert(member(name, { parentAgentId: lead.agentId }));
  const caller = { contract: '2.6', [TRUSTED_CALLER]: { source: 'managed-cli', callerAgentId: lead.agentId,
    callerTaskId: 'lead-task', callerRequestId: 'lead-request', ownerId: lead.ownerId, workspace, target: lead.target } };
  const result = await service.run({ tasks: [
    { name: 'Default', message: 'use the default' },
    { name: 'Urgent', message: 'urgent', mode: 'urgent' },
    { name: 'Explicit', message: 'explicit', mode: 'urgent', priority: 'normal' },
  ] }, caller, { surface: 'v2.5' });
  assert.deepEqual(result.items.map(item => item.priority), ['normal', 'high', 'normal'], JSON.stringify(result.errors));
  assert.equal(store.get('agent-Lead').priority, 'low');
});

test('capacity retries let high pass a memory-blocked low and preserve FIFO across headless adapters', async t => {
  const sent = [], checked = [];
  let lowBlocked = true;
  const failLow = priority => {
    if (priority === 'low' && lowBlocked) throw Object.assign(new Error('memory'), {
      code: 'worker-capacity', reason: 'memory', notSent: true,
    });
  };
  const { service, store } = fixture(t, {
    deliver: async (record, { priority }) => { failLow(priority); sent.push([record.name, priority, record.target]); },
    checkWorkerCapacity: async (_config, { priority }) => { checked.push(priority); failLow(priority); },
  });
  for (const [name, target] of [['Low', 'codex-cli'], ['First', 'agy-cli'], ['Second', 'claude-cli'], ['Normal', 'codex-cli']]) {
    store.insert(member(name, { target }));
  }
  const run = (name, priority) => service.run({ name, priority, message: name }, extra, { surface: 'v2.5' });
  const poll = name => service.poll('agent-' + name);
  await run('Low', 'low');
  await poll('Low');
  assert.equal(store.get('agent-Low').task.dispatches[0].error.code, 'worker-capacity');
  await run('First', 'high');
  await run('Second', 'high');
  await run('Normal', 'normal');
  await poll('Second');
  await poll('Normal');
  assert.deepEqual(sent, []);
  await poll('First');
  await poll('Second');
  await poll('Normal');
  const low = store.get('agent-Low');
  delete low.task.dispatches[0].nextAttemptAt;
  store.save(low);
  await poll('Low');
  assert.ok(checked.includes('low'));
  lowBlocked = false;
  const retry = store.get('agent-Low');
  delete retry.task.dispatches[0].nextAttemptAt;
  store.save(retry);
  await poll('Low');
  assert.deepEqual(sent, [
    ['First', 'high', 'agy-cli'], ['Second', 'high', 'claude-cli'],
    ['Normal', 'normal', 'codex-cli'], ['Low', 'low', 'codex-cli'],
  ]);
  assert.equal(store.queuedWorkerCount(), 0);
});

test('team priority updates selected descendants and reorders persisted work', async t => {
  const { service, store } = fixture(t);
  for (const record of [member('Lead'), member('Child', { parentAgentId: 'agent-Lead' }), member('Other')]) store.insert(record);
  for (const [name, priority] of [['Other', 'normal'], ['Lead/Child', 'low']]) {
    await service.run({ name, priority, message: name }, extra, { surface: 'v2.5' });
  }
  assert.equal(store.capacityQueueHead().agentId, 'agent-Other');
  await service.manageTeam(currentTeamSchema.parse({ action: 'priority', target: 'Lead', priority: 'high' }), extra);
  assert.equal(store.get('agent-Child').priority, 'low');
  const result = await service.manageTeam(currentTeamSchema.parse({
    action: 'priority', name: 'Lead', priority: 'high', subtree: true,
  }), extra);
  assert.deepEqual(result.updated, ['Lead', 'Child']);
  assert.equal(store.capacityQueueHead().agentId, 'agent-Child');
  assert.equal(currentTeamSchema.safeParse({ action: 'priority', name: 'Lead' }).success, false);
});

test('manual priority survives explicit rounds and becomes the next default for an idle member and its descendants', async t => {
  const sent = [];
  const { service, store } = fixture(t, { deliver: async (record, input) => sent.push([record.name, input.priority]) });
  for (const record of [member('Lead'), member('Child', { parentAgentId: 'agent-Lead' })]) store.insert(record);
  const run = (name, priority) => service.run({ name, priority, message: 'assignment' }, extra, { surface: 'v2.5' });
  await service.manageTeam({ action: 'priority', name: 'Lead', priority: 'high', subtree: true }, extra);
  const override = await run('Lead', 'low');
  assert.equal(override.priority, 'low');
  await service.poll('agent-Lead');
  const lead = store.get('agent-Lead');
  lead.state = 'idle';
  lead.task.state = 'completed';
  store.save(lead);
  const inheritedManual = await run('Lead');
  assert.equal(inheritedManual.priority, 'high');
  assert.equal(store.get('agent-Lead').task.priority, 'high');
  assert.equal(compactRun(inheritedManual, { current: true }).priority, undefined);
  assert.equal((await run('Lead/Child')).priority, 'high');
  await service.poll('agent-Lead');
  await service.poll('agent-Child');
  assert.deepEqual(sent, [['Lead', 'low'], ['Lead', 'high'], ['Child', 'high']]);
});

test('capacity telemetry errors keep run task keys, status and measured queue depth', async t => {
  const { service, store } = fixture(t, { snapshot: async () => {
    throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  } });
  store.insert(member('First'));
  store.insert(member('Second'));
  const result = await service.run({ tasks: [{ name: 'First', message: 'first' }, { name: 'Second', message: 'second' }] },
    extra, { surface: 'v2.5' });
  const receipt = compactBatchReceipts(result, { current: true });
  assert.deepEqual(Object.keys(receipt).sort(), ['items', 'wakeCmd']);
  for (const { name, taskKey } of receipt.items) {
    assert.ok(taskKey);
    assert.equal(store.resolveTaskKey(rootOwnerId, taskKey, { readOnly: true }).agentId, 'agent-' + name);
  }
  assert.deepEqual(compactStatus(await service.status(extra)).capacity,
    { freeMemoryMB: null, runningCount: null, maxRunning: null, queuedCount: 2 });
});

function sharedSlots(t) {
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(path.join(tmp, 'coordination-'));
  const profiles = path.join(root, 'profiles');
  mkdirSync(profiles);
  const configFile = path.join(root, 'config.json');
  writeFileSync(configFile, '{}');
  const config = { configFile, maxGlobalRunning: 1, minFreePhysicalMemoryMB: 0 };
  const options = { root: path.join(root, 'admission'), freeMemory: () => 16 * 1024 ** 3 };
  const sent = [];
  const admitted = (name, priority, start) => withWorkerAdmission({
    managedResources: true, config, directory: path.join(root, name), priority,
  }, { workerAdmission: options }, start);
  function profile(name) {
    writeFileSync(path.join(profiles, name + '.json'), JSON.stringify({ workspace }));
    const stateDirectory = path.join(root, 'state', 'profiles', name);
    return fixture(t, { config: { ...config, stateDirectory }, store: new RosterStore(path.join(stateDirectory, 'roster.sqlite')),
      snapshot: () => getWorkerCapacitySnapshot(config, options),
      checkWorkerCapacity: (_config, { priority }) => checkSlots(config, { ...options, priority }),
      deliver: (record, { priority }) => admitted(record.name, priority, () => sent.push(record.name)) });
  }
  return { profile, admitted, sent, profiles };
}

for (const [caseName, olderPriority, newerPriority, expected] of [
  ['higher priority', 'low', 'high', ['Newer', 'Older']],
  ['FIFO at equal priority', 'normal', 'normal', ['Older', 'Newer']],
]) {
  test('separate profiles sharing one real slot respect ' + caseName + ' under reverse polling', async t => {
    const { profile, admitted, sent, profiles } = sharedSlots(t);
    // The earlier request uses the profile that sorts last on disk.
    const older = profile('z-older');
    const newer = profile('a-newer');
    const active = { Older: older, Newer: newer };
    profile('empty');
    const retired = profile('retired');
    older.store.insert(member('Older'));
    newer.store.insert(member('Newer'));
    const run = (instance, name, priority) => instance.service.run({ name, priority, message: name }, extra, { surface: 'v2.5' });
    const poll = name => active[name].service.poll('agent-' + name);
    await admitted('held', 'normal', async () => {
      await run(older, 'Older', olderPriority);
      await poll('Older');
      assert.equal(older.store.get('agent-Older').task.dispatches[0].error.reason, 'slots');
      await run(newer, 'Newer', newerPriority);
      assert.deepEqual(sent, []);
    });
    retired.store.insert(member('Retired'));
    await run(retired, 'Retired', 'high');
    renameSync(path.join(profiles, 'retired.json'), path.join(profiles, 'retired.disabled'));
    const pending = older.store.get('agent-Older');
    delete pending.task.dispatches[0].nextAttemptAt;
    older.store.save(pending);
    await poll(expected[1]);
    assert.deepEqual(sent, []);
    await poll(expected[0]);
    await poll(expected[1]);
    assert.deepEqual(sent, expected);
  });
}

test('board transactions enforce subtree routing across consecutive posts and new assignments', async t => {
  const { service, store } = fixture(t);
  const a = member('A', { parentAgentId: 'agent-Lead' });
  const b = member('B', { parentAgentId: 'agent-Lead' });
  const lead = member('Lead');
  for (const record of [lead, a, b]) store.insert(record);
  const post = (author, target) => store.postManagedBoardMessage(() => ({
    rootOwnerId, authorAgentId: author?.agentId, text: 'board post',
    routed: target ? [{ targetAgentId: target.agentId, action: 'deferred' }] : [],
  })).routed[0]?.action;
  const checkScope = () => {
    for (const [author, target] of [[a, b], [b, a], [a, lead]]) {
      assert.throws(() => post(author, target), { code: 'permission-denied' });
    }
  };
  checkScope();
  assert.equal(store.boardRoutes(a.agentId).length, 0);
  post(lead);
  checkScope();
  await service.run({ name: 'Lead/A', message: 'new assignment' }, extra, { surface: 'v2.5' });
  checkScope();
  assert.equal(post(lead, a), 'deferred');
  assert.equal(store.boardRoutes(a.agentId).length, 1);
});

test('observation migration retains recent messages and inspect still returns backend history', async t => {
  const messages = Array.from({ length: 26 }, (_, seq) => ({ seq, text: String(seq) }));
  const { service, store } = fixture(t, { history: messages });
  const saved = member('Idle', { observation: { messages, summary: 'summary' }, lastReport: 'report' });
  store.insert(saved);
  store.db.prepare("DELETE FROM schema_meta WHERE key='observation-message-retention'").run();
  store.trimStoredObservationMessages();
  const migrated = store.get(saved.agentId);
  assert.deepEqual(migrated.observation, { messages: messages.slice(-20), summary: 'summary' });
  assert.equal(migrated.lastReport, 'report');
  migrated.state = 'failed';
  migrated.observation.messages = messages;
  store.save(migrated);
  assert.deepEqual(store.get(saved.agentId).observation.messages, messages.slice(-20));
  const inspected = await service.inspect({ name: 'Idle', view: 'messages', maxMessages: 26 }, extra);
  assert.equal(inspected.messages.length, 26);
});

test('explicit kick clears an absent worktree and retains an existing unverified directory', async t => {
  const { service, store } = fixture(t);
  mkdirSync(tmp, { recursive: true });
  const existing = mkdtempSync(path.join(tmp, 'kick-'));
  t.after(() => rmdirSync(existing));
  store.insert(member('Missing', { repoRoot: workspace, worktreePath: path.join(existing, 'missing') }));
  store.insert(member('Present', { repoRoot: workspace, worktreePath: existing }));
  const kick = name => service.manageTeam({ action: 'kick', name, discard_worktree: true }, extra);
  assert.equal((await kick('Present')).ok, false);
  assert.ok(store.get('agent-Present'));
  assert.equal((await kick('Missing')).ok, true);
  assert.equal(store.get('agent-Missing'), undefined);
});

test('uncontended fresh dispatches start immediately without stalling behind an unpolled older peer', async t => {
  const sent = [];
  const { service, store } = fixture(t, { deliver: async record => sent.push(record.name) });
  store.insert(member('Unpolled'));
  store.insert(member('Targeted'));
  await service.run({ name: 'Unpolled', message: 'left unpolled' }, extra, { surface: 'v2.5' });
  await service.run({ name: 'Targeted', message: 'polled directly' }, extra, { surface: 'v2.5' });
  assert.equal(store.hasCapacityBacklog(), false);
  await service.poll('agent-Targeted');
  assert.deepEqual(sent, ['Targeted']);
});
