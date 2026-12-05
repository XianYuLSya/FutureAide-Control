import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { MONITOR_LEASE } from '../src/shared-monitor.mjs';

const execFileAsync = promisify(execFile);
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliScript = path.join(pluginRoot, 'src', 'cli.mjs');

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

function leadExtra(record) {
  return {
    [TRUSTED_CALLER]: {
      source: 'managed-cli',
      parentAgentId: record.agentId,
      ownerId: record.ownerId,
      workspace: record.rootWorkspace ?? record.workspace,
      target: record.target,
      callerTaskId: record.task.taskId,
      callerRequestId: record.task.dispatches.at(-1).requestId,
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

test('1. cross-session whole-team adopt + veteran stub revival + strays & sweep', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'adopt-stub-');
  const ws = path.join(dir, 'workspace');
  await mkdir(ws, { recursive: true });
  const mock = createGovernanceMockAdapters();
  const scoped = makeScopedForTest(path.join(dir, 'state'), ws, mock);
  beforeCleanup(async () => {
    await scoped.drainPolls();
    scoped.close();
  });

  const oldBoss = agyExtra('conv-old-session', ws);
  const newBoss = agyExtra('conv-new-session', ws);

  // Old Boss creates team-1 (persistent) and child member-1 (paused on ask_parent), plus a finished helper-1 stub
  const tlRun = await scoped.run({ name: 'team-1', lifetime: 'persistent', message: '拆解后端模块' }, oldBoss);
  await scoped.poll(scoped.store.named(ownerIdForSource('antigravity', 'conv-old-session'), tlRun.name).agentId);
  const tlRec = scoped.store.named(ownerIdForSource('antigravity', 'conv-old-session'), 'team-1');
  scoped.store.submitParentMessage(tlRec.agentId, { kind: 'report', message: '已完成拆解，准备派出member-1', final: false });
  await scoped.poll(tlRec.agentId);

  const activeLead = scoped.store.get(tlRec.agentId);
  assert.equal(mock.liveStates.get(tlRec.agentId).running, true);
  assert.equal(activeLead.state, 'running');
  const beRun = await scoped.run({ name: 'member-1', message: '实现订单仓储层' }, leadExtra(activeLead));
  const beRec = scoped.store.list().find(r => r.name === beRun.name);
  await scoped.poll(beRec.agentId);
  mock.liveStates.set(beRec.agentId, { running: false });
  scoped.store.submitParentMessage(beRec.agentId, { kind: 'ask', message: '订单号前缀用 ORD 还是 PAY？', final: false });
  await scoped.poll(beRec.agentId);

  // Pause the lead on an unanswered question before aging the old session.
  scoped.store.submitParentMessage(tlRec.agentId, { kind: 'ask', message: '子任务完成后安排联调吗？', final: false });
  mock.liveStates.set(tlRec.agentId, { running: false });
  await scoped.poll(tlRec.agentId);
  assert.equal(scoped.store.get(tlRec.agentId).state, 'awaiting_input');

  // Post a message on the old session's team board
  await scoped.postBoard({ message: '老会话黑板纪要：接口冻结在 v2' }, oldBoss);

  // Save a finished veteran stub (helper-1) under old Boss with a resumable sessionId
  const oldOwnerId = ownerIdForSource('antigravity', 'conv-old-session');
  scoped.store.saveAgentStub({
    agentId: 'agent-fe-veteran-1',
    rootOwnerId: oldOwnerId,
    ownerId: oldOwnerId,
    name: 'helper-1',
    agentPath: 'helper-1',
    target: 'claude-cli',
    workspace: ws,
    resumeSessionId: 'claude-sess-veteran-99',
    model: 'claude-opus-5-5',
    lastTaskSummary: '已完成登录页 UI',
  });

  // Backdate old session timestamps by 40 minutes so strays scanner marks them as stale-session strays
  const staleIso = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  const oldOwnerDoc = scoped.store.owner(oldOwnerId);
  scoped.store.db.prepare('UPDATE owners SET body=? WHERE id=?').run(
    JSON.stringify({ ...oldOwnerDoc, createdAt: staleIso }),
    oldOwnerId,
  );
  for (const id of [tlRec.agentId, beRec.agentId]) {
    const r = scoped.store.get(id);
    scoped.store.db.prepare('UPDATE agents SET body=? WHERE id=?').run(
      JSON.stringify({ ...r, createdAt: staleIso, updatedAt: staleIso }),
      id,
    );
    scoped.store.touched(id);
  }

  const strayCheck = await scoped.manageTeam({ action: 'strays' }, newBoss);
  assert.equal(strayCheck.ok, true);
  assert.equal(strayCheck.total, 2);
  assert.deepEqual(strayCheck.strays.map(s => s.name).sort(), ['member-1', 'team-1'].sort());
  assert.equal(strayCheck.strays.every(s => s.strayReason === 'stale-session'), true);

  // New Boss runs whole-project adopt -> transfers team, task_keys, board messages, and stubs!
  const adopted = await scoped.manageTeam({ action: 'adopt', target: 'auto', timeout: 48 }, newBoss);
  assert.equal(adopted.ok, true);
  assert.equal(adopted.mode, 'project');
  assert.equal(adopted.adoptedCount, 2);
  assert.equal(adopted.boardMessagesTransferred, 1);
  assert.equal(adopted.stubsTransferred, 1);
  for (const id of [tlRec.agentId, beRec.agentId]) {
    assert.equal(scoped.store.get(id).turnTimeoutMinutes, undefined);
  }

  // Verify new Boss sees the transferred board, team hierarchy, and can wait on old taskKey
  const boardAfter = await scoped.readBoard({}, newBoss);
  assert.equal(boardAfter.messages.length, 1);
  assert.match(boardAfter.messages[0].text, /老会话黑板纪要/);

  const waitQuestion = await scoped.wait({ taskKeys: [beRun.taskKey], timeoutSeconds: 1 }, newBoss);
  assert.equal(waitQuestion.events.some(e => e.type === 'question' && e.message.includes('ORD 还是 PAY')), true);

  // Revive finished veteran stub helper-1 with a continuation task -> preserves claude-sess-veteran-99!
  const revived = await scoped.manageTeam({
    action: 'adopt',
    target: 'helper-1',
    message: '把按钮圆角统一改成 8px',
  }, newBoss);
  assert.equal(revived.ok, true);
  assert.equal(revived.mode, 'revived-stub');
  assert.equal(revived.revived, true);
  assert.equal(revived.resumedSession, true);
  assert.ok(revived.taskKey);

  const revivedRec = scoped.store.named(ownerIdForSource('antigravity', 'conv-new-session'), 'helper-1');
  assert.equal(revivedRec.task.turnTimeoutMinutes, undefined);
  await scoped.poll(revivedRec.agentId);
  const feNative = scoped.store.backendState(revivedRec.agentId);
  assert.equal(feNative.sessionId, 'claude-sess-veteran-99');
  assert.equal(mock.dispatches.at(-1).message, '把按钮圆角统一改成 8px');

  // Create an orphan broken-parent stray and verify sweep cleans it without touching active team
  scoped.store.insert({
    agentId: 'agent-broken-stray',
    ownerId: oldOwnerId,
    sessionId: 'sess-broken',
    name: 'unlinked-1',
    lifetime: 'once',
    target: 'codex-cli',
    workspace: ws,
    parentAgentId: 'agent-deleted-ghost-parent',
    state: 'failed',
    createdAt: staleIso,
    updatedAt: staleIso,
    history: [],
  });
  const brokenStrays = await scoped.manageTeam({ action: 'strays' }, newBoss);
  assert.equal(brokenStrays.strays.some(s => s.name === 'unlinked-1' && s.strayReason === 'broken-parent'), true);

  const swept = await scoped.manageTeam({ action: 'sweep' }, newBoss);
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.sweptNames, ['unlinked-1']);
  assert.equal(scoped.store.get('agent-broken-stray'), undefined);
  assert.ok(scoped.store.get(beRec.agentId), 'Adopted active team member must survive sweep');
});

