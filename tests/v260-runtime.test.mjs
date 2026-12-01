import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { defaultMaxGlobalRunning } from '../src/config.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { applyCodexLine, buildCodexCliArgs, createCodexTurnState, codexTurnOutcome, readCodexTurn,
  startCodexTurn } from '../src/codex-cli-runner.mjs';
import { readClaudeTurn, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { readAgyTurn, startAgyTurn } from '../src/agy-cli-runner.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { createScopedDispatch } from '../src/scoped-dispatch.mjs';
import { createScopedInput } from '../src/scoped-input.mjs';
import { createScopedMonitor, owesFastPoll } from '../src/scoped-monitor.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { checkWorkerCapacity, ensureWin32Helper, isProcessAlive, queryWin32WorkerJob,
  reserveWorkerSlot, spawnHeadlessWorker, withWorkerAdmission } from '../src/process-cage.mjs';
import { createWorktree, git, registered } from '../src/worktree-guard.mjs';

const current = { contract: '2.6' };
process.env.FUTUREAIDE_TEST_ADMISSION_BASE ??= await mkdtemp(path.join(tmpdir(), 'v260-admission-'));
const gitText = async (cwd, args) => (await git(cwd, args, { timeout: 10000 })).stdout.trim();

async function repository(root, leaf = 'source') {
  const cwd = path.join(root, leaf);
  await mkdir(cwd);
  await gitText(cwd, ['init', '-q']);
  await writeFile(path.join(cwd, 'base.txt'), 'base\n');
  await gitText(cwd, ['add', '.']);
  await gitText(cwd, ['-c', 'user.name=Runtime Fixture', '-c', 'user.email=runtime@example.invalid',
    'commit', '-qm', 'base']);
  return { cwd, base: await gitText(cwd, ['rev-parse', 'HEAD']) };
}

test('B6 concurrent creation from two processes shares the Git common directory', { timeout: 35000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-create-'));
  const { cwd, base } = await repository(root);
  const other = await repository(root, 'other');
  const checkout = path.join(root, 'peer');
  await gitText(cwd, ['worktree', 'add', '--detach', checkout, base]);
  const moduleUrl = new URL('../src/worktree-guard.mjs', import.meta.url).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withWorktreeLock } from ${JSON.stringify(moduleUrl)};
    import { setTimeout as delay } from 'node:timers/promises';
    await withWorktreeLock(process.cwd(), async () => {
      process.stdout.write('locked\\n');
      await delay(7000);
    }, { operation: 'create' });
  `], { cwd: checkout, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const exited = once(holder, 'exit');
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await exited;
  });
  assert.match(String((await once(holder.stdout, 'data'))[0]), /locked/);
  const cancelled = new AbortController();
  const queued = createWorktree(cwd, 'cancelled', base, { signal: cancelled.signal });
  const cancelledResult = assert.rejects(queued, { name: 'AbortError' });
  cancelled.abort();
  await cancelledResult;
  try {
    const entries = Promise.allSettled(['one', 'two', 'three', 'four'].map(leaf => createWorktree(cwd, leaf, base)));
    const independent = await createWorktree(other.cwd, 'independent', other.base);
    assert.equal(await registered(other.cwd, independent.worktreePath), true);
    assert.equal(holder.exitCode, null);
    for (const result of await entries) {
      if (result.status === 'rejected') throw result.reason;
      const entry = result.value;
      assert.equal(await registered(cwd, entry.worktreePath), true);
      assert.equal(await gitText(entry.worktreePath, ['rev-parse', 'HEAD']), base);
    }
  } finally {
    assert.deepEqual(await exited, [0, null]);
  }
});

test('B5 Codex preserves the last action and provider quota error from a failed turn', () => {
  const state = createCodexTurnState({ requestId: 'quota' });
  applyCodexLine(state, JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } }));
  applyCodexLine(state, JSON.stringify({ type: 'turn.failed', error: { code: 'insufficient_quota', message: 'Quota exhausted' } }));
  assert.equal(state.lastActivity, 'shell: git status');
  assert.equal(codexTurnOutcome({ state }).error.code, 'insufficient_quota');
});

test('A3 wake command uses the shortest unique Claude session prefix and preserves the legacy command', () => {
  const claude = { source: 'claude-desktop', ownerId: 'owner-claude', nativeSessionId: '12345678a-claude' };
  const other = { source: 'claude-desktop', ownerId: 'owner-other', nativeSessionId: '12345678b-claude' };
  const { buildWakeCmd } = createScopedInput({ store: { listOwners: () => [claude, other] } });
  const key = 'deadbeef-1234';
  assert.equal(buildWakeCmd(claude, key, { extra: current }), 'futureaide-wait -c 12345678a');
  assert.equal(buildWakeCmd({ source: 'managed-cli' }, key, { extra: current }), 'futureaide-wait');
  assert.match(buildWakeCmd(claude, key, { surface: 'v2.5' }), /--conv "owner-claude" --task-keys "deadbeef-1234"/);
});

async function runtimeService(t, config = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'v260-runtime-')));
  const stateDirectory = path.join(workspace, 'runtime');
  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
  const conversationId = 'runtime-fixture';
  const ownerId = ownerIdForSource('antigravity', conversationId);
  store.saveOwner({ ownerId, workspace, conversationId, source: 'antigravity' });
  const calls = [];
  const model = { provider: 'openai', model: 'fixture-model' };
  const adapter = (_record, { load }) => ({
    requiredMethods: BACKEND_METHODS,
    probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => model,
    selectModel: async () => model,
    models: async () => ({ groups: [{ id: 'openai', models: [{ id: model.model, reasoningEfforts: ['high'] }] }], default: model }),
    deliver: async input => {
      calls.push(input);
      return { accepted: true, status: 'accepted', delivery: 'new-turn' };
    },
    observe: async () => {
      const { sessionId, task } = load();
      return { sessionId, taskId: task?.taskId, running: true, throughSeq: 0, reports: [], questions: [],
        tree: { running: true, settled: false, nodes: [{ sessionId, status: 'running' }] } };
    },
    turn: async () => ({ state: 'running' }),
    receipt: async () => undefined,
    history: async () => ({ messages: [], hasMore: false }),
    cancel: async () => ({ cancelRequested: true }),
    answer: async () => ({ consumedQuestionIds: [] }),
    destroy: async () => ({ destroyed: true }),
  });
  const service = createScopedAgents({ workspace, stateDirectory, idleSessionCleanup: false,
    antigravityColdStartMonitor: false, ...config }, {
    store, backendAdapters: { 'codex-cli': adapter }, startSharedMonitor: async () => true,
  });
  t.after(async () => {
    await service.drainPolls();
    service.close();
  });
  const extra = { ...current, [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace } };
  return { service, store, extra, ownerId, workspace, calls };
}

test('B7 current run persists role and batch timeouts, with per-item precedence', { timeout: 12000 }, async t => {
  const { service, store, extra, ownerId, calls } = await runtimeService(t, { turnTimeoutMinutes: 13 });
  const result = await service.run({ target: 'codex-cli', surface: 'v2.5', tasks: [
    { name: 'runtime-lead', role_tier: 'lead', message: 'lead' },
    { name: 'runtime-review', role_tier: 'review', message: 'review' },
    { name: 'runtime-base', role_tier: 'base', message: 'base' },
  ] }, extra);
  assert.deepEqual(result.items.map(item => item.timeoutMinutes), [90, 45, 13], JSON.stringify(result));
  assert.equal(result.wakeCmd, 'futureaide-wait');
  for (const [item, minutes] of result.items.map((item, i) => [item, [90, 45, 13][i]])) {
    assert.ok(item.taskKey);
    const record = store.named(ownerId, item.name);
    assert.equal(record.task.turnTimeoutMs, minutes * 60000);
    await service.poll(record.agentId);
    assert.equal(calls.at(-1).timeoutMs, minutes * 60000);
  }
  const overridden = await service.run({ target: 'codex-cli', surface: 'v2.5', timeoutMinutes: 8, tasks: [
    { name: 'runtime-batch', role_tier: 'lead', message: 'batch' },
    { name: 'runtime-item', role_tier: 'review', timeout_minutes: 3, message: 'item' },
  ] }, extra);
  assert.deepEqual(overridden.items.map(item => item.timeoutMinutes), [8, 3]);
});

test('B6 batch rejects malformed base before writing, then retains a single Git failure and runs the queue tail', { timeout: 60000 }, async t => {
  const { service, store, extra, ownerId, workspace } = await runtimeService(t);
  const { cwd, base } = await repository(workspace);
  const batch = { target: 'codex-cli', worktree: true, lifetime: 'persistent', workdir: 'source', surface: 'v2.5' };
  const before = await gitText(cwd, ['worktree', 'list', '--porcelain']);
  await assert.rejects(service.run({ ...batch, tasks: [
    { name: 'never-created', baseSha: base, message: 'valid' },
    { name: 'malformed', baseSha: 'xyz', message: 'invalid' },
  ] }, extra), { code: 'invalid-base-sha' });
  assert.equal(store.list(ownerId).length, 0);
  assert.equal(await gitText(cwd, ['worktree', 'list', '--porcelain']), before);
  const hook = path.join(cwd, '.git', 'hooks', 'post-checkout');
  const shell = path.posix.join('/', 'bin', 'sh');
  await writeFile(hook, `#!${shell}\ncase "$PWD" in *reject-me-*) exit 41 ;; esac\n`);
  await chmod(hook, 0o755);
  const result = await service.run({ ...batch, baseSha: base, tasks: [
    { name: 'first', message: 'queued first' },
    { name: 'reject-me', message: 'git callback rejects checkout' },
    { name: 'last', message: 'queue survives' },
    { name: 'fourth', message: 'also runs' },
  ] }, extra);
  assert.deepEqual(result.items.map(item => [item.name, Boolean(item.error)]),
    [['first', false], ['reject-me', true], ['last', false], ['fourth', false]], JSON.stringify(result));
  assert.equal(new Set(result.taskKeys).size, 3);
  assert.equal(store.named(ownerId, 'reject-me'), undefined);
  assert.doesNotMatch(await gitText(cwd, ['worktree', 'list', '--porcelain']), /reject-me-/);
});

