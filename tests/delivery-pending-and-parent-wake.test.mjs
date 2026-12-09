import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { RosterStore, submissionNoticeId, submissionRef } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

const exec = promisify(execFile);
const reportText = 'Exact report body.\n\n- End of the report.';
const model = { provider: 'openai', model: 'gpt-test' };

async function fixture(t, source = 'antigravity') {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-delivery-wake-'));
  const config = { workspace, configFile: path.join(workspace, 'config.json'),
    stateDirectory: path.join(workspace, 'state'), idleSessionCleanup: false };
  const filename = path.join(config.stateDirectory, 'roster.sqlite');
  const store = new RosterStore(filename);
  const sessionId = randomUUID();
  const ownerId = ownerIdForSource(source, sessionId);
  const identity = source === 'antigravity' ? { conversationId: sessionId } : { nativeSessionId: sessionId };
  const extra = { contract: '2.6', [TRUSTED_CALLER]: { source, ...identity, workspace } };
  store.saveOwner({ ownerId, source, ...identity, workspace,
    ...(source === 'claude-desktop' ? { binding: { sessionId, socketPath: 'test-inbox',
      recordFile: path.join(workspace, 'session.json'), transcriptFile: path.join(workspace, 'session.jsonl') } } : {}) });

  const worker = new Map(), sent = [], hints = [], destroyed = [];
  const adapter = (_record, deps) => {
    const current = deps.load;
    const native = () => worker.get(current().agentId);
    return {
      target: 'codex-cli', requiredMethods: BACKEND_METHODS, labels: { host: 'CLI', bridge: 'Test CLI' },
      async probe() { return { identity: { application: 'codex-cli' }, methods: BACKEND_METHODS,
        treeProtocol: 1, reportProtocol: 1 }; },
      async create() { return { sessionId: current().sessionId }; },
      async beginTask() { return { treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }; },
      async observe() {
        const member = current();
        native().onObserve?.();
        const { running, stale, answered } = native();
        const { questions, reports } = await deps.readParentSubmissions();
        return { sessionId: member.sessionId, taskId: member.task.taskId, throughSeq: 0, running, stale,
          questions: questions.filter(question => !answered.has(question.id)), reports,
          tree: { running, settled: !running, nodes: [{ sessionId: member.sessionId, parentSessionId: null,
            status: running ? 'running' : 'idle', changes: [], coverage: 'fixture' }] } };
      },
      async cursor() { return { throughSeq: 0 }; },
      async history() { return { messages: [], hasMore: false }; },
      async model() { return model; },
      async models() { return { default: model, routableProviders: ['openai'],
        groups: [{ provider: 'openai', id: 'openai', models: [{ id: model.model, reasoningEfforts: ['low', 'medium', 'high'] }] }] }; },
      async selectModel() { return model; },
      async receipt({ requestId }) {
        if (native().requests.has(requestId)) return { status: 'accepted', result: { accepted: true, requestId } };
      },
      async deliver({ requestId }) {
        const state = native();
        if (state.reject) throw Object.assign(new Error('The route is unavailable.'),
          { code: 'proxy-unavailable', terminal: true, ...(state.reject === 'blocked' ? { notSent: true } : {}) });
        state.running = true;
        state.requests.add(requestId);
        return { accepted: true, afterSeq: 0 };
      },
      async turn() {
        const { running, reason } = native();
        return running ? { state: 'running', correlation: 'request-id' }
          : { state: 'ended', correlation: 'request-id', completionReason: { kind: reason }, endSeq: 1 };
      },
      async answer({ message, questionIds }) {
        for (const id of questionIds) native().answered.add(id);
        return { consumedQuestionIds: questionIds, continuation: 'Parent answer: ' + message };
      },
      async cancel() { native().running = false; return { cancelRequested: true }; },
      async destroy() { destroyed.push(current().name); return { destroyed: true, nativeSessionRetained: false }; },
    };
  };
  const claudeInbox = {
    async send(_binding, body, { requestId }) { sent.push({ body, requestId }); return { status: 'written' }; },
    async readEvents() { return { deliveries: sent.map(({ requestId }, seq) => ({ requestId, seq, stage: 'accepted' })),
      events: [], taskNotifications: [], badLines: 0, offset: 0, size: 0, hasMore: false }; },
  };
  const service = createScopedAgents(config, { store, claudeInbox, onWorkQueued: id => hints.push(id),
    backendAdapters: { 'codex-cli': adapter }, startSharedMonitor: async () => true,
    checkWorkerCapacity: async () => {}, removeTree: async () => {} });
  t.after(async () => {
    await service.flushSettlements();
    await service.drainPolls();
    service.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });

  const get = member => store.get(member.agentId);
  function seed(name, { parent, lifetime = 'persistent' } = {}) {
    const at = new Date().toISOString();
    const requestId = 'request-' + name;
    const record = { agentId: 'agent-' + name, sessionId: 'session-' + name, ownerId, name, target: 'codex-cli',
      workspace, created: true, createdAt: at, state: 'running', lifetime, ...(parent ? { parentAgentId: parent.agentId } : {}),
      task: { taskId: 'task-' + name, requestId, state: 'running', reports: [], answers: [], startedAt: at,
        treeProtocol: 1, reportProtocol: 1, dispatches: [{ requestId, kind: 'task', accepted: true, state: 'running' }] } };
    store.insert(record);
    worker.set(record.agentId, { running: true, reason: 'completed', requests: new Set([requestId]), answered: new Set() });
    record.key = store.saveTaskKey(ownerId, record.agentId, requestId, record.task.taskId);
    return record;
  }
  function save(member, update) {
    const fresh = get(member);
    update(fresh);
    assert.equal(store.save(fresh), true);
  }
  function submit(member, input) {
    const { task } = get(member);
    return store.submitParentMessage(member.agentId, input, { target: 'codex-cli', taskId: task.taskId,
      requestId: task.dispatches.at(-1).requestId }).submissionId;
  }
  function row(member, kind, message, { final = false, state = 'pull_ready' } = {}) {
    const id = randomUUID();
    const created = new Date().toISOString();
    store.enqueueSubmission({ id, agentId: member.agentId, ownerId, taskId: member.task.taskId, kind, final, message, created });
    const delivery = { id: submissionNoticeId(id), state, createdAt: created };
    assert.equal(store.saveSubmissionDelivery(id, delivery, { expected: store.submissionForDelivery(id).deliveryVersion }), true);
    store.consumeSubmission(id);
    return { id, kind, final, message, created, delivery };
  }
  function finish(member, ...rows) {
    worker.get(member.agentId).running = false;
    save(member, record => {
      record.state = 'delivery_pending';
      record.task.state = 'completed';
      record.task.dispatches.at(-1).state = 'completed';
      record.task.result = { state: 'completed', reply: reportText };
      record.task.reports = rows.filter(row => row.kind === 'report').map(row => ({
        id: submissionRef(row.id), final: row.final, message: row.message, taskId: record.task.taskId, createdAt: row.created,
        delivery: row.delivery, ...(row.final ? { treeSettledConfirmed: true } : {}),
      }));
      record.task.questionNotices = Object.fromEntries(rows.filter(row => row.kind === 'ask')
        .map(row => [submissionRef(row.id), row.delivery]));
    });
  }
  return { store, service, extra, ownerId, get, seed, save, submit, row, finish, worker, hints, sent, destroyed, config, filename,
    wait: args => service.wait({ timeoutSeconds: 0, ...args }, extra),
    poll: member => service.poll(member.agentId),
    callback: async (member, input) => {
      const id = submit(member, input);
      await service.handleCliSubmission({ agentId: member.agentId });
      return id;
    },
    async cliWait() {
      await writeFile(config.configFile, JSON.stringify(config));
      const env = { ...process.env, FUTUREAIDE_ROSTER_PATH: filename };
      for (const key of Object.keys(env)) {
        if (/^(ANTIGRAVITY_CONVERSATION_ID|CODEX_THREAD_ID|FUTUREAIDE_(MANAGED_.*|PARENT_.*|AGENT_ID|TASK_ID|RUN_ID|CALLER_.*))$/i.test(key)) delete env[key];
      }
      const { stdout } = await exec(process.execPath, ['--no-warnings', 'src/cli.mjs',
        'wait', '--config', config.configFile, '--workspace', workspace, '--timeout', '0', '--raw'],
      { env, timeout: 10000, windowsHide: true });
      return JSON.parse(stdout);
    },
  };
}

