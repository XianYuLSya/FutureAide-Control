import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installCliShims } from '../scripts/install-plugin.mjs';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { startHttpService } from '../src/claude-report-server.mjs';
import { ownerIdForSource } from '../src/calling-context.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { RosterStore, activeManagedRequestId, submissionRef } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { classifyManagedRole, resolveRoleDefaults } from '../src/team-config-defaults.mjs';
import { git, gitRoot, registered } from '../src/worktree-guard.mjs';

const exec = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
const conversation = 'v25-managed-reliability';
const ownerId = ownerIdForSource('antigravity', conversation);
const oldTime = '2000-01-01T00:00:00.000Z';
const model = { provider: 'openai', model: 'gpt-5.4' };
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(?:path|systemroot|systemdrive|windir|comspec|pathext|processor_architecture|number_of_processors|os)$/i.test(key)));

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'fa-v25-managed-'));
  const repo = path.join(home, 'repo');
  const workspace = path.join(repo, 'packages', 'app');
  const stateDirectory = path.join(home, 'state');
  const configFile = path.join(home, 'config.json');
  const desktopToken = path.join(home, 'desktop-token.json');
  const managedToken = path.join(home, 'managed-cli-caller.json');
  const roles = path.join(home, 'roles.md');
  const env = { ...hostEnv, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, TMPDIR: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', NO_PROXY: '127.0.0.1,localhost' };
  await mkdir(workspace, { recursive: true });
  const config = { configFile, workspace, stateDirectory, teamConfigPath: roles, reportPort: 0,
    antigravityCallerTokenFile: desktopToken, agentAutoCleanup: false, idleSessionCleanup: false,
    antigravityColdStartMonitor: false, disabledTargets: ['codex-desktop', 'dsh'] };
  await writeFile(configFile, JSON.stringify(config));
  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
  store.saveOwner({ ownerId, workspace, conversationId: conversation, source: 'antigravity', createdAt: oldTime });
  const trace = { creates: [], sends: [], observations: 0, history: 0, workers: 0 };
  const live = new Set();
  const adapter = (_record, deps) => {
    const recognized = () => live.has(deps.load().agentId);
    return {
      labels: { host: 'local test backend' }, requiredMethods: BACKEND_METHODS,
      probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
      create: async () => { trace.creates.push(deps.load()); return { sessionId: deps.load().sessionId, modelRequestsStarted: 0 }; },
      beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
      cursor: async () => ({ throughSeq: 0 }), model: async () => model, selectModel: async () => model,
      models: async () => ({ groups: [{ id: 'openai', provider: 'openai', models: [{ id: model.model, reasoningEfforts: ['high'] }] }],
        default: model, routableProviders: ['openai'] }),
      history: async () => { trace.history++; return { messages: [], hasMore: false }; },
      observe: async () => {
        trace.observations++;
        const record = deps.load();
        const running = recognized();
        const answered = deps.readNativeState()?.answered ?? [];
        return { sessionId: record.sessionId, taskId: record.task?.taskId, running, throughSeq: 0,
          questions: deps.readParentSubmissions().questions.filter(question => !answered.includes(question.id)),
          reports: [], changes: [],
          tree: { running, settled: !running, nodes: [{ sessionId: record.sessionId, status: running ? 'running' : 'idle' }] } };
      },
      deliver: async input => {
        assert.equal(input.writeBlockReason(), undefined);
        live.add(deps.load().agentId);
        trace.sends.push(input);
        return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
      },
      receipt: async () => undefined,
      turn: async () => ({ state: recognized() ? 'running' : 'ended', correlation: 'request-id' }),
      answer: async ({ answerId, message, questionIds }) => {
        const result = { consumedQuestionIds: questionIds, continuation: 'Parent answer: ' + message, taskId: deps.load().task.taskId };
        const native = deps.readNativeState() ?? {};
        deps.writeNativeState({ ...native, answered: [...(native.answered ?? []), ...questionIds],
          answers: { ...native.answers, [answerId]: result } });
        return result;
      },
      cancel: async () => ({ cancelRequested: true }), destroy: async () => ({ destroyed: true }),
    };
  };
  const service = createScopedAgents(config, { store, teamConfigPath: roles, backendAdapters: { 'codex-cli': adapter },
    startSharedMonitor: async () => { trace.workers++; return true; } });
  let server;
  t.after(async () => {
    try { await server?.close(); await service.drainPolls(); }
    finally { service.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
  });
  server = await startHttpService({ store, rosterId: store.identity(), port: 0,
    antigravityCallerTokenFile: desktopToken, managedCliTokenFile: managedToken,
    management: scopedManagement({ service }), roleOptions: { teamConfigPath: roles } });

  async function rpc(method, params = {}, { actor, surface = 'v2.5', headers = {} } = {}) {
    const token = JSON.parse(await readFile(actor ? managedToken : desktopToken, 'utf8')).token;
    const identity = actor ? {
      'x-futureaide-caller': 'managed-cli', 'x-futureaide-roster-id': store.identity(),
      'x-futureaide-agent-id': actor.agentId, 'x-futureaide-task-id': actor.task.taskId,
      'x-futureaide-request-id': activeManagedRequestId(actor.task), 'x-futureaide-target': actor.target,
    } : { 'x-futureaide-caller': 'antigravity', 'x-antigravity-conversation-id': conversation,
      'x-antigravity-workspace-b64': Buffer.from(workspace).toString('base64') };
    const response = await fetch(server.url, { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(surface ? { 'x-futureaide-surface': surface } : {}), authorization: 'Bearer ' + token, ...identity, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return response.json();
  }
  async function call(name, args, options) {
    const response = await rpc('tools/call', { name: 'futureaide_' + name, arguments: args }, options);
    return response.result?.content?.[0]?.text ? JSON.parse(response.result.content[0].text) : { error: response.error };
  }
  function seed(name, { parent, role, roleTier, readOnlyScout, running = true } = {}) {
    const agentId = 'agent-' + name;
    const requestId = 'request-' + name;
    const record = { agentId, name, ownerId, target: 'codex-cli', lifetime: 'persistent', workspace,
      sessionId: 'session-' + name, created: true, createdAt: oldTime, role, roleTier, readOnlyScout,
      ...(parent ? { parentAgentId: parent.agentId } : {}), state: running ? 'running' : 'completed',
      task: { taskId: 'task-' + name, requestId, startedAt: oldTime, state: running ? 'running' : 'completed',
        message: 'fixture task', reportProtocol: 1, reports: [], answers: [],
        dispatches: [{ requestId, accepted: true, state: running ? 'running' : 'completed', kind: 'task' }] },
      observation: { running, stalled: true, lastStep: 'Old quiet step', questions: [] } };
    store.insert(record);
    if (running) live.add(agentId);
    return record;
  }
  function post(record, kind, message, final = false) {
    const result = store.submitParentMessage(record.agentId, { kind, message, final },
      { target: record.target, taskId: record.task.taskId, requestId: activeManagedRequestId(record.task) });
    assert.equal(result.accepted, true, JSON.stringify(result));
    return result.submissionId;
  }
  function finish(record, outcome = 'completed') {
    live.delete(record.agentId);
    const current = store.get(record.agentId);
    current.state = current.task.state = outcome;
    current.observation = { running: false, questions: [], tree: { running: false, settled: true } };
    store.save(current);
    return current;
  }
  const bin = path.join(home, 'bin');
  assert.equal((await installCliShims({ sourceRoot, configFile, binDir: bin })).registered, true);
  const shimsEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
  shimsEnv.PATH = bin + path.delimiter + (process.env.PATH ?? '');
  async function wake(command) {
    const windows = process.platform === 'win32';
    const shell = windows ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh';
    const args = windows ? ['/d', '/c', command] : ['-c', command];
    const { stdout } = await exec(shell, args, { env: shimsEnv, cwd: workspace, timeout: 15000, windowsVerbatimArguments: windows });
    return JSON.parse(stdout);
  }
  return { repo, workspace, roles, env, store, service, trace, call, rpc, seed, post, finish, wake };
}

test('X02 answer receipts from both tool generations skip prior questions and reports', async t => {
  for (const name of ['answer', 'answer_agent']) await t.test(name, async sub => {
    const f = await fixture(sub);
    const member = f.seed('asks');
    const oldQuestion = f.post(member, 'ask', 'answered old question');
    f.post(member, 'ask', 'still unregistered old question');
    f.post(member, 'report', 'old progress report');
    const receipt = await f.call(name, { name: member.name, question_id: submissionRef(oldQuestion), message: 'partial answer' });
    assert.equal(receipt.answered, true, JSON.stringify(receipt));
    assert.match(receipt.wakeCmd, new RegExp(receipt.taskKey + '.*--after "[A-Za-z0-9_.-]+"'));
    const current = f.store.get(member.agentId);
    assert.equal(current.task.answers[0].dispatched, false);
    const { agent } = await f.call('list', { scope: 'agent', name: member.name, detail: true });
    assert.deepEqual(agent.questions.map(question => question.message), ['still unregistered old question']);
    assert.equal(agent.activity.answeredPendingDelivery, 1);
    const oldOnly = await f.wake(receipt.wakeCmd + ' --timeout 0');
    assert.equal(oldOnly.timedOut, true);
    assert.equal(oldOnly.questions, undefined);
    const next = f.post(current, 'ask', 'question after answer commit');
    const observed = await f.wake(receipt.wakeCmd);
    assert.deepEqual(observed.questions.map(question => [question.question_id, question.message]),
      [[submissionRef(next), 'question after answer commit']]);
    assert.equal(observed.questions[0].taskKey, receipt.taskKey);
    assert.equal(observed.done, false);
  });
});

test('X02 busy receipts retain their own fenced boundary through consecutive inputs', async t => {
  for (const name of ['run', 'run_agent', 'send_agent']) await t.test(name, async sub => {
    const f = await fixture(sub);
    const member = f.seed('busy');
    f.post(member, 'report', 'old milestone');
    const first = await f.call(name, { name: member.name, message: 'first supplement', mode: 'queue', detail: true });
    assert.match(first.wakeCmd, /--after "[A-Za-z0-9_.-]+"/);
    const early = await f.wake(first.wakeCmd + ' --timeout 0');
    assert.equal(early.timedOut, true);
    f.post(member, 'report', 'milestone between two commits');
    const second = await f.call(name, { name: member.name, message: 'second supplement', mode: 'queue', detail: true });
    assert.match(second.wakeCmd, /--after "[A-Za-z0-9_.-]+"/);
    assert.notEqual(first.taskKey, second.taskKey);
    const firstResult = await f.wake(first.wakeCmd);
    assert.deepEqual(firstResult.results.map(row => [row.taskKey, row.message, row.final]),
      [[first.taskKey, 'milestone between two commits', false]]);
    assert.equal(firstResult.done, false);
    assert.equal((await f.wake(second.wakeCmd + ' --timeout 0')).timedOut, true);
    const next = f.post(member, 'ask', 'question after both commits');
    const secondResult = await f.wake(second.wakeCmd);
    assert.deepEqual(secondResult.questions.map(question => [question.taskKey, question.question_id]),
      [[second.taskKey, submissionRef(next)]]);
  });
});

test('X02 a report committed before the busy call returns survives its wait boundary', async t => {
  const f = await fixture(t);
  const member = f.seed('commit-fence');
  f.post(member, 'report', 'before the supplement transaction');
  const enqueue = f.store.enqueueSupplement.bind(f.store);
  f.store.enqueueSupplement = (...args) => {
    const accepted = enqueue(...args);
    if (accepted) f.post(member, 'report', 'after the supplement transaction');
    return accepted;
  };
  const batch = await f.call('run', { tasks: [{ name: member.name, message: 'continue' }] });
  assert.match(batch.wakeCmd, /--barrier all --after /);
  const wake = await f.wake(batch.wakeCmd);
  assert.deepEqual(wake.results.map(result => result.message), ['after the supplement transaction']);
  assert.equal(wake.done, false);
  assert.equal(wake.timedOut, false);
  f.finish(member, 'failed');
  const stopped = await f.wake(batch.wakeCmd);
  assert.deepEqual(stopped.results.map(result => [result.type, result.final]), [['report', false], ['failed', true]]);
  assert.equal(stopped.done, true);
});

test('X03 batch lists count direct running children and restore the stalled state', async t => {
  const f = await fixture(t);
  const parent = f.seed('parent');
  const first = f.seed('first', { parent });
  const second = f.seed('second', { parent });
  f.seed('grandchild', { parent: first });
  f.seed('finished-child', { parent, running: false });
  const sibling = f.seed('sibling');
  let activityReads = 0;
  const listActivity = f.store.listActivity.bind(f.store);
  f.store.listActivity = records => { activityReads++; return listActivity(records); };
  const changed = f.store.changed();
  const scopes = ['team', 'all', 'agent'];
  async function rowFor(scope, name, legacy = false) {
    const rows = await f.call(legacy ? 'list_agents' : 'list', { scope, name }, legacy ? { surface: null } : undefined);
    return scope === 'agent' ? rows.agent : scope === 'team' ? rows.items[0] : rows.teams[0].items[0];
  }
  for (const scope of scopes) {
    const row = await rowFor(scope, parent.name);
    assert.equal(row.activity.runningChildren, 2);
    assert.equal(row.activity.step, '等待下属收工');
    assert.equal(row.stalled, false);
  }
  assert.equal(activityReads, 3);
  assert.equal(f.store.changed(), changed);
  assert.equal(f.trace.observations + f.trace.history + f.trace.workers, 0);
  async function assertEquivalentActivity(name, step, stalled) {
    for (const scope of scopes) {
      const modern = await rowFor(scope, name);
      const legacy = await rowFor(scope, name, true);
      assert.deepEqual([modern.activity.step, modern.stalled === true], [step, stalled], `modern ${scope}`);
      assert.deepEqual([legacy.activity, legacy.stalled === true], [step, stalled], `legacy ${scope}`);
    }
  }
  await assertEquivalentActivity(parent.name, '等待下属收工', false);
  await assertEquivalentActivity(sibling.name, 'Old quiet step', true);
  f.finish(first);
  assert.equal((await f.call('list', { name: parent.name })).items[0].activity.runningChildren, 1);
  f.finish(second);
  const row = (await f.call('list', { name: parent.name })).items[0];
  assert.equal(row.stalled, true);
  assert.equal(row.activity.step, 'Old quiet step');
  assert.equal(row.activity.runningChildren, undefined);
  await assertEquivalentActivity(parent.name, 'Old quiet step', true);
});

test('X04 role presets select exact reviewer tiers and the declared default lifetime', async t => {
  const f = await fixture(t);
  const roleOptions = { teamConfigPath: f.roles, env: f.env };
  for (const role of ['主策', '总策', '统筹', '主管', '总控']) assert.equal(classifyManagedRole(role, roleOptions), 'lead');
  await writeFile(f.roles, [
    '| 角色 | 模型 | 运行端 | 职责 |',
    '| --- | --- | --- | --- |',
    '| 协作专员 | GPT-6.2-Sol, high | codex-cli（默认 once）带树可覆盖 persistent | 带队、派单、统筹 |',
    '| 审查官-方案 / 审查寻优 | Gemini-4-Neon-high | agy-cli（默认 once；特殊 persistent） | 统筹代码审查 |',
    '| 审查官-代码 / 代码把关 | GPT-6.2-Sol, high | codex-cli once（可选 persistent） | 执行 |',
    '| 审查官-高危 / 高危把关 | Claude Opus 5.5, max | claude-cli persistent（特例 once） | 总控 |',
  ].join('\n'));
  assert.equal(classifyManagedRole('协作专员', roleOptions), 'lead');
  assert.equal(resolveRoleDefaults('协作专员', roleOptions).lifetime, 'once');
  for (const [role, alias, target, modelId, lifetime] of [
    ['审查官-方案', '审查寻优', 'agy-cli', 'gemini-4-neon-high', 'once'],
    ['审查官-代码', '代码把关', 'codex-cli', 'gpt-6.2-sol', 'once'],
    ['审查官-高危', '高危把关', 'claude-cli', 'claude-opus-5-5', 'persistent'],
  ]) for (const spelling of [role, alias, role + ' / ' + alias]) {
    const preset = resolveRoleDefaults(spelling, roleOptions);
    assert.deepEqual([preset.roleKey, preset.target, preset.model, preset.lifetime], [role, target, modelId, lifetime]);
    assert.equal(classifyManagedRole(spelling, roleOptions), 'review');
  }
});

test('X04 explicit tiers persist and managed authorization preflights the effective whole batch', async t => {
  const f = await fixture(t);
  for (const tier of ['lead', 'review', 'scout', 'base']) {
    const result = await f.call('run', { name: 'reserved-' + tier, role_tier: tier, lifetime: 'persistent' });
    assert.ok(!result.error, JSON.stringify(result));
    const record = f.store.named(ownerId, 'reserved-' + tier);
    assert.equal(record.roleTier, tier);
    assert.equal(record.lifetime, 'persistent');
  }
  const lead = f.seed('delegator', { role: '执行师', roleTier: 'lead' });
  const reviewer = f.seed('reviewer', { role: '执行师', roleTier: 'review' });
  const downgraded = f.seed('downgraded', { role: '团队长', roleTier: 'base' });
  const scout = f.seed('read-only', { role: '团队长', roleTier: 'lead', readOnlyScout: true });
  const before = f.store.changed();
  const reviewInput = { actor: reviewer };
  for (const [args, options] of [
    [{ tasks: [{ name: 'allowed', role_tier: 'scout', message: 'read' }, { name: 'forbidden', role_tier: 'lead', message: 'escalate' }] }, reviewInput],
    [{ role_tier: 'lead', tasks: [{ name: 'override', role_tier: 'scout', message: 'read' }] }, reviewInput],
    [{ name: 'forbidden', message: 'write', role_tier: 'lead' }, { actor: downgraded }],
    [{ name: 'forbidden', message: 'write', role_tier: 'lead' }, { actor: scout }],
    [{ name: 'forbidden', message: 'write', role_tier: 'lead' }, { actor: lead, headers: { 'x-futureaide-request-id': 'stale' } }],
    [{ name: 'forbidden', message: 'write', role_tier: 'owner' }, { actor: lead }],
    [{ tasks: [{ name: 'duplicate', message: 'one' }, { name: 'duplicate', message: 'two' }] }, { actor: lead }],
  ]) {
    const result = await f.call('run', args, options);
    assert.ok(result.error, JSON.stringify(result));
  }
  assert.equal(f.store.changed(), before);
  const tools = (await f.rpc('tools/list', {}, { actor: lead })).result.tools;
  assert.ok(tools.some(tool => tool.name === 'futureaide_run'));
  assert.ok(!(await f.rpc('tools/list', {}, { actor: downgraded })).result.tools.some(tool => tool.name === 'futureaide_run'));
  const delegated = await f.call('run', { name: 'assigned', role_tier: 'review' }, { actor: lead });
  assert.ok(!delegated.error, JSON.stringify(delegated));
  assert.equal(f.store.named(ownerId, 'assigned').roleTier, 'review');
  const read = await f.call('run', { name: 'solo-scout', role_tier: 'scout', message: 'inspect' }, reviewInput);
  assert.ok(!read.error, JSON.stringify(read));
  const readOnly = f.store.named(ownerId, 'solo-scout');
  assert.equal(readOnly.roleTier, 'scout');
  assert.equal(readOnly.readOnlyScout, true);
  const conflict = await f.call('run', { name: 'assigned', role_tier: 'lead', message: 'relabel' }, { actor: lead });
  assert.equal(conflict.error.code, 'role-tier-conflict');
  assert.equal(f.store.named(ownerId, 'assigned').roleTier, 'review');
});

test('X04 a downgraded lead stays base when a saved member is revived', async t => {
  const f = await fixture(t);
  f.store.saveAgentStub({ agentId: 'agent-archived-old', rootOwnerId: ownerId, ownerId, name: 'archived',
    role: '团队长', roleTier: 'base', target: 'codex-cli', workspace: f.workspace });
  assert.equal(f.store.agentStub('agent-archived-old').roleTier, 'base');
  const revived = await f.call('team', { action: 'adopt', target: 'archived', message: 'start again' });
  assert.equal(revived.ok, true, JSON.stringify(revived));
  const record = f.store.named(ownerId, 'archived');
  assert.equal(record.roleTier, 'base');
  await f.service.poll(record.agentId);
  const actor = f.store.get(record.agentId);
  const discovery = (await f.rpc('tools/list', {}, { actor })).result.tools;
  assert.ok(!discovery.some(tool => tool.name === 'futureaide_run'));
});

test('X04 nested monorepo worktrees inherit the direct parent HEAD and merge into its real index', async t => {
  const f = await fixture(t);
  const shell = async (cwd, ...args) => (await git(cwd, args, { env: f.env })).stdout.trim();
  await shell(f.repo, 'init');
  await shell(f.repo, 'config', 'user.name', 'Fixture');
  await shell(f.repo, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(f.repo, '.gitignore'), '.work/\n');
  await writeFile(path.join(f.workspace, 'base.txt'), 'initial\n');
  await shell(f.repo, 'add', '.');
  await shell(f.repo, 'commit', '-m', 'base');
  const base = await shell(f.repo, 'rev-parse', 'HEAD');
  const primaryIndex = await shell(f.repo, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const rootBefore = await readFile(primaryIndex);
  const leadReceipt = await f.call('run', { name: 'lead', role_tier: 'lead', worktree: true, message: 'work', lifetime: 'persistent' }, {});
  assert.ok(!leadReceipt.error, JSON.stringify(leadReceipt));
  let lead = f.store.named(ownerId, 'lead');
  await f.service.poll(lead.agentId);
  lead = f.store.get(lead.agentId);
  const leadRoot = await gitRoot(lead.workspace);
  assert.equal(await shell(leadRoot, 'rev-parse', 'HEAD'), base);
  await writeFile(path.join(lead.workspace, 'base.txt'), 'parent revision\n');
  await shell(leadRoot, 'add', '--', 'packages/app/base.txt');
  await shell(leadRoot, 'commit', '-m', 'parent revision');
  const leadHead = await shell(leadRoot, 'rev-parse', 'HEAD');
  const inherited = await f.call('run', { name: 'inherited', role_tier: 'lead', message: 'reuse' }, { actor: lead });
  assert.ok(!inherited.error, JSON.stringify(inherited));
  let direct = f.store.named(ownerId, 'inherited');
  assert.equal(await realpath(direct.workspace), await realpath(lead.workspace));
  await f.service.poll(direct.agentId);
  direct = f.store.get(direct.agentId);
  const nested = await f.call('run', { name: 'nested', worktree: true, message: 'change', lifetime: 'persistent' }, { actor: direct });
  assert.ok(!nested.error, JSON.stringify(nested));
  const child = f.store.named(ownerId, 'nested');
  assert.equal(child.parentAgentId, direct.agentId);
  assert.equal(child.callerWorkspace, await realpath(direct.workspace));
  assert.equal(child.worktreeBaseHead, leadHead);
  assert.equal(await readFile(path.join(child.workspace, 'base.txt'), 'utf8'), 'parent revision\n');
  await f.service.poll(child.agentId);
  f.finish(child);
  await writeFile(path.join(child.workspace, 'child.txt'), 'nested change\n');
  const moved = f.seed('different-parent');
  f.store.reparentAgent(child.agentId, moved.agentId);
  const wrong = await f.call('team', { action: 'merge', target: 'different-parent/nested', taskKey: nested.taskKey }, { actor: lead });
  assert.ok(wrong.error);
  const wrongOwner = await f.call('team', { action: 'merge', target: 'different-parent/nested', taskKey: nested.taskKey });
  assert.equal(wrongOwner.error.code, 'worktree-binding-changed');
  assert.deepEqual(await readFile(primaryIndex), rootBefore);
  f.store.reparentAgent(child.agentId, direct.agentId);
  const merged = await f.call('team', { action: 'merge', target: 'lead/inherited/nested', taskKey: nested.taskKey }, { actor: direct });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(await readFile(path.join(lead.workspace, 'child.txt'), 'utf8'), 'nested change\n');
  assert.equal(await shell(leadRoot, 'show', ':packages/app/child.txt'), 'nested change');
  assert.equal(await registered(f.repo, child.worktreePath), false);
  assert.equal(await readFile(path.join(f.workspace, 'base.txt'), 'utf8'), 'initial\n');
  await assert.rejects(readFile(path.join(f.workspace, 'child.txt')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(primaryIndex), rootBefore);
  assert.equal(await shell(f.repo, 'rev-parse', 'HEAD'), base);
});
