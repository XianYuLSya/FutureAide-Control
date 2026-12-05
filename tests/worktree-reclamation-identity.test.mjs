import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports as syncExports } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFile = childProcess.execFile;
const spawn = childProcess.spawn;
const run = promisify(execFile);
const stop = Object.assign(new Error('Fixture stopped before deletion.'), { code: 'worktree-fixture-stop' });
let observe;

function watchExecFile(...args) { return execFile(...args); }
watchExecFile[promisify.custom] = (...args) => {
  const [file, argv] = args;
  if (file === 'git' && argv.includes('worktree') && argv.includes('remove')) {
    observe.gitRemovals.push(argv);
    return Promise.reject(stop);
  }
  const pending = run(...args);
  if (file !== 'git' || !observe?.afterGit) return pending;
  const result = pending.then(value => { observe.afterGit(argv); return value; });
  result.child = pending.child;
  return result;
};
childProcess.execFile = watchExecFile;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  if (args[0] !== 'powershell.exe' || !args[1].includes('-EncodedCommand')) return child;
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (command, ...rest) => {
    if (!command.startsWith('{')) return write(command, ...rest);
    const request = JSON.parse(command);
    observe?.actions.push(request);
    if (['drop', 'junction-drop'].includes(request.action)) {
      observe?.beforeDrop?.(request);
      throw stop;
    }
    return write(command, ...rest);
  };
  return child;
};
syncExports();

const { captureWorktreeArtifact, createWorktree, inspectWorktree } = await import('../src/worktree-guard.mjs');
const { mergeScopedWorktree, removeVerifiedWorktree } = await import('../src/scoped-worktree.mjs');
const win = { skip: process.platform !== 'win32' };
const git = (root, ...args) => run('git', ['-C', root, ...args], { windowsHide: true });
const fileId = filename => {
  const stat = lstatSync(filename, { bigint: true });
  return [String(stat.dev), String(stat.ino)];
};

