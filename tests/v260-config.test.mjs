import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { loadConfig, loadManagedRosterConfig } from '../src/config.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { CURRENT_SURFACE } from '../src/tool-contract.mjs';

test('dispatch ignores legacy configuration and honors explicit model and effort', { timeout: 15000 }, async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'v260-roles-'));
  const teamConfigPath = path.join(workspace, "roles.md");
  await writeFile(teamConfigPath, "Ignored legacy configuration");
  const models = ['gpt-6.1-terra', 'gpt-6.2-sol'];
  const deliveries = [];
  const adapter = (record, deps) => ({
    probe: async () => ({ identity: { application: record.target }, methods: BACKEND_METHODS,
      treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: record.sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    turn: async () => ({ state: 'running', correlation: 'request-id' }),
    selectModel: async () => ({ accepted: true }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
    model: async () => ({ provider: 'openai', model: models[0] }),
    models: async () => ({ groups: [{ id: 'openai', models: models.map(id => ({
      id, reasoningEfforts: ['medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium',
    })) }], default: { provider: 'openai', model: models[0] }, routableProviders: ['openai'] }),
    observe: async () => {
      const live = deps.load();
      return { sessionId: live.sessionId, taskId: live.task?.taskId, running: false,
        throughSeq: 0, reports: [], questions: [], changes: [], tree: { settled: true, running: false, nodes: [] } };
    },
    deliver: async input => {
      deliveries.push([record.target, input.model?.model, input.model?.reasoningEffort, input.timeoutMs]);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
  });
  const service = createScopedAgents({
    workspace, stateDirectory: path.join(workspace, 'state'), teamConfigPath, timeoutTiers: { low: 35, medium: null },
    agentAutoCleanup: false, idleSessionCleanup: false, antigravityColdStartMonitor: false,
  }, { startSharedMonitor: async () => true,
    backendAdapters: { 'codex-cli': adapter, 'claude-cli': adapter } });
  t.after(async () => {
    try {
      await service.drainPolls();
    } finally {
      service.close();
      await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  const run = async args => {
    const extra = { [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'v260-config', workspace },
      contract: '2.6' };
    const result = await service.run({ message: 'Check the member selection', ...args }, extra, { surface: CURRENT_SURFACE });
    assert.ok(result.taskKey, JSON.stringify(result));
    const member = service.store.list().find(record => record.name === result.name);
    await service.poll(member.agentId);
  };

  await run({ name: 'sample1' });
  await run({ name: 'sample2', timeout: 'medium' });
  await run({ name: 'sample3', timeout: 300 });
  await run({ name: 'sample4', model: models[1], effort: 'xhigh', timeout: 'max' });
  assert.deepEqual(deliveries, [
    ['codex-cli', models[0], 'xhigh', undefined],
    ['codex-cli', models[0], 'xhigh', undefined],
    ['codex-cli', models[0], 'xhigh', undefined],
    ['codex-cli', models[1], 'xhigh', undefined],
  ]);
});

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

test('requireProxy defaults to true and preserves explicit base and profile values', async t => {
  const { workspace, base, profile } = await resourceFixture(t);
  await writeFile(profile, JSON.stringify({ workspace }));
  assert.equal((await loadConfig(base)).requireProxy, true);
  assert.equal((await loadConfig(base, 'local')).requireProxy, true);
  await writeFile(base, JSON.stringify({ requireProxy: false }));
  assert.equal((await loadConfig(base)).requireProxy, false);
  const inherited = await loadConfig(base, 'local');
  assert.equal(inherited.requireProxy, false);
  const roster = path.join(inherited.stateDirectory, 'roster.sqlite');
  assert.equal((await loadManagedRosterConfig(base, roster)).requireProxy, false);
  await writeFile(profile, JSON.stringify({ workspace, requireProxy: true }));
  assert.equal((await loadConfig(base, 'local')).requireProxy, true);
  await writeFile(base, JSON.stringify({ requireProxy: true }));
  await writeFile(profile, JSON.stringify({ workspace, requireProxy: false }));
  assert.equal((await loadConfig(base, 'local')).requireProxy, false);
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