const workers = {
  codex: [readCodexTurn, createCodexCliBackend, [
    { type: 'thread.started', thread_id: 'fixture' },
    { type: 'item.started', item: { type: 'command_execution', command: 'git status' } },
  ]],
  claude: [readClaudeTurn, createClaudeCliBackend, [
    { type: 'system', subtype: 'init', session_id: 'fixture', permissionMode: 'auto',
      mcp_servers: [{ name: 'mock_mcp', status: 'connected' }] },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working' }] } },
  ]],
  agy: [readAgyTurn, createAgyCliBackend, [
    { event: 'init', conversation_id: 'fixture' },
    { event: 'step_update', step_update: { step_type: 'text', text_delta: 'Working' } },
  ]],
};

for (const [host, [readTurn, createBackend, frames]] of Object.entries(workers)) {
  test(`B7 ${host} worker timeout survives backend restart with the last action`, { timeout: 18000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'v260-timeout-'));
    const requestId = 'current-request';
    const turn = path.join(root, host + '-cli', 'turns', requestId);
    await mkdir(turn, { recursive: true });
    const mockCli = path.join(root, 'fixture.mjs');
    await writeFile(mockCli, `process.stdout.write(${JSON.stringify(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n')});\nsetInterval(() => {}, 1000);\n`);
    await writeFile(path.join(turn, 'prompt.txt'), 'Offline runtime fixture');
    await writeFile(path.join(turn, 'turn.json'), JSON.stringify({
      requestId, sessionId: 'fixture', workspace: root, command: process.execPath, args: [mockCli],
      timeoutMs: 2500, mcpServer: 'mock_mcp', prompt: 'Offline runtime fixture',
    }));
    const worker = spawn(process.execPath, [
      fileURLToPath(new URL(`../src/${host}-cli-worker.mjs`, import.meta.url)), '--turn', turn,
    ], { cwd: root, stdio: 'ignore', windowsHide: true });
    const exited = once(worker, 'exit');
    t.after(async () => {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill();
      await exited;
    });
    await exited;
    const state = JSON.parse(await readFile(path.join(turn, 'state.json'), 'utf8'));
    assert.equal(state.error.code, 'turn-timeout');
    const activity = (await readTurn(turn)).lastActivity;
    assert.equal(activity, host === 'codex' ? 'shell: git status' : '输出回复中');
    let backendState = { active: requestId, requests: { [requestId]: { taskId: 'this-task', status: 'accepted' } } };
    const record = { agentId: 'fixture-agent', sessionId: 'fixture', task: { taskId: 'this-task' } };
    const deps = { requestDirectory: () => root, readNativeState: () => structuredClone(backendState),
      writeNativeState: value => { backendState = value; }, readParentSubmissions: () => ({}) };
    const first = await createBackend(record, deps).observe();
    const second = await createBackend(record, deps).observe();
    for (const view of [first, second]) {
      assert.equal(view.turnFailure?.code, 'turn-timeout');
      assert.equal(view.turnFailure?.lastActivity, activity);
      assert.equal(view.turnFailure?.requestId, requestId);
    }
    const differentRound = await createBackend({ ...record, task: { taskId: 'later-task' } }, deps).observe();
    assert.equal(differentRound.turnFailure, undefined);
  });
}

