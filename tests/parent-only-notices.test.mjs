import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { RosterStore, submissionRef } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { managedReader } from '../src/scoped-projections.mjs';

const exec = promisify(execFile);

/**
 * The root Claude session's inbox: it records every cross-session notice and confirms
 * each one at once, the way a live session that accepted the write would.
 */
function claudeSession(beforeSend) {
  const sent = [];
  const accepted = new Set();
  return {
    sent,
    inbox: {
      async send(_binding, text, { requestId }) {
        await beforeSend?.();
        sent.push({ requestId, text });
        accepted.add(requestId);
        return { status: 'written' };
      },
      async readEvents() {
        return { deliveries: [...accepted].map((requestId, seq) => ({ requestId, stage: 'accepted', seq })),
          events: [], taskNotifications: [], badLines: 0, offset: 0, size: 0, hasMore: false };
      },
      async discover() { return { available: true, sessions: [] }; },
      async bind() { throw new Error('the saved binding is reused'); },
    },
  };
}

/** Headless codex-cli members that never start a model: only the adapter contract runs. */
function codexCli() {
  const running = new Map();
  const dispatched = new Map();
  const rejections = new Map();
  const adapter = (record, deps) => {
    const load = deps.load ?? (() => record);
    const state = () => ({ requests: {}, answered: [], ...(deps.readNativeState?.() ?? {}) });
    const submissions = async native => {
      const taskId = load().task?.taskId;
      const { questions = [], reports = [] } = await deps.readParentSubmissions();
      return {
        questions: questions.filter(item => item.taskId === taskId)
          .map(item => native.answered.includes(item.id) ? { ...item, state: 'answered' } : item),
        reports: reports.filter(item => item.taskId === taskId),
      };
    };
    return {
      target: 'codex-cli',
      labels: { host: 'Codex CLI', bridge: 'Test Codex CLI' },
      requiredMethods: BACKEND_METHODS,
      async probe() { return { identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }; },
      async create() { deps.writeNativeState(state()); return { sessionId: load().sessionId, modelRequestsStarted: 0 }; },
      async beginTask() { return { treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }; },
      async observe() {
        const current = load();
        const busy = running.get(current.agentId) === true;
        return { sessionId: current.sessionId, taskId: current.task?.taskId, running: busy, throughSeq: 0,
          currentModel: { provider: 'openai', model: 'gpt-test' }, modelSelectionObserved: false, changes: [],
          coverage: { source: 'codex-cli', complete: false, note: 'test' }, ...(await submissions(state())),
          tree: { settled: !busy, running: busy, nodes: [{ sessionId: current.sessionId, parentSessionId: null,
            name: current.name, status: busy ? 'running' : 'idle', activity: busy ? 'running' : 'idle', changes: [], coverage: 'test' }] } };
      },
      async history() { return { messages: [], hasMore: false }; },
      async answer({ answerId, message }) {
        const native = state();
        const pending = (await submissions(native)).questions.filter(item => item.state === 'pending');
        if (!pending.length) throw Object.assign(new Error('No pending question'), { code: 'question-not-pending' });
        native.answered.push(...pending.map(item => item.id));
        deps.writeNativeState(native);
        return { consumedQuestionIds: pending.map(item => item.id), continuation: `Parent answer:\n${message}` };
      },
      async deliver({ requestId }) {
        const current = load();
        const rejection = rejections.get(current.agentId);
        if (rejection) throw Object.assign(new Error('The route is unavailable.'), {
          code: 'proxy-unavailable', terminal: true, ...(rejection === 'blocked' ? { notSent: true } : {}),
        });
        const native = state();
        native.requests[requestId] = { status: 'accepted', taskId: current.task?.taskId, afterSeq: 0 };
        deps.writeNativeState(native);
        dispatched.set(current.agentId, { taskId: current.task?.taskId, requestId });
        running.set(current.agentId, true);
        return { accepted: true, status: 'accepted', afterSeq: 0, actualModel: 'gpt-test' };
      },
      async receipt({ requestId }) {
        const request = state().requests[requestId];
        return request ? { status: request.status, afterSeq: 0, result: { accepted: true, requestId } } : undefined;
      },
      async turn() {
        return running.get(load().agentId) ? { state: 'running', correlation: 'request-id' }
          : { state: 'ended', correlation: 'request-id', completionReason: { kind: 'completed' }, endSeq: 1 };
      },
      async models() {
        return { default: { provider: 'openai', model: 'gpt-test' }, routableProviders: ['openai'],
          groups: [{ id: 'openai', provider: 'openai', models: [{ id: 'gpt-test', reasoningEfforts: ['low', 'high'] }] }] };
      },
      async model() { return { provider: 'openai', model: 'gpt-test' }; },
      async selectModel() { throw Object.assign(new Error('unsupported'), { code: 'model-selection-unsupported' }); },
      async cancel() { running.set(load().agentId, false); return { cancelRequested: true }; },
      async destroy() { running.set(load().agentId, false); return { destroyed: true, nativeSessionRetained: false }; },
      async cursor() { return { throughSeq: 0 }; },
    };
  };
  return { adapter, running, dispatched, rejections };
}

/** A desktop session → codex-cli lead → codex-cli members, sharing one file roster. */
async function team(t, { source = 'claude-desktop', beforeSend, withLead = true, leadName = '\u7ec4\u957f' } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-parent-notices-'));
  const config = { workspace: dir, stateDirectory: path.join(dir, 'state'), configFile: path.join(dir, 'config.json'),
    idleSessionCleanup: false, antigravityColdStartMonitor: false };
  const store = new RosterStore(path.join(config.stateDirectory, 'roster.sqlite'));
  const session = claudeSession(beforeSend);
  const cli = codexCli();
  const reminders = [];
  const service = createScopedAgents(config, { store, claudeInbox: session.inbox, backendAdapters: { 'codex-cli': cli.adapter },
    startSharedMonitor: async () => true, checkWorkerCapacity: async () => {}, removeTree: async () => {},
    notifyDesktop: notice => { reminders.push(notice); } });
  const sessionId = randomUUID();
  const rootOwnerId = ownerIdForSource(source, sessionId);
  const identity = source === 'antigravity' ? { conversationId: sessionId } : { nativeSessionId: sessionId };
  store.saveOwner({ ownerId: rootOwnerId, source, ...identity, workspace: dir, createdAt: new Date().toISOString(),
    ...(source !== 'antigravity' ? { hostSessionId: sessionId,
    binding: { pid: process.pid, sessionId, socketPath: `\\\\.\\pipe\\futureaide-test-${sessionId}`,
      recordFile: path.join(dir, 'session.json'), transcriptFile: path.join(dir, 'session.jsonl') } } : {}) });
  const root = { contract: '2.6', [TRUSTED_CALLER]: { source, ...identity, workspace: dir } };
  t.after(async () => {
    await service.flushSettlements();
    service.close();
    try { store.close(); } catch { /* the service may already have closed it */ }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });

  const named = name => store.list().find(record => record.name === name);
  /** The trusted context a member's own MCP connection gets for its active dispatch. */
  const managed = name => {
    const record = named(name);
    return { contract: '2.6', [TRUSTED_CALLER]: verifyManagedCaller(store, { agentId: record.agentId,
      ownerId: record.ownerId, taskId: record.task.taskId, requestId: record.task.dispatches.at(-1).requestId,
      target: record.target, workspace: record.rootWorkspace ?? record.workspace, role: record.role }) };
  };
  /** One ask_parent / report_parent call arriving over the member's callback bridge. */
  const submit = (name, input) => {
    const record = named(name);
    const { taskId, requestId } = cli.dispatched.get(record.agentId);
    return store.submitParentMessage(record.agentId, input, { taskId, requestId, target: 'codex-cli' });
  };
  const callback = async (name, input) => {
    const receipt = submit(name, input);
    await service.handleCliSubmission({ agentId: named(name).agentId });
    return receipt;
  };
  /** The monitor's own rounds for one member. */
  const settle = async (name, rounds = 3) => {
    for (let round = 0; round < rounds; round++) {
      const record = named(name);
      if (!record) return;
      await service.poll(record.agentId);
    }
  };
  const row = (name, submissionId, taskId) => {
    const record = named(name);
    return store.submissionsInOrder(record.agentId, taskId ?? record.task.taskId).find(item => item.id === submissionId);
  };
  /** How the root's `fac-wait -c <session>` waits: its own pull owner, no member selected. */
  const rootWait = (options = {}) => service.wait({ timeoutSeconds: 0, allowExtendedTimeout: true, barrier: 'all', ...options },
    root, rootOwnerId);
  const noticesAbout = name => session.sent.filter(item => item.text.includes(`「${name}」`));

  const addLead = async () => {
    const lead = await service.run({ name: leadName, role_tier: 'lead', target: 'codex-cli', lifetime: 'persistent',
      message: '统筹三层树' }, root);
    await service.poll(named(leadName).agentId);
    return lead;
  };
  const lead = withLead ? await addLead() : undefined;
  return { dir, config, store, service, session, cli, root, rootOwnerId, sessionId, lead, addLead, named, managed, callback, settle,
    row, rootWait, noticesAbout, submit, reminders };
}

