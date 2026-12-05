import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import test from 'node:test';
import { ownerIdFor } from '../src/calling-context.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

const threadId = '11111111-1111-4111-8111-111111111111';
const parent = { _meta: { threadId } };
const ownerId = ownerIdFor(threadId);
const agentId = 'agent-' + 'a'.repeat(32);
const sessionId = 'fixture-session';
const taskId = 'fixture-task';
const target = 'claude-cli';
const original = 'original-request';
const queued = 'queued-request';
const next = 'next-request';

async function handoff(t, { intent = false, nativeState = 'ended' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'handoff-'));
  const file = path.join(root, 'roster.sqlite');
  const callbacks = new RosterStore(file);
  const startedAt = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
  const seed = { agentId, ownerId, sessionId, name: 'fixture-member', target, workspace: root,
    lifetime: 'persistent', created: true, createdAt: startedAt, state: 'running',
    task: { taskId, requestId: original, startedAt, state: 'running', answers: [], reports: [],
      treeProtocol: 1, reportProtocol: 1,
      dispatches: [{ requestId: original, kind: 'task', accepted: true, state: 'running' }] } };
  callbacks.insert(seed);
  const originalKey = callbacks.saveTaskKey(ownerId, agentId, original, taskId);
  const enqueue = id => callbacks.enqueueSupplement(callbacks.get(agentId), id, 'Queued input.', undefined, { mode: 'queue' });
  const submit = (kind, args = {}, requestId = original) => callbacks.submitParentMessage(agentId,
    { kind, message: 'Fixture callback.', ...args }, { target, taskId, requestId });
  assert.equal(enqueue(queued), true);
  const queuedKey = callbacks.taskKeyForRequest(ownerId, queued, agentId);
  assert.throws(() => submit('report', { final: true }), { code: 'supplement-undelivered' });
  callbacks.db.prepare('UPDATE supplements SET created=? WHERE requestId=?').run(startedAt, queued);
  const native = new Map([[original, { requestId: original, sessionId, state: nativeState,
    exitCode: nativeState === 'ended' ? 0 : undefined, sessionStarted: true, businessAccepted: true }]]);
  const state = { active: original, taskId, sessionId, started: true,
    requests: { [original]: { taskId, status: 'accepted' } } };
  const starts = [], reads = [];
  if (intent) {
    const current = callbacks.get(agentId);
    current.task.dispatches[0].state = 'completed';
    current.task.dispatches.push({ requestId: queued, taskId, kind: 'supplement', mode: 'queue',
      message: 'Queued input.', state: 'sending', admissionAttemptAt: startedAt });
    assert.equal(callbacks.save(current), true);
    assert.equal(callbacks.setSupplement(queued, 'sending'), true);
    callbacks.saveTaskKey(ownerId, agentId, queued, taskId);
    state.active = queued;
    state.requests[original].terminal = { completionReason: { kind: 'completed' }, endSeq: 1 };
    state.requests[queued] = { taskId, status: 'unknown' };
  }
  callbacks.saveBackendState(agentId, state);
  let service;
  t.after(async () => {
    await service?.drainPolls();
    service?.close();
    callbacks.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const restart = async () => {
    await service?.drainPolls();
    service?.close();
    service = createScopedAgents({ workspace: root, stateDirectory: root, configFile: path.join(root, 'config.json'),
      idleSessionCleanup: false, agentAutoCleanup: false }, {
      store: new RosterStore(file),
      startSharedMonitor: async () => true,
      checkWorkerCapacity: async () => ({ ok: true }),
      callCodex: async (id, tool) => tool === 'read_thread'
        ? { thread: { id, kind: 'codex', hostId: 'local', cwd: root } } : { accepted: true },
      backendAdapters: {
        [target]: (record, deps) => createClaudeCliBackend(record, { ...deps, runner: {
          probeClaudeCli: async () => ({ cli: 'fixture-claude', ready: true, loggedIn: true }),
          readClaudeTurn: async dir => {
            const id = path.basename(dir);
            reads.push(id);
            if (native.has(id)) return native.get(id);
            throw Object.assign(new Error('No native attempt.'), { code: 'claude-turn-not-found' });
          },
          startClaudeTurn: async ({ requestId }) => {
            starts.push(requestId);
            assert.equal(native.has(requestId), false);
            native.set(requestId, { requestId, sessionId, state: 'running', sessionStarted: true, businessAccepted: true });
            return { accepted: true };
          },
        } }),
      },
    });
    return service;
  };
  return { callbacks, originalKey, queuedKey, native, reads, starts, enqueue, submit, restart,
    current: () => callbacks.get(agentId), poll: () => service.poll(agentId) };
}

for (const intent of [false, true]) {
  test(`a restart settles an expired final handoff ${intent ? 'after intent but before native startup' : 'before intent'}`, async t => {
    const box = await handoff(t, { intent });
    const service = await box.restart();
    let woke = false;
    const waitFor = key => service.wait({ taskKeys: [key], timeoutSeconds: 4, raw: true }, parent, ownerId);
    const originalWait = waitFor(box.originalKey).then(result => { woke = true; return result; });
    await yieldToIO();
    assert.equal(woke, false);
    await box.poll();
    const first = await originalWait;
    assert.equal(first.timedOut, false);
    assert.deepEqual(first.events.map(({ type, taskKey, error }) => [type, taskKey, error.code]),
      [['failed', box.originalKey, 'dispatch-expired']]);
    const current = box.current();
    const { requestId, ...failure } = current.task.failure;
    assert.equal(requestId, original);
    assert.deepEqual(first.events[0].error, { ...failure, requestId: original });
    assert.match(failure.message, /supplement.*expired.*without being sent/i);
    assert.equal(current.state, 'failed');
    assert.equal(current.task.reports.filter(report => report.failure).length, 1);
    assert.equal(box.callbacks.supplement(queued).receipt?.verifiedNotSent, true);
    assert.equal(box.callbacks.supplement(queued).message, 'Queued input.');
    assert.deepEqual(box.starts, []);
    if (intent) assert.ok(box.reads.includes(queued));
    const restarted = await box.restart();
    await box.poll();
    const boxWait = after => restarted.wait({ taskKeys: [box.queuedKey], after, timeoutSeconds: 0, raw: true }, parent, ownerId);
    const supplement = await boxWait();
    assert.deepEqual(supplement.events.map(({ type, taskKey, error }) => [type, taskKey, error]),
      [['failed', box.queuedKey, { ...failure, requestId: queued }]]);
    assert.deepEqual((await boxWait(supplement.nextCursor)).events, []);
    assert.equal(box.current().task.reports.filter(report => report.failure).length, 1);
  });
}

test('expiry leaves a live original turn and a live unconfirmed continuation open', async t => {
  for (const intent of [false, true]) {
    const box = await handoff(t, { intent, nativeState: 'running' });
    if (intent) box.native.set(queued, { requestId: queued, sessionId, state: 'running', executionPending: true });
    await box.restart();
    await box.poll();
    assert.equal(box.current().task.failure, undefined);
    assert.equal(box.current().state, 'running');
    if (intent) assert.notEqual(box.callbacks.supplement(queued).receipt?.verifiedNotSent, true);
    assert.deepEqual(box.starts, []);
  }
});

test('expiry gives a valid later input its own continuation', async t => {
  const box = await handoff(t, { intent: true });
  assert.equal(box.enqueue(next), true);
  await box.restart();
  await box.poll();
  await box.poll();
  assert.deepEqual(box.starts, [next]);
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.callbacks.supplement(next).status, 'accepted');
});

