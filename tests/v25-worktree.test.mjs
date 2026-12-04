import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RosterStore } from '../src/roster-store.mjs';
import { captureWorktreeArtifact, mergeScopedWorktree } from '../src/scoped-worktree.mjs';
import { createWorktree, git, otherProfilesReference, registered, workspaceEvidence } from '../src/worktree-guard.mjs';

const windows = process.platform === 'win32';
const filename = fileURLToPath(import.meta.url);
const temporary = path.resolve(process.env.FA_V25_C_TEMP ?? fileURLToPath(new URL('../../../.work/tmp/v25/C/', import.meta.url)));
const sha = contents => createHash('sha256').update(contents).digest('hex');
const file = (directory, relative) => path.join(directory, ...relative.split('/'));
const put = async (directory, relative, contents) => {
  const target = file(directory, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return target;
};
const missing = filename => assert.rejects(lstat(filename), { code: 'ENOENT' });
const shell = async (cwd, args, options) => (await git(cwd, args, options)).stdout;
const byPath = async (cwd, relative) => sha(await readFile(file(cwd, relative)));
const count = (db, table) => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;

function isolatedEnv(directory) {
  const safe = /^(?:Path|SystemRoot|SystemDrive|WINDIR|COMSPEC|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => safe.test(key))),
    HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
    TEMP: directory, TMP: directory, TMPDIR: directory,
    PSModuleAnalysisCachePath: file(directory, 'PSModuleAnalysisCache'),
    GIT_CONFIG_GLOBAL: file(directory, 'test.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_TRACE2_EVENT: file(directory, 'git.trace'),
    No_Proxy: '127.0.0.1,localhost,::1',
  };
}

// Only the C callback boundary is injected. Journal persistence and visibility
// use the real roster. A owns team authorization, post-merge archival and stubs.
async function worker(message) {
  const { storePath, agentId, target, mode, ownership, peer, deny, closeFailure } = message;
  const store = new RosterStore(storePath);
  try {
    let record = store.get(agentId);
    const closeRequired = record.lifetime === 'once' && mode !== 'cleanup-off';
    const emit = (point, fields) => new Promise((resolve, reject) => {
      process.once('message', response => response?.error ? reject(new Error(response.error)) : resolve());
      process.send({ point, ...fields });
    });
    const result = await mergeScopedWorktree({
      record, target, closeRequired, ...(ownership ? { ownership: new Map(ownership) } : {}),
      options: {
        shared: tree => peer && otherProfilesReference(tree, { stateDirectory: path.dirname(storePath), rosterPath: storePath }),
      },
      recheck: () => {
        if (deny) return false;
        const current = store.get(agentId);
        return current?.state === 'completed' && current.ownerId === record.ownerId && current.task?.taskId === record.task?.taskId
          && current.worktreePath === record.worktreePath && current.worktreeMerge?.stage === record.worktreeMerge?.stage;
      },
      journal(next) {
        const update = { ...record, worktreeMerge: next };
        if (!store.save(update, { expectedTurn: record })) return false;
        record = update;
        return true;
      },
      atomicClose({ receipt }) {
        if (closeFailure) return { recordClosed: true, stubSaved: false };
        store.db.prepare('INSERT INTO c_observed_close VALUES (?,?)').run(agentId, JSON.stringify(receipt));
        if (!closeRequired) {
          const update = { ...record, workspace: record.callerWorkspace, workspaceMode: 'inherit' };
          delete update.worktreePath;
          delete update.worktreeBaseHead;
          delete update.worktreeMerge;
          assert.equal(store.save(update, { expectedTurn: record }), true);
        }
        return { recordClosed: closeRequired, stubSaved: closeRequired };
      },
      checkpoint: emit,
    });
    process.send({ result });
  } catch (error) {
    process.send({ error: { code: error.code, message: error.message } });
  } finally {
    store.close();
  }
}