async function builder(f, name = '\u540e\u7aef1', caller = f.managed('组长'), lifetime = 'persistent') {
  const result = await f.service.run({ name, target: 'codex-cli', lifetime, message: '实现接口' }, caller);
  await f.service.poll(f.named(name).agentId);
  return result;
}

async function until(condition, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition());
}

function changeMember(f, name, edit) {
  const record = f.named(name);
  edit(record);
  assert.ok(f.store.save(record));
  return record;
}

function failMember(f, name) {
  return changeMember(f, name, record => {
    record.state = record.task.state = 'failed';
    record.task.dispatches.at(-1).state = 'failed';
    f.cli.running.set(record.agentId, false);
  });
}

function beforeWrite(t, f, edit, ready = () => true) {
  const exec = f.store.db.exec.bind(f.store.db);
  let ran = false;
  t.mock.method(f.store.db, 'exec', sql => {
    if (sql === 'BEGIN IMMEDIATE' && !ran && ready()) {
      ran = true;
      const peer = new RosterStore(f.store.location);
      try { edit(peer); } finally { peer.close(); }
    }
    return exec(sql);
  });
  return () => assert.equal(ran, true, 'the peer changed the roster before the write lock');
}

function reparentAtWrite(t, f) {
  const childId = f.named('\u540e\u7aef1').agentId;
  const leadId = f.named('组长').agentId;
  return beforeWrite(t, f, peer => {
    const child = peer.get(childId);
    child.parentAgentId = leadId;
    assert.ok(peer.save(child));
  });
}

test('reserving a notice preserves a reparent committed by the other roster connection', async t => {
  const f = await team(t);
  await builder(f, '\u540e\u7aef1', f.root);
  const child = f.named('\u540e\u7aef1');
  const parent = f.named('组长');
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '由新上级确认。' });
  let checkedRoute = false;
  const waitHeld = f.store.waitHeld.bind(f.store);
  t.mock.method(f.store, 'waitHeld', (agentId, ...args) => {
    if (agentId === child.agentId) checkedRoute = true;
    return waitHeld(agentId, ...args);
  });
  const changed = beforeWrite(t, f, peer => {
    assert.equal(peer.reparentAgent(child.agentId, parent.agentId).parentAgentId, parent.agentId);
  }, () => checkedRoute);
  await f.service.handleCliSubmission({ agentId: child.agentId });
  changed();
  const parentAfterReservation = f.named('\u540e\u7aef1').parentAgentId;
  await f.settle('\u540e\u7aef1');
  const picked = await f.service.wait({ timeoutSeconds: 0 }, f.managed('组长'));
  assert.equal(parentAfterReservation, parent.agentId);
  assert.equal(f.named('\u540e\u7aef1').parentAgentId, parent.agentId);
  assert.equal(f.noticesAbout('\u540e\u7aef1').length, 0);
  assert.equal(picked.events.find(event => event.type === 'question')?.message, '由新上级确认。');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered');
});

test('a naked wait keeps an active original round pending after it changes readers', async t => {
  const f = await team(t, { withLead: false });
  await builder(f, '\u540e\u7aef1', f.root);
  const child = f.named('\u540e\u7aef1');
  const waiting = f.rootWait({ timeoutSeconds: 2 });
  await until(() => f.store.waitHeld(child.agentId, child.task.taskId));
  const lead = await f.addLead();
  const peer = new RosterStore(f.store.location);
  try {
    const moved = peer.reparentAgent(child.agentId, f.named(lead.name).agentId);
    assert.equal(moved.task.taskId, child.task.taskId);
  } finally { peer.close(); }
  f.service.notifyWait();
  const view = await waiting;
  assert.equal(f.named('\u540e\u7aef1').task.state, 'running');
  assert.deepEqual(view.events, []);
  assert.deepEqual(view.items.map(item => item.name), [lead.name]);
  assert.equal(view.timedOut, true);
  assert.equal(view.reason, 'timeout');
});

test('a once member’s pushed final is omitted from the same wait after archival', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await team(t, { beforeSend: () => { entered.resolve(); return release.promise; } });
  const once = await f.service.run({ name: '一次成员', target: 'codex-cli', lifetime: 'once', message: '交付后归档' }, f.root);
  const member = f.named('一次成员');
  await f.service.poll(member.agentId);
  f.cli.running.set(member.agentId, false);
  const final = f.submit('一次成员', { kind: 'report', final: true, message: '归档正文。' });
  const sending = f.settle('一次成员', 5);
  try {
    await Promise.race([entered.promise, sending.then(() => assert.fail('Final push did not start.'))]);
    assert.equal(f.row('一次成员', final.submissionId).delivery.state, 'sending');
    const waiting = f.rootWait({ taskKeys: [once.taskKey], timeoutSeconds: 1.5 });
    await until(() => f.store.waitHeld(member.agentId, member.task.taskId));
    release.resolve();
    await sending;
    await f.settle('一次成员', 4);
    await f.service.flushSettlements();
    assert.equal(f.store.get(member.agentId), undefined);
    const { receipt } = f.store.resolveTaskKey(f.rootOwnerId, once.taskKey);
    assert.equal(receipt.finalSubmissionId, final.submissionId);
    assert.equal(f.noticesAbout('一次成员').length, 1);
    assert.deepEqual((await waiting).events, []);
    const fresh = await f.rootWait({ taskKeys: [once.taskKey] });
    assert.equal(fresh.events.find(event => event.type === 'delivered')?.submissionId, final.submissionId);
    assert.equal(fresh.events.find(event => event.type === 'delivered')?.message, '归档正文。');
  } finally {
    release.resolve();
    await sending;
  }
});

test('a managed wait leaves failed and cancelled questions for one session push', async t => {
  const outcomes = [];
  for (const [state, raw, changesAtClaim] of [['failed', true, false], ['cancelled', true, false], ['failed', false, true]]) {
    const f = await team(t);
    const member = await builder(f);
    const childId = f.named('\u540e\u7aef1').agentId;
    const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '轮次终结后送给会话。' });
    const endRound = store => {
      const record = store.get(childId);
      record.state = record.task.state = state;
      record.task.dispatches.at(-1).state = state;
      f.cli.running.set(childId, false);
      assert.ok(store.save(record));
    };
    const changed = changesAtClaim ? beforeWrite(t, f, endRound) : undefined;
    if (!changed) endRound(f.store);
    const view = await f.service.wait({ taskKeys: [member.taskKey], timeoutSeconds: 0, raw }, f.managed('组长'));
    changed?.();
    const beforePush = f.row('\u540e\u7aef1', question.submissionId).delivery.state;
    await f.settle('\u540e\u7aef1', 4);
    outcomes.push({ beforePush, questions: view.events.filter(event => event.type === 'question').length,
      pushes: f.noticesAbout('\u540e\u7aef1').filter(notice => notice.text.includes('旧轮次提问')).length,
      afterPush: f.row('\u540e\u7aef1', question.submissionId).delivery.state });
  }
  assert.deepEqual(outcomes, Array.from({ length: 3 }, () => ({
    beforePush: 'pending', questions: 0, pushes: 1, afterPush: 'delivered',
  })));
});

