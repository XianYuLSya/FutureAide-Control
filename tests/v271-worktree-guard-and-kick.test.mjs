import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import fs, { unlinkSync } from 'node:fs';
import { appendFile, lstat, mkdir, mkdtemp, realpath, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { startAntigravityCallerBridge } from '../src/antigravity-caller-bootstrap.mjs';
import { startColdStartBridge } from '../src/claude-report-bootstrap.mjs';
import { createFileCleanup } from '../src/cleanup-files.mjs';
import { activeManagedRequestId, RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { removeVerifiedWorktree } from '../src/scoped-worktree.mjs';
import {
  commonDir, createWorktree, enqueueRepoWorktreeOp, git, inspectWorktree, registered, withWorktreeLock, worktreeIdentity,
} from '../src/worktree-guard.mjs';

const windows = process.platform === 'win32';
const nestedPackage = path.join('components', 'sample-package');
const g = async (cwd, args) => (await git(cwd, args, { timeout: 10000 })).stdout.trim();

async function fixture(t, { nested = false, onDestroy } = {}) {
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
    for (const alias of aliases) await unlink(alias).catch(error => { if (error.code !== 'ENOENT') throw error; });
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
  if (nested) {
    await mkdir(path.join(repo, nestedPackage), { recursive: true });
    await writeFile(path.join(repo, nestedPackage, 'package.json'), '{"name":"sample-package","private":true}\n');
  }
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
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => {
      if (onDestroy) await onDestroy(load());
      return { destroyed: true };
    },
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

async function emptyDependencyTarget(f, label = 'dependency-target') {
  const target = path.join(f.outside, label);
  await mkdir(target);
  const { dev, ino } = await lstat(target, { bigint: true });
  const unchanged = async () => {
    const current = await lstat(target, { bigint: true });
    assert.deepEqual([current.dev, current.ino], [dev, ino]);
    assert.deepEqual(await readdir(target), []);
  };
  await unchanged();
  return { target, unchanged };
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
  const sentinel = path.join(f.outside, 'keep.txt');
  await writeFile(sentinel, 'external data\n');
  await f.junction(f.outside, path.join(current.worktreePath, 'node_modules'));
  await writeFile(path.join(current.workspace, 'base.txt'), 'legacy changes\n');
  const merged = await f.service.manageTeam({ action: 'merge', target: record.name, taskKey: sent.taskKey }, f.ownerCaller);
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.worktreeRemoved, true);
  assert.equal(await readFile(path.join(f.external, 'pkg', 'base.txt'), 'utf8'), 'legacy changes\n');
  assert.equal(await registered(f.repo, current.worktreePath), false);
  assert.equal(await readFile(sentinel, 'utf8'), 'external data\n');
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

async function writeFailingPostCheckout(hooks, junctionScript) {
  const shell = path.posix.join('/', 'bin', 'sh');
  const addJunction = windows
    ? `"${process.execPath.replaceAll('\\', '/')}" "${junctionScript.replaceAll('\\', '/')}" || exit 28\n` : '';
  await writeFile(path.join(hooks, 'post-checkout'), `#!${shell}\n${addJunction}exit 27\n`, { mode: 0o755 });
}

test('a failed checkout rolls back its newly registered worktree', async t => {
  const f = await fixture(t);
  const hooks = path.join(f.outside, 'hooks');
  await mkdir(hooks);
  const sentinel = path.join(f.outside, 'keep.txt');
  await writeFile(sentinel, 'external data\n');
  const linkScript = path.join(f.outside, 'junction.cjs');
  await writeFile(linkScript, `require('node:fs').symlinkSync(${JSON.stringify(f.outside)}, 'node_modules', 'junction');\n`);
  await writeFailingPostCheckout(hooks, linkScript);
  await g(f.repo, ['config', 'core.hooksPath', hooks]);
  const filename = path.join(f.repo, '.work', 'worktrees', 'failed-checkout');
  await assert.rejects(createWorktree(f.repo, 'failed-checkout'), { code: 1 });
  assert.equal(await registered(f.repo, filename), false);
  await assert.rejects(lstat(filename), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.repo, 'pkg', 'base.txt'), 'utf8'), 'base\n');
  assert.equal(await readFile(sentinel, 'utf8'), 'external data\n');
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
  if (windows) await f.junction(f.outside, path.join(current.worktreePath, 'node_modules'));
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
  if (windows) assert.equal((await lstat(path.join(current.worktreePath, 'node_modules'))).isSymbolicLink(), true);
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
  const sentinel = path.join(f.outside, 'keep.txt');
  await writeFile(sentinel, 'external data\n');
  await f.junction(f.outside, path.join(record.worktreePath, 'node_modules'));

  const result = await f.service.poll(record.agentId);
  assert.equal(result.deleted, true, JSON.stringify(result));
  assert.equal(f.store.get(record.agentId), undefined);
  assert.equal(await registered(f.repo, record.worktreePath), false);
  await assert.rejects(lstat(record.worktreePath), { code: 'ENOENT' });
  assert.equal(await readFile(sentinel, 'utf8'), 'external data\n');
});

test('explicit kick disconnects only the verified tree dependency junction', { skip: !windows }, async t => {
  const f = await fixture(t);
  const { record } = await f.run('junction-kick', { worktree: true, workdir: f.external });
  f.settle(record);
  const sentinel = path.join(f.sibling, 'undeleted.txt');
  const link = path.join(record.worktreePath, 'node_modules');
  await writeFile(sentinel, 'external checkout\n');
  await f.junction(f.sibling, link);

  const kicked = await f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller);
  assert.equal(kicked.ok, true, JSON.stringify(kicked));
  assert.equal(await registered(f.repo, record.worktreePath), false);
  assert.equal(await registered(f.repo, f.sibling), true);
  assert.equal(await readFile(sentinel, 'utf8'), 'external checkout\n');
});

