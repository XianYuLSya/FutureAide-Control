import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProfile, loadConfig, maintenanceConfigPath } from '../src/config.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'bridge-binding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('maintenance config selects installed root unless explicitly overridden', async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, '.runtime'));
  const installed = path.join(root, '.runtime', 'config.json');
  await writeFile(installed, '{}');
  const env = process.env;
  const saved = Object.fromEntries(['FUTUREAIDE_CONFIG', 'DSH_CONTROL_CONFIG'].map(key => [key, env[key]]));
  try {
    delete env.FUTUREAIDE_CONFIG;
    delete env.DSH_CONTROL_CONFIG;
    assert.equal(await maintenanceConfigPath(undefined, root), installed);
    assert.equal(await maintenanceConfigPath('explicit.json', root), 'explicit.json');
    await assert.rejects(maintenanceConfigPath(undefined, path.join(root, 'not-installed')), /configuration not found/);
    env.DSH_CONTROL_CONFIG = 'retired-environment.json';
    assert.equal(await maintenanceConfigPath(undefined, root), installed);
    env.FUTUREAIDE_CONFIG = 'environment.json';
    assert.equal(await maintenanceConfigPath(undefined, root), undefined);
    assert.equal(await maintenanceConfigPath('explicit.json', root), 'explicit.json');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete env[key]; else env[key] = value;
    }
  }
});

test('named profiles select isolated current state and preserve old host state on disk', async t => {
  const root = await fixture(t);
  const configFile = path.join(root, 'config.json');
  const legacy = path.join(root, 'legacy-managed');
  const oldHost = path.join(root, 'old-host');
  const original = JSON.stringify({ target: 'dsh', dshDataRoot: oldHost, managedStateDirectory: legacy });
  await writeFile(configFile, original);
  await mkdir(legacy);
  const sentinel = path.join(legacy, 'retained.txt');
  await writeFile(sentinel, 'owner data');
  await createProfile({ profile: 'fixture', workspace: root }, configFile);
  const selected = await loadConfig(configFile, 'fixture');
  assert.equal(selected.stateDirectory, path.join(root, 'state', 'profiles', 'fixture'));
  assert.equal(selected.managedStateDirectory, undefined);
  assert.equal(selected.dshDataRoot, undefined);
  const saved = JSON.parse(await readFile(path.join(root, 'profiles', 'fixture.json'), 'utf8'));
  assert.equal(saved.managedStateDirectory, undefined);
  assert.equal(await readFile(configFile, 'utf8'), original);
  assert.equal(await readFile(sentinel, 'utf8'), 'owner data');
});

test('a duplicate current profile binding fails without changing either configuration', async t => {
  const root = await fixture(t);
  const configFile = path.join(root, 'config.json');
  const original = JSON.stringify({ workspace: root, timeoutMs: 1234 });
  await writeFile(configFile, original);
  const one = path.join(root, 'workspace-one');
  const two = path.join(root, 'workspace-two');
  const input = { profile: 'same', workspace: one };
  await createProfile(input, configFile);
  const profile = path.join(root, 'profiles', 'same.json');
  const before = await readFile(profile);
  await assert.rejects(createProfile({ ...input, workspace: two }, configFile), /already exists/);
  assert.equal((await loadConfig(configFile, 'same')).workspace, one);
  assert.deepEqual(await readFile(profile), before);
  assert.equal(await readFile(configFile, 'utf8'), original);
});

test('retired host binding text cannot retarget the current profile or change its bytes', async t => {
  const root = await fixture(t);
  const configFile = path.join(root, 'config.json');
  await writeFile(configFile, '{}');
  const profile = path.join(root, 'profiles', 'fixture.json');
  await createProfile({ profile: 'fixture', workspace: root }, configFile);
  const original = await readFile(profile, 'utf8');
  const legacy = { hostBridgeFile: 'unused', managedStateDirectory: 'unused' };
  const mixed = JSON.stringify({ ...JSON.parse(original), ...legacy }, null, 2);
  await writeFile(profile, mixed);
  const active = await loadConfig(configFile, 'fixture');
  assert.equal(active.workspace, root);
  assert.notEqual(active.hostBridgeFile, legacy.hostBridgeFile);
  assert.equal(active.hostBridgeFile, path.join(root, 'state', 'futureaide-local.json'));
  assert.equal(active.managedStateDirectory, undefined);
  assert.equal(await readFile(profile, 'utf8'), mixed);
});