test('an Antigravity session claims a question left by its failed direct member', async t => {
  const f = await team(t, { source: 'antigravity', withLead: false });
  const member = await builder(f, '\u540e\u7aef1', f.root);
  const message = '轮次失败前留下的问题。';
  const ask = await f.callback('\u540e\u7aef1', { kind: 'ask', message });
  failMember(f, '\u540e\u7aef1');
  await f.settle('\u540e\u7aef1');
  assert.equal(f.row('\u540e\u7aef1', ask.submissionId).delivery.state, 'pull_ready');

  const view = await f.rootWait({ taskKeys: [member.taskKey], raw: true });
  assert.deepEqual(view.events.filter(event => event.type === 'question').map(event => event.message), [message]);
  assert.equal(f.row('\u540e\u7aef1', ask.submissionId).delivery.state, 'delivered');
  assert.deepEqual(f.noticesAbout('\u540e\u7aef1'), []);
});

test('a raw input-boundary key leaves its new final available for a session push', async t => {
  const f = await team(t);
  const otherKey = await builder(f, '\u540e\u7aef1', f.root);
  const other = f.named('\u540e\u7aef1');
  const lead = f.named('组长');
  const older = await f.callback('组长', { kind: 'report', message: '输入边界之前的报告。' });
  await f.settle('组长');
  const appendKey = f.store.saveTaskKey(lead.ownerId, lead.agentId, randomUUID(), lead.task.taskId,
    { wakeTaskId: lead.task.taskId });
  assert.ok(f.store.resolveTaskKey(lead.ownerId, appendKey).baseline.wake);
  const waiting = f.rootWait({ taskKeys: [appendKey, otherKey.taskKey], raw: true, timeoutSeconds: 0.6 });
  await until(() => f.store.waitHeld(other.agentId, other.task.taskId));
  const heldAtBoundary = f.store.waitHeld(lead.agentId, lead.task.taskId);
  f.cli.running.set(lead.agentId, false);
  const final = f.submit('组长', { kind: 'report', final: true, message: '输入边界之后的终报。' });
  await f.settle('组长', 4);
  const delivery = f.row('组长', final.submissionId).delivery.state;
  const view = await waiting;
  assert.equal(heldAtBoundary, false);
  assert.equal(delivery, 'delivered');
  assert.equal(f.noticesAbout('组长').filter(notice => notice.text.includes('输入边界之后的终报')).length, 1);
  assert.ok(!view.events.some(event => event.id.includes(older.submissionId)));
});

test('a naked wait recomputes its barrier when a question changes readers at claim time', async t => {
  const f = await team(t, { source: 'antigravity' });
  await builder(f, '\u540e\u7aef1', f.root);
  f.submit('\u540e\u7aef1', { kind: 'ask', message: '现在由直属上级确认。' });
  const changed = reparentAtWrite(t, f);
  const waited = await f.rootWait({ timeoutSeconds: 0.35 });
  changed();
  assert.deepEqual(waited.events, []);
  assert.equal(waited.items.some(item => item.name === '\u540e\u7aef1'), false);
  assert.equal(waited.timedOut, true);
  assert.equal(waited.reason, 'timeout');
});

test('a claim-time reader change removes all aliases of the same task snapshot', async t => {
  const f = await team(t, { source: 'antigravity' });
  const child = await builder(f, '\u540e\u7aef1', f.root);
  const message = '两个任务键对应同一个问题。';
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message });
  const record = changeMember(f, '\u540e\u7aef1', record => {
    record.observation = { ...record.observation, questions: [
      { id: submissionRef(question.submissionId), state: 'pending', message },
    ] };
  });
  const alias = f.store.saveTaskKey(record.ownerId, record.agentId, randomUUID(), record.task.taskId);
  const changed = reparentAtWrite(t, f);
  const waited = await f.rootWait({ taskKeys: [child.taskKey, alias] });
  changed();
  assert.deepEqual(waited.events, []);
  assert.deepEqual(waited.items, []);
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pending');
});

test('a task-key wait does not echo a final read back during that wait', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await team(t, { beforeSend: () => { entered.resolve(); return release.promise; } });
  const lead = f.named('组长');
  f.cli.running.set(lead.agentId, false);
  const final = f.submit('组长', { kind: 'report', final: true, message: '最终交付。' });
  const sending = f.settle('组长');
  try {
    await Promise.race([entered.promise, sending.then(() => assert.fail('Final push did not start.'))]);
    const waiting = f.rootWait({ taskKeys: [f.lead.taskKey], timeoutSeconds: 0.5 });
    await until(() => f.store.waitHeld(lead.agentId, lead.task.taskId));
    release.resolve();
    await sending;
    await f.settle('组长');
    assert.equal(f.row('组长', final.submissionId).delivery.state, 'delivered');
    assert.equal(f.noticesAbout('组长').length, 1);
    assert.deepEqual((await waiting).events.filter(event => event.type === 'final'), []);
  } finally {
    release.resolve();
    await sending;
  }
});

test('a restored managed reader does not echo a question pushed during its wait', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await team(t, { beforeSend: () => { entered.resolve(); return release.promise; } });
  await builder(f);
  changeMember(f, '组长', record => { record.task.dispatches.at(-1).state = 'completed'; });
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '根会话已收到的问题。' });
  const sending = f.service.handleCliSubmission({ agentId: f.named('\u540e\u7aef1').agentId });
  try {
    await Promise.race([entered.promise, sending.then(() => assert.fail('Question push did not start.'))]);
    changeMember(f, '组长', record => { record.task.dispatches.at(-1).state = 'running'; });
    const waiting = f.service.wait({ timeoutSeconds: 0.5 }, f.managed('组长'));
    await new Promise(resolve => setTimeout(resolve, 30));
    release.resolve();
    await sending;
    await f.settle('\u540e\u7aef1');
    assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered');
    assert.equal(f.noticesAbout('\u540e\u7aef1').length, 1);
    const view = await waiting;
    assert.deepEqual(view.events, []);
    assert.deepEqual(view.items.flatMap(item => item.questions), []);
    const fresh = await f.service.wait({ timeoutSeconds: 0 }, f.managed('组长'));
    assert.equal(fresh.events.find(event => event.type === 'question')?.message, '根会话已收到的问题。');
  } finally {
    release.resolve();
    await sending;
  }
});

test('the claim lock checks an unknown task mirror even with a nonempty pending row', async t => {
  const f = await team(t, { source: 'antigravity' });
  const lead = f.named('组长');
  const question = f.submit('组长', { kind: 'ask', message: '在途回执。' });
  const row = f.row('组长', question.submissionId);
  assert.ok(f.store.saveSubmissionDelivery(row.id, { ...row.delivery, state: 'pending' }, { expected: row.deliveryVersion }));
  const changed = beforeWrite(t, f, peer => {
    const record = peer.get(lead.agentId);
    record.task.questionNotices = { [submissionRef(row.id)]: { ...row.delivery, state: 'unknown' } };
    assert.ok(peer.save(record));
  });
  const view = await f.rootWait({ taskKeys: [f.lead.taskKey] });
  changed();
  assert.deepEqual(view.events, []);
  assert.equal(f.row('组长', row.id).delivery.state, 'pending');
});

test('the claim lock excludes a current push timestamp before its receipt is visible', async t => {
  const f = await team(t, { source: 'antigravity' });
  const question = f.submit('组长', { kind: 'ask', message: '本次等待期间尝试推送。' });
  const row = f.row('组长', question.submissionId);
  const changed = beforeWrite(t, f, peer => {
    assert.ok(peer.saveSubmissionDelivery(row.id, { ...row.delivery, state: 'pending',
      attemptedAt: new Date(Date.now() + 1).toISOString() }, { expected: row.deliveryVersion }));
  });
  const view = await f.rootWait({ taskKeys: [f.lead.taskKey] });
  changed();
  assert.deepEqual(view.events, []);
  assert.equal(f.row('组长', row.id).delivery.state, 'pending');
});