for (const reason of ['error', 'cancelled']) {
  test('a live implicit wait picks up a child created after it starts when the parent exits: ' + reason, async t => {
    const f = await fixture(t);
    const lead = f.seed('lead');
    const taskChainKey = f.store.taskChainKey.bind(f.store);
    let scanned;
    const scanning = new Promise(resolve => { scanned = resolve; });
    f.store.taskChainKey = (...args) => {
      if (args[0] === lead.agentId) scanned();
      return taskChainKey(...args);
    };
    const waiting = f.wait({ timeoutSeconds: 4, raw: true });
    await Promise.race([scanning, waiting.then(() => assert.fail('Wait returned before it bound the lead.'))]);
    const child = f.seed('worker', { parent: lead });
    const final = await f.callback(child, { kind: 'report', final: true, message: reportText });
    f.worker.get(child.agentId).running = false;
    await f.poll(child);
    assert.equal(f.get(child).state, 'delivery_pending');
    assert.equal(f.store.submissionForDelivery(final).delivery.state, 'pull_ready');
    const closing = f.seed('reviewer', { parent: lead });
    f.save(closing, record => { record.state = 'cleanup_failed'; record.closed = true; });
    Object.assign(f.worker.get(lead.agentId), { running: false, reason });
    await f.poll(lead);
    assert.equal(f.get(lead).state, 'failed');
    assert.equal(f.get(lead).task.cancelRequested, undefined);
    if (reason === 'cancelled') assert.equal(f.get(lead).task.failure.code, 'headless-turn-interrupted');
    const result = await waiting;
    assert.equal(result.timedOut, false);
    assert.ok(result.events.some(event => event.name === 'lead' && event.type === 'failed'));
    assert.ok(result.events.some(event => event.name === 'worker' && event.type === 'final' && event.message === reportText));
    assert.equal(f.store.storedReportBody(f.ownerId, child.key, final).body, reportText);
    assert.deepEqual((await f.wait({ after: result.nextCursor, raw: true })).events, []);
  });
}

