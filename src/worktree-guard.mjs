import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { resolveRunDirectory } from './managed-cli-policy.mjs';
import { readProcessIdentities } from './agy-cli-runner.mjs';
import { isProcessAlive, queryWin32ProcessInfo } from './process-cage.mjs';

const run = promisify(execFile);
export const worktreeError = (code, message, fields) => Object.assign(new Error(message), { code, ...fields });
const windows = process.platform === 'win32';
export const worktreePathKey = value => windows ? path.resolve(value).toLowerCase() : path.resolve(value);
const childPath = (root, file) => {
  const relative = path.relative(worktreePathKey(root), worktreePathKey(file));
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const within = (root, file) => samePath(root, file) || childPath(root, file);

/** Check every directory before following it, including Windows junctions. */
export async function plainDirectoryPath(root, target) {
  if (worktreePathKey(root) !== worktreePathKey(target) && !childPath(root, target)) {
    throw worktreeError('worktree-unverified', 'The directory is outside its owned root.');
  }
  let current = path.resolve(root);
  for (const component of ['.', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    current = path.join(current, component);
    const meta = await lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!meta) return false;
    if (!meta.isDirectory() || meta.isSymbolicLink()
        || worktreePathKey(await realpath(current)) !== worktreePathKey(current)) {
      throw worktreeError('worktree-unverified', 'The directory resolves through a link or is not a plain directory.');
    }
  }
  return true;
}

export function referencesWorktree(record, tree) {
  return [record.worktreePath, record.workspace, record.callerWorkspace, record.worktreeMerge?.path, record.worktreeMerge?.isolation?.tree]
    .some(value => {
      if (typeof value !== 'string') return false;
      if (within(tree, value)) return true;
      try { return within(tree, realpathSync.native(value)); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    });
}

export async function otherProfilesReference(tree, { stateDirectory, rosterPath }) {
  const parent = path.dirname(stateDirectory);
  const root = path.basename(parent) === 'profiles' ? path.dirname(parent) : stateDirectory;
  const profilesDirectory = path.join(root, 'profiles');
  const profiles = await readdir(profilesDirectory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (profiles.some(item => item.isSymbolicLink())) throw worktreeError('worktree-unverified', 'A roster profile resolves through a link.');
  const directories = [root, ...profiles.filter(item => item.isDirectory()).map(item => path.join(profilesDirectory, item.name))];
  for (const directory of directories) {
    const filename = path.join(directory, 'roster.sqlite');
    if (rosterPath && worktreePathKey(filename) === worktreePathKey(rosterPath)) continue;
    const meta = await lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!meta) continue;
    if (!meta.isFile() || meta.isSymbolicLink()) throw worktreeError('worktree-unverified', 'A peer roster is not a regular file.');
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      for (const row of db.prepare('SELECT body FROM agents').iterate()) {
        if (referencesWorktree(JSON.parse(row.body), tree)) return true;
      }
    } finally { db.close(); }
  }
  return false;
}

const repositoryOverrides = new Set([
  'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH',
]);
const longPaths = windows ? ['-c', 'core.longpaths=true'] : [];
export function git(cwd, args, { env = process.env, indexFile, objectDirectory, alternate, input, beforeRemove, ...options } = {}) {
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !repositoryOverrides.has(key.toUpperCase())));
  if (indexFile) childEnv.GIT_INDEX_FILE = indexFile;
  if (objectDirectory) childEnv.GIT_OBJECT_DIRECTORY = objectDirectory;
  if (alternate) childEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = alternate;
  const start = () => {
    const result = run('git', ['-C', cwd, ...longPaths, ...args],
      { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options, env: childEnv });
    if (input !== undefined) {
      result.child.stdin.on('error', () => {}); // Git's exit status carries the failure.
      result.child.stdin.end(input);
    }
    return result;
  };
  // Git for Windows can unregister a tree while leaving a junction behind.
  if (args[0] === 'worktree' && args[1] === 'remove' && args[2] === '--force') {
    return assertPlainDiscardTree(path.resolve(cwd, args.at(-1))).then(async () => {
      await beforeRemove?.();
      return start();
    });
  }
  return start();
}
const gitValue = async (cwd, args) => (await git(cwd, args)).stdout.trim();
export const gitRoot = async cwd => realpath(await gitValue(cwd, ['rev-parse', '--show-toplevel']));
export const commonDir = async cwd => realpath(await gitValue(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
export const commitSha = (cwd, revision) => gitValue(cwd, ['rev-parse', '--verify', '--end-of-options', revision.toLowerCase() === "head" ? "HEAD^{commit}" : revision.toLowerCase() + "^{commit}"]);
export const fullSha = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);

const decode = new TextDecoder('utf-8', { fatal: true });
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(JSON.stringify(value));
const retained = message => worktreeError('worktree-retained', message);
const exists = filename => lstat(filename, { bigint: true }).catch(error => {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
});
const present = meta => [String(meta.dev), String(meta.ino)];
const samePath = (a, b) => worktreePathKey(a) === worktreePathKey(b);
const append = (root, relative) => path.join(root, ...relative.split('/'));

async function assertPlainDiscardTree(tree) {
  const linked = () => worktreeError('worktree-unverified', 'The worktree contains a link or reparse point. Remove the link itself, then retry discard.');
  if (!await plainDirectoryPath(tree, tree)) throw linked();
  await withWorktreeFilesystem(async fs => {
    const visit = async directory => {
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.some(entry => !entry.isDirectory() && !entry.isFile())) throw linked();
      await fs.plain(entries.map(entry => path.join(directory, entry.name)));
      for (const entry of entries) {
        if (entry.isDirectory()) await visit(path.join(directory, entry.name));
      }
    };
    await fs.plain([tree]);
    await visit(tree);
  });
}

