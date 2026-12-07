import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { startReportService } from '../src/claude-report-server.mjs';
import { registerScopedTools, scopedManagement } from '../src/mcp-server.mjs';
import { ownerIdForSource } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { RosterStore, submissionRef } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { LEGACY_SURFACE, SERVER_INSTRUCTIONS, forwardCall } from '../src/tool-contract.mjs';
import { compactCurrentWait, compactWait } from '../src/tool-view.mjs';

const publicNames = ['FAC_run', 'FAC_answer', 'FAC_team'];
const parentNames = ['FAC_ask', 'FAC_report'];
const executionTargets = ['codex-cli', 'claude-cli', 'agy-cli'];
const sorted = values => [...values].sort();
const payload = result => JSON.parse(result.content[0].text);
const contents = async (client, name, args = {}, meta) => payload(await client.callTool({ name, arguments: args, _meta: meta }));

function assertFlatToolSchemas(tools) {
  for (const { name, inputSchema } of tools) {
    for (const keyword of ['allOf', 'oneOf', 'anyOf', 'if', 'then']) {
      assert.equal(Object.hasOwn(inputSchema, keyword), false, `${name} has top-level ${keyword}`);
    }
  }
}

async function connect(t, server) {
  const client = new Client({ name: 'surface-test', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

async function rosterFixture(t, options = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'surface-'));
  const service = createScopedAgents({ workspace, stateDirectory: path.join(workspace, 'state'),
    configFile: path.join(workspace, 'config.json'), idleSessionCleanup: false, ...options.config }, {
    startSharedMonitor: async () => true,
    backendAdapterLoader: async (_target, adapters) => {
      const adapter = adapters?.[_target];
      if (!adapter) throw new Error('No fixture backend for this target.');
      return adapter;
    },
    ...options.service,
  });
  const { store } = service;
  const owner = (conversationId = 'surface') => {
    const ownerId = ownerIdForSource('antigravity', conversationId);
    const caller = { source: 'antigravity', conversationId, workspace };
    store.saveOwner({ ...caller, ownerId });
    return { ownerId, caller };
  };
  const seed = (ownerId, name, fields = {}) => {
    const state = fields.state ?? 'running';
    const at = new Date().toISOString();
    const requestId = randomUUID();
    const record = { name, ownerId, agentId: 'agent-' + randomUUID(), sessionId: randomUUID(), workspace,
      rootWorkspace: workspace, lifetime: 'persistent', target: 'codex-cli', state, created: true, createdAt: at,
      task: { taskId: randomUUID(), requestId, state, startedAt: at, answers: [], reports: [],
        dispatches: [{ requestId, kind: 'task', accepted: true }] }, ...fields };
    store.insert(record);
    return { record, key: store.saveTaskKey(ownerId, record.agentId, record.task.requestId, record.task.taskId) };
  };
  const clientFor = async caller => {
    const server = new McpServer({ name: 'surface-fixture', version: '1.0.0' });
    scopedManagement({ service })({ server, trusted: () => caller,
      ...(caller.source === 'managed-cli' ? { managedCaller: caller } : {}) });
    return connect(t, server);
  };
  t.after(async () => {
    await service.drainPolls();
    await service.flushSettlements();
    service.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  });
  return { service, store, workspace, owner, seed, clientFor };
}

test('authenticated MCP inspect reconciles original exit receipts without following a replacement', async t => {
  const f = await rosterFixture(t);
  const { ownerId, caller } = f.owner();
  const original = f.seed(ownerId, 'member').record;
  const requestId = randomUUID();
  const root = await f.clientFor(caller);
  const inspect = (client, id, name = 'member') => contents(client, 'fac_inspect',
    { name, view: 'summary' }, { 'futureaide/inspectExitRequestId': id });
  const receipt = f.store.beginExitReceipt({ ownerId }, requestId, original, [original], {});
  assert.deepEqual(await inspect(root, requestId), { exitReceipt: receipt });
  receipt.status = 'unknown';
  receipt.members[0].process = 'stopped';
  f.store.saveExitReceipt(ownerId, receipt);
  assert.deepEqual(await inspect(root, requestId), { exitReceipt: receipt });

  receipt.status = 'completed';
  receipt.result = { action: 'kick', name: original.name, ok: true, deleted: true };
  f.store.remove(original, { exit: { ownerId, receipt } });
  assert.deepEqual(await contents(root, 'fac_inspect', { name: original.name, view: 'summary' }),
    { exitReceipts: [receipt] });
  const replacement = f.seed(ownerId, original.name).record;
  assert.deepEqual(await inspect(root, requestId, 'absent'), { exitReceipt: receipt });
  const replay = await contents(root, 'fac_team', { action: 'kick', name: original.name },
    { 'futureaide/exitRequestId': requestId });
  assert.deepEqual(replay, { action: 'kick', ok: true, affected: original.name });
  const summary = await contents(root, 'fac_inspect', { name: replacement.name });
  assert.equal(summary.state, 'running');
  assert.deepEqual(summary.exitReceipts, [receipt]);
  assert.equal(f.store.get(replacement.agentId).task.taskId, replacement.task.taskId);
  assert.deepEqual(await inspect(await f.clientFor(f.owner('unrelated').caller), requestId), { exitReceipt: null });
  assert.deepEqual(await inspect(root, randomUUID()), { exitReceipt: null });

  const managed = async name => {
    const { record } = f.seed(ownerId, name);
    return verifyManagedCaller(f.store, { agentId: record.agentId, taskId: record.task.taskId,
      requestId: record.task.requestId, target: record.target });
  };
  const parent = await managed('parent');
  const sibling = await managed('sibling');
  const child = f.seed(ownerId, 'child', { parentAgentId: parent.callerAgentId }).record;
  const childId = randomUUID();
  const childReceipt = f.store.beginExitReceipt(parent, childId, child, [child], {});
  f.store.remove(child);
  const parentClient = await f.clientFor(parent);
  assert.deepEqual(await inspect(parentClient, childId, child.name), { exitReceipt: childReceipt });
  assert.deepEqual(await contents(parentClient, 'fac_inspect', { name: child.name }),
    { exitReceipts: [childReceipt] });
  assert.deepEqual(await inspect(await f.clientFor(sibling), childId, child.name), { exitReceipt: null });
  assert.deepEqual(await inspect(root, childId, child.name), { exitReceipt: null });
  assert.equal((await contents(parentClient, 'fac_inspect', { name: 'member' })).error.code, 'permission-denied');
});

test('public report task selects the corresponding authorised round and keeps cached references', async t => {
  const f = await rosterFixture(t);
  const { ownerId, caller } = f.owner();
  const { record, key } = f.seed(ownerId, 'member', { lifetime: 'once', state: 'idle' });
  const report = (task, message) => ({ id: randomUUID(), taskId: task.taskId, final: true, message,
    createdAt: task.startedAt, delivery: { state: 'delivered', deliveredAt: task.startedAt } });
  const history = message => {
    const task = { taskId: randomUUID(), requestId: randomUUID(), state: 'completed', startedAt: record.task.startedAt };
    const final = report(task, message);
    f.store.appendHistory(record.agentId, { ...task, reports: [final] });
    return { key: f.store.saveTaskKey(ownerId, record.agentId, task.requestId, task.taskId),
      ref: submissionRef(final.id) };
  };
  const oldest = history('FIRST');
  const old = history('A\u{1F642}OLD');
  record.task.state = 'completed';
  record.task.reports = [report(record.task, 'NEW')];
  assert.equal(f.store.save(record), true);
  const root = await f.clientFor(caller);
  const inspect = (args, client = root) => contents(client, 'fac_inspect', { view: 'report', ...args });
  const { tools } = await root.listTools();
  const taskSchema = tools.find(tool => tool.name === 'FAC_team').inputSchema.properties.task;
  assert.equal(taskSchema.type, 'integer');
  assert.equal(taskSchema.minimum, 0);
  const selectHistory = { name: record.name, task: taskSchema.minimum + 1 };
  assert.equal((await inspect(selectHistory)).text, 'A\u{1F642}OLD');
  assert.equal((await contents(root, 'FAC_team', { view: 'report', ...selectHistory })).text, 'A\u{1F642}OLD');
  assert.match(taskSchema.description, /changes\/report 轮次，0=最新/);
  assert.equal((await inspect({ name: record.name, task: 2 })).taskKey, oldest.key);
  assert.equal((await inspect({ name: record.name, task: 2 })).text, 'FIRST');
  assert.equal((await inspect({ name: record.name, task: 0 })).text, 'NEW');
  assert.equal((await inspect({ name: record.name })).text, 'NEW');
  assert.equal((await inspect({ name: record.name, task: 3 })).error.code, 'report-body-unavailable');
  assert.equal((await inspect({ name: record.name, task: -1 })).error.code, 'invalid-arguments');
  assert.equal((await contents(root, 'fac_inspect', { name: record.name, task: 1 })).error.code, 'invalid-arguments');
  const page = await inspect({ ...selectHistory, offset: 2, limit: 2 });
  assert.deepEqual([page.text, page.offset, page.nextOffset, page.characters], ['\u{1F642}', 1, 3, 6]);
  const cached = await inspect({ task_key: old.key, submission_ref: old.ref, offset: 3, limit: 3 });
  assert.equal(cached.text, 'OLD');
  assert.equal((await inspect({ ...selectHistory, taskKey: old.key, submission_ref: old.ref })).text, 'A\u{1F642}OLD');
  assert.equal((await inspect({ ...selectHistory, task_key: key })).error.code, 'member-selector-conflict');
  assert.equal((await inspect({ ...selectHistory, submission_ref: oldest.ref })).error.code, 'report-body-unavailable');
  assert.equal((await inspect({ name: record.name, task: 0, task_key: old.key })).error.code, 'member-selector-conflict');

  const outsider = f.owner('other-reports');
  f.seed(outsider.ownerId, record.name);
  const other = await f.clientFor(outsider.caller);
  assert.equal((await inspect(selectHistory, other)).error.code, 'report-body-unavailable');
  assert.equal((await inspect({ ...selectHistory, task_key: old.key }, other)).error.code, 'permission-denied');
  f.store.saveAgentStub({ ...record, rootOwnerId: ownerId, agentPath: record.name });
  f.store.remove(record, { deliveredReceipt: true });
  assert.equal((await inspect({ name: record.name, task: 0 })).text, 'NEW');
  assert.equal((await inspect({ taskKey: old.key, submission_ref: old.ref })).text, 'A\u{1F642}OLD');
  assert.equal((await inspect(selectHistory)).error.code, 'report-body-unavailable');
  assert.equal((await inspect({ task_key: old.key, submission_ref: old.ref }, other)).error.code, 'permission-denied');
});

test('default public list keeps only this reader’s unclaimed failed once rounds', async t => {
  const f = await rosterFixture(t);
  const { ownerId, caller } = f.owner();
  const root = await f.clientFor(caller);
  const list = (client, args) => contents(client, 'fac_list', args);
  const failure = { code: 'turn-failed', message: 'Fixture worker exited.' };
  const failed = (owner, name, fields = {}) => {
    const { record } = f.seed(owner, name, { state: 'failed', lifetime: 'once', ...fields });
    record.error = record.task.error = failure;
    record.task.dispatches[0].state = 'failed';
    assert.equal(f.store.save(record), true);
    return record;
  };
  const waiting = failed(ownerId, 'waiting');
  const claimed = failed(ownerId, 'claimed');
  assert.equal(f.store.claimWaitFailure(claimed), true);
  failed(ownerId, 'persistent', { lifetime: 'persistent' });
  f.seed(ownerId, 'completed', { lifetime: 'once', state: 'completed' });
  const { record: parent } = f.seed(ownerId, 'parent');
  const child = failed(ownerId, 'child', { parentAgentId: parent.agentId });
  failed(f.owner('other-team').ownerId, 'foreign', { parentAgentId: parent.agentId });

  for (let read = 0; read < 2; read++) {
    const team = await list(root);
    assert.deepEqual(sorted(team.items.map(item => item.name)), ['parent', 'waiting']);
    assert.equal(team.items.find(item => item.name === 'waiting').state, 'failed');
    assert.equal(f.store.waitFailureClaimed(waiting), false);
    assert.equal(f.store.waitFailureClaimed(child), false);
  }
  assert.equal((await list(root, { name: claimed.name })).items[0].state, 'failed');
  assert.deepEqual((await list(root, { state: 'active' })).items.map(item => item.name), ['parent']);
  const parentClient = await f.clientFor(verifyManagedCaller(f.store, { agentId: parent.agentId,
    taskId: parent.task.taskId, requestId: parent.task.requestId, target: parent.target }));
  assert.deepEqual((await list(parentClient)).items.map(item => item.name), ['child']);
  assert.equal(f.store.waitFailureClaimed(child), false);

  const wait = await contents(root, 'fac_wait', { timeout_seconds: 0 });
  assert.ok(wait.events.some(event => event.name === waiting.name && event.type === 'failed'));
  assert.equal(f.store.waitFailureClaimed(waiting), true);
  assert.deepEqual((await list(root)).items.map(item => item.name), ['parent']);
  assert.deepEqual((await list(parentClient)).items.map(item => item.name), ['child']);
});

test('public wait keeps exact final bodies and confirms only actual once reclamation', async t => {
  const destroyed = [];
  const adapter = record => ({
    ...createAgyCliBackend(record),
    async observe() {
      return { sessionId: record.sessionId, taskId: record.task.taskId, running: false, questions: [],
        tree: { settled: true, running: false, nodes: [{ sessionId: record.sessionId, status: 'idle' }] } };
    },
    async destroy() {
      destroyed.push(record.agentId);
      return record.name === 'retained' ? { destroyed: false, message: 'Fixture cleanup failed.' }
        : { destroyed: true, nativeSessionRetained: false };
    },
  });
  const f = await rosterFixture(t, { service: { backendAdapters: { 'agy-cli': adapter } } });
  const { ownerId, caller } = f.owner();
  const root = await f.clientFor(caller);
  const wait = args => contents(root, 'fac_wait', { timeout_seconds: 0, ...args });
  const inlined = 'A\u{1F642}'.repeat(12500);
  const published = inlined + '\n';
  const final = (name, message, lifetime) => {
    const { record, key } = f.seed(ownerId, name, { target: 'agy-cli', lifetime });
    const { submissionId } = f.store.submitParentMessage(record.agentId, { kind: 'report', final: true, message });
    const ready = f.store.get(record.agentId);
    ready.state = 'delivery_pending';
    ready.task.state = 'completed';
    ready.task.result = { state: 'completed' };
    ready.task.treeSettledConfirmed = true;
    ready.task.reports = [{ id: submissionId, final: true, sharedSubmission: submissionId, message,
      treeSettledConfirmed: true, delivery: { state: 'pending' } }];
    assert.equal(f.store.save(ready), true);
    return { record, key, submissionId };
  };
  const inline = final('inline', inlined, 'persistent');
  const once = final('once', published, 'once');
  const agentDir = path.join(f.workspace, 'state', 'scoped', ownerId, once.record.agentId);
  await mkdir(agentDir, { recursive: true });
  const marker = path.join(agentDir, 'fixture-file');
  await writeFile(marker, 'fixture');
  const first = await wait({ name: [inline.record.name, once.record.name], barrier: 'all' });
  const inlineEvent = first.events.find(event => event.taskKey === inline.key);
  const fileEvent = first.events.find(event => event.taskKey === once.key);
  assert.equal(inlineEvent?.message, inlined);
  assert.equal(inlineEvent.reportFile, undefined);
  assert.equal(inlineEvent.delivery, undefined);
  assert.equal(fileEvent?.type, 'final');
  assert.equal(fileEvent.message, undefined);
  assert.equal(fileEvent.reclaimed, undefined);
  assert.equal(fileEvent.submission_ref, submissionRef(once.submissionId));
  assert.deepEqual(await readFile(fileEvent.reportFile), Buffer.from(published));
  await f.service.flushSettlements();
  assert.deepEqual(destroyed, [once.record.agentId]);
  assert.equal(f.store.get(once.record.agentId), undefined);
  await assert.rejects(access(marker), { code: 'ENOENT' });

  const replay = await wait({ taskKeys: [once.key] });
  const archived = replay.events.find(event => event.type === 'delivered');
  assert.equal(archived?.reportFile, fileEvent.reportFile);
  assert.equal(archived.submission_ref, fileEvent.submission_ref);
  assert.equal(archived.delivery, 'delivered');
  assert.equal(archived.reclaimed, true);
  assert.equal(archived.message, undefined);
  assert.deepEqual((await wait({ taskKeys: [once.key], after: replay.nextCursor })).events, []);

  const retained = final('retained', published, 'once');
  const retainedFinal = (await wait({ name: retained.record.name })).events.find(event => event.type === 'final');
  assert.ok(retainedFinal?.reportFile);
  await f.service.flushSettlements();
  assert.equal(f.store.get(retained.record.agentId).state, 'cleanup_failed');
  const blocked = await wait({ taskKeys: [retained.key] });
  assert.ok(blocked.events.some(event => event.type === 'failed' && event.error?.message === 'Fixture cleanup failed.'));
  assert.ok(blocked.events.every(event => event.reclaimed === undefined));
});

test('the three public tools expose constrained fields and the runtime accepts cached inputs', async t => {
  const server = new McpServer({ name: 'test', version: '3.0.0' });
  const calls = [];
  registerScopedTools(server, { service: {
    run(args) {
      calls.push(['run', args]);
      return args.tasks ? { items: args.tasks.map(({ name }) => ({ name, taskKey: name, wakeCmd: 'single' })), wakeCmd: 'batch' }
        : { name: args.name, taskKey: 'receipt', wakeCmd: 'wait', runningCount: 1, target: args.target, timeoutMinutes: 30 };
    },
    wait(args) { calls.push(['wait', args]); return { events: [], timedOut: true }; },
    answer(args) { calls.push(['answer', args]); return { name: 'member', answered: true }; },
    list(args) { calls.push(['list', args]); return { scope: 'team', items: [] }; },
    inspect(args) { calls.push(['inspect', args]); return { name: args.name, state: 'running' }; },
    manageTeam(args) { calls.push(['team', args]); return { action: args.action, ok: true, name: args.name }; },
    status() { return { ready: true, workspace: 'disk', backends: { 'codex-cli': { ready: true, models: ['model'] },
      'claude-cli': { ready: false } }, runningCount: 1, maxRunning: 2, queuedCount: 1 }; },
  } });
  const client = await connect(t, server);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), publicNames);
  assertFlatToolSchemas(tools);
  const schemas = Object.fromEntries(tools.map(tool => [tool.name.slice('FAC_'.length), tool.inputSchema]));
  for (const tool of tools) {
    assert.ok(tool.description.length <= 6, tool.name);
    assert.match(tool.description, /\p{Script=Han}/u, tool.name);
    for (const field of Object.values(tool.inputSchema.properties)) assert.match(field.description, /\p{Script=Han}/u, tool.name);
    for (const hidden of ['detail', 'role', 'role_tier', 'client', 'taskKey', 'task_key', 'timeout_minutes', 'names', 'taskKeys', 'proxy', 'mode']) {
      assert.equal(Object.hasOwn(tool.inputSchema.properties, hidden), false, `${tool.name} ${hidden}`);
    }
  }
  assert.deepEqual(Object.keys(schemas.run.properties).sort(), ['message', 'name', 'tasks']);
  assert.deepEqual(Object.keys(schemas.run.properties.tasks.items.properties).sort(), ['message', 'name']);
  assert.deepEqual(schemas.run.properties.tasks.items.required, ['name', 'message']);
  for (const field of Object.values(schemas.run.properties.tasks.items.properties)) assert.match(field.description, /\p{Script=Han}/u);
  for (const hidden of ['target', 'model', 'effort', 'worktree', 'workdir', 'baseSha', 'lifetime', 'priority', 'mode']) {
    assert.equal(Object.hasOwn(schemas.run.properties, hidden), false, `FAC_run ${hidden}`);
    assert.equal(Object.hasOwn(schemas.run.properties.tasks.items.properties, hidden), false, `FAC_run.tasks ${hidden}`);
  }
  assert.deepEqual(schemas.team.properties.action.enum, ['list', 'status', 'inspect', 'stop', 'kick', 'merge', 'reparent', 'resume', 'adopt', 'priority']);
  for (const fields of [schemas.team.properties, schemas.run.properties, schemas.run.properties.tasks.items.properties]) {
    assert.ok(!Object.hasOwn(fields, 'timeout'));
    assert.ok(!Object.hasOwn(fields, 'timeout_minutes'));
  }
  for (const args of [{ message: 'task' }, { name: 'member' }, { name: 'member', message: ' ' },
    { tasks: [{ message: 'task' }] }, { tasks: [{ name: 'member', message: 'task' }], message: 'top' }]) {
    assert.equal((await contents(client, 'FAC_run', args)).error.code, 'invalid-arguments');
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await contents(client, 'FAC_run', { name: 'member', message: 'task', client: 'claude-cli', timeout_minutes: 57 }),
    { name: 'member', taskKey: 'receipt', wakeCmd: 'wait' });
  assert.deepEqual(calls.pop(), ['run', { name: 'member', message: 'task', target: 'claude-cli' }]);
  const tasks = [{ name: 'first', message: 'task', timeout: 300 }, { name: 'second', message: 'task' }];
  assert.deepEqual(await contents(client, 'FAC_run', { tasks, timeout: 'max' }), {
    items: [{ name: 'first', taskKey: 'first' }, { name: 'second', taskKey: 'second' }], wakeCmd: 'batch',
  });
  assert.deepEqual(calls.pop(), ['run', { tasks: [{ name: 'first', message: 'task' }, tasks[1]] }]);
  assert.deepEqual(await contents(client, 'FAC_team', {}), { scope: 'team', hasHierarchy: false, items: [], total: 0 });
  assert.equal(calls.pop()[0], 'list');
  const inspected = await contents(client, 'FAC_team', { name: 'member', view: 'summary' });
  assert.equal(inspected.name, 'member');
  assert.equal(inspected.state, 'running');
  assert.equal(calls.pop()[0], 'inspect');
  for (const [args, names, taskKeys, seconds] of [[{}, undefined, undefined, 45], [{ name: 'member' }, ['member'], undefined, 45],
    [{ name: ['first', 'second'] }, ['first', 'second'], undefined, 45], [{ names: ['first'], timeout_seconds: 0 }, ['first'], undefined, 0],
    [{ taskKeys: ['receipt'] }, undefined, ['receipt'], 45]]) {
    assert.deepEqual(await contents(client, 'fac_wait', args), { events: [], timedOut: true });
    const [, options] = calls.pop();
    assert.deepEqual([options.names, options.taskKeys, options.timeoutSeconds], [names, taskKeys, seconds]);
  }
  await contents(client, 'FAC_answer', { target: 'member', task_key: 'receipt', message: 'yes' });
  assert.deepEqual(calls.pop(), ['answer', { target: 'member', taskKey: 'receipt', message: 'yes' }]);
  await contents(client, 'fac_answer', { agent: 'member', questionId: 'q-camel', message: 'ok' });
  assert.deepEqual(calls.pop(), ['answer', { name: 'member', message: 'ok', questionIds: ['q-camel'] }]);
  assert.deepEqual(await contents(client, 'fac_run', { role: 'cached-reviewer', role_tier: 'review', message: 'audit' }),
    { name: 'cached-reviewer', taskKey: 'receipt', wakeCmd: 'wait' });
  assert.deepEqual(calls.pop(), ['run', { name: 'cached-reviewer', message: 'audit' }]);
  assert.deepEqual(await contents(client, 'fac_run', {
    role_tier: 'base',
    tasks: [{ role: 'cached-worker', role_tier: 'base', message: 'build' }],
  }), { items: [{ name: 'cached-worker', taskKey: 'cached-worker' }], wakeCmd: 'batch' });
  assert.deepEqual(calls.pop(), ['run', { tasks: [{ name: 'cached-worker', message: 'build' }] }]);
  const badField = await contents(client, 'FAC_team', { action: 'resume', name: 'member', discard_worktree: true });
  assert.match(badField.error.message, /discard_worktree.+Use/);
  await contents(client, 'FAC_team', { action: 'resume', name: 'member', timeout: 'medium' });
  assert.equal(calls.pop()[1].timeout, undefined);
  const expectedStatus = { ready: true, backends: ['codex-cli'],
    capacity: { runningCount: 1, maxRunning: 2, queuedCount: 1 },
    authReady: { 'codex-cli': null, 'claude-cli': null, 'agy-cli': null } };
  assert.deepEqual(await contents(client, 'FAC_team', { action: 'status' }), expectedStatus);
  assert.deepEqual(await contents(client, 'fac_status'), expectedStatus);
});

