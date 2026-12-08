import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import * as agyRunner from '../src/agy-cli-runner.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { RosterStore } from '../src/roster-store.mjs';

async function makeTempDir(t, prefix = 'v22-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  let cleanup;
  t.after(async () => {
    try { await cleanup?.(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  return { dir, beforeCleanup: callback => { cleanup = callback; } };
}

function agyExtra(conversationId, workspace) {
  return {
    [TRUSTED_CALLER]: {
      source: 'antigravity',
      conversationId,
      workspace,
    },
  };
}

function createGovernanceMockAdapters({ getActiveProfile = () => 'prof-acc-A' } = {}) {
  const dispatches = [];
  const liveStates = new Map();
  const changedFilesByAgent = new Map();

  function makeAdapter(targetName, provider, models) {
    return (record, deps) => {
      const load = deps.load ?? (() => record);
      const readState = () => ({ seq: 0, requests: {}, answers: {}, answered: [], ...(deps.readNativeState?.() ?? {}) });
      const saveState = val => deps.writeNativeState(val);

      async function submissions(val) {
        const taskId = load().task?.taskId;
        const { questions = [], reports = [] } = await deps.readParentSubmissions();
        return {
          questions: questions
            .filter(q => q.taskId === taskId)
            .map(q => (val.answered.includes(q.id) ? { ...q, state: 'answered' } : q)),
          reports: reports.filter(r => r.taskId === taskId),
        };
      }

      return {
        target: targetName,
        labels: { host: targetName, bridge: `Mock ${targetName}` },
        requiredMethods: BACKEND_METHODS,
        async probe() {
          const profileId = getActiveProfile(targetName, load());
          return {
            identity: {
              application: targetName,
              ...(profileId ? { profileId } : {}),
            },
            methods: BACKEND_METHODS,
            treeProtocol: 1,
            reportProtocol: 1,
          };
        },
        async create() {
          const cur = load();
          const val = readState();
          const profileId = getActiveProfile(targetName, cur);
          if (targetName === 'codex-cli' && !val.threadId) {
            val.threadId = `thread-${cur.name}-${Math.random().toString(36).slice(2, 8)}`;
          }
          if (targetName === 'claude-cli' && !val.sessionId) {
            val.sessionId = `claude-${cur.name}-${Math.random().toString(36).slice(2, 8)}`;
          }
          if (profileId) val.profileId = profileId;
          saveState(val);
          return { sessionId: cur.sessionId, modelRequestsStarted: 0 };
        },
        async beginTask() {
          const val = readState();
          const taskId = load().task?.taskId;
          if (val.taskId !== taskId) {
            val.taskId = taskId;
            val.answered = [];
            val.answers = {};
            saveState(val);
          }
          return { treeProtocol: 1, reportProtocol: 1, throughSeq: val.seq };
        },
        async observe() {
          const cur = load();
          const val = readState();
          const info = liveStates.get(cur.agentId) ?? { running: false, stalled: false, activity: 'idle' };
          const running = info.running === true;
          const activity = running ? (info.activity ?? '2s前 · 运行中') : 'idle';
          const changes = changedFilesByAgent.get(cur.agentId) ?? [];
          return {
            sessionId: cur.sessionId,
            taskId: cur.task?.taskId,
            running,
            stalled: Boolean(running && info.stalled),
            activity,
            throughSeq: val.seq,
            currentModel: val.currentModel ?? null,
            modelSelectionObserved: false,
            changes,
            coverage: { source: targetName, complete: false, note: 'mock' },
            ...(await submissions(val)),
            tree: {
              settled: !running,
              running,
              nodes: [{
                sessionId: cur.sessionId,
                parentSessionId: null,
                name: cur.name,
                status: running ? 'running' : 'idle',
                activity,
                changes,
                coverage: 'mock',
              }],
            },
          };
        },
        async history() {
          const cur = load();
          return {
            messages: [{ role: 'assistant', text: `History of ${cur.name}` }],
            hasMore: false,
          };
        },
        async answer({ answerId, message }) {
          const val = readState();
          const pending = (await submissions(val)).questions.filter(q => q.state === 'pending');
          if (!pending.length) {
            throw Object.assign(new Error('No pending question'), { code: 'question-not-pending' });
          }
          const ids = pending.map(q => q.id);
          val.answered.push(...ids);
          const res = { consumedQuestionIds: ids, continuation: `Parent answer:\n${message}` };
          val.answers[answerId] = res;
          saveState(val);
          return res;
        },
        async deliver({ requestId, message, model }) {
          const cur = load();
          const val = readState();
          const activeProfile = getActiveProfile(targetName, cur);
          if (val.profileId && activeProfile && val.profileId !== activeProfile) {
            throw Object.assign(new Error('Session belongs to previous account profile'), {
              code: targetName === 'claude-cli' ? 'claude-session-not-found' : 'codex-thread-not-found',
              terminal: true,
            });
          }
          val.started = true;
          val.active = requestId;
          if (activeProfile) val.profileId = activeProfile;
          val.currentModel = model
            ? { provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
            : null;
          val.requests[requestId] = { status: 'accepted', taskId: cur.task?.taskId, afterSeq: val.seq, model };
          saveState(val);
          liveStates.set(cur.agentId, { running: true, requestId, taskId: cur.task?.taskId });
          dispatches.push({
            agentId: cur.agentId,
            name: cur.name,
            target: targetName,
            requestId,
            taskId: cur.task?.taskId,
            message,
            threadId: val.threadId ?? val.sessionId ?? null,
            profileId: val.profileId ?? null,
          });
          return {
            accepted: true,
            status: 'accepted',
            afterSeq: val.seq,
            ...(model?.model ? { actualModel: model.model } : {}),
            ...(model?.reasoningEffort ? { actualEffort: model.reasoningEffort, actualEffortSource: 'host-readback' } : {}),
          };
        },
        async receipt({ requestId }) {
          const val = readState();
          const req = val.requests[requestId];
          return req ? {
            status: req.status,
            afterSeq: req.afterSeq,
            ...(req.model?.model ? { actualModel: req.model.model } : {}),
            ...(req.model?.reasoningEffort ? { actualEffort: req.model.reasoningEffort, actualEffortSource: 'host-readback' } : {}),
            result: { accepted: true, requestId },
          } : undefined;
        },
        async turn() {
          const cur = load();
          const info = liveStates.get(cur.agentId);
          if (info?.running) return { state: 'running', correlation: 'request-id' };
          if (info?.failed) {
            return {
              state: 'ended',
              correlation: 'request-id',
              completionReason: { kind: 'failed', message: info.errorMessage ?? 'CLI process interrupted' },
              failure: { code: info.errorCode ?? 'cli-process-crashed', message: info.errorMessage ?? 'CLI process interrupted' },
              endSeq: 1,
            };
          }
          return { state: 'ended', correlation: 'request-id', completionReason: { kind: 'completed' }, endSeq: 1 };
        },
        async models() {
          return {
            default: { provider, model: models[0].id, reasoningEffort: models[0].defaultEffort },
            routableProviders: [provider],
            groups: [{ id: provider, provider, models }],
          };
        },
        async model() { return readState().currentModel ?? null; },
        async selectModel() { throw Object.assign(new Error('unsupported'), { code: 'model-selection-unsupported' }); },
        async cancel() {
          liveStates.set(load().agentId, { running: false });
          return { cancelRequested: true };
        },
        async destroy() {
          liveStates.set(load().agentId, { running: false });
          return { destroyed: true, nativeSessionRetained: true };
        },
        async cursor() { return { throughSeq: readState().seq }; },
      };
    };
  }

  const codexModels = [
    { id: 'gpt-6.1-terra', name: 'GPT-6.1-Terra', defaultEffort: 'high', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', defaultEffort: 'high', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ];
  const claudeModels = [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', defaultEffort: 'max', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ];

  return {
    adapters: {
      'codex-cli': makeAdapter('codex-cli', 'openai', codexModels),
      'claude-cli': makeAdapter('claude-cli', 'claude-cli', claudeModels),
    },
    dispatches,
    liveStates,
    changedFilesByAgent,
  };
}

function makeScopedForTest(stateDir, workspace, mock, extraConfig = {}) {
  return createScopedAgents(
    {
      workspace,
      stateDirectory: stateDir,
      disabledTargets: ['dsh'],
      idleSessionCleanup: false,
      ...extraConfig,
    },
    {
      backendAdapters: mock.adapters,
      ensureSharedMonitor: async () => true,
      monitorAlive: async () => true,
      captureFiles: async () => ({ available: false, reason: 'disabled-in-unit-test' }),
    },
  );
}

test('CLI supplement lookup uses the current roster identity and caller transaction', () => {
  const store = new RosterStore(':memory:');
  const record = { ownerId: 'owner', agentId: 'agent', sessionId: 'session', task: { taskId: 'task' } };
  const requestId = 'current';
  try {
    store.db.exec('BEGIN IMMEDIATE');
    const insert = store.db.prepare(`INSERT INTO supplements
      (requestId,owner,agent,session,task,message,status,created) VALUES (?,?,?,?,?,'input',?,'now')`);
    insert.run(requestId, 'owner', 'agent', 'session', 'task', 'sending');
    insert.run('other-owner', 'other', 'agent', 'session', 'task', 'queued');
    insert.run('other-agent', 'owner', 'other', 'session', 'task', 'queued');
    insert.run('other-session', 'owner', 'agent', 'other', 'task', 'queued');
    insert.run('other-task', 'owner', 'agent', 'session', 'other', 'queued');
    insert.run('next', 'owner', 'agent', 'session', 'task', 'accepted');
    assert.equal(store.hasUndeliveredCliSupplement(record, requestId), false);

    const update = store.db.prepare("UPDATE supplements SET status=? WHERE requestId='next'");
    for (const status of ['queued', 'sending', 'unknown']) {
      update.run(status);
      assert.equal(store.hasUndeliveredCliSupplement(record, requestId), true, status);
    }
    update.run('blocked');
    assert.equal(store.hasUndeliveredCliSupplement(record, requestId), false);
    store.db.exec('ROLLBACK');
    assert.equal(store.supplement('next'), undefined);
  } finally {
    store.close();
  }
});

test('auto adopt revalidates each subtree inside the write transaction', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'adopt-transaction-');
  const ws = path.join(dir, 'workspace');
  const state = path.join(dir, 'state');
  await mkdir(ws);
  const scoped = makeScopedForTest(state, ws, createGovernanceMockAdapters());
  const peer = new RosterStore(scoped.store.location);
  beforeCleanup(async () => { await scoped.drainPolls(); scoped.close(); peer.close(); });
  const oldCaller = agyExtra('old-team', ws);
  const newCaller = agyExtra('new-team', ws);
  const oldOwner = ownerIdForSource('antigravity', 'old-team');
  const newOwner = ownerIdForSource('antigravity', 'new-team');
  const now = new Date().toISOString();
  const insert = (agentId, ownerId, name, parentAgentId) => scoped.store.insert({
    agentId, ownerId, name, parentAgentId, sessionId: `session-${agentId}`,
    target: 'codex-cli', lifetime: 'persistent', state: 'idle', workspace: ws, createdAt: now,
  });
  insert('busy-root', oldOwner, 'a-busy');
  insert('busy-child', oldOwner, 'a-child', 'busy-root');
  insert('free-root', oldOwner, 'b-free');
  insert('free-child', oldOwner, 'b-child', 'free-root');
  insert('new-parent', newOwner, 'destination');
  insert('collision', newOwner, 'b-free');
  await scoped.postBoard({ message: 'keep the old team note' }, oldCaller);

  const transfer = scoped.store.transferAgentsToOwner.bind(scoped.store);
  let raced = false;
  scoped.store.transferAgentsToOwner = (ids, ...args) => {
    if (!raced) {
      raced = true;
      const changed = peer.get('busy-child');
      changed.worktreeMerge = { stage: 'applying' };
      peer.save(changed);
    }
    return transfer(ids, ...args);
  };
  const result = await scoped.manageTeam({ action: 'adopt', target: 'auto', parent: 'destination' }, newCaller);
  assert.equal(raced, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.adoptedNames.sort(), ['b-child', 'b-free1']);
  assert.equal(peer.get('busy-root').ownerId, oldOwner);
  assert.equal(peer.get('busy-root').parentAgentId, undefined);
  assert.equal(peer.get('busy-child').parentAgentId, 'busy-root');
  assert.equal(peer.get('free-root').parentAgentId, 'new-parent');
  assert.equal(peer.get('free-root').ownerId, newOwner);
  assert.equal(peer.get('free-child').parentAgentId, 'free-root');
  assert.equal((await scoped.readBoard({}, oldCaller)).messages.length, 1);
  assert.equal((await scoped.readBoard({}, newCaller)).messages.length, 0);
});

for (const scenario of [
  { target: 'agy-cli', label: 'known native usage', known: true, first: 160, total: 220 },
  { target: 'agy-cli', label: 'unknown native usage', known: false, first: undefined, total: 60 },
  { target: 'codex-cli', label: 'Codex legacy usage', first: 1160 },
  { target: 'claude-cli', label: 'Claude legacy usage', first: 1160 },
]) {
  test(`explicit resume accounting: ${scenario.label}`, async t => {
    const { dir, beforeCleanup } = await makeTempDir(t, 'resume-accounting-');
    const ws = path.join(dir, 'workspace');
    await mkdir(ws);
    const mock = createGovernanceMockAdapters({ getActiveProfile: () => null });
    const isAgy = scenario.target === 'agy-cli';
    const conversationId = 'fixture-native-conversation';
    const requestId = 'previous-request';
    const taskId = 'previous-task';
    const nativeSample = async (id, task, previousConversation, tokens) => {
      const { AGY_TURN_FILES, applyAgyLine, createAgyTurnState, readAgyArchivedUsage } = agyRunner;
      const root = path.join(dir, 'native-frames', id);
      await mkdir(root, { recursive: true });
      const turn = { requestId: id, taskId: task, conversationId: previousConversation, resume: Boolean(previousConversation) };
      const line = JSON.stringify({ event: 'result', result: { conversation_id: conversationId, status: 'SUCCESS',
        response: 'fixture', usage: { total_tokens: tokens } } });
      const state = createAgyTurnState(turn);
      applyAgyLine(state, line);
      Object.assign(state, { state: 'ended', phase: 'exited' });
      await writeFile(path.join(root, AGY_TURN_FILES.turn), JSON.stringify(turn));
      await writeFile(path.join(root, AGY_TURN_FILES.stdout), `${line}\n`);
      await writeFile(path.join(root, AGY_TURN_FILES.state), JSON.stringify(state));
      return readAgyArchivedUsage(root, id, task);
    };
    const oldSample = isAgy ? await nativeSample(requestId, taskId, scenario.known ? null : conversationId, 160) : undefined;
    if (isAgy) mock.adapters['agy-cli'] = (record, deps) => {
      const fake = mock.adapters['codex-cli'](record, deps);
      const native = createAgyCliBackend(record, { ...deps,
        readNativeState: () => ({ ...deps.readNativeState(), active: undefined }),
      });
      return { ...fake, target: 'agy-cli',
        probe: async () => ({ ...await fake.probe(), identity: { application: 'agy-cli' } }),
        models: async () => {
          const provider = 'antigravity';
          const model = { id: 'fixture-model', name: 'Fixture model', reasoningEfforts: ['low'], defaultEffort: 'low' };
          return { default: { provider, model: model.id }, routableProviders: [provider],
            groups: [{ id: provider, provider, models: [model] }] };
        },
        observe: async () => {
          const out = await fake.observe();
          const { agentUsage, usage, usageDetails } = await native.observe();
          return { ...out, agentUsage, usage, usageDetails };
        },
        deliver: async input => {
          const receipt = await fake.deliver(input);
          const readback = await nativeSample(input.requestId, deps.load().task.taskId, conversationId, 220);
          const state = deps.readNativeState();
          state.requests[input.requestId].usageSample = readback;
          deps.writeNativeState(state);
          return receipt;
        },
      };
    };
    const scoped = makeScopedForTest(path.join(dir, 'state'), ws, mock);
    beforeCleanup(async () => { await scoped.drainPolls(); scoped.close(); });
    const boss = { ...agyExtra('resume-accounting', ws), contract: '2.6' };
    const ownerId = ownerIdForSource('antigravity', 'resume-accounting');
    const member = { agentId: 'fixture-member', ownerId, name: 'member', sessionId: 'fixture-session',
      target: scenario.target, workspace: ws, rootWorkspace: ws, created: true, lifetime: 'persistent', state: 'failed',
      createdAt: new Date().toISOString(), historicalUsage: { totalTokens: 1000 }, usage: { totalTokens: 1160 },
      task: { taskId, requestId, state: 'failed', message: 'Previous task', usage: { totalTokens: 160 },
        dispatches: [{ requestId, state: 'failed', accepted: true }], answers: [] },
    };
    scoped.store.insert(member);
    scoped.store.saveBackendState(member.agentId, { seq: 1, ...(isAgy ? { conversationId } : {}),
      requests: { [requestId]: { taskId, status: 'accepted', usage: { totalTokens: 160 },
        ...(oldSample ? { usageSample: oldSample } : {}), terminal: { endSeq: 1 } } } });

    const send = scoped.send.bind(scoped);
    let firstReads = 0;
    scoped.send = async (...args) => {
      firstReads++;
      const idle = scoped.store.get(member.agentId);
      assert.equal(idle.task, undefined, 'first read occurs before assigning a new task');
      const summary = await scoped.inspect({ name: member.name, view: 'summary' }, boss);
      assert.equal(summary.usage?.totalTokens, scenario.first, 'first public member total');
      assert.equal(idle.historicalUsage?.totalTokens, isAgy ? undefined : 1160);
      return send(...args);
    };
    const result = await scoped.manageTeam({ action: 'resume', name: member.name, message: 'Continue the task' }, boss);
    assert.equal(result?.mode, 'native-resume', JSON.stringify(result));
    assert.equal(firstReads, 1);
    assert.equal(scoped.store.historyFor(member.agentId).find(item => item.taskId === taskId).usage.totalTokens, 160);
    if (isAgy) {
      for (let i = 0; i < 2; i++) {
        await scoped.poll(member.agentId);
        const record = scoped.store.get(member.agentId);
        assert.equal(record.usage?.totalTokens, scenario.total, 'member tokens after native refresh');
        assert.equal(record.task?.usage?.totalTokens, 60, 'only the new request delta belongs to the new task');
        assert.equal(record.historicalUsage, undefined);
      }
    }
  });
}

test('resuming a Claude member hands off its prior task when the active Home has changed', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'claude-handoff-');
  const homes = [path.join(dir, 'primary'), path.join(dir, 'backup')];
  for (const home of homes) {
    await mkdir(home);
    await writeFile(path.join(home, '.credentials.json'), '{}');
  }
  const configFile = path.join(dir, 'config.json');
  const config = { configFile, workspace: dir, claudeConfigDir: homes[0], claudeFallbackHomes: homes.slice(1),
    cliRoutes: { 'claude-cli': 'direct' } };
  await writeFile(configFile, JSON.stringify(config));
  await writeFile(path.join(dir, 'claude-homes-state.json'), JSON.stringify({ activeHome: homes[1] }));
  const mock = createGovernanceMockAdapters({ getActiveProfile: () => null });
  const scoped = makeScopedForTest(path.join(dir, 'state'), dir, mock, config);
  beforeCleanup(async () => { await scoped.drainPolls(); scoped.close(); });
  const ownerId = ownerIdForSource('antigravity', 'home-handoff');
  const member = { agentId: 'member', ownerId, name: 'member', sessionId: 'logical-session',
    target: 'claude-cli', workspace: dir, rootWorkspace: dir, created: true, lifetime: 'persistent',
    state: 'failed', createdAt: new Date().toISOString(),
    task: { taskId: 'prior', requestId: 'prior-request', state: 'failed', message: 'Inspect project metadata',
      dispatches: [{ requestId: 'prior-request', state: 'failed', accepted: true }], answers: [] } };
  scoped.store.insert(member);
  scoped.store.saveBackendState(member.agentId, { seq: 1, sessionId: 'old-native-session',
    claudeConfigDir: homes[0], requests: {} });
  const result = await scoped.manageTeam({ action: 'resume', name: member.name, message: 'Continue the inspection' },
    { ...agyExtra('home-handoff', dir), contract: '2.6' });
  assert.equal(result.mode, 'handoff-new-account', JSON.stringify(result));
  assert.equal(scoped.store.backendState(member.agentId).claudeConfigDir, homes[1]);
  assert.match(scoped.store.get(member.agentId).task.message, /Inspect project metadata/);
});