test('the monitor reserves sending only after checking the parent dispatch under its write lock', async t => {
  const f = await team(t);
  await builder(f);
  const child = f.named('\u540e\u7aef1');
  const lead = changeMember(f, '组长', record => { record.task.dispatches.at(-1).state = 'completed'; });
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '派发恢复后由直属上级读取。' });
  let routing = false;
  const waitHeld = f.store.waitHeld.bind(f.store);
  t.mock.method(f.store, 'waitHeld', (agentId, ...args) => {
    if (agentId === child.agentId) routing = true;
    return waitHeld(agentId, ...args);
  });
  const changed = beforeWrite(t, f, peer => {
    const record = peer.get(lead.agentId);
    record.task.dispatches.push({ kind: 'task', requestId: randomUUID(), state: 'running', accepted: true });
    assert.ok(peer.save(record));
  }, () => routing);
  await f.service.handleCliSubmission({ agentId: child.agentId });
  await f.settle('\u540e\u7aef1');
  changed();
  assert.deepEqual(f.noticesAbout('\u540e\u7aef1'), []);
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pull_ready');
});

test('a legacy ENOENT notice is rerouted after its unwritten status is recovered', async t => {
  const f = await team(t);
  await builder(f);
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '旧发送在写入前失败。' });
  const row = f.row('\u540e\u7aef1', question.submissionId);
  assert.ok(f.store.saveSubmissionDelivery(row.id, { ...row.delivery, state: 'unknown',
    attemptedAt: new Date(Date.now() - 1000).toISOString(), error: { code: 'ENOENT' } }, { expected: row.deliveryVersion }));
  await f.settle('\u540e\u7aef1');
  assert.deepEqual(f.noticesAbout('\u540e\u7aef1'), []);
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pull_ready');
});

test('a cross-owner child remains visible to its team and claimable by its actual owner', async t => {
  const f = await team(t, { source: 'antigravity' });
  const child = await builder(f);
  const conversationId = randomUUID();
  const ownerId = ownerIdForSource('antigravity', conversationId);
  const caller = { source: 'antigravity', conversationId, workspace: f.dir };
  f.store.saveOwner({ ...caller, ownerId });
  f.store.transferAgentsToOwner([f.named('\u540e\u7aef1').agentId], ownerId);
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '实际所属会话签收。' });
  const projected = await f.rootWait({ taskKeys: [child.taskKey] });
  assert.ok(projected.events.some(event => event.type === 'question' && event.message === '实际所属会话签收。'));
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pending');
  const claimed = await f.service.wait({ taskKeys: [child.taskKey], timeoutSeconds: 0 },
    { contract: '2.6', [TRUSTED_CALLER]: caller }, ownerId);
  assert.ok(claimed.events.some(event => event.type === 'question'));
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered');
});

for (const moved of ['owner', 'task']) {
  test('a changed ' + moved + ' under the claim lock keeps the retryable delivery fence', async t => {
    const f = await team(t, { source: 'antigravity' });
    const lead = f.named('组长');
    f.submit('组长', { kind: 'ask', message: '签收期间发生变更。' });
    const changed = beforeWrite(t, f, peer => {
      if (moved === 'owner') {
        const conversationId = randomUUID();
        const ownerId = ownerIdForSource('antigravity', conversationId);
        peer.saveOwner({ ownerId, source: 'antigravity', conversationId, workspace: f.dir });
        peer.transferAgentsToOwner([lead.agentId], ownerId);
      } else {
        const record = peer.get(lead.agentId);
        record.task.taskId = randomUUID();
        assert.ok(peer.save(record));
      }
    });
    await assert.rejects(f.rootWait({ taskKeys: [f.lead.taskKey] }), { code: 'submission-delivery-changed', retryable: true });
    changed();
  });
}

test('a queued question escalates to the session when its own round fails', async t => {
  const f = await team(t);
  await builder(f);
  const question = await f.callback('\u540e\u7aef1', { kind: 'ask', message: '旧轮次也保留原问题。' });
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pull_ready');
  failMember(f, '\u540e\u7aef1');
  await f.settle('\u540e\u7aef1');
  assert.ok(f.noticesAbout('\u540e\u7aef1').some(item => item.text.includes('旧轮次提问')));
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered');
});

test('a session wait leaves in-flight pushes to read-back and a fresh wait sees the unanswered question', async t => {
  const sending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await team(t, { beforeSend: () => { sending.resolve(); return release.promise; } });
  const lead = f.named('组长');
  const question = f.submit('组长', { kind: 'ask', message: '选择哪个接口？' });
  const pushing = f.service.handleCliSubmission({ agentId: lead.agentId });
  try {
    await sending.promise;
    const whileSending = await f.rootWait();
    assert.deepEqual(whileSending.events, []);
    assert.equal(f.row('组长', question.submissionId).delivery.state, 'sending');

    const waiting = f.rootWait({ timeoutSeconds: 0.4 });
    await until(() => f.store.waitHeld(lead.agentId, lead.task.taskId));
    release.resolve();
    await pushing;
    assert.equal(f.row('组长', question.submissionId).delivery.state, 'unknown');
    const legacy = await f.rootWait({ taskKeys: [f.lead.taskKey], raw: true });
    assert.deepEqual(legacy.events, []);
    assert.equal(f.row('组长', question.submissionId).delivery.state, 'unknown');

    await f.settle('组长');
    assert.equal(f.row('组长', question.submissionId).delivery.state, 'delivered');
    const original = await waiting;
    assert.deepEqual(original.events, []);
    assert.deepEqual(original.items.flatMap(item => item.questions ?? []), []);
    const fresh = await f.rootWait();
    assert.deepEqual(fresh.events.map(item => item.message), ['选择哪个接口？']);
    assert.equal(f.session.sent.length, 1);
  } finally {
    release.resolve();
    await pushing;
  }
});


function completeDispatch(f, name = 'lead') {
  f.cli.running.set(f.named(name).agentId, false);
  return changeMember(f, name, record => {
    Object.assign(record.task.dispatches.at(-1), { state: 'completed', endSeq: 1 });
    record.observation = { ...record.observation, taskId: record.task.taskId, running: false };
  });
}

test('a parent paused for an answer remains the reader before and after its state is refreshed', async t => {
  const f = await team(t, { leadName: 'lead' });
  const names = ['worker', 'questioner', 'failed-worker', 'once-worker'];
  for (const name of names) await builder(f, name, f.managed('lead'), name === 'once-worker' ? 'once' : 'persistent');

  f.cli.running.set(f.named('worker').agentId, false);
  const final = await f.callback('worker', { kind: 'report', final: true, message: 'Implementation complete.' });
  const question = await f.callback('questioner', { kind: 'ask', message: 'Which format?' });
  f.cli.running.set(f.named('failed-worker').agentId, false);
  f.cli.running.set(f.named('once-worker').agentId, false);
  const once = await f.callback('once-worker', { kind: 'report', final: true, message: 'One-shot task complete.' });
  for (const name of names) await f.settle(name);

  function assertParentOnly() {
    const notices = [
      f.row('worker', final.submissionId).delivery,
      f.row('questioner', question.submissionId).delivery,
      f.named('failed-worker').task.reports.find(report => report.failure).delivery,
      f.row('once-worker', once.submissionId).delivery,
    ];
    for (const notice of notices) {
      assert.equal(notice.state, 'pull_ready');
      assert.equal(notice.error, undefined);
      assert.equal(notice.callbackMissingSince, undefined);
    }
    for (const name of names) assert.deepEqual(f.noticesAbout(name), []);
    assert.deepEqual(f.reminders, []);
  }
  assertParentOnly();

  const ask = f.submit('lead', { kind: 'ask', message: 'May I proceed?' });
  const lead = completeDispatch(f);
  assert.equal(lead.state, 'running', 'the parent poll has not seen the question yet');
  for (const name of names) await f.settle(name);
  assertParentOnly();

  await f.settle('lead', 1);
  assert.equal(f.named('lead').state, 'awaiting_input');
  for (const name of names) await f.settle(name);
  const root = await f.rootWait();
  assert.deepEqual([...root.events, ...root.items].filter(item => names.includes(item.name)), []);
  assertParentOnly();

  const answer = await f.service.answer({ name: 'lead', questionId: submissionRef(ask.submissionId), message: 'Proceed.' }, f.root);
  assert.equal(answer.answered, true);
  await f.settle('lead');
  assert.equal(f.named('lead').task.taskId, lead.task.taskId);
  assert.equal(f.named('lead').state, 'running');
  const picked = await f.service.wait({ timeoutSeconds: 0, barrier: 'all' }, f.managed('lead'));
  assert.ok(picked.events.some(event => event.name === 'worker'
    && event.type === 'final' && event.message === 'Implementation complete.'));
  assert.ok(picked.events.some(event => event.name === 'once-worker'
    && event.type === 'final' && event.message === 'One-shot task complete.'));
  await f.service.flushSettlements();
  assert.equal(f.row('worker', final.submissionId).delivery.state, 'delivered');
  assert.equal(f.named('worker').state, 'idle');
  assert.equal(f.named('once-worker'), undefined);
  for (const name of names) assert.deepEqual(f.noticesAbout(name), []);
  assert.deepEqual(f.reminders, []);
});