for (const change of ['final', 'ask', 'queue entry', 'next round']) {
  test(`the handoff failure transaction defers to a late ${change}`, async t => {
    const box = await handoff(t);
    const service = await box.restart();
    const store = service.store;
    const begin = store.db.exec.bind(store.db);
    let changed = false;
    store.db.exec = sql => {
      if (!changed && sql === 'BEGIN IMMEDIATE' && new Error().stack.includes('failExhaustedCliHandoff')) {
        changed = true;
        if (change === 'final') assert.equal(box.submit('report', { final: true }).accepted, true);
        else if (change === 'ask') assert.equal(box.submit('ask').accepted, true);
        else if (change === 'queue entry') assert.equal(box.enqueue(next), true);
        else {
          const record = box.current();
          record.task = { ...record.task, taskId: 'replacement-task', requestId: 'replacement-request',
            dispatches: [{ requestId: 'replacement-request', kind: 'task', accepted: true, state: 'running' }] };
          assert.equal(box.callbacks.save(record), true);
        }
      }
      return begin(sql);
    };
    await box.poll();
    assert.equal(changed, true);
    assert.equal(box.current().task.failure, undefined);
    assert.equal(box.callbacks.resolveTaskKey(ownerId, box.originalKey, { readOnly: true }).failure, undefined);
    assert.deepEqual(box.starts, []);
  });
}