export function verifyPath(relative) {
  if (relative.includes('\ufffd') || relative.includes('\\') || (windows && relative.includes(':'))
      || relative.split('/').some(part => !part || part === '.' || part === '..' || (windows && /[. ]$/.test(part)))) {
    throw retained('A source path could not be represented safely.');
  }
  if (relative.split('/').some(part => /^\.env|\.(?:pem|key|pfx|p12|ppk|kdbx|crt|cer|der)$|^(?:id_rsa|id_ed25519)(?:\.|$)|^(?:secrets|credentials|keys)$/i.test(part))) {
    throw retained('A protected credential or certificate path was found.');
  }
  if (relative.toLowerCase().split('/').includes('.git')) throw retained('A nested Git repository was found.');
}

export async function gitRecords(root, args, options) {
  const { stdout } = await git(root, args, { ...options, encoding: 'buffer' });
  const records = decode.decode(stdout).split('\0');
  if (records.pop() !== '') throw retained('Git returned an incomplete pathname record.');
  return records;
}

export async function fileBytes(filename, meta) {
  const info = current => [present(current), String(current.size), String(current.mtimeNs), String(current.mode), String(current.nlink)];
  if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1n || meta.ino === 0n) {
    throw retained('A source file is linked or its identity could not be verified.');
  }
  const expected = digest(info(meta));
  const file = await open(filename, 'r');
  try {
    if (expected !== digest(info(await file.stat({ bigint: true })))) throw retained('A source file was replaced while being opened.');
    const bytes = await file.readFile();
    const live = await exists(filename);
    if (!live || expected !== digest(info(live)) || expected !== digest(info(await file.stat({ bigint: true })))) {
      throw retained('A source file changed while being read.');
    }
    return { bytes, fingerprint: { id: present(meta), size: String(meta.size), mtime: String(meta.mtimeNs),
      mode: Number(meta.mode), sha: hash(bytes) } };
  } finally {
    await file.close();
  }
}

export async function plainFile(filename, fs) {
  const meta = await exists(filename);
  if (!meta) throw retained('A required Git file is missing.');
  await fs?.plain([filename]);
  return fileBytes(filename, meta);
}

// Only an independent, trusted producer can register a runtime artifact. An
// ignore rule and a marker inside the child worktree carry no authority.
export async function captureWorktreeArtifact(root, name, kind) {
  verifyPath(name);
  if (kind !== 'isolatedCache' && !(kind === 'runtime' && /^\.work\//i.test(name))) {
    throw retained('A runtime artifact has no recognized ownership kind.');
  }
  const filename = append(root, name);
  return withWorktreeFilesystem(async fs => {
    if (!await plainDirectoryPath(root, path.dirname(filename))) throw retained('A runtime artifact parent is missing.');
    const { fingerprint } = await plainFile(filename, fs);
    return { kind, fingerprint: { directory: false, ...fingerprint }, ignore: await ignoreProof(root, name, fs) };
  });
}

export const ignoreRules = async (source, paths) => {
  if (!paths.length) return [];
  const args = ['check-ignore', '--stdin', '-z', '-v', '--non-matching'];
  return gitRecords(source, args, { input: paths.join('\0') + '\0' });
};

export async function ignoreProof(source, name, fs) {
  const [metadata, explicit] = await Promise.all([
    git(source, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']).then(({ stdout }) => stdout.trim()),
    git(source, ['config', '--path', '--get', 'core.excludesFile']).then(({ stdout }) => stdout.trim(), error => {
      if (error.code !== 1) throw error;
    }),
  ]);
  const rules = [path.resolve(source, metadata), explicit ? path.resolve(source, explicit)
    : path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'git', 'ignore')];
  for (let parent = path.dirname(append(source, name));; parent = path.dirname(parent)) {
    rules.push(path.join(parent, '.gitignore'));
    if (samePath(parent, source)) break;
  }
  const inputs = [];
  for (const rule of rules) {
    inputs.push(await exists(rule) ? (await plainFile(rule, fs)).fingerprint.sha : null);
  }
  return digest([inputs, await ignoreRules(source, [name])]);
}

const ignoredArtifact = (root, name) => git(root, ['check-ignore', '--quiet', '--', name]).then(() => true, error => {
  if (error.code === 1) return false;
  throw error;
});

// Called by the plugin producer. The file must be new and the open handle must
// still identify the bytes we wrote when the ownership evidence is captured.
async function writeWorktreeArtifact(root, name, kind, contents) {
  verifyPath(name);
  if (!await ignoredArtifact(root, name)) return;
  const components = name.split('/');
  const leaf = components.pop();
  const bytes = Buffer.from(contents);
  let parent = root;
  for (const component of components) {
    parent = path.join(parent, component);
    await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!await plainDirectoryPath(root, parent)) throw retained('A runtime artifact parent is missing.');
  }
  const ignore = await ignoreProof(root, name);
  const filename = path.join(parent, leaf);
  const handle = await open(filename, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    const { fingerprint } = await plainFile(filename);
    if (digest(fingerprint.id) !== digest(present(await handle.stat({ bigint: true }))) || fingerprint.sha !== hash(bytes)
        || ignore !== await ignoreProof(root, name)) throw retained('A managed artifact or its ignore rules changed during production.');
    return { kind, fingerprint: { directory: false, ...fingerprint }, ignore };
  } finally { await handle.close(); }
}

async function recordWorktreeStart(root, base) {
  const records = [
    ['.work/scratch.log', 'runtime', `FutureAide worktree created at ${base}\n`],
    ['.cache/futureaide/worktree-start.json', 'isolatedCache', JSON.stringify({ base }) + '\n'],
  ];
  for (const [name, kind, contents] of records) {
    const proof = await writeWorktreeArtifact(root, name, kind, contents)
      .catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (proof) return [[name, proof]];
  }
}

const readOwner = value => {
  try { return JSON.parse(value); } catch { return undefined; }
};