test('B5 monitor commits request failure across SQLite connections before waking a waiter', async t => {
  const { store, ownerId, workspace } = await runtimeService(t);
  const peer = new RosterStore(path.join(workspace, 'runtime', 'roster.sqlite'));
  t.after(() => peer.close());
  const cases = [
    ['once', 'turn-timeout', { changes: [], coverage: { source: 'git-status-diff' } }, 0],
    ['persistent', 'turn-timeout', { changes: [{ path: workspace }, { path: workspace }],
      coverage: { source: 'git-status-diff' } }, 1],
    ['persistent', 'turn-timeout', { changes: [], coverage: { reason: 'no-baseline' } }, undefined],
    ['persistent', 'codex-turn-worker-lost', undefined, undefined],
    ['once', 'insufficient_quota', undefined, undefined],
  ];
  for (const [i, [lifetime, code, diff, count]] of cases.entries()) {
    const requestId = 'request-' + i;
    const seed = { agentId: 'agent-' + i, ownerId, name: 'member-' + i, sessionId: 'session-' + i,
      target: 'codex-cli', workspace, created: true, lifetime, state: 'running',
      task: { taskId: 'task-' + i, requestId, state: 'running', dispatches: [{ requestId, kind: 'task', state: 'running', accepted: true }],
        reports: [], answers: [], reportProtocol: 1, treeProtocol: 1 },
    };
    assert.equal(owesFastPoll(seed), true);
    store.insert(seed);
    let seen;
    let sampleCount = 0;
    const observe = async () => ({ sessionId: seed.sessionId, taskId: seed.task.taskId, running: false,
      turnFailure: { requestId, code, message: 'Fixture failure', lastActivity: 'last action' },
      tree: { settled: true, running: false, nodes: [{ sessionId: seed.sessionId }] } });
    const backend = { observe };
    const monitor = createScopedMonitor({ store, runtime: { pollGeneration: 0 }, config: { idleSessionCleanup: false },
      wakeWaiters: () => { seen = peer.get(seed.agentId); }, onPollComplete: () => {},
      drainSubmissions: async () => {}, expireStaleWork: async () => false, firstDispatchDeferred: () => false,
      negotiateTree: async () => {}, backendFor: async () => backend, checkHost: async () => backend,
      finishReports: async () => {}, notifyFailure: async () => {}, forgetBackend: () => {},
      workspaceDiff: async record => {
        sampleCount++;
        assert.equal(record.task.requestId, requestId);
        assert.equal(peer.get(seed.agentId).task.state, 'running');
        return diff;
      },
    });
    await monitor.entryPoll(seed.agentId);
    assert.equal(seen?.task.state, 'failed');
    assert.equal(owesFastPoll(seen), false);
    assert.deepEqual(seen.error, seen.task.failure);
    assert.equal(seen.error.requestId, requestId);
    assert.equal(seen.error.code, code);
    assert.equal(seen.error.lastActivity, 'last action');
    assert.equal(seen.error.changedFiles, count);
    assert.equal(sampleCount, code === 'turn-timeout' ? 1 : 0);
  }
});

test('B7 native answer skips an inline receipt committed through another connection', async t => {
  const { store, ownerId, workspace } = await runtimeService(t);
  const peer = new RosterStore(path.join(workspace, 'runtime', 'roster.sqlite'));
  t.after(() => peer.close());
  const requestId = 'answer-fixture';
  const seed = { agentId: 'answer-agent', ownerId, name: 'answer-worker', sessionId: 'answer-session',
    target: 'codex-cli', workspace, created: true, lifetime: 'persistent', state: 'running',
    task: { taskId: 'answer-task', state: 'running', reports: [], dispatches: [],
      answers: [{ answerId: requestId, questionIds: ['ask-fixture'], dispatched: false }] },
  };
  store.insert(seed);
  const stale = store.get(seed.agentId);
  const inline = peer.get(seed.agentId);
  inline.task.answers[0].dispatched = true;
  inline.task.answers[0].accepted = true;
  inline.task.dispatches.push({ requestId, kind: 'answer', state: 'completed', accepted: true, delivery: 'inline' });
  assert.equal(peer.save(inline), true);
  const { sendDispatch } = createScopedDispatch({ store, config: {}, invalidateRelease: () => {},
    backendFor: async () => assert.fail('Inline answer must not be sent through a native adapter') });
  assert.equal(await sendDispatch(stale, 'Answer', 'answer', ['ask-fixture'], requestId, { throughSeq: 0 },
    { nativeAnswerIds: [requestId] }), undefined);
  assert.deepEqual(stale.task.dispatches, inline.task.dispatches);
  assert.deepEqual(peer.get(seed.agentId).task.answers, inline.task.answers);
});

