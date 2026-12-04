import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BACKEND_METHODS, diagnoseTarget } from '../src/agent-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { buildAgyCliArgs, readAgyCliModels } from '../src/agy-cli-runner.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { claudeCatalog } from '../src/claude-cli-runner.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { loadConfig } from '../src/config.mjs';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { modelCatalogSummary, resolveDispatchSelection } from '../src/model-selection.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

const rawExec = promisify(execFile);
const exec = (file, args, options) => rawExec(file, args, { windowsHide: true, ...options });
const cli = new URL('../src/cli.mjs', import.meta.url);
const carbon = 'gemini-4-carbon';
const hydrogen = 'gemini-4-hydrogen';
const neon = 'gemini-4-neon';
const models = ids => ids.map(id => ({ id, reasoningEfforts: ['low', 'high'] }));
const catalog = (target, ids, nativeDefault) => ({
  groups: [{ id: target, models: models(ids) }],
  ...(nativeDefault ? { default: { provider: target, model: nativeDefault } } : {}),
});
const writeJson = async (filename, value) => {
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify(value), 'utf8');
};
const json = async filename => JSON.parse(await readFile(filename, 'utf8'));

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const onSystemDriveC = dir => process.platform === 'win32'
  && path.parse(path.resolve(dir)).root.slice(0, 1).toLowerCase() === 'c';

async function fixture(t) {
  const defaultTmp = tmpdir();
  const usePluginTemp = onSystemDriveC(defaultTmp) && !onSystemDriveC(pluginRoot);
  const tempBase = usePluginTemp ? fileURLToPath(new URL('../.runtime/t', import.meta.url)) : defaultTmp;
  if (usePluginTemp) await mkdir(tempBase, { recursive: true });
  const root = await mkdtemp(path.join(tempBase, 'fa-models-'));
  t.after(async () => {
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
    if (usePluginTemp) {
      await rmdir(tempBase).catch(() => undefined);
      await rmdir(path.dirname(tempBase)).catch(() => undefined);
    }
  });
  const home = path.join(root, 'home');
  const vars = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:FUTUREAIDE_|DSH_CONTROL_CONFIG$)/i.test(key)));
  const env = { ...vars, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), GEMINI_CLI_HOME: home,
    AGY_HOME: path.join(home, '.agy'), TEMP: root, TMP: root, TMPDIR: root };
  await mkdir(home);
  const run = async (args, additions = {}) => (await exec(process.execPath, ['--no-warnings', fileURLToPath(cli), ...args],
    { cwd: root, env: { ...env, ...additions }, timeout: 10000, encoding: 'utf8' })).stdout;
  return { root, home, env, run };
}

test('default, explicit, environment and inline configurations stay isolated', async t => {
  const { root, home, run } = await fixture(t);
  const defaults = path.join(home, '.config', 'futureaide-control', 'models.json');
  const explicit = path.join(root, 'custom-config.json');
  const external = path.join(root, 'lists.json');
  await writeJson(defaults, { 'codex-cli': ['home-default'] });
  await writeJson(explicit, {});
  await writeJson(external, { 'claude-cli': ['file-entry'] });
  await writeJson(path.join(home, '.codex', 'models_cache.json'), { models: [{ slug: 'local-discovery' }] });

  const defaultsView = JSON.parse(await run(['models']));
  assert.deepEqual(defaultsView.models, { 'codex-cli': ['home-default'] });
  assert.deepEqual(defaultsView.effectiveModels['codex-cli'], ['home-default']);
  const explicitView = JSON.parse(await run(['models', '--config', explicit]));
  assert.deepEqual(explicitView.models, {});
  assert.deepEqual(explicitView.effectiveModels['codex-cli'], ['local-discovery']);
  assert.deepEqual(JSON.parse(await run(['models'], { FUTUREAIDE_CONFIG: explicit })).models, {});
  const fromEnv = JSON.parse(await run(['models'], { FUTUREAIDE_CONFIG: explicit, FUTUREAIDE_MODELS_CONFIG: external }));
  assert.deepEqual(fromEnv.models, { 'claude-cli': ['file-entry'] });
  assert.deepEqual(fromEnv.effectiveModels['claude-cli'], ['file-entry']);
  await writeJson(explicit, { modelsConfigPath: 'lists.json' });
  const config = await loadConfig(explicit);
  assert.equal(config.modelsConfigPath, external);
  assert.deepEqual(config.models, { 'claude-cli': ['file-entry'] });
  await writeJson(explicit, { models: { 'agy-cli': [carbon, neon, neon + '-high'] } });
  assert.deepEqual((await config.readModelSettings()).models, { 'agy-cli': [carbon, neon] });
  assert.deepEqual(JSON.parse(await run(['models', '--config', explicit])).models, { 'agy-cli': [carbon, neon] });
  assert.deepEqual(await json(defaults), { 'codex-cli': ['home-default'] });
});

