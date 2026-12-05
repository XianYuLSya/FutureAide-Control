import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { batchKick } from '../src/batch-kick.mjs';
import { commonDir } from '../src/worktree-guard.mjs';

const exec = promisify(execFile);
const git = (cwd, ...args) => exec('git', args, { cwd, windowsHide: true, timeout: 5000 });
const failure = (code, message = code) => Object.assign(new Error(message), { code });
const ok = (name, agentId, keepChildren, removedNames, promotedChildren = []) => ({
  action: 'kick', ok: true, name, agentId, keepChildren, promotedChildren, removedNames,
});
const errorResult = (error, name) => ({ action: 'kick', ok: false, name, error: { code: error.code, message: error.message } });
const options = { timeout: 15000 };

async function fixture(t, { keepChildren = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'bk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roster = new Map();
  const receipts = new Map();
  const events = [];
  const resolved = [];
  const active = new Set();
  let maxActive = 0;

  async function repo(label) {
    const cwd = path.join(root, label);
    await mkdir(cwd);
    await git(cwd, 'init', '--quiet');
    return cwd;
  }

  async function link(cwd, label) {
    await git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture');
    const checkout = path.join(root, label);
    await git(cwd, 'worktree', 'add', '--quiet', '--detach', checkout);
    return checkout;
  }

  function add(agentId, workspace, { name = agentId, parent = null, ownerId = 'owner', ...details } = {}) {
    const record = { agentId, workspace, name, parent, ownerId, ...details };
    roster.set(agentId, record);
    return record;
  }

  function affected(record) {
    const children = [...roster.values()].filter(member => member.parent === record.agentId);
    return [record, ...children.flatMap(affected)];
  }

  async function snapshot(members) {
    const directories = await Promise.all(members.map(async member => {
      try { return await commonDir(member.workspace); }
      catch { return null; }
    }));
    return {
      members: members.map(member => member.agentId),
      commonDirs: directories.filter(Boolean),
      verified: directories.every(Boolean),
    };
  }

  function original(identity) {
    const record = roster.get(identity.agentId);
    if (!record || record.ownerId !== identity.ownerId) throw failure('round-finished');
    return record;
  }

  async function kick(names, hooks = {}) {
    return batchKick(names, {
      resolve(name) {
        resolved.push(name);
        const record = name.startsWith('id:') ? roster.get(name.slice(3))
          : [...roster.values()].find(member => member.name === name);
        if (!record) throw failure('agent-not-found');
        hooks.onResolve?.(record);
        return record;
      },
      inspect(identity) {
        if (receipts.has(identity.agentId)) return { result: receipts.get(identity.agentId) };
        return snapshot(affected(original(identity)));
      },
      async execute(identity, { check, name, index }) {
        const record = original(identity);
        await hooks.beforeCheck?.(record, { name, index });
        const members = affected(original(identity));
        await check(await snapshot(members));
        active.add(record.agentId);
        maxActive = Math.max(maxActive, active.size);
        events.push(`start:${record.agentId}`);
        try {
          await hooks.atStart?.(record, new Set(active));
          await setImmediate();
          const direct = members.filter(member => member.parent === record.agentId);
          const removed = keepChildren ? [record] : [...members.slice(1).reverse(), record];
          if (keepChildren) {
            for (const child of direct) child.parent = record.parent;
            for (const survivor of members.slice(1)) survivor.ownerId = record.ownerId;
          }
          for (const member of removed) {
            await hooks.remove?.(member);
            roster.delete(member.agentId);
            if (member !== record) receipts.set(member.agentId, ok(member.name, member.agentId, false, [member.name]));
          }
          const result = {
            ...ok(record.name, record.agentId, keepChildren, removed.map(member => member.name), direct.map(child => child.name)),
            ...(keepChildren ? { newParentAgentId: record.parent } : { promotedChildren: [] }),
          };
          receipts.set(record.agentId, result);
          return result;
        } finally {
          events.push(`end:${record.agentId}`);
          active.delete(record.agentId);
          hooks.afterExit?.(record);
        }
      },
      onError: errorResult,
    });
  }

  return { root, roster, events, resolved, repo, link, add, kick, max: () => maxActive };
}

test('H3-02 a parallel peer waits until the head is durably admitted', options, async () => {
  const events = [];
  const admissionError = failure('agent-busy');
  const resources = id => ({ members: [id], commonDirs: ['repo-' + id], verified: true });
  const result = await batchKick(['head', 'peer'], {
    resolve: name => ({ agentId: name }),
    inspect: identity => resources(identity.agentId),
    async execute(identity, { check }) {
      await check(resources(identity.agentId), () => {
        events.push('admit:' + identity.agentId);
        if (identity.agentId === 'head') throw admissionError;
      });
      events.push('start:' + identity.agentId);
      return { ok: true };
    },
    onError: errorResult,
  });
  assert.deepEqual(events, ['admit:head', 'admit:peer', 'start:peer']);
  assert.deepEqual(result.items, [errorResult(admissionError, 'head'), { ok: true }]);
});

test('H3-02 a changed topology is replanned even when the member and repository sets match', options, async () => {
  const events = [];
  let topology = 'initial';
  const resources = id => ({ members: [id], commonDirs: ['repo-' + id], verified: true,
    topology: id === 'head' ? topology : 'peer' });
  const result = await batchKick(['head', 'peer'], {
    resolve: name => ({ agentId: name }),
    inspect: identity => resources(identity.agentId),
    async execute(identity, { check }) {
      const id = identity.agentId;
      events.push('check:' + id);
      if (id === 'head') topology = 'updated';
      await check(resources(id));
      events.push('start:' + id);
      return { ok: true };
    },
    onError: errorResult,
  });
  assert.deepEqual(events, ['check:head', 'check:head', 'start:head', 'check:peer', 'start:peer']);
  assert.deepEqual(result.items, [{ ok: true }, { ok: true }]);
});

for (const keepChildren of [false, true]) {
  test(`an unlisted child in a shared Git repository keeps [p,d] FIFO (keep children: ${keepChildren})`, options, async t => {
    const f = await fixture(t, { keepChildren });
    const [a, b, fRepo] = await Promise.all([f.repo('a'), f.repo('b'), f.repo('f')]);
    const checkout = await f.link(b, 'linked');
    f.add('p', a);
    f.add('c', checkout, { parent: 'p', ownerId: 'previous' });
    // The grandchild tests owner transfer across the full surviving branch.
    f.add('g', fRepo, { parent: 'c', ownerId: 'previous' });
    f.add('d', b);
    const { items } = await f.kick(['p', 'd']);
    assert.deepEqual(items.map(item => item.agentId), ['p', 'd']);
    assert.deepEqual(f.events, ['start:p', 'end:p', 'start:d', 'end:d']);
    assert.equal(f.max(), 1);
    if (keepChildren) {
      assert.deepEqual(items[0], { ...ok('p', 'p', true, ['p'], ['c']), newParentAgentId: null });
      assert.equal(f.roster.get('c').parent, null);
      assert.equal(f.roster.get('g').ownerId, 'owner');
    } else {
      assert.deepEqual(items[0], ok('p', 'p', false, ['g', 'c', 'p']));
      assert.equal(f.roster.size, 0);
    }
  });

  test(`a listed parent and child never overlap (keep children: ${keepChildren})`, options, async t => {
    const f = await fixture(t, { keepChildren });
    const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
    f.add('p', a);
    f.add('c', b, { parent: 'p' });
    const { items } = await f.kick(['p', 'c']);
    assert.deepEqual(items.map(item => [item.agentId, item.ok]), [['p', true], ['c', true]]);
    const expected = keepChildren ? ['start:p', 'end:p', 'start:c', 'end:c'] : ['start:p', 'end:p'];
    assert.deepEqual(f.events, expected);
  });
}

test('a child listed before its parent exits first', options, async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
  f.add('p', a);
  f.add('c', b, { parent: 'p' });
  const { items } = await f.kick(['c', 'p', 'id:c']);
  assert.deepEqual(items, [ok('c', 'c', false, ['c']), ok('p', 'p', false, ['p']), ok('c', 'c', false, ['c'])]);
  assert.deepEqual(f.events, ['start:c', 'end:c', 'start:p', 'end:p']);
});

