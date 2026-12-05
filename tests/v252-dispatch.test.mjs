import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { ownerIdForSource } from '../src/calling-context.mjs';
import { startHttpService } from '../src/claude-report-server.mjs';
import { createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { activeManagedRequestId, RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { forwardCall, legacyRunSchema, legacyTeamSchema, mapLegacyCall, publicTool, runSchema, teamSchema, validateToolArgs } from '../src/tool-contract.mjs';
import { captureWorkspace } from '../src/workspace-diff.mjs';
import { git, gitRoot, registered } from '../src/worktree-guard.mjs';

const rawExec = promisify(execFile);
const exec = (file, args, options) => rawExec(file, args, { windowsHide: true, ...options });
const windows = process.platform === 'win32';
const conversation = 'dispatch-v252-fixture';
const ownerId = ownerIdForSource('antigravity', conversation);
const modelA = 'fixture-model-a';
const modelB = 'fixture-model-b';
const g = async (cwd, args) => (await git(cwd, args, { timeout: 10000 })).stdout.trim();
const shellState = async repo => Promise.all([
  g(repo, ['worktree', 'list', '--porcelain']), g(repo, ['show-ref']), g(repo, ['status', '--porcelain']),
]);

async function seedRepo(repo, marker) {
  await mkdir(path.join(repo, 'pkg', 'deep'), { recursive: true });
  await g(repo, ['init', '-q']);
  await g(repo, ['config', 'user.name', 'Dispatch Fixture']);
  await g(repo, ['config', 'user.email', 'dispatch@example.invalid']);
  await writeFile(path.join(repo, '.gitignore'), '.work/\n');
  await writeFile(path.join(repo, 'README.md'), marker);
  await writeFile(path.join(repo, 'pkg', 'deep', 'base.txt'), marker);
  await g(repo, ['add', '.']);
  await g(repo, ['commit', '-qm', 'base']);
  return g(repo, ['rev-parse', 'HEAD']);
}

async function fixture(t, { delayFirstCapture = false } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'fa-dispatch-v252-'));
  const scope = path.join(home, 'allowed');
  const stateDirectory = path.join(home, 'state');
  const file = path.join(stateDirectory, 'roster.sqlite');
  const tokenFile = path.join(stateDirectory, 'managed-cli-caller.json');
  const desktopTokenFile = path.join(stateDirectory, 'desktop-token.json');
  const config = { workspace: scope, stateDirectory, agentAutoCleanup: true, idleSessionCleanup: false,
    antigravityColdStartMonitor: false, disabledTargets: ['codex-desktop', 'dsh'] };
  const src = path.join(scope, 'src');
  const android = path.join(scope, 'android');
  const [srcHead, androidHead] = await Promise.all([seedRepo(src, 'source base\n'), seedRepo(android, 'android base\n')]);
  const realScope = await realpath(scope);
  const store = new RosterStore(file);
  store.saveOwner({ ownerId, workspace: realScope, conversationId: conversation, source: 'antigravity' });
  const trace = { create: [], dispatch: [], cancel: [], monitors: 0 };
  const active = new Set();
  const model = { provider: 'openai', model: modelA };
  const adapter = (_record, deps) => ({
    labels: { host: 'local fixture' }, requiredMethods: BACKEND_METHODS,
    probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => {
      const current = deps.load();
      trace.create.push(current);
      return { sessionId: current.sessionId, modelRequestsStarted: 0 };
    },
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }), model: async () => model, selectModel: async () => model,
    models: async () => ({ groups: [{ id: 'openai', models: [modelA, modelB].map(id => ({ id, reasoningEfforts: ['low', 'high'] })) }],
      default: model, routableProviders: ['openai'] }),
    history: async () => ({ messages: [], hasMore: false }),
    observe: async () => {
      const member = deps.load();
      const running = active.has(member.agentId);
      return { sessionId: member.sessionId, taskId: member.task?.taskId, running, throughSeq: 0,
        reports: [], questions: [], changes: [], tree: { running, settled: !running,
          nodes: [{ sessionId: member.sessionId, status: running ? 'running' : 'idle' }] } };
    },
    deliver: async input => {
      const member = deps.load();
      assert.equal(input.writeBlockReason(), undefined);
      const { stdout } = await exec(process.execPath, ['-p', 'process.cwd()'], { cwd: member.workspace, timeout: 5000 });
      trace.dispatch.push({ member, input, cwd: stdout.trim() });
      if (member.worktreePath && /^write /.test(input.message)) {
        await writeFile(path.join(member.workspace, 'shared.txt'), input.message);
      }
      active.add(member.agentId);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
    turn: async () => ({ state: active.has(deps.load().agentId) ? 'running' : 'ended', correlation: 'request-id' }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => { trace.cancel.push(deps.load().agentId); return { cancelRequested: true }; },
    destroy: async () => ({ destroyed: true }),
  });
  const sampled = new Set();
  const service = createScopedAgents(config, { store, backendAdapters: { 'codex-cli': adapter },
    ...(delayFirstCapture ? { captureFiles: async cwd => {
      if (!sampled.has(cwd)) {
        sampled.add(cwd);
        await delay(750);
      }
      return captureWorkspace(cwd);
    } } : {}),
    startSharedMonitor: async () => { trace.monitors++; return true; } });
  const bridges = [];
  let server;
  t.after(async () => {
    try {
      await Promise.all(bridges.map(bridge => bridge.close()));
      await server?.close();
      await service.drainPolls();
    } finally {
      service.close();
      await rm(home, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  server = await startHttpService({ store, rosterId: store.identity(), port: 0,
    antigravityCallerTokenFile: desktopTokenFile, managedCliTokenFile: tokenFile,
    management: scopedManagement({ service }) });
  const token = async filename => JSON.parse(await readFile(filename, 'utf8')).token;
  const seed = (name, { parent, roleTier, workspace = realScope, state = 'running', lifetime = 'persistent', error, target = 'codex-cli' } = {}) => {
    const requestId = 'request-' + name;
    const member = { agentId: 'agent-' + name, ownerId, name, roleTier, workspace, state, lifetime, target, error,
      sessionId: 'session-' + name, created: true, ...(parent ? { parentAgentId: parent.agentId } : {}),
      task: { taskId: 'task-' + name, requestId, state, message: 'old round', reports: [], answers: [],
        dispatches: [{ kind: 'task', requestId, accepted: true, state }] },
      observation: { running: state === 'running', questions: [] },
    };
    store.insert(member);
    return member;
  };
  const unpack = result => JSON.parse(result.content[0].text);
  const call = async (name, args, actor) => {
    const identity = actor ? {
      'x-futureaide-caller': 'managed-cli', 'x-futureaide-roster-id': store.identity(),
      'x-futureaide-agent-id': actor.agentId, 'x-futureaide-task-id': actor.task.taskId,
      'x-futureaide-request-id': activeManagedRequestId(actor.task), 'x-futureaide-target': actor.target,
    } : { 'x-futureaide-caller': 'antigravity', 'x-antigravity-conversation-id': conversation,
      'x-antigravity-workspace-b64': Buffer.from(realScope).toString('base64') };
    const response = await fetch(server.url, { method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...identity,
        'x-futureaide-surface': 'fac-v3', 'x-futureaide-contract': '2.6', authorization: 'Bearer ' + await token(actor ? tokenFile : desktopTokenFile) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'fac_' + name, arguments: args } }) });
    const json = await response.json();
    return json.result ? unpack(json.result) : { error: json.error };
  };
  const bridge = async actor => {
    const callback = createCliCallbackServer({ roster: file, agentId: actor.agentId, taskId: actor.task.taskId,
      requestId: activeManagedRequestId(actor.task), target: actor.target, port: new URL(server.url).port,
      token: await token(tokenFile), env: { FUTUREAIDE_MANAGED_CLI: '1' } });
    bridges.push(callback);
    return async (name, args) => unpack(await callback.callTool('fac_' + name, args));
  };
  const poll = async name => {
    const { agentId } = store.named(ownerId, name);
    await service.poll(agentId);
    return store.get(agentId);
  };
  const finish = async name => {
    const member = await poll(name);
    active.delete(member.agentId);
    member.state = member.task.state = 'completed';
    member.observation = { running: false, questions: [], tree: { running: false, settled: true } };
    for (const dispatch of member.task.dispatches) dispatch.state = 'completed';
    store.save(member);
    return member;
  };
  const snapshot = () => Object.fromEntries(['agents', 'task_keys', 'backend_state', 'supplements', 'owners']
    .map(table => [table, store.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
  return { home, scope: realScope, src, android, srcHead, androidHead, store, service, trace, seed, call, bridge, poll, finish, snapshot };
}

const runSpec = { target: 'codex-cli', worktree: true, detail: true };
const assertError = (result, code) => assert.equal(result.error?.code, code, JSON.stringify(result));

test('dispatch resolves single and batch workdir to live sources and the original merge key', async t => {
  const f = await fixture(t, { delayFirstCapture: true });
  const lead = f.seed('lead', { roleTier: 'lead' });
  const deep = await f.call('run', { ...runSpec, name: 'deep', workdir: 'src/pkg/deep', message: 'write deep' }, lead);
  const batched = await f.call('run', { ...runSpec, workdir: 'src', tasks: [
    { name: 'source', message: 'write source' }, { name: 'mobile', workdir: f.android, message: 'write android' },
  ] }, lead);
  const shared = await f.call('run', { name: 'shared', message: 'Use the selected directory', target: 'codex-cli', workdir: 'android/pkg/deep', detail: true }, lead);
  assert.ok(shared.taskKey, JSON.stringify(shared));
  assert.equal(f.store.named(ownerId, 'shared').workspace, path.join(f.android, 'pkg', 'deep'));
  assert.ok(deep.taskKey, JSON.stringify(deep));
  const batchKeys = batched.items.map(item => item.taskKey);
  assert.equal(batchKeys.filter(Boolean).length, 2, JSON.stringify(batched));
  const expected = [
    ['deep', deep.taskKey, f.src, f.srcHead, 'pkg/deep/shared.txt', 'write deep'],
    ['source', batchKeys[0], f.src, f.srcHead, 'shared.txt', 'write source'],
    ['mobile', batchKeys[1], f.android, f.androidHead, 'shared.txt', 'write android'],
  ];
  for (const [name, key, repo, base, relative, content] of expected) {
    const record = await f.finish(name);
    assert.equal(record.repoRoot, repo);
    assert.equal(record.worktreeBaseHead, base);
    assert.equal(await g(record.worktreePath, ['rev-parse', 'HEAD']), base);
    assert.equal(f.trace.dispatch.find(entry => entry.member.agentId === record.agentId).cwd, record.workspace);
    assert.equal(record.workspace, path.dirname(path.join(record.worktreePath, relative)));
    assert.equal(await gitRoot(record.workspace), record.worktreePath);
    assert.equal(f.store.resolveTaskKeyAnyOwner(key, { readOnly: true }).agentId, record.agentId);
    const changes = await f.call('inspect', { view: 'changes', name, detail: true }, lead);
    assert.deepEqual(changes.changes.map(change => path.relative(record.worktreePath, change.path).split(path.sep).join('/')), [relative]);
    if (windows) {
      const input = { action: 'merge', target: name, taskKey: key, detail: true };
      const merged = await f.call('team', input, lead);
      assert.equal(merged.ok, true, JSON.stringify(merged));
      assert.equal(merged.worktreeRemoved, true);
      assert.equal(merged.recordClosed, true);
      assert.deepEqual(merged.mergedFiles, [relative]);
      assert.equal(await registered(repo, record.worktreePath), false);
      assert.equal(await readFile(path.join(repo, relative), 'utf8'), content);
      assert.equal(await g(repo, ['show', ':' + relative]), content);
      assert.deepEqual(await f.call('team', input, lead), merged);
    }
  }
  assert.notEqual(f.srcHead, f.androidHead);
  if (windows) {
    assert.equal(await g(f.android, ['diff', '--cached', '--name-only']), 'shared.txt');
    assert.equal(await g(f.src, ['diff', '--cached', '--name-only']), 'pkg/deep/shared.txt\nshared.txt');
    const androidBefore = await shellState(f.android);
    await rename(f.src, path.join(f.scope, 'saved-source'));
    await symlink(f.android, f.src, windows ? 'junction' : 'dir');
    assertError(await f.call('team', { action: 'merge', target: 'deep', taskKey: deep.taskKey, detail: true }, lead), 'worktree-binding-changed');
    assert.deepEqual(await shellState(f.android), androidBefore);
  }
});

test('dispatch rejects a whole batch before creation and verifies the saved source when reusing or merging', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead', { roleTier: 'lead' });
  const outside = path.join(f.home, 'allowed-neighbor');
  await seedRepo(outside, 'outside');
  await mkdir(path.join(f.src, 'untracked-only'));
  const external = path.join(f.scope, 'linked');
  await g(outside, ['worktree', 'add', '--detach', external, 'HEAD']);
  const alias = path.join(f.scope, 'alias');
  const escape = path.join(f.scope, 'escape');
  await symlink(f.src, alias, windows ? 'junction' : 'dir');
  await symlink(outside, escape, windows ? 'junction' : 'dir');
  const before = f.snapshot();
  const sourceBefore = await shellState(f.src);
  const mobileBefore = await shellState(f.android);
  const invalid = [
    ['missing', 'invalid-workspace'], ['src/README.md', 'invalid-workspace'],
    ['../allowed-neighbor', 'permission-denied'], [outside, 'permission-denied'],
    ['escape', 'permission-denied'], ['linked', 'worktree-unverified'],
    ['src/untracked-only', 'invalid-workspace'],
  ];
  if (windows) invalid.push([(path.parse(f.scope).root.startsWith('C:') ? 'Z:' : 'C:') + '\\', 'permission-denied']);
  for (const [workdir, code] of invalid) {
    assertError(await f.call('run', { ...runSpec, workdir: 'src', tasks: [
      { name: 'valid', message: 'write valid' }, { name: 'invalid', workdir, message: 'outside selection' },
    ] }, lead), code);
  }
  assertError(await f.call('run', { ...runSpec, workdir: 'src', tasks: [
    { name: 'valid', message: 'write valid' }, { name: 'invalid', baseSha: 'invalid-sha', message: 'invalid base' },
  ] }, lead), 'invalid-arguments');
  const deepLead = f.seed('deep-lead', { roleTier: 'lead', workspace: path.join(f.src, 'pkg') });
  assertError(await f.call('run', { ...runSpec, name: 'invalid', workdir: 'deep', message: 'ancestor checkout' }, deepLead), 'permission-denied');
  assert.deepEqual(f.snapshot().agents.filter(row => row.id !== deepLead.agentId), before.agents);
  assert.deepEqual(f.snapshot().task_keys, before.task_keys);
  assert.deepEqual(f.snapshot().backend_state, before.backend_state);
  assert.deepEqual(await shellState(f.src), sourceBefore);
  assert.deepEqual(await shellState(f.android), mobileBefore);
  assert.equal(f.trace.create.length + f.trace.dispatch.length + f.trace.monitors, 0);
  await assert.rejects(lstat(path.join(f.src, '.work')), { code: 'ENOENT' });

  const first = await f.call('run', { ...runSpec, name: 'bound', lifetime: 'persistent', workdir: 'alias', message: 'write first' }, lead);
  assert.ok(first.taskKey, JSON.stringify(first));
  await f.finish('bound');
  const second = await f.call('run', { ...runSpec, name: 'bound', workdir: f.src, message: 'write second' }, lead);
  assert.ok(second.taskKey, JSON.stringify(second));
  assert.equal(f.store.resolveTaskKeyAnyOwner(first.taskKey).agentId, f.store.resolveTaskKeyAnyOwner(second.taskKey).agentId);
  await f.finish('bound');
  const beforeChange = f.snapshot();
  assertError(await f.call('run', { ...runSpec, name: 'bound', workdir: 'android', message: 'wrong checkout' }, lead), 'worktree-binding-changed');
  assert.deepEqual(f.snapshot(), beforeChange);
  await rename(alias, path.join(f.scope, 'old-alias'));
  await symlink(f.android, alias, windows ? 'junction' : 'dir');
  assertError(await f.call('team', { action: 'merge', target: 'bound', taskKey: second.taskKey, detail: true }, lead), 'worktree-binding-changed');
  assert.deepEqual(f.snapshot(), beforeChange);
  assert.deepEqual(await shellState(f.android), mobileBefore);
  await assert.rejects(lstat(path.join(f.src, 'shared.txt')), { code: 'ENOENT' });
});

test('owner reparenting invalidates the original root workdir binding before reuse or merge', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead', { roleTier: 'lead', workspace: f.scope });
  const sent = await f.call('run', { ...runSpec, name: 'root-child', lifetime: 'persistent', workdir: 'src', message: 'write root child' });
  assert.ok(sent.taskKey, JSON.stringify(sent));
  const record = await f.finish('root-child');
  assert.equal(record.workdirBinding.parentAgentId, null);
  const moved = await f.call('team', { action: 'reparent', target: record.name, parent: lead.name, detail: true });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const before = f.snapshot();
  const gitBefore = await shellState(f.src);
  assertError(await f.call('run', { ...runSpec, name: record.name, workdir: 'src', message: 'reuse' }), 'worktree-binding-changed');
  assertError(await f.call('team', { action: 'resume', target: record.name, detail: true }), 'worktree-binding-changed');
  assertError(await f.call('team', { action: 'merge', target: record.name, taskKey: sent.taskKey, detail: true }), 'worktree-binding-changed');
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(await shellState(f.src), gitBefore);
  assert.equal(await registered(f.src, record.worktreePath), true);
  assert.equal(await readFile(path.join(record.workspace, 'shared.txt'), 'utf8'), 'write root child');
});

test('dispatch shares the verified parent checkout and uses its HEAD for a nested worktree', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead', { roleTier: 'lead' });
  const sent = await f.call('run', { ...runSpec, name: 'nested-lead', workdir: 'src', message: 'parent work' }, lead);
  assert.ok(sent.taskKey, JSON.stringify(sent));
  const parent = await f.poll('nested-lead');
  await writeFile(path.join(parent.workspace, 'nested-base.txt'), 'parent HEAD');
  await g(parent.workspace, ['add', 'nested-base.txt']);
  await g(parent.workspace, ['commit', '-qm', 'nested parent base']);
  const head = await g(parent.workspace, ['rev-parse', 'HEAD']);
  assert.notEqual(head, f.srcHead);
  const mid = await f.call('run', { name: 'middle', target: 'codex-cli', workdir: '.', message: 'inherit parent' }, parent);
  assert.ok(mid.taskKey, JSON.stringify(mid));
  const inherited = await f.poll('middle');
  assert.equal(inherited.workspaceAnchor, f.src);
  const child = await f.call('run', { ...runSpec, name: 'nested', workdir: 'pkg/deep', message: 'write nested' }, inherited);
  assert.ok(child.taskKey, JSON.stringify(child));
  const record = await f.finish('nested');
  assert.equal(record.repoRoot, f.src);
  assert.equal(record.callerWorkspace, path.join(parent.workspace, 'pkg', 'deep'));
  assert.equal(record.worktreeBaseHead, head);
  assert.equal(await gitRoot(record.workspace), record.worktreePath);
  if (windows) {
    const merged = await f.call('team', { action: 'merge', target: 'nested', taskKey: child.taskKey, detail: true }, parent);
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal(await g(parent.workspace, ['show', ':pkg/deep/shared.txt']), 'write nested');
    await assert.rejects(lstat(path.join(f.src, 'pkg', 'deep', 'shared.txt')), { code: 'ENOENT' });
  }
});

test('resume validates the live catalog and member ancestry first, then carries native and handoff selections', async t => {
  const f = await fixture(t);
  const lead = f.seed('lead', { roleTier: 'lead' });
  const otherLead = f.seed('other-lead', { roleTier: 'lead' });
  const reviewer = f.seed('reviewer', { parent: lead, roleTier: 'review' });
  const scout = f.seed('scout', { parent: lead, roleTier: 'scout' });
  const base = f.seed('base', { parent: lead, roleTier: 'base' });
  const child = f.seed('child', { parent: lead, state: 'failed' });
  const activeChild = f.seed('active-child', { parent: lead });
  const separate = f.seed('separate', { parent: otherLead, state: 'failed' });
  const handoff = f.seed('handoff', { parent: lead, state: 'failed', error: { code: 'account-switched' } });
  const effortOnly = f.seed('effort-only', { parent: lead, state: 'failed' });
  const defaultOnly = f.seed('default-only', { parent: lead, state: 'failed' });
  f.store.saveBackendState(child.agentId, { threadId: 'native-thread', started: true, seq: 0, requests: {} });
  f.store.saveBackendState(handoff.agentId, { threadId: 'old-account-thread', started: true, seq: 0, requests: {} });
  f.store.saveAgentStub({ agentId: 'agent-retired-reviewer', rootOwnerId: ownerId, ownerId, parentAgentId: lead.agentId,
    name: 'retired-reviewer', agentPath: 'lead/retired-reviewer', target: 'codex-cli', workspace: f.scope, model: modelA });
  const originalKey = f.store.saveTaskKey(child.ownerId, child.agentId, child.task.requestId, child.task.taskId);
  const oldReport = f.store.submitParentMessage(child.agentId, { kind: 'report', message: 'archived progress' });
  assert.equal(oldReport.accepted, true);
  assert.equal(f.store.saveSubmissionDelivery(oldReport.submissionId, { state: 'delivered' }), true);
  const bridged = await f.bridge(lead);
  const resume = { action: 'resume', target: 'child', detail: true };
  const before = f.snapshot();
  for (const options of [{ model: 'unknown-model' }, { model: 'claude-sonnet' }]) {
    assertError(await f.call('team', { ...resume, ...options }, lead), 'model-not-found');
  }
  assertError(await f.call('team', { ...resume, target: activeChild.name, model: 'unknown-model' }, lead), 'model-not-found');
  assertError(await bridged('team', { ...resume, effort: 'invalid-intensity' }), 'effort-not-supported');
  assertError(await f.call('team', { ...resume, target: activeChild.name, model: modelB, effort: 'medium' }, lead), 'effort-not-supported');
  for (const actor of [reviewer, scout, base]) {
    assertError(await f.call('team', { ...resume, model: modelB }, actor), 'permission-denied');
  }
  for (const target of [separate.name, 'retired-reviewer']) {
    assertError(await bridged('team', { ...resume, target, model: modelB }), 'permission-denied');
  }
  assertError(await f.call('team', { ...resume, action: 'kick', model: modelB }, lead), 'invalid-arguments');
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.trace.cancel.length + f.trace.create.length + f.trace.dispatch.length, 0);

  const native = await f.call('team', { ...resume, model: modelB }, lead);
  assert.ok(native.taskKey, JSON.stringify(native));
  assert.ok(native.taskKey);
  assert.equal(f.store.get(child.agentId).sessionId, child.sessionId);
  assert.equal(f.store.backendState(child.agentId).threadId, 'native-thread');
  const switched = await bridged('team', { ...resume, target: handoff.name, model: modelB, effort: 'low' });
  assert.ok(switched.taskKey, JSON.stringify(switched));
  assert.notEqual(f.store.get(handoff.agentId).sessionId, handoff.sessionId);
  assert.equal(f.store.backendState(handoff.agentId)?.threadId, undefined);
  const effortResult = await bridged('team', { ...resume, target: effortOnly.name, effort: 'low' });
  assert.ok(effortResult.taskKey, JSON.stringify(effortResult));
  const defaultResult = await f.call('team', { ...resume, target: defaultOnly.name }, lead);
  assert.ok(defaultResult.taskKey, JSON.stringify(defaultResult));
  await Promise.all([child, handoff, effortOnly, defaultOnly].map(member => f.poll(member.name)));
  assert.deepEqual([child, handoff, effortOnly, defaultOnly].map(member => {
    const { model, selectedEffort } = f.store.get(member.agentId).task.dispatches[0].model;
    return [model, selectedEffort];
  }), [[modelB, 'high'], [modelB, 'low'], [modelA, 'low'], [modelA, 'high']]);
  assert.match(f.trace.dispatch.find(entry => entry.member.agentId === handoff.agentId).input.message, /old round/);
  assert.equal(f.store.resolveTaskKeyAnyOwner(originalKey, { readOnly: true }).taskId, child.task.taskId);
  const archived = await f.call('inspect', { view: 'report', task_key: originalKey, submission_ref: oldReport.submissionId }, lead);
  assert.equal(archived.text, 'archived progress', JSON.stringify(archived));
});