test('public batch kick advertises its array only for kick and returns each full receipt', async t => {
  const server = new McpServer({ name: 'batch-fixture', version: '1.0.0' });
  const calls = [];
  const items = [
    { action: 'kick', name: 'one', ok: true, removedNames: ['child', 'one'], promotedChildren: [] },
    { action: 'kick', name: 'two', ok: false, error: { code: 'worktree-unverified', message: 'Retained.',
      details: { evidence: 'fixture'.repeat(6000) } } },
  ];
  registerScopedTools(server, { service: { manageTeam(args) {
    calls.push(args);
    return Array.isArray(args.name) ? { items } : items[0];
  } } });
  const client = await connect(t, server);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), publicNames);
  const tool = tools.find(tool => tool.name === 'FAC_team');
  const kick = args => contents(client, tool.name, { action: 'kick', ...args });
  const args = { action: 'kick', name: ['one', 'two'], keep_children: false, discard_worktree: true };
  assert.deepEqual(await kick(args), { items });
  assert.deepEqual(calls.splice(0).map(({ action, name, keepChildren, discardWorktree }) =>
    ({ action, name, keepChildren, discardWorktree })), [
    { action: 'kick', name: ['one', 'two'], keepChildren: false, discardWorktree: true },
  ]);
  assert.deepEqual(await kick({ name: 'one' }), { action: 'kick', ok: true, affected: [] });
  const { properties } = tool.inputSchema;
  assert.deepEqual(properties.name.anyOf.map(option => option.type), ['string', 'array']);
  assert.equal(properties.name.anyOf[1].minItems, 1);
  assert.match(SERVER_INSTRUCTIONS, /FAC_team/);
  assert.match(SERVER_INSTRUCTIONS, /FAC_run/);
  assert.deepEqual(forwardCall(tool.name, args, tools), { name: tool.name, arguments: args });
  const cached = { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...properties, name: { type: 'string' } } } };
  assert.throws(() => forwardCall(tool.name, args, [cached]), { code: 'surface-upgrade-required' });
  calls.length = 0;
  for (const invalid of [
    { name: [] }, { name: ['one', ''] }, { name: ['one', ' '] }, { name: ['one', 1] },
    { name: ['one'], target: 'one' }, { target: ['one'] },
    ...['stop', 'merge', 'reparent', 'resume', 'adopt', 'priority'].map(action => ({ action, name: ['one'] })),
  ]) assert.equal((await kick(invalid)).error.code, 'invalid-arguments', JSON.stringify(invalid));
  assert.deepEqual(calls, []);
});