test('an unexpected CLI interruption hands the same round to a queued supplement', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const id = randomUUID();
  assert.ok(f.store.enqueueSupplement(f.get(lead), id, 'Follow-up', undefined, { mode: 'queue' }));
  const worker = f.worker.get(lead.agentId);
  let observations = 0;
  worker.onObserve = () => {
    if (++observations === 2) Object.assign(worker, { running: false, reason: 'cancelled' });
  };
  await f.poll(lead);
  const { task, state } = f.get(lead);
  assert.equal(state, 'running');
  assert.equal(task.taskId, lead.task.taskId);
  assert.equal(task.failure, undefined);
  assert.equal(f.store.supplement(id).status, 'accepted');
  assert.deepEqual(task.dispatches.map(dispatch => dispatch.requestId), [lead.task.requestId, id]);
});

test('an unanswered CLI question survives interruption and can resume its original round', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const id = await f.callback(lead, { kind: 'ask', message: 'Which format?' });
  Object.assign(f.worker.get(lead.agentId), { running: false, reason: 'cancelled' });
  await f.poll(lead);
  assert.equal(f.get(lead).task.state, 'awaiting_input');
  assert.equal(f.get(lead).task.failure, undefined);
  assert.ok((await f.wait({})).events.some(event => event.questionId === submissionRef(id)));
  const answer = await f.service.answer({ name: lead.name, questionId: submissionRef(id), message: 'Markdown' }, f.extra);
  assert.ok(answer.answered);
  assert.equal(f.get(lead).task.taskId, lead.task.taskId);
  assert.equal(f.get(lead).task.dispatches.at(-1).accepted, true);
});

test('an ask committed just before the interruption transaction keeps its round answerable', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  Object.assign(f.worker.get(lead.agentId), { running: false, reason: 'cancelled' });
  const writer = new RosterStore(f.filename);
  const begin = f.store.db.exec.bind(f.store.db);
  let ask;
  try {
    f.store.db.exec = sql => {
      if (!ask && sql === 'BEGIN IMMEDIATE' && new Error().stack.includes('persistRoundFailure')) {
        ask = writer.submitParentMessage(lead.agentId, { kind: 'ask', message: 'Which format?' },
          { target: lead.target, taskId: lead.task.taskId, requestId: lead.task.requestId });
      }
      return begin(sql);
    };
    await f.poll(lead);
  } finally {
    f.store.db.exec = begin;
    writer.close();
  }
  assert.equal(ask?.accepted, true);
  assert.equal(f.get(lead).task.failure, undefined);
  await f.poll(lead);
  assert.equal(f.get(lead).state, 'awaiting_input');
  assert.ok((await f.wait({})).events.some(event => event.questionId === submissionRef(ask.submissionId)));
});

