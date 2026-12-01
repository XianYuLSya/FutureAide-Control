import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { checkWorkerCapacity, getWorkerCapacitySnapshot, reserveWorkerSlot, spawnHeadlessWorker,
  withWorkerAdmission } from '../src/process-cage.mjs';

const mib = 1024 ** 2;
const gib = 1024 ** 3;

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-cage-priority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const memoryBlocked = requiredMB => ({
  code: 'worker-capacity', reason: 'memory', notSent: true, retryableRead: true,
  detail: { freeMemoryMB: requiredMB - 1, requiredMB },
});

test('capacity snapshots expose adaptive, configured and active slot limits', async t => {
  const root = await fixture(t);
  const options = { root, freeMemory: () => 1536 * mib + 512 };
  for (const [totalGiB, maxRunning] of [[8, 32], [21.5, 64], [64, 192], [96, 192]]) {
    assert.deepEqual(await getWorkerCapacitySnapshot({}, { ...options, totalMemory: () => totalGiB * gib }), {
      freeMemoryMB: 1536, totalMemoryMB: totalGiB * 1024, runningCount: 0, maxRunning, minFreeMemoryMB: 2048,
    });
  }
  await assert.rejects(readFile(path.join(root, 'slots.sqlite')), { code: 'ENOENT' });
  const config = { maxGlobalRunning: 1, minFreePhysicalMemoryMB: 1024 };
  const held = await withWorkerAdmission({ directory: root, config, managedResources: true }, { workerAdmission: options },
    () => getWorkerCapacitySnapshot({ ...config, maxGlobalRunning: 80 }, options));
  assert.deepEqual(held, {
    freeMemoryMB: 1536, totalMemoryMB: Math.floor(totalmem() / mib), runningCount: 1, maxRunning: 1, minFreeMemoryMB: 1024,
  });
  const released = await getWorkerCapacitySnapshot(config, options);
  assert.equal(released.runningCount, 0);
  assert.equal(released.maxRunning, 1);
});

test('a full capacity snapshot preserves a queued receipt while an admission writer holds BEGIN IMMEDIATE', async t => {
  const root = await fixture(t);
  const config = { maxGlobalRunning: 1 };
  const options = { root, freeMemory: () => 4096 * mib, totalMemory: () => 32 * gib };
  const input = { directory: root, config, managedResources: true };
  const receipt = { requestId: 'queued-worker', state: 'queued' };
  const returned = await withWorkerAdmission(input, { workerAdmission: options }, async () => {
    await assert.rejects(reserveWorkerSlot(config, options), { code: 'worker-capacity', reason: 'slots' });
    const receiptPath = path.join(root, 'receipt.json');
    await writeFile(receiptPath, JSON.stringify(receipt));

    const writer = new DatabaseSync(path.join(root, 'slots.sqlite'));
    try {
      writer.exec('BEGIN IMMEDIATE; UPDATE worker_slots SET running_limit=4');
      writer.prepare('INSERT INTO worker_slots (slot, token, pid, expires, running_limit) VALUES (2, ?, ?, ?, 4)')
        .run('uncommitted', process.pid, Date.now() + 60_000);
      assert.equal(writer.prepare('SELECT COUNT(*) AS count FROM worker_slots').get().count, 2);
      const capacity = await getWorkerCapacitySnapshot({ ...config, maxGlobalRunning: 4 }, options);
      assert.deepEqual(capacity, {
        freeMemoryMB: 4096, totalMemoryMB: 32768, runningCount: 1, maxRunning: 1, minFreeMemoryMB: 2048,
      });
      writer.exec('ROLLBACK');
      return JSON.parse(await readFile(receiptPath, 'utf8'));
    } finally { writer.close(); }
  });
  assert.deepEqual(returned, receipt);
});

test('an exclusive database lock leaves the slot count unavailable while memory stays current', async t => {
  const root = await fixture(t);
  const config = { maxGlobalRunning: 1 };
  const snapshotConfig = { maxGlobalRunning: 4 };
  const options = { root, freeMemory: () => 3456 * mib, totalMemory: () => 32 * gib };
  const input = { directory: root, config, managedResources: true };
  await withWorkerAdmission(input, { workerAdmission: options }, async () => {
    const writer = new DatabaseSync(path.join(root, 'slots.sqlite'));
    try {
      writer.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
      assert.deepEqual(await getWorkerCapacitySnapshot(snapshotConfig, options), {
        freeMemoryMB: 3456, totalMemoryMB: 32768, runningCount: null, maxRunning: 4, minFreeMemoryMB: 2048,
      });
      writer.exec('ROLLBACK');
      const { runningCount, maxRunning } = await getWorkerCapacitySnapshot(snapshotConfig, options);
      assert.deepEqual({ runningCount, maxRunning }, { runningCount: 1, maxRunning: 1 });
    } finally { writer.close(); }
  });
});