async function startCase(directory, extra = []) {
  const child = fork(filename, extra, { execArgv: [], env: isolatedEnv(directory), windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit').then(([code, signal]) => ({ code, signal, stderr }));
  return { child, exited };
}

async function launch(f, { onPoint, mode, ownership, peer, deny, closeFailure } = {}) {
  const { child, exited } = await startCase(f.directory, ['worker']);
  let answer;
  let cut = false;
  let hookError;
  child.on('message', async message => {
    if (!message.point) {
      answer = message;
      child.disconnect();
      return;
    }
    try {
      if (await onPoint?.(message) === 'kill') {
        cut = true;
        child.kill();
      } else {
        child.send({});
      }
    } catch (error) {
      hookError = error;
      child.send({ error: 'Fixture checkpoint failed.' });
    }
  });
  child.send({ storePath: f.storePath, agentId: f.record.agentId, target: f.repo, mode, ownership, peer, deny, closeFailure });
  const exit = await exited;
  if (hookError) throw hookError;
  if (cut) {
    assert.equal(answer, undefined);
    assert.ok(exit.signal || exit.code !== 0);
    return { cut: true };
  }
  assert.equal(exit.code, 0, exit.stderr);
  assert.ok(answer, exit.stderr);
  return answer.result ?? { thrown: answer.error };
}

const trace = async directory => (await readFile(file(directory, 'git.trace'), 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return '';
})).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)).filter(row => row.event === 'start');
const gitArgs = ({ argv }) => argv.slice(argv[3] === '-c' && argv[4] === 'core.longpaths=true' ? 5 : 3);
const liveApply = (events, target) => events.filter(row => row.argv[1] === '-C'
  && path.resolve(row.argv[2]) === target && gitArgs(row)[0] === 'apply' && !row.argv.includes('--check'));
const worktreeCommands = (events, action) => events.filter(row => {
  const [command, subcommand] = gitArgs(row);
  return command === 'worktree' && subcommand === action;
});