test('managed stdio batch kick checks each member and returns successes beside denied items', async t => {
  const f = await rosterFixture(t);
  const { ownerId } = f.owner();
  const parent = f.seed(ownerId, 'parent').record;
  const outsider = f.seed(ownerId, 'outsider', { nativeDestroyed: true }).record;
  const children = ['one', 'two'].map(name => f.seed(ownerId, name, {
    parentAgentId: parent.agentId, state: 'idle', nativeDestroyed: true,
  }).record);
  const listener = await startReportService({ store: f.store, port: 0, management: scopedManagement({ service: f.service }) });
  const client = new Client({ name: 'managed-stdio-fixture', version: '1.0.0' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^FUTUREAIDE_/i.test(name)));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/cli-callback-bridge.mjs', import.meta.url)), '--codex-cli-reports',
      f.store.location, parent.agentId, parent.task.taskId, parent.task.requestId],
    env: { ...env, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_REPORT_PORT: String(listener.port),
      FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: listener.managedCliTokenFile },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(sorted(tools.map(tool => tool.name)), sorted([...publicNames, ...parentNames]));
    assertFlatToolSchemas(tools);
    const selected = [children[0].name, outsider.name, children[1].name];
    const kick = name => contents(client, 'fac_team', { action: 'kick', name });
    const result = await kick(selected);
    assert.ok(Array.isArray(result.items), JSON.stringify(result));
    assert.deepEqual(result.items.map(item => item.name), selected);
    assert.deepEqual(result.items.map(item => [item.ok, item.error?.code]), [
      [true, undefined], [false, 'permission-denied'], [true, undefined],
    ]);
    assert.deepEqual(result.items[0].removedNames, [children[0].name]);
    assert.deepEqual(result.items[2].removedNames, [children[1].name]);
    for (const child of children) assert.equal(f.store.get(child.agentId), undefined);
    assert.equal(f.store.get(outsider.agentId).task.taskId, outsider.task.taskId);
    assert.equal((await kick(outsider.name)).error.code, 'permission-denied');
    assert.equal((await contents(client, 'fac_team', { action: 'resume', name: selected })).error.code, 'invalid-arguments');
  } finally {
    await client.close();
    await listener.close();
  }
});

