import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { ownerIdFor } from '../src/calling-context.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { checkWorkerCapacity, withWorkerAdmission } from '../src/process-cage.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { createWakeQueue, planMonitorRound, waitForCommit } from '../src/shared-monitor.mjs';
import { CALLBACK_EXIT_GRACE_MS } from '../src/worker-exit-grace.mjs';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agent = (id, name) => ({
  agentId: `agent-${id.repeat(32)}`, ownerId: 'owner-test', sessionId: `session-${id}`,
  name, lifetime: 'persistent', workspace, state: 'running', created: true,
  task: { taskId: `task-${id}`, state: 'running', dispatches: [] },
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [],
});

async function directory() {
  const base = path.join(workspace, '.runtime', 'tests', 'roster-selection');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, 'run-'));
}

test('queued supplements freeze an explicit selection or the live pin', async () => {
  const store = new RosterStore(':memory:');
  try {
    const record = agent('a', 'artist');
    store.insert(record);
    assert.equal(store.enqueueSupplement(record, 'request-explicit', 'one',
      { provider: 'p', model: 'full-model', reasoningEffort: 'high' }), true);
    assert.deepEqual(store.supplements(record.agentId)[0].selection,
      { provider: 'p', model: 'full-model', reasoningEffort: 'high' });

    record.modelPin = { provider: 'p', model: 'pinned-model', reasoningEffort: 'low' };
    store.save(record);
    assert.equal(store.enqueueSupplement(record, 'request-pin', 'two', undefined, { usePinnedModel: true }), true);
    assert.deepEqual(store.supplements(record.agentId).at(-1).selection,
      { provider: 'p', model: 'pinned-model', reasoningEffort: 'low' },
      'the SQL copies the pin at enqueue time');

    const noPin = agent('b', 'other');
    store.insert(noPin);
    assert.equal(store.enqueueSupplement(noPin, 'request-none', 'three', undefined, { usePinnedModel: true }), true);
    assert.equal(store.supplements(noPin.agentId)[0].selection, undefined,
      'no pin leaves the input on the target default');
  } finally { store.close(); }
});

test('an explicit pin and its queued supplement commit or roll back together', async () => {
  const store = new RosterStore(':memory:');
  try {
    const record = agent('c', 'writer');
    record.modelPin = { provider: 'p', model: 'old-model' };
    store.insert(record);
    record.modelPin = { provider: 'p', model: 'new-model', reasoningEffort: 'high' };
    assert.equal(store.enqueueSupplement(record, 'request-atomic', 'do it',
      { provider: 'p', model: 'new-model', reasoningEffort: 'high' }, { saveRecord: true }), true);
    assert.deepEqual(store.get(record.agentId).modelPin,
      { provider: 'p', model: 'new-model', reasoningEffort: 'high' });
    assert.deepEqual(store.supplements(record.agentId)[0].selection,
      { provider: 'p', model: 'new-model', reasoningEffort: 'high' });

    // Make the INSERT SELECT fail (creating is not a supplement state). The pin
    // write in the same transaction must roll back with it. `idle` would be
    // promoted back to running by save() while a supplement is queued.
    record.state = 'creating';
    record.modelPin = { provider: 'p', model: 'rejected-model' };
    assert.equal(store.enqueueSupplement(record, 'request-rollback', 'no',
      { provider: 'p', model: 'rejected-model' }, { saveRecord: true }), false);
    assert.deepEqual(store.get(record.agentId).modelPin,
      { provider: 'p', model: 'new-model', reasoningEffort: 'high' });
    assert.equal(store.supplements(record.agentId).some(item => item.requestId === 'request-rollback'), false);
  } finally { store.close(); }
});

test('a Claude CLI callback fences earlier and later queue writes at final submission', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('d', 'headless'), target: 'claude-cli' };
    const { taskId } = record.task;
    record.task.dispatches.push({ requestId: 'current-input', kind: 'supplement', state: 'sending' });
    store.insert(record);
    const submit = final => store.submitParentMessage(record.agentId, { kind: 'report', message: 'work status', final },
      { taskId, requestId: 'current-input' });

    assert.equal(store.enqueueSupplement(record, 'current-input', 'already being read by this turn'), true);
    store.setSupplement('current-input', 'sending');
    assert.equal(store.enqueueSupplement(record, 'later-input', 'the next turn will receive this'), true);
    assert.equal(submit(false).accepted, true, 'progress reports can pass while input is pending');
    for (const status of ['queued', 'sending', 'unknown']) {
      store.setSupplement('later-input', status);
      assert.throws(() => submit(true), { code: 'supplement-undelivered' });
    }
    assert.equal(store.submissions(record.agentId, taskId).some(item => item.final), false);

    store.setSupplement('later-input', 'blocked', 'final-submitted');
    assert.equal(submit(true).accepted, true, 'the current input and a historical blocked input do not prevent final');
    const lateSelection = { provider: 'claude-cli', model: 'claude-sonnet-5-5', reasoningEffort: 'high' };
    record.modelPin = lateSelection;
    assert.throws(() => store.enqueueSupplement(record, 'too-late', 'arrives after final was submitted', lateSelection,
      { saveRecord: true }), { code: 'final-already-submitted' }, 'the final inbox row closes the queue before it is absorbed');
    assert.equal(store.get(record.agentId).modelPin, undefined);
    assert.equal(store.supplement('too-late'), undefined);
    assert.equal(store.supplement('later-input').status, 'blocked');
  } finally { store.close(); }
});