test('a wait continuation binds a newly readable question and keeps existing cursor positions', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const before = await f.wait({ raw: true });
  const encoded = before.nextCursor.split('.')[0];
  const parsed = JSON.parse(Buffer.from(encoded, 'base64url'));
  const continuation = f.store.saveWaitContinuation(JSON.stringify([f.ownerId, f.ownerId, null, null, null]),
    { implicit: true, barrier: 'all', parsed });
  const child = f.seed('worker', { parent: lead });
  const ask = await f.callback(child, { kind: 'ask', message: 'Which format?' });
  assert.equal(f.store.submissionForDelivery(ask).delivery.state, 'pull_ready');
  f.save(child, record => { record.state = 'paused'; });
  Object.assign(f.worker.get(lead.agentId), { running: false, reason: 'error' });
  await f.poll(lead);
  const resumed = await f.wait({ after: continuation, allowExtendedTimeout: true, raw: true });
  assert.ok(resumed.events.some(event => event.type === 'question' && event.message === 'Which format?'));
  assert.ok(resumed.events.some(event => event.name === 'lead' && event.type === 'failed'));
  const after = JSON.parse(Buffer.from(resumed.nextCursor.split('.')[0], 'base64url'));
  assert.deepEqual(after.bindings[0], parsed.bindings[0]);
  assert.equal(after.bindings[1].key, child.key);
  assert.deepEqual(after.positions[1].questions, [submissionRef(ask)]);
});

test('fac-wait without a selector discovers an owner with only a pending question', async t => {
  const f = await fixture(t);
  const child = f.seed('worker');
  await f.callback(child, { kind: 'ask', message: 'Which format?' });
  f.save(child, record => { record.state = 'paused'; });
  const result = await f.cliWait();
  assert.ok(result.events?.some(event => event.type === 'question' && event.message === 'Which format?'), JSON.stringify(result));
});

test('the desktop monitor pushes an orphaned pull-ready report on its next scheduled pass', async t => {
  const f = await fixture(t, 'claude-desktop');
  const lead = f.seed('lead');
  const child = f.seed('worker', { parent: lead });
  const final = await f.callback(child, { kind: 'report', final: true, message: reportText });
  f.worker.get(child.agentId).running = false;
  await f.poll(child);
  assert.equal(f.store.submissionForDelivery(final).delivery.state, 'pull_ready');
  assert.equal(f.sent.length, 0);
  f.hints.length = 0;
  Object.assign(f.worker.get(lead.agentId), { running: false, reason: 'error' });
  await f.poll(lead);
  assert.ok(f.hints.includes(child.agentId));
  await f.service.monitorScan({ only: f.hints, fresh: f.hints, sweep: false });
  const deadline = Date.now() + 2000;
  while (!f.sent.some(notice => notice.body.includes(reportText)) && Date.now() < deadline) await delay(10);
  const notices = f.sent.filter(notice => notice.body.includes(reportText));
  assert.equal(notices.length, 1);
  const attempt = f.store.submissionForDelivery(final).delivery;
  if (attempt.state !== 'delivered') {
    assert.equal(attempt.state, 'unknown');
    await delay(Math.max(0, attempt.nextAttemptAt - Date.now()) + 10);
    await f.service.monitorScan({ only: [child.agentId], fresh: [child.agentId], sweep: false });
    await f.service.drainPolls();
  }
  assert.equal(f.store.submissionForDelivery(final).delivery.state, 'delivered');
  assert.equal(f.get(child).state, 'idle');
});

