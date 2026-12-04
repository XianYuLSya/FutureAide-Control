import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeScopedWorktree } from '../src/scoped-worktree.mjs';
import { commitSha, createWorktree, git, registered } from '../src/worktree-guard.mjs';

const temporary = fileURLToPath(new URL('../../../.work/tmp/w1b/', import.meta.url));
const windows = process.platform === 'win32';

async function fixture(t) {
  await mkdir(temporary, { recursive: true });
  const directory = await mkdtemp(path.join(temporary, 'ff-'));
  const target = path.join(directory, 'repo');
  const traceFile = path.join(directory, 'git.trace');
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(directory, 'gitconfig'), GIT_TRACE2_EVENT: traceFile };
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, maxRetries: 4, retryDelay: 70 });
  });
  const run = async (cwd, ...args) => (await git(cwd, args)).stdout;
  const put = (cwd, name, contents) => writeFile(path.join(cwd, name), contents);
  const read = (cwd, name) => readFile(path.join(cwd, name), 'utf8');
  await mkdir(target);
  await run(target, 'init', '-q');
  await run(target, 'config', 'user.name', 'Worktree Fixture');
  await run(target, 'config', 'user.email', 'worktree@example.invalid');
  await run(target, 'config', 'core.autocrlf', 'false');
  await put(target, '.gitignore', '.work/\n*.ignored\n');
  await put(target, 'member.txt', 'base\n');
  await put(target, 'target.txt', 'base\n');
  await run(target, 'add', '.');
  await run(target, 'commit', '-qm', 'base');
  let record = { ...await createWorktree(target, 'worker'), name: 'worker' };
  const source = record.worktreePath;
  const base = await commitSha(target, 'HEAD');
  const commit = async (cwd, name, contents) => {
    await put(cwd, name, contents);
    await run(cwd, 'add', '--', name);
    await run(cwd, 'commit', '-qm', 'change ' + name);
    return commitSha(cwd, 'HEAD');
  };
  const merge = overrides => mergeScopedWorktree({ record, target,
    recheck: () => true,
    journal: worktreeMerge => { record = { ...record, worktreeMerge }; },
    atomicClose: () => true,
    ...overrides });
  const targetCommands = async () => (await readFile(traceFile, 'utf8')).trim().split(/\r?\n/)
    .map(line => JSON.parse(line)).filter(row => row.event === 'start' && row.argv[1] === '-C' && path.resolve(row.argv[2]) === target)
    .map(({ argv }) => {
      let offset = 3;
      while (argv[offset] === '-c') offset += 2;
      return argv.slice(offset);
    });
  return { target, source, base, commit, put, read, run, merge, targetCommands };
}

test('fast-forward updates HEAD and uses only tracked status in the destination', { skip: !windows }, async t => {
  const f = await fixture(t);
  // The member can commit LF while a target checkout requires CRLF.
  await f.commit(f.source, '.gitattributes', 'new.txt text eol=crlf\n');
  const head = await f.commit(f.source, 'new.txt', 'member\n');
  await f.put(f.target, 'outside.txt', 'target untracked\n');
  await f.put(f.target, 'outside.ignored', 'target ignored\n');
  await f.run(f.target, 'update-index', '--refresh');
  const result = await f.merge();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.mergedFiles, ['.gitattributes', 'new.txt']);
  assert.equal(await commitSha(f.target, 'HEAD'), head);
  assert.equal(await f.read(f.target, 'new.txt'), 'member\r\n');
  assert.equal(await f.read(f.target, 'outside.txt'), 'target untracked\n');
  assert.equal(await f.read(f.target, 'outside.ignored'), 'target ignored\n');
  assert.equal(await registered(f.target, f.source), false);
  const commands = await f.targetCommands();
  assert.equal(commands.filter(([command]) => command === 'merge').length, 1);
  assert.ok(commands.some(args => args[0] === 'merge' && args.includes('--ff-only') && args.at(-1) === head));
  assert.ok(commands.filter(([command]) => command === 'status').every(args => args.includes('--untracked-files=no')));
  assert.ok(commands.every(args => args[0] !== 'apply' && !args.includes('--others') && !args.includes('--ignored=matching')));
});

for (const name of ['conflict.txt', 'conflict.ignored']) {
  test(`fast-forward respects destination collision at ${name}`, async t => {
    const f = await fixture(t);
    if (name.endsWith('.ignored')) {
      await f.put(f.source, name, 'member\n');
      await f.run(f.source, 'add', '-f', '--', name);
      await f.run(f.source, 'commit', '-qm', 'add ignored path');
    } else {
      await f.commit(f.source, name, 'member\n');
    }
    await f.put(f.target, name, 'keep destination\n');
    await assert.rejects(f.merge(), { code: 'worktree-merge-conflict', conflictingFiles: [name] });
    assert.equal(await f.read(f.target, name), 'keep destination\n');
    assert.equal(await f.read(f.source, name), 'member\n');
    assert.equal(await commitSha(f.target, 'HEAD'), f.base);
    assert.ok((await f.targetCommands()).every(([command]) => command !== 'merge'));
  });
}

