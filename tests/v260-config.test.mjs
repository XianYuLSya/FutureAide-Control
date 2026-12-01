import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, loadManagedRosterConfig } from '../src/config.mjs';

const resourceDefaults = {
  cpuHardCapPercent: 85,
  maxGlobalRunning: Math.min(192, Math.max(32, Math.floor(totalmem() / 1024 ** 3 * 3))),
  minFreePhysicalMemoryMB: 2048,
  workerActiveProcessLimit: 48,
  workerMemoryLimitMB: 4096,
};

function resourceSettings(config) {
  return Object.fromEntries(Object.keys(resourceDefaults).map(field => [field, config[field]]));
}

async function resourceFixture(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'v260-limits-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 4 }));
  const base = path.join(workspace, 'config.json');
  const profiles = path.join(workspace, 'profiles');
  const profile = path.join(profiles, 'local.json');
  await mkdir(profiles);
  return { workspace, base, profile };
}

test('resource limits default for missing config and older base and profile files', async t => {
  const { workspace, base, profile } = await resourceFixture(t);
  assert.deepEqual(resourceSettings(await loadConfig(base)), resourceDefaults);
  await writeFile(profile, JSON.stringify({ workspace }));
  assert.deepEqual(resourceSettings(await loadConfig(base, 'local')), resourceDefaults);
  await writeFile(base, JSON.stringify({ idleSessionCleanup: false }));
  const loaded = await loadConfig(base, 'local');
  assert.deepEqual(resourceSettings(loaded), resourceDefaults);
  assert.equal(loaded.idleSessionCleanup, false);
});

test('base config and named profiles apply independent resource overrides', async t => {
  const { workspace, base, profile } = await resourceFixture(t);
  const baseLimits = {
    cpuHardCapPercent: 1, maxGlobalRunning: 24, minFreePhysicalMemoryMB: 3072,
    workerActiveProcessLimit: 36, workerMemoryLimitMB: 5120,
  };
  const overrides = { cpuHardCapPercent: 100, minFreePhysicalMemoryMB: 0, workerMemoryLimitMB: 1 };
  await writeFile(base, JSON.stringify(baseLimits));
  await writeFile(profile, JSON.stringify({ workspace, ...overrides }));
  assert.deepEqual(resourceSettings(await loadConfig(base)), baseLimits);
  const selected = await loadConfig(base, 'local');
  assert.deepEqual(resourceSettings(selected), { ...baseLimits, ...overrides });
  const roster = path.join(selected.stateDirectory, 'roster.sqlite');
  assert.deepEqual(resourceSettings(await loadManagedRosterConfig(base, roster)), resourceSettings(selected));
});

test('resource limits preserve counts and MiB above uint32 through base and profile loading', async t => {
  const { workspace, base, profile } = await resourceFixture(t);
  const wide = 2 ** 32;
  const baseLimits = {
    maxGlobalRunning: wide, minFreePhysicalMemoryMB: wide,
    workerActiveProcessLimit: wide - 1, workerMemoryLimitMB: wide,
  };
  await writeFile(base, JSON.stringify(baseLimits));
  assert.deepEqual(resourceSettings(await loadConfig(base)), { ...resourceDefaults, ...baseLimits });

  const overrides = {
    maxGlobalRunning: Number.MAX_SAFE_INTEGER, minFreePhysicalMemoryMB: 0,
    workerMemoryLimitMB: Math.floor(Number.MAX_SAFE_INTEGER / 1024 ** 2),
  };
  await writeFile(profile, JSON.stringify({ workspace, ...overrides }));
  assert.deepEqual(resourceSettings(await loadConfig(base, 'local')), { ...resourceDefaults, ...baseLimits, ...overrides });
});

test('base and profile reject invalid resource settings with the offending field', async t => {
  const { workspace, base, profile } = await resourceFixture(t);
  const invalid = {
    cpuHardCapPercent: [0, 101, 85.5, '85'],
    maxGlobalRunning: [0, -1, 2.5, null, Number.MAX_SAFE_INTEGER + 1],
    minFreePhysicalMemoryMB: [-1, 0.5, '4096', 2 ** 33],
    workerActiveProcessLimit: [0, 1.5, 2 ** 32],
    workerMemoryLimitMB: [0, null, 2 ** 33],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      await writeFile(base, JSON.stringify({ [field]: value }));
      await assert.rejects(loadConfig(base), { message: new RegExp(`^${field} must be an integer`) });
    }
  }
  await writeFile(base, '{}');
  for (const [field, [value]] of Object.entries(invalid)) {
    await writeFile(profile, JSON.stringify({ workspace, [field]: value }));
    await assert.rejects(loadConfig(base, 'local'), { message: new RegExp(`^${field} must be an integer`) });
  }
});