for (const parentExit of ['poll', 'external write']) {
  test('an unhinted desktop sweep wakes a sleeping child failure after parent exit by ' + parentExit, async t => {
    const f = await fixture(t, 'claude-desktop');
    const lead = f.seed('lead');
    const child = f.seed('worker', { parent: lead });
    Object.assign(f.worker.get(child.agentId), { running: false, reason: 'error' });
    await f.poll(child);
    const notice = () => f.get(child).task.reports.find(report => report.failure).delivery;
    assert.equal(notice().state, 'pull_ready');
    assert.equal(f.store.submissionDebt(child.agentId), 0);
    assert.ok(f.store.claimLease('idle-monitor', 'fixture', 30000));
    assert.ok(f.store.claimLease('idle-monitor:ready', 'fixture', 30000));
    assert.ok(f.store.sleep(f.get(child), 'fixture-signal'));
    await f.service.monitorScan({ only: [child.agentId], sweep: false });
    assert.ok(f.get(child).sleep);
    assert.equal(f.sent.length, 0);
    if (parentExit === 'poll') {
      Object.assign(f.worker.get(lead.agentId), { running: false, reason: 'error' });
      await f.poll(lead);
      assert.equal(f.get(child).sleep, undefined);
    } else {
      const peer = new RosterStore(f.filename);
      try {
        const parent = peer.get(lead.agentId);
        parent.state = parent.task.state = 'failed';
        assert.ok(peer.save(parent));
      } finally { peer.close(); }
      assert.ok(f.get(child).sleep);
    }
    await f.service.monitorScan({ sweep: true });
    const deadline = Date.now() + 3000;
    while (notice().state !== 'unknown' && notice().state !== 'delivered' && Date.now() < deadline) await delay(10);
    assert.equal(f.get(child).sleep, undefined);
    if (notice().state !== 'delivered') {
      assert.equal(notice().state, 'unknown');
      await delay(Math.max(0, notice().nextAttemptAt - Date.now()) + 10);
      await f.service.monitorScan({ sweep: true });
    }
    await f.service.drainPolls();
    assert.equal(notice().state, 'delivered');
    assert.equal(f.sent.filter(push => push.body.includes(notice().id)).length, 1);
  });
}

for (const rejection of ['failed', 'blocked']) {
  test('a rejected answer returns its dispatch error and stop preserves the failed round: ' + rejection, async t => {
    const f = await fixture(t);
    const lead = f.seed('lead');
    const ask = await f.callback(lead, { kind: 'ask', message: 'Which format?' });
    f.save(lead, record => { record.state = record.task.state = 'awaiting_input'; });
    Object.assign(f.worker.get(lead.agentId), { running: false, reject: rejection });
    const answer = await f.service.answer({ name: lead.name, questionId: submissionRef(ask), message: 'Markdown' }, f.extra);
    assert.equal(answer.answered, false);
    assert.equal(answer.error.code, 'proxy-unavailable');
    assert.equal(f.get(lead).state, 'awaiting_input');
    assert.equal(f.get(lead).task.state, 'awaiting_input');
    await f.poll(lead);
    assert.equal(f.get(lead).state, 'failed');
    await f.service.cancel({ name: lead.name }, f.extra);
    await f.poll(lead);
    assert.equal(f.get(lead).state, 'failed');
    assert.equal(f.get(lead).task.state, 'failed');
    assert.equal(f.get(lead).task.failure.code, 'proxy-unavailable');
    assert.equal(f.get(lead).task.cancelRequested, undefined);
  });
}

test('an ended child with an old observation does not delay its parent final', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const child = f.seed('worker', { parent: lead });
  const final = f.row(child, 'report', 'Child report', { final: true });
  f.finish(child, final);
  f.save(child, record => { record.observation = { taskId: 'prior-task', sessionId: child.sessionId, running: true }; });
  const parentFinal = await f.callback(lead, { kind: 'report', final: true, message: reportText });
  Object.assign(f.worker.get(lead.agentId), { running: false, stale: true });
  await f.poll(lead);
  assert.equal(f.get(lead).observation.tree.running, true);
  f.save(child, record => { record.observation.running = false; });
  await f.poll(lead);
  assert.equal(f.get(lead).observation.tree.running, false);
  f.worker.get(lead.agentId).stale = false;
  await f.poll(lead);
  const result = await f.wait({ names: [lead.name], timeoutSeconds: 1 });
  assert.equal(result.timedOut, false);
  assert.equal(result.events[0]?.message, reportText);
  assert.equal(f.get(lead).task.reports.find(report => report.final).treeReleased, undefined);
  assert.equal(f.store.submissionForDelivery(parentFinal).delivery.state, 'delivered');
});