test('public compact status shows only explicit authentication evidence and keeps cached detail', async t => {
  const server = new McpServer({ name: 'status-fixture', version: '1.0.0' });
  const legacy = new McpServer({ name: 'legacy-status-fixture', version: '1.0.0' });
  const probe = {
    ready: true,
    maxRunning: 2,
    backends: {
      'codex-cli': { ready: true, authReady: false, configuredModels: ['sample'], defaultModel: 'sample' },
      'claude-cli': { ready: false, authReady: true, reason: { code: 'unsupported-login' } },
      'agy-cli': { ready: true, loggedIn: true, version: '1.0.0' },
    },
  };
  const service = { status: () => probe };
  registerScopedTools(server, { service });
  registerScopedTools(legacy, { service, surface: LEGACY_SURFACE });
  const client = await connect(t, server);
  const old = await connect(t, legacy);
  const { tools } = await client.listTools();
  const teamTool = tools.find(tool => tool.name === 'FAC_team');
  assert.ok(teamTool.inputSchema.properties.action.enum.includes('status'));
  const original = { ready: true, backends: ['codex-cli', 'agy-cli'], capacity: { maxRunning: 2 },
    modelCatalog: { 'codex-cli': { models: ['sample'], defaultModel: 'sample' } } };
  assert.deepEqual(await contents(client, 'FAC_team', { action: 'status' }), { ...original,
    authReady: { 'codex-cli': false, 'claude-cli': true, 'agy-cli': null } });
  assert.deepEqual(await contents(client, 'FAC_team', { action: 'status', detail: true }), original);
  assert.deepEqual(await contents(client, 'fac_status'), { ...original,
    authReady: { 'codex-cli': false, 'claude-cli': true, 'agy-cli': null } });
  assert.deepEqual(await contents(old, 'futureaide_status'), original);
  assert.deepEqual(await contents(old, 'futureaide_status', { detail: true }), original);
  probe.backends['codex-cli'].authReady = null;
  probe.backends['claude-cli'].authReady = 'false';
  probe.backends['agy-cli'].authReady = false;
  assert.deepEqual((await contents(client, 'FAC_team', { action: 'status' })).authReady, { 'codex-cli': null, 'claude-cli': null, 'agy-cli': false });
});