test('owner CLI writes are complete, preserve other backends and reset one or all lists', async t => {
  const { root, run } = await fixture(t);
  const explicit = path.join(root, 'custom-config.json');
  const original = { models: { 'claude-cli': ['existing'] }, idleSessionCleanup: false };
  await writeJson(explicit, original);
  const command = ['models', '--config', explicit];
  assert.match(await run(['--help']), /models set <codex-cli\|claude-cli\|agy-cli> m1,m2/);
  await assert.rejects(run([...command, 'set', 'claude-cli', 'overwrite'], { FUTUREAIDE_MANAGED_CLI: '1' }),
    error => JSON.parse(error.stderr).code === 'permission-denied');
  await Promise.all([run([...command, 'set', 'codex-cli', 'second,first']),
    run([...command, 'set', 'agy-cli', neon + '-max,' + carbon])]);
  assert.deepEqual(await json(explicit), { ...original, models: {
    'claude-cli': ['existing'], 'codex-cli': ['second', 'first'], 'agy-cli': [neon + '-max', carbon],
  } });
  assert.deepEqual(JSON.parse(await run([...command, 'reset', 'codex-cli'])), {
    models: { 'claude-cli': ['existing'], 'agy-cli': [neon + '-max', carbon] },
  });
  assert.deepEqual(JSON.parse(await run([...command, 'reset'])), { models: {} });
  assert.deepEqual(await json(explicit), { ...original, models: {} });
});

test('installed default host binding and shim share the isolated user list', async t => {
  const { root, home, env, run } = await fixture(t);
  const sourceRoot = path.join(root, 'package');
  const codexHome = path.join(home, '.codex');
  const binDir = path.join(home, 'bin');
  const defaults = path.join(home, '.config', 'futureaide-control', 'models.json');
  const custom = path.join(root, 'explicit.json');
  await writeJson(defaults, { 'codex-cli': ['installed-default'] });
  await writeJson(custom, { models: { 'agy-cli': [carbon] } });
  await writeJson(path.join(sourceRoot, '.codex-plugin', 'plugin.json'), { name: 'futureaide-control', version: '2.7.0' });
  await cp(fileURLToPath(new URL('../src', import.meta.url)), path.join(sourceRoot, 'src'), { recursive: true });
  await mkdir(path.join(sourceRoot, 'skills'));
  const windows = process.platform === 'win32';
  const dependencies = path.join(sourceRoot, 'node_modules');
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), dependencies, windows ? 'junction' : 'dir');
  try {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', [
      `import { installPlugin } from ${JSON.stringify(new URL('../scripts/install-plugin.mjs', import.meta.url).href)};`,
      'const [sourceRoot, codexHome, binDir] = process.argv.slice(1);',
      'console.log(JSON.stringify(await installPlugin({ sourceRoot, codexHome, binDir, skipClaude: true, skipAntigravity: true })));',
    ].join('\n'), sourceRoot, codexHome, binDir], { cwd: root, env, timeout: 15000, encoding: 'utf8' });
    const installed = JSON.parse(stdout);
    const registration = (await json(path.join(installed.codex.cacheRoot, '.mcp.json'))).mcpServers.futureaide;
    const hostEnv = registration.env;
    assert.equal(hostEnv.FUTUREAIDE_CONFIG, installed.configFile);
    assert.equal((await json(installed.configFile)).modelsConfigPath, defaults);
    assert.deepEqual(JSON.parse(await run(['models'], hostEnv)).models, { 'codex-cli': ['installed-default'] });
    const shim = path.join(binDir, windows ? 'futureaide.cmd' : 'futureaide');
    const shell = windows ? env.ComSpec : 'sh';
    const cmdFlags = ['d', 'c'].map(flag => '/' + flag);
    const args = windows ? [...cmdFlags, shim, 'models'] : [shim, 'models'];
    const viaShim = async (overrides = {}) => JSON.parse((await exec(shell, args,
      { cwd: root, env: { ...env, ...overrides }, timeout: 10000, encoding: 'utf8' })).stdout);
    assert.deepEqual((await viaShim()).models, { 'codex-cli': ['installed-default'] });
    assert.deepEqual((await viaShim({ FUTUREAIDE_CONFIG: custom })).models, { 'agy-cli': [carbon] });

    await writeJson(installed.configFile, { idleSessionCleanup: false, antigravityColdStartMonitor: false,
      disabledTargets: ['codex-desktop', 'codex-cli', 'claude-cli', 'agy-cli'] });
    const child = new Client({ name: 'installed-models', version: '1.0.0' });
    try {
      await child.connect(new StdioClientTransport({ command: registration.command, args: registration.args,
        env: { ...env, ...hostEnv }, cwd: root, stderr: 'pipe' }));
      const status = await child.callTool({ name: 'futureaide_status', arguments: {} });
      const payload = JSON.parse(status.content[0].text);
      assert.deepEqual(payload.backends, []);
      assert.deepEqual(payload.modelCatalog, { 'codex-cli': { models: ['installed-default'], defaultModel: 'installed-default' } });
      assert.doesNotMatch(status.content[0].text, /configuredModels/);
    } finally { await child.close(); }
    assert.deepEqual(await json(defaults), { 'codex-cli': ['installed-default'] });
  } finally {
    assert.ok((await lstat(dependencies)).isSymbolicLink());
    await rm(dependencies, { force: true });
  }
});