test('2. kick(keepChildren:true 撤将留兵 vs keepChildren:false 斩立决) and reparent with cycle guard', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'kick-reparent-');
  const ws = path.join(dir, 'workspace');
  await mkdir(ws, { recursive: true });
  const mock = createGovernanceMockAdapters();
  const scoped = makeScopedForTest(path.join(dir, 'state'), ws, mock);
  beforeCleanup(async () => {
    await scoped.drainPolls();
    scoped.close();
  });

  const boss = agyExtra('conv-kick-boss', ws);
  const bossOwnerId = ownerIdForSource('antigravity', 'conv-kick-boss');

  await scoped.run({ name: 'team-1', message: '带一队' }, boss);
  await scoped.run({ name: 'team-2', message: '带二队' }, boss);
  const tl1 = scoped.store.named(bossOwnerId, 'team-1');
  const tl2 = scoped.store.named(bossOwnerId, 'team-2');
  await scoped.poll(tl1.agentId);
  await scoped.poll(tl2.agentId);

  const lead = leadExtra(scoped.store.get(tl1.agentId));
  await scoped.run({ name: 'member-1', message: '做接口 A' }, lead);
  await scoped.run({ name: 'member-2', message: '做接口 B' }, lead);
  const be1 = scoped.store.named(bossOwnerId, 'member-1');
  const be2 = scoped.store.named(bossOwnerId, 'member-2');
  await scoped.poll(be1.agentId);
  await scoped.poll(be2.agentId);

  // Default kick (keepChildren: true) promotes member-1 & member-2 to Boss direct and only purges team-1
  const kickedKeep = await scoped.manageTeam({ action: 'kick', target: 'team-1', keepChildren: true }, boss);
  assert.equal(kickedKeep.ok, true);
  assert.equal(kickedKeep.keepChildren, true);
  assert.deepEqual(kickedKeep.removedNames, ['team-1']);
  assert.deepEqual(kickedKeep.promotedChildren.sort(), ['member-1', 'member-2'].sort());
  assert.equal(scoped.store.get(tl1.agentId), undefined);

  const be1After = scoped.store.get(be1.agentId);
  const be2After = scoped.store.get(be2.agentId);
  assert.equal(be1After.parentAgentId ?? null, null);
  assert.equal(be2After.parentAgentId ?? null, null);
  assert.equal(be1After.state, 'running');
  assert.equal(be2After.state, 'running');

  // Reparent member-2 under team-2
  const reparented = await scoped.manageTeam({ action: 'reparent', target: 'member-2', parent: 'team-2' }, boss);
  assert.equal(reparented.ok, true);
  assert.equal(reparented.parentName, 'team-2');
  assert.equal(reparented.agentPath, 'team-2/member-2');

  // Cycle check: cannot reparent team-2 under its own child team-2/member-2 or under itself
  await assert.rejects(
    () => scoped.manageTeam({ action: 'reparent', target: 'team-2', parent: 'team-2/member-2' }, boss),
    err => err?.code === 'reparent-cycle',
  );
  await assert.rejects(
    () => scoped.manageTeam({ action: 'reparent', target: 'team-2', parent: 'team-2' }, boss),
    err => err?.code === 'reparent-cycle',
  );

  // kick with keepChildren: false (斩立决) purges team-2 AND its descendant member-2, leaving member-1 untouched
  const kickedTree = await scoped.manageTeam({ action: 'kick', target: 'team-2', keepChildren: false }, boss);
  assert.equal(kickedTree.ok, true);
  assert.equal(kickedTree.keepChildren, false);
  assert.deepEqual(kickedTree.removedNames.sort(), ['member-2', 'team-2'].sort());
  assert.equal(scoped.store.get(tl2.agentId), undefined);
  assert.equal(scoped.store.get(be2.agentId), undefined);
  assert.equal(scoped.store.get(be1.agentId)?.state, 'running');
});