test('MCP ignores old task-time fields regardless of value', async t => {
  const server = new McpServer({ name: 'timeout-fixture', version: '2.7.0' });
  const invoked = [];
  registerScopedTools(server, { service: {
    run: args => { invoked.push(args); return {}; },
    manageTeam: args => { invoked.push(args); return {}; },
  } });
  const client = await connect(t, server);
  const task = { name: 'member', message: 'work' };
  const batch = [task, { name: 'other', message: 'work' }];
  for (const [label, tool, args, field] of [
    ['single dispatch', 'run', { ...task, timeout: 'fast' }, 'timeout'],
    ['batch defaults', 'run', { tasks: batch, timeout: 'fast' }, 'timeout'],
    ['second batch item', 'run', { tasks: [batch[0], { ...batch[1], timeout: 0 }] }, 'tasks[1].timeout'],
    ['resume', 'team', { action: 'resume', name: 'member', timeout: 'fast' }, 'timeout'],
    ['adopt', 'team', { action: 'adopt', target: 'member', timeout: 'fast' }, 'timeout'],
    ['cached minutes', 'run', { ...task, timeout_minutes: -1 }, 'timeout_minutes'],
    ['cached batch minutes', 'run', { tasks: [batch[0], { ...batch[1], timeout_minutes: 0.5 }] }, 'tasks[1].timeout_minutes'],
    ['cached resume minutes', 'team', { action: 'resume', target: 'member', timeout_minutes: 'fast' }, 'timeout_minutes'],
    ['cached adopt minutes', 'team', { action: 'adopt', target: 'member', timeout_minutes: 0 }, 'timeout_minutes'],
  ]) {
    await t.test(label, async () => {
      const response = await client.callTool({ name: `fac_${tool}`, arguments: args });
      assert.notEqual(response.isError, true, response.content[0].text);
      const forwarded = invoked.pop();
      assert.ok(forwarded, field);
      for (const item of [forwarded, ...(forwarded.tasks ?? [])]) {
        for (const key of ['timeout', 'timeout_minutes', 'timeoutMinutes']) assert.ok(!Object.hasOwn(item, key), field);
      }
    });
  }
  assert.deepEqual(invoked, []);
});

