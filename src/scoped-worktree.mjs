import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import {
  captureWorktreeArtifact, fileBytes, gitRecords, ignoreProof, ignoreRules, plainFile, verifyPath,
  commitSha, commonDir, fullSha, git, gitRoot, plainDirectoryPath,
  assertUnprotectedPath, assertWorktreeRemoved, inspectWorktree, registered, withWorktreeFilesystem,
  withWorktreeLock, workspaceEvidence, worktreeError, worktreeIdentity, worktreePathKey,
  dropNodeModulesJunctions, identifyNodeModulesJunctions, reclaimForcedWorktree,
  verifyNodeModulesJunctions, withoutNodeModulesJunctions,
} from './worktree-guard.mjs';

export { captureWorktreeArtifact };

const windows = process.platform === 'win32';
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
const noGitRefresh = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });
const noHooks = ['-c', 'core.hooksPath=' + devNull];
const pathSort = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function safePaths(paths) {
  const seen = new Map();
  for (const file of paths) {
    verifyPath(file);
    const key = windows ? file.toLowerCase() : file;
    if (seen.has(key) && seen.get(key) !== file) throw retained('Source paths are ambiguous on this filesystem.');
    seen.set(key, file);
  }
}

function treePaths(records, stage = false) {
  const paths = new Set();
  for (const line of records) {
    const tab = line.indexOf('\t');
    const fields = line.slice(0, tab).split(' ');
    if (tab < 0 || !['100644', '100755'].includes(fields[0]) || (stage && fields[2] !== '0')) {
      throw retained('The Git tree or index contains a link, submodule, or unmerged entry.');
    }
    paths.add(line.slice(tab + 1));
  }
  return paths;
}

async function walkTree(root, fs, junctions) {
  const rootMeta = await exists(root);
  if (!rootMeta?.isDirectory() || rootMeta.isSymbolicLink() || rootMeta.ino === 0n) {
    throw retained('The source directory no longer has a plain identity.');
  }
  const rootId = present(rootMeta);
  const entries = new Map();
  async function walk(relative, directory, before) {
    await fs.plain([directory]);
    const names = await readdir(directory);
    const children = names.filter(name => (relative || name !== '.git')
      && !junctions?.has(worktreePathKey(path.join(directory, name))));
    for (const leaf of children) verifyPath(relative ? relative + '/' + leaf : leaf);
    await fs.plain(children.map(leaf => path.join(directory, leaf)));
    for (const leaf of children) {
      const name = relative ? relative + '/' + leaf : leaf;
      assertUnprotectedPath(name);
      const filename = path.join(directory, leaf);
      const meta = await exists(filename);
      if (!meta || meta.dev !== rootMeta.dev || meta.ino === 0n || meta.isSymbolicLink()
          || (!meta.isDirectory() && (!meta.isFile() || meta.nlink !== 1n))) {
        throw retained('A file is missing, linked, or on an unverified volume.');
      }
      entries.set(name, meta);
      if (meta.isDirectory()) await walk(name, filename, meta);
    }
    const after = await exists(directory);
    if (!after || digest(present(after)) !== digest(present(before)) || after.mtimeNs !== before.mtimeNs) {
      throw retained('A source directory changed during the scan.');
    }
  }
  await walk('', root, rootMeta);
  await verifyNodeModulesJunctions(junctions, fs);
  safePaths(entries.keys());
  return { rootId, entries };
}

async function binding(directory, common, root, fs) {
  const pointer = path.join(directory, '.git');
  const dotGit = await plainFile(pointer, fs);
  const match = /^gitdir: ([^\r\n]+)\r?\n$/.exec(decode.decode(dotGit.bytes));
  const admin = match && path.resolve(directory, match[1]);
  if (!admin || !samePath(path.dirname(admin), path.join(common, 'worktrees'))
      || !await plainDirectoryPath(common, admin) || !await registered(root, directory)) {
    throw retained('The worktree pointer no longer identifies its Git registration.');
  }
  await fs.plain([path.dirname(admin), admin]);
  const adminId = present(await lstat(admin, { bigint: true }));
  await proveBacklink(admin, pointer, fs);
  return { admin, adminId, dotGit: dotGit.fingerprint };
}

async function proveBacklink(admin, pointer, fs) {
  const { bytes } = await plainFile(path.join(admin, 'gitdir'), fs);
  const backlink = decode.decode(bytes).replace(/\r?\n$/, '');
  if (!backlink || /[\r\n]/.test(backlink) || !samePath(path.resolve(admin, backlink), pointer)) {
    throw retained('The Git registration points at another directory.');
  }
}