for (const condition of ['dirty target', 'dirty member', 'divergent target', 'untracked member file']) {
  test(`patch fallback preserves ${condition}`, { skip: !windows }, async t => {
    const f = await fixture(t);
    await f.commit(f.source, 'member.txt', 'committed\n');
    if (condition === 'dirty target') await f.put(f.target, 'target.txt', 'local target\n');
    if (condition === 'dirty member') await f.put(f.source, 'member.txt', 'local member\n');
    if (condition === 'divergent target') await f.commit(f.target, 'target.txt', 'target commit\n');
    if (condition === 'untracked member file') await f.put(f.source, 'member-added.txt', 'untracked member\n');
    const head = await commitSha(f.target, 'HEAD');
    const result = await f.merge();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await commitSha(f.target, 'HEAD'), head);
    assert.equal(await f.run(f.target, 'show', ':member.txt'), condition === 'dirty member' ? 'local member\n' : 'committed\n');
    if (condition === 'dirty target') assert.equal(await f.read(f.target, 'target.txt'), 'local target\n');
    if (condition === 'untracked member file') assert.equal(await f.run(f.target, 'show', ':member-added.txt'), 'untracked member\n');
    const commands = await f.targetCommands();
    assert.ok(commands.some(([command]) => command === 'apply'));
    assert.ok(commands.every(([command]) => command !== 'merge'));
  });
}

test('patch fallback supports an unborn target HEAD', { skip: !windows }, async t => {
  const f = await fixture(t);
  await f.commit(f.source, 'new.txt', 'member\n');
  await f.run(f.target, 'symbolic-ref', 'HEAD', 'refs/heads/unborn');
  const result = await f.merge();
  assert.equal(result.ok, true, JSON.stringify(result));
  await assert.rejects(commitSha(f.target, 'HEAD'));
  assert.equal(await f.run(f.target, 'show', ':new.txt'), 'member\n');
  assert.ok((await f.targetCommands()).every(([command]) => command !== 'merge'));
});

test('fast-forward requires a successful journal CAS before writing Git state', async t => {
  const f = await fixture(t);
  await f.commit(f.source, 'member.txt', 'member\n');
  const result = await f.merge({ journal: phase => {
    assert.equal(phase.stage, 'applying');
    return false;
  } });
  assert.equal(result.error?.code, 'worktree-binding-changed', JSON.stringify(result));
  assert.equal(await commitSha(f.target, 'HEAD'), f.base);
  assert.equal(await f.run(f.target, 'show', ':member.txt'), 'base\n');
  assert.equal(await registered(f.target, f.source), true);
  assert.ok((await f.targetCommands()).every(([command]) => command !== 'merge'));
});

test('fast-forward recovery verifies HEAD and never replays the merge', { skip: !windows }, async t => {
  const f = await fixture(t);
  const head = await f.commit(f.source, 'member.txt', 'member\n');
  const interrupted = await f.merge({ checkpoint: point => {
    if (point === 'after-apply') throw new Error('Interrupted after Git returned');
  } });
  assert.equal(interrupted.stage, 'applying');
  assert.equal(await commitSha(f.target, 'HEAD'), head);
  await f.run(f.target, 'update-ref', 'HEAD', f.base, head);
  const changed = await f.merge();
  assert.equal(changed.error?.code, 'worktree-apply-unknown', JSON.stringify(changed));
  assert.equal(await registered(f.target, f.source), true);
  await f.run(f.target, 'update-ref', 'HEAD', head, f.base);
  await f.run(f.target, 'reset', f.base, '--', 'member.txt');
  const changedIndex = await f.merge();
  assert.equal(changedIndex.error?.code, 'worktree-apply-unknown', JSON.stringify(changedIndex));
  assert.equal(await registered(f.target, f.source), true);
  await f.run(f.target, 'reset', head, '--', 'member.txt');
  const resumed = await f.merge();
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal((await f.targetCommands()).filter(([command]) => command === 'merge').length, 1);
});

test('fast-forward retains a member worktree with an unowned ignored file', async t => {
  const f = await fixture(t);
  const head = await f.commit(f.source, 'member.txt', 'member\n');
  await f.put(f.source, 'valuable.ignored', 'keep member\n');
  const result = await f.merge();
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(result.worktreeRemoved, false);
  assert.equal(result.error?.code, 'worktree-retained');
  assert.equal(await commitSha(f.target, 'HEAD'), head);
  assert.equal(await f.read(f.source, 'valuable.ignored'), 'keep member\n');
});