test('an older roster gains the selection column without losing queued rows', async () => {
  const dir = await directory();
  const file = path.join(dir, 'roster.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE supplements (requestId TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL,
    session TEXT NOT NULL, task TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, created TEXT NOT NULL);
    INSERT INTO supplements(requestId,owner,agent,session,task,message,status,created)
      VALUES ('legacy','owner-test','agent-old','session-old','task-old','keep me','queued','2026-01-01T00:00:00.000Z');`);
  old.close();
  for (let pass = 0; pass < 2; pass++) {
    const store = new RosterStore(file);
    try {
      const columns = store.db.prepare('PRAGMA table_info(supplements)').all().map(row => row.name);
      for (const column of ['selection', 'mode', 'selectionExplicit', 'receipt']) assert.ok(columns.includes(column));
      const row = store.db.prepare("SELECT message,selection,mode,selectionExplicit,receipt FROM supplements WHERE requestId='legacy'").get();
      assert.equal(row.message, 'keep me');
      assert.equal(row.selection, null);
      const [queued] = store.supplements('agent-old');
      assert.equal(queued.mode, undefined, 'an old row keeps the old target behaviour');
      assert.equal(queued.selectionExplicit, undefined);
      assert.equal(queued.receipt, undefined);
      const [input] = store.supplementInputs('agent-old', 'task-old');
      assert.equal(input.message, 'keep me');
      assert.equal(input.status, 'queued');
      assert.equal(input.delivery, 'local-pending');
      assert.equal(input.accepted, false);
      assert.equal(input.queued, true);
      assert.equal(input.createdAt, '2026-01-01T00:00:00.000Z');
    } finally { store.close(); }
  }
});

test('a queued input keeps its mode, explicit-selection flag and receipt', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('e', 'planner'), target: 'codex-desktop' };
    store.insert(record);
    const receipt = { delivery: 'after-current', accepted: false, queued: true, afterTurnId: 'turn-a' };
    assert.equal(store.enqueueSupplement(record, 'request-queue', 'read this next', undefined,
      { mode: 'queue', selectionExplicit: false, receipt }), true);
    const [queued] = store.supplements(record.agentId);
    assert.equal(queued.mode, 'queue');
    assert.equal(queued.selectionExplicit, false);
    assert.deepEqual(queued.receipt, receipt);
    const one = store.supplement('request-queue');
    assert.equal(one.mode, 'queue');
    assert.equal(one.selectionExplicit, false);
    assert.deepEqual(one.receipt, receipt);
    assert.equal(one.message, 'read this next');

    // An explicit model is an explicit selection unless the caller says otherwise.
    assert.equal(store.enqueueSupplement(record, 'request-steer', 'look here',
      { provider: 'p', model: 'm' }, { mode: 'steer' }), true);
    assert.equal(store.supplements(record.agentId).at(-1).selectionExplicit, true);

    // Illegal modes are refused before anything is written.
    assert.throws(() => store.enqueueSupplement(record, 'request-bad', 'no', undefined, { mode: 'later' }),
      { code: 'invalid-mode' });
    assert.equal(store.supplement('request-bad'), undefined);
  } finally { store.close(); }
});

test('setSupplement merges a receipt into the one already stored', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('f', 'dispatcher'), target: 'codex-desktop' };
    store.insert(record);
    store.enqueueSupplement(record, 'request-r', 'do it', undefined, { mode: 'queue',
      receipt: { delivery: 'after-current', accepted: false, queued: true, afterTurnId: 'turn-a' } });
    assert.equal(store.setSupplement('request-r', 'accepted', null,
      { delivery: 'new-turn', accepted: true, queued: false, turnId: 'turn-b' }), true);
    const accepted = store.supplement('request-r');
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.reason, null);
    assert.deepEqual(accepted.receipt, { delivery: 'new-turn', accepted: true, queued: false,
      afterTurnId: 'turn-a', turnId: 'turn-b' }, 'the later receipt step keeps what the earlier one knew');

    store.setSupplement('request-r', 'blocked', 'task-cancelled');
    assert.deepEqual(store.supplement('request-r').receipt, accepted.receipt,
      'a status-only update leaves the receipt alone');
    assert.equal(store.setSupplement('request-missing', 'blocked'), false);
  } finally { store.close(); }
});

test('inspect sees every input of a round, accepted ones included', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('g', 'foreman'), target: 'codex-desktop' };
    store.insert(record);
    store.enqueueSupplement(record, 'request-first', 'round one text', undefined, { mode: 'queue' });
    record.task = { taskId: 'task-second', state: 'running', dispatches: [] };
    store.save(record);
    store.enqueueSupplement(record, 'request-second', 'round two text', undefined, { mode: 'steer' });
    store.setSupplement('request-second', 'accepted', null,
      { delivery: 'current-turn', accepted: true, queued: false, turnId: 'turn-a' });
    store.enqueueSupplement(record, 'request-old-accepted', 'accepted with no receipt', undefined, { mode: 'steer' });
    store.setSupplement('request-old-accepted', 'accepted');

    assert.deepEqual(store.supplements(record.agentId).map(item => item.requestId), ['request-first'],
      'the work queue hides accepted inputs');
    const inputs = store.supplementInputs(record.agentId, 'task-second');
    assert.deepEqual(inputs.map(item => item.requestId), ['request-second', 'request-old-accepted']);
    const [routed, legacy] = inputs;
    assert.equal(routed.mode, 'steer');
    assert.equal(routed.delivery, 'current-turn');
    assert.equal(routed.accepted, true);
    assert.equal(routed.queued, false);
    assert.equal(routed.turnId, 'turn-a');
    assert.equal(routed.status, 'accepted');
    assert.equal(routed.message, 'round two text');
    assert.equal(typeof routed.createdAt, 'string');
    assert.equal(legacy.accepted, true);
    assert.equal(legacy.delivery, 'accepted-route-unknown',
      'accepted alone does not claim which turn carried the input');
    assert.equal(legacy.turnId, undefined);
    assert.equal(legacy.queued, false);
    assert.deepEqual(store.supplementInputs(record.agentId).map(item => item.requestId),
      ['request-first', 'request-second', 'request-old-accepted'], 'no round filter lists every round');
  } finally { store.close(); }
});

test('a queued Codex input holds the final until native acceptance or a settled outcome', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('h', 'chief'), target: 'codex-desktop' };
    store.insert(record);
    const submit = final => store.submitParentMessage(record.agentId, { kind: 'report', message: 'done', final });
    store.enqueueSupplement(record, 'request-q', 'one more change', undefined, { mode: 'queue' });
    assert.throws(() => submit(true), { code: 'supplement-undelivered' });
    assert.equal(submit(false).accepted, true, 'a progress report can pass while input is pending');
    store.setSupplement('request-q', 'accepted', null,
      { delivery: 'new-turn', accepted: true, queued: false, turnId: 'turn-b' });
    assert.equal(submit(true).accepted, true, 'native acceptance evidence lets the final converge');
  } finally { store.close(); }
});

test('one accepted input never lets another undecided input through', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('i', 'chief2'), target: 'codex-desktop' };
    store.insert(record);
    const submit = final => store.submitParentMessage(record.agentId, { kind: 'report', message: 'done', final });
    store.enqueueSupplement(record, 'request-ok', 'already accepted', undefined, { mode: 'steer',
      receipt: { delivery: 'current-turn', accepted: true, queued: false, turnId: 'turn-a' } });
    store.enqueueSupplement(record, 'request-waiting', 'still waiting', undefined, { mode: 'queue' });
    assert.throws(() => submit(true), { code: 'supplement-undelivered' },
      'the accepted input is not evidence for the undecided one');
    store.setSupplement('request-waiting', 'blocked', 'task-cancelled');
    assert.equal(submit(true).accepted, true, 'a settled input does not hold the final for ever');
  } finally { store.close(); }
});

test('native acceptance recorded before the receipt still lets the Codex final through', () => {
  const store = new RosterStore(':memory:');
  try {
    // The target recorded the request as accepted; the monitor has not written the receipt.
    const backend = { ...agent('l', 'backend-evidence'), target: 'codex-desktop' };
    store.insert(backend);
    store.enqueueSupplement(backend, 'request-native', 'already in the new turn', undefined, { mode: 'queue' });
    store.saveBackendState(backend.agentId, { requests: { 'request-native': {
      requestId: 'request-native', taskId: backend.task.taskId, status: 'accepted', turnId: 'turn-b' } } });
    assert.equal(store.supplement('request-native').receipt, undefined, 'the receipt is still missing');
    assert.equal(store.submitParentMessage(backend.agentId,
      { kind: 'report', message: 'done', final: true }).accepted, true);

    // The same acceptance already on the task's dispatch is evidence too.
    const dispatched = { ...agent('m', 'dispatch-evidence'), target: 'codex-desktop' };
    store.insert(dispatched);
    store.enqueueSupplement(dispatched, 'request-dispatch', 'already steered', undefined, { mode: 'steer' });
    dispatched.task.dispatches.push({ requestId: 'request-dispatch', kind: 'supplement', accepted: true });
    store.save(dispatched);
    assert.equal(store.supplement('request-dispatch').receipt, undefined);
    assert.equal(store.submitParentMessage(dispatched.agentId,
      { kind: 'report', message: 'done', final: true }).accepted, true);

    // Evidence for one input never vouches for another undecided input.
    const mixed = { ...agent('n', 'mixed-evidence'), target: 'codex-desktop' };
    store.insert(mixed);
    store.enqueueSupplement(mixed, 'request-accepted', 'accepted', undefined, { mode: 'steer' });
    store.enqueueSupplement(mixed, 'request-undecided', 'undecided', undefined, { mode: 'queue' });
    store.saveBackendState(mixed.agentId, { requests: { 'request-accepted': {
      requestId: 'request-accepted', taskId: mixed.task.taskId, status: 'accepted', turnId: 'turn-c' } } });
    assert.throws(() => store.submitParentMessage(mixed.agentId,
      { kind: 'report', message: 'done', final: true }), { code: 'supplement-undelivered' });
    store.setSupplement('request-undecided', 'blocked', 'task-cancelled');
    assert.equal(store.submitParentMessage(mixed.agentId,
      { kind: 'report', message: 'done', final: true }).accepted, true);
  } finally { store.close(); }
});

test('acceptance recorded for another task does not release this final', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('o', 'stale-evidence'), target: 'codex-desktop' };
    store.insert(record);
    store.enqueueSupplement(record, 'request-stale', 'stale evidence', undefined, { mode: 'queue' });
    store.saveBackendState(record.agentId, { requests: { 'request-stale': {
      requestId: 'request-stale', taskId: 'task-another-round', status: 'accepted', turnId: 'turn-z' } } });
    assert.throws(() => store.submitParentMessage(record.agentId,
      { kind: 'report', message: 'done', final: true }), { code: 'supplement-undelivered' });
  } finally { store.close(); }
});

test('a pending input of another round does not hold this final', () => {
  const store = new RosterStore(':memory:');
  try {
    const record = { ...agent('j', 'chief3'), target: 'codex-desktop' };
    store.insert(record);
    store.enqueueSupplement(record, 'request-old-round', 'older round input', undefined, { mode: 'queue' });
    record.task = { taskId: 'task-current', state: 'running', dispatches: [] };
    store.save(record);
    assert.equal(store.submitParentMessage(record.agentId,
      { kind: 'report', message: 'current task done', final: true }).accepted, true);
    assert.equal(store.supplement('request-old-round').status, 'queued',
      'the old row keeps its own reason for the round it belongs to');
  } finally { store.close(); }
});

test('a supplement and a final on two connections settle in the order they commit', async () => {
  const dir = await directory();
  const file = path.join(dir, 'roster.sqlite');
  const first = new RosterStore(file);
  const second = new RosterStore(file);
  try {
    const record = { ...agent('k', 'two-connections'), target: 'codex-desktop' };
    first.insert(record);
    assert.equal(first.enqueueSupplement(record, 'request-before', 'pending text', undefined, { mode: 'queue' }), true);
    assert.throws(() => second.submitParentMessage(record.agentId,
      { kind: 'report', message: 'done', final: true }), { code: 'supplement-undelivered' });

    first.setSupplement('request-before', 'blocked', 'task-cancelled');
    assert.equal(second.submitParentMessage(record.agentId,
      { kind: 'report', message: 'done', final: true }).accepted, true);
    assert.equal(first.get(record.agentId).task.reports, undefined,
      'the final is only in submissions, not absorbed onto the task');
    assert.throws(() => first.enqueueSupplement(record, 'request-after', 'after the final'),
      { code: 'final-already-submitted' });
    assert.equal(first.supplement('request-after'), undefined);
  } finally { first.close(); second.close(); }
});

const parentThread = '11111111-1111-4111-8111-111111111111';
const parent = { _meta: { threadId: parentThread } };
const initial = 'initial-request';
const next = 'next-request';
const last = 'last-request';

async function cliHandoff(t, target = 'claude-cli') {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-cli-handoff-'));
  const file = path.join(root, 'roster.sqlite');
  const callbacks = new RosterStore(file);
  const record = { ...agent('p', 'persistent-fixture'), ownerId: ownerIdFor(parentThread), workspace: root,
    target };
  Object.assign(record.task, { requestId: initial, startedAt: record.createdAt, reports: [], questions: [],
    treeProtocol: 1, reportProtocol: 1, dispatches: [{ requestId: initial, kind: 'task', state: 'running', accepted: true }] });
  const { agentId, sessionId, task: { taskId } } = record;
  callbacks.insert(record);
  callbacks.saveBackendState(agentId, { active: initial, taskId, sessionId, threadId: sessionId, started: true,
    requests: { [initial]: { taskId, status: 'accepted' } } });
  const running = requestId => ({ requestId, sessionId, threadId: sessionId, conversationId: sessionId,
    state: 'running', sessionStarted: true, businessAccepted: true });
  const native = new Map([[initial, running(initial)]]);
  const reads = [], starts = [];
  let service, store;
  const box = {
    onNativeRead: undefined,
    onNativeStart: undefined,
    acceptOnStart: true,
    get store() { return store; },
    get service() { return service; },
    callbacks, record, reads, starts,
    poll: () => service.poll(agentId),
    current: () => callbacks.get(agentId),
    enqueue: (requestId, source = box.current()) => callbacks.enqueueSupplement(source, requestId, `input ${requestId}`, undefined, { mode: 'queue' }),
    final: (requestId, message = 'persistent final') => callbacks.submitParentMessage(agentId,
      { kind: 'report', final: true, message }, { target, taskId, requestId }),
    ask: (requestId, message) => callbacks.submitParentMessage(agentId,
      { kind: 'ask', message }, { target, taskId, requestId }),
    acceptance: (requestId, businessAccepted, evidence) => native.set(requestId, { ...running(requestId), businessAccepted, ...evidence }),
    exit: (requestId, error) => native.set(requestId, { ...running(requestId), state: error ? 'failed' : 'ended',
      exitCode: error ? 7 : 0, ...(error ? { error } : {}) }),
    async restart() {
      if (service) { await service.drainPolls(); service.close(); }
      service = box.openService();
      store = service.store;
    },
    openService(config = {}, dependencies = {}) {
      return createScopedAgents({ stateDirectory: root, workspace: root, configFile: path.join(root, 'config.json'), idleSessionCleanup: false,
        agentAutoCleanup: false, ...config }, { store: new RosterStore(file), startSharedMonitor: async () => true,
        callCodex: async (threadId, tool) => {
          if (tool === 'read_thread') return { thread: { id: threadId, kind: 'codex', hostId: 'local', cwd: root } };
          return { accepted: true };
        },
        backendAdapters: {
          'claude-cli': (record, deps) => createClaudeCliBackend(record, { ...deps, runner: {
            probeClaudeCli: async () => ({ cli: 'fixture-claude', ready: true, loggedIn: true }),
            readClaudeTurn: readNative, startClaudeTurn: startNative, cancelClaudeTurn: cancelNative,
          } }),
          'codex-cli': (record, deps) => createCodexCliBackend(record, { ...deps, runner: {
            probeCodexCli: async () => ({ cli: 'fixture-codex', ok: true, codexHome: path.join(root, 'codex-home') }),
            readCodexCliModels: () => ({ default: { provider: 'openai', model: 'fixture-model' },
              groups: [{ id: 'openai', models: [{ id: 'fixture-model', reasoningEfforts: ['medium'] }] }] }),
            readCodexTurn: readNative, startCodexTurn: startNative, cancelCodexTurn: cancelNative,
          } }),
          'agy-cli': (record, deps) => createAgyCliBackend(record, { ...deps, runner: {
            probeAgyCli: async () => ({ cli: 'fixture-agy', ok: true }),
            readAgyCliModels: () => ({ default: { provider: 'antigravity', model: 'fixture-model' },
              groups: [{ id: 'antigravity', models: [{ id: 'fixture-model' }] }] }),
            readAgyTurn: readNative, startAgyTurn: startNative, cancelAgyTurn: cancelNative,
          } }),
        },
        ...dependencies,
      });
    },
  };
  async function readNative(directory) {
    const id = path.basename(directory);
    reads.push(id);
    box.onNativeRead?.(id);
    if (!native.has(id)) throw Object.assign(new Error('No native request'), { code: `${target.slice(0, -4)}-turn-not-found` });
    return native.get(id);
  }
  async function startNative(input) {
    const launch = () => {
      starts.push({ requestId: input.requestId, sessionId: input.sessionId, resume: input.resume, message: input.message });
      assert.equal(native.has(input.requestId), false, 'the same native request was started twice');
      box.acceptance(input.requestId, box.acceptOnStart);
      return { accepted: true };
    };
    return box.onNativeStart ? box.onNativeStart(input, launch) : launch();
  }
  async function cancelNative(directory) {
    const id = path.basename(directory);
    native.set(id, { ...running(id), state: 'cancelled' });
    return { stopped: true };
  }
  t.after(async () => {
    await service.drainPolls();
    service.close();
    callbacks.close();
    await rm(root, { recursive: true, force: true });
  });
  await box.restart();
  return box;
}

test('a Claude zero exit rechecks the queue and the persistent parent reads the resumed final', async t => {
  const box = await cliHandoff(t);
  box.exit(initial);
  box.onNativeRead = id => {
    if (id !== initial) return;
    box.onNativeRead = undefined;
    assert.equal(box.enqueue(next), true, 'the other connection commits after the first queue read');
    assert.throws(() => box.final(initial), { code: 'supplement-undelivered' });
  };
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.deepEqual(box.starts.map(item => item.requestId), [next]);
  await box.restart();
  await box.poll();
  assert.equal(box.callbacks.supplement(next).status, 'accepted');
  assert.equal(box.final(next).accepted, true);
  box.exit(next);
  await box.poll();
  const taskKey = box.callbacks.taskKeyForRequest(box.record.ownerId, next, box.record.agentId);
  const result = await box.service.wait({ taskKeys: [taskKey], timeoutSeconds: 2, raw: true }, parent, box.record.ownerId);
  assert.equal(result.events.filter(event => event.message === 'persistent final').length, 1, JSON.stringify(result));
  await box.service.flushSettlements();
  assert.equal(box.current().task.reports.find(report => report.final).delivery.state, 'delivered');
  assert.equal(box.current().task.result.state, 'completed');
  assert.deepEqual(box.starts, [{ requestId: next, sessionId: box.record.sessionId, resume: true, message: `input ${next}` }]);
  assert.equal(box.callbacks.submissionsInOrder(box.record.agentId, box.record.task.taskId).filter(row => row.final).length, 1);
});

test('the other connection can enqueue after the second drain returns empty and before the missing failure transaction', async t => {
  const box = await cliHandoff(t);
  const enqueue = () => {
    assert.equal(box.enqueue(next), true);
    assert.throws(() => box.final(initial), { code: 'supplement-undelivered' });
  };
  let insertedAfterDrain = false;
  const supplements = box.store.supplements.bind(box.store);
  box.store.supplements = agentId => {
    const items = supplements(agentId);
    if (!insertedAfterDrain && items.length === 0 && new Error().stack.includes('at drainSupplements')) {
      insertedAfterDrain = true;
      enqueue();
    }
    return items;
  };
  const exec = box.store.db.exec.bind(box.store.db);
  box.store.db.exec = sql => {
    // The old monitor has no second drain. Exercise the same pre-lock gap there.
    if (sql === 'BEGIN IMMEDIATE' && new Error().stack.includes('at persistRoundFailure') && !insertedAfterDrain) enqueue();
    return exec(sql);
  };
  box.exit(initial);
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.equal(insertedAfterDrain, true, 'the candidate drained an empty queue before the competing commit');
  await box.restart();
  await box.poll();
  await box.poll();
  assert.equal(box.callbacks.supplement(next).status, 'accepted');
  assert.deepEqual(box.starts.map(item => item.requestId), [next]);
});

test('a committed missing callback failure closes stale intake on the other connection', async t => {
  const box = await cliHandoff(t);
  const old = box.current();
  box.exit(initial);
  await box.poll();
  assert.equal(box.current().task.failure.code, 'headless-callback-missing');
  assert.equal(box.enqueue(next, old), false);
  assert.equal(box.callbacks.supplement(next), undefined);
  assert.equal(box.callbacks.taskKeyForRequest(box.record.ownerId, next, box.record.agentId), undefined);
  assert.deepEqual(box.starts, []);
});

test('restart recovers a sending row before intent, handles an unknown receipt read-only, and preserves FIFO', async t => {
  const box = await cliHandoff(t);
  assert.equal(box.enqueue(next), true);
  assert.equal(box.enqueue(last), true);
  box.callbacks.setSupplement(next, 'sending');
  assert.throws(() => box.final(initial), { code: 'supplement-undelivered' });
  box.exit(initial);
  box.acceptOnStart = false;
  await box.restart();
  await box.poll();
  assert.deepEqual(box.starts.map(item => item.requestId), [next]);
  await box.restart();
  await box.poll();
  await box.poll();
  assert.ok(box.reads.includes(next));
  assert.equal(box.callbacks.supplement(next).status, 'unknown');
  assert.equal(box.callbacks.supplement(last).status, 'queued');
  assert.deepEqual(box.starts.map(item => item.requestId), [next]);

  box.acceptance(next, true);
  await box.poll();
  assert.equal(box.callbacks.supplement(next).status, 'accepted');
  assert.throws(() => box.final(initial), { code: 'submission-not-owned' });
  assert.throws(() => box.final(next), { code: 'supplement-undelivered' });
  box.acceptOnStart = true;
  box.exit(next);
  await box.poll();
  await box.poll();
  assert.deepEqual(box.starts.map(item => item.requestId), [next, last]);
  assert.equal(box.final(last).accepted, true);
  box.exit(last);
  await box.poll();
  assert.equal(box.current().task.result.state, 'completed');
});

test('restart retries the original unknown key after the CLI runner proves no native attempt exists', async t => {
  const box = await cliHandoff(t);
  assert.equal(box.enqueue(next), true);
  assert.throws(() => box.final(initial), { code: 'supplement-undelivered' });
  const current = box.current();
  const [prior] = current.task.dispatches;
  prior.state = 'completed';
  current.task.dispatches.push({ requestId: next, kind: 'supplement', state: 'unknown', afterSeq: 1,
    delivery: 'unknown', message: `input ${next}`, mode: 'queue' });
  assert.equal(box.callbacks.save(current), true);
  box.callbacks.setSupplement(next, 'unknown');
  const native = box.callbacks.backendState(current.agentId);
  native.active = next;
  native.requests[initial].terminal = { completionReason: { kind: 'completed' }, endSeq: 1 };
  native.requests[next] = { requestId: next, taskId: current.task.taskId, status: 'unknown', afterSeq: 1 };
  // The adapter's idempotent key includes the message content.
  native.requests[next].messageHash = createHash('sha256').update(`input ${next}`).digest('hex');
  box.callbacks.saveBackendState(current.agentId, native);
  await box.restart();
  await box.poll();
  await box.poll();
  assert.equal(box.callbacks.supplement(next).status, 'accepted');
  assert.deepEqual(box.starts.map(item => item.requestId), [next]);
});

test('an unknown CLI input without proof of no write expires with its body and is never replayed', async t => {
  const box = await cliHandoff(t);
  assert.equal(box.enqueue(next), true);
  box.callbacks.setSupplement(next, 'unknown');
  box.exit(initial);
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.callbacks.supplement(next).status, 'unknown');
  assert.deepEqual(box.starts, []);
  const expired = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
  box.callbacks.db.prepare('UPDATE supplements SET created=? WHERE requestId=?').run(expired, next);
  await box.restart();
  await box.poll();
  assert.equal(box.callbacks.supplement(next).reason, 'dispatch-expired');
  assert.equal(box.callbacks.supplement(next).message, `input ${next}`);
  assert.equal(box.current().expired.latest.unconfirmed, true);
  assert.deepEqual(box.starts, []);
});

test('a queued supplement does not replace a nonzero CLI exit', async t => {
  const box = await cliHandoff(t);
  assert.equal(box.enqueue(next), true);
  box.exit(initial, { code: 'fixture-cli-nonzero', message: 'CLI exited with status 7.' });
  await box.poll();
  assert.equal(box.current().task.failure.code, 'fixture-cli-nonzero');
  assert.equal(box.callbacks.supplement(next).reason, 'task-failed');
  assert.deepEqual(box.starts, []);
});

test('cancelling between CLI turns closes the queue without synthetic failure', async t => {
  const box = await cliHandoff(t);
  assert.equal(box.enqueue(next), true);
  box.exit(initial);
  const cancelled = await box.service.cancel({ name: box.record.name }, parent);
  assert.equal(cancelled.queued, true);
  await box.poll();
  assert.equal(box.current().task.state, 'cancelled');
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.callbacks.supplement(next).reason, 'task-cancelled');
  assert.deepEqual(box.starts, []);
});

const badTerminal = { code: 'codex-turn-worker-lost', message: 'The complete saved turn cannot be read.', callbackImpossible: true };

test('a proven unrecoverable Codex turn persists its original failure before the callback grace and wakes the parent once', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  const { agentId, ownerId, task: { taskId } } = box.record;
  box.callbacks.saveTaskKey(ownerId, agentId, initial, taskId);
  const taskKey = box.callbacks.taskKeyForRequest(ownerId, initial, agentId);
  let observedAt, lockAt;
  box.onNativeRead = () => { observedAt ??= performance.now(); };
  const exec = box.store.db.exec.bind(box.store.db);
  box.store.db.exec = sql => {
    if (sql === 'BEGIN IMMEDIATE' && new Error().stack.includes('at persistRoundFailure')) lockAt ??= performance.now();
    return exec(sql);
  };
  box.exit(initial, badTerminal);
  await box.poll();
  const elapsed = lockAt - observedAt;
  t.diagnostic(`observed terminal to failure transaction: ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed < CALLBACK_EXIT_GRACE_MS, `${elapsed}ms includes the callback grace`);
  assert.equal(box.current().task.failure.code, badTerminal.code);
  assert.equal(box.current().task.failure.requestId, initial);
  assert.equal(box.current().task.failure.callbackImpossible, undefined);
  const receipt = await box.service.wait({ taskKeys: [taskKey], barrier: 'any', raw: true, timeoutSeconds: 2 }, parent, ownerId);
  const failed = receipt.events.filter(event => event.type === 'failed');
  assert.equal(failed.length, 1, JSON.stringify(receipt));
  assert.equal(failed[0].taskKey, taskKey);
  assert.match(JSON.stringify(failed[0]), /codex-turn-worker-lost/);
  await box.service.flushSettlements();
  await box.poll();
  assert.equal(box.current().task.reports.filter(report => report.failure).length, 1);
});