test('MCP adopt keeps current and cached selectors while ignoring old task-time fields', async t => {
  const server = new McpServer({ name: 'adopt-fixture', version: '2.7.0' });
  const invoked = [];
  registerScopedTools(server, { service: {
    manageTeam: args => { invoked.push(args); return { action: args.action, ok: true, name: args.name ?? args.target }; },
  } });
  const client = await connect(t, server);
  for (const [args, expected] of [
    [{ name: 'member', timeout: 'max', message: 'continue' }, ['member', undefined, undefined, undefined, 'continue']],
    [{ target: 'member', timeout_minutes: 71 }, [undefined, 'member', undefined, undefined, undefined]],
  ]) {
    const adopted = await contents(client, 'fac_team', { action: 'adopt', ...args });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    const { name, target, timeout, timeoutMinutes, message } = invoked.pop();
    assert.deepEqual([name, target, timeout, timeoutMinutes, message], expected);
  }
});

test('both wait projections preserve the complete terminal failure and a single report reference', () => {
  const failed = { name: 'member', type: 'failed', taskKey: 'durable',
    error: { code: 'timeout', message: 'Turn exceeded its time limit.', action: 'Resume with timeout medium.', details: { minutes: 30 } } };
  const result = { events: [{ id: 'private', ...failed }], items: [{ name: 'member', state: 'failed', error: failed.error }] };
  for (const compact of [compactWait, compactCurrentWait]) {
    assert.deepEqual(compact(result), { events: [failed], timedOut: false });
    const legacy = compact({ events: [{ name: failed.name, type: 'failed', taskKey: failed.taskKey, reason: { code: failed.error.code } }],
      items: result.items });
    assert.deepEqual(legacy.events, [failed]);
  }
});

