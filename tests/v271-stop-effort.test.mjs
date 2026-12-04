import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { CURRENT_CONTRACT, CURRENT_SURFACE } from '../src/tool-contract.mjs';

async function fixture(t, target = 'codex-cli') {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-v271-stop-effort-'));
  const model = { provider: 'fixture', model: 'fixture-model' };
  let efforts = ['low', 'high', 'xhigh', 'max'];
  const deliveries = [];
  const adapter = (_record, { load }) => ({
    probe: async () => ({ identity: { application: target }, methods: BACKEND_METHODS,
      treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    models: async () => ({ groups: [{ id: model.provider, models: [{ id: model.model, reasoningEfforts: efforts }] }],
      default: model }),
    model: async () => model,
    selectModel: async () => model,
    cursor: async () => ({ throughSeq: 0 }),
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    destroy: async () => ({ destroyed: true }),
    observe: async () => {
      const { sessionId, task } = load();
      return { sessionId, taskId: task?.taskId, throughSeq: 0, running: false, reports: [], questions: [], changes: [],
        tree: { running: false, settled: true, nodes: [{ sessionId, status: 'idle' }] } };
    },
    deliver: async input => {
      deliveries.push(input);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
    turn: async () => ({ state: 'running', correlation: 'request-id' }),
    cancel: async () => ({ cancelRequested: true, stopped: true }),
  });
  const service = createScopedAgents({ workspace, stateDirectory: path.join(workspace, 'state'),
    idleSessionCleanup: false, agentAutoCleanup: false, antigravityColdStartMonitor: false,
    defaultEffort: 'high' }, { backendAdapters: { [target]: adapter }, startSharedMonitor: async () => true });
  t.after(async () => {
    await service.drainPolls();
    service.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  });
  const extra = { contract: CURRENT_CONTRACT, [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'v271-fixture', workspace } };
  const run = args => service.run({ target, lifetime: 'persistent', ...args }, extra, { surface: CURRENT_SURFACE });
  const store = service.store;
  return { service, store, extra, run, deliveries, setEfforts: next => { efforts = next; } };
}

test('cascade stop disarms descendant final notices while preserving deliveries and task receipts', async t => {
  const { service, store, extra, run } = await fixture(t);
  await run({ name: 'lead', message: 'coordinate' });
  const { taskKey } = await run({ name: 'child', message: 'work' });
  await run({ name: 'grandchild', message: 'check' });
  const record = name => store.list().find(entry => entry.name === name);
  for (const member of store.list()) await service.poll(member.agentId);
  const lead = record('lead');
  const child = record('child');
  const grandchild = record('grandchild');
  child.parentAgentId = lead.agentId;
  grandchild.parentAgentId = child.agentId;
  const at = new Date().toISOString();
  const addNotice = (member, id, final, state) => {
    const { agentId, ownerId, task } = member;
    store.enqueueSubmission({ id, agentId, ownerId, taskId: task.taskId, kind: 'report',
      created: at, final, message: id });
    assert.equal(store.saveSubmissionDelivery(id, { state, ...(state === 'delivered' ? { deliveredAt: at } : {}) }), true);
    const row = store.submissionsInOrder(agentId, task.taskId).find(item => item.id === id);
    (task.reports ??= []).push({ id: 'submission:' + id, final, message: id, delivery: row.delivery });
    return row.delivery;
  };
  const delivered = addNotice(child, 'prior-progress', false, 'delivered');
  const pending = addNotice(child, 'pending-progress', false, 'pending');
  const pullProgress = addNotice(child, 'pull-progress', false, 'pull_ready');
  addNotice(child, 'stale-final', true, 'pull_ready');
  grandchild.task.reports = [{ id: 'legacy-final', final: true, message: 'legacy report',
    createdAt: at, delivery: { state: 'pull_ready' } }];
  store.save(child);
  store.save(grandchild);

  const stopped = await service.manageTeam({ action: 'stop', name: lead.name }, extra, { surface: CURRENT_SURFACE });
  assert.equal(stopped.state, 'cancelling');
  const rows = Object.fromEntries(store.submissionsInOrder(child.agentId, child.task.taskId)
    .map(row => [row.id, row]));
  assert.deepEqual(rows['prior-progress'].delivery, delivered);
  assert.deepEqual(rows['pending-progress'].delivery, pending);
  assert.deepEqual(rows['pull-progress'].delivery, pullProgress);
  assert.equal(rows['stale-final'].delivery.state, 'blocked');
  assert.equal(rows['stale-final'].message, 'stale-final');
  assert.equal(record('child').task.reports.at(-1).delivery.state, 'blocked');
  assert.equal(record('grandchild').task.reports[0].delivery.state, 'blocked');
  assert.equal(store.save(child), false, 'a poll holding the old task body cannot restore its notice');

  for (const member of [grandchild, child, lead]) await service.poll(member.agentId);
  for (const name of ['child', 'grandchild']) {
    const settled = record(name);
    assert.equal(settled.task.state, 'cancelled', JSON.stringify({
      name, error: settled.error, pending: settled.task.cancelPending, treeSettled: settled.task.cancelTreeSettled,
    }));
  }
  const selected = await service.wait({ taskKeys: [taskKey], timeoutSeconds: 0 }, extra);
  assert.ok(selected.events.some(event => event.type === 'cancelled'));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await service.wait({ timeoutSeconds: 0 }, extra);
    assert.deepEqual(result.events, []);
  }
});

for (const [target, effort] of [['claude-cli', 'max'], ['codex-cli', 'xhigh'], ['agy-cli', 'xhigh']]) {
  test(target + ' keeps ' + effort + ' on same-name dispatch and supports explicit override', async t => {
    const { service, store, run, deliveries, setEfforts } = await fixture(t, target);
    const first = await run({ name: 'member', message: 'start', model: 'fixture-model', effort });
    assert.equal(first.error, undefined);
    const [member] = store.list();
    await service.poll(member.agentId);
    assert.equal(deliveries.at(-1).model.reasoningEffort, effort);

    const next = await run({ name: member.name, message: 'queued continuation' });
    assert.equal(next.reused, true);
    assert.equal(store.supplement(next.requestId).selection.reasoningEffort, effort);
    await service.poll(member.agentId);
    assert.equal(deliveries.at(-1).model.reasoningEffort, effort);

    setEfforts(['low', 'high']);
    await assert.rejects(run({ name: member.name, message: 'catalog changed' }),
      { code: 'effort-not-supported', availableEfforts: ['low', 'high'] });
    await assert.rejects(run({ name: member.name, message: 'invalid override', effort: 'turbo' }),
      { code: 'effort-not-supported' });
    const override = await run({ name: member.name, message: 'explicit override', effort: 'low' });
    assert.equal(store.supplement(override.requestId).selection.reasoningEffort, 'low');
    await service.poll(member.agentId);
    assert.equal(deliveries.at(-1).model.reasoningEffort, 'low');
  });
}

test('a legacy name inherits the saved model effort when its older pin only names the model', async t => {
  const { service, store, run, deliveries } = await fixture(t, 'claude-cli');
  const initial = await run({ name: 'legacy', message: 'start', model: 'fixture-model', effort: 'max' });
  assert.equal(initial.error, undefined);
  const [member] = store.list();
  member.state = 'idle';
  member.model = { ...member.modelPin };
  delete member.modelPin.reasoningEffort;
  delete member.creationSelection;
  member.task.state = 'completed';
  member.task.modelSelection = undefined;
  assert.equal(store.save(member), true);

  const resumed = await run({ name: member.name, message: 'continue the saved configuration' });
  assert.equal(resumed.reused, true);
  await service.poll(member.agentId);
  assert.equal(deliveries.at(-1).model.reasoningEffort, 'max');
});