test('explicit kick disconnects a nested package dependency junction', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const { record } = await f.run('package-kick', { worktree: true, workdir: path.join(f.external, nestedPackage) });
  f.settle(record);
  const sentinel = await emptyDependencyTarget(f);
  const rootSentinel = await emptyDependencyTarget(f, 'root-dependency-target');
  await f.junction(sentinel.target, path.join(record.workspace, 'node_modules'));
  await f.junction(rootSentinel.target, path.join(record.worktreePath, 'node_modules'));
  const kicked = await f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller);
  assert.equal(kicked.ok, true, JSON.stringify(kicked));
  assert.equal(await registered(f.repo, record.worktreePath), false);
  assert.equal(await registered(f.repo, f.sibling), true);
  await sentinel.unchanged();
  await rootSentinel.unchanged();
});

test('automatic cleanup disconnects a nested package dependency junction', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const { record } = await f.run('package-once', { worktree: true, workdir: f.external, lifetime: 'once' });
  const finished = f.settle(record);
  finished.state = 'delivery_pending';
  finished.task.result = { state: 'completed', changes: [] };
  finished.task.reports = [{ id: 'package-final', final: true, message: 'Done', treeSettledConfirmed: true,
    delivery: { state: 'delivered' } }];
  f.store.save(finished);
  const sentinel = await emptyDependencyTarget(f);
  const alias = path.join(record.worktreePath, nestedPackage, 'node_modules');
  await f.junction(sentinel.target, alias);
  const tracked = path.join(record.worktreePath, 'pkg', 'base.txt');
  await writeFile(tracked, 'retain unmerged changes\n');
  assert.equal((await f.service.delete({ name: record.name }, f.ownerCaller)).error?.code, 'worktree-retained');
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
  assert.equal(await readFile(tracked, 'utf8'), 'retain unmerged changes\n');
  await writeFile(tracked, 'base\n');
  assert.equal((await f.service.poll(record.agentId)).deleted, true);
  assert.equal(await registered(f.repo, record.worktreePath), false);
  await sentinel.unchanged();
});

test('merge cleanup disconnects a nested package dependency junction after applying changes', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const { record, sent } = await f.run('package-merge', { worktree: true, workdir: path.join(f.external, nestedPackage) });
  f.settle(record);
  const sentinel = await emptyDependencyTarget(f);
  await f.junction(sentinel.target, path.join(record.workspace, 'node_modules'));
  const changed = '{"name":"sample-package","private":true,"version":"1.0.1"}\n';
  await writeFile(path.join(record.workspace, 'package.json'), changed);
  const result = await f.service.manageTeam({ action: 'merge', target: record.name, taskKey: sent.taskKey }, f.ownerCaller);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.worktreeRemoved, true);
  assert.equal(await readFile(path.join(f.external, nestedPackage, 'package.json'), 'utf8'), changed);
  assert.equal(await registered(f.repo, record.worktreePath), false);
  await sentinel.unchanged();
});

test('checkout rollback disconnects a nested package dependency junction', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const sentinel = await emptyDependencyTarget(f);
  const hooks = path.join(f.outside, 'hooks');
  const script = path.join(f.outside, 'add-dependencies.cjs');
  const proof = path.join(f.outside, 'link-created');
  await mkdir(hooks);
  await writeFile(script, `const fs = require('node:fs');
fs.symlinkSync(${JSON.stringify(sentinel.target)}, ${JSON.stringify(path.join(nestedPackage, 'node_modules'))}, 'junction');
fs.writeFileSync(${JSON.stringify(proof)}, 'created');\n`);
  await writeFailingPostCheckout(hooks, script);
  await g(f.repo, ['config', 'core.hooksPath', hooks]);
  const failed = path.join(f.repo, '.work', 'worktrees', 'nested-rollback');
  await assert.rejects(createWorktree(f.repo, 'nested-rollback'), { code: 1 });
  assert.equal(await readFile(proof, 'utf8'), 'created');
  assert.equal(await registered(f.repo, failed), false);
  await assert.rejects(lstat(failed), { code: 'ENOENT' });
  await sentinel.unchanged();
});