test('a committed Codex ask wins over an unrecoverable native readback', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  box.exit(initial, badTerminal);
  box.onNativeRead = () => {
    box.onNativeRead = undefined;
    assert.equal(box.ask(initial, 'Which output should I use?').accepted, true);
  };
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.callbacks.openQuestions(box.current()).unanswered, 1);
});

test('a committed Codex final survives unrecoverable native readback', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  box.exit(initial, badTerminal);
  box.onNativeRead = () => {
    box.onNativeRead = undefined;
    assert.equal(box.final(initial, 'final already committed').accepted, true);
  };
  await box.poll();
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.current().task.result.reply, 'final already committed');
});

test('a temporary Codex read error reconnects and leaves the same dispatch running', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  box.onNativeRead = () => { throw new SyntaxError('temporary partial state'); };
  await box.poll();
  assert.equal(box.current().state, 'reconnecting');
  assert.equal(box.current().task.failure, undefined);
  box.onNativeRead = undefined;
  const current = box.current();
  delete current.nextAttemptAt;
  assert.equal(box.callbacks.save(current), true);
  await box.poll();
  assert.equal(box.current().state, 'running');
  assert.equal(box.current().task.dispatches[0].requestId, initial);
  assert.deepEqual(box.starts, []);
});

test('cancellation committed during a Codex failure readback keeps its original terminal outcome', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  box.exit(initial, badTerminal);
  box.onNativeRead = () => {
    box.onNativeRead = undefined;
    assert.equal(box.callbacks.requestCancel(box.current()), true);
  };
  await box.poll();
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.current().task.state, 'cancelled');
});

