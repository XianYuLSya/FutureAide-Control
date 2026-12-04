import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { checkWorkerCapacity, getWorkerCapacitySnapshot, isProcessAlive, lowerBackgroundProcessPriority,
  queryWin32ProcessPriorities, reserveWorkerSlot, spawnHeadlessWorker,
  withWorkerAdmission } from '../src/process-cage.mjs';

const cageModuleUrl = pathToFileURL(fileURLToPath(new URL('../src/process-cage.mjs', import.meta.url))).href;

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

async function waitUntil(predicate, { timeoutMs = 10000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`);
    await delay(intervalMs);
  }
}

test('spawnHeadlessWorker applies 3-tier Windows SchedulingClass, ProcessIoPriority and ProcessMemoryPriority with grandchild inheritance',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const root = await fixture(t);
    const owned = new Set();
    t.after(async () => {
      for (const pid of owned) {
        if (isProcessAlive(pid)) {
          try { process.kill(pid); } catch { /* ignore */ }
        }
      }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && [...owned].some(pid => isProcessAlive(pid))) {
        await delay(25);
      }
    });

    const slotRoot = path.join(root, 'slots');
    const workerScript = path.join(root, 'tier-worker.mjs');
    await writeFile(workerScript, [
      `import { spawn } from 'node:child_process';`,
      `import { existsSync, renameSync, writeFileSync } from 'node:fs';`,
      `import path from 'node:path';`,
      `import { setTimeout as delay } from 'node:timers/promises';`,
      `import { attachCurrentProcessToJobCage } from ${JSON.stringify(cageModuleUrl)};`,
      `const directory = process.argv.at(-1);`,
      `const at = name => path.join(directory, name);`,
      `const limits = await attachCurrentProcessToJobCage();`,
      `const grandchild = spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", at('grandchild.pid')], { stdio: 'ignore', windowsHide: true });`,
      `grandchild.unref();`,
      `while (!existsSync(at('grandchild.pid')) && grandchild.exitCode === null) await delay(20);`,
      `writeFileSync(at('ready.tmp'), JSON.stringify({ workerPid: process.pid, grandchildPid: grandchild.pid, cagePid: limits.cagePid ?? null }));`,
      `renameSync(at('ready.tmp'), at('ready.json'));`,
      `const deadline = Date.now() + 8000;`,
      `while (!existsSync(at('stop')) && Date.now() < deadline) await delay(25);`,
      `if (!limits.ok) { try { grandchild.kill(); } catch {} }`,
      `process.exit(0);`,
    ].join('\n'), 'utf8');

    const tiers = [
      ['high', { treeSchedulingClass: 4, treePriorityClass: 0x4000, priorityClass: 0x4000, ioPriority: 1, pagePriority: 3 }],
      ['normal', { treeSchedulingClass: 2, treePriorityClass: 0x40, priorityClass: 0x40, ioPriority: 1, pagePriority: 2 }],
      ['low', { treeSchedulingClass: 0, treePriorityClass: 0x40, priorityClass: 0x40, ioPriority: 0, pagePriority: 1 }],
    ];

    for (const [tier, expected] of tiers) {
      const turnDir = path.join(root, `turn-${tier}`);
      await mkdir(turnDir, { recursive: true });
      const admission = await reserveWorkerSlot({ maxGlobalRunning: 8 }, { root: slotRoot, freeMemory: () => 8 * gib, priority: tier });
      const { pid: workerPid } = await spawnHeadlessWorker(workerScript, turnDir, { admission, priority: tier });
      owned.add(workerPid);

      const ready = await waitUntil(async () => {
        try { return JSON.parse(await readFile(path.join(turnDir, 'ready.json'), 'utf8')); } catch { return null; }
      }, { label: `${tier} worker ready` });
      owned.add(ready.grandchildPid);
      if (ready.cagePid) owned.add(ready.cagePid);

      const limits = await waitUntil(async () => {
        const raw = await readFile(path.join(turnDir, 'worker-limits.json'), 'utf8').catch(() => '');
        return raw.endsWith('\n') ? JSON.parse(raw) : null;
      }, { label: `${tier} worker-limits.json` });

      assert.equal(limits.treeSchedulingClass, expected.treeSchedulingClass, `${tier} treeSchedulingClass`);
      assert.equal(limits.treePriorityClass, expected.treePriorityClass, `${tier} treePriorityClass`);

      const workerPriorities = await queryWin32ProcessPriorities(workerPid);
      assert.deepEqual(workerPriorities, {
        priorityClass: expected.priorityClass,
        ioPriority: expected.ioPriority,
        pagePriority: expected.pagePriority,
      }, `${tier} worker kernel priorities`);

      const grandchildPriorities = await queryWin32ProcessPriorities(ready.grandchildPid);
      assert.ok(grandchildPriorities, `${tier} grandchild priorities readable`);
      assert.equal(grandchildPriorities.priorityClass, expected.priorityClass, `${tier} grandchild priorityClass`);
      assert.equal(grandchildPriorities.ioPriority, expected.ioPriority, `${tier} grandchild ioPriority`);
      assert.equal(grandchildPriorities.pagePriority, expected.pagePriority, `${tier} grandchild pagePriority`);
      if (tier === 'low') {
        assert.equal(grandchildPriorities.ioPriority, 0, 'low grandchild must inherit IoPriorityVeryLow (0)');
        assert.equal(grandchildPriorities.pagePriority, 1, 'low grandchild must inherit MEMORY_PRIORITY_VERY_LOW (1)');
      }

      await writeFile(path.join(turnDir, 'stop'), '');
      await waitUntil(() => !isProcessAlive(workerPid), { label: `${tier} worker exit` });
      await waitUntil(() => !isProcessAlive(ready.grandchildPid), { label: `${tier} grandchild exit` });
      owned.delete(workerPid);
      owned.delete(ready.grandchildPid);
      if (ready.cagePid) {
        await waitUntil(() => !isProcessAlive(ready.cagePid), { label: `${tier} cage exit` });
        owned.delete(ready.cagePid);
      }
    }
  });