async function fixture(t, { name = 'worker', lifetime = 'persistent', parent = 'repo', existing } = {}) {
  await mkdir(temporary, { recursive: true });
  const directory = await mkdtemp(path.join(temporary, 'case-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), temporary);
    await rm(directory, { recursive: true, maxRetries: 4, retryDelay: 70 });
  });
  const repo = path.join(directory, parent);
  const cwd = path.join(repo, 'packages', 'Example');
  await mkdir(cwd, { recursive: true });
  // Parent fixture commands use the same isolated Git config as subprocesses.
  const env = isolatedEnv(directory);
  const g = (cwd, args, options) => shell(cwd, args, { env, ...options });
  await g(repo, ['init', '-q']);
  await g(repo, ['config', 'user.name', 'Worktree Fixture']);
  await g(repo, ['config', 'user.email', 'worktree@example.invalid']);
  await g(repo, ['config', 'core.autocrlf', 'false']);
  await g(repo, ['config', 'core.hooksPath', path.join(directory, 'empty-hooks')]);
  await put(repo, '.gitignore', '.work/\ncoverage/\n');
  const tracked = 'packages/Example/tracked.txt';
  await put(repo, tracked, 'base\n');
  await put(repo, 'unrelated.txt', 'original unrelated\n');
  if (existing) await existing(repo);
  await g(repo, ['add', '.']);
  await g(repo, ['commit', '-qm', 'base']);
  // createWorktree uses the current process environment, scrubbed at module entry.
  const isolated = await createWorktree(cwd, name + '-' + randomUUID().slice(0, 8));
  const source = isolated.worktreePath;
  const storePath = file(directory, 'state/profiles/main/roster.sqlite');
  const store = new RosterStore(storePath);
  try {
    const record = { ...isolated, agentId: randomUUID(), ownerId: 'worktree-owner', name, lifetime, state: 'completed',
      workspaceMode: 'worktree', task: { taskId: randomUUID(), requestId: randomUUID(), state: 'completed' } };
    store.db.exec('CREATE TABLE c_observed_close(agent TEXT PRIMARY KEY, receipt TEXT NOT NULL)');
    store.insert(record);
    const taskKey = store.saveTaskKey(record.ownerId, record.agentId, record.task.requestId, record.task.taskId);
    const withDb = fn => {
      const db = new DatabaseSync(storePath, { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    };
    const inspect = () => withDb(db => JSON.parse(db.prepare('SELECT body FROM agents WHERE id=?').get(record.agentId).body));
    const snapshots = () => withDb(db => ({
      agents: db.prepare('SELECT * FROM agents ORDER BY id').all(),
      taskKeys: db.prepare('SELECT * FROM task_keys ORDER BY key').all(),
      closes: db.prepare('SELECT * FROM c_observed_close ORDER BY agent').all(),
    }));
    const objects = () => g(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).then(out => out.trim().split(/\r?\n/).sort());
    const index = relative => g(repo, ['ls-files', '--stage', '-z', '--', relative]);
    const isRegistered = candidate => registered(repo, candidate);
    return { directory, repo, cwd, source, tracked, storePath, record, taskKey, g, withDb, inspect, snapshots, objects, index, isRegistered };
  } finally { store.close(); }
}

const applied = value => [value.ok, value.applied, value.worktreeRemoved, value.recordClosed, value.stubSaved];

async function assertAppliedOnce(f, { moves = 1, removals = 1, fastForward = false } = {}) {
  const events = await trace(f.directory);
  assert.equal(liveApply(events, f.repo).length, fastForward ? 0 : 1);
  assert.equal(events.filter(row => row.argv[1] === '-C' && path.resolve(row.argv[2]) === f.repo
    && row.argv.includes('merge') && row.argv.includes('--ff-only')).length, fastForward ? 1 : 0);
  const moved = worktreeCommands(events, 'move');
  assert.equal(moved.length, moves);
  for (const event of moved) {
    assert.equal(event.argv.includes('--force'), false);
    assert.equal(gitArgs(event).at(-2), f.source);
  }
  const removed = worktreeCommands(events, 'remove');
  assert.equal(removed.length, removals);
  for (const event of removed) {
    assert.equal(event.argv.includes('--force'), false);
    assert.notEqual(event.argv.at(-1), f.source);
  }
  assert.equal(worktreeCommands(events, 'prune').length, 0);
}

async function w01(t) {
  const f = await fixture(t, { lifetime: 'once' });
  await put(f.source, f.tracked, 'merged content\n');
  await put(f.source, '.work/scratch.log', 'fixture-owned scratch');
  await put(f.source, 'coverage/generated/output.dat', 'fixture-exclusive cache');
  const ownership = [
    ['.work/scratch.log', await captureWorktreeArtifact(f.source, '.work/scratch.log', 'runtime')],
    ['coverage/generated/output.dat', await captureWorktreeArtifact(f.source, 'coverage/generated/output.dat', 'isolatedCache')],
  ];
  await put(f.source, 'coverage/manual-note.txt', 'handwritten, ignored, and retained');
  await put(f.source, 'coverage/.ownership', JSON.stringify(ownership));
  const note = await byPath(f.source, 'coverage/manual-note.txt');
  const first = await launch(f, { ownership });
  assert.deepEqual(applied(first), [false, true, false, false, false], JSON.stringify(first));
  assert.equal(first.recoveryPath, f.source);
  assert.equal(await byPath(f.source, 'coverage/manual-note.txt'), note);
  assert.equal(f.withDb(db => count(db, 'c_observed_close')), 0);
  assert.equal(await f.isRegistered(f.source), true);
  await rm(file(f.source, 'coverage/manual-note.txt'));
  await rm(file(f.source, 'coverage/.ownership'));
  const result = await launch(f, { ownership });
  assert.deepEqual(applied(result), [true, true, true, true, true], JSON.stringify(result));
  assert.equal(result.recordCloseRequired, true);
  assert.equal(f.withDb(db => count(db, 'c_observed_close')), 1);
  assert.equal(f.snapshots().taskKeys[0].key, f.taskKey);
  assert.equal(await f.isRegistered(f.source), false);
  await missing(f.source);
  await assertAppliedOnce(f);
}

async function w02(t) {
  await Promise.all([t.test('staged, working and NUL-list files enter the actual index; unrelated staging survives', async t => {
    const f = await fixture(t);
    await put(f.source, f.tracked, 'changed worktree\n');
    const staged = 'packages/Example/staged.txt';
    const added = 'packages/Example/space [literal] 汉字.txt';
    await put(f.source, staged, 'staged content\n');
    await f.g(f.source, ['add', '--', staged]);
    await f.g(f.source, ['update-index', '--chmod=+x', staged]);
    await put(f.source, added, 'new worktree bytes\n');
    await put(f.repo, 'unrelated.txt', 'unrelated staging\n');
    await f.g(f.repo, ['add', '--', 'unrelated.txt']);
    await put(f.repo, 'unrelated.txt', 'unrelated working copy\n');
    const unchanged = await f.index('unrelated.txt');
    const objects = await f.objects();
    const result = await launch(f);
    assert.equal(result.ok, true, JSON.stringify(result));
    for (const [relative, expected, mode] of [
      [f.tracked, 'changed worktree\n', '100644'], [staged, 'staged content\n', '100755'], [added, 'new worktree bytes\n', '100644'],
    ]) {
      assert.equal(await f.g(f.repo, ['show', ':' + relative]), expected);
      assert.equal(await readFile(file(f.repo, relative), 'utf8'), expected);
      assert.ok((await f.index(relative)).startsWith(mode + ' '));
      const oid = (await f.g(f.repo, ['hash-object', '--stdin'], { input: expected })).trim();
      assert.equal(objects.includes(oid), relative === staged);
      assert.equal((await f.objects()).includes(oid), true);
    }
    assert.equal(await f.index('unrelated.txt'), unchanged);
    assert.equal(await readFile(file(f.repo, 'unrelated.txt'), 'utf8'), 'unrelated working copy\n');
    await assertAppliedOnce(f);
  }),
  t.test('committed change and two target mismatches preserve the source before cleanup', async t => {
    for (const changed of ['working', 'index']) {
      const f = await fixture(t);
      await put(f.source, f.tracked, 'committed change\n');
      await f.g(f.source, ['commit', '-qam', 'child change']);
      const frozen = await byPath(f.source, f.tracked);
      const result = await launch(f, { onPoint: async point => {
        if (point.point !== 'after-apply') return;
        if (changed === 'working') await put(f.repo, f.tracked, 'third-party working edit\n');
        else await f.g(f.repo, ['reset', 'HEAD^', '--', f.tracked]);
      } });
      assert.deepEqual(applied(result), [false, false, false, false, false], JSON.stringify(result));
      assert.equal(result.error.code, 'worktree-apply-unknown');
      assert.equal(await byPath(f.source, f.tracked), frozen);
      assert.equal(await f.isRegistered(f.source), true);
      await assertAppliedOnce(f, { moves: 0, removals: 0, fastForward: true });
    }
  }),
  t.test('protected paths, local/global ignore and a post-scan injection leave shared objects, target and index untouched', async t => {
    const cases = [
      ['.eNV.preview', 'untracked'], ['deep/keys/seed', 'untracked'], ['deep/more/id_Ed25519.pub', 'untracked'],
      ['coverage/inner/sample.CrT', 'repo-ignore'], ['private/foo.CER', 'info-exclude'],
      ['cache/more/leaf.dEr', 'global-exclude'], ['committed/template.P12', 'tracked'], ['deep/leaf.PEM', 'late'],
      ['packages/Example/tracked.txt', 'late-replace'],
    ];
    for (const [name, source] of cases) {
      const f = await fixture(t);
      if (source === 'tracked') {
        await put(f.source, name, 'safe previous blob\n');
        await f.g(f.source, ['add', '--', name]);
        await f.g(f.source, ['commit', '-qm', 'frozen source contains a protected path']);
      }
      if (source === 'info-exclude') await put(f.repo, '.git/info/exclude', 'private/\n');
      if (source === 'global-exclude') {
        const exclude = await put(f.directory, 'exclude', 'cache/\n');
        await f.g(f.repo, ['config', 'core.excludesFile', exclude]);
      }
      const contents = 'fixture secret bytes ' + name + '\n';
      const object = (await f.g(f.repo, ['hash-object', '--stdin'], { input: contents })).trim();
      const oldObjects = await f.objects();
      const unchangedIndex = await f.index(f.tracked);
      const target = await byPath(f.repo, f.tracked);
      if (!source.startsWith('late')) await put(f.source, name, contents);
      const result = await launch(f, { onPoint: async point => {
        if (source === 'late' && point.point === 'before-stage') await put(f.source, name, contents);
        if (source === 'late-replace' && point.point === 'before-stage') {
          await rename(file(f.source, name), file(f.source, 'previous-safe-content.txt'));
          await put(f.source, name, contents);
        }
      } });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.applied, false);
      assert.equal(JSON.stringify(result).includes(contents), false);
      assert.equal((await f.objects()).includes(object), false);
      assert.deepEqual(await f.objects(), oldObjects);
      assert.equal(await byPath(f.repo, f.tracked), target);
      assert.equal(await f.index(f.tracked), unchangedIndex);
      if (name !== f.tracked) assert.equal(await f.index(name), '');
      assert.equal(await byPath(f.source, name), sha(contents));
      assert.equal(await f.isRegistered(f.source), true);
      assert.equal(liveApply(await trace(f.directory), f.repo).length, 0);
    }
  })]);
}

async function w03(t) {
  // Each group owns its fixtures. Register all four in TAP order for bounded concurrency.
  const lifecycle = t.test('persistent and once with cleanup disabled restore the original monorepo cwd', async t => {
    for (const mode of ['persistent', 'cleanup-off']) {
      const f = await fixture(t, { lifetime: mode === 'persistent' ? 'persistent' : 'once' });
      await mkdir(file(f.source, 'safe-empty/nested'), { recursive: true });
      const result = await launch(f, { mode });
      assert.deepEqual(applied(result), [true, true, true, false, false], JSON.stringify(result));
      assert.equal(result.recordCloseRequired, false);
      assert.equal(f.inspect().workspace, f.cwd);
      assert.equal(f.inspect().worktreePath, undefined);
      await missing(f.source);
    }
  });
  const openHandle = t.test('an open handle prevents reclaim and the same inode remains recoverable', async t => {
    const f = await fixture(t);
    await put(f.source, f.tracked, 'open handle retained\n');
    let holding;
    try {
      const result = await launch(f, { onPoint: async point => {
        if (point.point !== 'before-reclaim' || point.name !== f.tracked) return;
        holding = await startCase(f.directory, ['hold', point.filename]);
        assert.deepEqual((await once(holding.child, 'message'))[0], { holding: true });
      } });
      assert.deepEqual(applied(result), [false, true, false, false, false], JSON.stringify(result));
      assert.equal(result.error.code, 'worktree-retained');
      assert.equal(await byPath(result.recoveryPath, f.tracked), sha('open handle retained\n'));
      assert.equal(await f.isRegistered(result.recoveryPath), true);
    } finally {
      holding?.child.send('release');
      if (holding) assert.equal((await holding.exited).code, 0);
    }
    assert.equal((await launch(f)).ok, true);
    await assertAppliedOnce(f);
  });
  const unsafeObjects = t.test('hard link, symbolic link, junction, cross-volume junction, and nested repository leave bytes alone', async t => {
    for (const kind of ['hard-link', 'symlink', 'junction', 'cross-volume', 'nested-git', 'gitlink']) {
      const f = await fixture(t);
      const outside = await put(f.directory, 'outside/sentinel', 'external sentinel\n');
      const unsafe = file(f.source, 'unsafe');
      if (kind === 'hard-link') await link(outside, unsafe);
      if (kind === 'symlink') await symlink(outside, unsafe, 'file');
      if (kind === 'junction') await symlink(path.dirname(outside), unsafe, 'junction');
      if (kind === 'cross-volume') {
        const systemVolume = path.parse(process.env.SystemRoot).root;
        assert.notEqual((await lstat(systemVolume, { bigint: true })).dev, (await lstat(f.source, { bigint: true })).dev);
        await symlink(systemVolume, unsafe, 'junction');
      }
      if (kind === 'nested-git') {
        await mkdir(unsafe);
        await f.g(unsafe, ['init', '-q']);
      }
      if (kind === 'gitlink') await f.g(f.source, ['update-index', '--add', '--cacheinfo', '160000,' + f.record.worktreeBaseHead + ',unsafe']);
      const evidence = await f.objects();
      const result = await launch(f);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.applied, false, kind);
      assert.equal(await byPath(f.directory, 'outside/sentinel'), sha('external sentinel\n'));
      assert.deepEqual(await f.objects(), evidence);
      assert.equal(await f.isRegistered(f.source), true);
      if (kind !== 'gitlink') assert.ok(await lstat(unsafe));
    }
  });
  const ownership = t.test('changed ignore rule invalidates trusted runtime fingerprint and a missing stub blocks success', async t => {
    const f = await fixture(t, { lifetime: 'once' });
    const artifact = '.work/scratch.log';
    await put(f.source, artifact, 'claimed explicitly\n');
    const proof = await captureWorktreeArtifact(f.source, artifact, 'runtime');
    await put(f.source, '.gitignore', '.work/\ncoverage/\n.work/scratch.log\n');
    const first = await launch(f, { ownership: [[artifact, proof]] });
    assert.equal(first.ok, false);
    assert.equal(first.worktreeRemoved, false);
    assert.match(first.error.message, /ownership/);
    const current = await captureWorktreeArtifact(f.source, artifact, 'runtime');
    const next = await launch(f, { ownership: [[artifact, current]], closeFailure: true });
    assert.deepEqual(applied(next), [false, true, true, false, false], JSON.stringify(next));
    assert.equal(next.error.code, 'worktree-record-close-failed');
    assert.equal(f.withDb(db => count(db, 'c_observed_close')), 0);
    assert.deepEqual(applied(await launch(f)), [true, true, true, true, true]);
    await assertAppliedOnce(f);
  });
  await Promise.all([lifecycle, openHandle, unsafeObjects, ownership]);
}

