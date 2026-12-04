import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RosterStore } from '../src/roster-store.mjs';

function connect(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'roster-cas-'));
  const filename = path.join(folder, 'roster.sqlite');
  const a = new RosterStore(filename), b = new RosterStore(filename);
  t.after(() => {
    b.close();
    a.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return { a, b, folder };
}

const task = id => ({ taskId: id, requestId: `request-${id}`, state: 'running', dispatches: [{ requestId: `request-${id}` }] });
const agent = (fields = {}) => ({ agentId: 'agent', ownerId: 'owner', name: 'member', sessionId: 'session',
  state: 'idle', target: 'codex-cli', roleTier: 'lead', ...fields });

test('a late save of a taskless or ordinary epoch-less record cannot replace a new task', t => {
  const { a, b } = connect(t);
  a.insert(agent());
  const taskless = a.get('agent');
  const previous = b.get('agent');
  assert.equal(b.replaceTask({ ...previous, task: task('A') }, previous), true);
  taskless.error = { code: 'late-create' };
  assert.equal(a.save(taskless), false);
  assert.equal(a.get('agent').task.taskId, 'A');

  const stale = a.get('agent');
  const first = b.named('owner', 'member');
  assert.equal(b.replaceTask({ ...first, task: task('B') }, first, { ...first.task }), true);
  stale.state = 'failed';
  assert.equal(a.save(stale), false);
  assert.equal(a.get('agent').state, 'idle');
  assert.equal(a.get('agent').task.taskId, 'B');
  assert.equal(a.historyCount('agent'), 1);
  const key = b.taskKeyForRequest('owner', 'request-B', 'agent');
  assert.equal(a.resolveTaskKey('owner', key).taskId, 'B');
  assert.equal(a.taskKeyForRequest('owner', 'request-B', 'another'), undefined);
});

test('a stale replacement after a competing dispatch writes neither history nor a task key', t => {
  const { a, b } = connect(t);
  a.insert(agent({ task: task('A') }));
  const stale = a.list('owner')[0];
  const current = b.get('agent');
  current.task.dispatches.push({ requestId: 'another-dispatch' });
  assert.equal(b.save(current, { dispatch: true }), true);
  assert.equal(b.save(current, { dispatch: true }), true, 'a success advances the in-memory fence');
  assert.equal(a.replaceTask({ ...stale, task: task('phantom') }, stale, stale.task), false);
  assert.equal(a.historyCount('agent'), 0);
  assert.equal(a.taskKeyForRequest('owner', 'request-phantom'), undefined);
  assert.equal(a.get('agent').task.dispatches.at(-1).requestId, 'another-dispatch');
});

test('a conflicting successor key rolls back both the row and its archived history', t => {
  const { a, b } = connect(t);
  a.insert(agent({ task: task('A') }));
  const previous = a.get('agent');
  const reserved = b.saveTaskKey('owner', 'agent', 'request-B', 'reserved-task');
  assert.throws(() => a.replaceTask({ ...previous, task: task('B') }, previous, previous.task), /cannot be rebound/);
  assert.equal(b.get('agent').task.taskId, 'A');
  assert.equal(a.get('agent').task.taskId, 'A', 'rollback invalidates the writing connection’s cache');
  assert.equal(b.historyCount('agent'), 0);
  assert.equal(b.resolveTaskKey('owner', reserved).taskId, 'reserved-task');
});

test('reset fences both cross-account and same-session taskless snapshots after reopening the roster', t => {
  for (const nextSession of ['next-account', 'session']) assertResetFence(t, nextSession);
});

function assertResetFence(t, nextSession) {
  const { a, b, folder } = connect(t);
  a.insert(agent());
  const original = a.get('agent');
  const first = b.get('agent');
  assert.equal(b.replaceTask({ ...first, state: 'failed', task: { ...task('A'), state: 'failed' } }, first), true);
  const stopped = b.get('agent');
  assert.equal(b.resetTaskForResume({ ...stopped, task: undefined, state: 'idle', sessionId: nextSession },
    stopped, stopped.task, { resetBackend: true }), true);
  original.error = { code: 'late-session-probe' };
  assert.equal(a.save(original), false);
  const reopened = new RosterStore(path.join(folder, 'roster.sqlite'));
  try {
    const current = reopened.get('agent');
    assert.equal(current.sessionId, nextSession);
    assert.equal(current.turnRevision, 2);
    assert.equal(current.task, undefined);
    assert.equal(reopened.save({ ...original, error: { code: 'late-after-reopen' } }), false);
    assert.equal(reopened.historyCount('agent'), 1);
    assert.equal(reopened.replaceTask({ ...current, task: task('B') }, current), true);
    assert.equal(reopened.get('agent').turnRevision, 3);
    assert.ok(reopened.taskKeyForRequest('owner', 'request-B'));
  } finally { reopened.close(); }
}

test('same-task takeover rejects a late save, answer, pin, and delivery from another connection', t => {
  const { a, b } = connect(t);
  a.insert(agent({ state: 'running', task: task('A') }));
  const stale = a.get('agent');
  const current = b.get('agent');
  const { submissionId } = b.submitParentMessage('agent', { kind: 'ask', message: 'still here?' });
  const pending = a.submissions('agent', 'A').find(item => item.id === submissionId);
  assert.equal(pending.delivery.state, 'pending');
  const taken = b.beginPreemption(current, { taskId: 'A', requestId: 'R1', direct: true }, { oldRequestId: 'request-A' });
  assert.ok(taken);
  taken.task.dispatches.push({ requestId: 'R1' });
  delete taken.task.preemption;
  assert.equal(b.save(taken, { dispatch: true }), true);

  stale.state = 'failed';
  assert.equal(a.save(stale), false);
  assert.equal(a.saveAnswerWithTaskKey(stale, 'late-answer'), false);
  assert.equal(a.taskKeyForRequest('owner', 'late-answer'), undefined);
  assert.equal(a.enqueueSupplement(stale, 'late-steer', 'late', undefined, { mode: 'steer' }), false);
  assert.equal(a.supplement('late-steer'), undefined);
  assert.equal(a.taskKeyForRequest('owner', 'late-steer'), undefined);
  stale.modelPin = { model: 'stale' };
  assert.equal(a.enqueueSupplement(stale, 'late-input', 'late', undefined, { saveRecord: true }), false);
  assert.equal(a.supplement('late-input'), undefined);
  const delivered = { state: 'delivered' };
  assert.equal(a.saveSubmissionDelivery(submissionId, delivered, { record: stale, expected: pending.deliveryVersion }), false);
  assert.deepEqual(a.submissions('agent', 'A').find(item => item.id === submissionId), pending);
  assert.equal(a.get('agent').task.preemptionEpoch, 'R1');
  assert.equal(a.get('agent').state, 'running');
  const successor = b.get('agent');
  assert.equal(b.saveSubmissionDelivery(submissionId, delivered, { record: successor, expected: pending.deliveryVersion }), true);
  assert.equal(a.submissions('agent', 'A').find(item => item.id === submissionId).delivery.state, 'delivered');
  assert.equal(b.enqueueSupplement(successor, 'current-steer', 'ready', undefined, { mode: 'steer' }), true);
  const key = b.taskKeyForRequest('owner', 'current-steer');
  assert.equal(a.resolveTaskKey('owner', key).taskId, 'A');
});

test('managed child INSERT verifies only the live direct parent binding and its child authority', t => {
  const { a, b, folder } = connect(t);
  const parent = agent({ workspace: folder, state: 'running', task: task('A') });
  a.insert(parent);
  const expectedParent = { agentId: parent.agentId, ownerId: parent.ownerId, workspace: parent.workspace,
    taskId: 'A', requestId: 'request-A', target: 'codex-cli' };
  const child = (id, fields = {}) => agent({ agentId: id, name: id, parentAgentId: 'agent', roleTier: 'base', ...fields });
  const insert = (record, expected = expectedParent) => a.insert(record, { expectedParent: expected, intake: true });
  const rejected = (id, code, expected, fields) => {
    assert.throws(() => insert(child(id, fields), expected), { code });
    assert.equal(b.get(id), undefined);
  };

  insert(child('valid'));
  assert.equal(b.get('valid').parentAgentId, 'agent');
  rejected('top-level', 'permission-denied', expectedParent, { parentAgentId: undefined });
  rejected('foreign', 'permission-denied', { ...expectedParent, ownerId: 'another' });
  rejected('wrong-target', 'permission-denied', { ...expectedParent, target: 'agy-cli' });
  rejected('wrong-workspace', 'worktree-binding-changed', { ...expectedParent, workspace: path.dirname(folder) });

  const review = b.get('agent');
  review.roleTier = 'review';
  assert.equal(b.save(review), true);
  insert(child('another-child', { target: 'claude-cli', lifetime: 'persistent' }));
  assert.equal(b.get('another-child').parentAgentId, 'agent');
  review.task.dispatches.push({ requestId: 'new-turn' });
  assert.equal(b.save(review), true);
  rejected('stale-request', 'permission-denied');

  const current = { ...expectedParent, requestId: 'new-turn' };
  b.submitParentMessage('agent', { kind: 'report', final: true, message: 'finished' });
  rejected('sealed-final', 'permission-denied', current);
});