test('owner revives an archived member with the requested live model', async t => {
  const f = await fixture(t);
  const stub = { agentId: 'agent-archived', ownerId, rootOwnerId: ownerId, name: 'archived', agentPath: 'archived',
    target: 'codex-cli', workspace: f.scope, model: 'retired-model' };
  assert.equal(f.store.saveAgentStub(stub), true);
  const args = { action: 'resume', target: stub.name, model: modelB, detail: true };
  const before = f.snapshot();
  assertError(await f.call('team', { ...args, effort: 'medium' }), 'effort-not-supported');
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.store.getAgentStub(ownerId, stub.name, { readOnly: true }).model, stub.model);
  const result = await f.call('team', { ...args, effort: 'low' });
  assert.ok(result.taskKey, JSON.stringify(result));
  const record = await f.poll(stub.name);
  assert.equal(record.task.dispatches[0].model.model, modelB);
  assert.equal(record.task.dispatches[0].model.selectedEffort, 'low');
  assert.equal(f.store.getAgentStub(ownerId, stub.name, { readOnly: true }), undefined);
});

test('legacy forwarding rejects the new options and keeps representable calls', () => {
  const advertised = new Set(['futureaide_create_agent', 'futureaide_run_agent', 'futureaide_team']);
  for (const [tool, args] of [
    ['futureaide_run', { name: 'worker', message: 'task', workdir: 'src' }],
    ['futureaide_run', { tasks: [{ name: 'worker', message: 'task', workdir: 'src' }] }],
    ['futureaide_team', { action: 'resume', target: 'worker', model: modelB }],
    ['futureaide_team', { action: 'resume', target: 'worker', effort: 'low' }],
  ]) {
    assert.throws(() => mapLegacyCall(tool, args, advertised), { code: 'surface-upgrade-required' });
  }
  assert.equal(mapLegacyCall('futureaide_run', { name: 'worker', message: 'task' }, advertised).name, 'futureaide_run_agent');
  assert.equal(mapLegacyCall('futureaide_team', { action: 'resume', target: 'worker' }, advertised).name, 'futureaide_team');
  assert.throws(() => validateToolArgs('futureaide_team', { action: 'stop', target: 'worker', effort: 'low' }), { code: 'invalid-arguments' });
});

test('forwarding checks the published field at its requested location on the current surface', () => {
  const listing = (run, team) => [
    { name: 'futureaide_board' }, publicTool('futureaide_run', '', run), publicTool('futureaide_team', '', team),
  ];
  const previous = listing(legacyRunSchema, legacyTeamSchema);
  const current = listing(runSchema, teamSchema).map(tool => ({ ...tool, _meta: { 'futureaide/unlimited': true } }));
  const cases = [
    ['futureaide_run', { name: 'worker', message: 'task', workdir: 'src' }],
    ['futureaide_run', { tasks: [{ name: 'worker', message: 'task', workdir: 'src' }] }],
    ['futureaide_team', { action: 'resume', target: 'worker', model: modelB }],
    ['futureaide_team', { action: 'resume', target: 'worker', effort: 'low' }],
  ];
  for (const [name, args] of cases) {
    assert.throws(() => forwardCall(name, args, previous), { code: 'surface-upgrade-required' });
    assert.deepEqual(forwardCall(name.replace(/^futureaide_/, 'fac_'), args, current), { name, arguments: args });
  }
  assert.throws(() => forwardCall('fac_run', { name: 'worker', message: 'task' }, previous),
    { code: 'surface-upgrade-required' });
});