test('legacy maintenance still refuses a nested package dependency junction', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const sentinel = await emptyDependencyTarget(f);
  const runtime = path.join(f.outside, 'maintenance');
  const repo = path.join(runtime, 'publish', '20261030', 'FutureAide-Control');
  const root = path.join(runtime, 'development');
  const tree = path.join(root, 'retained');
  await mkdir(path.join(repo, nestedPackage), { recursive: true });
  await mkdir(root, { recursive: true });
  await g(repo, ['init', '-qb', 'main']);
  await g(repo, ['config', 'user.name', 'Fixture']);
  await g(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(path.join(repo, '.gitignore'), 'node_modules\n');
  await writeFile(path.join(repo, nestedPackage, 'package.json'), '{"name":"sample-package"}\n');
  await g(repo, ['add', '.']);
  await g(repo, ['commit', '-qm', 'base']);
  await g(repo, ['worktree', 'add', '-qb', 'retained', tree, 'main']);
  const alias = path.join(tree, nestedPackage, 'node_modules');
  await f.junction(sentinel.target, alias);
  const cleanup = createFileCleanup({ configFile: path.join(runtime, 'config.json'), stateDirectory: runtime });
  const item = await cleanup.inspect({ kind: 'worktree', root, name: 'retained' });
  assert.equal(item.reason, 'contains-links');
  assert.deepEqual(await cleanup.remove(item, { revalidate: () => assert.fail('The worktree must be retained') }),
    { removed: false, reason: 'file-changed-or-in-use' });
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
  assert.equal(await registered(repo, tree), true);
  await sentinel.unchanged();
});

test('kick refuses node_modules in an untracked package', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const { record } = await f.run('untracked-package', { worktree: true, workdir: f.external });
  f.settle(record);
  const untracked = path.join(record.worktreePath, 'components', 'untracked');
  const alias = path.join(untracked, 'node_modules');
  const sentinel = await emptyDependencyTarget(f);
  await mkdir(untracked);
  await writeFile(path.join(untracked, 'package.json'), '{"name":"untracked"}\n');
  await f.junction(sentinel.target, alias);
  await assert.rejects(f.service.manageTeam({ action: 'kick', target: record.name, discard_worktree: true }, f.ownerCaller),
    { code: 'worktree-unverified' });
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
  assert.equal(await registered(f.repo, record.worktreePath), true);
  await sentinel.unchanged();
});

test('force removal refuses an ordinary symlink named node_modules inside a tracked package', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const { record } = await f.run('symlink-package', { worktree: true, workdir: f.external });
  f.settle(record);
  const sentinel = await emptyDependencyTarget(f);
  const alias = path.join(record.worktreePath, nestedPackage, 'node_modules');
  await symlink(sentinel.target, alias, 'dir');
  try {
    await assert.rejects(withWorktreeLock(f.repo, () => removeVerifiedWorktree(record, {}, { force: true })),
      { code: 'worktree-retained', operation: 'junction-probe' });
    assert.equal((await lstat(alias)).isSymbolicLink(), true);
    assert.equal(await registered(f.repo, record.worktreePath), true);
    await sentinel.unchanged();
  } finally { await unlink(alias); }
});