test('P0-R1 unchanged quiescent sweeps reuse the empty work set and skip full records', async () => {
  const candidates = ['idle', 'completed', 'failed', 'closed'].map(state => ({
    agentId: state, state, target: 'codex-cli', closed: state === 'closed',
    nextAttemptAt: Date.now() - 1000, pendingReports: 0, task: { taskId: 'old-round', reports: [] },
  }));
  let projections = 0, bodyReads = 0, polls = 0, change = 0, transportScans = 0, probes = 0;
  const store = {
    dataVersion: () => 1, agentChanges: () => change,
    pendingSubmissionAgents: () => [], boardRouteAgents: () => [],
    transportCandidates: () => { transportScans++; return ['idle']; },
    listWorkerCandidates: () => { projections++; return candidates; },
    get: id => { bodyReads++; return candidates.find(candidate => candidate.agentId === id); },
  };
  const monitor = createScopedMonitor({ store, config: {}, runtime: {},
    callPoll: async () => { polls++; }, callTrySleep: async () => {}, onPollComplete: () => {},
    firstDispatchDeferred: () => false, settlementInflight: new Map(), baselineWrites: new Map(),
  });
  const probeTransport = () => { probes++; };
  for (let i = 0; i < 4; i++) assert.equal(await monitor.entryMonitorScan({ probeTransport }), false);
  assert.deepEqual({ projections, bodyReads, polls }, { projections: 1, bodyReads: 0, polls: 0 });
  assert.equal(transportScans, 0);
  const task = candidates[0];
  task.state = 'running';
  task.target = 'codex-desktop';
  delete task.nextAttemptAt;
  change++;
  assert.equal(await monitor.entryMonitorScan({ probeTransport }), true);
  await monitor.entryDrainPolls();
  assert.equal(polls, 1);
  assert.equal(transportScans, 1);
  assert.equal(probes, 1);
});

test('P0-R3 managed Codex keeps callback aliases and only UI roles retain the configured browser', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-mcp-'));
  const config = [
    'description = """',
    '[mcp_servers.not_a_registration]',
    '"""',
    '[mcp_servers]',
    'inline_idle = { command = "node", enabled = true }',
    '"inline.with.dot" = { command = "node" }',
    'inline_alias = { command = "node", args = ["futureaide-control/src/cli-callback-bridge.mjs"] }',
    'dotted.command = "node"',
    '[mcp_servers.search]',
    '[mcp_servers."foreign.with.dot".env]',
    "[mcp_servers.'quoted-name']",
    '[mcp_servers.report_alias]',
    'args = [',
    '  "futureaide-control/src/mcp-server.mjs",',
    ']',
    '[mcp_servers.faswitch-work-browser]',
    'enabled = false',
    '[mcp_servers.futureaide]',
  ].join('\n');
  await writeFile(path.join(root, 'config.toml'), config);
  const reportConfig = { command: 'node', args: ['bridge'], serverName: 'futureaide_report' };
  const makeArgs = (role, managed = true) => buildCodexCliArgs({
    codexHome: root, resume: true, threadId: 'existing-thread',
    reportConfig: { ...reportConfig, callerEnv: { FUTUREAIDE_MANAGED_CLI: managed ? '1' : '0', FUTUREAIDE_CALLER_ROLE: role } },
  });
  const build = makeArgs('后端执行师');
  for (const name of ['search', 'quoted-name', 'inline_idle', 'dotted', 'faswitch-work-browser']) {
    assert.ok(build.includes(`mcp_servers.${name}.enabled=false`), name);
  }
  assert.ok(build.includes('mcp_servers={"inline.with.dot"={enabled=false},"foreign.with.dot"={enabled=false}}'));
  for (const name of ['report_alias', 'inline_alias', 'futureaide', 'not_a_registration']) {
    assert.ok(!build.includes(`mcp_servers.${name}.enabled=false`), name);
  }
  assert.ok(build.includes('mcp_servers.futureaide_report.enabled=true'));
  assert.deepEqual(build.slice(-2), ['existing-thread', '-']);
  const ui = makeArgs('前端执行师');
  assert.ok(ui.includes('mcp_servers.search.enabled=false'));
  assert.ok(ui.includes('mcp_servers.inline_idle.enabled=false'));
  assert.ok(!ui.some(arg => arg.startsWith('mcp_servers.faswitch-work-browser.enabled=')));
  for (const role of ['UI designer', '设计师', 'browser QA']) {
    assert.ok(!makeArgs(role).some(arg => arg.startsWith('mcp_servers.faswitch-work-browser.enabled=')));
  }
  assert.ok(!makeArgs('后端执行师', false).some(arg => /mcp_servers\.(?:search|inline_idle)\.enabled=false/.test(arg)));
  const missing = buildCodexCliArgs({ codexHome: path.join(root, 'missing'),
    reportConfig: { ...reportConfig, callerEnv: { FUTUREAIDE_MANAGED_CLI: '1' } } });
  assert.ok(missing.includes('mcp_servers.futureaide_report.enabled=true'));
  assert.equal(await readFile(path.join(root, 'config.toml'), 'utf8'), config);
});