test('one monitor sweep restores unwritten reports, failures and consumed questions despite callback backoff', async t => {
  const f = await team(t, { leadName: 'lead' });
  const names = ['worker', 'failed-worker', 'questioner'];
  for (const name of names) await builder(f, name, f.managed('lead'));
  f.submit('lead', { kind: 'ask', message: 'May I proceed?' });
  completeDispatch(f);
  await f.settle('lead', 1);
  assert.equal(f.named('lead').state, 'awaiting_input');

  f.cli.running.set(f.named('worker').agentId, false);
  const final = await f.callback('worker', { kind: 'report', final: true, message: 'Implementation complete.' });
  await f.settle('worker');
  f.cli.running.set(f.named('failed-worker').agentId, false);
  await f.settle('failed-worker');
  const question = await f.callback('questioner', { kind: 'ask', message: 'Which format?' });
  for (const name of names) completeDispatch(f, name);

  const missingSince = new Date(Date.now() - 15 * 60_000).toISOString();
  const nextAttemptAt = Date.now() + 5 * 60_000;
  const backoff = notice => {
    assert.equal(notice.state, 'pull_ready');
    return { ...notice, state: 'pending', error: { code: 'callback-target-missing' },
      callbackMissingSince: missingSince, reminder: { state: 'failed', missingSince }, nextAttemptAt };
  };
  const worker = f.named('worker');
  assert.equal(worker.state, 'delivery_pending');
  const finalReport = worker.task.reports.find(report => report.id === submissionRef(final.submissionId));
  finalReport.delivery = backoff(finalReport.delivery);
  assert.ok(f.store.saveSubmissionDelivery(final.submissionId, finalReport.delivery, { record: worker }));

  const failureNotice = record => record.task.reports.find(report => report.failure);
  changeMember(f, 'failed-worker', record => {
    assert.equal(record.state, 'failed');
    const failure = failureNotice(record);
    failure.delivery = backoff(failure.delivery);
  });
  const questionRef = submissionRef(question.submissionId);
  const questioner = changeMember(f, 'questioner', record => {
    record.state = record.task.state = 'awaiting_input';
    record.nextAttemptAt = nextAttemptAt;
    record.observation.questions = [];
    record.task.questionNotices[questionRef] = backoff(record.task.questionNotices[questionRef]);
  });
  const questionRow = f.row('questioner', question.submissionId);
  assert.equal(questionRow.state, 'consumed');
  assert.ok(f.store.saveSubmissionDelivery(questionRow.id, questioner.task.questionNotices[questionRef]));
  const candidate = f.store.listWorkerCandidates().find(record => record.agentId === questioner.agentId);
  assert.deepEqual(candidate.task.questionNotices, {});

  await f.service.monitorScan({ sweep: true });
  await f.service.drainPolls();
  const recoveredFinal = f.row('worker', final.submissionId).delivery;
  const recoveredQuestion = f.row('questioner', question.submissionId).delivery;
  for (const notice of [recoveredFinal, failureNotice(f.named('failed-worker')).delivery, recoveredQuestion]) {
    assert.equal(notice.state, 'pull_ready');
    assert.equal(notice.error, undefined);
    assert.equal(notice.callbackMissingSince, undefined);
    assert.equal(notice.nextAttemptAt, undefined);
    assert.equal(notice.reminder, undefined);
  }
  assert.deepEqual(f.named('worker').task.reports.find(report => report.final).delivery, recoveredFinal);
  assert.deepEqual(f.named('questioner').task.questionNotices[questionRef], recoveredQuestion);
  for (const name of names) assert.deepEqual(f.noticesAbout(name), []);
  assert.deepEqual(f.reminders, []);
});

test('a failed member’s leftover question keeps its callback retry schedule', async t => {
  const f = await team(t, { leadName: 'lead' });
  await builder(f, 'worker', f.managed('lead'));
  const ask = await f.callback('worker', { kind: 'ask', message: 'Which format?' });
  const ref = submissionRef(ask.submissionId);
  const nextAttemptAt = Date.now() + 5 * 60_000;
  const worker = failMember(f, 'worker');
  const notice = { ...f.row('worker', ask.submissionId).delivery, state: 'pending', nextAttemptAt,
    error: { code: 'callback-target-missing' } };
  worker.task.questionNotices[ref] = notice;
  worker.observation.questions = [{ id: ref, state: 'pending' }];
  assert.ok(f.store.saveSubmissionDelivery(ask.submissionId, notice, { record: worker }));
  assert.ok(managedReader(f.store, worker));
  const poll = t.mock.method(f.service, 'poll');

  await f.service.monitorScan({ sweep: true });
  await f.service.drainPolls();
  assert.ok(!poll.mock.calls.some(call => call.arguments[0] === worker.agentId));
  assert.equal(f.service.releaseWakeAt(), nextAttemptAt);
  assert.deepEqual(f.row('worker', ask.submissionId).delivery, notice);
  assert.deepEqual(f.noticesAbout('worker'), []);
});

for (const ending of ['cancelled', 'failed', 'answer failed', 'answer blocked']) {
  test('an orphaned failure notice reaches the session when a paused parent is ' + ending, async t => {
    const f = await team(t, { leadName: 'lead' });
    await builder(f, 'worker', f.managed('lead'));
    const ask = f.submit('lead', { kind: 'ask', message: 'May I proceed?' });
    const lead = completeDispatch(f);
    await f.settle('lead', 1);
    assert.equal(f.named('lead').state, 'awaiting_input');

    f.cli.running.set(f.named('worker').agentId, false);
    await f.settle('worker');
    const failure = () => f.named('worker').task.reports.find(report => report.failure).delivery;
    assert.equal(failure().state, 'pull_ready');
    assert.deepEqual(f.noticesAbout('worker'), []);

    if (ending === 'cancelled') {
      assert.equal((await f.service.cancel({ name: 'lead' }, f.root)).queued, true);
      assert.equal(f.named('lead').task.cancelRequested, true);
    } else if (ending === 'failed') {
      failMember(f, 'lead');
    } else {
      const rejection = ending.slice('answer '.length);
      f.cli.rejections.set(lead.agentId, rejection);
      const result = await f.service.answer({ name: 'lead', questionId: submissionRef(ask.submissionId), message: 'Proceed.' }, f.root);
      assert.equal(result.answered, false);
      assert.equal(result.error.code, 'proxy-unavailable');
      assert.equal(f.named('lead').state, 'awaiting_input');
      assert.equal(f.named('lead').task.dispatches.at(-1).state, rejection);
    }

    await f.settle('worker');
    assert.equal(failure().state, 'delivered');
    assert.equal(f.noticesAbout('worker').length, 1);
  });
}

test('an expired question releases the child report before the parent state is refreshed', async t => {
  const f = await team(t, { source: 'antigravity', leadName: 'lead' });
  const worker = await builder(f, 'worker', f.managed('lead'));
  const lead = f.named('lead');
  const questionId = randomUUID();
  const created = new Date(Date.now() - (6 * 60 + 1) * 60_000).toISOString();
  // Model the expiry receipt landing before the monitor refreshes the parent state.
  assert.ok(f.store.enqueueSubmission({ id: questionId, agentId: lead.agentId, ownerId: lead.ownerId,
    taskId: lead.task.taskId, kind: 'ask', message: 'May I proceed?', created }));
  completeDispatch(f);
  changeMember(f, 'lead', record => { record.state = record.task.state = 'awaiting_input'; });

  f.cli.running.set(f.named('worker').agentId, false);
  const final = await f.callback('worker', { kind: 'report', final: true, message: 'Implementation complete.' });
  await f.settle('worker');
  assert.deepEqual((await f.rootWait({ taskKeys: [worker.taskKey] })).events, []);
  assert.equal(f.row('worker', final.submissionId).delivery.state, 'pull_ready');

  assert.ok(f.store.saveSubmissionDelivery(questionId, { state: 'blocked', createdAt: created,
    error: { code: 'delivery-expired' } }));
  assert.equal(f.named('lead').state, 'awaiting_input');
  const picked = await f.rootWait({ taskKeys: [worker.taskKey] });
  assert.ok(picked.events.some(event => event.name === 'worker'
    && event.type === 'final' && event.message === 'Implementation complete.'));
  assert.equal(f.row('worker', final.submissionId).delivery.state, 'delivered');
});