async function w04(t) {
  await t.test('nonconforming new objects survive real Git move and each IPC gate', async t => {
    for (const moment of ['before-move', 'after-move', 'before-reclaim', 'before-remove']) {
      const f = await fixture(t);
      await put(f.source, f.tracked, 'landed before reclamation\n');
      const neighbor = await createWorktree(f.cwd, 'other-registered-tree');
      const sentinel = 'concurrent writer bytes ' + moment;
      let changed;
      const result = await launch(f, { onPoint: async point => {
        if (point.point !== moment || changed || (moment === 'before-reclaim' && point.name !== f.tracked)) return;
        if (moment === 'before-move') changed = await put(point.original, 'unplanned.txt', sentinel);
        if (moment === 'after-move') {
          const outside = await put(f.directory, 'named-sentinel', sentinel);
          changed = file(point.tree, 'unplanned-link');
          await symlink(outside, changed, 'file');
        }
        if (moment === 'before-reclaim') {
          await rename(point.filename, point.filename + '.retained');
          changed = point.filename;
          await writeFile(changed, sentinel);
        }
        if (moment === 'before-remove') {
          // The sealed ACL prevents a new directory from making Git recurse.
          await assert.rejects(mkdir(point.tree), { code: /^(?:EACCES|EPERM)$/ });
          changed = await put(point.original, 'unplanned.txt', sentinel);
        }
      } });
      assert.equal(result.ok, false, JSON.stringify({ moment, result }));
      assert.equal(result.applied, true);
      assert.equal(result.worktreeRemoved, false);
      assert.ok(changed, moment);
      assert.equal(sha(await readFile(changed)), sha(sentinel));
      assert.equal(await f.isRegistered(neighbor.worktreePath), true);
      assert.equal((await f.g(neighbor.worktreePath, ['rev-parse', 'HEAD'])).trim(), neighbor.worktreeBaseHead);
      assert.ok(result.recoveryPath);
      await assertAppliedOnce(f, { moves: moment === 'before-move' ? 0 : 1, removals: 0 });
    }
  });
  await t.test('a replaced worktree pointer and a post-claim new leaf both survive', async t => {
    const a = await fixture(t);
    const neighbor = await createWorktree(a.cwd, 'other-pointer');
    const substituted = await readFile(file(neighbor.worktreePath, '.git'));
    const beforeMove = await launch(a, { onPoint: async point => {
      if (point.point !== 'before-move') return;
      const originalPointer = file(a.source, '.git');
      // Git for Windows sets HIDDEN on its pointer. Move it rather than
      // truncating a hidden file through Node's open disposition.
      await rename(originalPointer, file(a.directory, 'recorded-git-pointer'));
      await writeFile(originalPointer, substituted, { flag: 'wx' });
    } });
    assert.equal(beforeMove.ok, false);
    assert.equal(beforeMove.worktreeRemoved, false);
    assert.deepEqual(await readFile(file(a.source, '.git')), substituted);
    assert.equal(await a.isRegistered(neighbor.worktreePath), true);
    assert.equal(worktreeCommands(await trace(a.directory), 'move').length, 0);

    const b = await fixture(t);
    const bytes = 'new leaf after the final claim';
    const late = await launch(b, { onPoint: point => {
      if (point.point === 'after-reclaim' && point.name === '.git') return put(path.dirname(point.filename), 'new-leaf.txt', bytes);
    } });
    assert.equal(late.ok, false);
    assert.equal(late.worktreeRemoved, false);
    assert.equal(await byPath(late.recoveryPath, 'new-leaf.txt'), sha(bytes));
    assert.equal(await b.isRegistered(late.recoveryPath), true);
    assert.equal(worktreeCommands(await trace(b.directory), 'remove').length, 0);
  });
}