test('reinstalling with the legacy default config shares the home model file with MCP and both shims', async t => {
  const { root, home, env } = await fixture(t);
  const codexHome = env.CODEX_HOME;
  const sourceRoot = path.join(root, 'package');
  const binDir = path.join(home, 'bin');
  const legacy = path.join(codexHome, 'futureaide-control', 'config.json');
  const custom = path.join(root, 'custom.json');
  const defaults = path.join(home, '.config', 'futureaide-control', 'models.json');
  const defaultModels = { 'codex-cli': ['legacy-install-default'] };
  await mkdir(path.dirname(legacy), { recursive: true });
  await writeFile(legacy, '{}\r\n');
  const original = await readFile(legacy);
  await writeJson(custom, {});
  await writeJson(defaults, defaultModels);
  await writeJson(path.join(sourceRoot, '.codex-plugin', 'plugin.json'), { name: 'futureaide-control', version: '2.7.0' });
  await cp(fileURLToPath(new URL('../src', import.meta.url)), path.join(sourceRoot, 'src'), { recursive: true });
  await mkdir(path.join(sourceRoot, 'skills'));
  const windows = process.platform === 'win32';
  const bash = windows ? path.resolve(path.dirname((await exec('where.exe', ['git.exe'], { env, encoding: 'utf8',
    timeout: 10000 })).stdout.trim().split(/\r?\n/)[0]), '..', 'bin', 'bash.exe') : 'sh';
  const runtimeEnv = { ...env, PATH: path.dirname(process.execPath) };
  const dependencies = path.join(sourceRoot, 'node_modules');
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), dependencies, windows ? 'junction' : 'dir');
  try {
    const install = async (explicit, overrides = {}) => {
      const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', [
        `import { installPlugin } from ${JSON.stringify(new URL('../scripts/install-plugin.mjs', import.meta.url).href)};`,
        'const [sourceRoot, codexHome, binDir, configFile] = process.argv.slice(1);',
        'console.log(JSON.stringify(await installPlugin({ sourceRoot, codexHome, binDir, configFile, skipClaude: true, skipAntigravity: true })));',
      ].join('\n'), sourceRoot, codexHome, binDir, ...(explicit ? [explicit] : [])],
      { cwd: root, env: { ...runtimeEnv, ...overrides }, timeout: 15000, encoding: 'utf8' });
      const installed = JSON.parse(stdout);
      const entry = (await json(path.join(installed.codex.cacheRoot, '.mcp.json'))).mcpServers.futureaide;
      return { entry, configFile: installed.configFile };
    };
    const status = async (entry, overrides = {}) => {
      const client = new Client({ name: 'legacy-model-install-test', version: '1.0.0' });
      try {
        await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args,
          env: { ...runtimeEnv, ...entry.env, ...overrides }, cwd: root, stderr: 'pipe' }));
        const result = await client.callTool({ name: 'futureaide_status', arguments: {} });
        const { modelCatalog, backends } = JSON.parse(result.content[0].text);
        assert.ok(Array.isArray(backends), result.content[0].text);
        return Object.fromEntries(Object.entries(modelCatalog ?? {}).map(([target, info]) => [target, info.models]));
      } finally { await client.close(); }
    };
    const viaShim = async (shell, args = ['models'], overrides = {}) => {
      const shim = path.join(binDir, shell === 'cmd' ? 'futureaide.cmd' : 'futureaide');
      const cmdFlags = ['d', 'c'].map(flag => '/' + flag);
      const { stdout } = await exec(shell === 'cmd' ? env.ComSpec : bash,
        [...(shell === 'cmd' ? cmdFlags : []), shim, ...args],
        { cwd: root, env: { ...runtimeEnv, ...overrides }, timeout: 15000, encoding: 'utf8' });
      return JSON.parse(stdout).models;
    };
    const shells = windows ? ['sh', 'cmd'] : ['sh'];
    const bothInterfaces = async (entry, expected) => {
      const actual = await Promise.all([status(entry), ...shells.map(shell => viaShim(shell))]);
      assert.deepEqual(actual, Array(1 + shells.length).fill(expected), 'MCP followed by installed shell launchers');
    };

    const { entry, configFile } = await install();
    assert.equal(configFile, legacy);
    assert.equal(entry.env.FUTUREAIDE_CONFIG, legacy);
    assert.deepEqual(await readFile(legacy), original);
    await bothInterfaces(entry, defaultModels);

    assert.deepEqual(await status(entry, { FUTUREAIDE_CONFIG: custom }), {});
    for (const shell of shells) {
      assert.deepEqual(await viaShim(shell, ['models', '--config', custom]), {});
      assert.deepEqual(await viaShim(shell, ['models'], { FUTUREAIDE_CONFIG: custom }), {});
      assert.deepEqual(await viaShim(shell, ['models'], { FUTUREAIDE_CONFIG: legacy }), {});
    }
    await viaShim(shells.at(-1), ['models', 'set', 'codex-cli', 'updated-home-default']);
    assert.deepEqual(await json(defaults), { 'codex-cli': ['updated-home-default'] });
    assert.deepEqual(await readFile(legacy), original);

    await writeJson(path.join(path.dirname(legacy), 'explicit-models.json'), { 'codex-cli': ['explicit-file'] });
    await writeJson(legacy, { models: { 'codex-cli': ['explicit-inline'] }, modelsConfigPath: 'explicit-models.json' });
    await bothInterfaces(entry, { 'codex-cli': ['explicit-inline'] });
    await writeJson(legacy, { modelsConfigPath: 'explicit-models.json' });
    await bothInterfaces(entry, { 'codex-cli': ['explicit-file'] });

    await writeFile(legacy, original);
    await bothInterfaces((await install(legacy)).entry, {});
    await bothInterfaces((await install(undefined, { FUTUREAIDE_CONFIG: legacy })).entry, {});
    assert.deepEqual(await readFile(legacy), original);
    assert.deepEqual(await json(custom), {});
  } finally {
    assert.ok((await lstat(dependencies)).isSymbolicLink());
    await rm(dependencies, { force: true });
  }
});

