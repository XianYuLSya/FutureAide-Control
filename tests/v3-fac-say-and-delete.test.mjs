import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { ownerIdForSource } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { loadConfig } from '../src/config.mjs';
import { activeManagedRequestId, RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { forwardCall, PUBLIC_TOOL_DEFINITIONS } from '../src/tool-contract.mjs';

const payload = result => JSON.parse(result.content[0].text);
const call = async (client, name, args = {}) => payload(await client.callTool({ name, arguments: args }));

function controllableBackend() {
  const model = { provider: 'fixture', model: 'alpha' };
  const sessions = new Map();
  const events = { deliver: [], preempt: [], cancel: [], destroy: [] };
  const stateFor = agentId => {
    let state = sessions.get(agentId);
    if (!state) {
      state = { running: false, turnSeq: 0, turnId: undefined };
      sessions.set(agentId, state);
    }
    return state;
  };
  const adapter = (record, { load }) => ({
    probe: async () => ({ identity: { application: record.target }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => model,
    models: async () => ({
      groups: [{ id: model.provider, models: [{ id: 'alpha', reasoningEfforts: ['low', 'high'] }] }],
      default: model,
      routableProviders: [model.provider],
    }),
    selectModel: async () => ({ accepted: true }),
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    observe: async () => {
      const current = load();
      const s = stateFor(current.agentId);
      return {
        sessionId: current.sessionId,
        taskId: current.task?.taskId,
        throughSeq: 0,
        running: s.running,
        questions: [],
        reports: [],
        changes: [],
        tree: {
          running: s.running,
          settled: !s.running,
          nodes: [{ sessionId: current.sessionId, parentSessionId: null, name: current.name,
            status: s.running ? 'running' : 'idle', activity: s.running ? 'running' : 'idle', changes: [] }],
        },
      };
    },
    deliver: async input => {
      const current = load();
      const s = stateFor(current.agentId);
      events.deliver.push({ agentId: current.agentId, name: current.name, ...input });
      s.running = true;
      s.turnId = `turn-${++s.turnSeq}`;
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: s.turnId, afterSeq: 0 };
    },
    preemptTurn: async () => {
      const current = load();
      const s = stateFor(current.agentId);
      events.preempt.push({ agentId: current.agentId, name: current.name, turnId: s.turnId });
      s.running = false;
      return { ok: true, preempted: true, stopped: true };
    },
    receipt: async () => undefined,
    turn: async () => {
      const s = stateFor(load().agentId);
      return s.running ? { state: 'running', correlation: 'request-id' } : { state: 'ended', completionReason: { kind: 'completed' } };
    },
    cancel: async () => {
      const current = load();
      const s = stateFor(current.agentId);
      events.cancel.push({ agentId: current.agentId, name: current.name });
      s.running = false;
      return { cancelRequested: true };
    },
    destroy: async () => {
      const current = load();
      events.destroy.push({ agentId: current.agentId, name: current.name });
      stateFor(current.agentId).running = false;
      return { destroyed: true, nativeSessionRetained: false };
    },
  });
  return { adapter, sessions, events };
}

async function setup(t, config = {}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-v3-say-')));
  const workspace = path.join(dir, 'workspace');
  await mkdir(workspace);
  const backend = controllableBackend();
  const service = createScopedAgents({
    workspace,
    stateDirectory: path.join(dir, 'state'),
    configFile: path.join(dir, 'config.json'),
    idleSessionCleanup: false,
    agentAutoCleanup: false,
    antigravityColdStartMonitor: false,
    presets: {
      worker: { target: 'codex-cli', model: 'alpha', effort: 'high' },
    },
    ...config,
  }, {
    backendAdapters: { 'codex-cli': backend.adapter, 'claude-cli': backend.adapter, 'agy-cli': backend.adapter },
    startSharedMonitor: async () => true,
    getWorkerCapacitySnapshot: async () => ({}),
  });
  const ownerId = ownerIdForSource('antigravity', 'say-conv');
  const ownerCaller = { source: 'antigravity', conversationId: 'say-conv', workspace };
  service.store.saveOwner({ ...ownerCaller, ownerId });

  const clients = [];
  const connect = async caller => {
    const server = new McpServer({ name: 'say-fixture', version: '3.0.0' });
    scopedManagement({ service })({
      server,
      trusted: () => caller,
      ...(caller.source === 'managed-cli' ? { managedCaller: caller } : {}),
    });
    const client = new Client({ name: 'say-client', version: '1.0.0' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
    clients.push(async () => { await client.close(); await server.close(); });
    return client;
  };
  const owner = await connect(ownerCaller);
  t.after(async () => {
    try {
      for (const close of clients.reverse()) await close();
      await service.drainPolls();
      await service.flushSettlements();
      service.close();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const record = name => service.store.named(ownerId, name);
  return { service, owner, ownerId, connect, record, backend };
}

test('FAC_run preempts a running member with urgent high priority and never creates missing members', async t => {
  const f = await setup(t);
  const missing = await call(f.owner, 'FAC_run', { name: 'ghost', message: 'hello' });
  assert.equal(missing.error.code, 'agent-not-found');
  assert.equal(f.service.store.list().length, 0);

  const started = await call(f.owner, 'FAC_new_A', { name: 'worker1', message: 'initial long task' });
  assert.equal(started.name, 'worker1');
  assert.ok(started.taskKey);
  assert.equal(started.wakeCmd, 'fac-wait');
  const member = f.record('worker1');
  await f.service.poll(member.agentId);
  assert.equal(f.backend.sessions.get(member.agentId).running, true);

  const guarded = await call(f.owner, 'FAC_run', { name: 'once:worker1', message: 'next task', ifIdle: true });
  assert.equal(guarded.error.code, 'member-active');
  assert.equal(f.record('worker1').task.taskId, member.task.taskId);
  assert.equal(f.record('worker1').lifetime, 'persistent');
  assert.equal(f.backend.events.preempt.length, 0);
  assert.equal(f.backend.events.deliver.length, 1);
  const urgent = await call(f.owner, 'FAC_run', { name: 'worker1', message: 'stop and switch now' });
  assert.equal(urgent.name, 'worker1');
  assert.ok(urgent.taskKey);
  assert.equal(urgent.wakeCmd, 'fac-wait');
  assert.equal(f.backend.events.preempt.length, 1);
  assert.equal(f.backend.events.preempt[0].name, 'worker1');
  const latestDeliver = f.backend.events.deliver.at(-1);
  assert.equal(latestDeliver.name, 'worker1');
  assert.match(latestDeliver.message, /stop and switch now/);
  assert.equal(f.record('worker1').task.dispatches.at(-1).priority, 'high');
});

test('members stay by default and once: makes FAC_new_A and FAC_run one-shot', async t => {
  const f = await setup(t);
  const kept = await call(f.owner, 'FAC_new_A', { name: 'worker1', message: 'keep me' });
  assert.equal(kept.name, 'worker1');
  assert.equal(f.record('worker1').lifetime, 'persistent');

  const oneShot = await call(f.owner, 'FAC_new_A', { name: 'once:worker2', message: 'one round only' });
  assert.equal(oneShot.name, 'worker2', JSON.stringify(oneShot));
  assert.equal(f.record('worker2').lifetime, 'once');
  assert.equal(f.record('once:worker2'), undefined);

  const last = await call(f.owner, 'FAC_run', { name: 'once:worker1', message: 'last round' });
  assert.equal(last.name, 'worker1', JSON.stringify(last));
  assert.equal(f.record('worker1').lifetime, 'once');
  assert.match(f.backend.events.deliver.at(-1).message, /last round/);

  const missing = await call(f.owner, 'FAC_run', { name: 'once:ghost', message: 'hello' });
  assert.equal(missing.error.code, 'agent-not-found');
});

test('members listed when the default changed become persistent unless they are closing', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-v3-keep-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, 'roster.sqlite');
  const base = { ownerId: 'owner-keep', target: 'codex-cli', workspace: dir, createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z', history: [] };
  const seed = new RosterStore(file);
  seed.saveOwner({ ownerId: 'owner-keep', source: 'antigravity', conversationId: 'keep-conv', workspace: dir });
  seed.insert({ ...base, agentId: 'agent-once', name: 'old-once', sessionId: 's1', lifetime: 'once', state: 'delivery_pending',
    task: { taskId: 't1', state: 'completed', autoCleanupPending: true, reports: [] } });
  seed.insert({ ...base, agentId: 'agent-legacy', name: 'old-legacy', sessionId: 's2', state: 'idle' });
  seed.insert({ ...base, agentId: 'agent-closing', name: 'old-closing', sessionId: 's3', lifetime: 'once', state: 'cleaning', closed: true });
  seed.db.exec("DELETE FROM schema_meta WHERE key='members-persistent-default'");
  seed.close();

  const reopened = new RosterStore(file);
  try {
    assert.equal(reopened.get('agent-once').lifetime, 'persistent');
    assert.equal(reopened.get('agent-once').task.autoCleanupPending, undefined);
    assert.equal(reopened.get('agent-legacy').lifetime, 'persistent');
    assert.equal(reopened.get('agent-closing').lifetime, 'once');
  } finally {
    reopened.close();
  }
});

test('rule-based member cleanup is off unless the configuration turns it on', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-v3-gc-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, 'config.json');
  await writeFile(file, '{}');
  assert.equal((await loadConfig(file)).agentAutoCleanup, false);
  await writeFile(file, JSON.stringify({ agentAutoCleanup: true }));
  assert.equal((await loadConfig(file)).agentAutoCleanup, true);
});

test('FAC_run resumes stopped, failed, and completed once members on the same session', async t => {
  const f = await setup(t);
  const first = await call(f.owner, 'FAC_new_A', { name: 'once:worker1', message: 'step one' });
  assert.ok(first.taskKey);
  assert.equal(first.name, 'worker1');
  const original = f.record('worker1');
  assert.equal(original.lifetime, 'once');
  await f.service.poll(original.agentId);

  // Stop member and resume via FAC_run
  const stopped = await call(f.owner, 'FAC_team', { action: 'stop', name: 'worker1' });
  assert.ok(['cancelling', 'cancelled'].includes(stopped.state), JSON.stringify(stopped));
  await f.service.poll(original.agentId);
  assert.equal(f.record('worker1').state, 'cancelled');
  const resumedRun = await call(f.owner, 'FAC_run', { name: 'worker1', message: 'resume after stop' });
  assert.equal(resumedRun.name, 'worker1');
  assert.ok(resumedRun.taskKey);
  assert.equal(f.record('worker1').agentId, original.agentId);
  assert.equal(f.record('worker1').sessionId, original.sessionId);
  await f.service.poll(original.agentId);

  // Stop again and resume urgently via FAC_run
  await call(f.owner, 'FAC_team', { action: 'stop', name: 'worker1' });
  await f.service.poll(original.agentId);
  const resumedSay = await call(f.owner, 'FAC_run', { name: 'worker1', message: 'urgent after stop' });
  assert.equal(resumedSay.name, 'worker1');
  assert.ok(resumedSay.taskKey);
  assert.equal(f.record('worker1').agentId, original.agentId);
  assert.equal(f.record('worker1').sessionId, original.sessionId);
  assert.equal(f.record('worker1').priority, 'high');

  // Mark failed once member and resume via FAC_run
  const failed = f.record('worker1');
  f.backend.sessions.get(failed.agentId).running = false;
  failed.state = 'failed';
  failed.task.state = 'failed';
  failed.error = failed.task.error = { code: 'turn-failed', message: 'fixture failure' };
  f.service.store.save(failed);
  const retried = await call(f.owner, 'FAC_run', { name: 'worker1', message: 'retry after failure' });
  assert.equal(retried.name, 'worker1');
  assert.ok(retried.taskKey);
  assert.equal(f.record('worker1').agentId, original.agentId);

  // Mark completed once member (delivered) and continue via FAC_run
  const done = f.record('worker1');
  f.backend.sessions.get(done.agentId).running = false;
  done.state = 'completed';
  done.task.state = 'completed';
  done.task.reports = [{ id: randomUUID(), final: true, message: 'done', delivery: { state: 'delivered' } }];
  f.service.store.save(done);
  const continued = await call(f.owner, 'FAC_run', { name: 'worker1', message: 'follow up after done' });
  assert.equal(continued.name, 'worker1');
  assert.ok(continued.taskKey);
  assert.equal(f.record('worker1').agentId, original.agentId);
});

test('FAC_run enforces managed subtree authorization and FAC_team delete handles single and batch removal', async t => {
  const f = await setup(t);
  await call(f.owner, 'FAC_new_A', { name: 'worker1', message: 'lead' });
  await call(f.owner, 'FAC_new_A', { name: 'worker2', message: 'sibling' });
  const leadInit = f.record('worker1');
  const siblingInit = f.record('worker2');
  await f.service.poll(leadInit.agentId);
  await f.service.poll(siblingInit.agentId);
  const lead = f.record('worker1');

  const managedCaller = verifyManagedCaller(f.service.store, {
    agentId: lead.agentId,
    taskId: lead.task.taskId,
    requestId: activeManagedRequestId(lead.task),
    target: lead.target,
  });
  const managedClient = await f.connect(managedCaller);
  const childRes = await call(managedClient, 'FAC_new_A', { name: 'worker3', message: 'child task' });
  assert.equal(childRes.name, 'worker3');
  const child = f.record('worker3');
  assert.equal(child.parentAgentId, lead.agentId);
  await f.service.poll(child.agentId);

  // Managed parent can FAC_run its own child, cannot FAC_run sibling or itself
  const childSay = await call(managedClient, 'FAC_run', { name: 'worker3', message: 'child urgent' });
  assert.equal(childSay.name, 'worker3');
  assert.ok(childSay.taskKey);
  assert.equal((await call(managedClient, 'FAC_run', { name: 'worker2', message: 'hijack' })).error.code, 'permission-denied');
  assert.equal((await call(managedClient, 'FAC_run', { name: 'worker1', message: 'self' })).error.code, 'permission-denied');

  // Single delete
  const singleDel = await call(f.owner, 'FAC_team', { action: 'delete', name: 'worker2' });
  assert.equal(singleDel.action, 'delete');
  assert.equal(singleDel.ok, true);
  assert.equal(f.record('worker2'), undefined);

  // Batch delete with keep_children: false removes lead and its child
  const batchDel = await call(f.owner, 'FAC_team', { action: 'delete', name: ['worker1'], keep_children: false });
  assert.equal(batchDel.items.length, 1);
  assert.equal(batchDel.items[0].action, 'delete');
  assert.equal(batchDel.items[0].ok, true);
  assert.equal(f.record('worker1'), undefined);
  assert.equal(f.record('worker3'), undefined);
});

test('bridges refuse once: names on a service that would take them as literal names', () => {
  for (const name of ['FAC_new_A', 'FAC_run']) {
    const current = PUBLIC_TOOL_DEFINITIONS.find(tool => tool.name === name);
    const { 'futureaide/once': _, ...olderMeta } = current._meta;
    const older = { ...current, _meta: olderMeta };
    const once = { name: 'once:worker1', message: 'go' };
    assert.deepEqual(forwardCall(name, once, [current]), { name, arguments: once });
    assert.throws(() => forwardCall(name, once, [older]), { code: 'surface-upgrade-required' }, name);
    assert.equal(forwardCall(name, { name: 'worker1', message: 'go' }, [older]).name, name);
  }
});