test('an expired observation-only question releases the child report for a desktop push on sweep', async t => {
  const f = await team(t, { leadName: 'lead' });
  await builder(f, 'worker', f.managed('lead'));
  const questionId = 'native-question';
  const createdAt = new Date(Date.now() - (6 * 60 + 1) * 60_000).toISOString();
  completeDispatch(f);
  const lead = changeMember(f, 'lead', record => {
    record.state = record.task.state = 'awaiting_input';
    record.observation.questions = [{ id: questionId, state: 'pending', createdAt, message: 'May I proceed?' }];
  });
  assert.deepEqual(f.store.submissions(lead.agentId, lead.task.taskId), []);
  f.cli.running.set(f.named('worker').agentId, false);
  const final = await f.callback('worker', { kind: 'report', final: true, message: 'Implementation complete.' });
  await f.settle('worker');
  completeDispatch(f, 'worker');
  assert.equal(managedReader(f.store, f.named('worker')).agentId, lead.agentId);
  assert.equal(f.row('worker', final.submissionId).delivery.state, 'pull_ready');
  assert.deepEqual(f.noticesAbout('worker'), []);

  changeMember(f, 'lead', record => {
    (record.task.questionNotices ??= {})[questionId] = { state: 'blocked', createdAt, error: { code: 'delivery-expired' } };
  });
  assert.equal(f.named('lead').state, 'awaiting_input');
  assert.deepEqual(f.named('lead').observation.questions, []);
  assert.equal(managedReader(f.store, f.named('worker')), undefined);

  await f.service.monitorScan({ sweep: true });
  await f.service.drainPolls();
  assert.equal(f.noticesAbout('worker').length, 1);
  assert.match(f.noticesAbout('worker')[0].text, /Implementation complete\./);
});

test('an ended native dispatch stops reading while its member still runs', async t => {
  const f = await team(t);
  await builder(f);
  changeMember(f, '组长', record => {
    record.task.dispatches.at(-1).state = 'completed';
    record.task.dispatches.push({ kind: 'reminder', reminder: true, state: 'running', requestId: randomUUID() });
    record.observation = { ...record.observation, running: false };
  });
  const question = await f.callback('\u540e\u7aef1', { kind: 'ask', message: '原生回合已结束，下一步？' });
  await f.settle('\u540e\u7aef1');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered');
  assert.equal(f.noticesAbout('\u540e\u7aef1').length, 1);
});

test('a settled final submission without a task mirror ends the parent readership', async t => {
  const f = await team(t);
  await builder(f);
  const final = f.submit('组长', { kind: 'report', final: true, message: '已交付。' });
  assert.ok(f.store.saveSubmissionDelivery(final.submissionId, { state: 'blocked' }));
  const lead = f.named('组长');
  assert.equal(f.store.hasFinalNotice(lead.agentId, lead.task.taskId), false);
  assert.equal((lead.task.reports ?? []).some(report => report.final), false);
  const question = await f.callback('\u540e\u7aef1', { kind: 'ask', message: '直属上级已交付。' });
  await f.settle('\u540e\u7aef1');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered');
  assert.equal(f.noticesAbout('\u540e\u7aef1').length, 1);
});

test('a managed wait started before its own final cannot claim a later member question', async t => {
  const f = await team(t);
  await builder(f);
  const waiting = f.service.wait({ timeoutSeconds: 2 }, f.managed('组长'));
  await new Promise(resolve => setTimeout(resolve, 30));
  f.submit('组长', { kind: 'report', final: true, message: '已交付。' });
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '接下来由谁确认？' });
  f.service.notifyWait();
  const view = await waiting;
  assert.deepEqual(view.events, []);
  assert.deepEqual(view.items, []);
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery?.state ?? 'pending', 'pending');
  assert.deepEqual((await f.rootWait()).events.filter(event => event.type === 'question').map(event => event.message), ['接下来由谁确认？']);
});

for (const raw of [false, true]) {
  test('a session wait rechecks reparenting under its claim lock ' + (raw ? '(raw 2.6 keys)' : '(compact 2.6)'), async t => {
    const f = await team(t, { source: 'antigravity' });
    const child = await builder(f, '\u540e\u7aef1', f.root);
    const message = '改挂期间的问题。';
    const question = f.submit('\u540e\u7aef1', { kind: 'ask', message });
    changeMember(f, '\u540e\u7aef1', record => {
      record.observation = { ...record.observation, questions: [
        { id: submissionRef(question.submissionId), state: 'pending', message },
      ] };
    });
    const exec = f.store.db.exec.bind(f.store.db);
    let reparented = false;
    t.mock.method(f.store.db, 'exec', sql => {
      if (sql === 'BEGIN IMMEDIATE' && !reparented) {
        reparented = true;
        changeMember(f, '\u540e\u7aef1', record => { record.parentAgentId = f.named('组长').agentId; });
      }
      return exec(sql);
    });
    const view = await f.rootWait({ taskKeys: [child.taskKey], raw });
    assert.ok(reparented);
    assert.deepEqual(view.events, []);
    assert.deepEqual(view.items, []);
    assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery?.state ?? 'pending', 'pending');
    changeMember(f, '\u540e\u7aef1', record => { delete record.parentAgentId; });
    const resumed = await f.rootWait({ taskKeys: [child.taskKey], raw, after: view.nextCursor });
    assert.ok(resumed.events.some(event => event.type === 'question' && event.message === message));
  });
}

test('only the live parent claims a descendant failure', async t => {
  const f = await team(t, { source: 'antigravity' });
  await builder(f);
  const failed = failMember(f, '\u540e\u7aef1');
  const rootView = await f.service.wait({ timeoutSeconds: 0 }, f.root);
  assert.deepEqual(rootView.events, []);
  assert.equal(f.store.waitFailureClaimed(failed), false);
  const leadView = await f.service.wait({ timeoutSeconds: 0 }, f.managed('组长'));
  assert.deepEqual(leadView.events.map(event => [event.name, event.type]), [['\u540e\u7aef1', 'failed']]);
  assert.ok(f.store.waitFailureClaimed(failed));

  await builder(f, '\u540e\u7aef2');
  const second = failMember(f, '\u540e\u7aef2');
  const leadFirst = await f.service.wait({ timeoutSeconds: 0 }, f.managed('组长'));
  assert.deepEqual(leadFirst.events.map(event => [event.name, event.type]), [['\u540e\u7aef2', 'failed']]);
  assert.ok(f.store.waitFailureClaimed(second));
  assert.deepEqual((await f.service.wait({ timeoutSeconds: 0 }, f.root)).events, []);
});

test('a progress-only exit wakes only the direct parent and settles its failure notice', async t => {
  const f = await team(t, { source: 'antigravity' });
  const member = await builder(f, 'worker');
  const record = f.named(member.name);
  const progress = await f.callback(member.name, { kind: 'report', message: 'Progress', final: false });
  assert.equal(progress.silent, true);
  const parent = f.managed('\u7ec4\u957f');
  const args = { taskKeys: [member.taskKey], followChain: true };
  const first = await f.service.wait({ ...args, timeoutSeconds: 0 }, parent);
  assert.deepEqual(first.events, []);

  const waiting = f.service.wait({ ...args, timeoutSeconds: 2, after: first.nextCursor }, parent);
  void waiting.catch(() => {});
  f.cli.running.set(record.agentId, false);
  await f.settle(record.name, 1);
  const result = await waiting;
  assert.equal(result.timedOut, false);
  const failed = f.named(member.name);
  assert.deepEqual(result.events.map(({ name, type, taskKey, error }) => ({ name, type, taskKey, error })),
    [{ name: member.name, type: 'failed', taskKey: member.taskKey, error: failed.task.failure }]);
  assert.equal(failed.task.failure.code, 'headless-callback-missing');
  assert.equal(failed.task.reports.find(report => report.failure).delivery.state, 'delivered');
  assert.deepEqual((await f.rootWait({ taskKeys: [member.taskKey] })).events, []);
});