test('compact wait omits routine first-final delivery and preserves receipt and pending states', () => {
  const raw = { name: 'member', type: 'final', taskKey: 'key', submissionRef: 'submission:ref',
    body: { submissionId: 'ref' }, message: 'complete', delivery: 'delivered' };
  const report = { name: 'member', type: 'final', taskKey: 'key', submission_ref: 'submission:ref', message: 'complete' };
  const { events } = compactCurrentWait({ events: [
    raw,
    { ...raw, type: 'delivered' },
    { ...raw, reclaimed: true },
    { ...raw, delivery: 'pending', pendingRelease: true },
    { ...raw, delivery: 'blocked' },
  ] });
  assert.deepEqual(events, [
    report,
    { ...report, type: 'delivered', delivery: 'delivered' },
    { ...report, delivery: 'delivered', reclaimed: true },
    { ...report, delivery: 'pending' },
    { ...report, delivery: 'blocked' },
  ]);
});

test('settled roster failures survive empty event batches without replaying a consumed cursor', () => {
  const cleanup = { name: 'old', taskKey: 'previous', state: 'cleanup_failed',
    error: { code: 'disk-busy', message: 'Worker directory is still in use.' } };
  const failed = { name: 'old', taskKey: 'next', state: 'failed', lifetime: 'persistent',
    task: { failure: { code: 'turn-failed', message: 'The runner exited before completing the turn.' } } };
  for (const project of [compactWait, compactCurrentWait]) {
    const snapshot = { items: [cleanup, failed] };
    assert.deepEqual(project(snapshot).events.map(({ name, type, taskKey, error }) => [name, type, taskKey, error.code, error.message, error.action]), [
      ['old', 'failed', 'previous', 'disk-busy', cleanup.error.message, 'Check the remaining processes and retry cleanup.'],
      ['old', 'failed', 'next', 'turn-failed', failed.task.failure.message, 'Resume the member to retry.'],
    ]);
    const emptyStream = { ...snapshot, events: [] };
    const empty = project(emptyStream);
    assert.equal(empty.items, undefined);
    assert.deepEqual(empty.events, []);
    const streamed = project({ ...snapshot, events: [{ name: 'stream-member', type: 'failed', taskKey: 'next',
      error: { code: 'native-exit' } }] });
    assert.deepEqual(streamed.events.map(({ name, type, taskKey, error }) => [name, type, taskKey, error.code]),
      [['stream-member', 'failed', 'next', 'native-exit']]);
    assert.deepEqual(project(emptyStream, { after: 'consumed' }).events, []);
  }
});

