import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { cleanupCommand } from '../src/cleanup-command.mjs';
import { reclaimRosterPages, RosterStore } from '../src/roster-store.mjs';

const pragma = (db, name) => db.prepare('PRAGMA ' + name).get()[name];

async function fixture(t, legacy = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-v25-reclaim-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const state = path.join(root, 'state');
  const config = path.join(root, 'config.json');
  const filename = path.join(state, 'roster.sqlite');
  const backupFile = path.join(root, 'pre-maintenance.sqlite');
  const bytes = '{ "unknown": {"nested":true}, "agentAutoCleanup":true }\n';
  await mkdir(state);
  await writeFile(config, bytes);
  if (legacy) {
    const db = new DatabaseSync(filename);
    db.exec('PRAGMA auto_vacuum=NONE; CREATE TABLE disposable (payload);');
    db.close();
  }
  const store = new RosterStore(filename);
  const record = { ownerId: 'owner', agentId: 'agent', name: 'builder1', target: 'codex-cli',
    state: 'completed', sessionId: 'session', task: { taskId: 'task', reports: [] } };
  store.saveOwner({ ownerId: 'owner', workspace: root });
  store.insert(record);
  const taskKey = store.saveTaskKey('owner', 'agent', 'request', 'task');
  store.db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS disposable(payload)');
  const emptyPages = () => store.db.exec('BEGIN; INSERT INTO disposable VALUES(zeroblob(4000000)); DELETE FROM disposable; COMMIT;');
  function verify(db) {
    assert.equal(pragma(db, 'quick_check'), 'ok');
    assert.equal(db.prepare('SELECT task FROM task_keys WHERE key=?').get(taskKey).task, 'task');
    assert.equal(db.prepare('SELECT count(*) AS n FROM agents').get().n, 1);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='agents_lifecycle_v2'").get());
  }
  const readStatus = () => cleanupCommand('status', { config });
  return { config, filename, backupFile, store, record, bytes, emptyPages, verify, readStatus };
}

test('X05 a new roster reclaims a bounded number of free pages and retries after a pinned WAL reader', async t => {
  const f = await fixture(t);
  const { store, record } = f;
  try {
    assert.equal(pragma(store.db, 'auto_vacuum'), 2);
    f.emptyPages();
    const original = pragma(store.db, 'freelist_count');
    assert.ok(original > 128);
    store.save({ ...record, state: 'running' });
    assert.deepEqual(reclaimRosterPages(f.filename), { reclaimed: 0, reason: 'roster-active' });
    assert.equal(pragma(store.db, 'freelist_count'), original);
    store.save(record);
    assert.equal(store.claimLease('agent', 'foreign-holder', 60000), true);
    assert.deepEqual(reclaimRosterPages(f.filename), { reclaimed: 0, reason: 'roster-active' });
    assert.equal(store.lease('agent').holder, 'foreign-holder');
    store.releaseLease('agent', 'foreign-holder');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO disposable VALUES(1)');

    const reader = new DatabaseSync(f.filename, { readOnly: true });
    try {
      reader.exec('BEGIN');
      assert.equal(reader.prepare('SELECT payload FROM disposable').get().payload, 1);
      store.db.exec('DELETE FROM disposable');
      assert.deepEqual(reclaimRosterPages(f.filename), { reclaimed: 0, reason: 'database-busy' });
      assert.equal(reader.prepare('SELECT payload FROM disposable').get().payload, 1);
    } finally { reader.close(); }

    const before = pragma(store.db, 'page_count');
    const diskBytes = (await stat(f.filename)).size;
    const reclaimed = reclaimRosterPages(f.filename);
    assert.equal(reclaimed.reclaimed, 128);
    assert.equal(reclaimed.checkpointPending, false);
    assert.equal(pragma(store.db, 'freelist_count'), original - 128);
    assert.ok(pragma(store.db, 'page_count') < before);
    assert.ok((await stat(f.filename)).size < diskBytes);
    assert.ok(store.claimLease('idle-monitor', 'maintenance-monitor', 60000));
    assert.ok(store.claimLease('idle-monitor:ready', 'maintenance-monitor', 60000));
    assert.ok(store.claimLease('idle-monitor:pid', 'maintenance-monitor:' + process.pid + ':proof', 60000));
    assert.equal(reclaimRosterPages(f.filename, { monitorPid: process.pid }).reclaimed, 128);
    assert.equal(store.lease('idle-monitor').holder, 'maintenance-monitor');
    f.verify(store.db);
    assert.equal(await readFile(f.config, 'utf8'), f.bytes);
  } finally { store.close(); }
});

test('X05 legacy conversion needs offline access and a verified backup, and status performs no writes', async t => {
  const f = await fixture(t, true);
  const { store } = f;
  const version = () => pragma(store.db, 'data_version');
  try {
    assert.equal(pragma(store.db, 'auto_vacuum'), 0);
    f.emptyPages();
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const pages = pragma(store.db, 'freelist_count');
    assert.ok(pages > 128);
    const before = [await readFile(f.filename), await readFile(f.filename + '-wal'), version()];
    await f.readStatus();
    await f.readStatus();
    assert.deepEqual([await readFile(f.filename), await readFile(f.filename + '-wal'), version()], before);
    store.claimLease('idle-monitor', 'stale-holder', -60000);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const stale = [await readFile(f.filename), await readFile(f.filename + '-wal'), version()];
    await f.readStatus();
    assert.deepEqual([await readFile(f.filename), await readFile(f.filename + '-wal'), version()], stale);
    assert.notDeepEqual(stale[0], before[0]);
    assert.deepEqual(reclaimRosterPages(f.filename), { reclaimed: 0, reason: 'offline-conversion-required' });
    assert.deepEqual(reclaimRosterPages(f.filename, { backupFile: f.backupFile }), { reclaimed: 0, reason: 'database-busy' });
    assert.equal(pragma(store.db, 'freelist_count'), pages);
    await assert.rejects(stat(f.backupFile), { code: 'ENOENT' });
  } finally { store.close(); }
  const originalBytes = (await stat(f.filename)).size;
  const result = await cleanupCommand('reclaim', { config: f.config, output: f.backupFile });
  assert.ok(result.converted && result.reclaimed > 0);
  assert.ok((await stat(f.filename)).size < originalBytes);
  const old = new DatabaseSync(f.backupFile, { readOnly: true });
  const current = new DatabaseSync(f.filename, { readOnly: true });
  try {
    f.verify(old);
    f.verify(current);
    assert.equal(pragma(old, 'auto_vacuum'), 0);
    assert.equal(pragma(current, 'auto_vacuum'), 2);
    assert.equal(pragma(current, 'journal_mode'), 'wal');
    assert.equal(pragma(current, 'freelist_count'), 0);
  } finally {
    old.close();
    current.close();
  }
  assert.equal(await readFile(f.config, 'utf8'), f.bytes);
});
