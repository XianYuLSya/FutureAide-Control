import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findClaudeCli, installPlugin, runClaudeCommand, upsertTomlTable } from '../scripts/install-plugin.mjs';
import { loadConfig } from '../src/config.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
async function fixture() {
  return mkdtemp(path.join(tmpdir(), 'fa-install-'));
}
async function json(filename, value) {
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify(value));
}

test('installation binds an absolute runtime and preserves unrelated Codex configuration', async () => {
  const temp = await fixture();
  const sourceRoot = path.join(temp, 'package');
  const codexHome = path.join(temp, 'codex');
  await json(path.join(sourceRoot, '.codex-plugin', 'plugin.json'), {
    name: 'futureaide-control', version: '0.3.0', skills: './skills/', mcpServers: './.mcp.json',
  });
  await mkdir(path.join(sourceRoot, 'src'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'src', 'mcp-server.mjs'), '// fixture');
  await mkdir(path.join(sourceRoot, 'skills', 'futureaide-control'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'skills', 'futureaide-control', 'SKILL.md'), '# fixture');
  await mkdir(codexHome, { recursive: true });
  const existing = '# keep this setting\nmodel = "existing"\n\n[mcp_servers.existing]\ncommand = "keep"\n';
  await writeFile(path.join(codexHome, 'config.toml'), existing);
  const installed = path.join(sourceRoot, '.runtime', 'config.json');
  await json(installed, { target: 'futureaide', dataRoot: path.join(temp, 'old-host'),
    launchUrl: 'http://127.0.0.1:12345/?token=stale', preferredInstanceFile: path.join(temp, 'old-host-hint') });
  const before = await readFile(installed);
  // The Claude entry has its own tests below; skipping it here keeps this fixture
  // from ever reaching a real CLI on the machine running the suite.
  const options = { sourceRoot, codexHome, skipClaude: true, skipAntigravity: true, skipShims: true,
    verifyRuntime: async () => {} };
  const first = await installPlugin(options);
  const configured = await readFile(path.join(codexHome, 'config.toml'), 'utf8');
  assert.ok(configured.startsWith(existing.trimEnd()));
  assert.match(configured, /futureaide-control@futureaide-control/);
  assert.equal(first.configFile, installed);
  assert.equal(first.codex.currentChatLoaded, false);
  const cacheMcp = JSON.parse(await readFile(path.join(first.codex.cacheRoot, '.mcp.json'), 'utf8'));
  assert.equal(cacheMcp.mcpServers.fac.args[0], path.join(sourceRoot, 'src', 'mcp-server.mjs'));
  assert.deepEqual(cacheMcp.mcpServers.fac.env, { FUTUREAIDE_CONFIG: first.configFile });
  assert.equal(cacheMcp.mcpServers.fac.tool_timeout_sec, 300);
  const loaded = await loadConfig(first.configFile);
  for (const field of ['target', 'dataRoot', 'launchUrl', 'preferredInstanceFile']) assert.equal(loaded[field], undefined, field);
  const again = await installPlugin(options);
  assert.equal(again.configFile, installed);
  assert.equal(await readFile(path.join(codexHome, 'config.toml'), 'utf8'), configured);
  assert.deepEqual(await readFile(first.configFile), before);
});