test('moving the unrelated member to a disjoint repo reaches two active exits and never three', options, async t => {
  const f = await fixture(t);
  const [a, b, d, e] = await Promise.all([f.repo('a'), f.repo('b'), f.repo('d'), f.repo('e')]);
  f.add('p', a);
  f.add('c', b, { parent: 'p' });
  f.add('d', d);
  f.add('e', e);
  const paired = Promise.withResolvers();
  const { items } = await f.kick(['p', 'd', 'e'], {
    async atStart(record, active) {
      if (active.size === 2) {
        assert.deepEqual(active, new Set(['p', 'd']));
        paired.resolve();
      }
      if (record.agentId !== 'e') await paired.promise;
    },
  });
  assert.equal(f.max(), 2);
  assert.deepEqual(items.map(item => item.agentId), ['p', 'd', 'e']);
  assert.ok(f.events.indexOf('start:e') > f.events.indexOf('end:p'));
  assert.ok(f.events.indexOf('start:e') > f.events.indexOf('end:d'));
});

test('an earlier pending dependency prevents overtaking through a chain of repositories', options, async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
  f.add('a', a);
  f.add('middle', a);
  f.add('child', b, { parent: 'middle' });
  f.add('b', b);
  await f.kick(['a', 'middle', 'b']);
  assert.deepEqual(f.events, ['start:a', 'end:a', 'start:middle', 'end:middle', 'start:b', 'end:b']);
});