test('3. cross-level grandchild path addressing ("team-1/member-1") across answer/send/inspect/changes/cancel with disambiguation', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'grandchild-ctrl-');
  const ws = path.join(dir, 'workspace');
  await mkdir(ws, { recursive: true });
  const mock = createGovernanceMockAdapters();
  const scoped = makeScopedForTest(path.join(dir, 'state'), ws, mock);
  beforeCleanup(async () => {
    await scoped.drainPolls();
    scoped.close();
  });

  const boss = agyExtra('conv-grand-boss', ws);
  const bossOwnerId = ownerIdForSource('antigravity', 'conv-grand-boss');

  await scoped.run({ name: 'team-1', message: '一队推进' }, boss);
  await scoped.run({ name: 'team-2', message: '二队推进' }, boss);
  const tl1 = scoped.store.named(bossOwnerId, 'team-1');
  const tl2 = scoped.store.named(bossOwnerId, 'team-2');
  await scoped.poll(tl1.agentId);
  await scoped.poll(tl2.agentId);

  const tl1ChildExtra = leadExtra(scoped.store.get(tl1.agentId));

  await scoped.run({ name: 'member-1', message: '一队缓存实现' }, tl1ChildExtra);
  await scoped.run({ name: 'member-special', message: '一队专项压测' }, tl1ChildExtra);
  const other = agyExtra('conv-grand-adopted-owner', ws);
  await scoped.run({ name: 'member-1', message: '二队网关实现' }, other);
  const adopted = scoped.store.named(ownerIdForSource('antigravity', 'conv-grand-adopted-owner'), 'member-1');
  assert.equal(scoped.store.reparentAgent(adopted.agentId, tl2.agentId).parentAgentId, tl2.agentId);

  const tl1Be1 = scoped.store.childrenOf(tl1.agentId).find(c => c.name === 'member-1');
  const tl1Unique = scoped.store.childrenOf(tl1.agentId).find(c => c.name === 'member-special');
  const tl2Be1 = scoped.store.childrenOf(tl2.agentId).find(c => c.name === 'member-1');
  await scoped.poll(tl1Be1.agentId);
  await scoped.poll(tl1Unique.agentId);
  await scoped.poll(tl2Be1.agentId);

  // team-1/member-1 asks a question and records a changed file
  mock.changedFilesByAgent.set(tl1Be1.agentId, [{ path: 'src/cache.mjs', operation: 'modified' }]);
  mock.liveStates.set(tl1Be1.agentId, { running: false });
  scoped.store.submitParentMessage(tl1Be1.agentId, { kind: 'ask', message: 'Redis 缓存 TTL 用 60s 还是 300s？', final: false });
  await scoped.poll(tl1Be1.agentId);

  // Ambiguous short name "member-1" from Boss must throw node-ambiguous suggesting team paths
  await assert.rejects(
    () => scoped.answer({ name: 'member-1', message: '300s' }, boss),
    err => err?.code === 'node-ambiguous'
      && Array.isArray(err.paths)
      && err.paths.includes('team-1/member-1')
      && err.paths.includes('team-2/member-1'),
  );

  // Cross-level inspect & changes via "team-1/member-1"
  const inspected = await scoped.inspect({ name: 'team-1/member-1' }, boss);
  assert.equal(inspected.name, 'member-1');
  const changed = await scoped.changes({ name: 'team-1/member-1' }, boss);
  assert.equal(changed.changes.some(f => f.path === 'src/cache.mjs'), true);

  // Cross-level answer via "team-1/member-1" directly from Boss!
  const ans = await scoped.answer({ name: 'team-1/member-1', message: '统一设为 300s' }, boss);
  assert.equal(ans.answered, true);
  await scoped.poll(tl1Be1.agentId);
  assert.match(mock.dispatches.at(-1).message, /统一设为 300s/);

  // Unique grandchild short-name "member-special" works directly from Boss without path prefix!
  const sentUnique = await scoped.send({ name: 'member-special', message: '顺带压测并发 500 QPS' }, boss);
  assert.ok(sentUnique.taskKey);

  // Cross-level cancel on "team-2/member-1" stops only 二队's member-1
  const cancelled = await scoped.cancel({ name: 'team-2/member-1' }, boss);
  assert.equal(cancelled.state, 'cancelling');
  mock.liveStates.set(tl2Be1.agentId, { running: false });
  await scoped.poll(tl2Be1.agentId);
  assert.equal(scoped.store.get(tl2Be1.agentId).state, 'cancelled');
  assert.equal(scoped.store.get(tl1Be1.agentId).state, 'running');
});

