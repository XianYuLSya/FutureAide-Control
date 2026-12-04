import assert from 'node:assert/strict';
import test from 'node:test';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedProjections, publicResult, waitItem } from '../src/scoped-projections.mjs';
import { compactCurrentInspectMessages, compactCurrentList } from '../src/tool-view.mjs';

const current = { contract: '2.6' };
const selection = (requestedEffort, selectedEffort) => ({
  requestedEffort, selectedEffort, reasoningEffort: selectedEffort, effortSource: 'explicit',
});
const firstDispatch = {
  kind: 'task', requestId: 'start', turnId: 'turn-a', accepted: true, delivery: 'new-turn',
  model: selection('max', 'xhigh'), deliverySelection: selection('high', 'high'),
  actualModel: 'fixture-model', actualEffort: 'medium', actualEffortSource: 'native-turn-start',
};

function fixture(t) {
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const owner = { ownerId: 'owner' };
  const record = {
    agentId: 'agent', ownerId: owner.ownerId, sessionId: 'root', name: 'lead',
    target: 'codex-desktop', lifetime: 'persistent', state: 'running', workspace: process.cwd(),
    task: { taskId: 'task', requestId: 'start', state: 'running', message: 'work',
      modelSelection: firstDispatch.model, dispatches: [{ ...firstDispatch }] },
    observation: { taskId: 'task', tree: { running: true, nodes: [
      { sessionId: 'root', parentSessionId: null, status: 'running' },
      { sessionId: 'child', parentSessionId: 'root', name: 'helper', status: 'running' },
    ] } },
  };
  const queries = createScopedProjections({
    store, config: {}, context: () => owner, queryContext: () => owner,
    resolveTeamRootOwnerId: () => owner.ownerId, rootOwnerIdForRecord: item => item.ownerId,
    managedPath: item => item.name, monitorAlive: () => true,
    readParentSubmissions: () => ({ questions: [], reports: [] }),
    withName: (_extra, _name, read) => read(store.get(record.agentId), owner, {}),
    observe: item => item.observation,
    backendFor: () => ({
      history: ({ targetSessionId, maxMessages }) => {
        assert.equal(maxMessages, 1);
        return { messages: [{ role: 'assistant', text: `history for ${targetSessionId}` }],
          hasMore: targetSessionId === 'root' };
      },
    }),
  });
  return { store, record, queries };
}

test('list, wait and inspect keep dispatch intent, selection and actual effort distinct', async t => {
  const { store, record, queries } = fixture(t);
  record.task.dispatches.push(
    { requestId: 'reminder', accepted: true, reminder: true, actualEffort: 'low' },
    { requestId: 'legacy-reminder', accepted: true, kind: 'reminder', actualEffort: 'low' },
    { requestId: 'queued', kind: 'supplement', accepted: false, state: 'queued',
      model: selection('max', 'high'), actualEffort: 'high' },
  );
  store.insert(record);
  const list = await queries.entryList({}, { scope: 'all', surface: 'v2.5' });
  const summary = await queries.entryInspect({ name: record.name, view: 'summary' }, current);
  assert.deepEqual(summary.inputs.map(row => row.requestId), ['start', 'queued']);
  assert.equal(summary.inputs[1].actualEffort, null);
  for (const row of [list.teams[0].members[0], waitItem(record), summary, summary.inputs[0]]) {
    assert.equal(row.requestedEffort, 'max');
    assert.equal(row.selectedEffort, 'high');
    assert.equal(row.actualEffort, 'medium');
    assert.equal(row.actualEffortSource, 'native-turn-start');
  }
  assert.equal(list.teams[0].members[0].activity.round, 1);
  assert.equal(compactCurrentList(list).teams[0].items[0].actualEffort, 'medium');
});

test('CLI selection echoes and evidence for another turn leave actual effort unknown', t => {
  const { record } = fixture(t);
  for (const target of ['codex-cli', 'agy-cli']) {
    record.target = target;
    const later = { kind: 'supplement', requestId: 'next', turnId: 'turn-b', delivery: 'new-turn',
      accepted: true, model: selection('max', 'high'), actualEffort: 'high', actualEffortSource: 'host-readback' };
    record.task.dispatches = [firstDispatch, later];
    const proof = { requestId: later.requestId, turnId: later.turnId, businessAccepted: true, actualEffort: 'high' };
    for (const observation of [
      { taskId: 'other-task', modelEvidence: proof },
      { taskId: 'task', modelEvidence: { ...proof, requestId: 'start' } },
      { taskId: 'task', modelEvidence: { ...proof, turnId: 'turn-a' } },
      { taskId: 'task', modelEvidence: { ...proof, businessAccepted: false } },
    ]) {
      record.observation = { ...observation, currentModel: { reasoningEffort: 'max' } };
      const result = publicResult(record);
      assert.equal(result.selectedEffort, 'high');
      assert.equal(result.actualEffort, null);
      assert.equal(result.actualEffortSource, null);
    }
    record.observation = { taskId: 'task', modelEvidence: proof };
    assert.equal(publicResult(record).actualEffort, 'high');
    assert.equal(publicResult(record).actualEffortSource, 'host-readback');
  }
});