async function scanSource(source, base, common, root, fs, junctions) {
  const { rootId, entries } = await walkTree(source, fs, junctions);
  const registration = await binding(source, common, root, fs);
  const head = await commitSha(source, 'HEAD');
  const [basePaths, headPaths, tracked, untracked, ignored] = await Promise.all([
    gitRecords(source, ['ls-tree', '-rz', base]).then(records => treePaths(records)),
    gitRecords(source, ['ls-tree', '-rz', head]).then(records => treePaths(records)),
    gitRecords(source, ['ls-files', '--stage', '-z']).then(records => treePaths(records, true)),
    gitRecords(source, ['ls-files', '--others', '--exclude-standard', '-z', ...withoutNodeModulesJunctions(junctions)]),
    gitRecords(source, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', ...withoutNodeModulesJunctions(junctions)]),
  ]);
  safePaths([...basePaths, ...headPaths, ...tracked, ...untracked, ...ignored, ...entries.keys()]);
  const runtime = name => /^\.work(?:\/|$)/i.test(name);
  if ([...basePaths, ...headPaths, ...tracked].some(runtime)) throw retained('A Git-tracked path belongs to the reserved runtime directory.');
  const candidates = new Set([...headPaths, ...tracked, ...untracked].filter(name => !runtime(name)));
  const leaves = new Map();
  for (const [name, meta] of [...entries].sort(([a], [b]) => pathSort(a, b))) {
    if (meta.isDirectory()) {
      leaves.set(name, { directory: true, id: present(meta) });
    } else {
      const { fingerprint } = await fileBytes(append(source, name), meta);
      leaves.set(name, { directory: false, ...fingerprint });
    }
  }
  const indexPath = path.join(registration.admin, 'index');
  const index = await exists(indexPath) ? await plainFile(indexPath, fs) : undefined;
  const selected = [...candidates].sort(pathSort);
  return { registration, base, head, rootId, leaves, selected, tracked, index, ignored: new Set(ignored),
    indexDigest: index?.fingerprint.sha ?? null,
    selectedDigest: digest(selected.map(name => [name, leaves.get(name) ?? null])) };
}

function sourceProof(scan) {
  return { base: scan.base, head: scan.head, rootId: scan.rootId, registration: scan.registration,
    indexDigest: scan.indexDigest, selectedDigest: scan.selectedDigest };
}

function assertSource(scan, expected) {
  if (digest(sourceProof(scan)) !== digest(expected)) throw retained('The source directory, HEAD, index or patch paths changed.');
}

async function removalManifest(source, scan, ownership, fs) {
  const selected = new Set(scan.selected);
  const residuals = [];
  for (const [name, entry] of scan.leaves) {
    if (entry.directory || selected.has(name)) continue;
    const proof = ownership?.get(name);
    if (!proof || digest(proof.fingerprint) !== digest(entry) || proof.ignore !== await ignoreProof(source, name, fs)
        || (proof.kind !== 'isolatedCache' && !(proof.kind === 'runtime' && /^\.work\//i.test(name)))) {
      throw retained('The source contains a file without trusted cleanup ownership.');
    }
    residuals.push(name);
  }
  return { residuals, ignores: digest(await ignoreRules(source, residuals)),
    entries: [...scan.leaves].sort(([a], [b]) => pathSort(a, b)) };
}

async function buildPatch({ source, target, common, scan, scratch, fs }) {
  const mirror = path.join(scratch, 'source');
  const objectDirectory = path.join(scratch, 'objects');
  const indexFile = path.join(scratch, 'source-index');
  await mkdir(mirror);
  await mkdir(objectDirectory);
  const args = ['--git-dir', scan.registration.admin, '--work-tree', mirror];
  // Git's alternate references the frozen objects; all scratch writes land in
  // our private object directory, including write-tree and trial three-way apply.
  const alternate = JSON.stringify(path.join(common, 'objects').replaceAll('\\', '/'));
  const options = { indexFile, objectDirectory, alternate, env: noGitRefresh() };
  const run = (cmd, more) => git(mirror, [...args, ...cmd], { ...options, ...more });
  const names = cmd => gitRecords(mirror, [...args, ...cmd], options);
  if (scan.index) await writeFile(indexFile, scan.index.bytes, { flag: 'wx' });
  else await run(['read-tree', scan.head]);
  const indexTree = (await run(['write-tree'])).stdout.trim();
  for (const name of scan.selected) {
    const entry = scan.leaves.get(name);
    if (!entry || entry.directory) continue;
    const { bytes, fingerprint } = await plainFile(append(source, name), fs);
    if (digest({ directory: false, ...fingerprint }) !== digest(entry)) throw retained('A patch path changed before staging.');
    const destination = append(mirror, name);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes, { flag: 'wx', mode: entry.mode & 0o777 });
  }
  // A missing path already removed from the source index needs no git add.
  // Keep it in scan.selected so a recreated working copy invalidates the proof.
  const stagePaths = scan.selected.filter(name => scan.tracked.has(name) || scan.leaves.get(name)?.directory === false);
  if (stagePaths.length) {
    await run(['--literal-pathspecs', 'add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { input: stagePaths.join('\0') + '\0' });
  }
  const sourceTree = (await run(['write-tree'])).stdout.trim();
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv'];
  if (indexTree !== sourceTree) {
    const between = (from, to) => names([...diff, '--name-only', '-z', from, to, '--']);
    const staged = new Set(await between(scan.head, indexTree));
    if ((await between(indexTree, sourceTree)).some(name => staged.has(name))) {
      throw retained('The staged and working versions differ.');
    }
  }
  const files = (await names([...diff, '--name-only', '-z', scan.base, sourceTree, '--'])).sort(pathSort);
  safePaths(files);
  if (!files.length) return { files, sourceTree, indexTree };
  const { stdout: patch } = await run([...diff, '--binary', '--full-index', scan.base, sourceTree, '--'], { encoding: 'buffer' });
  const patchFile = path.join(scratch, 'patch');
  await writeFile(patchFile, patch, { flag: 'wx' });
  return { files, patch, patchSha: hash(patch), sourceTree, indexTree,
    trial: () => trialApply(target, files, patchFile, scratch, { objectDirectory, alternate }) };
}

const applyArgs = threeWay => ['apply', '--index', '--whitespace=nowarn', ...(threeWay ? ['--3way'] : [])];

async function trialApply(target, files, patchFile, scratch, objectOptions) {
  const status = await gitRecords(target, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching'],
    { env: noGitRefresh() });
  const fold = name => windows ? name.toLowerCase() : name;
  const dirty = status.map(line => fold(line.slice(3).replace(/\/$/, '')));
  const conflicts = files.filter(name => dirty.some(item =>
    [fold(name) === item, fold(name).startsWith(item + '/'), item.startsWith(fold(name) + '/')].some(Boolean)));
  if (conflicts.length) throw worktreeError('worktree-merge-conflict', 'The destination has local changes on the patch paths.', { conflictingFiles: conflicts });

  const before = await workspaceEvidence(target, files);
  const shadow = path.join(scratch, 'target');
  const indexFile = path.join(scratch, 'target-index');
  const { stdout: gitDir } = await git(target, ['rev-parse', '--absolute-git-dir']);
  const { stdout: index } = await git(target, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  await mkdir(shadow);
  await copyFile(index.trim(), indexFile);
  const copied = [];
  for (const name of files) {
    const filename = append(target, name);
    if (!(await exists(filename))?.isFile()) continue;
    const destination = append(shadow, name);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(filename, destination);
    copied.push(name);
  }
  const opts = { ...objectOptions, indexFile, env: noGitRefresh() };
  const args = ['--git-dir', gitDir.trim(), '--work-tree', shadow];
  if (copied.length) await git(shadow, [...args, 'update-index', '--ignore-missing', '--refresh'], opts);
  const run = (threeWay, flags) =>
    git(shadow, [...args, ...applyArgs(threeWay), ...flags, patchFile], opts);
  const threeWay = await run(false, ['--check']).then(() => false, () => true);
  await run(threeWay, []).catch(() => {
    throw worktreeError('worktree-merge-conflict', 'The patch conflicts with the destination history.', { conflictingFiles: files });
  });
  const after = await workspaceEvidence(shadow, files, { gitRoot: target, indexFile });
  return { before, after, threeWay };
}

async function trackedClean(directory) {
  const opts = { env: noGitRefresh() };
  const status = await gitRecords(directory, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--untracked-files=no'], opts);
  if (status.length) return false;
  // Status omits entries marked assume-unchanged or skip-worktree.
  return (await gitRecords(directory, ['ls-files', '-v', '-z'], opts)).every(line => line.startsWith('H '));
}

const ancestor = (root, from, to) => git(root, ['merge-base', '--is-ancestor', from, to]).then(() => true, error => {
  if (error.code === 1) return false;
  throw error;
});

async function prepareFastForward({ source, target, common, scan, fs }) {
  if (scan.selected.some(name => !scan.tracked.has(name))) return;
  const from = await git(target, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then(({ stdout }) => stdout.trim(), error => {
    if (error.code !== 1) throw error;
  });
  if (!from || from === scan.head || !await ancestor(target, scan.base, from) || !await ancestor(target, from, scan.head)) return;
  const clean = await Promise.all([trackedClean(source), trackedClean(target)]);
  if (!clean.every(Boolean)) return;

  const changes = await gitRecords(target, ['diff', '--name-status', '--no-renames', '-z', from, scan.head, '--']);
  const files = changes.filter((_, index) => index % 2 === 1).sort(pathSort);
  safePaths(files);
  let before;
  try {
    before = await workspaceEvidence(target, files);
  } catch (error) {
    if (error.code === 'worktree-unverified') return;
    throw error;
  }
  const conflicts = [];
  for (let i = 0; i < changes.length; i += 2) {
    const name = changes[i + 1];
    if (changes[i] === 'A' && await exists(append(target, name))) conflicts.push(name);
  }
  if (conflicts.length) throw worktreeError('worktree-merge-conflict', 'The destination has local changes on the patch paths.', { conflictingFiles: conflicts });

  const after = files.length ? await privateScratch(common, fs, async scratch => {
    const indexFile = path.join(scratch, 'index');
    const shadow = path.join(scratch, 'target');
    await mkdir(shadow);
    const opts = { indexFile, env: noGitRefresh() };
    await git(target, [...noHooks, 'read-tree', scan.head], opts);
    const checkoutFiles = files.filter(name => scan.tracked.has(name));
    if (checkoutFiles.length) {
      const prefix = shadow.split(path.sep).join('/') + '/';
      await git(target, [...noHooks, 'checkout-index', '--prefix=' + prefix, '--stdin', '-z'],
        { ...opts, input: checkoutFiles.join('\0') + '\0' });
    }
    return workspaceEvidence(shadow, files, { gitRoot: target, indexFile });
  }) : before;
  return { from, files, before, after };
}

async function applicationMatches(phase) {
  return (!phase.targetHead || await commitSha(phase.target, 'HEAD') === phase.targetHead)
    && await workspaceEvidence(phase.target, phase.files) === phase.after;
}

async function privateScratch(common, fs, fn, { retainOnFailure = false } = {}) {
  const scratch = path.join(common, 'fa-stage-' + randomUUID());
  await fs.private(scratch);
  const id = present(await lstat(scratch, { bigint: true }));
  let retainedOnFailure = false;
  try {
    return await fn(scratch, id);
  } catch (error) {
    retainedOnFailure = retainOnFailure;
    if (retainedOnFailure) error.recoveryPath = scratch;
    throw error;
  } finally {
    // This contains only the operation's private Git indices, mirrors and objects.
    const meta = await exists(scratch);
    if (!retainedOnFailure && meta && digest(present(meta)) === digest(id) && await plainDirectoryPath(common, scratch)) {
      await rm(scratch, { recursive: true });
    }
  }
}

async function assertOriginalGone(root, original) {
  if (await exists(original) || await registered(root, original)) {
    throw retained('The original worktree path was recreated or still has a registration.');
  }
}

async function verifyLane(common, phase, fs, sealed) {
  const { lane, id, tree } = phase.isolation;
  const expected = phase.isolationAttempt ?? path.join(common, 'fa-reclaim-' + phase.key);
  if (!samePath(path.dirname(lane), common) || !samePath(lane, expected)
      || (phase.isolationAttempt && !/^fa-reclaim-[0-9a-f-]{36}$/.test(path.basename(lane)))
      || !samePath(tree, path.join(lane, 'tree'))) throw retained('The journal does not describe its private worktree path.');
  const meta = await exists(lane);
  if (!meta || digest(present(meta)) !== digest(id) || !await plainDirectoryPath(common, lane)) {
    throw retained('The private worktree path no longer has its recorded identity.');
  }
  await fs.reclaim('private', { name: lane, sealed });
}

async function verifyRegistration(root, common, tree, phase, fs) {
  const { admin, adminId } = phase.source.registration;
  if (!samePath(path.dirname(admin), path.join(common, 'worktrees')) || !await plainDirectoryPath(common, admin)
      || digest(present(await lstat(admin, { bigint: true }))) !== digest(adminId) || !await registered(root, tree)) {
    throw retained('The worktree Git registration no longer has its recorded identity.');
  }
  await fs.plain([path.dirname(admin), admin]);
  await proveBacklink(admin, path.join(tree, '.git'), fs);
}

async function verifyDirectoryIdentity(directory, id) {
  const meta = await exists(directory);
  if (!meta?.isDirectory() || meta.isSymbolicLink() || digest(present(meta)) !== digest(id)) {
    throw retained('A directory no longer has its recorded reclamation identity.');
  }
}

function leafParents(tree, rootId, name, entries) {
  const parents = [tree, ...rootId];
  let relative = '';
  for (const part of name.split('/').slice(0, -1)) {
    relative = relative ? relative + '/' + part : part;
    const directory = entries.get(relative);
    if (!directory?.directory) throw retained('The reclamation manifest is missing a parent identity.');
    parents.push(append(tree, relative), ...directory.id);
  }
  return parents;
}

async function reclaimLeaf({ fs, lane, laneId, tree, rootId, entries, name, entry, number, step, beforeDrop }) {
  const filename = append(tree, name);
  const claim = entry.directory ? undefined : path.join(lane, 'claim-' + number);
  await step('before-reclaim', { name, filename, claim });
  const original = await exists(filename);
  const claimed = claim && await exists(claim);
  if (!original && !claimed) return;
  if (original && claimed) throw retained('A path was recreated after the original file was claimed.');
  const live = original ?? claimed;
  const active = original ? filename : claim;
  if (digest(present(live)) !== digest(entry.id) || live.isSymbolicLink()
      || !await plainDirectoryPath(original ? tree : lane, path.dirname(active))) throw retained('A path changed before it could be reclaimed.');
  await beforeDrop();
  await fs.reclaim('drop', { name: active, claim: original ? claim : undefined, directory: entry.directory,
    volume: entry.id[0], id: entry.id[1], mtime: entry.mtime, digest: entry.sha,
    parents: [lane, ...laneId, ...(original ? leafParents(tree, rootId, name, entries) : [])] });
  await step('after-reclaim', { name, filename, claim });
}

function rankedEntries(manifest) {
  const owned = new Set(manifest.residuals);
  return manifest.entries.map(([name, entry], number) => ({ name, entry, number }))
    .sort((a, b) => Number(a.entry.directory) - Number(b.entry.directory)
      || Number(owned.has(b.name)) - Number(owned.has(a.name))
      || b.name.split('/').length - a.name.split('/').length || pathSort(a.name, b.name));
}

export async function removeVerifiedWorktree(record, options, { force = false, recheck = () => true } = {}) {
  if (record.worktreeMerge?.worktreeRemoved) {
    await assertWorktreeRemoved(await gitRoot(record.repoRoot ?? record.rootWorkspace ?? options?.workspace), record.worktreeMerge);
    return { missing: true };
  }
  if (record.worktreeMerge?.isolation) throw retained('The isolated worktree must be removed through its journal.');
  const identity = await worktreeIdentity(record, { ...options, requireIdentity: true });
  if (identity.missing) {
    if (force) {
      if (await recheck() === false) throw worktreeError('worktree-binding-changed', 'The roster changed before the worktree could be removed.');
      return { missing: true };
    }
    throw worktreeError('worktree-unverified', 'The worktree disappeared before its removal could be verified.');
  }
  if (!force) {
    if ((await inspectWorktree(record, { ...options, requireIdentity: true })).state !== 'clean') {
      throw retained('The worktree has changes or its state could not be verified.');
    }
    return reclaimCleanWorktree(record, options, identity, recheck);
  }
  const check = async isolated => {
    if (await recheck() === false) throw worktreeError('worktree-binding-changed', 'The roster changed before the worktree could be removed.');
    if (isolated && (await options?.shared?.(identity.worktreePath) || await options?.shared?.(isolated))) {
      throw retained('Another roster references the worktree.');
    }
  };
  const verify = async () => {
    await worktreeIdentity(record, { ...options, requireIdentity: true, expected: identity.registration });
    await check();
  };
  await check();
  await reclaimForcedWorktree(identity, verify, check);
}

async function reclaimCleanWorktree(record, options, identity, recheck) {
  if (!windows) throw retained('Exclusive file reclamation is unavailable on this platform.');
  const { root, worktreePath: tree, registration } = identity;
  const check = async () => {
    if (await recheck() === false) throw worktreeError('worktree-binding-changed', 'The roster changed before the worktree could be removed.');
    if (await options?.shared?.(tree)) throw retained('Another roster references the worktree.');
  };
  const common = await commonDir(root);
  await withWorktreeFilesystem(fs => privateScratch(common, fs, async (lane, laneId) => {
    const junctions = await identifyNodeModulesJunctions(identity, fs);
    const scan = await scanSource(tree, record.worktreeBaseHead.toLowerCase(), common, root, fs, junctions);
    if (digest(scan.rootId) !== digest(identity.rootId) || digest(scan.registration.adminId) !== digest(identity.adminId)) {
      throw retained('The original worktree changed during the cleanup scan.');
    }
    const proof = sourceProof(scan);
    if (laneId[0] !== proof.rootId[0]) {
      throw retained('No verified same-volume worktree isolation directory is available.');
    }
    const { admin, adminId, dotGit } = proof.registration;
    const { files, sourceTree, indexTree } = await buildPatch({ source: tree, target: root, common, scan, scratch: lane, fs });
    if (files.length || sourceTree !== indexTree || (await inspectWorktree(record, options, fs)).state !== 'clean') {
      throw retained('The worktree has changes or its state could not be verified.');
    }
    const verify = () => verifyRegistration(root, common, tree, { source: proof }, fs);
    const unlocked = async () => {
      if (await exists(path.join(admin, 'locked'))) throw retained('The Git worktree is locked.');
    };
    const originalOptions = { ...options, requireIdentity: true, expected: registration };
    const verifyOriginal = () => worktreeIdentity(record, originalOptions);
    if (junctions.size) {
      const beforeJunctionDrop = async () => {
        await unlocked();
        await check();
        await verifyOriginal();
      };
      await beforeJunctionDrop();
      await dropNodeModulesJunctions(junctions, fs, beforeJunctionDrop);
    }
    const rescanned = junctions.size ? await scanSource(tree, proof.base, common, root, fs) : scan;
    assertSource(rescanned, proof);
    const manifest = await removalManifest(tree, rescanned, new Map(record.worktreeArtifacts), fs);
    const ranked = rankedEntries(manifest);
    const owned = new Set(manifest.residuals);
    const entries = new Map(manifest.entries);
    const verifyClean = async () => {
      if ((await inspectWorktree(record, originalOptions, fs)).state !== 'clean') {
        throw retained('The worktree changed while its owned artifacts were reclaimed.');
      }
    };
    let verifyNextDrop = junctions.size ? undefined : verifyOriginal;
    const beforeDrop = async () => {
      await check();
      await verifyNextDrop?.();
      verifyNextDrop = undefined;
      await unlocked();
      await verifyDirectoryIdentity(tree, proof.rootId);
      await verifyDirectoryIdentity(admin, adminId);
    };
    const reclaim = item => reclaimLeaf({ fs, lane, laneId, tree, rootId: proof.rootId, entries, step: () => {}, beforeDrop, ...item });
    for (const item of ranked.filter(({ name }) => owned.has(name))) {
      await reclaim(item);
    }
    await verifyClean();
    // Check again after the binding check for the first drop outside owned artifacts.
    verifyNextDrop = verifyClean;
    for (const item of ranked.filter(({ name }) => !owned.has(name))) {
      await reclaim(item);
    }
    await beforeDrop();
    if ((await readdir(tree)).some(name => name !== '.git')) throw retained('The worktree contains an unverified object.');
    await verify();
    await unlocked();
    const pointer = path.join(tree, '.git');
    const savedPointer = path.join(lane, 'worktree-pointer');
    const pointerId = { directory: false, volume: dotGit.id[0], id: dotGit.id[1], mtime: dotGit.mtime, digest: dotGit.sha };
    await fs.reclaim('claim', { name: pointer, claim: savedPointer, ...pointerId, parents: [lane, ...laneId, tree, ...proof.rootId] });
    try {
      await beforeDrop();
      await fs.reclaim('drop', { name: tree, directory: true, volume: proof.rootId[0], id: proof.rootId[1] });
    } catch (error) {
      // A late arrival can make the directory nonempty after the final listing.
      const live = await exists(tree);
      if (live && digest(present(live)) === digest(proof.rootId)) {
        await fs.reclaim('claim', { name: savedPointer, claim: pointer, ...pointerId, parents: [lane, ...laneId, tree, ...proof.rootId] });
      }
      throw error;
    }
    await check();
    await verify();
    await unlocked();
    // Detach the verified Git metadata without giving Git a recursive delete
    // at the original pathname, which another process can already have reused.
    await fs.reclaim('claim', { name: admin, claim: path.join(lane, 'registration'),
      directory: true, volume: adminId[0], id: adminId[1] });
    await assertWorktreeRemoved(root, { path: tree, source: proof });
  }, { retainOnFailure: true }));
}

async function reclaimWorktree({ root, common, options, fs, state, save, check, step, ownership, junctions: knownJunctions }) {
  let phase = state();
  const { path: original, source: proof } = phase;
  const confirmTarget = async () => {
    if (!await applicationMatches(phase)) {
      throw worktreeError('worktree-apply-unknown', 'The destination worktree or real index no longer matches the application.');
    }
  };
  await confirmTarget();
  await check();
  if (!phase.isolation) {
    if (!windows) throw retained('Exclusive file reclamation is unavailable on this platform.');
    const identity = await worktreeIdentity({ ...options.record, worktreeMerge: phase }, { ...options, requireIdentity: true });
    if (identity.missing) throw retained('The source worktree disappeared before reclamation.');
    const junctions = knownJunctions ?? await identifyNodeModulesJunctions(identity, fs);
    const candidate = await scanSource(original, proof.base, common, root, fs, junctions);
    assertSource(candidate, proof);
    if (junctions.size) await removalManifest(original, candidate, ownership, fs);
    await dropNodeModulesJunctions(junctions, fs, async () => {
      await check();
      await confirmTarget();
      await worktreeIdentity({ ...options.record, worktreeMerge: phase },
        { ...options, requireIdentity: true, expected: identity.registration });
    });
    const scan = junctions.size ? await scanSource(original, proof.base, common, root, fs) : candidate;
    assertSource(scan, proof);
    const manifest = await removalManifest(original, scan, ownership, fs);
    const commonMeta = await lstat(common, { bigint: true });
    if (String(commonMeta.dev) !== scan.rootId[0]) throw retained('No verified same-volume worktree isolation directory is available.');
    await fs.plain([common]);
    // An attempt without a committed directory identity never authorizes reuse.
    const lane = path.join(common, 'fa-reclaim-' + randomUUID());
    phase = await save({ ...phase, stage: 'allocating-isolation', isolationAttempt: lane });
    if (await options.shared?.(original) || await options.shared?.(lane)) {
      throw retained('Another roster references the worktree reclamation path.');
    }
    await fs.private(lane);
    const id = present(await lstat(lane, { bigint: true }));
    phase = await save({ ...phase, stage: 'moving', isolation: { lane, tree: path.join(lane, 'tree'), id, manifest } });
  }

  const { lane, tree, manifest, id } = phase.isolation;
  const { admin, dotGit } = proof.registration;
  const checkReferences = async () => {
    await check();
    if (await options.shared?.(original) || await options.shared?.(tree)) throw retained('Another roster references the isolated worktree.');
  };
  await checkReferences();
  if (phase.stage === 'moving') {
    await verifyLane(common, phase, fs, false);
    if (!await exists(tree)) {
      await step('before-move', { original, tree });
      await checkReferences();
      await confirmTarget();
      await verifyLane(common, phase, fs, false);
      await worktreeIdentity({ ...options.record, worktreeMerge: phase }, { ...options, requireIdentity: true });
      const scan = await scanSource(original, proof.base, common, root, fs);
      assertSource(scan, proof);
      if (digest(await removalManifest(original, scan, ownership, fs)) !== digest(manifest) || await exists(tree)) {
        throw retained('The reclamation manifest or isolated destination changed before the move.');
      }
      await git(root, ['worktree', 'move', '--', original, tree]);
      await step('after-move', { original, tree });
    }
    await assertOriginalGone(root, original);
    const moved = await scanSource(tree, proof.base, common, root, fs);
    if (digest(moved.rootId) !== digest(proof.rootId) || moved.head !== proof.head
        || moved.indexDigest !== proof.indexDigest || moved.selectedDigest !== proof.selectedDigest
        || !samePath(moved.registration.admin, admin) || digest(moved.registration.adminId) !== digest(proof.registration.adminId)
        || digest(await removalManifest(tree, moved, ownership, fs)) !== digest(manifest)) {
      throw retained('The isolated worktree differs from the pre-move manifest.');
    }
    await check();
    phase = await save({ ...phase, stage: 'reclaiming', isolation: { ...phase.isolation, dotGit: moved.registration.dotGit } });
  }
  if (phase.stage === 'reclaiming') {
    await assertOriginalGone(root, original);
    await verifyLane(common, phase, fs, false);
    await verifyRegistration(root, common, tree, phase, fs);
    const treeMeta = await exists(tree);
    if (treeMeta) {
      await confirmTarget();
      const { rootId, entries } = await walkTree(tree, fs);
      const expected = new Map(manifest.entries);
      if (digest(rootId) !== digest(proof.rootId)
          || [...entries].some(([name, meta]) => digest(present(meta)) !== digest(expected.get(name)?.id))) {
        throw retained('The isolated worktree contains an unverified object.');
      }
      const beforeDrop = async () => {
        await checkReferences();
        await verifyDirectoryIdentity(tree, proof.rootId);
        await verifyDirectoryIdentity(admin, proof.registration.adminId);
      };
      const reclaim = item => reclaimLeaf({ fs, lane, laneId: id, tree, rootId, entries: expected, step, beforeDrop, ...item });
      for (const item of rankedEntries(manifest)) {
        await reclaim(item);
      }
      const remaining = await readdir(tree);
      if (remaining.some(name => name !== '.git')) throw retained('The isolated worktree still contains an unverified object.');
      await checkReferences();
      await verifyRegistration(root, common, tree, phase, fs);
      const pointer = phase.isolation.dotGit ?? dotGit;
      await reclaim({ name: '.git', entry: { directory: false, ...pointer }, number: 'git' });
      await beforeDrop();
      await fs.reclaim('drop', { name: tree, directory: true, volume: proof.rootId[0], id: proof.rootId[1], parents: [lane, ...id] });
    }
    if ((await readdir(lane)).length !== 0) throw retained('The reclamation path still contains an unverified object.');
    phase = await save({ ...phase, stage: 'sealing' });
  }
  if (phase.stage === 'sealing') {
    await checkReferences();
    try {
      await verifyLane(common, phase, fs, true);
    } catch {
      await verifyLane(common, phase, fs, false);
      await fs.reclaim('seal', { name: lane });
    }
    if ((await readdir(lane)).length !== 0) throw retained('The reclamation path was occupied before it was sealed.');
    phase = await save({ ...phase, stage: 'removing-registration' });
  }
  if (phase.stage === 'removing-registration') {
    await step('before-remove', { original, tree });
    await checkReferences();
    await confirmTarget();
    await assertOriginalGone(root, original);
    const laneMeta = await exists(lane);
    if (laneMeta) {
      await verifyLane(common, phase, fs, true);
      if ((await readdir(lane)).length) throw retained('The sealed reclamation path is not empty.');
      // A previously opened directory handle must not outlive the ACL fence.
      await fs.reclaim('probe', { name: lane, volume: id[0], id: id[1] });
    }
    if (await exists(admin) || await registered(root, tree)) {
      if (!laneMeta) throw retained('The sealed reclamation path disappeared before Git removal.');
      await verifyRegistration(root, common, tree, phase, fs);
      await checkReferences();
      await git(root, ['worktree', 'remove', '--', tree]);
      await step('after-remove', { original, tree });
    }
    await assertOriginalGone(root, original);
    if (await exists(tree) || await exists(admin) || await registered(root, tree)) {
      throw retained('The isolated worktree or its Git registration is still present.');
    }
    if (laneMeta) {
      await checkReferences();
      await fs.reclaim('drop', { name: lane, directory: true, volume: id[0], id: id[1] });
    }
    if (await exists(lane)) throw retained('The reclamation directory still exists.');
    await save({ ...phase, stage: 'worktreeRemoved', worktreeRemoved: true });
  }
}

// The member and Git locks are held by the explicit discard caller. Resume the
// same verified removal after an interrupted move without reapplying the patch.
export async function discardIsolatedWorktree({ record, root, options, journal, recheck }) {
  let phase = record.worktreeMerge;
  const common = await commonDir(root);
  if (phase.version !== 2 || !phase.applied || !phase.isolation || !samePath(phase.path, record.worktreePath)
      || !['moving', 'reclaiming', 'sealing', 'removing-registration', 'worktreeRemoved'].includes(phase.stage)
      || !samePath(await commonDir(phase.target), common)) {
    throw retained('The journal does not identify a recoverable isolated worktree.');
  }
  const check = async () => {
    if (await recheck() === false) throw worktreeError('worktree-binding-changed', 'The worktree roster binding changed.');
  };
  const save = async next => {
    await check();
    if (await journal(next) === false) throw worktreeError('worktree-binding-changed', 'The roster rejected the worktree journal.');
    phase = next;
    return next;
  };
  if (!phase.worktreeRemoved) {
    await withWorktreeFilesystem(fs => reclaimWorktree({ root, common, options: { ...options, record },
      fs, state: () => phase, save, check, step: () => {}, ownership: new Map(record.worktreeArtifacts) }));
  }
  await assertWorktreeRemoved(root, phase);
}

function receipt(record, phase, closeRequired, error) {
  const applied = phase?.applied === true;
  const worktreeRemoved = phase?.worktreeRemoved === true;
  const recordClosed = phase?.recordClosed === true;
  const stubSaved = phase?.stubSaved === true;
  const ok = !error && applied && worktreeRemoved && (!closeRequired || (recordClosed && stubSaved));
  return { action: 'merge', name: record.name, ok, recordCloseRequired: closeRequired, applied, worktreeRemoved,
    recordClosed, stubSaved, mergedFiles: phase?.files ?? [], stage: phase?.stage ?? 'preflight',
    summary: error ? error.message : 'The worktree changes were merged and the isolated tree was removed.',
    ...(error ? { error, recoveryPath: phase?.isolation?.tree ?? record.worktreePath,
      ...(phase?.isolation ? { recoveryPaths: [phase.isolation.lane, record.worktreePath] } : {}) } : {}) };
}

/**
 * Runs under the caller's member lock. The caller owns authorization, task
 * identity, durable CAS, and closing/restoring the active roster row.
 */
export async function mergeScopedWorktree({
  record, target, options = {}, closeRequired, journal, recheck, atomicClose,
  ownership = new Map(record.worktreeArtifacts), checkpoint, signal,
}) {
  let phase = record.worktreeMerge;
  closeRequired = phase?.closeRequired ?? closeRequired === true;
  const check = async () => {
    if (await recheck() === false) throw worktreeError('worktree-binding-changed', 'The worktree roster binding changed.');
  };
  const save = async next => {
    await check();
    if (await journal(next) === false) throw worktreeError('worktree-binding-changed', 'The roster rejected the worktree journal.');
    phase = next;
    return next;
  };
  const step = (name, fields) => checkpoint?.(name, { phase, ...fields });
  try {
    await check();
    const root = await gitRoot(record.repoRoot ?? record.rootWorkspace ?? options.workspace);
    const destination = await gitRoot(target);
    const common = await commonDir(root);
    if ((record.workdirBinding?.checkout && !samePath(destination, record.workdirBinding.checkout.root))
        || !samePath(common, await commonDir(destination)) || samePath(destination, record.worktreePath)) {
      throw retained('The destination and source do not have a verified shared Git repository.');
    }
    if (phase && (phase.version !== 2 || !samePath(phase.path, record.worktreePath) || !samePath(phase.target, destination))) {
      throw retained('The existing journal has a different worktree binding or an unsupported version.');
    }
    return await withWorktreeLock(root, () => withWorktreeFilesystem(async fs => {
      await check();
      let junctions;
      if (!phase?.applied && !phase?.worktreeRemoved) {
        if (phase?.stage === 'applying') {
          if (!await applicationMatches(phase)) {
            throw worktreeError('worktree-apply-unknown', 'The earlier application cannot be proved; it will not be replayed.');
          }
          await save({ ...phase, stage: 'applied', applied: true });
        } else {
          const identity = await worktreeIdentity(record, { ...options, requireIdentity: true });
          if (identity.missing) throw retained('The source worktree is unavailable.');
          const source = identity.worktreePath;
          const base = record.worktreeBaseHead;
          if (!fullSha(base) || await commitSha(source, base) !== base.toLowerCase()) {
            throw worktreeError('invalid-base-sha', 'The worktree has no verified original base.');
          }
          junctions = await identifyNodeModulesJunctions(identity, fs);
          const scan = await scanSource(source, base, common, root, fs, junctions);
          if (digest(scan.rootId) !== digest(identity.rootId) || digest(scan.registration.adminId) !== digest(identity.adminId)) {
            throw worktreeError('worktree-unverified', 'The source worktree identity changed while it was scanned.');
          }
          if (phase) assertSource(scan, phase.source);
          await step('after-source-scan', { source });
          const proof = sourceProof(scan);
          const newPhase = fields => ({ version: 2, key: randomUUID(), path: source, target: destination,
            closeRequired, source: proof, ...fields });
          const recheckSource = () => worktreeIdentity({ ...record, worktreeMerge: phase },
            { ...options, requireIdentity: true, expected: identity.registration });
          const fastForward = !phase && await prepareFastForward({ source, target: destination, common, scan, fs });
          if (fastForward) {
            const { from, files, before, after } = fastForward;
            await step('before-apply', { source });
            assertSource(await scanSource(source, base, common, root, fs, junctions), proof);
            if (await commitSha(destination, 'HEAD') !== from || !await trackedClean(destination)
                || await workspaceEvidence(destination, files) !== before) {
              throw worktreeError('worktree-apply-unknown', 'The destination changed before application.');
            }
            await recheckSource();
            await save(newPhase({ files, before, after, targetHead: scan.head, stage: 'applying' }));
            await git(destination, [...noHooks, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', scan.head]);
            await step('after-apply', { source });
            if (!await applicationMatches(phase)) {
              throw worktreeError('worktree-apply-unknown', 'The fast-forward could not be verified in the target worktree and index.');
            }
          } else {
            const prepared = await privateScratch(common, fs, async scratch => {
              await step('before-stage', { source });
              assertSource(await scanSource(source, base, common, root, fs, junctions), proof);
              const { trial, ...snapshot } = await buildPatch({ source, target: destination, common, scan, scratch, fs });
              const evidence = phase ? {} : snapshot.files.length ? await trial() : { after: await workspaceEvidence(destination, []) };
              return { ...snapshot, evidence };
            });
            const { files, patch, sourceTree, indexTree, patchSha, evidence } = prepared;
            if (!phase) {
              await save(newPhase({ files, sourceTree, indexTree, patchSha, stage: 'prepared', ...evidence }));
            } else if (patchSha !== phase.patchSha || sourceTree !== phase.sourceTree || indexTree !== phase.indexTree
                || digest(files) !== digest(phase.files)) throw retained('The prepared patch no longer matches its journal.');

            if (files.length) {
              await step('before-apply', { source });
              assertSource(await scanSource(source, base, common, root, fs, junctions), phase.source);
              if (await workspaceEvidence(destination, files) !== phase.before) {
                throw worktreeError('worktree-apply-unknown', 'The destination changed before application.');
              }
              const apply = applyArgs(phase.threeWay);
              const opts = { env: noGitRefresh(), input: patch };
              await git(destination, [...apply, '--check', '-'], opts);
              await recheckSource();
              await save({ ...phase, stage: 'applying' });
              await git(destination, [...apply, '-'], opts);
              await step('after-apply', { source });
              if (!await applicationMatches(phase)) {
                throw worktreeError('worktree-apply-unknown', 'The application could not be verified in the target worktree and index.');
              }
            }
          }
          await save({ ...phase, stage: 'applied', applied: true });
        }
      }
      if (!phase.worktreeRemoved) {
        await reclaimWorktree({ root, common, options: { ...options, record }, fs, state: () => phase, save, check, step, ownership, junctions });
      }
      await step('before-close', {});
      await check();
      await assertWorktreeRemoved(root, phase);
      if (!await applicationMatches(phase)) {
        throw worktreeError('worktree-apply-unknown', 'The destination changed before the roster was closed.');
      }
      const complete = { ...phase, recordClosed: closeRequired, stubSaved: closeRequired,
        stage: closeRequired ? 'recordClosed' : 'complete' };
      const result = receipt(record, complete, closeRequired);
      const closed = await atomicClose({ phase, receipt: result });
      if (closed === false || (closeRequired && (!closed?.recordClosed || !closed.stubSaved))) {
        throw worktreeError('worktree-record-close-failed', 'The worktree was removed, but the roster and stub were not committed.');
      }
      return result;
    }), { operation: 'merge', signal });
  } catch (error) {
    if (!phase && ['worktree-merge-conflict', 'worktree-busy'].includes(error?.code)) throw error;
    const safe = typeof error?.code === 'string' && /^(?:worktree-|invalid-base-sha|agent-running|permission-denied)/.test(error.code)
      ? { code: error.code, message: error.message, ...(error.operation ? { operation: error.operation, nativeCode: error.nativeCode } : {}) }
      : { code: 'worktree-io-failed', message: 'A filesystem, Git, or journal operation failed. The recorded recovery path was retained.' };
    return receipt(record, phase, closeRequired, safe);
  }
}