test('P0-R3 managed launch uses the selected CLI for multiline MCP and reuses unchanged config readback', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-mcp-launch-'));
  const config = path.join(root, 'config.toml');
  const initial = '[mcp_servers]\nfixture_external = {\n  command = "node",\n  args = ["--version"],\n}\n';
  await writeFile(config, initial);
  const cli = path.join(root, 'cli.mjs');
  await writeFile(cli, `
    import assert from 'node:assert/strict';
    import { appendFileSync, readFileSync } from 'node:fs';
    import path from 'node:path';
    assert.deepEqual(process.argv.slice(2), ['mcp', 'list', '--json']);
    const config = readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
    appendFileSync(path.join(process.env.CODEX_HOME, 'mcp-reads'), 'probe\\n');
    console.log(JSON.stringify([
      { name: config.includes('new_external') ? 'new_external' : 'fixture_external', enabled: true },
      { name: 'callback_alias', transport: { type: 'stdio', args: ['futureaide-control/src/mcp-server.mjs'] } },
      { name: 'faswitch-work-browser', enabled: false },
    ]));
  `);
  const start = async (requestId, role = '后端执行师', selectedCli = cli) => {
    const directory = path.join(root, requestId);
    let argv;
    const result = await startCodexTurn({ cli: selectedCli, directory, workspace: root, requestId,
      route: { mode: 'direct', codexHome: root },
      reportConfig: { command: process.execPath, serverName: 'futureaide_report',
        callerEnv: { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_CALLER_ROLE: role } },
    }, { spawnWorker: async () => {
      const launch = JSON.parse(await readFile(path.join(directory, 'turn.json'), 'utf8'));
      argv = launch.args;
      return { pid: 55 };
    } });
    assert.equal(result.accepted, true);
    assert.ok(argv.includes('mcp_servers.futureaide_report.enabled=true'));
    assert.ok(!argv.includes('mcp_servers.callback_alias.enabled=false'));
    return argv;
  };
  const [backend, ui] = await Promise.all([start('backend'), start('frontend', 'UI designer')]);
  for (const args of [backend, ui]) assert.ok(args.includes('mcp_servers.fixture_external.enabled=false'));
  assert.ok(backend.includes('mcp_servers.faswitch-work-browser.enabled=false'));
  assert.ok(!ui.includes('mcp_servers.faswitch-work-browser.enabled=false'));
  assert.ok((await start('warm')).includes('mcp_servers.fixture_external.enabled=false'));
  assert.equal(await readFile(path.join(root, 'mcp-reads'), 'utf8'), 'probe\n');
  assert.equal(await readFile(config, 'utf8'), initial);

  await writeFile(config, initial.replace('fixture_external', 'new_external'));
  const edited = await start('edited');
  assert.ok(edited.includes('mcp_servers.new_external.enabled=false'));
  assert.ok(!edited.includes('mcp_servers.fixture_external.enabled=false'));
  assert.equal(await readFile(path.join(root, 'mcp-reads'), 'utf8'), 'probe\nprobe\n');

  const legacyCli = path.join(root, 'legacy-cli.mjs');
  await writeFile(legacyCli, 'process.exitCode = 2;');
  await writeFile(config, '[mcp_servers]\nlegacy_external = { command = "node" }\n');
  assert.ok((await start('legacy', '后端执行师', legacyCli)).includes('mcp_servers.legacy_external.enabled=false'));
});

const mib = 1024 * 1024;
const cageModule = new URL('../src/process-cage.mjs', import.meta.url).href;

async function eventually(read, name) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for ' + name);
}

const readFixture = file => readFile(file, 'utf8').then(text => JSON.parse(text), () => undefined);

function waitForWorkerLimits(directory, name) {
  const file = path.join(directory, 'worker-limits.json');
  return eventually(async () => {
    const text = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    // The launcher writes one JSON line. Wait for its terminator before parsing.
    return text?.endsWith('\n') ? JSON.parse(text) : undefined;
  }, name + ' limits');
}

