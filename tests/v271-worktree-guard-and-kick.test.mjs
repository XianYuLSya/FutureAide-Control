import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { unlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { activeManagedRequestId, RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import {
  commonDir, createWorktree, enqueueRepoWorktreeOp, git, inspectWorktree, registered, withWorktreeLock, worktreeIdentity,
} from '../src/worktree-guard.mjs';

const windows = process.platform === 'win32';
const g = async (cwd, args) => (await git(cwd, args, { timeout: 10000 })).stdout.trim();

async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-v271-worktree-')));
  const scope = path.join(home, 'allowed');
  const repo = path.join(scope, 'repo');
  const external = path.join(scope, 'lead-checkout');
  const sibling = path.join(scope, 'sibling-checkout');
  const stateDirectory = path.join(home, 'state');
  const outside = path.join(home, 'outside');
  const aliases = new Set();
  let service;
  t.after(async () => {
    await service?.drainPolls();
    service?.close();
    for (const alias of aliases) await unlink(alias);
    await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  await mkdir(path.join(repo, 'pkg'), { recursive: true });
  await mkdir(outside);
  await g(repo, ['init', '-q']);
  await g(repo, ['config', 'user.name', 'Fixture']);
  await g(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await g(repo, ['config', 'core.hooksPath', path.join(home, 'no-hooks')]);
  await g(repo, ['config', 'core.autocrlf', 'false']);
  await writeFile(path.join(repo, 'pkg', 'base.txt'), 'base\n');
  await writeFile(path.join(repo, '.gitignore'), '.work/\n*.ignored\n');
  await g(repo, ['add', '.']);
  await g(repo, ['commit', '-qm', 'base']);
  await g(repo, ['worktree', 'add', '--detach', external, 'HEAD']);
  await g(repo, ['worktree', 'add', '--detach', sibling, 'HEAD']);
  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
  const active = new Set();
  const model = { provider: 'openai', model: 'fixture' };
  const backend = (_record, { load }) => ({
    labels: { host: 'Fixture' }, requiredMethods: BACKEND_METHODS,
    probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }), model: async () => model, selectModel: async () => model,
    models: async () => ({ default: model, routableProviders: ['openai'],
      groups: [{ id: 'openai', provider: 'openai', models: [{ id: model.model, reasoningEfforts: ['low'] }] }] }),
    history: async () => ({ messages: [], hasMore: false }),
    observe: async () => {
      const member = load();
      const running = active.has(member.agentId);
      return { sessionId: member.sessionId, taskId: member.task?.taskId, running, throughSeq: 0,
        reports: [], questions: [], changes: [], tree: { running, settled: !running,
          nodes: [{ sessionId: member.sessionId, status: running ? 'running' : 'idle' }] } };
    },
    deliver: async ({ requestId }) => {
      active.add(load().agentId);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
    turn: async () => ({ state: active.has(load().agentId) ? 'running' : 'ended', correlation: 'request-id',
      completionReason: { kind: 'completed' } }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => ({ cancelRequested: true }), destroy: async () => ({ destroyed: true }),
  });
  service = createScopedAgents({ workspace: scope, stateDirectory, agentAutoCleanup: true }, {
    store, backendAdapters: { 'codex-cli': backend }, startSharedMonitor: async () => true,
  });
  const ownerCaller = { [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'fixture', workspace: scope } };
  const caller = member => ({ [TRUSTED_CALLER]: { source: 'managed-cli', callerAgentId: member.agentId,
    ownerId: member.ownerId, callerTaskId: member.task.taskId, callerRequestId: activeManagedRequestId(member.task),
    target: member.target, workspace: member.rootWorkspace ?? member.workspace } });
  const found = name => store.list().find(member => member.name === name);
  const run = async (name, args = {}, extra = ownerCaller) => {
    const sent = await service.run({ name, target: 'codex-cli', message: 'fixture task', lifetime: 'persistent', ...args }, extra);
    assert.ok(sent.taskKey, JSON.stringify(sent));
    const record = found(name);
    assert.ok(record);
    await service.poll(record.agentId);
    const current = store.get(record.agentId);
    assert.ok(current.task.dispatches.some(dispatch => dispatch.accepted), JSON.stringify(current.error ?? current.task));
    return { sent, record: current };
  };
  const settle = record => {
    active.delete(record.agentId);
    const current = store.get(record.agentId);
    current.state = current.task.state = 'completed';
    current.observation = { running: false, questions: [], tree: { running: false, settled: true } };
    for (const dispatch of current.task.dispatches) dispatch.state = 'completed';
    store.save(current);
    return current;
  };
  const junction = async (target, alias) => {
    await symlink(target, alias, windows ? 'junction' : 'dir');
    aliases.add(alias);
  };
  const disconnect = async alias => {
    await unlink(alias);
    aliases.delete(alias);
  };
  return { scope, repo, external, sibling, outside, store, service, ownerCaller, caller, found, run, settle, junction, disconnect };
}

test('a registered external checkout supplies the base and merge destination for nested runs', async t => {
  const f = await fixture(t);
  const { record: lead } = await f.run('lead', { workdir: f.external });
  assert.equal(lead.workspace, f.external);
  assert.equal(lead.workspaceAnchor, f.repo);
  await writeFile(path.join(f.external, 'leader.txt'), 'external HEAD\n');
  await g(f.external, ['add', 'leader.txt']);
  await g(f.external, ['commit', '-qm', 'external HEAD']);
  const base = await g(f.external, ['rev-parse', 'HEAD']);

  const { sent, record: child } = await f.run('child', { worktree: true, workdir: 'pkg' }, f.caller(lead));
  assert.equal(child.repoRoot, f.repo);
  assert.equal(child.worktreeBaseHead, base);
  assert.equal(child.callerWorkspace, path.join(f.external, 'pkg'));
  assert.equal(await registered(f.repo, child.worktreePath), true);
  const detail = await f.service.inspect({ name: child.name, view: 'summary' }, f.caller(lead));
  assert.equal(detail.name, child.name);
  await writeFile(path.join(child.workspace, 'new.txt'), 'nested change\n');
  f.settle(child);
  if (windows) {
    const merged = await f.service.manageTeam({ action: 'merge', target: child.name, taskKey: sent.taskKey }, f.caller(lead));
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal(await g(f.external, ['show', ':pkg/new.txt']), 'nested change');
    assert.equal(await registered(f.repo, child.worktreePath), false);
    await assert.rejects(lstat(path.join(f.repo, 'pkg', 'new.txt')), { code: 'ENOENT' });
  }

  const { record: implicit } = await f.run('implicit', { worktree: true }, f.caller(lead));
  assert.equal(implicit.repoRoot, f.repo);
  assert.equal(implicit.worktreeBaseHead, base);
  assert.equal(implicit.callerWorkspace, f.external);
  assert.equal(await registered(f.repo, f.external), true);
});

test('same commondir gives no access to an unauthorized sibling or a forged registration', async t => {
  const f = await fixture(t);
  const { record: lead } = await f.run('lead', { workdir: f.external });
  const alias = path.join(f.external, 'alias');
  await f.junction(f.sibling, alias);
  const options = { name: 'denied', message: 'fixture task', target: 'codex-cli', worktree: true };
  for (const workdir of [f.sibling, '../sibling-checkout', 'alias']) {
    await assert.rejects(f.service.run({ ...options, workdir }, f.caller(lead)), {
      code: 'permission-denied', message: /directory inside that workspace.*ask the parent/,
    });
  }
  const forged = path.join(f.scope, 'forged');
  await mkdir(forged);
  await writeFile(path.join(forged, '.git'), await readFile(path.join(f.external, '.git')));
  await assert.rejects(f.service.run({ ...options, workdir: forged }, f.ownerCaller), {
    code: 'worktree-unverified', message: /git worktree list/,
  });
  await f.disconnect(alias);
  await g(f.repo, ['worktree', 'move', f.external, path.join(f.scope, 'moved-checkout')]);
  await f.junction(f.sibling, f.external);
  for (const workdir of ['.', undefined]) {
    await assert.rejects(f.service.run({ ...options, workdir }, f.caller(lead)), {
      code: 'worktree-binding-changed', message: /Restore its original checkout/,
    });
  }
  assert.equal(f.found('denied'), undefined);
});

test('exported queue, create, merge and teardown share the commondir without nested locks', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const owner = enqueueRepoWorktreeOp(f.external, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const cancelled = new AbortController();
  const merge = withWorktreeLock(f.sibling, () => 'merged', { operation: 'merge', waitMs: 35 });
  const teardown = withWorktreeLock(f.repo, () => 'removed', { waitMs: 35 });
  const skipped = withWorktreeLock(f.repo, () => assert.fail('aborted operation ran'), { signal: cancelled.signal });
  const rejected = assert.rejects(skipped, { name: 'AbortError' });
  const created = createWorktree(f.repo, 'queued');
  const operations = Promise.all([owner, merge, teardown, created]);
  try {
    cancelled.abort();
    await rejected;
    const waiting = Symbol('queued');
    assert.equal(await Promise.race([merge, teardown, created, delay(250, waiting)]), waiting);
    await assert.rejects(lstat(path.join(await commonDir(f.repo), 'futureaide-worktree.lock')), { code: 'ENOENT' });
  } finally { release.resolve(); }
  const [, mergeResult, teardownResult, record] = await operations;
  assert.equal(mergeResult, 'merged');
  assert.equal(teardownResult, 'removed');
  assert.equal(await registered(f.repo, record.worktreePath), true);
});

test('the shared repository lock waits for a merge in a separate process', async t => {
  const f = await fixture(t);
  const guard = new URL('../src/worktree-guard.mjs', import.meta.url).href;
  const script = `import { withWorktreeLock } from ${JSON.stringify(guard)};
    await withWorktreeLock(process.argv[1], () => new Promise(resolve => {
      process.stdin.once('data', () => { process.stdin.pause(); resolve(); });
      process.stdout.write('locked');
    }), { operation: 'merge' });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.external], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  await Promise.race([once(child.stdout, 'data'), closed.then(() => assert.fail('merge holder exited before acquiring the lock'))]);
  await assert.rejects(withWorktreeLock(f.repo, () => assert.fail('zero-wait operation ran'), { waitMs: 0 }),
    { code: 'worktree-busy' });
  const waiting = withWorktreeLock(f.repo, () => 'acquired', { operation: 'create', waitMs: 100 });
  const queued = Symbol('queued');
  assert.equal(await Promise.race([waiting, delay(1800, queued)]), queued);
  child.stdin.end('release');
  assert.equal(await waiting, 'acquired');
  assert.deepEqual(await closed, [0, null]);
});

test('time spent behind the local queue counts against repository lock admission', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holder = enqueueRepoWorktreeOp(f.repo, () => { entered.resolve(); return release.promise; });
  await entered.promise;
  let now = performance.now();
  const enteredAt = Promise.withResolvers();
  t.mock.method(performance, 'now', () => { enteredAt.resolve(); return now; });
  const pending = withWorktreeLock(f.repo, () => assert.fail('expired task was admitted'));
  const rejected = assert.rejects(pending, { code: 'worktree-busy' });
  try {
    await enteredAt.promise;
    now += 60001;
  } finally { release.resolve(); await holder; }
  await rejected;
});

test('a waiter retries the atomic link when the holder releases before the active check', async t => {
  const f = await fixture(t);
  const lock = path.join(await commonDir(f.repo), 'futureaide-worktree.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: 'holder', operation: 'merge' }));
  let now = performance.now();
  let probes = 0;
  t.mock.method(performance, 'now', () => now);
  const stat = fs.lstatSync;
  const probe = t.mock.method(fs, 'lstatSync', (filename, options) => {
    if (filename === lock && ++probes === 2) {
      unlinkSync(lock);
      now += 101;
    }
    return stat(filename, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await withWorktreeLock(f.repo, () => 'acquired', { waitMs: 100 }), 'acquired');
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(probes, 2);
  await assert.rejects(lstat(lock), { code: 'ENOENT' });
});

test('reclamation requires matching creation-time identities when the registration field exists', async t => {
  const f = await fixture(t);
  const record = await createWorktree(f.repo, 'owned-tree');
  assert.equal((await worktreeIdentity(record, { requireIdentity: true })).missing, false);
  const stale = structuredClone(record);
  stale.worktreeRegistration.ids[1][1] = '0';
  await assert.rejects(worktreeIdentity(stale, { requireIdentity: true }), { code: 'worktree-unverified' });
  for (const worktreeRegistration of [null, undefined]) {
    await assert.rejects(worktreeIdentity({ ...record, worktreeRegistration }, { requireIdentity: true }),
      { code: 'worktree-unverified' });
  }
  const legacy = { ...record };
  delete legacy.worktreeRegistration;
  assert.equal((await worktreeIdentity(legacy)).missing, false);
  await assert.rejects(worktreeIdentity(legacy, { requireIdentity: true }), { code: 'worktree-unverified' });
});

test('merge applies a managed legacy worktree and removes its original registration', { skip: !windows }, async t => {
  const f = await fixture(t);
  const { sent, record } = await f.run('legacy-merge', { worktree: true, workdir: path.join(f.external, 'pkg') });
  const current = f.settle(record);
  delete current.worktreeRegistration;
  f.store.save(current);
  await writeFile(path.join(current.workspace, 'base.txt'), 'legacy changes\n');
  const merged = await f.service.manageTeam({ action: 'merge', target: record.name, taskKey: sent.taskKey }, f.ownerCaller);
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.worktreeRemoved, true);
  assert.equal(await readFile(path.join(f.external, 'pkg', 'base.txt'), 'utf8'), 'legacy changes\n');
  assert.equal(await registered(f.repo, current.worktreePath), false);
});

test('kick retains a replacement with the same path, repository and base as a legacy worktree', async t => {
  const f = await fixture(t);
  const { record } = await f.run('legacy-replaced', { worktree: true, workdir: f.external });
  const current = f.settle(record);
  delete current.worktreeRegistration;
  f.store.save(current);
  await g(f.repo, ['worktree', 'move', current.worktreePath, current.worktreePath + '-original']);
  await g(f.repo, ['worktree', 'add', '--detach', current.worktreePath, current.worktreeBaseHead]);
  const kicked = await f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller);
  assert.equal(kicked.error?.code, 'worktree-retained', JSON.stringify(kicked));
  assert.ok(f.store.get(record.agentId));
  assert.equal(await registered(f.repo, current.worktreePath), true);
});

test('a failed checkout rolls back its newly registered worktree', async t => {
  const f = await fixture(t);
  const hooks = path.join(f.outside, 'hooks');
  await mkdir(hooks);
  const shell = path.posix.join('/', 'bin', 'sh');
  await writeFile(path.join(hooks, 'post-checkout'), `#!${shell}\nexit 27\n`, { mode: 0o755 });
  await g(f.repo, ['config', 'core.hooksPath', hooks]);
  const filename = path.join(f.repo, '.work', 'worktrees', 'failed-checkout');
  await assert.rejects(createWorktree(f.repo, 'failed-checkout'), { code: 1 });
  assert.equal(await registered(f.repo, filename), false);
  await assert.rejects(lstat(filename), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.repo, 'pkg', 'base.txt'), 'utf8'), 'base\n');
});

test('kick preserves a legacy worktree record while Git still registers its missing directory', async t => {
  const f = await fixture(t);
  const { record } = await f.run('retained', { worktree: true, workdir: f.external });
  const current = f.settle(record);
  delete current.worktreeRegistration;
  f.store.save(current);
  const moved = record.worktreePath + '-moved';
  await rename(record.worktreePath, moved);
  try {
    const kicked = await f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller);
    assert.equal(kicked.ok, false);
    assert.equal(kicked.error.code, 'worktree-retained');
    assert.ok(f.store.get(record.agentId));
    assert.equal(await registered(f.repo, record.worktreePath), true);
  } finally { await rename(moved, record.worktreePath); }
});

test('cancelling a queued kick leaves the worktree and roster entry intact', async t => {
  const f = await fixture(t);
  const { record } = await f.run('queued-kick', { worktree: true, workdir: f.external });
  f.settle(record);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holder = withWorktreeLock(f.repo, () => { entered.resolve(); return release.promise; });
  await entered.promise;
  const controller = new AbortController();
  const pending = f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true },
    { ...f.ownerCaller, signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  try {
    const queued = Symbol('queued');
    assert.equal(await Promise.race([pending, delay(500, queued)]), queued);
    controller.abort();
    await rejected;
  } finally { release.resolve(); await holder; }
  assert.equal(await registered(f.repo, record.worktreePath), true);
  assert.ok(f.store.get(record.agentId));
});

test('kick discards a plain managed legacy tree on a named branch and retains its branch ref', async t => {
  const f = await fixture(t);
  const { record } = await f.run('integration', { worktree: true, workdir: f.external });
  const branch = 'fixture-integration';
  await g(record.workspace, ['switch', '-c', branch]);
  await g(record.workspace, ['commit', '--allow-empty', '-qm', 'integration commit']);
  const head = await g(record.workspace, ['rev-parse', 'HEAD']);
  const current = f.settle(record);
  delete current.worktreeRegistration;
  f.store.save(current);
  const kicked = await f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller);
  assert.equal(kicked.ok, true, JSON.stringify(kicked));
  assert.equal(f.store.get(record.agentId), undefined);
  assert.equal(await registered(f.repo, record.worktreePath), false);
  assert.equal(await g(f.repo, ['rev-parse', 'refs/heads/' + branch]), head);
});