test('4. resume supports native-resume and account-switch automatic handoff-new-account without error', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'resume-account-');
  const ws = path.join(dir, 'workspace');
  await mkdir(ws, { recursive: true });

  let activeProfile = 'prof-acc-A';
  const mock = createGovernanceMockAdapters({ getActiveProfile: () => activeProfile });
  const scoped = makeScopedForTest(path.join(dir, 'state'), ws, mock);
  beforeCleanup(async () => {
    await scoped.drainPolls();
    scoped.close();
  });

  const boss = agyExtra('conv-resume-boss', ws);
  const bossOwnerId = ownerIdForSource('antigravity', 'conv-resume-boss');

  // Case A: Same account native-resume on a failed once agent
  await scoped.run({ name: 'member-1', message: '实现结算流水与幂等锁' }, boss);
  const be1 = scoped.store.named(bossOwnerId, 'member-1');
  await scoped.poll(be1.agentId);
  const origThreadId = scoped.store.backendState(be1.agentId).threadId;
  assert.ok(origThreadId);

  // Simulate mid-task progress + crash on same account
  scoped.store.submitParentMessage(be1.agentId, { kind: 'report', message: '已完成建表', final: false });
  mock.changedFilesByAgent.set(be1.agentId, [{ path: 'src/settlement.mjs', operation: 'modified' }]);
  mock.liveStates.set(be1.agentId, { running: false, failed: true, errorCode: 'cli-process-crashed', errorMessage: 'Network reset' });
  await scoped.poll(be1.agentId);
  assert.equal(scoped.store.get(be1.agentId).state, 'failed');

  mock.liveStates.set(be1.agentId, { running: false });
  const nativeResumed = await scoped.manageTeam({ action: 'resume', target: 'member-1' }, boss);
  assert.equal(nativeResumed.ok, true);
  assert.equal(nativeResumed.mode, 'native-resume');
  assert.ok(nativeResumed.taskKey);
  assert.match(nativeResumed.wakeCmd, /fac-wait --conv "conv-resume-boss"/);
  await scoped.poll(be1.agentId);
  assert.equal(mock.dispatches.at(-1).threadId, origThreadId, 'native-resume must reuse original threadId');

  // Case B: Switch to a brand-new account (prof-acc-B) -> automatic handoff-new-account!
  scoped.store.submitParentMessage(be1.agentId, { kind: 'ask', message: '锁超时定 15s 可以吗？', final: false });
  mock.liveStates.set(be1.agentId, { running: false });
  await scoped.poll(be1.agentId);
  await scoped.answer({ name: 'member-1', message: '可以，用 15s' }, boss);
  await scoped.poll(be1.agentId);
  scoped.store.submitParentMessage(be1.agentId, { kind: 'report', message: '幂等锁核心代码已落盘', final: false });
  mock.liveStates.set(be1.agentId, { running: false, failed: true, errorCode: 'quota-exhausted', errorMessage: '429 quota exceeded' });
  await scoped.poll(be1.agentId);

  activeProfile = 'prof-acc-B';

  const handoffResumed = await scoped.manageTeam({
    action: 'resume',
    target: 'member-1',
    message: '在新账号下补完单测并提交最终汇报',
  }, boss);
  assert.equal(handoffResumed.ok, true);
  assert.equal(handoffResumed.mode, 'handoff-new-account');
  assert.equal(handoffResumed.name, 'member-1');
  assert.ok(handoffResumed.taskKey);

  await scoped.poll(be1.agentId);
  const handoffDispatch = mock.dispatches.at(-1);
  assert.notEqual(handoffDispatch.threadId, origThreadId, 'handoff-new-account must start a fresh native thread on new account');
  assert.equal(handoffDispatch.profileId, 'prof-acc-B');
  assert.match(handoffDispatch.message, /\[跨账号无缝交接续跑\]/);
  assert.match(handoffDispatch.message, /src\/settlement\.mjs/);
  assert.match(handoffDispatch.message, /可以，用 15s/);
  assert.match(handoffDispatch.message, /幂等锁核心代码已落盘/);
  assert.match(handoffDispatch.message, /在新账号下补完单测并提交最终汇报/);
  assert.equal(scoped.store.get(be1.agentId).host?.profileId, 'prof-acc-B');
  await assertResumeTurnFence(t);
});