test('the corrupt result for an expired Codex answer cannot fail the task', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  const current = box.current();
  Object.assign(current.task.dispatches[0], { kind: 'answer', state: 'unknown', accepted: false, expired: 'dispatch-expired' });
  assert.equal(box.callbacks.save(current), true);
  box.exit(initial, badTerminal);
  await box.poll();
  assert.equal(box.current().task.failure, undefined);
  assert.equal(box.current().task.dispatches[0].expired, 'dispatch-expired');
  assert.deepEqual(box.starts, []);
});

test('the old Codex failure cannot take over a newer active request', async t => {
  const box = await cliHandoff(t, 'codex-cli');
  box.exit(initial, badTerminal);
  box.onNativeRead = () => {
    box.onNativeRead = undefined;
    const current = box.current();
    current.task.dispatches.push({ requestId: next, state: 'running', accepted: true });
    assert.equal(box.callbacks.save(current), true);
  };
  await box.poll();
  assert.equal(box.current().task.dispatches.at(-1).requestId, next);
  assert.equal(box.current().task.failure, undefined);
});

async function answerSchedule(t, { oldTurn = false, occupied = false } = {}) {
  const epoch = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: epoch });
  const advance = ms => t.mock.timers.setTime(epoch + ms);
  const at = () => Date.now() - epoch;
  const box = await cliHandoff(t, 'codex-cli');
  const answerId = 'answer-queued';
  const { agentId, workspace } = box.record;
  const config = { maxGlobalRunning: 1, minFreePhysicalMemoryMB: 0 };
  const admission = { root: path.join(workspace, 'admission') };
  const hints = createWakeQueue();
  const capacityChecks = [];
  const worker = box.openService(config, { onWorkQueued: id => hints.queued(id),
    checkWorkerCapacity(workerConfig, options) {
      capacityChecks.push(at());
      return checkWorkerCapacity(workerConfig, { ...options, ...admission });
    } });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const held = occupied && withWorkerAdmission({ config, managedResources: true, directory: path.join(workspace, 'other-worker') },
    { workerAdmission: admission }, async () => { entered.resolve(); await release.promise; });
  const trace = {};
  const poll = worker.poll;
  const firstAttempts = [];
  let pendingPoll, lastSweepAt = -Infinity, version = worker.store.dataVersion();
  worker.poll = id => {
    if (worker.store.get(id)?.task?.answers?.some(answer => answer.answerId === answerId)) trace.t2 ??= at();
    return pendingPoll = poll(id);
  };
  const round = async ms => {
    advance(ms);
    const current = worker.store.dataVersion();
    if (current !== version) { version = current; hints.commit(); }
    const { only, taken, sweepDue } = planMonitorRound(hints, worker, lastSweepAt);
    const deferred = [];
    pendingPoll = undefined;
    await worker.monitorScan({ only, fresh: taken.names, sweep: sweepDue, force: taken.force, deferred });
    hints.defer(deferred);
    await pendingPoll;
    await yieldToIO();
    if (sweepDue) lastSweepAt = Date.now();
  };
  const exec = box.store.db.exec.bind(box.store.db);
  box.store.db.exec = sql => {
    const isAnswerCommit = sql === 'COMMIT' && new Error().stack.includes('saveAnswerWithTaskKey');
    const result = exec(sql);
    if (isAnswerCommit) trace.t1 = at();
    return result;
  };
  box.onNativeStart = (input, launch) => {
    firstAttempts.push(at());
    trace.t3Attempt ??= at();
    return withWorkerAdmission({ ...input, managedResources: true, config }, { workerAdmission: admission }, async () => {
      trace.t3Grant = at();
      if (oldTurn) advance(210000); // Simulated startup, the field trace has no confirmed start instant.
      trace.t4 = at();
      const started = launch();
      if (oldTurn) advance(212506);
      trace.t5 = at();
      box.acceptance(input.requestId, true, { executionStartedAt: new Date(epoch + trace.t4).toISOString(),
        messages: [{ type: 'assistant', text: 'fixture first frame', at: new Date().toISOString() }] });
      return started;
    });
  };
  try {
    if (held) {
      await Promise.race([entered.promise, held]);
      await assert.rejects(checkWorkerCapacity(config, admission), { code: 'worker-capacity', reason: 'slots' });
    }
    const asked = box.ask(initial, 'Which result should I use?');
    if (!oldTurn) box.exit(initial);
    version = worker.store.dataVersion();
    trace.t0 = at();
    const accepted = await box.service.answer({ name: box.record.name, message: 'Use the expected result.',
      questionId: `submission:${asked.submissionId}`, answerId }, parent);
    assert.equal(accepted.answerId, answerId, JSON.stringify(accepted));
    assert.equal(accepted.answered, true);
    assert.equal(trace.t1, 0);
    assert.deepEqual(box.starts, [], 'answer intake only commits the continuation');

    const wake = await waitForCommit({ timeoutMs: 1000, sliceMs: 1000, sleep: ms => advance(at() + ms),
      signalled: () => false, readVersion: () => worker.store.dataVersion(), version });
    assert.equal(wake.reason, 'commit', 'the different SQLite connection wakes the worker');
    await round(at());

    if (oldTurn) {
      await round(202000);
      assert.deepEqual(firstAttempts, [], 'the running CLI is neither restarted nor asked for a second slot');
      advance(202326);
      trace.oldExit = at();
      box.exit(initial);
      // Replay the observed report interval. It gives the first later admission
      // sample but no timestamps for the monitor rounds between exit and admission.
      await round(207127);
      assert.equal(trace.t3Attempt - trace.oldExit, 4801);
      assert.equal(trace.t5 - trace.t1, 212506);
    } else if (held) {
      for (let ms = 1500; ms <= 3000; ms += 500) await round(ms);
      assert.ok(capacityChecks.length, 'the worker rechecked the occupied slot');
      assert.equal(box.current().task.dispatches.at(-1).error.reason, 'slots');
      assert.deepEqual(box.starts, [], 'the answer did not displace the running worker');
      advance(3100);
      release.resolve();
      await held;
      trace.slotReleased = at();
      await checkWorkerCapacity(config, admission);
      for (let ms = 3500; ms <= 9000 && !box.starts.length; ms += 500) await round(ms);
      t.diagnostic(JSON.stringify({ trace, capacityChecks, attempts: firstAttempts }));
      assert.ok(trace.t4 - trace.slotReleased <= 2000, 'the answer must dispatch within two seconds of a free slot');
    } else {
      t.diagnostic(JSON.stringify(trace));
      assert.ok(trace.t4 - trace.t1 <= 2000, 'the answer must dispatch within two seconds with an empty slot');
    }
    await round(at() + 1000);
    assert.deepEqual(box.starts.map(({ requestId, resume }) => ({ requestId, resume })), [{ requestId: answerId, resume: true }]);
    assert.equal(box.current().task.dispatches.filter(dispatch => dispatch.requestId === answerId).length, 1);
    assert.equal(box.current().task.dispatches.at(-1).admittedAt, new Date(epoch + trace.t4).toISOString());
    if (oldTurn) t.diagnostic(JSON.stringify(trace));
  } finally {
    if (held) { release.resolve(); await held; }
    await worker.drainPolls();
    worker.close();
  }
}