async function w05(t) {
  const f = await fixture(t, { lifetime: 'once' });
  await put(f.source, f.tracked, 'the sole application\n');
  const stages = [
    ['after-apply', 'applying'],
    ['after-move', 'moving'],
    ['after-reclaim', 'reclaiming'],
    ['after-remove', 'removing-registration'],
    ['before-close', 'worktreeRemoved'],
  ];
  for (const [moment, stage] of stages) {
    if (moment === 'after-remove') {
      const locked = await launch(f, { onPoint: async point => {
        if (point.point === 'before-remove') {
          await f.g(f.repo, ['worktree', 'lock', '--reason', 'fixture retains registration', '--', point.tree]);
        }
      } });
      assert.deepEqual(applied(locked), [false, true, false, false, false], JSON.stringify(locked));
      assert.equal(locked.stage, 'removing-registration');
      assert.equal(await f.isRegistered(locked.recoveryPath), true);
      await f.g(f.repo, ['worktree', 'unlock', '--', locked.recoveryPath]);
    }
    const died = await launch(f, { onPoint: point => point.point === moment ? 'kill' : undefined });
    assert.deepEqual(died, { cut: true });
    assert.equal(f.inspect().worktreeMerge.stage, stage);
    assert.equal(f.withDb(db => count(db, 'c_observed_close')), 0);
    assert.equal(await f.g(f.repo, ['show', ':' + f.tracked]), 'the sole application\n');
  }
  const snapshot = new DatabaseSync(f.storePath, { readOnly: true });
  try {
    snapshot.exec('BEGIN');
    assert.equal(count(snapshot, 'c_observed_close'), 0);
    const result = await launch(f);
    assert.deepEqual(applied(result), [true, true, true, true, true], JSON.stringify(result));
    assert.equal(count(snapshot, 'c_observed_close'), 0);
    const maintenance = new DatabaseSync(f.storePath);
    try {
      maintenance.exec('PRAGMA busy_timeout=0');
      assert.equal(maintenance.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 1);
    } finally { maintenance.close(); }
  } finally {
    snapshot.exec('ROLLBACK');
    snapshot.close();
  }
  assert.equal(f.withDb(db => count(db, 'c_observed_close')), 1);
  await assertAppliedOnce(f, { removals: 2 });
}