test('all three managed transports share discovery, verified callbacks and subtree authorization', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'v270-surface-'));
  const store = new RosterStore(path.join(workspace, 'roster.sqlite'));
  const ownerId = 'owner';
  const make = (name, target, parentAgentId) => {
    const binding = { agentId: name, taskId: `${name}-task`, requestId: `${name}-run`, target };
    store.insert({ agentId: name, name, target, parentAgentId, ownerId, workspace, roleTier: 'base', state: 'running',
      task: { taskId: binding.taskId, dispatches: [{ requestId: binding.requestId }] } });
    return { binding, taskKey: store.saveTaskKey(ownerId, name, binding.requestId, binding.taskId) };
  };
  const outside = make('outside', 'codex-cli');
  const foreignLeaf = make('foreign-leaf', 'codex-cli', outside.binding.agentId);
  const entries = executionTargets.map(target => {
    const caller = make(target, target);
    const child = make(`${target}-child`, 'codex-cli', caller.binding.agentId);
    return { target, caller, child };
  });
  const management = scopedManagement({ service: {
    store,
    list(_extra) {
      return { scope: 'team', items: [outside, foreignLeaf, ...entries.map(({ child }) => child)].map(({ binding: { agentId } }) => {
        const record = store.get(agentId);
        return { name: agentId, agentPath: record.parentAgentId ? `${record.parentAgentId}/${agentId}` : agentId, state: 'running' };
      }) };
    },
    wait(args) { return { events: [{ name: args.names?.[0], type: 'completed', message: String(args.timeoutSeconds) }] }; },
    inspect(args) { return { name: args.name, state: 'running' }; },
    status() { return { ready: true, backends: {} }; },
    manageTeam(args) { return { action: args.action, ok: true, name: args.name }; },
    postBoard(args) { return { posted: true, seq: 9, message: { seq: 9, author: 'caller', text: args.message, routed: [] }, routed: [] }; },
    readBoard() { return { rootOwnerId: ownerId, latestSeq: 3, messages: [
      { seq: 1, authorAgentId: 'outside', author: 'outside', text: 'sibling', routed: [] },
      { seq: 2, authorAgentId: 'codex-cli-child', author: 'codex-cli-child', text: 'child', routed: [] },
      { seq: 3, authorAgentId: 'foreign-leaf', author: 'foreign-leaf', text: 'nephew-private', routed: [] },
    ] }; },
  } });
  const listener = await startReportService({ store, port: 0, management });
  t.after(async () => { await listener.close(); store.close(); await rm(workspace, { recursive: true, force: true }); });
  const { token } = JSON.parse(await readFile(listener.managedCliTokenFile, 'utf8'));
  for (const { target, caller: { binding }, child } of entries) {
    const bridge = createCliCallbackServer({ ...binding, roster: store.location, token, port: listener.port,
      env: { FUTUREAIDE_MANAGED_CLI: '1' } });
    const call = async (name, args) => payload(await bridge.callTool(name, args));
    try {
      const tools = await bridge.listTools();
      assert.deepEqual(sorted(tools.map(tool => tool.name)), sorted([...publicNames, ...parentNames]), target);
      assertFlatToolSchemas(tools);
      assert.ok(tools.filter(tool => parentNames.includes(tool.name)).every(tool => tool.description.length < 45));
      assert.equal((await call('fac_status', {})).ready, true);
      assert.deepEqual((await call('fac_list', {})).items.map(item => item.name), [child.binding.agentId]);
      assert.equal((await call('fac_inspect', { name: child.binding.agentId })).name, child.binding.agentId);
      assert.equal((await call('fac_wait', { name: child.binding.agentId })).events[0].message, '45');
      assert.equal((await call('fac_team', { action: 'resume', name: child.binding.agentId })).ok, true);
      const board = await call('fac_board', {});
      assert.deepEqual(board.messages.map(row => row.text), target === 'codex-cli' ? ['sibling', 'child'] : ['sibling']);
      assert.equal(board.rootOwnerId, undefined);
      assert.equal((await call('fac_board', { message: '@outside sibling sync' })).posted, true);
      const outsideDispatch = await call('fac_run', { name: 'helper', message: 'scope', workdir: path.dirname(workspace) });
      assert.equal(outsideDispatch.error.code, 'permission-denied');
      assert.match(outsideDispatch.error.message, /ask the parent to dispatch from an authorized checkout/);
      const childBridge = createCliCallbackServer({ ...child.binding, roster: store.location, token, port: listener.port,
        env: { FUTUREAIDE_MANAGED_CLI: '1' } });
      try {
        const upward = payload(await childBridge.callTool('fac_board', { message: `@${binding.agentId} update` }));
        assert.equal(upward.error.code, 'permission-denied');
        assert.match(upward.error.message, /FAC_report\(\{ message, final: false \}\)/);
      } finally { await childBridge.close(); }
      for (const [name, args] of [
        ['fac_list', { scope: 'all' }], ['futureaide_list_agents', { name: 'outside' }],
        ['fac_wait', { name: 'outside' }], ['futureaide_wait_agents', { taskKeys: [outside.taskKey] }],
        ['fac_inspect', { taskKey: outside.taskKey }], ['futureaide_inspect_agent', { name: 'outside' }],
        ['futureaide_cancel_agent', { name: 'outside' }], ['futureaide_delete_agent', { name: 'outside' }],
        ['fac_run', { name: 'outside/foreign-leaf', message: 'scope' }],
        ['fac_team', { action: 'stop', name: 'outside' }],
        ['fac_team', { action: 'kick', name: 'outside' }],
        ['fac_team', { action: 'resume', name: 'outside' }],
        ['fac_team', { action: 'reparent', name: child.binding.agentId, parent: 'outside' }],
        ['fac_team', { action: 'strays' }], ['futureaide_cli_proxy', { action: 'bind', proxy: 'direct' }],
        ['fac_board', { message: '@outside urgent hijack', urgent: true }],
        ['fac_board', { message: '@foreign-leaf message' }], ['futureaide_board_post', { message: '@foreign-leaf message' }],
      ]) assert.equal((await call(name, args)).error.code, 'permission-denied', `${target} ${name}`);
      assert.equal((await call('report_parent', { message: 'progress' })).accepted, true);
      const client = new Client({ name: 'managed-http', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(listener.url), { requestInit: { headers: {
        authorization: `Bearer ${token}`, 'x-futureaide-caller': 'managed-cli', 'x-futureaide-roster-id': store.identity(),
        'x-futureaide-agent-id': binding.agentId, 'x-futureaide-task-id': binding.taskId,
        'x-futureaide-request-id': binding.requestId, 'x-futureaide-target': binding.target,
        'x-futureaide-surface': 'fac-v3', 'x-futureaide-contract': '2.6',
      } } }));
      try {
        assert.deepEqual((await client.listTools()).tools, tools);
        assert.equal((await contents(client, 'fac_inspect', { target: 'outside' })).error.code, 'permission-denied');
        assert.equal((await contents(client, 'fac_wait', { name: child.binding.agentId })).events[0].message, '45');
      } finally { await client.close(); }
      const wrong = createCliCallbackServer({ ...binding, requestId: 'stale', roster: store.location,
        env: { FUTUREAIDE_MANAGED_CLI: '1' } });
      try { assert.deepEqual(await wrong.listTools(), []); }
      finally { await wrong.close(); }
    } finally { await bridge.close(); }
  }
});
