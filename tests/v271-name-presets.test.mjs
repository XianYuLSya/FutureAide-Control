import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { loadConfig, matchPreset } from '../src/config.mjs';
import { agyCallbackPrompt } from '../src/agy-cli-runner.mjs';
import { claudeSystemPrompt } from '../src/claude-cli-runner.mjs';
import { codexCallbackPrompt } from '../src/codex-cli-runner.mjs';
import { activeManagedRequestId, RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { CURRENT_SURFACE } from '../src/tool-contract.mjs';
import { git } from '../src/worktree-guard.mjs';

const exec = promisify(execFile);
const message = 'Check the dispatch settings';
const presets = {
  '样': { target: 'codex-cli', model: 'alpha', effort: 'low', lifetime: 'once', worktree: false, timeout: 12 },
  '样本': { target: 'claude-cli', model: 'beta', effort: 'high', lifetime: 'persistent', worktree: false, timeout: 'medium' },
};

function offlineBackends(methods) {
  const model = { provider: 'fixture', model: 'alpha' };
  const adapter = (record, { load }) => ({
    probe: async () => ({ identity: { application: record.target }, methods, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => model,
    models: async () => ({ groups: [{ id: model.provider, models: ['alpha', 'beta']
      .map(id => ({ id, reasoningEfforts: ['low', 'high'] })) }], default: model, routableProviders: [model.provider] }),
    selectModel: async () => ({ accepted: true }),
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    observe: async () => {
      const { sessionId, task } = load();
      return { sessionId, taskId: task?.taskId, throughSeq: 0, running: false, questions: [], reports: [], changes: [],
        tree: { running: false, settled: true, nodes: [] } };
    },
    deliver: async input => ({ accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 }),
    receipt: async () => undefined,
    turn: async () => ({ state: 'running', correlation: 'request-id' }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
  });
  return { backendAdapters: { 'codex-cli': adapter, 'claude-cli': adapter }, startSharedMonitor: async () => true,
    getWorkerCapacitySnapshot: async () => ({}) };
}

async function sandbox(t, run) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-v271-presets-')));
  t.after(async () => {
    try { await run?.(); }
    finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  const workspace = path.join(directory, 'workspace');
  await mkdir(workspace);
  return { directory, workspace, configFile: path.join(directory, 'config.json') };
}

async function fixture(t, config = {}) {
  let service;
  const { directory, workspace } = await sandbox(t, async () => {
    try { await service?.drainPolls(); }
    finally { service?.close(); }
  });
  service = createScopedAgents({ workspace, stateDirectory: path.join(directory, 'state'),
    idleSessionCleanup: false, agentAutoCleanup: false, antigravityColdStartMonitor: false,
    ...config }, offlineBackends(BACKEND_METHODS));
  const extra = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'preset-tests', workspace } };
  const run = (args, caller = extra) => service.run(args, caller, { surface: CURRENT_SURFACE });
  const record = name => service.store.list().find(member => member.name === name);
  return { service, workspace, run, record };
}

function settings(record) {
  assert.ok(record);
  const { target, lifetime, workspaceMode, task } = record;
  const { model, reasoningEffort } = task.modelSelection;
  return [target, model, reasoningEffort, lifetime, workspaceMode ?? 'inherit', task.turnTimeoutMs];
}

test('single and batch dispatch choose the longest matching Unicode prefix', async t => {
  const { run, record } = await fixture(t, { presets, timeoutTiers: { medium: 47 } });
  const single = await run({ name: '样本-single', message });
  const batch = await run({ tasks: [{ name: '样本-batch', message }, { name: '样-batch', message }] });
  assert.ok(single.taskKey, JSON.stringify(single));
  assert.equal(batch.errors, undefined);
  assert.equal(batch.taskKeys.length, 2);
  const longest = ['claude-cli', 'beta', 'high', 'persistent', 'inherit', undefined];
  assert.deepEqual(settings(record('样本-single')), longest);
  assert.deepEqual(settings(record('样本-batch')), longest);
  assert.deepEqual(settings(record('样-batch')), ['codex-cli', 'alpha', 'low', 'once', 'inherit', undefined]);
});

test('explicit settings override the preset in single and batch dispatch', async t => {
  const { run, record } = await fixture(t, { presets: { sample: { ...presets['样本'], worktree: true } } });
  const explicit = { target: 'codex-cli', model: 'alpha', effort: 'low', lifetime: 'once' };
  const cases = [
    [{ worktree: false, timeout: 'max' }, 0],
    [{ workspaceMode: 'inherit', timeoutMinutes: 18 }, 18 * 60_000],
    [{ workspace_mode: 'inherit', timeout_minutes: 23 }, 23 * 60_000],
    [{ worktree: false, timeoutMs: 0 }, 0],
  ];
  const common = ['codex-cli', 'alpha', 'low', 'once', 'inherit'];
  for (const [index, [options, timeoutMs]] of cases.entries()) {
    const name = `sample-single-${index}`;
    const result = await run({ name, message, ...explicit, ...options });
    assert.ok(result.taskKey, JSON.stringify(result));
    assert.deepEqual(settings(record(name)), [...common, undefined]);
  }
  const result = await run({ ...explicit, workspaceMode: 'worktree', timeout: 'medium',
    tasks: cases.map(([options], index) => ({ name: `sample-batch-${index}`, message, ...options })) });
  assert.equal(result.errors, undefined);
  for (const [index, [, timeoutMs]] of cases.entries()) {
    assert.deepEqual(settings(record(`sample-batch-${index}`)), [...common, undefined]);
  }
  const shared = await run({ worktree: false, timeout_minutes: 9, tasks: [{ name: 'sample-shared', message }] });
  assert.equal(shared.errors, undefined);
  assert.deepEqual(settings(record('sample-shared')), ['claude-cli', 'beta', 'high', 'persistent', 'inherit', undefined]);
});

test('worktree presets participate in workspace preflight on single and batch dispatch', async t => {
  const { run, record, workspace } = await fixture(t, { presets: { sample: { target: 'codex-cli', worktree: true } } });
  const g = async args => (await git(workspace, args, { timeout: 8000 })).stdout.trim();
  await g(['init', '-q']);
  await mkdir(path.join(workspace, 'pkg'));
  await writeFile(path.join(workspace, 'pkg', 'base.txt'), 'base\n');
  await g(['add', 'pkg/base.txt']);
  await g(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base']);
  const baseSha = await g(['rev-parse', 'HEAD']);
  const single = await run({ name: 'sample-single', message, baseSha, workdir: 'pkg' });
  const batch = await run({ baseSha, workdir: 'pkg', tasks: [{ name: 'sample-batch', message }] });
  assert.ok(single.taskKey, JSON.stringify(single));
  assert.equal(batch.errors, undefined);
  assert.equal(batch.taskKeys.length, 1);
  for (const name of ['sample-single', 'sample-batch']) {
    const member = record(name);
    assert.equal(member.workspaceMode, 'worktree');
    assert.equal(member.worktreeBaseHead, baseSha);
    assert.equal(path.basename(member.workspace), 'pkg');
    assert.notEqual(member.workspace, path.join(workspace, 'pkg'));
  }
});

test('continuing a member by team path preserves its binding and accepts explicit turn settings', async t => {
  const teamPresets = {
    team: { target: 'codex-cli', lifetime: 'persistent' },
    sample: { ...presets['样本'], timeout: 17 },
  };
  const { service, run, record } = await fixture(t, { presets: teamPresets });
  const team = await run({ name: 'team', message });
  assert.ok(team.taskKey, JSON.stringify(team));
  await service.poll(record('team').agentId);
  const parent = record('team');
  const caller = { contract: '2.6', [TRUSTED_CALLER]: {
    source: 'managed-cli', callerAgentId: parent.agentId, ownerId: parent.ownerId, callerTaskId: parent.task.taskId,
    callerRequestId: activeManagedRequestId(parent.task), target: parent.target, workspace: parent.workspace,
  } };
  const first = await run({ name: 'sample-child', message }, caller);
  assert.ok(first.taskKey, JSON.stringify(first));
  const child = record('sample-child');
  assert.equal(child.parentAgentId, parent.agentId);
  assert.deepEqual(settings(child), ['claude-cli', 'beta', 'high', 'persistent', 'inherit', undefined]);
  teamPresets.sample = { ...presets['样'], worktree: true };
  const childPath = 'team/sample-child';
  const next = await run({ name: childPath, message: 'Continue' }, caller);
  assert.equal(next.reused, true, JSON.stringify(next));
  assert.equal(next.timeoutMinutes, undefined);
  const batch = await run({ tasks: [{ name: childPath, message: 'Continue with overrides', model: 'alpha', effort: 'low', timeout: 29 }] }, caller);
  assert.equal(batch.errors, undefined);
  assert.equal(batch.items[0].reused, true);
  assert.equal(batch.items[0].timeoutMinutes, undefined);
  const queued = service.store.supplement(batch.items[0].requestId);
  assert.deepEqual([queued.selection.model, queued.selection.reasoningEffort, queued.timeoutMs], ['alpha', 'low', undefined]);
  assert.deepEqual(settings(record('sample-child')), ['claude-cli', 'beta', 'high', 'persistent', 'inherit', undefined]);
  assert.equal(record('sample-child').agentId, child.agentId);
});

test('unmatched and targetless presets fall back only when the default target is enabled', async t => {
  const available = await fixture(t, { presets: { ...presets, sample: { timeout: 29 } } });
  const fallback = await available.run({ name: 'unmatched', message });
  assert.equal(fallback.target, 'codex-cli');
  assert.ok(fallback.taskKey);
  const partial = await available.run({ name: 'sample', message });
  assert.equal(partial.target, 'codex-cli');
  assert.equal(partial.timeoutMinutes, undefined);
  const disabled = await fixture(t, { disabledTargets: ['codex-cli'], presets: { ...presets, sample: { timeout: 29 } } });
  for (const args of [{ name: 'unmatched', message }, { name: 'sample', message },
    { tasks: [{ name: '样本-valid', message }, { name: 'unmatched', message }] }]) {
    await assert.rejects(disabled.run(args), {
      code: 'target-required', message: /codex-cli is disabled.*Provide target.*样.*样本.*sample/,
    });
    assert.equal(disabled.service.store.list().length, 0);
  }
  const matched = await disabled.run({ name: '样本-valid', message });
  assert.equal(matched.target, 'claude-cli');
  const explicit = await disabled.run({ name: 'sample-explicit', message, target: 'claude-cli' });
  assert.equal(explicit.timeoutMinutes, undefined);
  const noPresets = await fixture(t, { disabledTargets: ['codex-cli'] });
  await assert.rejects(noPresets.run({ name: 'unmatched', message }), {
    code: 'target-required', message: /Provide target for a new member\.$/,
  });
});

test('profile config inherits presets, replaces entries by key, and removes null entries', async t => {
  const { directory, workspace, configFile } = await sandbox(t);
  const profiles = path.join(directory, 'profiles');
  const profile = path.join(profiles, 'local.json');
  await mkdir(profiles);
  await writeFile(configFile, JSON.stringify({ workspace, presets }));
  const activePresets = Object.fromEntries(Object.entries(presets).map(([key, { timeout, ...preset }]) => [key, preset]));
  const replacement = { target: 'codex-cli' };
  for (const [scenario, overrides, expected] of [
    ['omitted presets', {}, activePresets],
    ['empty presets', { presets: {} }, activePresets],
    ['replaced entry', { presets: { '样本': replacement } }, { ...activePresets, '样本': replacement }],
    ['legacy timeout-only entry', { presets: { '样本': { timeout: 60 } } }, { ...activePresets, '样本': {} }],
    ['removed entry', { presets: { '样本': null } }, { '样': activePresets['样'] }],
  ]) {
    await writeFile(profile, JSON.stringify({ workspace, ...overrides }));
    assert.deepEqual({ ...(await loadConfig(configFile, 'local')).presets }, expected, scenario);
  }
});

test('config rejects malformed preset maps and fields', async t => {
  const { workspace, configFile } = await sandbox(t);
  for (const value of ['bad', [123], [{}], [{ name: '' }], [{ name: 'dup' }, { name: 'dup' }],
    { sample: false }, { sample: { target: 'unknown' } }, { sample: { model: 3 } },
    { sample: { effort: 3 } }, { sample: { prompt: '   ' } }, { sample: { prompt: 7 } },
    { sample: { lifetime: 'forever' } }, { sample: { worktree: 'true' } },
    { sample: { unsupported: 0 } }]) {
    await writeFile(configFile, JSON.stringify({ workspace, presets: value }));
    await assert.rejects(loadConfig(configFile), /presets|preset/i, JSON.stringify(value));
  }
});

async function cliFixture(t, cliPresets = presets) {
  const { directory, workspace, configFile } = await sandbox(t);
  await writeFile(configFile, JSON.stringify({ workspace, presets: cliPresets, idleSessionCleanup: false, agentAutoCleanup: false,
    antigravityColdStartMonitor: false }));
  const scopedUrl = new URL('../src/scoped-agents.mjs', import.meta.url).href;
  const backendUrl = new URL('../src/agent-backend.mjs', import.meta.url).href;
  const preload = path.join(directory, 'offline-cli.mjs');
  const wrapper = `
    import { createScopedAgents as create } from ${JSON.stringify(scopedUrl + '?offline')};
    import { BACKEND_METHODS } from ${JSON.stringify(backendUrl)};
    ${offlineBackends.toString()}
    export function createScopedAgents(config) {
      return create(config, offlineBackends(BACKEND_METHODS));
    }
  `;
  await writeFile(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      if (url !== ${JSON.stringify(scopedUrl)}) return nextLoad(url, context);
      return { format: 'module', source: ${JSON.stringify(wrapper)}, shortCircuit: true };
    } });
  `);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(FUTUREAIDE|CODEX|ANTIGRAVITY|AGY|CLAUDE)_/i.test(key)));
  Object.assign(env, { HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory, XDG_CONFIG_HOME: directory });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = async (name, ...flags) => {
    const { stdout } = await exec(process.execPath, ['--expose-internals', '--import', pathToFileURL(preload).href,
      cli, 'team', 'run', name, '--message', message, '--config', configFile, ...flags],
    { cwd: workspace, env, timeout: 10000, windowsHide: true });
    const result = JSON.parse(stdout);
    assert.ok(result.taskKey, stdout);
    return result;
  };
  return { run, workspace, rosterFile: path.join(directory, 'state', 'roster.sqlite') };
}

test('CLI team run uses presets from its config file and accepts explicit flags', async t => {
  const { run, rosterFile } = await cliFixture(t);
  const matched = await run('样本-cli');
  assert.equal(matched.target, 'claude-cli');
  const overridden = await run('样本-override', '--target', 'codex-cli', '--model', 'alpha', '--effort', 'low',
    '--lifetime', 'once', '--timeout-minutes', '39');
  assert.equal(overridden.target, 'codex-cli');
  const store = new RosterStore(rosterFile);
  try {
    const record = name => store.list().find(member => member.name === name);
    assert.deepEqual(settings(record('样本-cli')), ['claude-cli', 'beta', 'high', 'persistent', 'inherit', undefined]);
    assert.deepEqual(settings(record('样本-override')), ['codex-cli', 'alpha', 'low', 'once', 'inherit', undefined]);
  } finally { store.close(); }
});

test('CLI team run --no-worktree overrides a preset with worktree enabled', async t => {
  const { run, workspace, rosterFile } = await cliFixture(t, { sample: { target: 'claude-cli', worktree: true } });
  await run('sample-cli', '--no-worktree');
  const store = new RosterStore(rosterFile);
  try {
    const member = store.list().find(record => record.name === 'sample-cli');
    assert.equal(member.target, 'claude-cli');
    assert.equal(member.workspaceMode ?? 'inherit', 'inherit');
    assert.equal(member.workspace, workspace);
  } finally { store.close(); }
});

test('CLI team run continues an existing member by its 101-character team path', async t => {
  const { run, rosterFile } = await cliFixture(t);
  const parentName = `p${'a'.repeat(49)}`;
  const childName = `c${'b'.repeat(49)}`;
  await run(parentName, '--lifetime', 'persistent');
  await run(childName, '--lifetime', 'persistent');
  const store = new RosterStore(rosterFile);
  try {
    const members = store.list();
    const parent = members.find(member => member.name === parentName);
    const child = members.find(member => member.name === childName);
    store.reparentAgent(child.agentId, parent.agentId);
  } finally { store.close(); }
  const continued = await run(`${parentName}/${childName}`);
  assert.equal(continued.name, childName);
  assert.equal(continued.reused, true);
});

test('presets accept minimal array/object entries, name+number matching, and prompt injection', async t => {
  const { workspace, configFile } = await sandbox(t);
  await writeFile(configFile, JSON.stringify({
    workspace,
    presets: [
      { name: 'dev', target: 'claude-cli', model: 'beta', effort: 'high', prompt: 'Keep diffs minimal.' },
      { name: 'plain' },
    ],
  }));
  const loaded = await loadConfig(configFile);
  assert.deepEqual({ ...loaded.presets }, {
    dev: { target: 'claude-cli', model: 'beta', effort: 'high', prompt: 'Keep diffs minimal.' },
    plain: {},
  });

  const table = {
    worker: { target: 'codex-cli', prompt: 'Base worker rule.' },
    worker2: { target: 'claude-cli', prompt: 'Exact worker2 rule.' },
    '样本': { target: 'claude-cli', model: 'beta', effort: 'high', prompt: 'Focus on UI polish.' },
  };
  assert.equal(matchPreset('worker', table)?.key, 'worker');
  assert.equal(matchPreset('worker1', table)?.key, 'worker');
  assert.equal(matchPreset('worker2', table)?.key, 'worker2');
  assert.equal(matchPreset('worker2-3', table)?.key, 'worker2');
  assert.equal(matchPreset('样本1', table)?.key, '样本');
  assert.equal(matchPreset('样本_02', table)?.key, '样本');
  assert.equal(matchPreset('team/样本-3', table)?.key, '样本');

  const { run, record } = await fixture(t, { presets: table });
  const dispatched = await run({ name: '样本1', message });
  assert.ok(dispatched.taskKey, JSON.stringify(dispatched));
  const member = record('样本1');
  assert.equal(member.target, 'claude-cli');
  assert.equal(member.presetPrompt, 'Focus on UI polish.');

  const codexFirst = codexCallbackPrompt({ name: '样本1', message, prompt: member.presetPrompt });
  assert.match(codexFirst, /Focus on UI polish\./);
  assert.match(codexFirst, new RegExp(message));
  assert.equal(codexCallbackPrompt({ name: '样本1', message, isResume: true, prompt: member.presetPrompt }), message);

  const agyFirst = agyCallbackPrompt({ name: '样本1', message, prompt: member.presetPrompt });
  assert.match(agyFirst, /Focus on UI polish\./);
  assert.equal(agyCallbackPrompt({ name: '样本1', message, isResume: true, prompt: member.presetPrompt }), message);

  const claudeSys = claudeSystemPrompt({ name: '样本1', prompt: member.presetPrompt });
  assert.match(claudeSys, /Focus on UI polish\./);
  assert.match(claudeSys, /FAC_report/);
});