async function w06(t) {
  await t.test('mixed casing, pinned base, monorepo, and exclusive Git lock span processes', async t => {
    const f = await fixture(t);
    await put(f.source, f.tracked, 'child on original base\n');
    const base = f.record.worktreeBaseHead;
    const store = new RosterStore(f.storePath);
    try {
      const current = store.get(f.record.agentId);
      const upper = { ...current, repoRoot: current.repoRoot.toUpperCase(), worktreeBaseHead: base.toUpperCase() };
      assert.equal(store.save(upper, { expectedTurn: current }), true);
    } finally { store.close(); }
    await put(f.repo, 'unrelated.txt', 'different tip\n');
    await f.g(f.repo, ['commit', '-qam', 'target moved']);
    assert.notEqual((await f.g(f.repo, ['rev-parse', 'HEAD'])).trim(), base);
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    const first = launch(f, { onPoint: async point => {
      if (point.point !== 'after-source-scan') return;
      held.resolve();
      await release.promise;
    } });
    try {
      await Promise.race([held.promise, first.then(result => assert.fail(JSON.stringify(result)))]);
      const contender = await launch(f);
      assert.equal(contender.thrown.code, 'worktree-busy', JSON.stringify(contender));
    } finally { release.resolve(); }
    assert.equal((await first).ok, true);
    assert.equal(f.inspect().workspace, f.cwd);
    await assertAppliedOnce(f);
  });
  await t.test('a peer profile, unproven base, and member fence stop work before the first journal', async t => {
    const f = await fixture(t);
    const peer = new RosterStore(file(f.directory, 'state/profiles/peer/roster.sqlite'));
    try {
      peer.insert({ ...f.record, agentId: randomUUID(), ownerId: 'peer-owner' });
      const before = f.snapshots();
      const observed = await launch(f, { peer: true });
      assert.equal(observed.error.code, 'worktree-unverified', JSON.stringify(observed));
      assert.deepEqual(f.snapshots(), before);
      const denied = await launch(f, { deny: true });
      assert.equal(denied.error.code, 'worktree-binding-changed');
      assert.deepEqual(f.snapshots(), before);
      const store = new RosterStore(f.storePath);
      try {
        const current = store.get(f.record.agentId);
        assert.equal(store.save({ ...current, worktreeBaseHead: '0'.repeat(40) }, { expectedTurn: current }), true);
      } finally { store.close(); }
      const unproven = await launch(f);
      assert.equal(unproven.ok, false);
      assert.equal(f.inspect().worktreeMerge, undefined);
      assert.equal(liveApply(await trace(f.directory), f.repo).length, 0);
      assert.equal(await f.isRegistered(f.source), true);
    } finally { peer.close(); }
  });
}