test('a pull-ready child with a live dispatch still holds its parent final', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const child = f.seed('worker', { parent: lead });
  f.finish(child, f.row(child, 'report', reportText, { final: true }));
  f.save(child, record => {
    record.task.dispatches.at(-1).state = 'running';
    record.observation = { sessionId: child.sessionId, taskId: record.task.taskId, running: false,
      tree: { running: false, settled: true, nodes: [] } };
  });
  f.worker.get(lead.agentId).running = false;
  await f.callback(lead, { kind: 'report', final: true, message: 'Parent report' });
  await f.poll(lead);
  assert.equal(f.get(lead).observation.tree.running, true);
  assert.ok(f.get(lead).task.reports.find(report => report.final).delivery.waitingForTree);
});

async function publicRun(t, { service, extra }) {
  const server = new McpServer({ name: 'delivery', version: '1' });
  const client = new Client({ name: 'caller', version: '1' });
  registerScopedTools(server, { service, extraFor: () => extra });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  return async args => {
    const response = await client.callTool({ name: 'FAC_run', arguments: args });
    const receipt = JSON.parse(response.content[0].text);
    if (response.isError) throw new Error(receipt.message ?? receipt.error?.message);
    return receipt;
  };
}

for (const scope of ['top-level', 'failed parent', 'idle parent', 'reparented', 'failed round', 'cancelled round', 'idle round']) {
  test('FAC_run preserves old deliveries and starts a persistent member: ' + scope, async t => {
    const f = await fixture(t);
    const parent = ['failed parent', 'idle parent', 'reparented'].includes(scope) ? f.seed('lead') : undefined;
    const child = f.seed('worker', { parent });
    if (parent) {
      f.save(parent, record => {
        record.state = scope === 'idle parent' ? 'idle' : 'failed';
        record.task.state = scope === 'idle parent' ? 'completed' : 'failed';
      });
    }
    const progress = f.row(child, 'report', 'Older progress', { state: 'pending' });
    const ask = f.row(child, 'ask', 'Old question');
    const unknown = f.row(child, 'report', 'Unconfirmed progress', { state: 'unknown' });
    const final = f.row(child, 'report', reportText, { final: true });
    f.finish(child, progress, ask, unknown, final);
    if (scope === 'reparented') assert.equal(f.store.reparentAgent(child.agentId, null).parentAgentId, undefined);
    if (scope.endsWith('round')) {
      const state = scope.split(' ')[0];
      f.save(child, record => {
        record.state = state;
        if (state !== 'idle') record.task.state = state;
      });
    }
    const assign = await publicRun(t, f);
    const run = await assign({ name: child.name, message: 'Follow-up task' });
    assert.ok(run.taskKey, JSON.stringify(run));
    assert.equal(run.previousReport?.delivered, false);
    for (const notice of [progress, ask, unknown, final]) {
      const row = f.store.submissionForDelivery(notice.id);
      assert.equal(row.state, 'consumed');
      assert.equal(row.delivery.state, 'blocked');
      assert.equal(row.delivery.error.code, 'delivery-unconfirmed');
      assert.equal(row.delivery.error.reason, 'unconfirmed');
    }
    assert.equal(f.store.storedReportBody(f.ownerId, child.key, progress.id).body, 'Older progress');
    assert.equal(f.store.storedReportBody(f.ownerId, child.key, final.id).body, reportText);
    assert.equal((await f.service.readReport({ taskKey: child.key }, f.extra)).text, reportText);
    const prior = f.store.historyTask(child.agentId, child.task.taskId);
    assert.equal(prior.questionNotices[submissionRef(ask.id)].state, 'blocked');
    assert.ok(prior.reports.every(report => report.delivery.state === 'blocked'));
    await f.poll(child);
    assert.equal(f.get(child).task.message, 'Follow-up task');
    assert.equal(f.get(child).task.dispatches.at(-1)?.accepted, true);
  });
}