async function lockProcessStart(pid) {
  if (windows) {
    const fast = await queryWin32ProcessInfo(pid);
    if (fast) return fast.startTime;
    if (!isProcessAlive(pid)) return null;
    return run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '(Get-Process -Id ' + pid + ' -ErrorAction Stop).StartTime.ToFileTimeUtc()'],
    { encoding: 'utf8', timeout: 2000, windowsHide: true }).then(({ stdout }) => {
      const value = stdout.trim();
      return /^\d+$/.test(value) ? value : null;
    }, () => null);
  }
  if (process.platform === 'linux') {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  }
  return run('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 })
    .then(({ stdout }) => stdout.trim() || null, () => null);
}

async function liveCommandFingerprint(pid) {
  const line = (await readProcessIdentities([pid])).get(pid)?.text;
  return line ? createHash('sha256').update(line).digest('hex') : null;
}

async function captureLockOwner() {
  const startedAt = await lockProcessStart(process.pid);
  const commandFingerprint = startedAt
    ? createHash('sha256').update(JSON.stringify([process.execPath, process.execArgv, process.argv])).digest('hex')
    : await liveCommandFingerprint(process.pid);
  return { startedAt, commandFingerprint };
}

let ownProcessIdentity;
const selfIdentity = () => ownProcessIdentity ??= captureLockOwner();

async function recycledLockPid(old, { mtimeMs }) {
  if (old.startedAt) {
    const current = old.pid === process.pid ? (await selfIdentity()).startedAt : await lockProcessStart(old.pid);
    return Boolean(current && current !== old.startedAt);
  }
  if (old.commandFingerprint) {
    const current = await liveCommandFingerprint(old.pid);
    return Boolean(current && current !== old.commandFingerprint);
  }
  if (windows) {
    const { startTime } = await queryWin32ProcessInfo(old.pid) ?? {};
    // The old format has no process identity. A process born after the lock
    // file was published cannot have written it.
    return Boolean(startTime && Number((BigInt(startTime) - 116444736000000000n) / 10000n) > mtimeMs + 1000);
  }
  return false;
}

async function reclaimWorktreeLock(lock) {
  const meta = lstatSync(lock, { throwIfNoEntry: false });
  if (!meta) return true;
  if (!meta.isFile() || meta.isSymbolicLink()) return false;
  const contents = readFileSync(lock, 'utf8');
  const old = readOwner(contents);
  if (Number.isSafeInteger(old?.pid) && old.pid > 0 && old.nonce) {
    let alive = true;
    try { process.kill(old.pid, 0); }
    catch (error) { if (error.code !== 'ESRCH') return false; alive = false; }
    if (alive && !await recycledLockPid(old, meta)) return false;
  } else if (Date.now() - meta.mtimeMs < 1000) {
    // A previous version may still be in the middle of publishing its owner.
    return false;
  }
  // SQLite releases this short reclamation transaction even if its process dies.
  const guard = new DatabaseSync(lock + '.sqlite');
  try {
    guard.exec('BEGIN IMMEDIATE');
    const live = lstatSync(lock, { throwIfNoEntry: false });
    if (!live?.isFile() || live.isSymbolicLink() || live.ino !== meta.ino || live.mtimeMs !== meta.mtimeMs
        || readFileSync(lock, 'utf8') !== contents) return false;
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(old?.nonce ?? '')) {
      const pending = path.join(path.dirname(lock), 'fa-' + old.nonce);
      const published = lstatSync(pending, { throwIfNoEntry: false });
      if (published?.isFile() && !published.isSymbolicLink() && published.dev === live.dev && published.ino === live.ino) {
        unlinkSync(pending);
      }
    }
    unlinkSync(lock);
    return true;
  } catch (error) {
    if (error.errcode === 5 || error.code === 'ENOENT') return false;
    throw error;
  } finally { guard.close(); }
}

const worktreeQueue = new Map();
const WORKTREE_HEARTBEAT_MS = 1000;
const WORKTREE_STALE_MS = 5000;
const MAX_WORKTREE_WAIT_MS = 60000;
const worktreeBusy = () => worktreeError('worktree-busy', 'Another operation holds the repository worktree lock.');

async function queueWorktreeOperation(directory, fn, signal, deadline) {
  signal?.throwIfAborted();
  const key = worktreePathKey(directory);
  const previous = worktreeQueue.get(key) ?? Promise.resolve();
  const { promise: finished, resolve } = Promise.withResolvers();
  const tail = previous.then(() => finished);
  worktreeQueue.set(key, tail);
  const { promise: aborted, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  const timer = deadline === undefined ? undefined
    : setTimeout(() => reject(worktreeBusy()), Math.max(0, deadline - performance.now()));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await Promise.race([previous, aborted]);
    signal?.throwIfAborted();
    if (deadline !== undefined && performance.now() >= deadline) throw worktreeBusy();
    clearTimeout(timer);
    return await fn();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    resolve();
    void tail.then(() => { if (worktreeQueue.get(key) === tail) worktreeQueue.delete(key); });
  }
}

export async function enqueueRepoWorktreeOp(repoRoot, fn, signal) {
  return queueWorktreeOperation(await commonDir(repoRoot), fn, signal);
}

function activeWorktreeLock(lock) {
  const meta = lstatSync(lock, { throwIfNoEntry: false });
  if (!meta) return null;
  if (!meta.isFile() || meta.isSymbolicLink() || Date.now() - meta.mtimeMs > WORKTREE_STALE_MS) return false;
  const owner = readOwner(readFileSync(lock, 'utf8'));
  return ['create', 'merge', 'remove'].includes(owner?.operation)
    && Number.isSafeInteger(owner.pid) && owner.pid > 0 && Boolean(owner.nonce);
}