test('reinstalling leaves a plugin the user turned off turned off, and a first install enables it', async () => {
  const temp = await fixture();
  const sourceRoot = path.join(temp, 'package');
  await json(path.join(sourceRoot, '.codex-plugin', 'plugin.json'), {
    name: 'futureaide-control', version: '0.3.0', skills: './skills/', mcpServers: './.mcp.json',
  });
  await mkdir(path.join(sourceRoot, 'src'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'src', 'mcp-server.mjs'), '// fixture');
  await mkdir(path.join(sourceRoot, 'skills', 'futureaide-control'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'skills', 'futureaide-control', 'SKILL.md'), '# fixture');
  const install = codexHome => installPlugin({ sourceRoot, codexHome, skipClaude: true, skipAntigravity: true,
    skipShims: true, verifyRuntime: async () => {} });
  // A machine wired through [mcp_servers] keeps the plugin off, so Codex sees one server.
  const wired = path.join(temp, 'wired');
  await mkdir(wired, { recursive: true });
  await writeFile(path.join(wired, 'config.toml'), '[plugins."futureaide-control@futureaide-control"]\nenabled = false\n');
  await install(wired);
  assert.match(await readFile(path.join(wired, 'config.toml'), 'utf8'), /\[plugins\."futureaide-control@futureaide-control"\]\r?\nenabled = false/);
  const fresh = path.join(temp, 'fresh');
  await install(fresh);
  assert.match(await readFile(path.join(fresh, 'config.toml'), 'utf8'), /\["?plugins"?\."futureaide-control@futureaide-control"\]\r?\nenabled = true/);
});