test('inspect preserves effort evidence on an answer dispatch without a surviving answer row', async t => {
  const { store, record, queries } = fixture(t);
  record.task.dispatches.push({ kind: 'answer', requestId: 'answer', accepted: true, delivery: 'new-turn',
    actualEffort: 'high', actualEffortSource: 'native-turn-start', model: selection('max', 'xhigh') });
  store.insert(record);
  const { inputs } = await queries.entryInspect({ name: record.name, view: 'summary' }, current);
  const answer = inputs.find(item => item.requestId === 'answer');
  assert.equal(answer.delivery, 'answered');
  assert.equal(answer.requestedEffort, 'max');
  assert.equal(answer.selectedEffort, 'xhigh');
  assert.equal(answer.actualEffort, 'high');
});

test('inspect reads durable queued intent and accepted evidence before a dispatch row is available', async t => {
  const { store, record, queries } = fixture(t);
  store.insert(record);
  const intent = selection('max', 'xhigh');
  assert.equal(store.enqueueSupplement(store.get(record.agentId), 'queued', 'later', intent, { mode: 'queue' }), true);
  const inspect = () => queries.entryInspect({ name: record.name, view: 'summary' }, current);
  const input = result => result.inputs.find(item => item.requestId === 'queued');
  const pending = input(await inspect());
  assert.equal(pending.requestedEffort, 'max');
  assert.equal(pending.selectedEffort, 'xhigh');
  assert.equal(pending.actualEffort, null);

  store.setSupplement('queued', 'accepted', null, { delivery: 'new-turn', turnId: 'turn-b',
    actualEffort: 'high', actualEffortSource: 'native-turn-start' });
  const accepted = input(await inspect());
  assert.equal(accepted.actualEffort, 'high');
  assert.equal(accepted.actualEffortSource, 'native-turn-start');
  assert.equal(accepted.turnId, 'turn-b');
});

test('current all-team and messages projections retain one copy and legacy fields remain readable', async t => {
  const { store, record, queries } = fixture(t);
  record.task.reports = [{ id: 'report', message: 'result', final: true, delivery: { state: 'delivered' } }];
  store.insert(record);
  const all = await queries.entryList({}, { scope: 'all', surface: 'v2.5' });
  assert.deepEqual(Object.keys(all), ['scope', 'teams', 'total']);
  assert.equal(all.total, 1);
  assert.equal(all.teams[0].workspace, record.workspace);
  assert.equal(compactCurrentList(all).teams[0].items[0].name, record.name);
  const legacyList = await queries.entryList({}, { scope: 'all' });
  assert.deepEqual(legacyList.groups, legacyList.teams);
  assert.deepEqual(legacyList.items, legacyList.teams[0].members);

  const args = { name: record.name, view: 'messages', maxMessages: 1 };
  const result = await queries.entryInspect(args, current);
  assert.equal(Object.hasOwn(result, 'messages'), false);
  assert.equal(Object.hasOwn(result.reports, 'latest'), false);
  assert.equal(result.hasMore, true);
  const view = compactCurrentInspectMessages(result, {});
  assert.equal(view.hasMore, true);
  assert.deepEqual(view.tree.nodes.map(node => node.messages[0].text), ['history for root', 'history for child']);
  assert.deepEqual(view.reports.items, [{ message: 'result', final: true, delivery: 'delivered' }]);
  const child = compactCurrentInspectMessages(result, { node: 'helper' });
  assert.equal(child.tree.nodes[0].messages, undefined);
  assert.equal(child.tree.nodes[1].messages[0].text, 'history for child');
  assert.equal(child.hasMore, undefined);

  const legacy = await queries.entryInspect(args, {});
  assert.deepEqual(legacy.messages, legacy.tree.nodes[0].messages);
  assert.equal(legacy.reports.latest.summary, 'result');
});