async function assertResumeTurnFence(t) {
  const { dir, beforeCleanup } = await makeTempDir(t, 'resume-cas-');
  const ws = path.join(dir, 'workspace');
  const stateDir = path.join(dir, 'state');
  await mkdir(ws, { recursive: true });
  const mock = createGovernanceMockAdapters();
  const entered = Promise.withResolvers();
  const continueProbe = Promise.withResolvers();
  let holdProbe = false;
  const adapter = mock.adapters['codex-cli'];
  mock.adapters['codex-cli'] = (...args) => {
    const backend = adapter(...args);
    return { ...backend, probe: async () => {
      if (holdProbe) {
        holdProbe = false;
        entered.resolve();
        await continueProbe.promise;
        throw Object.assign(new Error('The account switched during verification.'), { code: 'host-ownership-mismatch' });
      }
      return backend.probe();
    } };
  };
  const scoped = makeScopedForTest(stateDir, ws, mock);
  const other = new RosterStore(path.join(stateDir, 'roster.sqlite'));
  beforeCleanup(async () => {
    await scoped.drainPolls();
    scoped.close();
    other.close();
  });
  const boss = agyExtra('conv-resume-cas', ws);
  const ownerId = ownerIdForSource('antigravity', 'conv-resume-cas');
  await scoped.run({ name: 'worker', target: 'codex-cli', message: 'First task' }, boss);
  const record = scoped.store.named(ownerId, 'worker');
  await scoped.poll(record.agentId);
  const stale = scoped.store.get(record.agentId);
  stale.state = stale.task.state = 'failed';
  assert.equal(scoped.store.save(stale), true);

  holdProbe = true;
  const resumed = scoped.manageTeam({ action: 'resume', target: 'worker' }, boss);
  const outcome = resumed.then(value => ({ value }), error => ({ error }));
  let winnerKey, winnerSubmissions;
  try {
    await entered.promise;
    const prior = other.get(record.agentId);
    const winner = { ...prior, state: 'running', task: { taskId: 'task-winner', requestId: 'request-winner',
      state: 'running', dispatches: [{ requestId: 'request-winner' }] } };
    assert.equal(other.replaceTask(winner, prior, prior.task), true);
    winnerKey = other.taskKeyForRequest(ownerId, 'request-winner', record.agentId);
    assert.ok(winnerKey);
    const binding = { taskId: winner.task.taskId, requestId: winner.task.requestId, target: winner.target };
    assert.throws(() => other.submitParentMessage(record.agentId, { kind: 'report', message: 'Stale milestone' }, {
      ...binding, taskId: stale.task.taskId, requestId: stale.task.requestId,
    }), { code: 'submission-not-owned' });
    const report = other.submitParentMessage(record.agentId, { kind: 'report', message: 'Winner milestone' }, binding);
    assert.equal(report.silent, true);
    const ask = other.submitParentMessage(record.agentId, { kind: 'ask', message: 'Winner question' }, binding);
    winnerSubmissions = other.submissionsInOrder(record.agentId, winner.task.taskId);
    assert.deepEqual(winnerSubmissions.map(row => [row.id, row.ownerId, row.delivery.state]), [
      [report.submissionId, ownerId, 'delivered'],
      [ask.submissionId, ownerId, 'pending'],
    ]);
    assert.equal(other.enqueueSupplement(winner, 'winner-supplement', 'Keep this in the winner round'), true);
    other.saveBackendState(record.agentId, { threadId: 'winner-thread' });
  } finally {
    continueProbe.resolve();
    await outcome;
  }
  assert.equal((await outcome).error?.code, 'round-finished');
  assert.equal(other.get(record.agentId).task.taskId, 'task-winner');
  assert.equal(other.backendState(record.agentId).threadId, 'winner-thread');
  assert.equal(other.historyCount(record.agentId), 1);
  assert.equal(other.resolveTaskKey(ownerId, winnerKey, { readOnly: true }).taskId, 'task-winner');
  assert.deepEqual(other.submissionsInOrder(record.agentId, 'task-winner'), winnerSubmissions);
  assert.equal(other.supplement('winner-supplement').status, 'queued');
}