test('an existing quoted/unquoted owned table is updated without duplicate tables', () => {
  const original = '[plugins."futureaide-control@futureaide-control"]\nenabled = false\n\n[other]\nenabled = false\n';
  const updated = upsertTomlTable(original, ['plugins', 'futureaide-control@futureaide-control'], { enabled: true });
  assert.match(updated, /enabled = true/);
  assert.match(updated, /\[other\]\nenabled = false/);
  assert.equal((updated.match(/\[plugins/g) ?? []).length, 1);
  assert.equal(upsertTomlTable(updated, ['plugins', 'futureaide-control@futureaide-control'], { enabled: true }), updated);
  const arrayConfig = '[marketplaces.futureaide-control]\nsource_type = "local"\n\n[[custom.items]]\nsource = "keep"\n';
  const withSource = upsertTomlTable(arrayConfig, ['marketplaces', 'futureaide-control'], { source: 'new' });
  assert.match(withSource, /source = "new"\n\[\[custom.items\]\]\nsource = "keep"/);
});

test('installation binds explicit runtime discovery and preserves the original desktop profile', async () => {
  const temp = await fixture();
  const pkg = await claudePackage();
  const profile = path.join(temp, 'desktop', 'cordis.patch.yml');
  await mkdir(path.dirname(profile), { recursive: true });
  const patch = '# user-owned content\n';
  await writeFile(profile, patch);
  const configFile = path.join(temp, 'new-state', 'config.json');
  const codexConfig = path.join(pkg.codexHome, 'config.toml');
  await mkdir(pkg.codexHome, { recursive: true });
  await writeFile(codexConfig, '# untouched user preference\nmodel = "custom"\n');
  const options = { ...claudeOptions(pkg), configFile, dshHome: path.dirname(profile), skipClaude: true };
  const first = await installPlugin(options);
  const binding = path.join(first.codex.cacheRoot, '.mcp.json');
  const installed = await readFile(binding, 'utf8');
  assert.deepEqual(JSON.parse(installed).mcpServers.fac.env, { FUTUREAIDE_CONFIG: configFile });
  const [backup] = await readdir(path.join(pkg.sourceRoot, '.runtime', 'rollback'));
  assert.equal(await readFile(path.join(pkg.sourceRoot, '.runtime', 'rollback', backup, 'config.toml'), 'utf8'),
    '# untouched user preference\nmodel = "custom"\n');
  await installPlugin(options);
  assert.equal(await readFile(binding, 'utf8'), installed);
  assert.equal(await readFile(profile, 'utf8'), patch);
});

// A package fixture for the Claude entry: the thin plugin only needs the manifests,
// the bootstrap and the skill, never node_modules or the runtime.
async function claudePackage() {
  const temp = await fixture();
  const sourceRoot = path.join(temp, 'package');
  const description = 'Named DSH subagents for Claude.';
  const manifest = { name: 'futureaide-control', version: '0.5.7', description, author: { name: 'FutureAide' } };
  await json(path.join(sourceRoot, '.codex-plugin', 'plugin.json'), {
    name: 'futureaide-control', version: '0.5.7', skills: './skills/', mcpServers: './.mcp.json',
  });
  await json(path.join(sourceRoot, '.claude-plugin', 'plugin.json'), manifest);
  await json(path.join(sourceRoot, 'package.json'), { name: 'futureaide-control', version: '0.5.7' });
  await mkdir(path.join(sourceRoot, 'src'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'src', 'mcp-server.mjs'), '// fixture');
  await writeFile(path.join(sourceRoot, 'src', 'claude-report-bootstrap.mjs'), '// fixture');
  await mkdir(path.join(sourceRoot, 'skills', 'futureaide-control'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'skills', 'futureaide-control', 'SKILL.md'), '# fixture skill');
  return { temp, manifest, sourceRoot, codexHome: path.join(temp, 'codex') };
}

function claudeOptions(pkg, extra) {
  return { sourceRoot: pkg.sourceRoot, codexHome: pkg.codexHome,
    verifyRuntime: async () => {}, skipAntigravity: true, skipShims: true, findCli: async () => 'C:\\Claude\\claude.exe', ...extra };
}

test('installation registers a thin Claude plugin that points at the runtime', async () => {
  const pkg = await claudePackage();
  const calls = [];
  const exec = async (cli, args) => {
    calls.push([cli, args]);
    if (args[1] === 'update') throw Object.assign(new Error('Command failed'), {
      stdout: '{"outcome":"failed","failureCode":"not_installed","message":"Plugin is not installed"}',
    });
    if (args[1] === 'list') return { stdout: JSON.stringify([
      { id: 'futureaide-control@futureaide', scope: 'project', version: '0.5.6' },
      { id: 'futureaide-control@futureaide', scope: 'user', version: '0.5.7' },
    ], null, 2) };
    return { stdout: '{"outcome":"ok"}' };
  };
  const result = await installPlugin(claudeOptions(pkg, { runClaude: (cli, args) => runClaudeCommand(cli, args, { exec }) }));
  const marketplaceRoot = path.join(pkg.sourceRoot, '.runtime', 'claude-marketplace');
  const pluginRoot = path.join(marketplaceRoot, 'plugins', 'futureaide-control');
  assert.equal(result.installed, true);
  assert.deepEqual(result.claude, { registered: true, marketplaceRoot, pluginId: 'futureaide-control@futureaide', version: '0.5.7' });
  assert.match(result.next, /start a new chat/);
  const marketplace = JSON.parse(await readFile(path.join(marketplaceRoot, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.equal(marketplace.name, 'futureaide');
  assert.deepEqual(marketplace.plugins, [{ name: 'futureaide-control', source: './plugins/futureaide-control',
    description: pkg.manifest.description, version: '0.5.7' }]);
  assert.deepEqual(JSON.parse(await readFile(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8')), pkg.manifest);
  assert.equal(result.configFile, path.join(pkg.sourceRoot, '.runtime', 'config.json'));
  assert.deepEqual(JSON.parse(await readFile(path.join(pluginRoot, '.mcp.json'), 'utf8')), { mcpServers: {
    fac: {
      command: process.execPath,
      args: [path.join(pkg.sourceRoot, 'src', 'claude-report-bootstrap.mjs'), '--config', result.configFile],
      env: { FUTUREAIDE_CONFIG: result.configFile },
    },
  } });
  assert.equal(await readFile(path.join(pluginRoot, 'skills', 'futureaide-control', 'SKILL.md'), 'utf8'), '# fixture skill');
  assert.deepEqual(calls, [
    ['C:\\Claude\\claude.exe', ['plugin', 'marketplace', 'add', marketplaceRoot, '--scope', 'user', '--json']],
    ['C:\\Claude\\claude.exe', ['plugin', 'update', 'futureaide-control@futureaide', '--scope', 'user', '--json']],
    ['C:\\Claude\\claude.exe', ['plugin', 'install', 'futureaide-control@futureaide', '--scope', 'user', '--json']],
    ['C:\\Claude\\claude.exe', ['plugin', 'list', '--json']],
  ]);
});

test('an existing Claude plugin uses update, including when it is already current', async () => {
  const pkg = await claudePackage();
  const calls = [];
  let installed = '0.5.6';
  const runClaude = async (cli, args) => {
    calls.push([cli, args]);
    if (args[1] !== 'update') return { outcome: 'ok' };
    const oldVersion = installed;
    installed = pkg.manifest.version;
    return { outcome: 'ok', oldVersion, newVersion: installed,
      updateOutcome: oldVersion === installed ? 'up_to_date' : 'updated' };
  };
  const options = claudeOptions(pkg, { runClaude });
  const first = await installPlugin(options);
  const second = await installPlugin(options);
  assert.equal(first.claude.registered, true);
  assert.equal(second.claude.registered, true);
  assert.equal(first.claude.version, '0.5.7');
  assert.equal(first.claude.updateOutcome, 'updated');
  assert.equal(second.claude.version, '0.5.7');
  assert.equal(second.claude.updateOutcome, 'up_to_date');
  assert.deepEqual(calls.map(([, args]) => args[1]), ['marketplace', 'update', 'marketplace', 'update']);
  assert.deepEqual(calls.slice(2), calls.slice(0, 2));
});

test('a missing Claude CLI leaves the rest of the installation successful', async () => {
  const pkg = await claudePackage();
  let runs = 0;
  const result = await installPlugin(claudeOptions(pkg, { findCli: async () => undefined,
    runClaude: async () => { runs++; } }));
  assert.equal(result.installed, true);
  assert.equal(result.codex.registered, true);
  assert.equal(result.claude.registered, false);
  assert.match(result.claude.reason, /Claude CLI was not found/);
  assert.equal(runs, 0);
});

test('a refused Claude registration is reported without failing the installation', async () => {
  const pkg = await claudePackage();
  const exec = async (cli, args) => Promise.resolve(args[1] === 'update'
    ? { stdout: '{"outcome":"error","message":"marketplace futureaide is not trusted"}' }
    : { stdout: 'progress line\n{"outcome":"ok"}' });
  const result = await installPlugin(claudeOptions(pkg, { runClaude: (cli, args) => runClaudeCommand(cli, args, { exec }) }));
  assert.equal(result.installed, true);
  assert.equal(result.claude.registered, false);
  assert.match(result.claude.reason, /outcome "error"/);
  assert.match(result.claude.reason, /marketplace futureaide is not trusted/);
});

test('a non-zero Claude exit is reported with its output', async () => {
  const pkg = await claudePackage();
  const exec = async () => { throw Object.assign(new Error('Command failed'), { stderr: 'unknown command: plugin\n' }); };
  const result = await installPlugin(claudeOptions(pkg, { runClaude: (cli, args) => runClaudeCommand(cli, args, { exec }) }));
  assert.equal(result.claude.registered, false);
  assert.match(result.claude.reason, /Claude command failed: plugin marketplace add/);
  assert.match(result.claude.reason, /unknown command: plugin/);
});

test('a Claude update failure is surfaced with its machine receipt and does not call install', async () => {
  const pkg = await claudePackage();
  const commands = [];
  const exec = async (cli, args) => {
    commands.push(args[1]);
    if (args[1] === 'update') throw Object.assign(new Error('Command failed'), {
      stdout: 'Reading marketplace...\n{"outcome":"failed","failureCode":"invalid_source","message":"Plugin source is invalid"}',
    });
    return { stdout: '{"outcome":"ok"}' };
  };
  const result = await installPlugin(claudeOptions(pkg, { runClaude: (cli, args) => runClaudeCommand(cli, args, { exec }) }));
  assert.deepEqual(commands, ['marketplace', 'update']);
  assert.equal(result.claude.registered, false);
  assert.equal(result.claude.code, 'invalid_source');
  assert.match(result.claude.reason, /Plugin source is invalid/);
  assert.equal(result.codex.registered, true);
});

test('Claude is not reported as registered when its marketplace serves an old version', async () => {
  const pkg = await claudePackage();
  const runClaude = async (cli, args) => args[1] === 'update'
    ? { outcome: 'ok', updateOutcome: 'up_to_date', newVersion: '0.5.6' }
    : { outcome: 'ok' };
  const result = await installPlugin(claudeOptions(pkg, { runClaude }));
  assert.equal(result.claude.registered, false);
  assert.match(result.claude.reason, /Expected version 0\.5\.7.*Claude reports 0\.5\.6/);
});

test('the last stdout line must be a JSON result', async () => {
  const ok = await runClaudeCommand('claude', ['plugin', 'update'],
    { exec: async () => ({ stdout: 'Downloading marketplace…\n{"outcome":"ok","name":"futureaide"}\n' }) });
  assert.equal(ok.name, 'futureaide');
  await assert.rejects(runClaudeCommand('claude', ['plugin', 'update'], { exec: async () => ({ stdout: 'not json' }) }),
    /returned no JSON result/);
});

test('skipping Claude writes no plugin and runs no command', async () => {
  const pkg = await claudePackage();
  let runs = 0;
  const result = await installPlugin(claudeOptions(pkg, { skipClaude: true, runClaude: async () => { runs++; } }));
  assert.equal(runs, 0);
  assert.equal(result.installed, true);
  assert.equal(result.claude.registered, false);
  await assert.rejects(readFile(path.join(pkg.sourceRoot, '.runtime', 'claude-marketplace', '.claude-plugin', 'marketplace.json')),
    error => error.code === 'ENOENT');
});

test('reinstalling removes skill files the package no longer ships and leaves links alone', async () => {
  const pkg = await claudePackage();
  await writeFile(path.join(pkg.sourceRoot, 'src', 'antigravity-caller-bootstrap.mjs'), '// fixture');
  const skill = path.join(pkg.sourceRoot, 'skills', 'futureaide-control');
  await mkdir(path.join(skill, 'references'), { recursive: true });
  await writeFile(path.join(skill, 'references', 'old.md'), '# retired');
  await writeFile(path.join(skill, 'REFERENCE.md'), '# retired');
  const antigravityPluginDir = path.join(pkg.temp, 'agy-plugin');
  const runClaude = async (cli, args) => args[1] === 'update'
    ? { outcome: 'ok', newVersion: pkg.manifest.version } : { outcome: 'ok' };
  const options = claudeOptions(pkg, { runClaude, skipAntigravity: false, antigravityPluginDir });
  const first = await installPlugin(options);
  const installed = [
    path.join(pkg.sourceRoot, '.runtime', 'marketplace', 'plugins', 'futureaide-control'),
    first.codex.cacheRoot,
    path.join(first.claude.marketplaceRoot, 'plugins', 'futureaide-control'),
    antigravityPluginDir,
  ].map(root => path.join(root, 'skills', 'futureaide-control'));
  for (const dir of installed) assert.deepEqual((await readdir(dir)).sort(), ['REFERENCE.md', 'SKILL.md', 'references']);

  await rm(path.join(skill, 'references'), { recursive: true });
  await rm(path.join(skill, 'REFERENCE.md'));
  const second = await installPlugin(options);
  assert.equal(second.claude.registered, true);
  assert.equal(second.antigravity.registered, true);
  for (const dir of installed) assert.deepEqual(await readdir(dir), ['SKILL.md']);

  // A case-only rename reaches every copy instead of deleting the file.
  await writeFile(path.join(skill, 'notes.md'), '# notes');
  await installPlugin(options);
  await rename(path.join(skill, 'notes.md'), path.join(skill, 'NOTES.md'));
  await installPlugin(options);
  for (const dir of installed) assert.deepEqual((await readdir(dir)).sort(), ['NOTES.md', 'SKILL.md']);

  // A link inside a stale entry refuses the whole removal and its target stays intact.
  const outside = path.join(pkg.temp, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep.md'), 'keep');
  const stale = path.join(installed[1], 'stale');
  await mkdir(stale);
  await writeFile(path.join(stale, 'a.md'), 'a');
  await symlink(outside, path.join(stale, 'linked'), 'junction');
  await assert.rejects(installPlugin(options), /Installation target is a link/);
  assert.equal(await readFile(path.join(stale, 'a.md'), 'utf8'), 'a');
  assert.ok((await lstat(path.join(stale, 'linked'))).isSymbolicLink());
  assert.equal(await readFile(path.join(outside, 'keep.md'), 'utf8'), 'keep');
});

test('findClaudeCli prefers explicit, then CLAUDE_CLI, then PATH, then the newest Claude-Data build', async () => {
  const untouched = () => { throw new Error('a lower priority lookup ran'); };
  assert.equal(await findClaudeCli({ explicit: 'D:\\tools\\claude.exe', env: { CLAUDE_CLI: 'D:\\env\\claude.exe' },
    onPath: untouched, list: untouched }), 'D:\\tools\\claude.exe');
  assert.equal(await findClaudeCli({ env: { CLAUDE_CLI: 'D:\\env\\claude.exe' }, onPath: untouched, list: untouched }),
    'D:\\env\\claude.exe');
  assert.equal(await findClaudeCli({ env: {}, onPath: async () => 'D:\\path\\claude.exe', list: untouched }),
    'D:\\path\\claude.exe');
  const localAppData = 'D:\\Local';
  // Build the Claude-Data tree from claude.exe paths so each case lists only its own versions.
  const search = versions => {
    const files = new Set(versions.map(relative => path.join(localAppData, relative)));
    const tree = new Map();
    for (const relative of versions) {
      const segments = relative.split('\\');
      for (let index = 1; index < segments.length - 1; index++) {
        const directory = path.join(localAppData, ...segments.slice(0, index));
        const entries = tree.get(directory) ?? [];
        if (!entries.includes(segments[index])) entries.push(segments[index]);
        tree.set(directory, entries);
      }
    }
    const list = async directory => {
      if (!tree.has(directory)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return tree.get(directory);
    };
    return { list, isFile: async file => files.has(file) };
  };
  const desktop = search(['Claude-Data\\Desktop\\claude-code\\2.1.309\\a1\\claude.exe',
    'Claude-Data\\Desktop\\claude-code\\2.1.317\\b2\\claude.exe']);
  assert.equal(await findClaudeCli({ env: {}, localAppData, onPath: async () => undefined, ...desktop }),
    path.join(localAppData, 'Claude-Data', 'Desktop', 'claude-code', '2.1.317', 'b2', 'claude.exe'));
  const legacy = search(['Claude-Data\\Desktop\\claude-code\\10.0.0\\c3\\claude.exe',
    'Claude-Data\\Desktop\\claude-code\\9.0.0\\d4\\claude.exe']);
  assert.equal(await findClaudeCli({ env: {}, localAppData, onPath: async () => undefined, ...legacy }),
    path.join(localAppData, 'Claude-Data', 'Desktop', 'claude-code', '10.0.0', 'c3', 'claude.exe'));
  assert.equal(await findClaudeCli({ env: {}, localAppData: 'D:\\Empty', onPath: async () => undefined, ...desktop }), undefined);
  assert.equal(await findClaudeCli({ env: {}, localAppData: undefined, onPath: async () => undefined }), undefined);
});

test('the Claude plugin manifest version matches package.json', async () => {
  const manifest = JSON.parse(await readFile(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'futureaide-control');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.author.name, 'FutureAide');
  assert.match(manifest.description, /subagents?/);
});