test('an explicit parent wait settles a timeout notice for the next persistent turn', async t => {
  const f = await team(t, { source: 'antigravity' });
  const member = await builder(f);
  const record = f.named('\u540e\u7aef1');
  f.cli.running.set(record.agentId, false);
  const failed = f.store.get(record.agentId);
  const dispatch = failed.task.dispatches.at(-1);
  dispatch.state = 'failed';
  dispatch.failure = { code: 'turn-timeout', message: 'Turn exceeded its timeout.' };
  f.store.save(failed);
  await f.settle(record.name);
  const result = await f.service.wait({ taskKeys: [member.taskKey], raw: true, timeoutSeconds: 0 }, f.managed('组长'));
  const event = result.events.find(event => event.type === 'failed');
  assert.equal(event.error.code, 'turn-timeout');
  assert.equal(event.error.action, 'Resume the member to retry.');
  assert.equal(f.named(record.name).task.reports.find(report => report.failure).delivery.state, 'delivered');
});

test('a naked wait retains its original members and wakes after a live reader fails', async t => {
  const f = await team(t);
  await builder(f);
  const waiting = f.rootWait({ timeoutSeconds: 2 });
  const lead = f.named('组长');
  await until(() => f.store.waitHeld(lead.agentId, lead.task.taskId));
  failMember(f, '组长');
  f.submit('\u540e\u7aef1', { kind: 'ask', message: '组长失败后的问题。' });
  f.service.notifyWait();
  const view = await waiting;
  assert.deepEqual(new Set(view.events.map(event => event.name + ':' + event.type)),
    new Set(['组长:failed', '\u540e\u7aef1:question']));
});

test('a resumed naked cursor hides events and snapshot questions after reparenting', async t => {
  const f = await team(t);
  await builder(f, '\u540e\u7aef1', f.root);
  const first = await f.rootWait({ raw: true });
  changeMember(f, '\u540e\u7aef1', record => { record.parentAgentId = f.named('组长').agentId; });
  await f.callback('\u540e\u7aef1', { kind: 'ask', message: '现在只给直属上级看。' });
  await f.settle('\u540e\u7aef1');
  const resumed = await f.rootWait({ raw: true, after: first.nextCursor });
  assert.deepEqual(resumed.events, []);
  assert.equal(resumed.items.some(item => item.name === '\u540e\u7aef1'), false);
});

test('an old-round question bypasses both the current parent and an old hold', async t => {
  const f = await team(t);
  await builder(f);
  const old = f.named('\u540e\u7aef1');
  f.store.holdWaitRounds('old-round', [{ agentId: old.agentId, taskId: old.task.taskId }], 2000);
  const question = f.submit('\u540e\u7aef1', { kind: 'ask', message: '上一轮的问题。' });
  changeMember(f, '\u540e\u7aef1', record => {
    const requestId = randomUUID();
    record.task = { ...record.task, taskId: randomUUID(), requestId, dispatches: [{ requestId, kind: 'task', state: 'running', accepted: true }] };
  });
  await f.settle('\u540e\u7aef1');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId, old.task.taskId).delivery.state, 'delivered');
  assert.match(f.noticesAbout('\u540e\u7aef1')[0].text, /旧轮次提问/);
});

test('a confirmed unwritten attempt can move to the direct parent or an active hold', async t => {
  const f = await team(t);
  await builder(f);
  const wait = 'session-wait';
  const lead = f.named('组长');
  f.store.holdWaitRounds(wait, [{ agentId: lead.agentId, taskId: lead.task.taskId }], 2000);
  for (const name of ['\u540e\u7aef1', '组长']) {
    const question = f.submit(name, { kind: 'ask', message: '上次写入被拒。' });
    const row = f.row(name, question.submissionId);
    assert.ok(f.store.saveSubmissionDelivery(row.id, { state: 'pending', createdAt: row.created,
      attemptedAt: new Date(Date.now() - 1000).toISOString() }, { expected: row.deliveryVersion }));
    await f.settle(name);
    assert.equal(f.row(name, row.id).delivery.state, 'pull_ready');
    assert.deepEqual(f.noticesAbout(name), []);
  }
});

test('a hold leaves a question created before its registration available for a push', async t => {
  const f = await team(t);
  const lead = f.named('组长');
  const question = f.submit('组长', { kind: 'ask', message: '这条问题早于等待。' });
  await new Promise(resolve => setTimeout(resolve, 5));
  f.store.holdWaitRounds('listening-wait', [{ agentId: lead.agentId, taskId: lead.task.taskId }], 2000);
  assert.equal(f.store.waitHeld(lead.agentId, lead.task.taskId), true);
  await f.settle('组长');
  assert.equal(f.row('组长', question.submissionId).delivery.state, 'delivered');
  assert.equal(f.noticesAbout('组长').length, 1);
});

test('hold renewal restores a swept row with its original registration time', async t => {
  const f = await team(t);
  const lead = f.named('组长');
  const controller = new AbortController();
  const waiting = f.service.wait({ timeoutSeconds: 8 }, { ...f.root, signal: controller.signal }, f.rootOwnerId)
    .catch(error => error);
  try {
    await until(() => f.store.waitHeld(lead.agentId, lead.task.taskId));
    const hold = () => f.store.db.prepare('SELECT * FROM wait_holds WHERE agent=? AND task=?').get(lead.agentId, lead.task.taskId);
    const original = hold();
    f.store.db.prepare('UPDATE wait_holds SET expires=0 WHERE holder=?').run(original.holder);
    f.store.holdWaitRounds('other-wait', [], 2000);
    assert.equal(hold(), undefined);
    await until(() => Boolean(hold()), 6000);
    assert.ok(Number.isFinite(original.since));
    assert.equal(hold().since, original.since);
    assert.ok(hold().expires > original.expires);
  } finally {
    controller.abort();
    await waiting;
  }
});

test('a builder’s question and final reach only its lead, never the root session', async t => {
  const f = await team(t);
  const asks = await f.service.run({ name: '\u540e\u7aef1', target: 'codex-cli', lifetime: 'once', message: '查接口' }, f.managed('组长'));
  const done = await f.service.run({ name: '\u540e\u7aef2', target: 'codex-cli', lifetime: 'once', message: '写实现' }, f.managed('组长'));
  for (const name of ['\u540e\u7aef1', '\u540e\u7aef2']) {
    assert.equal(f.named(name).parentAgentId, f.named('组长').agentId, 'the lead is each builder’s direct parent');
    assert.equal(f.named(name).ownerId, f.rootOwnerId, 'and the builder still belongs to the root team');
    await f.service.poll(f.named(name).agentId);
  }

  const question = await f.callback('\u540e\u7aef1', { kind: 'ask', message: '接口超时用 3s 还是 10s？' });
  f.cli.running.set(f.named('\u540e\u7aef2').agentId, false);
  const final = await f.callback('\u540e\u7aef2', { kind: 'report', final: true, message: '实现完成，自测通过。' });
  await f.settle('\u540e\u7aef1');
  await f.settle('\u540e\u7aef2');

  assert.deepEqual(f.noticesAbout('\u540e\u7aef1'), [], 'the root session never receives the builder’s question');
  assert.deepEqual(f.noticesAbout('\u540e\u7aef2'), [], 'the root session never receives the builder’s final report');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pull_ready', 'the question waits for the lead');
  assert.equal(f.row('\u540e\u7aef2', final.submissionId).delivery.state, 'pull_ready', 'the final waits for the lead');

  const rootView = await f.rootWait();
  const rootNames = new Set([...rootView.events, ...rootView.items].map(item => item.name));
  assert.equal(rootNames.has('\u540e\u7aef1') || rootNames.has('\u540e\u7aef2'), false, 'the root wait is not woken by grandchildren');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'pull_ready', 'and claims nothing of theirs');

  const leadView = await f.service.wait({ timeoutSeconds: 0, barrier: 'all' }, f.managed('组长'));
  assert.ok(leadView.events.some(event => event.type === 'question' && event.message === '接口超时用 3s 还是 10s？'),
    'the lead’s own wait returns the builder’s question');
  assert.ok(leadView.events.some(event => event.type === 'final' && event.message === '实现完成，自测通过。'),
    'and the builder’s final report');
  assert.equal(f.row('\u540e\u7aef1', question.submissionId).delivery.state, 'delivered', 'the lead’s wait claims the question');
  await f.service.flushSettlements();
  await f.settle('\u540e\u7aef1');
  await f.settle('\u540e\u7aef2');
  assert.deepEqual(f.session.sent.filter(item => /后端/.test(item.text)), [], 'nothing about a builder is pushed later');
  assert.ok(asks.taskKey && done.taskKey);
});

