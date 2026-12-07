import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { findClaudeCli } from '../src/claude-cli-locator.mjs';
import { writeJsonFile } from '../src/agy-cli-runner.mjs';
import { PARENT_TOOLS, PUBLIC_TOOLS } from '../src/tool-contract.mjs';
import { defaultModelsConfigPath, INSTALLED_MODEL_DEFAULTS_FOR } from '../src/visible-models.mjs';

export { findClaudeCli };

const PLUGIN = 'futureaide-control';
const MARKETPLACE = 'futureaide-control';
const pluginId = PLUGIN + '@' + MARKETPLACE;
const CLAUDE_MARKETPLACE = 'futureaide';
const claudePluginId = PLUGIN + '@' + CLAUDE_MARKETPLACE;
const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const execFileAsync = promisify(execFile);

const registrationEnvironment = (configFile, legacyModelDefaults) => ({
  FUTUREAIDE_CONFIG: configFile,
  ...(legacyModelDefaults ? { [INSTALLED_MODEL_DEFAULTS_FOR]: configFile } : {}),
});

async function readOptional(filename, fallback = '') {
  try { return await readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

// List a stale entry children-first; any link inside refuses the whole removal.
async function staleEntries(target, found = []) {
  const metadata = await lstat(target);
  if (metadata.isSymbolicLink()) throw new Error('Installation target is a link: ' + target);
  if (metadata.isDirectory()) for (const entry of await readdir(target)) await staleEntries(path.join(target, entry), found);
  found.push({ target, directory: metadata.isDirectory() });
  return found;
}

async function removeStale(target) {
  for (const entry of await staleEntries(target)) await (entry.directory ? rmdir(entry.target) : unlink(entry.target));
}

// Mirror regular files and remove what the source no longer has. Links are never
// followed, replaced or removed.
async function syncTree(source, destination) {
  const metadata = await lstat(source);
  if (metadata.isSymbolicLink()) throw new Error('Installation source is a link: ' + source);
  const existing = await lstat(destination).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new Error('Installation target is a link: ' + destination);
  if (existing && existing.isDirectory() !== metadata.isDirectory()) await removeStale(destination);
  if (metadata.isDirectory()) {
    await mkdir(destination, { recursive: true });
    const entries = await readdir(source);
    // Remove first, so a case-only rename on a case-insensitive drive is recopied, not deleted.
    for (const entry of await readdir(destination)) {
      if (!entries.includes(entry)) await removeStale(path.join(destination, entry));
    }
    for (const entry of entries) await syncTree(path.join(source, entry), path.join(destination, entry));
  } else if (metadata.isFile()) {
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  } else throw new Error('Unsupported installation source: ' + source);
}

/**
 * Update only owned table keys, preserving unrelated config and comments. Keys in
 * keep are written when missing and otherwise left as the user set them.
 */
export function upsertTomlTable(contents, segments, values, { keep = [] } = {}) {
  const lines = contents.split(/\r?\n/);
  const table = segments.map(value => JSON.stringify(value)).join('.');
  const headers = lines.flatMap((line, index) => {
    if (/^\s*\[\[.+\]\]\s*(?:#.*)?$/.test(line)) return [{ index, key: null }];
    const match = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (!match) return [];
    const parts = match[1].match(/"(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+/g);
    if (!parts) return [];
    const key = parts.map(part => part.startsWith('"') ? JSON.parse(part) : part.replace(/^'|'$/g, ''));
    return [{ index, key }];
  });
  const matches = headers.filter(header => JSON.stringify(header.key) === JSON.stringify(segments));
  if (matches.length > 1) throw new Error('Duplicate configuration table: ' + table);
  const start = matches[0]?.index;
  if (start === undefined) {
    return contents.trimEnd() + '\n\n[' + table + ']\n'
      + Object.entries(values).map(([key, value]) => key + ' = ' + JSON.stringify(value)).join('\n') + '\n';
  }
  const end = headers.find(header => header.index > start)?.index ?? lines.length;
  const body = lines.slice(start + 1, end);
  for (const [key, value] of Object.entries(values)) {
    const index = body.findIndex(line => new RegExp('^\\s*' + key + '\\s*=').test(line));
    const replacement = key + ' = ' + JSON.stringify(value);
    if (index < 0) body.push(replacement);
    else if (!keep.includes(key)) body[index] = replacement;
  }
  return [...lines.slice(0, start + 1), ...body, ...lines.slice(end)].join('\n');
}

async function writeJson(filename, value) {
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

/** Plugin commands end with one JSON receipt, while plugin list prints a JSON array. */
export async function runClaudeCommand(cli, args, { exec = execFileAsync } = {}) {
  if (!cli) throw new Error('The Claude CLI was not found.');
  const listing = args[0] === 'plugin' && args[1] === 'list';
  let stdout, failure;
  try { ({ stdout } = await exec(cli, args, { encoding: 'utf8', windowsHide: true })); }
  catch (error) {
    failure = error;
    stdout = error.stdout;
  }
  const output = String(stdout ?? '').trim();
  const json = listing ? output : output.split(/\r?\n/).at(-1);
  let result;
  try { result = JSON.parse(json); } catch { /* Some CLI failures only write stderr. */ }
  if (failure) {
    const detail = result?.message || failure.stderr?.trim() || failure.message;
    throw Object.assign(new Error('Claude command failed: ' + args.join(' ') + ': ' + detail), { code: result?.failureCode });
  }
  if (result === undefined) throw new Error('Claude returned no JSON result for: ' + args.join(' ') + ': ' + json);
  if (listing) {
    if (Array.isArray(result)) return result;
    throw new Error('Claude returned an invalid installed plugin list.');
  }
  if (result?.outcome !== 'ok') {
    const detail = result?.message ? ': ' + result.message : '';
    throw Object.assign(new Error('Claude reported outcome ' + JSON.stringify(result?.outcome ?? null) + ' for: ' + args.join(' ') + detail),
      { code: result?.failureCode });
  }
  return result;
}

/** Register a thin Claude plugin; it carries no runtime, only the manifests and a skill. */
export async function installClaudePlugin({
  sourceRoot = packageRoot,
  configFile = path.join(sourceRoot, '.runtime', 'config.json'),
  legacyModelDefaults = false,
  claudeCli,
  runClaude = (cli, args) => runClaudeCommand(cli, args),
} = {}) {
  sourceRoot = path.resolve(sourceRoot);
  const manifest = JSON.parse(await readFile(path.join(sourceRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  if (manifest.name !== PLUGIN) throw new Error('The installation package has the wrong Claude plugin name.');
  const { version } = JSON.parse(await readFile(path.join(sourceRoot, 'package.json'), 'utf8'));
  const bootstrap = path.join(sourceRoot, 'src', 'claude-report-bootstrap.mjs');
  await lstat(bootstrap);
  const marketplaceRoot = path.join(sourceRoot, '.runtime', 'claude-marketplace');
  const pluginRoot = path.join(marketplaceRoot, 'plugins', PLUGIN);
  await syncTree(path.join(sourceRoot, 'skills'), path.join(pluginRoot, 'skills'));
  await writeJson(path.join(pluginRoot, '.mcp.json'), { mcpServers: { fac: {
    command: process.execPath,
    args: [bootstrap, '--config', configFile],
    env: registrationEnvironment(configFile, legacyModelDefaults),
  } } });
  await writeJson(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), manifest);
  await writeJson(path.join(marketplaceRoot, '.claude-plugin', 'marketplace.json'), {
    name: CLAUDE_MARKETPLACE, owner: { name: 'FutureAide' },
    plugins: [{ name: PLUGIN, source: './plugins/' + PLUGIN, description: manifest.description, version }],
  });
  const userOptions = ['--scope', 'user', '--json'];
  await runClaude(claudeCli, ['plugin', 'marketplace', 'add', marketplaceRoot, ...userOptions]);
  // Re-running install re-enables a disabled plugin. Use it only when Claude
  // confirms there is no installation at the requested scope.
  let update;
  try { update = await runClaude(claudeCli, ['plugin', 'update', claudePluginId, ...userOptions]); }
  catch (error) {
    if (!['not_installed', 'not_installed_at_scope'].includes(error.code)) throw error;
    await runClaude(claudeCli, ['plugin', 'install', claudePluginId, ...userOptions]);
  }
  const installedVersion = update?.newVersion ?? (await runClaude(claudeCli, ['plugin', 'list', '--json']))
    .find(plugin => plugin.id === claudePluginId && plugin.scope === 'user')?.version;
  if (!installedVersion || installedVersion !== version) {
    throw new Error(`Expected version ${version} for ${claudePluginId}. Claude reports ${installedVersion ?? 'no user installation'}.`);
  }
  return { registered: true, marketplaceRoot, pluginId: claudePluginId, version: installedVersion,
    ...(update?.updateOutcome ? { updateOutcome: update.updateOutcome } : {}) };
}

/**
 * Stage a thin Antigravity global plugin (no runtime copy, only manifest, mcp_config.json,
 * and skills) using copies and in-place writes; skill files the package no longer ships
 * are removed. Never edits ~/.gemini/config/config.json.
 */
export async function installAntigravityPlugin({
  sourceRoot = packageRoot,
  configFile = path.join(sourceRoot, '.runtime', 'config.json'),
  legacyModelDefaults = false,
  antigravityPluginDir,
  coldStartMonitor = true,
} = {}) {
  sourceRoot = path.resolve(sourceRoot);
  const defaultConfigRoot = path.join(homedir(), '.gemini', 'config');
  const explicitDir = Boolean(antigravityPluginDir);
  if (!explicitDir) {
    const exists = await lstat(defaultConfigRoot).then(stat => stat.isDirectory()).catch(() => false);
    if (!exists) return { registered: false, reason: 'Antigravity configuration directory (~/.gemini/config) was not found.' };
  }
  const pluginRoot = path.resolve(antigravityPluginDir || path.join(defaultConfigRoot, 'plugins', PLUGIN));
  const { version } = JSON.parse(await readFile(path.join(sourceRoot, 'package.json'), 'utf8'));
  const bootstrap = path.join(sourceRoot, 'src', 'antigravity-caller-bootstrap.mjs');
  await lstat(bootstrap);
  const args = [bootstrap, ...(coldStartMonitor === false ? ['--no-cold-start'] : [])];
  await syncTree(path.join(sourceRoot, 'skills'), path.join(pluginRoot, 'skills'));
  await writeJson(path.join(pluginRoot, 'plugin.json'), {
    name: PLUGIN,
    displayName: 'FutureAide Control',
    version,
    description: 'Manage headless Codex CLI, Claude CLI, and Antigravity CLI (agy-cli) subagents with team board & worktree governance via FutureAide Control.',
  });
  await writeJson(path.join(pluginRoot, 'mcp_config.json'), {
    mcpServers: {
      fac: {
        command: process.execPath,
        args,
        env: registrationEnvironment(configFile, legacyModelDefaults),
        tools: Object.fromEntries([...PUBLIC_TOOLS, ...PARENT_TOOLS].map(name => [name, { eager: true }])),
      },
    },
  });
  return { registered: true, pluginRoot, version };
}

// agy reads its shared stdio registry from this file. Its --settings switch
// accepts agent settings and does not accept mcpServers.
export async function installManagedCompactSwitch({
  entry, configFile, agyHome = homedir(), backupRoot, skipAntigravity = false,
}) {
  entry = path.resolve(entry);
  if (!(await lstat(entry)).isFile()) throw new Error('The compact-switch MCP entry must be a regular file.');
  const files = [{ filename: configFile, update: previous => ({ ...previous, compactSwitchMcpEntry: entry }) }];
  if (!skipAntigravity) files.push({
    filename: path.join(agyHome, '.gemini', 'config', 'mcp_config.json'),
    update: previous => {
      const existing = previous.mcpServers?.['compact-switch'];
      const stdio = typeof existing?.command === 'string' && !existing.url
        && (existing.type === undefined || existing.type === 'stdio') ? existing : {};
      const flags = Array.isArray(stdio.args) && /\.[cm]?js$/i.test(stdio.args[0] ?? '') ? stdio.args.slice(1) : [];
      return { ...previous, mcpServers: {
        ...previous.mcpServers, 'compact-switch': { ...stdio, command: process.execPath, args: [entry, ...flags] },
      } };
    },
  });
  const updates = [];
  for (const { filename, update } of files) {
    const info = await lstat(filename).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && !info.isFile()) throw new Error('Installation configuration is not a regular file: ' + filename);
    const original = info ? await readFile(filename, 'utf8') : '{}';
    const previous = JSON.parse(original.replace(/^\uFEFF/, ''));
    const next = update(previous);
    if (JSON.stringify(next) !== JSON.stringify(previous)) updates.push({ filename, next, exists: Boolean(info) });
  }
  for (const { filename, exists } of updates) {
    if (!exists) continue;
    await mkdir(backupRoot, { recursive: true });
    await copyFile(filename, path.join(backupRoot, path.basename(filename) === 'mcp_config.json'
      && filename !== configFile ? 'agy-mcp_config.json' : 'futureaide-config.json'));
  }
  for (const { filename, next } of updates) {
    await mkdir(path.dirname(filename), { recursive: true });
    await writeJsonFile(path.dirname(filename), path.basename(filename), next, { mode: 0o600 });
  }
  return { entry, configFile, agyConfig: files[1]?.filename, backupRoot, updated: updates.map(item => item.filename) };
}

/** Bind the primary commands and compatibility aliases to the installed runtime. */
export async function installCliShims({
  sourceRoot = packageRoot,
  configFile = path.join(sourceRoot, '.runtime', 'config.json'),
  legacyModelDefaults = false,
  binDir = path.join(homedir(), '.local', 'bin'),
  nodeExecutable = process.execPath,
  platform = process.platform,
} = {}) {
  sourceRoot = path.resolve(sourceRoot);
  configFile = path.resolve(configFile);
  const cliScript = path.join(sourceRoot, 'src', 'cli.mjs');
  const hasCli = await lstat(cliScript).then(stat => stat.isFile()).catch(() => false);
  if (!hasCli) {
    return { registered: false, reason: 'CLI entry (src/cli.mjs) was not found in sourceRoot.' };
  }
  const targetBinDir = path.resolve(binDir);
  await mkdir(targetBinDir, { recursive: true });

  const windows = platform === 'win32';
  const shellNode = windows ? nodeExecutable.replaceAll('\\', '/') : nodeExecutable;
  const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const batchPath = value => value.replaceAll('%', '%%');
  const utf8Batch = [nodeExecutable, cliScript, configFile].some(value => /[^\x00-\x7f]/.test(value));
  const registered = registrationEnvironment(configFile, legacyModelDefaults);
  const shellConfig = Object.entries(registered).map(([key, value]) => '  export ' + key + '=' + shellQuote(value));
  const batchConfig = Object.entries(registered).map(([key, value]) => '  set "' + key + '=' + batchPath(value) + '"');
  const files = [];
  for (const name of ['fac', 'fac-wait', 'futureaide', 'futureaide-wait']) {
    const prefix = name.endsWith('-wait') ? 'wait ' : '';
    const sh = [
      '#!/usr/bin/env sh',
      'if [ -z "${FUTUREAIDE_CONFIG:-}" ]; then',
      ...shellConfig,
      'fi',
      // Git Bash otherwise rewrites slash-prefixed arguments en route to native Node.
      ...(windows ? ["export MSYS2_ARG_CONV_EXCL='*'"] : []),
      'exec ' + shellQuote(shellNode) + ' --no-warnings ' + shellQuote(cliScript) + ' ' + prefix + '"$@"',
      '',
    ].join('\n');
    const filename = path.join(targetBinDir, name);
    await writeFile(filename, sh, { mode: 0o755 });
    files.push(filename);
    if (windows) {
      const cmd = [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        // Read UTF-8 bindings in cmd, then restore its code page before running Node.
        ...(utf8Batch ? [
          'set "futureaide_codepage="',
          'for /f "tokens=2 delims=:" %%P in (\'chcp\') do set "futureaide_codepage=%%P"',
          'chcp 65001 >nul',
        ] : []),
        'set "futureaide_node=' + batchPath(nodeExecutable) + '"',
        'set "futureaide_cli=' + batchPath(cliScript) + '"',
        'if not defined FUTUREAIDE_CONFIG (',
        ...batchConfig,
        ')',
        ...(utf8Batch ? ['if defined futureaide_codepage chcp %futureaide_codepage% >nul'] : []),
        '"%futureaide_node%" --no-warnings "%futureaide_cli%" ' + prefix + '%*',
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n');
      await writeFile(filename + '.cmd', cmd);
      files.push(filename + '.cmd');
    }
  }
  return { registered: true, binDir: targetBinDir, files };
}

export async function checkRuntime() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 14)) throw new Error('Node.js 24.14 or newer is required.');
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(':memory:');
  database.prepare('SELECT 1').get();
  database.close();
  await import('@modelcontextprotocol/sdk/server/mcp.js');
  await import('zod');
}

/** Installation copies and writes in place, never renames, and removes only installed skill files the package no longer ships. */
export async function installPlugin({
  sourceRoot = packageRoot,
  codexHome = process.env.CODEX_HOME || path.join(homedir(), '.codex'),
  configFile,
  skipClaude = false,
  skipAntigravity = false,
  skipShims = false,
  antigravityPluginDir,
  binDir,
  claudeCli,
  compactSwitchMcp,
  verifyRuntime = checkRuntime,
  findCli = findClaudeCli,
  runClaude,
} = {}) {
  await verifyRuntime();
  sourceRoot = path.resolve(sourceRoot);
  if (process.platform === 'win32' && path.parse(sourceRoot).root.toLowerCase() === 'c:\\') {
    throw new Error('Keep the runtime package on D: or another non-C: drive. Setup does not move files on C:, and deletes there only installed skill files the package no longer ships.');
  }
  codexHome = path.resolve(codexHome);
  const runtime = path.join(sourceRoot, '.runtime');
  const installedConfig = path.join(runtime, 'config.json');
  const defaultConfig = path.join(codexHome, PLUGIN, 'config.json');
  const useInstalledDefaults = !configFile && !process.env.FUTUREAIDE_CONFIG;
  if (useInstalledDefaults) {
    const exists = async filename => {
      try { await lstat(filename); return true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
    };
    if (await exists(installedConfig)) configFile = installedConfig;
    else if (await exists(defaultConfig)) configFile = defaultConfig;
  }
  configFile = path.resolve(configFile || process.env.FUTUREAIDE_CONFIG || installedConfig);
  const legacyModelDefaults = useInstalledDefaults && configFile === defaultConfig;
  const marketplaceRoot = path.join(runtime, 'marketplace');
  const descriptorRoot = path.join(marketplaceRoot, 'plugins', PLUGIN);
  const cacheRoot = path.join(codexHome, 'plugins', 'cache', MARKETPLACE, PLUGIN, 'local');
  const manifest = JSON.parse(await readFile(path.join(sourceRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
  if (manifest.name !== PLUGIN) throw new Error('The installation package has the wrong plugin name.');
  await lstat(path.join(sourceRoot, 'src', 'mcp-server.mjs'));
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
  const initialConfig = useInstalledDefaults ? { modelsConfigPath: defaultModelsConfigPath() } : {};
  try { await writeFile(configFile, JSON.stringify(initialConfig, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const mcp = { mcpServers: { fac: {
    command: process.execPath,
    args: [path.join(sourceRoot, 'src', 'mcp-server.mjs')],
    env: registrationEnvironment(configFile, legacyModelDefaults),
    startup_timeout_sec: 20, tool_timeout_sec: 300,
  } } };
  for (const root of [descriptorRoot, cacheRoot]) {
    await syncTree(path.join(sourceRoot, 'skills'), path.join(root, 'skills'));
    await writeJson(path.join(root, '.mcp.json'), mcp);
    await writeJson(path.join(root, '.codex-plugin', 'plugin.json'), manifest);
  }
  await writeJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), {
    name: MARKETPLACE, interface: { displayName: 'FutureAide Control' },
    plugins: [{ name: PLUGIN, category: 'Productivity',
      source: { source: 'local', path: './plugins/' + PLUGIN },
      policy: { installation: 'AVAILABLE', authentication: 'ON_USE' } }],
  });
  const codexConfig = path.join(codexHome, 'config.toml');
  const original = await readOptional(codexConfig);
  const configured = upsertTomlTable(upsertTomlTable(original, ['marketplaces', MARKETPLACE], {
    source_type: 'local', source: marketplaceRoot,
  // Reinstalling is how upgrades happen, so it must not undo a plugin the user turned
  // off: a machine wired through [mcp_servers] would otherwise get a second server.
  }), ['plugins', pluginId], { enabled: true }, { keep: ['enabled'] });
  if (configured !== original) {
    if (original) {
      const backup = path.join(runtime, 'rollback', Date.now() + '-codex');
      await mkdir(backup, { recursive: true });
      await copyFile(codexConfig, path.join(backup, 'config.toml'));
    }
    await mkdir(codexHome, { recursive: true });
    await writeFile(codexConfig, configured, { mode: 0o600 });
  }
  // A missing or refusing Claude CLI must not lose the Codex registration, so the
  // outcome is reported instead of thrown.
  let claude;
  if (skipClaude) claude = { registered: false, reason: 'Skipped by --skip-claude.' };
  else {
    try {
      const cli = claudeCli || await findCli();
      if (!cli) throw new Error('The Claude CLI was not found. Put claude on PATH, pass --claude-cli <path>, or use --skip-claude.');
      claude = await installClaudePlugin({ sourceRoot, configFile, legacyModelDefaults, claudeCli: cli, runClaude });
    } catch (error) { claude = { registered: false, reason: error.message, ...(error.code ? { code: error.code } : {}) }; }
  }
  let antigravity;
  if (skipAntigravity) antigravity = { registered: false, reason: 'Skipped by --skip-antigravity.' };
  else {
    try {
      antigravity = await installAntigravityPlugin({ sourceRoot, configFile, legacyModelDefaults, antigravityPluginDir });
    } catch (error) { antigravity = { registered: false, reason: error.message, ...(error.code ? { code: error.code } : {}) }; }
  }
  let shims;
  if (skipShims) shims = { registered: false, reason: 'Skipped by --skip-shims.' };
  else {
    try {
      shims = await installCliShims({ sourceRoot, configFile, legacyModelDefaults, ...(binDir ? { binDir } : {}) });
    } catch (error) { shims = { registered: false, reason: error.message, ...(error.code ? { code: error.code } : {}) }; }
  }
  const compactSwitch = compactSwitchMcp ? await installManagedCompactSwitch({
    entry: compactSwitchMcp, configFile, skipAntigravity,
    backupRoot: path.join(runtime, 'rollback', Date.now() + '-compact-switch'),
  }) : undefined;
  return {
    installed: true, pluginId, packageRoot: sourceRoot, configFile,
    codex: { registered: true, cacheRoot, currentChatLoaded: false }, claude, antigravity, shims,
    ...(compactSwitch ? { compactSwitch } : {}),
    next: 'Reload plugins or start a new Codex/Antigravity chat, then call FAC_team({}). Current chat loading and callback delivery are verified separately. In Claude, start a new chat: sessions that are already open do not load the new plugin.',
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (key === '--skip-host') continue;
    else if (key === '--dsh-home' && args[index + 1]) ++index;
    else if (key === '--config' && args[index + 1]) options.configFile = args[++index];
    else if (key === '--skip-claude') options.skipClaude = true;
    else if (key === '--skip-antigravity') options.skipAntigravity = true;
    else if (key === '--skip-shims') options.skipShims = true;
    else if (key === '--antigravity-plugin-dir' && args[index + 1]) options.antigravityPluginDir = args[++index];
    else if (key === '--bin-dir' && args[index + 1]) options.binDir = args[++index];
    else if (key === '--claude-cli' && args[index + 1]) options.claudeCli = args[++index];
    else if (key === '--codex-home' && args[index + 1]) options.codexHome = args[++index];
    else if (key === '--compact-switch-mcp' && args[index + 1]) options.compactSwitchMcp = args[++index];
    else throw new Error('Unknown or incomplete option: ' + key);
  }
  try { process.stdout.write(JSON.stringify(await installPlugin(options), null, 2) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