test('the answer wait reproduces the 212.506s timeline without writing while the prior CLI runs', async t => {
  await answerSchedule(t, { oldTurn: true });
});

for (let repeat = 1; repeat <= 3; repeat++) {
  test(`an idle Codex answer dispatches once within two seconds (${repeat}/3)`, async t => {
    await answerSchedule(t);
  });
  test(`a waiting Codex answer dispatches once within two seconds after slot release (${repeat}/3)`, async t => {
    await answerSchedule(t, { occupied: true });
  });
}

const usage = (inputTokens, outputTokens, cachedTokens, totalTokens, durationSec) =>
  ({ inputTokens, outputTokens, cachedTokens, totalTokens, durationSec });

test('the Agy monitor uses recomputed usage across tasks without readding the legacy roster cache', async t => {
  const box = await cliHandoff(t, 'agy-cli');
  const { agentId, ownerId, sessionId, task: { taskId } } = box.record;
  const legacy = box.current();
  legacy.usage = legacy.historicalUsage = legacy.task.usage = usage(700, 300, 100, 1000, 500);
  assert.equal(box.callbacks.save(legacy), true);
  box.callbacks.saveTaskKey(ownerId, agentId, initial, taskId);

  const sample = (newConversation, counters, executionStartedAt, executionEndedAt) => ({
    conversationId: sessionId, newConversation, counters, executionStartedAt, executionEndedAt, durationSource: 'result',
  });
  box.acceptance(initial, true, { usageSample: sample(true, usage(70, 30, 5, 100),
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:12.000Z') });
  await box.poll();
  const first = box.current();
  assert.deepEqual(first.task.usage, usage(70, 30, 5, 100, 12));
  assert.deepEqual(first.usage, first.task.usage);
  assert.deepEqual(first.task.usageDetails.unknownRequests, {});

  assert.equal(box.final(initial, 'first task completed').accepted, true);
  box.exit(initial);
  await box.poll();
  const key = box.callbacks.taskKeyForRequest(ownerId, initial, agentId);
  await box.service.wait({ taskKeys: [key], raw: true, timeoutSeconds: 2 }, parent, ownerId);
  await box.service.flushSettlements();
  assert.equal(box.current().state, 'idle');
  const second = await box.service.send({ name: box.record.name, message: 'second task' }, parent);
  assert.equal(second.queued, true);
  assert.equal(box.current().historicalUsage, undefined, 'new task intake does not rebuild the cumulative cache');
  await box.poll();
  const empty = box.current();
  assert.equal(empty.task.usage, undefined, 'the new task has no usage evidence yet');
  assert.deepEqual(empty.usage, first.usage, 'known member usage still includes the previous task');
  assert.equal(empty.task.usageDetails.unknownRequests.totalTokens, 1);

  box.acceptance(second.requestId, true, { usageSample: sample(false, { inputTokens: 110, totalTokens: 160 },
    '2026-01-01T00:05:12.000Z', '2026-01-01T00:05:21.000Z') });
  await box.poll();
  const settled = box.current();
  assert.deepEqual(settled.task.usage, usage(40, 0, 0, 60, 9));
  assert.deepEqual(settled.usage, usage(110, 30, 5, 160, 21));
  assert.deepEqual(settled.task.usageDetails, { source: 'agy-cli', tokenUnit: 'tokens', durationUnit: 'seconds',
    durationSources: ['result'], unknownRequests: { outputTokens: 1, cachedTokens: 1 } });
  await box.restart();
  await box.poll();
  await box.poll();
  assert.deepEqual(box.current().usage, settled.usage);
  assert.deepEqual(box.current().task.usage, settled.task.usage);
  assert.deepEqual(box.current().task.usageDetails, settled.task.usageDetails);
});

test('the Agy monitor clears legacy numbers when a request has no verifiable usage', async t => {
  const box = await cliHandoff(t, 'agy-cli');
  const legacy = box.current();
  legacy.historicalUsage = legacy.usage = legacy.task.usage = usage(70, 30, 5, 100, 12);
  legacy.task.usageDetails = { source: 'legacy', unknownRequests: {} };
  assert.equal(box.callbacks.save(legacy), true);
  box.acceptance(initial, true, { usageSample: { conversationId: legacy.sessionId, newConversation: false,
    counters: { inputTokens: 700, totalTokens: 1000 } } });
  await box.poll();
  const observed = box.current();
  assert.equal(observed.usage, undefined);
  assert.equal(observed.task.usage, undefined);
  assert.deepEqual(observed.task.usageDetails, { source: 'agy-cli', tokenUnit: 'tokens', durationUnit: 'seconds',
    durationSources: [], unknownRequests: { inputTokens: 1, outputTokens: 1, cachedTokens: 1, totalTokens: 1, durationSec: 1 } });
  await box.restart();
  await box.poll();
  assert.equal(box.current().usage, undefined);
  assert.deepEqual(box.current().task.usageDetails, observed.task.usageDetails);
});