async function fixture(t) {
  observe = { gitRemovals: [], actions: [] };
  const root = await mkdtemp(path.join(tmpdir(), 'fa-id-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, 'init', '-q');
  await git(root, 'config', 'user.name', 'Fixture');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(root, '.gitignore'), '.work/\n.runtime/\n');
  await writeFile(path.join(root, 'tracked.txt'), 'base\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'Base');
  return root;
}

async function mergeFixture(t) {
  const root = await fixture(t);
  const record = { name: 'member', ...await createWorktree(root, 'child') };
  await writeFile(path.join(record.worktreePath, 'tracked.txt'), 'applied\n');
  await git(record.worktreePath, 'commit', '-qam', 'Source');
  let saved;
  return { root, record, saved: () => saved, merge: ({ journal, ...extra } = {}) => mergeScopedWorktree({
    record: { ...record, worktreeMerge: saved }, target: root, recheck: () => true,
    journal: async next => { await journal?.(next); saved = next; }, atomicClose: () => true, ...extra,
  }) };
}

test('H3-03 force reclamation sends the claimed original file ID to the destructive sink', win, async t => {
  const root = await fixture(t);
  const record = await createWorktree(root, 'child');
  const original = record.worktreePath;
  const originalId = fileId(original);
  const originalLeaf = fileId(path.join(original, 'tracked.txt'));
  let firstDrop;
  observe.beforeDrop = request => {
    firstDrop = request;
    mkdirSync(original);
    writeFileSync(path.join(original, 'replacement.txt'), 'replacement');
  };
  await assert.rejects(removeVerifiedWorktree(record, {}, { force: true }), { code: stop.code });
  assert.deepEqual(observe.gitRemovals, []);
  const rootClaim = observe.actions.find(action => action.action === 'claim' && action.name === original);
  assert.deepEqual([rootClaim.volume, rootClaim.id], originalId);
  assert.deepEqual(fileId(rootClaim.claim), originalId);
  assert.deepEqual(fileId(path.join(rootClaim.claim, 'tracked.txt')), originalLeaf);
  assert.ok(firstDrop.name.startsWith(path.dirname(rootClaim.claim) + path.sep));
  assert.equal(await readFile(path.join(original, 'replacement.txt'), 'utf8'), 'replacement');
});

test('H3-03 creation rollback sends the new registration through the same identity claim', win, async t => {
  const root = await fixture(t);
  const abort = new AbortController();
  const original = path.join(root, '.work', 'worktrees', 'child');
  let originalId;
  observe.afterGit = args => {
    if (args.includes('worktree') && args.includes('add')) {
      originalId = fileId(original);
      abort.abort(stop);
    }
  };
  await assert.rejects(createWorktree(root, 'child', undefined, { signal: abort.signal }), { code: stop.code });
  assert.deepEqual(observe.gitRemovals, []);
  const claim = observe.actions.find(action => action.action === 'claim' && action.name === original);
  assert.deepEqual([claim.volume, claim.id], originalId);
  assert.deepEqual(fileId(claim.claim), originalId);
});

test('H3-04 a new shared reference at the isolated leaf checkpoint prevents the whole next drop', win, async t => {
  const f = await mergeFixture(t);
  let shared = false;
  let checkedLeaf;
  const result = await f.merge({
    options: { shared: tree => shared && tree === f.record.worktreePath },
    checkpoint: (step, context) => {
      if (step === 'before-reclaim') {
        shared = true;
        checkedLeaf = { name: context.filename, id: fileId(context.filename) };
      }
    },
  });
  assert.ok(checkedLeaf);
  assert.deepEqual(observe.actions.filter(action => action.action === 'drop'), []);
  assert.equal(result.error.code, 'worktree-retained');
  assert.deepEqual(fileId(checkedLeaf.name), checkedLeaf.id);
});

for (const suffix of ['', '-wal', '-shm']) {
  test(`H3-05 feedback database${suffix} keeps its worktree even with cleanup ownership`, win, async t => {
    const root = await fixture(t);
    const record = await createWorktree(root, 'child');
    const name = `.runtime/feedback/inbox.sqlite${suffix}`;
    const fixtureFile = path.join(record.worktreePath, name);
    await mkdir(path.dirname(fixtureFile), { recursive: true });
    await writeFile(fixtureFile, 'synthetic fixture');
    const originalId = fileId(record.worktreePath);
    const feedbackId = fileId(fixtureFile);
    record.worktreeArtifacts = [[name, await captureWorktreeArtifact(record.worktreePath, name, 'isolatedCache')]];
    const inspection = await inspectWorktree(record);
    const forced = await removeVerifiedWorktree(record, {}, { force: true }).catch(error => error);
    assert.equal(inspection.state, 'retained');
    assert.equal(forced.code, 'worktree-retained');
    assert.deepEqual(observe.gitRemovals, []);
    assert.ok(!observe.actions.some(action => ['claim', 'drop', 'junction-drop'].includes(action.action)));
    assert.deepEqual(fileId(record.worktreePath), originalId);
    assert.deepEqual(fileId(fixtureFile), feedbackId);
    assert.equal(await readFile(fixtureFile, 'utf8'), 'synthetic fixture');
  });
}

test('H3-06 a loss before saving the lane file ID leaves its occupant intact and uses a fresh lane', win, async t => {
  const f = await mergeFixture(t);
  let attempted;
  let beforeCreate;
  const removed = await f.merge({ journal: async next => {
    if (next.stage === 'allocating-isolation') {
      attempted = next.isolationAttempt;
      beforeCreate = lstatSync(attempted, { throwIfNoEntry: false });
    }
    if (next.stage === 'moving') {
      attempted ??= next.isolation.lane;
      throw stop;
    }
  } });
  assert.equal(removed.applied, true);
  assert.equal(f.saved().stage, 'allocating-isolation', JSON.stringify(removed.error));
  assert.equal(beforeCreate, undefined);
  const originalId = fileId(attempted);
  const occupant = path.join(attempted, 'placeholder');
  await writeFile(occupant, 'preserve');
  let resumed;
  const result = await f.merge({ checkpoint: (point, { phase }) => {
    if (point === 'before-move') {
      resumed = phase.isolation.lane;
      throw stop;
    }
  } });
  assert.equal(result.applied, true);
  assert.ok(resumed && resumed !== attempted);
  assert.deepEqual(fileId(attempted), originalId);
  assert.equal(await readFile(occupant, 'utf8'), 'preserve');
  assert.equal((await git(f.root, 'rev-list', '--count', 'HEAD')).stdout.trim(), '2');
});