async function takeWorktreeLock(directory, fn, { waitMs, maxDeadline, operation, signal }) {
  signal?.throwIfAborted();
  const lock = path.join(directory, 'futureaide-worktree.lock');
  const nonce = randomUUID();
  const pending = path.join(directory, 'fa-' + nonce);
  const identity = await selfIdentity();
  let deadline = Math.min(performance.now() + waitMs, maxDeadline);
  let acquired = false;
  let heartbeat;
  let touching = Promise.resolve();
  await writeFile(pending, JSON.stringify({ pid: process.pid, nonce, ...identity, ...(operation ? { operation } : {}) }),
    { flag: 'wx', mode: 0o600 });
  try {
    while (!acquired) {
      signal?.throwIfAborted();
      if (waitMs > 0 && performance.now() >= maxDeadline) throw worktreeBusy();
      try {
        // A hard link publishes the complete record without replacing another owner.
        await link(pending, lock);
        acquired = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (await reclaimWorktreeLock(lock).catch(error => {
          if (error.code === 'ENOENT') return true;
          throw error;
        })) continue;
        let active = false;
        if (waitMs > 0) {
          try { active = activeWorktreeLock(lock); }
          catch (error) {
            if (error.code !== 'ENOENT') throw error;
            continue;
          }
          if (active === null) continue; // The holder released between the checks.
        }
        if (active) deadline = Math.min(performance.now() + waitMs, maxDeadline);
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw worktreeBusy();
        await delay(Math.min(35, remaining), undefined, { signal });
      }
    }
    signal?.throwIfAborted();
    heartbeat = setInterval(() => {
      const now = new Date();
      touching = utimes(pending, now, now).catch(() => {});
    }, WORKTREE_HEARTBEAT_MS);
    heartbeat.unref();
    return await fn(directory);
  } finally {
    clearInterval(heartbeat);
    await touching;
    try {
      if (acquired && readOwner(await readFile(lock, 'utf8').catch(() => ''))?.nonce === nonce) await rm(lock, { force: true });
    } finally { await rm(pending, { force: true }); }
  }
}

export async function withWorktreeLock(cwd, fn, { waitMs = 4000, operation = 'remove', signal } = {}) {
  const maxDeadline = performance.now() + Math.max(waitMs, MAX_WORKTREE_WAIT_MS);
  const directory = await commonDir(cwd);
  const acquire = () => takeWorktreeLock(directory, fn, { waitMs, maxDeadline, operation, signal });
  return waitMs > 0 ? queueWorktreeOperation(directory, acquire, signal, maxDeadline) : acquire();
}