test('kick keeps the registration and external bytes when a named branch contains an outlink', async t => {
  const f = await fixture(t);
  const { record } = await f.run('integration', { worktree: true, workdir: f.external });
  await g(record.workspace, ['switch', '-c', 'fixture-outlink']);
  const sentinel = path.join(f.outside, 'keep.txt');
  const alias = path.join(record.workspace, 'outlink');
  await writeFile(sentinel, 'external data\n');
  await f.junction(f.outside, alias);
  const current = f.settle(record);
  delete current.worktreeRegistration;
  f.store.save(current);
  const kick = () => f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller);
  await assert.rejects(kick(), { code: 'worktree-unverified', message: /Remove the link itself/ });
  assert.equal(await registered(f.repo, record.worktreePath), true);
  assert.equal(await readFile(sentinel, 'utf8'), 'external data\n');
  assert.ok(f.store.get(record.agentId));
  await f.disconnect(alias);
  assert.equal((await kick()).ok, true);
});

test('a settled once tree is clean only while its base and all live paths remain unshared', async t => {
  const f = await fixture(t);
  const { record } = await f.run('once-check', { worktree: true, workdir: f.external, lifetime: 'once' });
  const current = f.settle(record);
  delete current.worktreeRegistration;
  f.store.save(current);
  assert.equal((await inspectWorktree(record)).state, 'clean');
  const alias = path.join(f.scope, 'working-alias');
  await f.junction(record.worktreePath, alias);
  const { record: watcher } = await f.run('watcher', { workdir: alias });
  // Older roster rows can store the alias instead of the canonical workspace.
  f.store.save({ ...f.store.get(watcher.agentId), workspace: alias });
  const protectedTree = await f.service.delete({ name: record.name }, f.ownerCaller);
  assert.equal(protectedTree.error?.code, 'worktree-retained');
  await f.disconnect(alias);
  await writeFile(path.join(record.workspace, 'log.ignored'), 'untracked work\n');
  assert.equal((await inspectWorktree(record)).state, 'retained');
  await unlink(path.join(record.workspace, 'log.ignored'));
  await g(record.workspace, ['commit', '--allow-empty', '-qm', 'protect unpublished commit']);
  assert.equal((await inspectWorktree(record)).state, 'retained');
  assert.equal(await registered(f.repo, record.worktreePath), true);
});

test('a delivered final automatically reclaims a clean once worktree', { skip: !windows }, async t => {
  const f = await fixture(t);
  const { record } = await f.run('once-done', { worktree: true, workdir: f.external, lifetime: 'once' });
  const finished = f.settle(record);
  finished.state = 'delivery_pending';
  finished.task.result = { state: 'completed', changes: [] };
  finished.task.reports = [{ id: 'fixture-final', final: true, message: 'Done', treeSettledConfirmed: true,
    delivery: { state: 'delivered' } }];
  f.store.save(finished);

  const result = await f.service.poll(record.agentId);
  assert.equal(result.deleted, true, JSON.stringify(result));
  assert.equal(f.store.get(record.agentId), undefined);
  assert.equal(await registered(f.repo, record.worktreePath), false);
  await assert.rejects(lstat(record.worktreePath), { code: 'ENOENT' });
});