test('lowerBackgroundProcessPriority lowers an auxiliary background process to BelowNormal CPU, Low I/O and BelowNormal page priority',
  { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    assert.equal(typeof lowerBackgroundProcessPriority, 'function');
    const root = await fixture(t);
    const script = path.join(root, 'aux-background.mjs');
    const readyFile = path.join(root, 'aux.ready');
    const stopFile = path.join(root, 'aux.stop');
    await writeFile(script, [
      `import { existsSync, writeFileSync } from 'node:fs';`,
      `import { setTimeout as delay } from 'node:timers/promises';`,
      `import { lowerBackgroundProcessPriority } from ${JSON.stringify(cageModuleUrl)};`,
      `const [readyPath, stopPath] = process.argv.slice(2);`,
      `lowerBackgroundProcessPriority();`,
      `writeFileSync(readyPath, String(process.pid));`,
      `const deadline = Date.now() + 8000;`,
      `while (!existsSync(stopPath) && Date.now() < deadline) await delay(25);`,
    ].join('\n'), 'utf8');

    const child = spawn(process.execPath, [script, readyFile, stopFile], {
      stdio: 'ignore',
      windowsHide: true,
    });
    t.after(async () => {
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
        await once(child, 'exit').catch(() => undefined);
      }
    });

    await waitUntil(async () => {
      try { return (await readFile(readyFile, 'utf8')).trim().length > 0; } catch { return false; }
    }, { label: 'auxiliary child ready' });

    const observed = await waitUntil(async () => {
      const current = await queryWin32ProcessPriorities(child.pid);
      return current?.priorityClass === 0x4000 && current?.ioPriority === 1 && current?.pagePriority === 3
        ? current : null;
    }, { timeoutMs: 8000, label: 'auxiliary child lowered kernel priorities' });

    assert.deepEqual(observed, {
      priorityClass: 0x4000,
      ioPriority: 1,
      pagePriority: 3,
    });

    await writeFile(stopFile, '');
    await once(child, 'exit');
  });