test('an unverifiable descendant repo keeps the whole item serial', options, async t => {
  const f = await fixture(t, { keepChildren: true });
  const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
  f.add('p', a);
  f.add('c', path.join(f.root, 'absent'), { parent: 'p' });
  f.add('d', b);
  await f.kick(['p', 'd']);
  assert.deepEqual(f.events, ['start:p', 'end:p', 'start:d', 'end:d']);
  assert.equal(f.max(), 1);
});

test('preflight detects a descendant added in the planned peer’s repo before either item writes', options, async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
  f.add('p', a);
  f.add('d', b);
  const attempts = [];
  let added = false;
  const { items } = await f.kick(['p', 'd'], {
    beforeCheck(record) {
      attempts.push(record.agentId);
      if (record.agentId === 'p' && !added) {
        assert.deepEqual(f.events, []);
        f.add('unlisted', b, { parent: 'p' });
        added = true;
      }
    },
  });
  assert.ok(added);
  assert.deepEqual(attempts, ['p', 'p', 'd']);
  assert.deepEqual(items.map(item => item.removedNames), [['unlisted', 'p'], ['d']]);
  assert.deepEqual(f.events, ['start:p', 'end:p', 'start:d', 'end:d']);
  assert.deepEqual(f.resolved, ['p', 'd']);
});

test('a peer that moves onto the active repo can wait for that lock and then retry in order', options, async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
  f.add('p', a);
  f.add('d', b);
  const peerWaiting = Promise.withResolvers();
  const released = Promise.withResolvers();
  let attempts = 0;
  const { items } = await f.kick(['p', 'd'], {
    async beforeCheck(record) {
      if (record.agentId !== 'd') return;
      if (++attempts === 1) {
        record.workspace = a;
        peerWaiting.resolve();
        await released.promise;
      }
    },
    async atStart({ agentId }) {
      if (agentId === 'p') await peerWaiting.promise;
    },
    afterExit({ agentId }) {
      if (agentId === 'p') released.resolve();
    },
  });
  assert.deepEqual(items.map(item => item.ok), [true, true]);
  assert.equal(attempts, 2);
  assert.deepEqual(f.events, ['start:p', 'end:p', 'start:d', 'end:d']);
});

test('a pending earlier item that gains a shared repository reshapes the other dependency', options, async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.repo('a'), f.repo('b')]);
  f.add('a', a);
  f.add('pending', a);
  f.add('b', b);
  let added = false;
  await f.kick(['a', 'pending', 'b'], {
    beforeCheck(record) {
      if (record.agentId === 'a' && !added) {
        f.add('unlisted', b, { parent: 'pending' });
        added = true;
      }
    },
  });
  assert.deepEqual(f.events, ['start:a', 'end:a', 'start:pending', 'end:pending', 'start:b', 'end:b']);
});

test('rename and reuse preserve frozen identity and aliases, and report an owner change per item', options, async t => {
  const f = await fixture(t);
  const a = await f.repo('a');
  f.add('first', a);
  f.add('original', a, { name: 'label' });
  f.add('other', a);
  const sentinel = path.join(f.root, 'replacement.txt');
  const { items } = await f.kick(['first', 'label', 'id:original', 'other'], {
    async atStart({ agentId }) {
      if (agentId !== 'first') return;
      f.roster.get('original').name = 'renamed';
      f.roster.get('other').ownerId = 'outside';
      f.add('replacement', a, { name: 'label' });
      await writeFile(sentinel, 'preserved');
    },
    async remove(member) {
      if (member.agentId === 'replacement') await rm(sentinel);
    },
  });
  assert.deepEqual(items, [
    ok('first', 'first', false, ['first']),
    ok('renamed', 'original', false, ['renamed']),
    ok('renamed', 'original', false, ['renamed']),
    errorResult(failure('round-finished'), 'other'),
  ]);
  assert.deepEqual(f.resolved, ['first', 'label', 'id:original', 'other']);
  assert.equal(await readFile(sentinel, 'utf8'), 'preserved');
  assert.deepEqual([...f.roster.keys()], ['other', 'replacement']);
});