async function w07(t) {
  const f = await fixture(t, { lifetime: 'once' });
  const replacement = await createWorktree(f.cwd, 'new-same-name');
  await put(replacement.worktreePath, 'new.txt', 'new generation bytes\n');
  const before = await workspaceEvidence(replacement.worktreePath, ['new.txt']);
  let newRoster;
  const result = await launch(f, { onPoint: point => {
    if (point.point !== 'before-close') return;
    const store = new RosterStore(f.storePath);
    try {
      store.db.prepare('DELETE FROM agents WHERE id=?').run(f.record.agentId);
      const newMember = { ...f.record, ...replacement, agentId: randomUUID(),
        task: { taskId: randomUUID(), requestId: randomUUID(), state: 'completed' } };
      store.insert(newMember);
      store.saveTaskKey(newMember.ownerId, newMember.agentId, newMember.task.requestId, newMember.task.taskId);
      newRoster = f.snapshots();
    } finally { store.close(); }
  } });
  assert.deepEqual(applied(result), [false, true, true, false, false], JSON.stringify(result));
  assert.equal(result.error.code, 'worktree-binding-changed');
  assert.deepEqual(f.snapshots(), newRoster);
  assert.equal(await workspaceEvidence(replacement.worktreePath, ['new.txt']), before);
  assert.equal(await f.isRegistered(replacement.worktreePath), true);
  assert.equal(f.withDb(db => count(db, 'c_observed_close')), 0);
  // A's taskKey lookup and old name-only rejection happen above this disk
  // boundary. The real new member's identity and index remain independent.
}