test('worker hard limits admit 30 atomically, gate memory at 2048 MiB and release cancelled or failed preparations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-slots-'));
  let free = 2048 * mib - 1;
  const workerAdmission = { root, freeMemory: () => free };
  const config = { maxGlobalRunning: 30 };
  const input = { config, directory: path.join(root, 'turn'), managedResources: true };
  let blocked;
  const cancelled = { ...input, writeBlockReason: () => blocked };
  const start = () => assert.fail('a queued worker must not start');
  await assert.rejects(withWorkerAdmission(input, { workerAdmission }, start), { code: 'worker-capacity', reason: 'memory' });
  free++;
  const release = Promise.withResolvers();
  const holding = Array.from({ length: 30 }, () => withWorkerAdmission(input, { workerAdmission }, () => release.promise));
  try {
    await assert.rejects(checkWorkerCapacity(config, workerAdmission), { code: 'worker-capacity', reason: 'slots' });
    const independent = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { checkWorkerCapacity } from ${JSON.stringify(cageModule)};
      try { await checkWorkerCapacity({maxGlobalRunning: 90}, {root: process.argv[1], freeMemory: () => 8 * 1024 ** 3}); }
      catch (e) { console.log(JSON.stringify({code: e.code, ...e.detail})); }
    `, root], { timeout: 6000, windowsHide: true });
    assert.deepEqual(JSON.parse(independent.stdout), { code: 'worker-capacity', running: 30, limit: 30 });
    blocked = 'round-finished';
    await assert.rejects(withWorkerAdmission(cancelled, { workerAdmission }, start), { code: 'round-finished', notSent: true });
  } finally {
    release.resolve();
    await Promise.all(holding);
  }
  await assert.rejects(withWorkerAdmission(input, { workerAdmission }, () => { throw new Error('preparation failed'); }), /preparation failed/);
  for (let i = 0; i < 31; i++) await withWorkerAdmission(input, { workerAdmission }, () => undefined);
  await checkWorkerCapacity(config, workerAdmission);
});

test('worker hard limits accept zero free-memory floor and values above uint32 for slots and MiB', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-limit-bounds-'));
  const workerAdmission = { root, freeMemory: () => 2047 * mib };
  const config = { minFreePhysicalMemoryMB: 0, maxGlobalRunning: 0x100000000, workerMemoryLimitMB: 0x100000000 };
  await assert.rejects(checkWorkerCapacity({}, workerAdmission), { code: 'worker-capacity', reason: 'memory' });
  await checkWorkerCapacity(config, workerAdmission);
  const policy = await withWorkerAdmission({ directory: root, managedResources: true, config }, { workerAdmission },
    (_, { admission }) => admission.policy);
  assert.equal(policy.freeMemoryMB, 0);
  assert.equal(policy.runningLimit, 0x100000000);
  assert.equal(policy.memoryBytes, 0x100000000 * mib);
  await checkWorkerCapacity(config, { root, freeMemory: () => 0 });
  t.diagnostic(JSON.stringify(policy));
});

test('worker hard limits admit 63 on a 21 GiB host and reopen a released slot', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-default-slots-'));
  const deps = { workerAdmission: { root, freeMemory: () => 2048 * mib, totalMemory: () => 21 * 1024 ** 3 } };
  const input = { directory: path.join(root, 'turn'), managedResources: true };
  const first = Promise.withResolvers(), remaining = Promise.withResolvers();
  const holding = [];
  const occupy = until => {
    const entered = Promise.withResolvers();
    const held = withWorkerAdmission(input, deps, (_, { admission }) => {
      entered.resolve(admission.slot);
      return until;
    });
    holding.push(held);
    return Promise.race([entered.promise, held]);
  };
  try {
    assert.equal(await occupy(first.promise), 1);
    for (let slot = 2; slot < 63; slot++) assert.equal(await occupy(remaining.promise), slot);
    const admitted = await occupy(remaining.promise);
    assert.equal(admitted, 63);
    let blocked;
    await assert.rejects(withWorkerAdmission(input, deps, () => assert.fail('full queue launched another worker')), error => {
      blocked = { code: error.code, reason: error.reason, ...error.detail };
      assert.deepEqual(blocked, { code: 'worker-capacity', reason: 'slots', running: 63, limit: 63 });
      return true;
    });
    first.resolve();
    await holding[0];
    const reopened = await withWorkerAdmission(input, deps, (_, { admission }) => admission.slot);
    assert.equal(reopened, 1);
    t.diagnostic(JSON.stringify({ admitted, blocked, reopened }));
  } finally {
    first.resolve();
    remaining.resolve();
    await Promise.allSettled(holding);
  }
});

test('worker hard limits share the last slot across independent dispatchers and profile environments', { timeout: 18000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-slot-race-'));
  const envFor = name => ({ ...process.env, FUTUREAIDE_TEST_ADMISSION_BASE: root,
    USERPROFILE: path.join(root, `user-${name}`), HOME: path.join(root, `home-${name}`),
    CODEX_HOME: path.join(root, `codex-${name}`), ProgramData: path.join(root, `data-${name}`) });
  const release = path.join(root, 'release');
  const script = `
    import { existsSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { withWorkerAdmission } from ${JSON.stringify(cageModule)};
    const [root, name] = process.argv.slice(1);
    const report = status => writeFileSync(path.join(root, name), JSON.stringify({status}));
    try {
      await withWorkerAdmission({ config: {maxGlobalRunning:1}, directory:path.join(root, 'turn'), managedResources:true },
        {workerAdmission:{freeMemory:()=>8*1024**3}}, async () => {
        report('reserved');
        while (!existsSync(path.join(root, 'release'))) await delay(25);
      });
    } catch (err) { report(err.reason ?? err.code); }
  `;
  const exec = promisify(execFile);
  if (process.platform === 'win32') {
    const helper = await ensureWin32Helper();
    assert.ok(helper);
    const first = await exec(helper, ['admission-directory', '--locate'], { env: envFor('first'), windowsHide: true });
    const second = await exec(helper, ['admission-directory', '--locate'], { env: envFor('second'), windowsHide: true });
    assert.equal(first.stdout, second.stdout);
    assert.ok(path.isAbsolute(first.stdout.trim()));
    assert.ok(first.stdout.trim().endsWith('FutureAide.WorkerAdmission.v2'));
  }
  const children = ['first', 'second'].map(name => exec(process.execPath, ['--input-type=module', '-e', script, root, name],
    { env: envFor(name), windowsHide: true, timeout: 8000 }));
  const closed = Promise.allSettled(children);
  try {
    const samples = await Promise.all(['first', 'second'].map(name =>
      eventually(() => readFixture(path.join(root, name)), name + ' dispatcher')));
    assert.deepEqual(samples.map(value => value.status).sort(), ['reserved', 'slots']);
  } finally {
    await writeFile(release, '');
    for (const result of await closed) if (result.status === 'rejected') throw result.reason;
  }
});

test('worker hard limits preserve explicit libuv env values for all three runners', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-uv-'));
  for (const [name, start] of [['agy', startAgyTurn], ['claude', startClaudeTurn], ['codex', startCodexTurn]]) {
    for (const size of [undefined, '7']) {
      const env = size === undefined ? {} : { UV_THREADPOOL_SIZE: size };
      const directory = path.join(root, name + '-' + size);
      const result = await start({
        cli: process.execPath, workspace: root, directory, message: 'Offline launch', route: { mode: 'direct' },
        requestId: name + '-' + size, sessionId: randomUUID(), managedResources: true,
      }, { env, spawnWorker: (_, options) => {
        assert.equal(options.env.UV_THREADPOOL_SIZE, size ?? '2');
        return { pid: 123456 };
      } });
      assert.equal(result.accepted, true);
    }
  }
});

test('worker hard limits defer each managed runner before spawn and recover the same request',
  { timeout: 25000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'v260-worker-admission-'));
    const slotRoot = path.join(root, 'slots');
    const provisioned = new Set();
    t.after(() => { for (const pid of provisioned) if (isProcessAlive(pid)) process.kill(pid); });
    const config = { maxGlobalRunning: 1 };
    const runners = { agy: startAgyTurn, claude: startClaudeTurn, codex: startCodexTurn };
    for (const [host, start] of Object.entries(runners)) {
      const [readTurn, , frames] = workers[host];
      const cli = path.join(root, host + '.mjs');
      await writeFile(cli, `process.stdout.write(${JSON.stringify(frames.map(frame => JSON.stringify(frame)).join('\\n') + '\\n')});\nsetInterval(() => {}, 1000);\n`);
      const directory = path.join(root, host);
      const input = { directory, config, cli: { command: process.execPath, prefixArgs: [cli] }, message: 'Offline',
        workspace: root, route: { mode: 'direct' }, requestId: host, sessionId: randomUUID(),
        timeoutMs: 1500, managedResources: true };
      let available = 8 * 1024 ** 3, reads = 0;
      const workerAdmission = { root: slotRoot, freeMemory: () => ++reads === 2 ? 2048 * mib - 1 : available };
      const deps = { workerAdmission };
      await assert.rejects(start(input, deps), { code: 'worker-capacity', reason: 'memory' });
      assert.equal(await readFixture(path.join(directory, 'owner.json')), undefined);
      let guards = 0;
      await assert.rejects(start({ ...input, writeBlockReason: () => ++guards >= 3 ? 'round-finished' : undefined }, deps),
        { code: 'round-finished', notSent: true });
      assert.equal(await readFixture(path.join(directory, 'owner.json')), undefined);
      available = 2048 * mib;
      const worker = await start(input, deps);
      assert.equal(worker.accepted, true);
      provisioned.add(worker.workerPid);
      const limits = await waitForWorkerLimits(directory, host);
      assert.ok(['aggregate', 'split', 'single-tree', 'unsupported'].includes(limits.mode));
      await assert.rejects(checkWorkerCapacity(config, { root: slotRoot, freeMemory: () => available }), { code: 'worker-capacity' });
      const terminal = await eventually(async () => {
        const state = await readTurn(directory);
        return state.state === 'running' ? undefined : state;
      }, host + ' completion');
      assert.equal(terminal.error?.code, 'turn-timeout');
      await eventually(() => !isProcessAlive(worker.workerPid), host + ' worker exited');
      provisioned.delete(worker.workerPid);
    }
  });

test('worker hard limits leave a capacity-blocked dispatch queued without observing its host', async t => {
  const { store, ownerId, workspace } = await runtimeService(t);
  const config = { idleSessionCleanup: false, minFreePhysicalMemoryMB: 0xffffffff };
  const requestId = 'queued-for-memory';
  const record = { agentId: 'capacity-agent', ownerId, name: 'capacity-worker', sessionId: 'slot-session',
    target: 'codex-cli', workspace, created: true, lifetime: 'persistent', state: 'running',
    task: { taskId: 'slot-task', requestId, state: 'running', reports: [], answers: [], dispatches: [{
      requestId, kind: 'task', state: 'retrying', accepted: false, delivery: 'local-pending',
      nextAttemptAt: 1, error: { code: 'worker-capacity' },
    }] },
  };
  store.insert(record);
  let observed = 0;
  const monitor = createScopedMonitor({ store, config, runtime: { pollGeneration: 0 }, onPollComplete: () => {},
    drainSubmissions: async () => {}, expireStaleWork: async () => false, firstDispatchDeferred: () => false,
    negotiateTree: async () => {}, checkHost: async () => { observed++; return { observe: async () => { throw new Error('probe'); } }; },
    forgetBackend: () => {}, deferRetry: () => {},
  });
  await monitor.entryPoll(record.agentId);
  const dispatch = store.get(record.agentId).task.dispatches[0];
  assert.equal(observed, 0);
  assert.deepEqual([dispatch.requestId, dispatch.state, dispatch.error.reason], [requestId, 'retrying', 'memory']);
  assert.ok(dispatch.nextAttemptAt > Date.now());
});

async function cageFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'v260-native-job-'));
  const slots = path.join(root, 'slots');
  const script = path.join(root, 'worker.mjs');
  const owned = new Set();
  t.after(() => {
    for (const pid of owned) if (isProcessAlive(pid)) process.kill(pid);
  });
  await writeFile(script, `
    import { spawn } from 'node:child_process';
    import { existsSync, writeFileSync, renameSync } from 'node:fs';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { attachCurrentProcessToJobCage, reserveWorkerSlot, spawnHeadlessWorker } from ${JSON.stringify(cageModule)};
    const directory = process.argv.at(-1);
    const at = name => path.join(directory, name);
    const limits = await attachCurrentProcessToJobCage();
    if (process.env.FA_TEST_NESTED) {
      const { root, directory: nested } = JSON.parse(process.env.FA_TEST_NESTED);
      const admission = await reserveWorkerSlot({}, { root, freeMemory: () => 8 * 1024 ** 3 });
      const env = { ...process.env };
      delete env.FA_TEST_NESTED;
      const worker = await spawnHeadlessWorker(process.argv[1], nested, { admission, env });
      writeFileSync(at('nested.json'), JSON.stringify(worker));
    }
    const child = spawn(process.execPath, ['-e',
      "require('node:fs').writeFileSync(process.argv[1], 'started'); setInterval(() => {}, 1000)", at('child-started')],
      {stdio:'ignore', windowsHide:true});
    child.unref();
    while (!existsSync(at('child-started')) && child.exitCode === null) await delay(25);
    writeFileSync(at('ready.tmp'), JSON.stringify({limits, pid:process.pid, childPid:child.pid, childExit:child.exitCode,
      uv:process.env.UV_THREADPOOL_SIZE}));
    renameSync(at('ready.tmp'), at('ready.json'));
    while (!existsSync(at('stop'))) await delay(25);
    if (!limits.ok) child.kill();
    process.exit(0);
  `);
  const launch = async (name, extra = {}, { env = {}, slotRoot = slots, admissionPriority, priority } = {}) => {
    const directory = path.join(root, name);
    await mkdir(directory, { recursive: true });
    const config = { maxGlobalRunning: 30, ...extra };
    const admission = await reserveWorkerSlot(config, { root: slotRoot, freeMemory: () => 8 * 1024 ** 3, priority: admissionPriority });
    const { pid } = await spawnHeadlessWorker(script, directory, { env: { ...process.env, ...env }, admission, priority });
    owned.add(pid);
    return { pid, directory,
      async ready() {
        const info = await eventually(() => readFixture(path.join(directory, 'ready.json')), name);
        owned.add(info.childPid);
        if (info.limits.cagePid) owned.add(info.limits.cagePid);
        return info;
      },
      stop: () => writeFile(path.join(directory, 'stop'), ''),
    };
  };
  const gone = async pid => { await eventually(() => !isProcessAlive(pid), 'owned pid ' + pid); owned.delete(pid); };
  return { root, slots, launch, gone, owned };
}

test('worker hard limits Windows Job readback proves aggregate CPU, x64 layout, tree limits and independent lifetime',
  { skip: process.platform !== 'win32', timeout: 25000 }, async t => {
    const f = await cageFixture(t);
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', `
      const { constants: { priority }, getPriority, setPriority } = require('node:os');
      setPriority(process.pid, priority.PRIORITY_BELOW_NORMAL);
      console.log(getPriority());
    `], { timeout: 6000, windowsHide: true });
    const highClass = Number(stdout.trim()) === 19 ? 0x40 : 0x4000;
    if (highClass === 0x40) t.diagnostic('The host Job enforces IDLE on descendants, including the high worker.');
    const a = await f.launch('one', { cpuHardCapPercent: 100 }, { admissionPriority: 'low' });
    const one = await a.ready();
    const longPath = path.join('profile-' + 'p'.repeat(80), 'turn-' + 't'.repeat(160));
    const b = await f.launch(longPath, { workerActiveProcessLimit: 12, workerMemoryLimitMB: 2048 }, { priority: 'high' });
    const two = await b.ready();
    const readbacks = await Promise.all([one, two].map(value => queryWin32WorkerJob(value.limits.jobName, value.childPid)));
    const trees = await Promise.all([one, two].map(holder =>
      Promise.all([one, two].map(value => queryWin32WorkerJob(holder.limits.treeName, value.childPid)))));
    const readyPathLength = path.join(b.directory, 'worker-job.ready').length;
    const evidence = { one, two, readbacks, trees, readyPathLength };
    await writeFile(path.join(f.root, 'native-readback.json'), JSON.stringify(evidence, null, 2));
    assert.equal(one.limits.mode, 'aggregate', JSON.stringify(evidence));
    assert.equal(two.limits.jobName, one.limits.jobName);
    assert.equal(one.childExit, null, JSON.stringify(evidence));
    assert.equal(two.childExit, null, JSON.stringify(evidence));
    assert.equal(one.limits.cpuFlags, 5);
    assert.equal(one.limits.cpuRate, 8500);
    assert.equal(one.limits.sharedLimitFlags & 0x20, 0);
    assert.equal(two.limits.sharedLimitFlags & 0x20, 0);
    assert.equal(one.limits.treePriorityClass, 0x40);
    assert.equal(two.limits.treePriorityClass, 0x4000);
    assert.equal(one.limits.priorityClass, 0x40);
    assert.equal(two.limits.priorityClass, highClass);
    assert.equal(one.limits.activeProcessLimit, 48);
    assert.equal(one.limits.jobMemoryBytes, 4294967296);
    assert.equal(one.limits.treeFlags & 0x2228, 0x2228);
    if (process.arch === 'x64') {
      assert.deepEqual([one.limits.pointerBytes, one.limits.extendedLimitBytes, one.limits.jobMemoryOffset], [8, 144, 120]);
    }
    assert.equal(two.limits.activeProcessLimit, 12);
    assert.equal(two.limits.jobMemoryBytes, 2048 * mib);
    assert.ok(readyPathLength > 260);
    assert.deepEqual(readbacks, [0x40, highClass].map(priorityClass => ({ member: true, cpuFlags: 5, cpuRate: 8500, priorityClass })));
    assert.deepEqual(trees.map(row => row.map(info => info?.member)), [[true, false], [false, true]], JSON.stringify(evidence));
    await delay(500);
    assert.equal(isProcessAlive(b.pid), true, 'second worker remains ready before the first exits');
    assert.equal(isProcessAlive(two.childPid), true, 'second CLI remains ready before the first exits');
    await a.stop();
    await f.gone(a.pid);
    await f.gone(one.childPid);
    evidence.afterFirst = { peer: isProcessAlive(b.pid), descendant: isProcessAlive(two.childPid),
      shared: await queryWin32WorkerJob(two.limits.jobName, b.pid),
      peerJob: await queryWin32WorkerJob(two.limits.treeName, two.childPid) };
    await writeFile(path.join(f.root, 'native-readback.json'), JSON.stringify(evidence, null, 2));
    assert.equal(isProcessAlive(b.pid), true);
    assert.equal(isProcessAlive(two.childPid), true);
    process.kill(b.pid);
    await f.gone(b.pid);
    await f.gone(two.childPid);
    await checkWorkerCapacity({ maxGlobalRunning: 1 }, { root: f.slots, freeMemory: () => 8 * 1024 ** 3 });
  });

test('worker hard limits retain the host Job when aggregate nested assignment is denied',
  { skip: process.platform !== 'win32', timeout: 25000 }, async t => {
    const f = await cageFixture(t);
    const first = await f.launch('aggregate-peer');
    const peer = await first.ready();
    const nested = path.join(f.root, 'nested');
    await mkdir(nested);
    const outer = await f.launch('outer', { cpuHardCapPercent: 50, workerActiveProcessLimit: 12, workerMemoryLimitMB: 2048 }, {
      slotRoot: path.join(f.root, 'outer-slots'), env: { FA_TEST_NESTED: JSON.stringify({ root: f.slots, directory: nested }) },
    });
    const host = await outer.ready();
    const { pid } = await readFixture(path.join(outer.directory, 'nested.json'));
    f.owned.add(pid);
    const limits = await waitForWorkerLimits(nested, 'nested');
    if (limits.cagePid) f.owned.add(limits.cagePid);
    assert.equal(limits.sharedError, 5, JSON.stringify(limits));
    assert.equal(limits.exclusive, true);
    assert.equal(await readFixture(path.join(nested, 'ready.json')), undefined);
    await first.stop();
    await f.gone(first.pid);
    await f.gone(peer.childPid);
    const worker = await eventually(() => readFixture(path.join(nested, 'ready.json')), 'nested worker');
    f.owned.add(worker.childPid);
    const retained = await queryWin32WorkerJob(host.limits.treeName, worker.childPid);
    const outerCpu = await queryWin32WorkerJob(host.limits.jobName, worker.childPid);
    const evidence = { host, worker, retained, outerCpu };
    await writeFile(path.join(f.root, 'nested-readback.json'), JSON.stringify(evidence, null, 2));
    assert.equal(retained?.member, true);
    assert.equal(retained?.priorityClass, 0x40);
    assert.deepEqual(outerCpu, { member: true, cpuFlags: 5, cpuRate: 5000, priorityClass: 0x40 });
    assert.ok(['split', 'single-tree'].includes(limits.mode));
    if (limits.mode === 'split') assert.deepEqual([limits.cpuFlags, limits.cpuRate], [5, Math.floor(8500 / defaultMaxGlobalRunning())]);
    await writeFile(path.join(nested, 'stop'), '');
    await f.gone(pid);
    await f.gone(worker.childPid);
    assert.equal(isProcessAlive(outer.pid), true);
    await outer.stop();
    await f.gone(outer.pid);
    await f.gone(host.childPid);
  });