for (const end of ['failed', 'cancelled']) {
  test('an open once member retains outstanding progress and questions on resume after ' + end, async t => {
    const f = await fixture(t);
    const member = f.seed('worker', { lifetime: 'once' });
    const progress = f.row(member, 'report', 'Progress');
    const question = f.row(member, 'ask', 'Which format?');
    f.finish(member, progress, question);
    f.save(member, record => {
      record.state = record.task.state = end;
      delete record.task.result;
    });
    const assign = await publicRun(t, f);
    assert.ok((await assign({ name: member.name, message: 'Resume' })).taskKey);
    const current = f.get(member);
    assert.equal(current.sessionId, member.sessionId);
    assert.equal(current.lifetime, 'once');
    assert.notEqual(current.task.taskId, member.task.taskId);
    assert.equal(f.store.storedReportBody(f.ownerId, member.key, progress.id).body, progress.message);
    for (const row of [progress, question]) assert.equal(f.store.submissionForDelivery(row.id).delivery.error.reason, 'unconfirmed');
  });
}

test('once members already marked for cleanup keep their original task', async t => {
  const f = await fixture(t);
  const assign = await publicRun(t, f);
  for (const flag of ['autoCleanupPending', 'autoCleanupHeld']) {
    const member = f.seed(flag, { lifetime: 'once' });
    f.save(member, record => {
      record.state = 'idle';
      record.task.state = 'completed';
      record.task[flag] = true;
    });
    await assert.rejects(assign({ name: member.name, message: 'Next task' }), /closing/);
    assert.equal(f.get(member).task.taskId, member.task.taskId);
  }
});

test('a failed rollover transaction leaves the old notices claimable and can be retried', async t => {
  const f = await fixture(t);
  const member = f.seed('worker');
  const progress = f.row(member, 'report', 'Progress');
  const final = f.row(member, 'report', reportText, { final: true });
  f.finish(member, progress, final);
  const assign = await publicRun(t, f);
  f.store.db.exec(`CREATE TRIGGER reject_rollover BEFORE UPDATE OF delivery ON submissions
    WHEN OLD.final=1 AND json_extract(NEW.delivery,'$.error.code')='delivery-unconfirmed'
    BEGIN SELECT RAISE(ABORT,'rollover interrupted'); END`);
  const input = { name: member.name, message: 'Next task' };
  await assert.rejects(assign(input), /rollover interrupted/);
  assert.equal(f.get(member).task.taskId, member.task.taskId);
  assert.ok(f.get(member).task.reports.every(report => report.delivery.state === 'pull_ready'));
  for (const row of [progress, final]) assert.equal(f.store.submissionForDelivery(row.id).delivery.state, 'pull_ready');
  f.store.db.exec('DROP TRIGGER reject_rollover');
  assert.ok((await assign(input)).taskKey);
  assert.equal(f.store.submissionDebt(member.agentId, member.task.taskId), 0);
  assert.equal(f.store.storedReportBody(f.ownerId, member.key, final.id).body, reportText);
});

test('FAC_run refuses a finished once member and an active tree with an unreleased final', async t => {
  const f = await fixture(t);
  const once = f.seed('reviewer', { lifetime: 'once' });
  const final = f.row(once, 'report', reportText, { final: true });
  f.finish(once, final);
  const assign = await publicRun(t, f);
  await assert.rejects(assign({ name: once.name, message: 'Second task' }), /closing/);
  await assert.rejects(f.service.run({ name: once.name, message: 'Second task', lifetime: 'persistent' }, f.extra), /closing/);
  assert.equal(f.get(once).lifetime, 'once');
  assert.equal(f.store.submissionForDelivery(final.id).delivery.state, 'pull_ready');

  const lead = f.seed('lead');
  const child = f.seed('worker', { parent: lead });
  const waiting = await f.callback(lead, { kind: 'report', final: true, message: reportText });
  f.worker.get(lead.agentId).running = false;
  await f.poll(lead);
  assert.equal(f.get(lead).task.reports.find(report => report.final).delivery.waitingForTree, true);
  await assert.rejects(assign({ name: lead.name, message: 'Second task' }), /submitted its final report/);
  assert.equal(f.get(lead).task.taskId, lead.task.taskId);
  assert.equal(f.get(child).state, 'running');
  assert.ok(!['delivered', 'blocked'].includes(f.store.submissionForDelivery(waiting).delivery.state));
});