test('5. cli.mjs team and board subcommands work out-of-the-box for Canvas UI without --conv/--owner', async t => {
  const { dir, beforeCleanup } = await makeTempDir(t, 'cli-team-board-');
  const ws = path.join(dir, 'workspace');
  const emptyWs = path.join(dir, 'empty-workspace');
  const stateDir = path.join(dir, 'state');
  const cfgPath = path.join(dir, 'config.json');
  await mkdir(ws, { recursive: true });
  await mkdir(emptyWs, { recursive: true });

  await writeFile(cfgPath, JSON.stringify({
    workspace: ws,
    stateDirectory: stateDir,
    disabledTargets: ['dsh'],
    idleSessionCleanup: false,
  }), 'utf8');

  // Seed a live team in the roster under Boss conversation "conv-canvas-seed"
  const mock = createGovernanceMockAdapters();
  const scoped = makeScopedForTest(stateDir, ws, mock, { configFile: cfgPath });
  beforeCleanup(async () => {
    await scoped.drainPolls();
    scoped.close();
  });
  assert.equal(scoped.store.claimLease(MONITOR_LEASE, 'fixture-monitor', 120_000), true);
  const boss = agyExtra('conv-canvas-seed', ws);
  const bossOwnerId = ownerIdForSource('antigravity', 'conv-canvas-seed');
  await scoped.run({ name: 'team-1', message: '统筹任务' }, boss);
  const tl1 = scoped.store.named(bossOwnerId, 'team-1');
  await scoped.poll(tl1.agentId);
  await scoped.run({ name: 'member-1', message: '开发 API' }, leadExtra(scoped.store.get(tl1.agentId)));
  const be1 = scoped.store.named(bossOwnerId, 'member-1');
  await scoped.poll(be1.agentId);

  // Also insert a broken-parent stray to test cli team strays & sweep
  scoped.store.insert({
    agentId: 'agent-cli-stray',
    ownerId: 'owner-lost-old',
    sessionId: 'sess-cli-stray',
    name: 'unregistered-1',
    lifetime: 'once',
    target: 'claude-cli',
    workspace: ws,
    parentAgentId: 'agent-missing-parent',
    state: 'failed',
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
    updatedAt: new Date(Date.now() - 3600_000).toISOString(),
    history: [],
  });
  await scoped.drainPolls();
  scoped.close();
  beforeCleanup(undefined);

  const runCli = async (args, cwd = ws) => {
    const env = { ...process.env };
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--no-warnings', cliScript, '--config', cfgPath, ...args],
      { cwd, env, windowsHide: true },
    );
    assert.equal(stderr.trim(), '', `Expected clean stderr without warnings, got: ${stderr}`);
    return JSON.parse(stdout);
  };

  // 1) Zero-arg owner auto-resolution on board post & read
  const postOut = await runCli(['--workspace', ws, 'board', 'post', '画布广播：全员准备联调', '--author', 'CanvasBoss']);
  assert.equal(postOut.posted, true);
  assert.equal(postOut.message.author, 'CanvasBoss');
  assert.equal(postOut.message.rootOwnerId, bossOwnerId);

  const readOut = await runCli(['--workspace', ws, 'board', 'read', '--limit', '10']);
  assert.equal(readOut.rootOwnerId, bossOwnerId);
  assert.equal(readOut.messages.length, 1);
  assert.equal(readOut.messages[0].text, '画布广播：全员准备联调');

  // 2) cli team strays / reparent / kick / sweep
  const straysOut = await runCli(['--workspace', ws, 'team', 'strays']);
  assert.equal(straysOut.ok, true);
  assert.equal(straysOut.strays.some(s => s.name === 'unregistered-1'), true);

  const reparentOut = await runCli(['--workspace', ws, 'team', 'reparent', 'team-1/member-1', '--parent', 'root']);
  assert.equal(reparentOut.ok, true);
  assert.equal(reparentOut.parentAgentId, null);
  assert.equal(reparentOut.agentPath, 'member-1');

  const kickOut = await runCli(['--workspace', ws, 'team', 'kick', 'team-1', '--kill-tree']);
  assert.equal(kickOut.ok, true);
  assert.equal(kickOut.keepChildren, false);
  assert.deepEqual(kickOut.removedNames, ['team-1']);

  const sweepOut = await runCli(['--workspace', ws, 'team', 'sweep']);
  assert.equal(sweepOut.ok, true);
  assert.deepEqual(sweepOut.sweptNames, ['unregistered-1']);

  // 3) Empty workspace with zero existing owners still works out-of-the-box via deterministic canvas owner!
  const emptyPost = await runCli(['--workspace', emptyWs, 'board', 'post', '全新空工作区首条留言']);
  assert.equal(emptyPost.posted, true);
  const emptyRead = await runCli(['--workspace', emptyWs, 'board', 'read']);
  assert.equal(emptyRead.messages.length, 1);
  assert.equal(emptyRead.messages[0].text, '全新空工作区首条留言');
});