test('force removal refuses a nested dependency junction replaced after verification', { skip: !windows }, async t => {
  const f = await fixture(t, { nested: true });
  const { record } = await f.run('replaced-package-junction', { worktree: true, workdir: f.external });
  f.settle(record);
  const sentinel = await emptyDependencyTarget(f);
  const replacement = await emptyDependencyTarget(f, 'replacement-target');
  const alias = path.join(record.worktreePath, nestedPackage, 'node_modules');
  const moved = `${alias}-original`;
  await f.junction(sentinel.target, alias);
  let checks = 0;
  try {
    await assert.rejects(withWorktreeLock(f.repo, () => removeVerifiedWorktree(record, {}, { force: true, recheck: async () => {
      if (++checks !== 2) return;
      await rename(alias, moved);
      await f.junction(replacement.target, alias);
    } })), { code: 'worktree-retained', operation: 'junction-drop' });
    assert.equal((await lstat(alias)).isSymbolicLink(), true);
    assert.equal((await lstat(moved)).isSymbolicLink(), true);
    assert.equal(await registered(f.repo, record.worktreePath), true);
    await sentinel.unchanged();
    await replacement.unchanged();
  } finally { await unlink(moved).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
});

test('batch kick receipts bind aliases and removed descendants to their original members', async t => {
  const f = await fixture(t);
  const ownerId = ownerIdForSource('antigravity', 'fixture');
  const requestId = randomUUID();
  const authenticated = { ...f.ownerCaller, contract: '2.6', _meta: { 'futureaide/exitRequestId': requestId } };
  const insert = (suffix, name, fields = {}) => {
    const record = { agentId: `agent-${suffix}`, ownerId, name, sessionId: `session-${suffix}`,
      target: 'codex-cli', state: 'idle', lifetime: 'persistent', workspace: f.external,
      createdAt: new Date().toISOString(), ...fields };
    f.store.insert(record);
    return record;
  };
  const lead = insert('lead', 'lead');
  const child = insert('child', 'child', { parentAgentId: lead.agentId });
  const blocked = insert('retained', 'retained', { repoRoot: f.repo, worktreePath: f.sibling });
  const other = insert('other', 'other');
  const args = { action: 'kick', name: ['lead', child.agentId, lead.agentId, 'retained', 'other'],
    keepChildren: false, discardWorktree: true };
  const first = await f.service.manageTeam(args, authenticated);
  assert.deepEqual(first.items.map(item => item.agentId ?? item.error.code),
    [lead.agentId, child.agentId, lead.agentId, 'worktree-retained', other.agentId]);
  assert.ok(f.store.get(blocked.agentId));
  assert.ok(await registered(f.repo, f.sibling));
  assert.equal(f.store.get(child.agentId), undefined);
  assert.equal(f.store.get(other.agentId), undefined);

  const replacement = insert('replacement', 'lead');
  const reopened = new RosterStore(f.store.location);
  try {
    assert.deepEqual(reopened.readExitReceipt(ownerId, requestId).result, first);
    assert.equal(reopened.readExitReceipt(ownerId, requestId, 'agent-unrelated'), null);
    const keys = reopened.db.prepare("SELECT baseline FROM task_keys WHERE task IS NULL AND request LIKE 'exit:%'")
      .all().map(({ baseline }) => JSON.parse(baseline).exit);
    const batch = keys.find(row => row.requestId === requestId);
    assert.equal(batch.entries[0].requestId, batch.entries[2].requestId);
    assert.equal(new Set(batch.entries.map(entry => entry.requestId)).size, 4);
    assert.ok(batch.entries.every(entry => entry.requestId !== requestId));
    assert.equal(keys.filter(row => row.agentId === lead.agentId && row.requestId !== requestId).length, 1);
  } finally { reopened.close(); }
  assert.deepEqual(await f.service.manageTeam(args, authenticated), first);
  assert.ok(f.store.get(replacement.agentId));
});

test('batch kick waits for a promoted descendant sharing a secondary repository', async t => {
  const calls = [];
  const f = await fixture(t, { onDestroy: async record => {
    calls.push(record.agentId);
    if (record.agentId === 'agent-promoter') await delay(450);
    if (record.agentId === 'agent-secondary') assert.equal(f.store.get('agent-promoted').parentAgentId ?? null, null);
  } });
  const secondary = path.join(f.scope, 'secondary');
  const linked = path.join(f.scope, 'secondary-linked');
  await mkdir(secondary);
  await g(secondary, ['init', '-q']);
  await g(secondary, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', `core.hooksPath=${path.join(f.scope, 'fixture-hooks')}`, 'commit', '--allow-empty', '-qm', 'fixture']);
  await g(secondary, ['worktree', 'add', '-q', '--detach', linked]);
  assert.equal(await commonDir(linked), await commonDir(secondary));
  assert.notEqual(await commonDir(f.repo), await commonDir(secondary));

  const ownerId = ownerIdForSource('antigravity', 'fixture');
  const insert = (name, workspace, parentAgentId) => {
    const record = { agentId: `agent-${name}`, ownerId, name, sessionId: `session-${name}`, parentAgentId,
      target: 'codex-cli', state: 'idle', lifetime: 'persistent', workspace, createdAt: new Date().toISOString() };
    f.store.insert(record);
    return record;
  };
  const lead = insert('promoter', f.external);
  const child = insert('promoted', secondary, lead.agentId);
  const other = insert('secondary', linked);
  const lock = f.store.locked.bind(f.store);
  f.store.locked = (agentId, run, options) => {
    if (agentId === other.agentId) assert.equal(f.store.get(lead.agentId), undefined);
    return lock(agentId, run, options);
  };
  const result = await f.service.manageTeam({ action: 'kick', name: [lead.name, other.name] },
    { ...f.ownerCaller, contract: '2.6' });
  assert.deepEqual(result.items.map(item => [item.ok, item.agentId]), [[true, lead.agentId], [true, other.agentId]]);
  assert.deepEqual(calls, [lead.agentId, other.agentId]);
  assert.equal(f.store.get(child.agentId).parentAgentId ?? null, null);
});

test('batch kick persists one original identity across repeated names during name reuse', async t => {
  const f = await fixture(t);
  const ownerId = ownerIdForSource('antigravity', 'fixture');
  const requestId = randomUUID();
  const authenticated = { ...f.ownerCaller, contract: '2.6', _meta: { 'futureaide/exitRequestId': requestId } };
  const original = { agentId: 'agent-original', ownerId, name: 'replaceable', sessionId: 'session-original',
    target: 'codex-cli', state: 'idle', lifetime: 'persistent', workspace: f.external, createdAt: new Date().toISOString() };
  const replacement = { ...original, agentId: 'agent-new', sessionId: 'session-new' };
  f.store.insert(original);
  const replace = () => {
    if (!f.store.get(replacement.agentId)) {
      f.store.remove(original);
      f.store.insert(replacement);
    }
  };
  const list = f.store.list.bind(f.store);
  let reads = 0;
  f.store.list = scope => {
    if (scope === ownerId && ++reads === 2) replace();
    return list(scope);
  };
  const begin = f.store.beginBatchExitReceipt.bind(f.store);
  f.store.beginBatchExitReceipt = (caller, id, entries) => {
    replace();
    assert.equal(reads, 1);
    assert.deepEqual(entries.map(entry => entry.agentId), [original.agentId, original.agentId]);
    assert.equal(entries[0].requestId, entries[1].requestId);
    return begin(caller, id, entries);
  };
  const args = { action: 'kick', name: [original.name, original.name] };
  const result = await f.service.manageTeam(args, authenticated);
  assert.deepEqual(result.items.map(item => item.error?.code), ['worktree-binding-changed', 'worktree-binding-changed']);
  assert.deepEqual(await f.service.manageTeam(args, authenticated), result);
  assert.equal(f.store.get(replacement.agentId).sessionId, replacement.sessionId);
});

test('batch kick rechecks managed authority and identity under the original member lock', async t => {
  const f = await fixture(t);
  const { record: caller } = await f.run('batch-caller');
  const authenticated = { ...f.caller(caller), contract: '2.6' };
  const insert = (name, suffix = name, parentAgentId = caller.agentId) => {
    const record = { agentId: `agent-${suffix}`, ownerId: caller.ownerId, name, sessionId: `session-${suffix}`,
      parentAgentId, target: 'codex-cli', state: 'idle', lifetime: 'persistent', workspace: f.external,
      createdAt: new Date().toISOString() };
    f.store.insert(record);
    return record;
  };
  const replaced = insert('replaceable');
  const moved = insert('relocated');
  const allowed = insert('allowed');
  let replacement;
  const lock = f.store.locked.bind(f.store);
  f.store.locked = (agentId, run, options) => {
    if (agentId === replaced.agentId) {
      f.store.remove(replaced);
      replacement = insert(replaced.name, 'replacement');
    }
    if (agentId === moved.agentId) f.store.reparentAgent(moved.agentId, null);
    return lock(agentId, run, options);
  };
  const result = await f.service.manageTeam({ action: 'kick', name: [replaced.name, moved.name, allowed.name] }, authenticated);
  assert.deepEqual(result.items.map(item => item.error?.code ?? item.agentId),
    ['worktree-binding-changed', 'permission-denied', allowed.agentId]);
  assert.ok(f.store.get(replacement.agentId));
  assert.ok(f.store.get(moved.agentId));
  assert.equal(f.store.get(allowed.agentId), undefined);
});

for (const host of ['antigravity', 'claude']) {
  test(`${host} tools/call recovers only the original kick receipt after reply loss`, async t => {
    const f = await fixture(t);
    const ownerId = ownerIdForSource('antigravity', 'fixture');
    const authenticated = { ...f.ownerCaller, contract: '2.6' };
    const insertMember = (name, suffix = name, fields = {}) => {
      const rec = { agentId: `agent-${suffix}`, ownerId, name, sessionId: `session-${suffix}`, target: 'codex-cli',
        state: 'idle', lifetime: 'persistent', workspace: f.external, createdAt: new Date().toISOString(), ...fields };
      f.store.insert(rec);
      return rec;
    };
    const before = insertMember('unverified', undefined, { repoRoot: f.repo, worktreePath: f.sibling });
    const completed = insertMember('complete');
    const worktree = await createWorktree(f.repo, 'partial');
    const partial = insertMember('partial', undefined, worktree);
    const sentinel = path.join(f.outside, 'receipt-sentinel');
    await writeFile(sentinel, 'untouched');
    await f.junction(f.outside, path.join(worktree.worktreePath, 'outlink'));
    const tools = [{ name: 'FAC_team', inputSchema: { type: 'object' },
      _meta: { 'futureaide/version': '3.0.0' } }];
    const log = [];
    const dispatch = async ({ name, arguments: args, _meta }) => {
      if (name === 'FAC_team' && args.action === 'inspect') {
        const id = _meta['futureaide/inspectExitRequestId'];
        log.push(['read', id]);
        const reopened = new RosterStore(f.store.location);
        try {
          assert.equal(reopened.readExitReceipt('unrelated-owner', id), null);
          return { content: [{ type: 'text', text: JSON.stringify({ exitReceipt: reopened.readExitReceipt(ownerId, id) }) }] };
        } finally { reopened.close(); }
      }
      const id = _meta?.['futureaide/exitRequestId'];
      log.push(['write', id]);
      try {
        const result = await f.service.manageTeam({ ...args, keepChildren: args.keep_children, discardWorktree: args.discard_worktree },
          { ...authenticated, _meta });
        if ((args.name ?? args.target) === 'complete' && result.ok) insertMember('complete', 'replacement');
      } catch (error) {
        if ((args.name ?? args.target) !== 'partial' || error.code !== 'worktree-unverified') throw error;
      }
      throw Object.assign(new Error('fixture interrupted after request acceptance'), { connected: true });
    };
    const config = { workspace: f.scope, stateDirectory: path.dirname(f.store.location) };
    const bridge = host === 'antigravity' ? await startAntigravityCallerBridge({
      cwd: f.scope, port: 31111, tokenFile: path.join(f.outside, 'fixture.json'), coldStartMonitor: false,
      env: { ANTIGRAVITY_CONVERSATION_ID: 'fixture', ANTIGRAVITY_WORKSPACE: f.scope },
      load: async () => config, read: async () => JSON.stringify({ token: 'fixture-token', port: 31111 }), log() {},
      request: async ({ body }) => ({ status: 200, body: { result: body.method === 'tools/list' ? { tools } : await dispatch(body.params) } }),
    }) : await startColdStartBridge({
      load: async () => config, env: {}, status: async () => ({ ready: true }), log() {},
      connect: async () => ({ listTools: async () => ({ tools }), callTool: dispatch, close: async () => {} }),
    });
    const client = new Client({ name: 'exit-fixture', version: '1.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      await bridge.server.connect(serverSide);
      await client.connect(clientSide);
      const kick = async name => JSON.parse((await client.callTool({ name: 'FAC_team',
        arguments: { action: 'delete', name, discard_worktree: true } })).content[0].text);

      assert.equal((await kick(before.name)).error.code, 'worktree-retained');
      assert.ok(f.store.get(before.agentId));
      assert.equal((await kick(completed.name)).ok, true);
      assert.equal(f.store.get(completed.agentId), undefined);
      assert.equal(f.store.get('agent-replacement').sessionId, 'session-replacement');
      assert.equal((await kick(partial.name)).error.code, 'write-outcome-unknown');
      assert.ok(f.store.get(partial.agentId));
      assert.equal(await registered(f.repo, partial.worktreePath), true);
      assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
      assert.deepEqual(log.map(([kind]) => kind), ['write', 'read', 'write', 'read', 'write', 'read']);
      for (let i = 0; i < log.length; i += 2) assert.equal(log[i][1], log[i + 1][1]);
      const receipt = f.store.readExitReceipt(ownerId, log[4][1]);
      assert.deepEqual(receipt.members.map(({ process, worktree, roster }) => [process, worktree, roster]),
        [['stopped', 'unknown', 'unknown']]);
      const completedReceipt = f.store.readExitReceipt(ownerId, log[2][1]);
      assert.equal(completedReceipt.members[0].taskId, null);
      assert.equal(f.store.resolveTaskKey(ownerId, `exit:${log[2][1]}`), null);
      f.store.db.prepare('UPDATE task_keys SET expiresAt=? WHERE request=?').run('2000-01-01', `exit:${log[2][1]}`);
      assert.equal(f.store.readExitReceipt(ownerId, log[2][1]), null);
    } finally {
      await client.close();
      await bridge.close();
    }
  });
}

for (const host of ['antigravity', 'claude']) {
  test(`${host} batch kick recovers completed and unknown items through one private read`, async t => {
    const f = await fixture(t, { nested: true });
    const ownerId = ownerIdForSource('antigravity', 'fixture');
    const authenticated = { ...f.ownerCaller, contract: '2.6' };
    const insert = (id, name, fields = {}) => {
      const record = { agentId: `agent-${id}`, ownerId, name, sessionId: `session-${id}`, target: 'codex-cli',
        state: 'idle', lifetime: 'persistent', workspace: f.external, createdAt: new Date().toISOString(), ...fields };
      f.store.insert(record);
      return record;
    };
    const finishedTree = await createWorktree(f.repo, 'batch-finished');
    const finished = insert('batch-finished', 'batch-finished', { ...finishedTree,
      workspace: path.join(finishedTree.worktreePath, nestedPackage) });
    const pendingTree = await createWorktree(f.repo, 'batch-pending');
    const pending = insert('batch-pending', 'batch-pending', pendingTree);
    const sentinel = await emptyDependencyTarget(f);
    if (windows) await f.junction(sentinel.target, path.join(finished.workspace, 'node_modules'));
    await f.junction(sentinel.target, path.join(pending.worktreePath, 'unowned'));
    const save = f.store.saveExitReceipt.bind(f.store);
    f.store.saveExitReceipt = (owner, receipt) => {
      if (receipt.batch && receipt.status === 'completed') throw new Error('fixture lost the batch completion');
      return save(owner, receipt);
    };
    const tools = [
      { name: 'FAC_team', inputSchema: { type: 'object', properties: { name: { anyOf: [{ type: 'string' }, { type: 'array' }] } } } },
    ];
    const log = [];
    const dispatch = async ({ name, arguments: args, _meta }) => {
      if (name === 'FAC_team' && args.action === 'inspect') {
        log.push(['read', _meta['futureaide/inspectExitRequestId']]);
        assert.equal(args.name, 'member');
        return { content: [{ type: 'text', text: JSON.stringify(await f.service.inspect(args, { ...authenticated, _meta })) }] };
      }
      log.push(['write', _meta['futureaide/exitRequestId']]);
      await assert.rejects(f.service.manageTeam({ ...args, keepChildren: args.keep_children, discardWorktree: args.discard_worktree },
        { ...authenticated, _meta }), /fixture lost the batch completion/);
      insert('batch-replacement', finished.name);
      throw Object.assign(new Error('fixture connection lost'), { connected: true });
    };
    const config = { workspace: f.scope, stateDirectory: path.dirname(f.store.location) };
    const bridge = host === 'antigravity' ? await startAntigravityCallerBridge({
      cwd: f.scope, port: 31111, tokenFile: path.join(f.outside, 'batch-token.json'), coldStartMonitor: false,
      env: { ANTIGRAVITY_CONVERSATION_ID: 'fixture', ANTIGRAVITY_WORKSPACE: f.scope },
      load: async () => config, read: async () => JSON.stringify({ token: 'fixture-token', port: 31111 }), log() {},
      request: async ({ body }) => ({ status: 200, body: { result: body.method === 'tools/list' ? { tools } : await dispatch(body.params) } }),
    }) : await startColdStartBridge({
      load: async () => config, env: {}, status: async () => ({ ready: true }), log() {},
      connect: async () => ({ listTools: async () => ({ tools }), callTool: dispatch, close: async () => {} }),
    });
    const client = new Client({ name: 'batch-exit-fixture', version: '1.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      await bridge.server.connect(serverSide);
      await client.connect(clientSide);
      const response = await client.callTool({ name: 'FAC_team', arguments: {
        action: 'delete', name: [finished.name, pending.name, finished.agentId], discard_worktree: true,
      } });
      const { items } = JSON.parse(response.content[0].text);
      assert.deepEqual(items.map(item => [item.ok, item.name, item.error?.code]), [
        [true, finished.name, undefined], [false, pending.name, 'write-outcome-unknown'], [true, finished.name, undefined],
      ]);
      assert.deepEqual(log.map(([kind]) => kind), ['write', 'read']);
      assert.equal(log[0][1], log[1][1]);
      assert.equal(f.store.get(finished.agentId), undefined);
      assert.ok(f.store.get('agent-batch-replacement'));
      assert.ok(f.store.get(pending.agentId));
      assert.equal(await registered(f.repo, finished.worktreePath), false);
      assert.equal(await registered(f.repo, pending.worktreePath), true);
      await sentinel.unchanged();
    } finally {
      await client.close();
      await bridge.close();
    }
  });
}

test('Windows C3: two checkouts and processes race project adopt with kick and name reuse for ten rounds',
  { skip: !windows, timeout: 160_000 }, async t => {
    const f = await fixture(t);
    const sentinels = [path.join(f.outside, 'external.txt'), path.join(f.sibling, 'other-checkout.txt')];
    await Promise.all(sentinels.map(filename => writeFile(filename, 'retain fixture bytes')));
    const worker = path.join(f.outside, 'race-worker.mjs');
    const src = new URL('../src/', import.meta.url);
    await writeFile(worker, `
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createScopedAgents } from ${JSON.stringify(new URL('scoped-agents.mjs', src).href)};
import { RosterStore } from ${JSON.stringify(new URL('roster-store.mjs', src).href)};
import { TRUSTED_CALLER } from ${JSON.stringify(new URL('calling-context.mjs', src).href)};
import { BACKEND_METHODS } from ${JSON.stringify(new URL('agent-backend.mjs', src).href)};
const [roster, stateDirectory, role] = process.argv.slice(2);
const store = new RosterStore(roster);
let active, interposed;
const backend = () => ({
  ...Object.fromEntries(BACKEND_METHODS.map(method => [method, async () => undefined])),
  probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
  destroy: async () => {
    await writeFile(active.startedPath, 'kick owns the member lease');
    const deadline = Date.now() + 12000;
    while (!existsSync(active.releasePath)) {
      if (Date.now() > deadline) throw Error('Timed out waiting for adoption');
      await delay(15);
    }
    return { destroyed: true };
  },
});
const scoped = createScopedAgents({ workspace: process.cwd(), stateDirectory, idleSessionCleanup: false },
  { store, backendAdapters: { 'codex-cli': backend }, startSharedMonitor: async () => true });
const transfer = store.transferAgentsToOwner.bind(store);
if (role === 'adopt') store.transferAgentsToOwner = (ids, ...args) => {
  if (!interposed) {
    interposed = true;
    process.send({ round: active.round, phase: 'selected', ids });
    const deadline = Date.now() + 12000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(active.startedPath)) {
      if (Date.now() > deadline) throw Error('Timed out waiting for kick to acquire its lease');
      Atomics.wait(sleeper, 0, 0, 15);
    }
  }
  return transfer(ids, ...args);
};
process.on('message', async input => {
  active = input;
  interposed = false;
  try {
    const extra = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity',
      conversationId: role === 'adopt' ? input.newConversation : input.oldConversation, workspace: input.workspace } };
    const result = await scoped.manageTeam(role === 'adopt' ? { action: 'adopt', target: 'auto' }
      : { action: 'kick', name: 'busy-root' }, extra);
    if (role === 'kick' && result.ok) store.insert(input.replacement);
    process.send({ round: input.round, phase: 'result', result });
  } catch (error) { process.send({ round: input.round, phase: 'result', error: error.message }); }
});
process.once('disconnect', async () => { await scoped.drainPolls(); scoped.close(); });
process.send({ phase: 'ready', cwd: process.cwd() });
`);
    const launch = (cwd, role) => fork(worker, [f.store.location, path.dirname(f.store.location), role],
      { cwd, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const adopter = launch(f.repo, 'adopt');
    const kicker = launch(f.external, 'kick');
    const receive = async (child, phase, round) => {
      for await (const [message] of on(child, 'message', { signal: t.signal })) {
        if (message.phase === phase && message.round === round) return message;
      }
    };
    try {
      const ready = await Promise.all([receive(adopter, 'ready'), receive(kicker, 'ready')]);
      assert.deepEqual(ready.map(({ cwd }) => cwd), [f.repo, f.external]);
      const now = new Date().toISOString();
      for (let round = 1; round <= 10; round++) {
        const oldConversation = `race-old-${round}`;
        const newConversation = `race-new-${round}`;
        const oldOwner = ownerIdForSource('antigravity', oldConversation);
        const newOwner = ownerIdForSource('antigravity', newConversation);
        const workspace = path.join(f.repo, `round-${round}`);
        await mkdir(workspace);
        const member = (suffix, ownerId, name, fields) => ({ agentId: `${round}-${suffix}`, ownerId, name,
          sessionId: `${round}-session-${suffix}`, state: 'idle', lifetime: 'persistent', target: 'codex-cli',
          workspace, createdAt: now, ...fields });
        const busy = member('busy', oldOwner, 'busy-root');
        const nested = member('nested', oldOwner, 'busy-child', { parentAgentId: busy.agentId });
        const free = member('free', oldOwner, 'free-root');
        const replacement = member('replacement', oldOwner, 'busy-root');
        for (const record of [busy, nested, free, member('incumbent', newOwner, 'free-root')]) f.store.insert(record);
        const startedPath = path.join(f.outside, `started-${round}`);
        const releasePath = path.join(f.outside, `release-${round}`);
        const input = { round, oldConversation, newConversation, workspace, replacement, startedPath, releasePath };
        const selected = receive(adopter, 'selected', round);
        const adopted = receive(adopter, 'result', round);
        const kicked = receive(kicker, 'result', round);
        adopter.send(input);
        const selection = await selected;
        kicker.send(input);
        try {
          const response = await adopted;
          assert.equal(response.result?.ok, true, response.error);
          assert.deepEqual(response.result.adoptedNames, ['free-root1']);
          assert.ok(selection.ids.includes(busy.agentId));
          assert.equal(f.store.get(busy.agentId).ownerId, oldOwner);
          assert.equal(f.store.get(nested.agentId).parentAgentId, busy.agentId);
        } finally { await writeFile(releasePath, 'continue'); }
        const response = await kicked;
        assert.equal(response.result?.ok, true, response.error);
        assert.equal(f.store.get(busy.agentId), undefined);
        assert.equal(f.store.get(nested.agentId).ownerId, oldOwner);
        assert.equal(f.store.get(replacement.agentId).sessionId, replacement.sessionId);
        assert.equal(f.store.get(free.agentId).ownerId, newOwner);
        const unmodified = (await Promise.all(sentinels.map(filename => readFile(filename, 'utf8'))))
          .every(bytes => bytes === 'retain fixture bytes');
        assert.equal(unmodified, true);
        assert.equal(await registered(f.repo, f.sibling), true);
        const row = { round, adopted: 'free-root1', kicked: busy.agentId, sameName: replacement.agentId,
          nestedOwnerPreserved: true, sentinels: 'unchanged' };
        t.diagnostic(JSON.stringify(row));
        if (process.env.FA_V25_EVIDENCE_DIR) await appendFile(path.join(process.env.FA_V25_EVIDENCE_DIR, 'b05-c3.ndjson'), JSON.stringify(row) + '\n');
      }
    } finally {
      await Promise.all([adopter, kicker].map(async child => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = once(child, 'exit');
        child.kill();
        await closed;
      }));
    }
  });