for (const lifetime of ['persistent', 'once']) {
  test('a stale task mirror heals to the committed final and settles a leftover ask: ' + lifetime, async t => {
    const f = await fixture(t);
    const child = f.seed('worker', { lifetime });
    const ask = f.row(child, 'ask', 'Legacy unanswered question');
    const final = f.row(child, 'report', reportText, { final: true });
    f.finish(child, ask, final);
    const previous = f.get(child);
    const delivered = { ...final.delivery, state: 'delivered', deliveredAt: new Date().toISOString(),
      pullAck: { ownerId: f.ownerId, callerAgentId: null } };
    // Model the two writers independently, with the completed final's durable row
    // winning before the old agent body is written back.
    f.store.db.prepare("UPDATE submissions SET delivery=? WHERE id=?").run(JSON.stringify(delivered), final.id);
    f.store.db.prepare("UPDATE agents SET body=? WHERE id=?").run(JSON.stringify(previous), child.agentId);
    f.store.touched(child.agentId);
    if (lifetime === 'persistent') {
      await f.service.monitorScan({ sweep: true });
      await f.service.drainPolls();
      const current = f.get(child);
      assert.equal(current.state, 'idle');
      assert.deepEqual(current.task.reports[0].delivery, delivered);
      assert.equal(current.task.questionNotices[submissionRef(ask.id)].supersededByFinal, final.id);
    } else {
      const result = await f.wait({ names: [child.name] });
      assert.equal(result.events[0]?.message, reportText);
      await f.service.flushSettlements();
      assert.equal(f.get(child), undefined);
      assert.deepEqual(f.destroyed, [child.name]);
    }
    assert.equal(f.store.submissionForDelivery(ask.id)?.delivery.supersededByFinal ?? final.id, final.id);
    assert.equal(f.store.submissionDebt(child.agentId, child.task.taskId), 0);
  });
}

test('FAC_run recognizes a durable receipt before it assigns the next round', async t => {
  const f = await fixture(t);
  const child = f.seed('worker');
  const final = f.row(child, 'report', reportText, { final: true });
  f.finish(child, final);
  const notice = { ...final.delivery, state: 'delivered', deliveredAt: new Date().toISOString(),
    pullAck: { ownerId: f.ownerId, callerAgentId: null } };
  assert.ok(f.store.saveSubmissionDelivery(final.id, notice));
  assert.equal(f.get(child).task.reports[0].delivery.state, 'pull_ready');
  const assign = await publicRun(t, f);
  const result = await assign({ name: 'once:' + child.name, message: 'Next round' });
  assert.equal(result.previousReport.delivered, true);
  assert.equal(f.get(child).lifetime, 'once');
  assert.deepEqual(f.store.historyTask(child.agentId, child.task.taskId).reports[0].delivery, notice);
});

test('the monitor repairs a blocked submission that still looks pull-ready in the task', async t => {
  const f = await fixture(t);
  const child = f.seed('worker');
  const final = f.row(child, 'report', reportText, { final: true });
  f.finish(child, final);
  const blocked = { ...final.delivery, state: 'blocked', error: { code: 'delivery-expired' } };
  assert.ok(f.store.saveSubmissionDelivery(final.id, blocked));
  await f.service.monitorScan({ sweep: false });
  await f.service.drainPolls();
  assert.equal(f.get(child).state, 'idle');
  assert.deepEqual(f.get(child).task.reports[0].delivery, blocked);
});

test('pulling a final clears older question and progress debt before the receipt returns', async t => {
  const f = await fixture(t);
  const child = f.seed('worker');
  const ask = f.row(child, 'ask', 'Legacy unanswered question');
  const progress = f.row(child, 'report', 'Older progress');
  const final = f.row(child, 'report', reportText, { final: true });
  f.finish(child, ask, progress, final);
  const result = await f.wait({});
  assert.equal(result.events[0]?.message, reportText);
  assert.equal(f.get(child).state, 'idle');
  assert.equal(f.store.submissionDebt(child.agentId, child.task.taskId), 0);
  for (const row of [ask, progress]) {
    assert.equal(f.store.submissionForDelivery(row.id).delivery.supersededByFinal, final.id);
  }
  const run = await f.service.run({ name: child.name, message: 'Next round' }, f.extra);
  assert.ok(run.taskKey);
});