test('the lead’s own question and final reach the root session exactly once', async t => {
  const f = await team(t);
  const question = await f.callback('组长', { kind: 'ask', message: '要不要拆成两个后端？' });
  await f.settle('组长');
  assert.equal(f.noticesAbout('组长').length, 1, 'the lead’s question is pushed to the root once');
  assert.match(f.noticesAbout('组长')[0].text, /要不要拆成两个后端/);
  assert.equal(f.row('组长', question.submissionId).delivery.state, 'delivered');
  await f.settle('组长');
  assert.equal(f.noticesAbout('组长').length, 1, 'read-back never sends the question again');

  f.cli.running.set(f.named('组长').agentId, false);
  await f.service.answer({ name: '组长', message: '拆成两个。' }, f.root);
  await f.settle('组长');
  f.cli.running.set(f.named('组长').agentId, false);
  const final = await f.callback('组长', { kind: 'report', final: true, message: '两个后端都已交付。' });
  await f.settle('组长', 4);
  assert.equal(f.noticesAbout('组长').length, 2, 'the lead’s final report is pushed to the root once');
  assert.match(f.noticesAbout('组长')[1].text, /两个后端都已交付/);
  assert.equal(f.row('组长', final.submissionId).delivery.state, 'delivered');
  await f.settle('组长', 3);
  assert.equal(f.noticesAbout('组长').length, 2, 'later monitor rounds send nothing twice');
});

test('a root wait that is already listening receives the lead’s question instead of a cross-session push', async t => {
  const f = await team(t);
  const waiting = f.rootWait({ timeoutSeconds: 5 });
  await new Promise(resolve => setTimeout(resolve, 50));
  const question = await f.callback('组长', { kind: 'ask', message: '先做哪一个模块？' });
  await f.settle('组长');
  const view = await waiting;
  assert.deepEqual(view.events.filter(event => event.type === 'question').map(event => event.message), ['先做哪一个模块？'],
    'the waiting root receives the question through its wait');
  assert.deepEqual(f.noticesAbout('组长'), [], 'and no second copy arrives as a cross-session message');
  assert.equal(f.row('组长', question.submissionId).delivery.state, 'delivered');
  await f.settle('组长');
  assert.deepEqual(f.noticesAbout('组长'), [], 'the monitor never pushes the claimed question later');
});

test('a wait that stops listening lets go of its hold, and a hold left by a killed wait lapses into a push', async t => {
  const f = await team(t);
  const lead = f.named('组长');
  const controller = new AbortController();
  const waiting = f.service.wait({ timeoutSeconds: 5, allowExtendedTimeout: true, barrier: 'all' },
    { ...f.root, signal: controller.signal }, f.rootOwnerId).catch(error => error);
  for (let tries = 0; tries < 50 && !f.store.waitHeld(lead.agentId, lead.task.taskId); tries++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(f.store.waitHeld(lead.agentId, lead.task.taskId), true, 'a listening root wait holds its lead’s round');
  controller.abort();
  await waiting;
  assert.equal(f.store.waitHeld(lead.agentId, lead.task.taskId), false, 'and lets go as soon as it stops');

  // A killed wait process cannot let go; its hold lapses on its own.
  f.store.holdWaitRounds('killed-wait', [{ agentId: lead.agentId, taskId: lead.task.taskId }], 150);
  const question = await f.callback('组长', { kind: 'ask', message: '没有人在等时呢？' });
  await f.settle('组长');
  assert.deepEqual(f.noticesAbout('组长'), [], 'while the hold is live the question is left for that wait');
  assert.equal(f.row('组长', question.submissionId).delivery.state, 'pull_ready');
  await new Promise(resolve => setTimeout(resolve, 200));
  await f.settle('组长');
  assert.equal(f.noticesAbout('组长').length, 1, 'once the hold lapses the question is pushed');
  assert.equal(f.row('组长', question.submissionId).delivery.state, 'delivered');
  await f.settle('组长');
  assert.equal(f.noticesAbout('组长').length, 1, 'exactly once');
});

test('the root’s own fac-wait process receives its lead’s question with no cross-session copy', async t => {
  const f = await team(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const lead = f.named('组长');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FUTUREAIDE_')));
  const cli = exec(process.execPath, ['--no-warnings', 'src/cli.mjs', 'wait', '--config', f.config.configFile,
    '-c', f.sessionId, '--timeout', '20'], { cwd: new URL('../', import.meta.url), timeout: 30000, windowsHide: true,
    env: { ...env, CODEX_THREAD_ID: '', ANTIGRAVITY_CONVERSATION_ID: '' } });
  for (let tries = 0; tries < 500 && !f.store.waitHeld(lead.agentId, lead.task.taskId); tries++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(f.store.waitHeld(lead.agentId, lead.task.taskId), true, 'the separate wait process holds the lead’s round');
  const question = await f.callback('组长', { kind: 'ask', message: '跨进程等待能收到吗？' });
  await f.settle('组长');
  const output = JSON.parse((await cli).stdout);
  assert.deepEqual(output.questions?.map(item => item.message), ['跨进程等待能收到吗？']);
  assert.deepEqual(f.noticesAbout('组长'), [], 'no cross-session copy of the question');
  assert.equal(f.row('组长', question.submissionId).delivery.state, 'delivered');
  assert.equal(f.store.waitHeld(lead.agentId, lead.task.taskId), false, 'the finished wait let go of its hold');
  await f.settle('组长');
  assert.deepEqual(f.noticesAbout('组长'), []);
});

test('a builder escalates to the root when its lead can no longer read, and failures still escalate', async t => {
  const f = await team(t);
  await f.service.run({ name: '\u540e\u7aef3', target: 'codex-cli', lifetime: 'persistent', message: '长任务' }, f.managed('组长'));
  await f.service.run({ name: '\u540e\u7aef4', target: 'codex-cli', lifetime: 'persistent', message: '会失败' }, f.managed('组长'));
  await f.service.poll(f.named('\u540e\u7aef3').agentId);
  await f.service.poll(f.named('\u540e\u7aef4').agentId);

  // The lead submits its final while a builder is still running: nobody below the root
  // will read that builder any more, so its later question goes up to the root.
  f.cli.running.set(f.named('组长').agentId, false);
  await f.callback('组长', { kind: 'report', final: true, message: '组长先交付了。' });
  const late = await f.callback('\u540e\u7aef3', { kind: 'ask', message: '组长已交付，我还要继续吗？' });
  await f.settle('\u540e\u7aef3');
  assert.equal(f.noticesAbout('\u540e\u7aef3').length, 1, 'an orphaned builder’s question escalates to the root');
  assert.equal(f.row('\u540e\u7aef3', late.submissionId).delivery.state, 'delivered');

  // A builder whose turn fails is reported to the root as before.
  const failing = f.store.get(f.named('\u540e\u7aef4').agentId);
  failing.task.dispatches.at(-1).state = 'failed';
  failing.task.dispatches.at(-1).failure = { code: 'QUOTA', message: 'quota exhausted' };
  f.store.save(failing);
  f.cli.running.set(failing.agentId, false);
  await f.settle('\u540e\u7aef4');
  assert.equal(f.noticesAbout('\u540e\u7aef4').filter(item => /执行失败/.test(item.text)).length, 1,
    'a builder failure notice still reaches the root session once');
});