test('native model read ports retain metadata and keep absent backends on discovery', async t => {
  const { root } = await fixture(t);
  const codexHome = path.join(root, 'codex');
  await writeJson(path.join(codexHome, 'models_cache.json'), { models: [
    { slug: 'native-first', visibility: 'hide', display_name: 'Native model', supported_reasoning_levels: [{ effort: 'low' }] },
    { slug: 'explicit-native', supported_reasoning_levels: [{ effort: 'high' }] },
    { slug: 'outside' },
  ] });
  await writeFile(path.join(codexHome, 'config.toml'), 'model = "explicit-native"\n');
  const codexRunner = await import('../src/codex-cli-runner.mjs');
  const codex = createCodexCliBackend({}, { config: { models: { 'codex-cli': ['native-first', 'explicit-native'] } },
    runner: { ...codexRunner, probeCodexCli: async () => ({}), resolveCodexHome: () => codexHome } });
  const codexModels = await codex.models();
  assert.deepEqual(modelCatalogSummary(codexModels), { models: ['native-first', 'explicit-native'], defaultModel: 'explicit-native' });
  assert.equal(codexModels.groups[0].models[0].name, 'Native model');
  assert.equal(resolveDispatchSelection(codexModels, { model: 'native-first', effort: 'max' }).selectedEffort, 'low');

  const discovered = { models: [
    { resolvedModel: 'native-claude', supportedEffortLevels: ['low'] },
    { resolvedModel: 'configured-claude', supportedEffortLevels: ['high'] },
  ] };
  const claude = createClaudeCliBackend({ workspace: root }, { config: { models: { 'codex-cli': ['other'] } },
    runner: { probeClaudeCli: async () => ({ cli: 'fixture' }),
      discoverClaudeModels: async () => claudeCatalog(discovered, { applied: { model: 'native-claude' } }) } });
  assert.deepEqual(modelCatalogSummary(await claude.models()), {
    models: ['native-claude', 'configured-claude'], defaultModel: 'native-claude',
  });
  const settings = { applied: { model: 'native-claude' }, sources: [{ source: 'user', settings: { model: 'native-claude' } }] };
  for (const [nativeSettings, defaultModel] of [[settings, 'native-claude'],
    [{ applied: settings.applied }, 'configured-claude']]) {
    const filteredClaude = createClaudeCliBackend({ workspace: root }, {
      config: { models: { 'claude-cli': ['configured-claude', 'native-claude'] } },
      runner: { probeClaudeCli: async () => ({ cli: 'fixture' }), discoverClaudeModels: async () => claudeCatalog(discovered, nativeSettings) },
    });
    assert.equal(modelCatalogSummary(await filteredClaude.models()).defaultModel, defaultModel);
  }

  const agy = createAgyCliBackend({}, { config: { models: { 'agy-cli': [carbon, neon] } }, runner: {
    probeAgyCli: async () => ({ ok: false }),
    readAgyCliModels: options => readAgyCliModels({ ...options, settingsPath: path.join(root, 'agy-settings.json') }),
  } });
  const selected = await agy.models({ requestedModel: 'outside' });
  assert.deepEqual(modelCatalogSummary(selected), { models: [carbon, neon], defaultModel: carbon });
  const pinned = { provider: 'antigravity', model: neon, reasoningEffort: 'low' };
  assert.equal(resolveDispatchSelection(selected, {}, { pinned }).selectedEffort, 'low');
  assert.equal(resolveDispatchSelection(selected, { model: neon + '-high' }, { pinned }).selectedEffort, 'high');
  for (const [input, effective, wire] of [
    [{}, 'high', carbon + '-high'],
    [{ model: carbon, effort: 'medium' }, 'medium', carbon + '-medium'],
    [{ model: carbon + '-low' }, 'low', carbon + '-low'],
    [{ model: neon + '-max' }, 'xhigh', neon + '-xhigh'],
    [{ model: neon, effort: 'max' }, 'xhigh', neon + '-xhigh'],
  ]) {
    const selection = resolveDispatchSelection(selected, input);
    assert.equal(selection.selectedEffort, effective);
    assert.deepEqual(buildAgyCliArgs({ model: selection.model, effort: selection.reasoningEffort }).slice(5), ['--model', wire]);
  }
  const unlistedTier = resolveDispatchSelection(selected, { model: carbon + '-xhigh' });
  assert.equal(unlistedTier.model, carbon + '-xhigh');
  assert.equal(unlistedTier.selectedEffort, 'xhigh');
  assert.deepEqual(buildAgyCliArgs({ model: unlistedTier.model, effort: unlistedTier.reasoningEffort }).slice(5),
    ['--model', carbon + '-xhigh']);
  const retainedPin = resolveDispatchSelection(selected, {}, { pinned: { model: 'outside', reasoningEffort: 'high' } });
  assert.equal(retainedPin.model, 'outside');
  assert.equal(retainedPin.selectedEffort, 'high');
  for (const badModel of ['-flag', 'bad space', 'bad\nctrl']) {
    assert.throws(() => resolveDispatchSelection(selected, { model: badModel }), { code: 'invalid-model' });
  }
  assert.throws(() => resolveDispatchSelection(selected, { model: '   ' }), { code: 'model-required' });
  assert.throws(() => resolveDispatchSelection(selected, { model: 'unlisted-gray', effort: 'turbo' }),
    { code: 'effort-not-supported' });
  assert.deepEqual(buildAgyCliArgs({ model: neon, effort: 'max' }).slice(5), ['--model', neon + '-xhigh']);
  assert.deepEqual(buildAgyCliArgs({ model: neon + '-max' }).slice(5), ['--model', neon + '-xhigh']);
});