test('a same-name replacement survives even when its original member vanished', options, async t => {
  const f = await fixture(t);
  const a = await f.repo('a');
  f.add('first', a);
  f.add('original', a, { name: 'label' });
  const { items } = await f.kick(['first', 'label', 'id:original'], {
    atStart({ agentId }) {
      if (agentId !== 'first') return;
      f.roster.delete('original');
      f.add('replacement', a, { name: 'label' });
    },
  });
  assert.deepEqual(items, [
    ok('first', 'first', false, ['first']),
    errorResult(failure('round-finished'), 'label'),
    errorResult(failure('round-finished'), 'label'),
  ]);
  assert.deepEqual([...f.roster.keys()], ['replacement']);
});

test('repeating the exact selector cannot capture another member while freezing the batch', options, async t => {
  const f = await fixture(t);
  const a = await f.repo('a');
  f.add('original', a, { name: 'label' });
  const { items } = await f.kick(['label', 'label'], {
    onResolve(record) {
      if (record.agentId === 'original') {
        record.name = 'renamed';
        f.add('replacement', a, { name: 'label' });
      }
    },
  });
  const result = ok('renamed', 'original', false, ['renamed']);
  assert.deepEqual(items, [result, result]);
  assert.deepEqual(f.resolved, ['label']);
  assert.deepEqual([...f.roster.keys()], ['replacement']);
});

test('a failed preflight and unknown exit do not block other items; aliases reuse one result', options, async t => {
  const f = await fixture(t);
  const [a, b, c] = await Promise.all([f.repo('a'), f.repo('b'), f.repo('c')]);
  f.add('early', a);
  f.add('fails', b);
  f.add('works', c);
  const { items } = await f.kick(['absent', 'early', 'fails', 'id:fails', 'works'], {
    beforeCheck({ agentId }) {
      if (agentId === 'early') throw failure('worktree-retained');
    },
    atStart({ agentId }) {
      if (agentId === 'fails') throw failure('write-outcome-unknown');
    },
  });
  assert.deepEqual(items, [
    errorResult(failure('agent-not-found'), 'absent'),
    errorResult(failure('worktree-retained'), 'early'),
    errorResult(failure('write-outcome-unknown'), 'fails'),
    errorResult(failure('write-outcome-unknown'), 'fails'),
    ok('works', 'works', false, ['works']),
  ]);
  assert.deepEqual(f.events.filter(event => event === 'start:fails'), ['start:fails']);
  assert.ok(f.roster.has('fails'));
});

test('one original callback stops its fake child and removes its linked tree before an overlapping item starts', options, async t => {
  const f = await fixture(t);
  const a = await f.repo('a');
  const linked = await f.link(a, 'linked');
  const sentinel = path.join(a, 'sentinel.txt');
  await writeFile(sentinel, 'preserved');
  f.add('p', linked);
  f.add('d', a);
  const fake = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'],
    { cwd: linked, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(fake, 'close');
  const stop = async () => {
    if (fake.exitCode === null && fake.signalCode === null) fake.kill();
    await exited;
  };
  t.after(stop);
  await once(fake.stdout, 'data');
  const { items } = await f.kick(['p', 'd'], {
    async remove({ agentId }) {
      if (agentId !== 'p') return;
      await stop();
      await git(a, 'worktree', 'remove', linked);
    },
    async atStart({ agentId }) {
      if (agentId !== 'd') return;
      assert.equal(fake.signalCode, 'SIGTERM');
      const { stdout } = await git(a, 'worktree', 'list', '--porcelain');
      assert.equal(stdout.match(/^worktree /gm).length, 1);
    },
  });
  assert.deepEqual(items, [ok('p', 'p', false, ['p']), ok('d', 'd', false, ['d'])]);
  assert.equal(await readFile(sentinel, 'utf8'), 'preserved');
});