async function checkoutLocations(root) {
  const locations = await gitValue(root, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']);
  const [admin, common] = locations.split(/\r?\n/);
  return { admin: path.resolve(admin), common: path.resolve(common) };
}

async function checkoutInfo(root) {
  const locations = await checkoutLocations(root);
  const [admin, common] = await Promise.all([locations.admin, locations.common].map(location => realpath(location)));
  if (!samePath(admin, locations.admin) || !samePath(common, locations.common)) {
    throw worktreeError('worktree-unverified', 'The Git management directory resolves through a link. Select a plain Git checkout.');
  }
  const id = async directory => {
    const meta = await lstat(directory, { bigint: true });
    return [String(meta.dev), String(meta.ino)];
  };
  return { root, admin, common, ids: await Promise.all([root, admin, common].map(id)) };
}

async function linkedRegistration({ root, admin, common }) {
  if (!samePath(path.dirname(admin), path.join(common, 'worktrees')) || !await plainDirectoryPath(common, admin)) return false;
  const pointer = path.join(root, '.git');
  const backlink = path.join(admin, 'gitdir');
  if (!(await exists(pointer))?.isFile() || !(await exists(backlink))?.isFile()) return false;
  const back = (await readFile(backlink, 'utf8')).replace(/\r?\n$/, '');
  return Boolean(back && !/[\r\n]/.test(back) && samePath(path.resolve(admin, back), pointer));
}

async function registeredParentAnchor({ root, common }, parent) {
  const parentTree = parent?.worktreePath ? parent
    : parent?.workspaceAnchor && childPath(path.join(parent.workspaceAnchor, '.work', 'worktrees'), root)
      && samePath(await gitRoot(parent.workspace), root)
      ? { repoRoot: parent.workspaceAnchor, worktreePath: root } : undefined;
  if (parentTree && samePath(parentTree.worktreePath, root)) {
    const identity = await worktreeIdentity(parentTree);
    if (!identity.missing && samePath(await commonDir(identity.root), common)) return identity.root;
  }
}

async function registeredLinkedAnchor(checkout, authority) {
  const { root, common } = checkout;
  if (!await linkedRegistration(checkout)) return;
  const [primary, ...linked] = await worktreePaths(root);
  // A direct caller in the linked checkout can use its Git administrative root.
  // A caller selecting another checkout must already have authority over both paths.
  if (!primary || !linked.some(tree => samePath(root, tree)) || !samePath(path.join(primary, '.git'), common)
      || (!samePath(authority, root) && !within(authority, primary))
      || !await plainDirectoryPath(primary, common) || !samePath(await gitRoot(primary), primary)) return;
  return path.resolve(primary);
}

export async function inheritedWorktreeAnchor(workspace, parent, directory) {
  if (!directory && !parent) return;
  const root = await gitRoot(workspace).catch(() => undefined);
  if (!root) return;
  const checkout = await checkoutInfo(root);
  const parentRoot = parent && await gitRoot(parent.workspace).catch(() => undefined);
  if (parentRoot && samePath(root, parentRoot)) {
    const anchor = await registeredParentAnchor(checkout, parent);
    if (anchor) return anchor;
  }
  const authority = directory?.root ?? root;
  if (within(authority, root)) return registeredLinkedAnchor(checkout, authority);
}

async function explicitCheckout(root, directory, parent) {
  if (!within(directory.root, root)) {
    throw worktreeError('permission-denied', 'The selected Git checkout is outside the direct caller workspace. Run from its root or ask the parent to dispatch from an authorized checkout.');
  }
  const checkout = await checkoutInfo(root);
  if (within(root, checkout.admin) && within(root, checkout.common)) return { ...checkout, anchor: root };
  const anchor = await registeredParentAnchor(checkout, parent) ?? await registeredLinkedAnchor(checkout, directory.root);
  if (anchor) return { ...checkout, anchor };
  throw worktreeError('worktree-unverified', 'The linked checkout has no verified registration under the authorized Git repository. Run git worktree list from the primary checkout, then select a registered checkout within the caller workspace or dispatch from its root.');
}

export async function preflightWorktree(cwd, baseSha, { workspaceAnchor, directory, parent } = {}) {
  const root = await gitRoot(cwd).catch(error => {
    if (!directory) throw error;
    throw worktreeError('invalid-workspace', 'The requested workdir is not in an available Git checkout.');
  });
  const callerWorkspace = directory?.source ?? await realpath(cwd);
  if (parent?.worktreePath || parent?.workdirBinding) {
    const authority = directory ?? resolveRunDirectory(parent.workspace, '.');
    if (!samePath(authority.root, parent.workspace)
        || (!parent.worktreePath && JSON.stringify(authority.rootId) !== JSON.stringify(parent.workdirBinding.sourceId))) {
      throw worktreeError('worktree-binding-changed', 'The direct caller workspace changed. Restore its original checkout or ask the parent to dispatch from the new workspace.');
    }
  }
  if (!within(root, callerWorkspace)) {
    throw worktreeError('invalid-workspace', 'The caller workspace resolves outside the repository.');
  }
  const checkout = directory && await explicitCheckout(root, directory, parent);
  const anchor = checkout?.anchor ?? (workspaceAnchor ? await gitRoot(workspaceAnchor) : root);
  if (!checkout) {
    const live = { root, ...await checkoutLocations(root) };
    const standalone = samePath(anchor, root) && samePath(live.admin, live.common);
    if (!standalone && (!samePath(await commonDir(anchor), live.common) || !await registered(anchor, root) || !await linkedRegistration(live))) {
      throw worktreeError('worktree-unverified', 'The direct parent checkout has no verified registration. Run git worktree list from the primary checkout and dispatch from the registered parent workspace.');
    }
  }
  let base;
  try { base = await commitSha(root, baseSha ?? 'HEAD'); }
  catch { throw worktreeError('invalid-base-sha', 'The requested worktree base is unavailable.'); }
  if (baseSha && base.toLowerCase() !== baseSha.toLowerCase()) {
    throw worktreeError('invalid-base-sha', 'The worktree base must identify a commit directly.');
  }
  let subdir = path.relative(root, callerWorkspace).split(path.sep).join('/');
  if (subdir) {
    const { stdout } = await git(root, ['ls-tree', '-d', '-r', '-z', '--name-only', base]);
    const matches = stdout.split('\0').filter(Boolean).filter(candidate =>
      windows ? candidate.toLowerCase() === subdir.toLowerCase() : candidate === subdir);
    if (matches.length !== 1) throw worktreeError('invalid-workspace', 'The caller directory is unavailable at the requested base.');
    [subdir] = matches;
  }
  await plainDirectoryPath(anchor, path.join(anchor, '.work', 'worktrees'));
  return { callerWorkspace, anchor, base, subdir, checkout };
}

export async function verifyRunDirectory(binding, authority, parent) {
  const changed = () => worktreeError('worktree-binding-changed', 'The original workdir or Git checkout binding changed. Restore the original directory and registration, or dispatch with a new name from an authorized checkout.');
  if (!path.isAbsolute(authority ?? '') || !samePath(authority, binding.authority)
      || (parent?.agentId ?? null) !== binding.parentAgentId) throw changed();
  try {
    const directory = resolveRunDirectory(binding.authority, binding.requested);
    const { checkout, base, subdir, parentAgentId, ...saved } = binding;
    if (JSON.stringify(directory) !== JSON.stringify(saved)) throw changed();
    if (checkout) {
      const live = await preflightWorktree(directory.source, base, { directory, parent });
      if (JSON.stringify(live.checkout) !== JSON.stringify(checkout) || live.subdir !== subdir) throw changed();
      return live;
    }
  } catch { throw changed(); }
}

export async function createWorktree(cwd, leaf, baseSha, options = {}) {
  const binding = options.directory;
  const expectedAnchor = binding?.checkout.anchor ?? await gitRoot(options.workspaceAnchor ?? cwd);
  return withWorktreeLock(expectedAnchor, async lockedDirectory => {
    const { anchor, callerWorkspace, base, subdir } = binding
      ? await verifyRunDirectory(binding, binding.authority, options.parent) : await preflightWorktree(cwd, baseSha, options);
    if (!samePath(anchor, expectedAnchor) || !samePath(await commonDir(anchor), lockedDirectory)) {
      throw worktreeError('worktree-binding-changed', 'The selected checkout changed before worktree creation.');
    }
    const directory = path.join(anchor, '.work', 'worktrees');
    await mkdir(directory, { recursive: true });
    await plainDirectoryPath(anchor, directory);
    const worktreePath = path.join(directory, leaf);
    if (await exists(worktreePath) || await registered(anchor, worktreePath)) {
      throw worktreeError('worktree-exists', 'The new worktree path is already occupied.');
    }
    options.signal?.throwIfAborted();
    let worktreeRegistration;
    try {
      await git(anchor, ['worktree', 'add', '--no-checkout', '--detach', worktreePath, base], { timeout: 60000 });
      worktreeRegistration = await checkoutInfo(worktreePath);
      options.signal?.throwIfAborted();
      await git(worktreePath, ['checkout', '--detach', '--force', base], { timeout: 60000 });
      if (await commitSha(worktreePath, 'HEAD') !== base) throw worktreeError('worktree-base-mismatch', 'The new worktree did not check out the requested base.');
      const isolated = { repoRoot: anchor, callerWorkspace, worktreePath, worktreeBaseHead: base,
        workspace: path.join(worktreePath, subdir), worktreeRegistration };
      const artifacts = windows ? await recordWorktreeStart(worktreePath, base) : undefined;
      if (artifacts) isolated.worktreeArtifacts = artifacts;
      return isolated;
    } catch (error) {
      if (worktreeRegistration && await registered(anchor, worktreePath)) {
        await worktreeIdentity({ repoRoot: anchor, worktreePath, worktreeRegistration }, { requireIdentity: true });
        await git(anchor, ['worktree', 'remove', '--force', worktreePath], { timeout: 10000 });
      }
      throw error;
    }
  }, { operation: 'create', signal: options.signal });
}

export function hasWorktreeEvidence(record) {
  return Boolean(record?.worktreePath || record?.unmergedWorktree || record?.worktreeMerge);
}

async function worktreePaths(root) {
  const { stdout } = await git(root, ['worktree', 'list', '--porcelain', '-z']);
  return stdout.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
}

export async function registered(root, worktreePath) {
  return (await worktreePaths(root)).some(tree => samePath(tree, worktreePath));
}

const sameRegistration = (saved, live) => typeof saved?.admin === 'string' && typeof saved.common === 'string'
  && samePath(saved.admin, live.admin) && samePath(saved.common, live.common) && digest(saved.ids) === digest(live.ids);

async function legacyWorktreeMatches(record, tree, locations) {
  const { callerWorkspace, workspace, worktreeBaseHead: base } = record;
  const created = Date.parse(record.createdAt);
  if (!Number.isFinite(created) || !fullSha(base) || !path.isAbsolute(callerWorkspace ?? '')
      || !path.isAbsolute(workspace ?? '') || !within(locations.root, workspace)) return false;

  // Both directories were created before the original roster row was inserted.
  const admin = await exists(locations.admin);
  if (!admin || digest(present(tree)) !== digest(locations.ids[0])
      || digest(present(admin)) !== digest(locations.ids[1])
      || [tree, admin].some(meta => meta.birthtimeMs <= 0n || meta.birthtimeMs > BigInt(created))) return false;

  const callerRoot = await gitRoot(callerWorkspace);
  if (samePath(locations.root, callerRoot) || !await plainDirectoryPath(callerRoot, callerWorkspace)
      || !samePath(path.resolve(locations.root, path.relative(callerRoot, callerWorkspace)), workspace)
      || !await plainDirectoryPath(locations.root, workspace)) return false;
  const caller = await checkoutInfo(callerRoot);
  if (!samePath(caller.common, locations.common) || (!samePath(caller.admin, caller.common)
      && (!await registered(callerRoot, callerRoot) || !await linkedRegistration(caller)))) return false;
  const boundCaller = record.workdirBinding?.checkout;
  if (boundCaller && (!samePath(boundCaller.root, caller.root) || !sameRegistration(boundCaller, caller))) return false;

  const originalPointers = await withWorktreeFilesystem(async fs => {
    await fs.plain([locations.root, locations.common, locations.admin, callerWorkspace, workspace]);
    const files = [path.join(locations.root, '.git'), path.join(locations.admin, 'gitdir'), path.join(locations.admin, 'commondir')];
    for (const filename of files) {
      const { fingerprint } = await plainFile(filename, fs);
      if (BigInt(fingerprint.mtime) / 1000000n > BigInt(created)) return false;
    }
    return true;
  });
  if (!originalPointers || await commitSha(locations.root, base) !== base.toLowerCase()) return false;
  return git(locations.root, ['merge-base', '--is-ancestor', base.toLowerCase(), 'HEAD'])
    .then(() => true, error => { if (error.code === 1) return false; throw error; });
}

export async function worktreeIdentity(record, { workspace, shared = () => false, requireIdentity = false, expected } = {}) {
  const worktreePath = record.worktreePath && path.resolve(record.worktreePath);
  if (!worktreePath) throw worktreeError('worktree-unverified', 'The roster has no verified worktree path.');
  const anchor = record.repoRoot ?? record.rootWorkspace ?? workspace;
  const root = await gitRoot(anchor);
  // Older rows may anchor the managed directory under the original project subdirectory.
  const allowed = [...new Set([root, path.resolve(anchor)])]
    .find(base => childPath(path.join(base, '.work', 'worktrees'), worktreePath));
  if (!allowed || await shared(worktreePath)) {
    throw worktreeError('worktree-unverified', 'The worktree is outside the managed directory or shares another roster reference.');
  }
  const meta = await exists(worktreePath);
  const inGit = await registered(root, worktreePath);
  if (!meta && !inGit && !expected) return { root, worktreePath, missing: true };
  if (!meta?.isDirectory() || !inGit || !await plainDirectoryPath(allowed, worktreePath)
      || !samePath(await gitRoot(worktreePath), worktreePath)) {
    throw worktreeError('worktree-unverified', 'The directory and Git registration do not identify the same managed worktree.');
  }
  const locations = await checkoutInfo(worktreePath);
  if (!samePath(await commonDir(root), locations.common) || !await linkedRegistration({ root: worktreePath, ...locations })) {
    throw worktreeError('worktree-unverified', 'The directory and Git registration do not identify the same managed worktree.');
  }
  const journal = record.worktreeMerge?.source;
  const previouslyVerified = typeof journal?.registration?.admin === 'string' && samePath(journal.registration.admin, locations.admin)
    && digest(journal.rootId) === digest(locations.ids[0]) && digest(journal.registration.adminId) === digest(locations.ids[1]);
  const verified = Object.hasOwn(record, 'worktreeRegistration')
    ? sameRegistration(record.worktreeRegistration, locations)
    : journal ? previouslyVerified : !requireIdentity || await legacyWorktreeMatches(record, meta, locations);
  if (!verified || (expected && !sameRegistration(expected, locations))) {
    throw worktreeError('worktree-unverified', 'The original worktree identity cannot be verified. Inspect the registered directory before removing it.');
  }
  return { root, worktreePath, missing: false, rootId: locations.ids[0], adminId: locations.ids[1], registration: locations };
}

export async function inspectWorktree(record, options) {
  if (!hasWorktreeEvidence(record)) return { state: 'clean' };
  try {
    const identity = await worktreeIdentity(record, options);
    const pending = record.worktreeMerge;
    if (pending?.worktreeRemoved && (pending.applied || pending.discarded) && identity.missing) {
      await assertWorktreeRemoved(identity.root, pending);
      return { ...identity, state: 'clean' };
    }
    const terminal = record.task?.state ?? record.state;
    const failure = [terminal, record.state].some(state => ['failed', 'cancelled', 'turn-timeout'].includes(state));
    if (failure || record.worktreeMerge || record.unmergedWorktree) return { ...identity, state: 'retained' };
    if (identity.missing || !fullSha(record.worktreeBaseHead)) return { ...identity, state: 'unknown' };
    const base = await commitSha(identity.root, record.worktreeBaseHead);
    if (base.toLowerCase() !== record.worktreeBaseHead.toLowerCase()) return { ...identity, state: 'unknown' };
    const head = await commitSha(identity.worktreePath, 'HEAD');
    const root = identity.worktreePath;
    const status = await gitRecords(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
      { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    if (head !== base || status.length) return { ...identity, state: 'retained' };
    const ignored = await gitRecords(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
    const allowed = new Map(record.worktreeArtifacts);
    for (const name of ignored) {
      const proof = allowed.get(name);
      if (!windows || !proof || digest(await captureWorktreeArtifact(root, name, proof.kind)) !== digest(proof)) {
        return { ...identity, state: 'retained' };
      }
    }
    return { ...identity, state: 'clean' };
  } catch (error) {
    return { state: 'unknown', reason: error.code ?? 'worktree-unverified' };
  }
}

export async function assertWorktreeRemoved(root, phase) {
  const { path: original, isolation } = phase;
  if (await exists(original) || await registered(root, original)
      || (phase.source?.registration && await exists(phase.source.registration.admin))
      || (isolation && (await exists(isolation.lane) || await exists(isolation.tree) || await registered(root, isolation.tree)))) {
    throw worktreeError('worktree-remove-unverified', 'The worktree directory or Git registration remains.');
  }
}

export async function workspaceEvidence(root, files, { gitRoot: indexRoot = root, indexFile } = {}) {
  const hash = createHash('sha256');
  if (!files.length) return hash.digest('hex');
  // ls-files has no stdin pathspec support. Filter its NUL-delimited records
  // locally so the complete patch scope fits on Windows and is read in one pass.
  const wanted = new Set(files);
  const { stdout: index } = await git(indexRoot, ['ls-files', '--stage', '-z'], { encoding: 'buffer', indexFile });
  for (let start = 0; start < index.length;) {
    const end = index.indexOf(0, start);
    const tab = index.indexOf(9, start);
    if (end === -1 || tab === -1 || tab > end) throw worktreeError('worktree-unverified', 'Git returned an invalid index record.');
    if (wanted.has(index.toString('utf8', tab + 1, end))) hash.update(index.subarray(start, end + 1));
    start = end + 1;
  }
  for (const file of files) {
    const filename = path.resolve(root, file);
    if (!childPath(root, filename)) throw worktreeError('worktree-unverified', 'A patch path resolves outside the repository.');
    await plainDirectoryPath(root, path.dirname(filename));
    const meta = await lstat(filename).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (meta && (!meta.isFile() || meta.nlink !== 1 || worktreePathKey(await realpath(filename)) !== worktreePathKey(filename))) {
      throw worktreeError('worktree-unverified', 'A patch path is not a regular repository file.');
    }
    hash.update(JSON.stringify([file, meta ? meta.mode : null, meta ? meta.size : null]));
    if (meta) hash.update(await readFile(filename));
  }
  return hash.digest('hex');
}

// Node opens Windows files with shared delete access. Use an exclusive Win32
// handle to claim and delete the exact verified file, including across renames.
const windowsReclaimer = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class WorktreeReclaimer {
  [StructLayout(LayoutKind.Sequential)]
  struct FileInformation {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
    public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share,
    IntPtr security, uint disposition, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, IntPtr data, uint size);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFileAttributesW(string name);

  static void Require(bool result) {
    if (!result) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static string Extended(string name) {
    if (name.StartsWith(@"\\", StringComparison.Ordinal))
      throw new IOException("Only a local volume can be reclaimed.");
    return @"\\?\" + name;
  }

  public static void AssertPlain(string name) {
    uint attributes = GetFileAttributesW(Extended(name));
    Require(attributes != uint.MaxValue);
    if ((attributes & 0x400) != 0) throw new IOException("A pathname is a reparse point.");
  }

  public static void ProbeDirectory(string name, string volume, string id) {
    using (SafeFileHandle handle = CreateFileW(Extended(name), 0x80010080u,
      0, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      Require(!handle.IsInvalid);
      CheckIdentity(handle, true, volume, id);
    }
  }

  static FileInformation CheckIdentity(SafeFileHandle handle, bool directory, string volume, string id) {
    FileInformation info;
    Require(GetFileInformationByHandle(handle, out info));
    ulong index = ((ulong)info.IdHigh << 32) | info.IdLow;
    if ((info.Attributes & 0x400) != 0 || ((info.Attributes & 16) != 0) != directory ||
        info.Volume.ToString(CultureInfo.InvariantCulture) != volume ||
        index.ToString(CultureInfo.InvariantCulture) != id || (!directory && info.Links != 1))
      throw new IOException("The claimed object has a different identity or type.");
    return info;
  }

  public static void Reclaim(string name, string claim, bool directory, string volume, string id,
    string mtime, string digest, bool drop) {
    // DELETE | FILE_READ_ATTRIBUTES, plus GENERIC_READ for the byte check.
    // OPEN_EXISTING | OPEN_REPARSE_POINT | BACKUP_SEMANTICS.
    using (SafeFileHandle handle = CreateFileW(Extended(name), directory ? 0x10080u : 0x80010080u,
      0, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      Require(!handle.IsInvalid);
      FileInformation info = CheckIdentity(handle, directory, volume, id);

      if (directory) {
        if (claim != null && claim.Length != 0) Rename(handle, claim);
        if (drop) Delete(handle);
      } else {
        long stamp = ((long)info.Written.dwHighDateTime << 32) | (uint)info.Written.dwLowDateTime;
        if (((stamp - 116444736000000000L) * 100).ToString(CultureInfo.InvariantCulture) != mtime)
          throw new IOException("The claimed file has a different timestamp.");
        using (FileStream stream = new FileStream(handle, FileAccess.Read))
        using (SHA256 sha = SHA256.Create()) {
          string actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
          if (actual != digest) throw new IOException("The claimed file has different bytes.");
          if (claim != null && claim.Length != 0) Rename(handle, claim);
          if (drop) Delete(handle);
        }
      }
    }
  }

  static void Rename(SafeFileHandle handle, string claim) {
    byte[] name = Encoding.Unicode.GetBytes(Extended(claim));
    int lengthOffset = 2 * IntPtr.Size;
    int nameOffset = lengthOffset + sizeof(int);
    int bytes = nameOffset + name.Length + sizeof(char);
    IntPtr data = Marshal.AllocHGlobal(bytes);
    try {
      Marshal.WriteInt32(data, 0, 0); // Never replace an existing claim.
      Marshal.WriteIntPtr(data, IntPtr.Size, IntPtr.Zero);
      Marshal.WriteInt32(data, lengthOffset, name.Length);
      Marshal.Copy(name, 0, IntPtr.Add(data, nameOffset), name.Length);
      Marshal.WriteInt16(data, bytes - sizeof(char), 0);
      Require(SetFileInformationByHandle(handle, 3, data, (uint)bytes));
    } finally { Marshal.FreeHGlobal(data); }
  }

  static void Delete(SafeFileHandle handle) {
    IntPtr data = Marshal.AllocHGlobal(1);
    try {
      Marshal.WriteByte(data, 1);
      Require(SetFileInformationByHandle(handle, 4, data, 1));
    } finally { Marshal.FreeHGlobal(data); }
  }
}
'@
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$none = [Security.AccessControl.PropagationFlags]::None
$add = [Security.AccessControl.FileSystemRights]'CreateFiles, CreateDirectories'
function Get-PrivateAcl([bool]$sealed) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $identity, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, $none, 'Allow'))
  if ($sealed) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $identity, $add, [Security.AccessControl.InheritanceFlags]::None, $none, 'Deny'))
  }
  return $acl
}
function Assert-Plain([string[]]$names) {
  foreach ($name in $names) {
    [WorktreeReclaimer]::AssertPlain($name)
  }
}
function Assert-Private([string]$name, $sealed) {
  Assert-Plain $name
  $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
  $actual = [IO.Directory]::GetAccessControl($name, $sections).GetSecurityDescriptorSddlForm($sections)
  $expected = (Get-PrivateAcl $sealed).GetSecurityDescriptorSddlForm($sections)
  if ($actual.Replace('D:PAI(', 'D:P(') -ne $expected) { throw 'The isolation directory ACL differs from the expected ACL.' }
}
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $request = ConvertFrom-Json -InputObject $line
    switch ($request.action) {
      'plain' { Assert-Plain $request.names }
      'create' {
        $null = [IO.Directory]::CreateDirectory($request.name, (Get-PrivateAcl $false))
        Assert-Private $request.name $false
      }
      'private' { Assert-Private $request.name $request.sealed }
      'probe' { [WorktreeReclaimer]::ProbeDirectory($request.name, $request.volume, $request.id) }
      'seal' {
        Assert-Private $request.name $false
        [IO.Directory]::SetAccessControl($request.name, (Get-PrivateAcl $true))
        Assert-Private $request.name $true
      }
      'drop' {
        [WorktreeReclaimer]::Reclaim($request.name, $request.claim, $request.directory, $request.volume,
          $request.id, $request.mtime, $request.digest, $true)
      }
      'claim' {
        [WorktreeReclaimer]::Reclaim($request.name, $request.claim, $request.directory, $request.volume,
          $request.id, $request.mtime, $request.digest, $false)
      }
      default { throw 'Unknown reclamation operation.' }
    }
    [Console]::WriteLine('{"ok":true}')
  } catch {
    $reply = @{ ok = $false; code = $_.Exception.GetBaseException().HResult }
    [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress))
  }
}
`;

export async function withWorktreeFilesystem(fn) {
  if (!windows) {
    return fn({
      plain: async () => {},
      private: async name => mkdir(name, { mode: 0o700 }),
      reclaim: () => { throw worktreeError('worktree-retained', 'Exclusive file reclamation is unavailable on this platform.'); },
    });
  }
  const command = Buffer.from(windowsReclaimer, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', command],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = replies[Symbol.asyncIterator]();
  const exited = new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', resolve);
  });
  child.stdin.on('error', () => {}); // A failed helper supplies no reply.
  const request = async args => {
    child.stdin.write(JSON.stringify(args) + '\n');
    const { value } = await lines.next();
    const reply = value && JSON.parse(value);
    if (!reply?.ok) {
      throw worktreeError('worktree-retained', 'The filesystem could not prove exclusive, plain access for this operation.',
        { operation: args.action, nativeCode: reply?.code });
    }
  };
  try {
    return await fn({
      plain: names => names.length ? request({ action: 'plain', names }) : undefined,
      private: name => request({ action: 'create', name }),
      reclaim: (action, args) => request({ action, ...args }),
    });
  } finally {
    child.stdin.end();
    replies.close();
    await exited;
  }
}