test('AGY short families use visible tiers when the native catalog is empty or unreadable', async () => {
  const high = neon + '-high';
  for (const readAgyCliModels of [
    async () => ({ groups: [{ id: 'antigravity', models: [] }] }),
    async () => { throw new Error('Native catalog unavailable'); },
  ]) {
    const agy = createAgyCliBackend({}, { config: { models: { 'agy-cli': [high] } }, runner: {
      probeAgyCli: async () => ({ ok: false }), readAgyCliModels,
    } });
    const displayed = await agy.models({ requestedModel: 'neon' });
    assert.deepEqual(modelCatalogSummary(displayed), { models: [high], defaultModel: high });
    const selection = resolveDispatchSelection(displayed, { model: 'neon', effort: 'high' });
    assert.deepEqual(buildAgyCliArgs({ model: selection.model, effort: selection.reasoningEffort }).slice(5), ['--model', high]);
  }
});

test('a full AGY tier keeps display and default scoped to that tier while explicit models pass through', async t => {
  const { root } = await fixture(t);
  const low = neon + '-low';
  const high = neon + '-high';
  const modelConfig = { models: { 'agy-cli': [low] } };
  const agy = createAgyCliBackend({}, { config: modelConfig, runner: {
    probeAgyCli: async () => ({ ok: false }),
    readAgyCliModels: options => readAgyCliModels({ ...options, settingsPath: path.join(root, 'agy-settings.json') }),
  } });
  const restricted = await agy.models();
  assert.deepEqual(modelCatalogSummary(restricted), { models: [low], defaultModel: low });
  assert.equal(resolveDispatchSelection(restricted).selectedEffort, 'low');
  assert.throws(() => resolveDispatchSelection(restricted, { model: low, effort: 'high' }),
    error => error.code === 'effort-not-supported' && error.availableEfforts.join(',') === 'low');
  for (const [model, expectedEffort, expectedWire] of [
    [neon, 'high', high],
    [high, 'high', high],
    [neon + '-max', 'xhigh', neon + '-xhigh'],
  ]) {
    const pass = resolveDispatchSelection(restricted, { model });
    assert.equal(pass.selectedEffort, expectedEffort);
    assert.deepEqual(buildAgyCliArgs({ model: pass.model, effort: pass.reasoningEffort }).slice(5), ['--model', expectedWire]);
  }
  for (const pinned of [{ model: neon, reasoningEffort: 'high' }, { model: high }]) {
    const kept = resolveDispatchSelection(restricted, {}, { pinned });
    assert.equal(kept.selectedEffort, 'high');
    assert.deepEqual(buildAgyCliArgs({ model: kept.model, effort: kept.reasoningEffort }).slice(5), ['--model', high]);
  }
  const oldPins = [{ model: neon, reasoningEffort: 'low' }, { model: low, reasoningEffort: 'high' }];
  for (const pinned of oldPins) {
    const selected = resolveDispatchSelection(restricted, {}, { pinned });
    assert.equal(selected.model, low);
    assert.equal(selected.selectedEffort, 'low');
    assert.deepEqual(buildAgyCliArgs({ model: selected.model, effort: selected.reasoningEffort }).slice(5), ['--model', low]);
  }

  modelConfig.models['agy-cli'] = [low, neon];
  const family = await agy.models();
  assert.deepEqual(modelCatalogSummary(family), { models: [neon], defaultModel: neon });
  const restored = resolveDispatchSelection(family, {}, { pinned: oldPins[1] });
  assert.equal(restored.model, neon);
  assert.equal(restored.selectedEffort, 'low');
  assert.equal(resolveDispatchSelection(family, { model: neon + '-max' }).selectedEffort, 'xhigh');

  modelConfig.models['agy-cli'] = [neon + '-max'];
  const maxOnly = await agy.models();
  assert.deepEqual(modelCatalogSummary(maxOnly), { models: [neon + '-max'], defaultModel: neon + '-max' });
  const max = resolveDispatchSelection(maxOnly, { model: neon + '-xhigh' });
  assert.deepEqual(buildAgyCliArgs({ model: max.model, effort: max.reasoningEffort }).slice(5), ['--model', neon + '-xhigh']);
  const explicitLow = resolveDispatchSelection(maxOnly, { model: low });
  assert.deepEqual(buildAgyCliArgs({ model: explicitLow.model, effort: explicitLow.reasoningEffort }).slice(5), ['--model', low]);
});