test('the snapshot ignores expired reservations and leaves reaping to admission', async t => {
  const root = await fixture(t);
  const options = { root, freeMemory: () => 4096 * mib };
  const config = { maxGlobalRunning: 1 };
  await reserveWorkerSlot(config, options);
  const db = new DatabaseSync(path.join(root, 'slots.sqlite'));
  try {
    db.exec('UPDATE worker_slots SET expires=1');
    assert.equal((await getWorkerCapacitySnapshot(config, options)).runningCount, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM worker_slots').get().count, 1);
    await checkWorkerCapacity(config, options);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM worker_slots').get().count, 0);
  } finally { db.close(); }
});

test('loaded config uses physical memory defaults and preserves base and profile overrides', async t => {
  const root = await fixture(t);
  const filename = path.join(root, 'config.json');
  const defaults = await loadConfig(filename);
  assert.equal(defaults.maxGlobalRunning, Math.min(192, Math.max(32, Math.floor(totalmem() / gib * 3))));
  assert.equal(defaults.minFreePhysicalMemoryMB, 2048);
  await writeFile(filename, JSON.stringify({ maxGlobalRunning: 13, minFreePhysicalMemoryMB: 0 }));
  const configured = await loadConfig(filename);
  assert.equal(configured.maxGlobalRunning, 13);
  assert.equal(configured.minFreePhysicalMemoryMB, 0);
  const profiles = path.join(root, 'profiles');
  await mkdir(profiles);
  await writeFile(path.join(profiles, 'priority.json'), JSON.stringify({ workspace: root, minFreePhysicalMemoryMB: 2500 }));
  const selected = await loadConfig(filename, 'priority');
  assert.equal(selected.maxGlobalRunning, 13);
  assert.equal(selected.minFreePhysicalMemoryMB, 2500);
});

test('check and reserve use each priority memory boundary, including the zero baseline', async t => {
  const root = await fixture(t);
  let available;
  const options = { root, freeMemory: () => available };
  for (const [baseline, thresholds] of [[2048, { low: 3072, normal: 2048, high: 1280 }],
    [1024, { low: 2048, normal: 1024, high: 512 }], [0, { low: 0, normal: 0, high: 0 }]]) {
    const config = { minFreePhysicalMemoryMB: baseline };
    for (const [priority, requiredMB] of Object.entries(thresholds)) {
      available = requiredMB * mib - 1;
      await assert.rejects(checkWorkerCapacity(config, { ...options, priority }), memoryBlocked(requiredMB));
      await assert.rejects(reserveWorkerSlot(config, { ...options, priority }), memoryBlocked(requiredMB));
      available++;
      await checkWorkerCapacity(config, { ...options, priority });
      await withWorkerAdmission({ directory: root, config, managedResources: true, priority }, { workerAdmission: options },
        (_, { admission }) => assert.equal(admission.priority, priority));
    }
  }
});

test('spawn applies the selected priority to the last memory check and releases the reserved slot', async t => {
  const root = await fixture(t);
  const config = { maxGlobalRunning: 1 };
  const available = 2500 * mib;
  const options = { root, freeMemory: () => available };
  const admission = await reserveWorkerSlot(config, { ...options, priority: 'high' });
  for (const filename of ['state.json', 'turn.json', 'owner.json']) await writeFile(path.join(root, filename), '{}');
  await assert.rejects(spawnHeadlessWorker(path.join(root, 'worker.mjs'), root, { admission, priority: 'low' }), {
    code: 'worker-capacity', reason: 'memory', notSent: true,
    detail: { freeMemoryMB: 2500, requiredMB: 3072 },
  });
  for (const filename of ['state.json', 'turn.json', 'owner.json']) {
    await assert.rejects(readFile(path.join(root, filename)), { code: 'ENOENT' });
  }
  await checkWorkerCapacity(config, options);
});