if (process.argv[2] === 'worker') {
  await worker((await once(process, 'message'))[0]);
} else if (process.argv[2] === 'hold') {
  const handle = await open(process.argv[3], 'r');
  process.send({ holding: true });
  await once(process, 'message');
  await handle.close();
  process.disconnect();
} else {
  for (const key of Object.keys(process.env)) {
    if (/^(?:FUTUREAIDE_|DSH_|WORK_WORKFLOW_|CODEX_|CLAUDE_|AGY_|ANTIGRAVITY_|GIT_)/i.test(key)) delete process.env[key];
  }
  const suiteHome = file(temporary, 'home');
  await mkdir(suiteHome, { recursive: true });
  Object.assign(process.env, isolatedEnv(suiteHome));
  if (windows) {
    test('W01 trusted provenance and once receipt gate', w01);
    test('W02 live index and object-database boundary', { concurrency: 2 }, w02);
    test('W03 lifecycle modes and unsafe object retention', { concurrency: 2 }, w03);
    test('W04 real Git move, claim and remove with process gates', w04);
    test('W05 process crash recovery and real SQLite WAL snapshot', w05);
    test('W06 path, Git lock and peer profile fences', w06);
    test('W07 roster generation fence prevents closure of a replacement', w07);
    test('git rm transfers the staged deletion to the real destination index and working copy', async t => {
      const f = await fixture(t);
      await f.g(f.source, ['rm', '--', f.tracked]);
      const result = await launch(f);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.mergedFiles, [f.tracked]);
      await missing(file(f.repo, f.tracked));
      assert.equal(await f.index(f.tracked), '');
      assert.match(await f.g(f.repo, ['diff', '--cached', '--name-status']), /^D\s+packages\/Example\/tracked\.txt\r?\n$/);
      await assertAppliedOnce(f);
    });

    test('750 long literal paths transfer to disk and the real destination index', async t => {
      const f = await fixture(t);
      const parent = 'packages/Example/bulk/';
      const leaf = '-literal [space] pathname for verification';
      const padding = 'x'.repeat(299 - file(f.repo, parent + '000' + leaf + '.txt').length);
      const paths = Array.from({ length: 750 }, (_, index) =>
        parent + String(index).padStart(3, '0') + leaf + padding + '.txt');
      assert.ok(paths.join(' ').length > 32_767);
      await mkdir(file(f.source, 'packages/Example/bulk'));
      await Promise.all(paths.map((name, index) => writeFile(file(f.source, name), `file ${index}\n`, { flag: 'wx' })));
      assert.equal(file(f.repo, paths[0]).length, 299);
      assert.ok(file(f.source, paths[0]).length > 299);
      const result = await launch(f);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.mergedFiles, paths);
      assert.deepEqual((await f.g(f.repo, ['diff', '--cached', '--name-only', '-z'])).split('\0').slice(0, -1), paths);
      for (const [index, name] of paths.entries()) {
        assert.equal(await readFile(file(f.repo, name), 'utf8'), `file ${index}\n`);
      }
      assert.equal(await f.g(f.repo, ['show', ':' + paths[0]]), 'file 0\n');
      const commands = (await trace(f.directory)).filter(event => event.argv[1] === '-C');
      assert.ok(commands.length > 10);
      assert.ok(commands.every(event => event.argv[3] === '-c' && event.argv[4] === 'core.longpaths=true'));
      await assert.rejects(f.g(f.repo, ['config', '--local', '--get', 'core.longpaths']), { code: 1 });
      await assertAppliedOnce(f);
    });
  } else {
    test('automatic reclamation retains a root when the OS cannot prove exclusive deletion', async t => {
      const f = await fixture(t);
      const result = await launch(f);
      assert.equal(result.worktreeRemoved, false);
      assert.equal(await f.isRegistered(f.source), true);
    });
  }
}