test('status and later dispatch share model file edits on one MCP connection', async t => {
  const { root, run } = await fixture(t);
  const workspace = path.join(root, 'workspace');
  const configPath = path.join(root, 'config.json');
  const modelFile = path.join(root, 'models.json');
  await mkdir(workspace);
  await writeJson(configPath, { workspace, modelsConfigPath: 'models.json', antigravityColdStartMonitor: false,
    idleSessionCleanup: false, disabledTargets: ['codex-desktop'], cliRoutes: { 'agy-cli': 'direct' } });
  await writeJson(modelFile, { 'agy-cli': [carbon, neon] });
  const config = await loadConfig(configPath);
  const protocols = { treeProtocol: 1, reportProtocol: 1, methods: BACKEND_METHODS };
  const trace = [];
  const adapter = (record, { load }) => ({
    probe: async () => ({ ...protocols, identity: { application: 'agy-cli' } }),
    models: async () => catalog('antigravity', [carbon + '-high', neon + '-high', 'probe-only']),
    model: async () => ({ provider: 'antigravity', model: 'probe-only' }),
    create: async () => ({ sessionId: record.sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ ...protocols, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    observe: async () => ({ sessionId: load().sessionId, taskId: load().task?.taskId, throughSeq: 0,
      running: false, reports: [], questions: [], changes: [], tree: { settled: true, running: false, nodes: [] } }),
    history: async () => ({ messages: [], hasMore: false }),
    receipt: async () => undefined,
    selectModel: async () => ({ accepted: true }),
    deliver: async input => {
      trace.push(buildAgyCliArgs({ model: input.model.model, effort: input.model.reasoningEffort }).slice(5));
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    turn: async () => ({ state: 'running' }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
  });
  const service = createScopedAgents(config, { backendAdapters: { 'agy-cli': adapter },
    backendAdapterLoader: async target => target === 'agy-cli' ? adapter : undefined,
    store: new RosterStore(':memory:'),
    startSharedMonitor: async () => true, checkWorkerCapacity: async () => {} });
  const trusted = { source: 'antigravity', conversationId: 'visible-models-test', workspace };
  const extra = { [TRUSTED_CALLER]: trusted };
  const server = new McpServer({ name: 'visible-models-fixture', version: '1.0.0' });
  registerScopedTools(server, { service, extraFor: request => ({ ...request, ...extra }) });
  const client = new Client({ name: 'visible-models-test', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); await service.drainPolls(); service.close(); });
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const status = () => call('futureaide_status');
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'futureaide_models'));
  assert.deepEqual((await service.status(extra)).backends['agy-cli'].configuredModels, [carbon, neon]);
  const before = await status();
  assert.deepEqual(before.backends, ['agy-cli']);
  assert.deepEqual(before.modelCatalog, { 'agy-cli': { models: [carbon, neon], defaultModel: carbon } });
  assert.doesNotMatch(JSON.stringify(before), /configuredModels|probe-only/);
  const dispatch = (name, options) => call('futureaide_run', { name, target: 'agy-cli', message: 'Fixture work.', ...options });
  const poll = name => service.poll(service.store.list().find(record => record.name === name).agentId);
  const first = await dispatch('before-edit', { model: carbon + '-low' });
  assert.ok(first.taskKey, JSON.stringify(first));
  await poll('before-edit');
  assert.deepEqual(trace[0], ['--model', carbon + '-low']);

  const neonLow = neon + '-low';
  await run(['models', 'set', 'agy-cli', neonLow, '--config', configPath]);
  assert.deepEqual((await status()).modelCatalog, { 'agy-cli': { models: [neonLow], defaultModel: neonLow } });
  const explicitCarbon = await dispatch('after-explicit-carbon', { model: carbon });
  assert.ok(explicitCarbon.taskKey, JSON.stringify(explicitCarbon));
  await poll('after-explicit-carbon');
  assert.deepEqual(trace.at(-1), ['--model', carbon + '-high']);
  const explicitTier = await dispatch('after-explicit-tier', { model: neon + '-high' });
  assert.ok(explicitTier.taskKey, JSON.stringify(explicitTier));
  await poll('after-explicit-tier');
  assert.deepEqual(trace.at(-1), ['--model', neon + '-high']);
  const later = await dispatch('after-edit', {});
  assert.ok(later.taskKey, JSON.stringify(later));
  await poll('after-edit');
  assert.deepEqual(trace.at(-1), ['--model', neonLow]);

  await writeJson(modelFile, { 'agy-cli': [] });
  assert.deepEqual((await status()).modelCatalog, { 'agy-cli': { models: [], defaultModel: null } });
  const emptyOmitted = await dispatch('empty-omitted', {});
  assert.equal(emptyOmitted.error.code, 'model-not-found');
  const emptyExplicit = await dispatch('empty-explicit', { model: neon });
  assert.ok(emptyExplicit.taskKey, JSON.stringify(emptyExplicit));
  await poll('empty-explicit');
  assert.deepEqual(trace.at(-1), ['--model', neon + '-high']);
  await run(['models', 'reset', 'agy-cli', '--config', configPath]);
  assert.equal((await status()).modelCatalog, undefined);
  assert.equal((await service.status(extra)).backends['agy-cli'].configuredModels, undefined);
  assert.deepEqual((await diagnoseTarget('agy-cli', { config, adapters: { 'agy-cli': adapter } })).models,
    [carbon + '-high', neon + '-high', 'probe-only']);
});

test('explicit unlisted model and effort pass through to claude-cli, codex-cli and agy-cli', async t => {
  const { root, run } = await fixture(t);
  const workspace = path.join(root, 'workspace');
  const configPath = path.join(root, 'config.json');
  const modelFile = path.join(root, 'models.json');
  await mkdir(workspace);
  await writeJson(configPath, {
    workspace,
    modelsConfigPath: 'models.json',
    antigravityColdStartMonitor: false,
    idleSessionCleanup: false,
    disabledTargets: ['codex-desktop'],
    cliRoutes: { 'claude-cli': 'direct', 'codex-cli': 'direct', 'agy-cli': 'direct' },
  });
  await writeJson(modelFile, {
    'claude-cli': ['claude-opus-4-6', 'claude-sonnet-5-5-preview'],
    'codex-cli': ['gpt-5.4'],
    'agy-cli': [carbon],
  });
  const config = await loadConfig(configPath);
  const protocols = { treeProtocol: 1, reportProtocol: 1, methods: BACKEND_METHODS };
  const dispatched = [];
  const makeCliAdapter = (target, nativeCatalog) => (record, { load }) => ({
    target,
    probe: async () => ({ ...protocols, identity: { application: target } }),
    models: async () => nativeCatalog,
    model: async () => undefined,
    create: async () => ({ sessionId: record.sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ ...protocols, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    observe: async () => ({ sessionId: load().sessionId, taskId: load().task?.taskId, throughSeq: 0,
      running: false, reports: [], questions: [], changes: [], tree: { settled: true, running: false, nodes: [] } }),
    history: async () => ({ messages: [], hasMore: false }),
    receipt: async () => undefined,
    selectModel: async () => ({ accepted: true }),
    deliver: async input => {
      dispatched.push({ target, name: load().name, model: input.model?.model, effort: input.model?.reasoningEffort ?? null });
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    turn: async () => ({ state: 'ended', correlation: 'request-id', completionReason: { kind: 'error', error: { code: 'fixture-stop', message: 'stopped' } } }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
  });
  const adapters = {
    'claude-cli': makeCliAdapter('claude-cli', claudeCatalog(
      { models: [
        { resolvedModel: 'claude-opus-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
        { resolvedModel: 'claude-sonnet-5-5-preview', supportedEffortLevels: ['high'] },
        { resolvedModel: 'claude-opus-5-5-preview', supportedEffortLevels: ['high'] },
      ] },
      { applied: { model: 'claude-opus-4-6', effort: 'high' } },
    )),
    'codex-cli': makeCliAdapter('codex-cli', {
      groups: [{ id: 'openai', models: models(['gpt-5.4']) }],
      default: { provider: 'openai', model: 'gpt-5.4', reasoningEffort: 'high' },
      note: 'Models loaded from local Codex CLI catalog ($CODEX_HOME/models_cache.json).',
    }),
    'agy-cli': makeCliAdapter('agy-cli', {
      agyCatalog: true,
      groups: [{ id: 'antigravity', models: [
        ...models([
          carbon + '-high', 'legacy-' + carbon + '-medium', carbon + '-medium',
          'gemini-5-gray-preview-max', 'gemini-5-stable', 'gemini-5-stable-preview-high',
        ]),
        ...[hydrogen, neon].flatMap(family => ['high', 'xhigh'].map(tier => ({
          id: family + '-' + tier, reasoningEfforts: [tier],
        }))),
      ] }],
      default: { provider: 'antigravity', model: carbon + '-high', reasoningEffort: 'high' },
    }),
  };
  const service = createScopedAgents(config, {
    backendAdapters: adapters,
    backendAdapterLoader: async target => adapters[target],
    store: new RosterStore(':memory:'),
    startSharedMonitor: async () => true,
    checkWorkerCapacity: async () => {},
  });
  const extra = { [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'passthrough-test', workspace } };
  const server = new McpServer({ name: 'passthrough-fixture', version: '1.0.0' });
  registerScopedTools(server, { service, extraFor: request => ({ ...request, ...extra }) });
  const client = new Client({ name: 'passthrough-client', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); await service.drainPolls(); service.close(); });
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

  const st = await call('futureaide_status');
  assert.deepEqual(st.modelCatalog, {
    'claude-cli': { models: ['claude-opus-4-6', 'claude-sonnet-5-5-preview'], defaultModel: 'claude-opus-4-6' },
    'codex-cli': { models: ['gpt-5.4'], defaultModel: 'gpt-5.4' },
    'agy-cli': { models: [carbon], defaultModel: carbon },
  });
  assert.deepEqual(JSON.parse(await run(['models', '--config', configPath])).models, {
    'claude-cli': ['claude-opus-4-6', 'claude-sonnet-5-5-preview'],
    'codex-cli': ['gpt-5.4'],
    'agy-cli': [carbon],
  });

  const dispatch = async (name, target, model, effort) => {
    const res = await call('futureaide_run', {
      name, target, message: 'Run pass-through check.',
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
    assert.ok(res.taskKey, JSON.stringify(res));
    await service.poll(service.store.list().find(r => r.name === name).agentId);
    return dispatched.at(-1);
  };
  for (const [name, target, model, effort, expectedModel, expectedEffort] of [
    ['claude-default', 'claude-cli', undefined, undefined, 'claude-opus-4-6', 'high'],
    ['claude-unlisted', 'claude-cli', 'claude-sonnet-5-5', 'max', 'claude-sonnet-5-5', 'max'],
    ['claude-exact', 'claude-cli', 'claude-sonnet-5-5-preview', 'max', 'claude-sonnet-5-5-preview', 'high'],
    ['codex-unlisted', 'codex-cli', 'gpt-6-gray-preview', 'xhigh', 'gpt-6-gray-preview', 'xhigh'],
    ['agy-unlisted', 'agy-cli', 'gemini-5-gray-preview', 'max', 'gemini-5-gray-preview', 'max'],
    ['agy-prefix', 'agy-cli', 'gemini', 'xhigh', 'gemini', 'xhigh'],
    ['agy-tier-word', 'agy-cli', 'high', 'xhigh', 'high', 'xhigh'],
  ]) {
    assert.deepEqual(await dispatch(name, target, model, effort),
      { target, name, model: expectedModel, effort: expectedEffort });
  }

  const { 'agy-cli': _agy, ...otherModels } = await json(modelFile);
  for (const [name, family, model, effort] of [
    ['agy-native-hydrogen-tier', hydrogen, '  HYDROGEN  ', ' XHIGH '],
    ['agy-native-neon-tier', neon, 'neon', 'xhigh'],
  ]) {
    const displayed = family + '-high';
    await writeJson(modelFile, { ...otherModels, 'agy-cli': [displayed] });
    const status = await call('futureaide_status');
    assert.deepEqual(status.modelCatalog['agy-cli'], { models: [displayed], defaultModel: displayed });
    const sent = await dispatch(name, 'agy-cli', model, effort);
    assert.equal(sent.effort, 'xhigh');
    assert.deepEqual(buildAgyCliArgs(sent).slice(5), ['--model', family + '-xhigh']);
  }

  await writeJson(modelFile, otherModels);
  for (const [name, model, effort, wireArgs] of [
    ['agy-native-unlisted', 'gemini-5-gray-preview', 'max', ['--model', 'gemini-5-gray-preview', '--effort', 'max']],
    ['agy-native-exact', 'gemini-5-stable', 'high', ['--model', 'gemini-5-stable', '--effort', 'high']],
    ['agy-native-family', carbon, 'medium', ['--model', carbon + '-medium']],
    ['agy-native-default', undefined, undefined, ['--model', carbon + '-high']],
  ]) {
    const sent = await dispatch(name, 'agy-cli', model, effort);
    assert.deepEqual(buildAgyCliArgs(sent).slice(5), wireArgs);
  }

  await service.poll(service.store.list().find(r => r.name === 'claude-unlisted').agentId);
  const resumed = await call('futureaide_team', {
    action: 'resume', name: 'claude-unlisted', model: 'claude-opus-5-5', effort: 'max', message: 'Resume with another unlisted model.',
  });
  assert.ok(resumed.taskKey, JSON.stringify(resumed));
  await service.poll(service.store.list().find(r => r.name === 'claude-unlisted').agentId);
  assert.deepEqual(dispatched.at(-1), { target: 'claude-cli', name: 'claude-unlisted', model: 'claude-opus-5-5', effort: 'max' });

  const badFlag = await call('futureaide_run', { name: 'bad-flag', target: 'claude-cli', model: '--dangerously-skip-permissions', message: 'reject' });
  assert.equal(badFlag.error.code, 'invalid-model');
  const badEffort = await call('futureaide_run', { name: 'bad-effort', target: 'claude-cli', model: 'claude-sonnet-5-5', effort: 'turbo', message: 'reject' });
  assert.equal(badEffort.error.code, 'effort-not-supported');
});
