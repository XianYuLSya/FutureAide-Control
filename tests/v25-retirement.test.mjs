import assert from 'node:assert/strict';
import { execFile, spawnSync, execFileSync, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DEFAULT_TARGET, normalizeTarget, resolveBackend, targetOf, TARGETS } from '../src/agent-backend.mjs';
import { loadConfig, maintenanceConfigPath, updateCliRoutes } from '../src/config.mjs';
import { createDesktopCleanup } from '../src/cleanup-desktop.mjs';
import { createRosterCleanup } from '../src/cleanup-roster.mjs';
import { endedState, modelTurnError, errorResult, boundedOutput } from '../src/control-errors.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { ownerIdForSource } from '../src/calling-context.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { startHttpService } from '../src/claude-report-server.mjs';
import { processStartTime } from '../src/claude-caller-identity.mjs';
import { runMonitorHandover } from '../src/monitor-handover.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { ensureSharedMonitor, monitorHandoverBinding, monitorProcess, processAlive, recordMonitorPid } from '../src/shared-monitor.mjs';
import { git, plainDirectoryPath } from '../src/worktree-guard.mjs';
import { PARENT_TOOLS, PUBLIC_TOOLS } from '../src/tool-contract.mjs';
import { installCliShims, installPlugin, runClaudeCommand } from '../scripts/install-plugin.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true }).trim();
const prefix = execFileSync('git', ['-C', root, 'rev-parse', '--show-prefix'], { encoding: 'utf8', windowsHide: true }).trim().replace(/\/$/, '');
const publicFrozenSha = '1fc8a8288e51876969a0ef388499e8f15b75da0e';
const frozenSha = prefix ? '98028c7dc33e29fcac36b2a4b17696f9350cd815' : publicFrozenSha;
const ORPHAN_BASELINE_SKIP = 'Historical v2.4 baseline commit is omitted from stateless orphan public repository';
const orphanPublicBaselineMissing = !prefix && spawnSync(
  'git', ['-C', repoRoot, 'cat-file', '-e', `${publicFrozenSha}^{commit}`], { windowsHide: true },
).status !== 0;
const retiredSource = 'agents cleanup-dsh-evidence cleanup-dsh-residual cleanup-dsh cleanup-temp codex-target control discovery dispatch futureaide-api host-install host-plugin peer-watch-worker peers watch-worker'.split(' ')
  .map(name => 'src/' + name + '.mjs');
const retiredTests = ['test/assembly/dsh.mjs', 'test/claude-dsh-assembly.test.mjs', 'test/futureaide-api.test.mjs',
  ...'agent-callback agent-project agents-peer-suppress agents connect control desktop discovery dispatch dsh-compat dsh-default-model-only dsh-plugin history managed-dispatch managed-host managed-tree peer-lifecycle-mcp peers-mcp peers-worker peers session-capabilities watch-worker'.split(' ')
    .map(name => 'tests/' + name + '.test.mjs')];
const retiredAssets = 'dsh-plugin/index.mjs dsh-plugin/package.json dsh-plugin/cordis.patch.yml scripts/connect-desktop.ps1 scripts/dsh-runtime-smoke.mjs scripts/host-runtime-smoke.mjs tools/temporary/prepare-validation.mjs'.split(' ');
const sensitive = /^(?:FUTUREAIDE_|DSH_|WORK_WORKFLOW_|ANTIGRAVITY_|AGY_|CLAUDE_|CODEX_|GIT_|OPENAI_|ANTHROPIC_|GOOGLE_|GEMINI_|MCP_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|NODE_OPTIONS$)/i;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const exists = async file => stat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const json = file => readFile(file, 'utf8').then(JSON.parse);

function isolatedEnv(home) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !sensitive.test(key))),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AGY_HOME: path.join(home, '.agy'),
    GEMINI_CLI_HOME: home, ANTIGRAVITY_APP_DATA_DIR: path.join(home, 'antigravity'),
    FUTUREAIDE_TEST_ADMISSION_BASE: home,
    TEMP: home, TMP: home, TMPDIR: home, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1', NO_PROXY: 'localhost,127.0.0.1' };
}

const onSystemDriveC = dir => process.platform === 'win32'
  && path.parse(path.resolve(dir)).root.slice(0, 1).toLowerCase() === 'c';

async function box(t) {
  const defaultTmp = tmpdir();
  const usePluginTemp = onSystemDriveC(defaultTmp) && !onSystemDriveC(root);
  const tempBase = usePluginTemp ? path.join(root, '.runtime', 't') : defaultTmp;
  if (usePluginTemp) await mkdir(tempBase, { recursive: true });
  const home = await mkdtemp(path.join(tempBase, 'fa-d1-'));
  const workspace = path.join(home, 'workspace');
  await mkdir(workspace);
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8 });
      if (usePluginTemp) {
        await rmdir(tempBase).catch(() => undefined);
        await rmdir(path.dirname(tempBase)).catch(() => undefined);
      }
    }
  });
  return { home, workspace, env: isolatedEnv(home), cleanup: fn => cleanup.push(fn),
    configFile: path.join(home, 'config.json'), roster: path.join(home, 'state', 'roster.sqlite'),
    desktopToken: path.join(home, 'desktop.json'), managedToken: path.join(home, 'managed-cli-caller.json') };
}

function run(f, script, args = [], env = {}) {
  return spawnSync(process.execPath, ['--no-warnings', path.resolve(root, script), ...args],
    { cwd: f.workspace, env: { ...f.env, ...env }, encoding: 'utf8', timeout: 20000, windowsHide: true });
}

function gitSync(f, args, options) {
  return execFileSync('git', ['-C', repoRoot, ...args], { env: f.env, windowsHide: true, ...options });
}

async function frozen(t) {
  if (orphanPublicBaselineMissing) return null;
  const f = await box(t);
  const out = path.join(f.home, 'frozen');
  const archive = path.join(f.home, 'frozen.tar');
  await mkdir(out);
  gitSync(f, ['archive', '--output=' + archive, frozenSha, ...['/src', '/scripts', '/package.json'].map(item => prefix ? prefix + item : item.slice(1))]);
  execFileSync('tar', ['-xf', archive, '-C', out], { env: f.env, windowsHide: true });
  const folder = prefix ? path.join(out, prefix) : out;
  await symlink(path.join(root, 'node_modules'), path.join(folder, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return { folder, load: name => import(pathToFileURL(path.join(folder, 'src', name + '.mjs')).href) };
}

async function stdio(f, command, args, env = {}) {
  const client = new Client({ name: 'd1-offline-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({ command, args, cwd: f.workspace,
    env: { ...f.env, ...env }, stderr: 'pipe' });
  await client.connect(transport);
  f.cleanup(() => client.close());
  return client;
}
const tools = async client => (await client.listTools()).tools.map(tool => tool.name);
function unwrap(result) {
  const raw = result?.content?.[0]?.text;
  try { return JSON.parse(raw); } catch { return { error: { message: raw } }; }
}
const call = async (client, name, args = {}) => unwrap(await client.callTool({ name, arguments: args }));

function rows(store) {
  return Object.fromEntries(['agents', 'leases', 'task_keys', 'team_board_messages', 'team_board_routes', 'supplements', 'submissions']
    .map(table => [table, store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n]));
}

function schema(store) {
  return store.db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('table','index') ORDER BY name").all();
}

function seed(store, f, name, fields = {}, ownerFields = {}) {
  const record = {
    ownerId: 'd1-owner', agentId: 'agent-' + name, name, role: 'lead', target: 'claude-cli',
    workspace: f.workspace, rootWorkspace: f.workspace, created: true, state: 'running',
    lifetime: 'persistent', sessionId: 'session-' + name,
    task: { taskId: 'task-' + name, state: 'running', message: 'fixture task', reports: [], answers: [],
      dispatches: [{ requestId: 'request-' + name, accepted: true, state: 'running' }] },
    ...fields,
  };
  store.saveOwner({ ownerId: record.ownerId, workspace: f.workspace, source: 'antigravity', ...ownerFields });
  store.insert(record);
  const requestId = record.task.dispatches[0].requestId;
  return { ...record, requestId, taskKey: store.saveTaskKey(record.ownerId, record.agentId, requestId, record.task.taskId) };
}

async function legacyBridge(f, frozen, record, port) {
  return stdio(f, process.execPath, ['--no-warnings', path.join(frozen.folder, 'src', 'cli-callback-bridge.mjs'),
    '--claude-cli-reports', f.roster, record.agentId, record.task.taskId, record.requestId, f.configFile], {
    FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: f.roster, FUTUREAIDE_MANAGED_TARGET: record.target,
    FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: f.managedToken, FUTUREAIDE_REPORT_PORT: String(port),
    FUTUREAIDE_PARENT_AGENT_ID: record.agentId, FUTUREAIDE_PARENT_TASK_ID: record.task.taskId,
    FUTUREAIDE_PARENT_REQUEST_ID: record.requestId, FUTUREAIDE_CALLER_OWNER_ID: record.ownerId,
    FUTUREAIDE_CALLER_WORKSPACE: f.workspace, FUTUREAIDE_CALLER_ROLE: record.role,
  });
}

const relative = (from, to) => path.posix.normalize(path.posix.join(path.posix.dirname(from), to.split(/[?#]/)[0]));
function allSources(dir, selected = ['src', 'scripts']) {
  return selected.flatMap(group => readdirSync(path.join(dir, group)).filter(file => file.endsWith('.mjs')).map(file => group + '/' + file));
}

// Use Node's actual static import parser and include local specifiers used in
// dynamic imports, adapter dispatch arrays, launch arguments and worker paths.
function graph(folder, additions = {}) {
  const files = allSources(folder);
  const supplied = Object.fromEntries(files.map(file => [file, readFileSync(path.join(folder, file), 'utf8') + (additions[file] ?? '')]));
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { SourceTextModule } from 'node:vm';
    const files = JSON.parse(readFileSync(0,'utf8'));
    const parsed = Object.entries(files).map(([file, text]) => [file,
      new SourceTextModule(text).moduleRequests.map(request => request.specifier)]);
    process.stdout.write(JSON.stringify(parsed));
  `], { input: JSON.stringify(supplied), encoding: 'utf8', env: isolatedEnv(folder), maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return new Map(JSON.parse(result.stdout).map(([file, specifiers]) => {
    const pathSpecifiers = [...supplied[file].matchAll(/(['"`])(\.{1,2}\/[^'"\n`]+?\.(?:mjs|js)(?:[?#][^'"\n`]*)?)\1/g)].map(match => match[2]);
    return [file, [...new Set([...specifiers, ...pathSpecifiers].filter(name => name.startsWith('.')).map(name => relative(file, name)))]];
  }));
}
function missingEdges(edges) {
  return [...edges].flatMap(([from, to]) => to.filter(file => !edges.has(file) && !existsSync(path.join(root, file))).map(file => [from, file]));
}
function cyclicEdges(edges) {
  const reaches = (from, target, seen = new Set()) => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (edges.get(from) ?? []).some(next => reaches(next, target, seen));
  };
  return [...edges].flatMap(([from, to]) => to.filter(file => reaches(file, from)).map(file => from + ' -> ' + file)).sort();
}

test('D01 all production entry points load and the dependency scan catches an implicit retired path', async t => {
  const f = await box(t);
  const edges = graph(root);
  assert.deepEqual(missingEdges(edges), []);
  assert.deepEqual([...edges.values()].flat().filter(file => retiredSource.includes(file)), []);
  const contaminated = graph(root, { 'src/agy-cli-runner.mjs': "\nnew URL('./watch-worker.mjs', import.meta.url);" });
  assert.ok(missingEdges(contaminated).some(([from, to]) => from.endsWith('agy-cli-runner.mjs') && to === 'src/watch-worker.mjs'));
  for (const [worker, entry] of [['codex', 'runCodexTurn'], ['claude', 'runClaudeTurn'], ['agy', 'runAgyTurn']]) {
    const module = await import('../src/' + worker + '-cli-worker.mjs');
    assert.equal(typeof module[entry], 'function');
    await assert.rejects(module[entry]({ directory: path.join(f.home, worker) }), { code: 'ENOENT' });
  }
  const listening = await startHttpService({ port: 0 });
  try { assert.equal(new URL(listening.url).hostname, '127.0.0.1'); }
  finally { await listening.close(); }
});

test('D02 legacy config values are inert in the three actual registrations and modern settings are retained', async t => {
  const f = await box(t);
  const blocked = path.join(f.home, 'dsh-denied');
  const store = new RosterStore(f.roster);
  const service = createScopedAgents({ configFile: f.configFile, stateDirectory: path.dirname(f.roster) }, { store });
  f.cleanup(() => service.close());
  const listening = await startHttpService({ store, rosterId: store.identity(), port: 0,
    antigravityCallerTokenFile: f.desktopToken, managedCliTokenFile: f.managedToken,
    management: scopedManagement({ service }),
    resolveCaller: async () => ({ sessionId: '853adcf6-0864-4cad-a235-54fbd71341b1', cwd: f.workspace, pid: process.pid }),
  });
  f.cleanup(() => listening.close());
  const legacy = { target: 'dsh', dshDataRoot: blocked, hostBridgeFile: blocked, managedStateDirectory: { old: true },
    dshDefaultModelOnly: 'old', reportPort: listening.port, agentAutoCleanup: false, teamBoard: true,
    cliRoutes: { 'codex-cli': { proxy: 'direct' } },
    disabledTargets: ['dsh', 'old', null, ' CODEX-CLI ', 'codex-cli'], unknown: { deep: [1, false] } };
  const raw = JSON.stringify(legacy, null, 2) + '\n';
  await writeFile(f.configFile, raw);
  await mkdir(path.join(f.home, 'profiles'));
  await writeFile(path.join(f.home, 'profiles', 'dev.json'), JSON.stringify({
    workspace: f.workspace, managedStateDirectory: 'bad', target: 'dsh', reportPort: 42, disabledTargets: 4,
  }));
  const config = await loadConfig(f.configFile);
  assert.deepEqual(config.disabledTargets, ['codex-cli']);
  await assert.rejects(resolveBackend({ target: 'codex-cli' }, { config,
    adapterLoader: () => assert.fail('disabled target reached its adapter') }), { code: 'target-disabled' });
  assert.equal(config.configFile, f.configFile);
  assert.equal(config.stateDirectory, path.dirname(f.roster));
  assert.deepEqual(config.cliRoutes, legacy.cliRoutes);
  assert.equal(config.dshDataRoot, undefined);
  assert.notEqual(config.hostBridgeFile, blocked);
  const profile = await loadConfig(f.configFile, 'dev');
  assert.equal(profile.workspace, f.workspace);
  assert.equal(profile.reportPort, 42);
  assert.deepEqual(profile.disabledTargets, ['codex-cli']);
  assert.equal(await exists(blocked), false);
  for (const script of ['mcp-server', 'claude-report-bootstrap', 'antigravity-caller-bootstrap']) {
    const args = ['--no-warnings', path.join(root, 'src', script + '.mjs')];
    if (script !== 'mcp-server') args.push('--config', f.configFile);
    if (script === 'antigravity-caller-bootstrap') args.push('--no-cold-start', '--token-file', f.desktopToken);
    const client = await stdio(f, process.execPath, args, { FUTUREAIDE_CONFIG: f.configFile, FUTUREAIDE_REPORT_PORT: String(listening.port),
      ANTIGRAVITY_CONVERSATION_ID: 'd1-config-owner', ANTIGRAVITY_WORKSPACE: f.workspace });
    assert.ok((await tools(client)).some(name => name === 'fac_status'), script);
  }
  assert.equal(await readFile(f.configFile, 'utf8'), raw);
  await updateCliRoutes(config, { targets: ['claude-cli'], value: 'direct' });
  assert.deepEqual(await json(f.configFile), { ...legacy, cliRoutes: { ...legacy.cliRoutes, 'claude-cli': 'direct' } });
  assert.equal(await exists(blocked), false);
});

test('D03 old names and cleanup claims are readable and retired targets cannot fall through to a live backend', async t => {
  const f = await box(t);
  const store = new RosterStore(f.roster);
  f.cleanup(() => store.close());
  const old = seed(store, f, 'old', { target: undefined, state: 'completed', updatedAt: new Date(0).toISOString() });
  const explicit = seed(store, f, 'legacy', { target: 'dsh', cleanupRosterTicket: 'old-ticket', state: 'completed' });
  const orphan = seed(store, f, 'orphan', { ownerId: 'old-owner', target: 'dsh', state: 'completed' });
  store.db.prepare('DELETE FROM owners WHERE id=?').run(orphan.ownerId);
  const before = rows(store);
  for (const record of [old, explicit, orphan]) {
    assert.equal(targetOf(store.get(record.agentId)), 'dsh');
    assert.equal(store.resolveTaskKeyAnyOwner(record.taskKey, { readOnly: true }).agentId, record.agentId);
    await assert.rejects(resolveBackend(record), { code: 'target-retired' });
  }
  const cleanup = createRosterCleanup({ stateDirectory: path.dirname(f.roster) }, {
    desktop: { inspect: async () => assert.fail('retired record reached a live adapter') },
  });
  assert.ok((await cleanup.inventory()).items.every(item => item.reason === 'target-retired' && item.eligible === false));
  assert.deepEqual(store.gcStaleAgents(), []);
  assert.deepEqual(rows(store), before);
  assert.equal(store.get(explicit.agentId).cleanupRosterTicket, 'old-ticket');
  assert.equal(DEFAULT_TARGET, 'codex-cli');
  assert.equal(normalizeTarget(), 'codex-cli');
  for (const target of TARGETS) {
    const adapter = await resolveBackend({ target }, {
      deps: { readNativeState: () => ({}), requestDirectory: () => f.home },
    });
    assert.equal(adapter.target, target);
  }
});

test('D04 extracted helpers, native cleanup and the Git guard still serve live entry points', async t => {
  const f = await box(t);
  assert.equal(endedState({ kind: 'cancelled' }), 'cancelled');
  const failure = modelTurnError({ kind: 'error', error: { message: '401: private runtime text' } });
  assert.equal(failure.httpStatus, 401);
  assert.doesNotMatch(failure.message, /private runtime text/);
  assert.equal(errorResult(Object.assign(new Error('test'), { requestId: 'request' })).requestId, 'request');
  assert.equal(JSON.parse(boundedOutput({ text: 'x'.repeat(200) }, 80)).truncated, true);
  assert.equal(await maintenanceConfigPath(f.configFile, f.home), f.configFile);
  const checkout = () => execFileSync('git', ['-C', f.workspace, 'init', '-q', '--initial-branch=main'], { env: f.env, windowsHide: true });
  checkout();
  assert.equal((await git(f.workspace, ['rev-parse', '--is-inside-work-tree'], { env: f.env })).stdout.trim(), 'true');
  await assert.rejects(plainDirectoryPath(f.workspace, f.home), /inside|outside|escapes/i);
  const calls = [];
  const desktop = createDesktopCleanup({ stateDirectory: f.home, isProcessAlive: pid => pid === 73,
    readAgyTurn: async directory => { calls.push(directory); return { state: 'ended', endedAt: '2026-01-01T13:00:00Z', agyPid: 73 }; },
    nativeRequest: async () => assert.fail('unsupported native cleanup') });
  const entry = { target: 'agy-cli', ownerId: 'owner', agentId: 'agent', sessionId: 'session' };
  const observed = await desktop.inspect(entry, { requests: { run: { status: 'accepted' } } });
  assert.equal(observed.reason, 'agy-cli-process-still-alive');
  assert.deepEqual(calls, [path.join(f.home, 'scoped', 'owner', 'agent', 'agy-cli', 'turns', 'run')]);
  assert.equal((await desktop.inspect({ ...entry, target: 'dsh' }, {})).reason, 'unsupported-target');
});

test('D05 the frozen retirement list removes exactly 15 sources, 25 dedicated tests and 7 assets', async t => {
  const f = await box(t);
  const gone = [...retiredSource, ...retiredTests, ...retiredAssets];
  assert.deepEqual([retiredSource.length, retiredTests.length, retiredAssets.length], [15, 25, 7]);
  assert.equal(new Set(gone).size, 47);
  for (const file of gone) assert.equal(await exists(path.join(root, file)), false, file);
  if (!orphanPublicBaselineMissing) {
    const frozenPaths = gitSync(f, ['ls-tree', '-r', '--name-only', frozenSha, ...(prefix ? ['--', prefix] : [])], { encoding: 'utf8' });
    assert.ok(gone.every(file => frozenPaths.split(/\r?\n/).includes(prefix ? prefix + '/' + file : file)));
  }
  const spec = await json(path.join(root, 'package.json'));
  assert.equal(spec.version, '3.0.0');
  assert.ok(spec.files.every(item => !item.includes('dsh-plugin')));
  assert.ok((await readFile(path.join(root, 'src/scoped-agents.mjs'), 'utf8')).split('\n').length <= 1400);
  if (orphanPublicBaselineMissing) t.skip(ORPHAN_BASELINE_SKIP);
});

test('D06 no new static or dynamic cycles, with red controls for each edge kind', async t => {
  const baseline = await frozen(t);
  const current = graph(root);
  assert.ok(current.get('src/agent-backend.mjs').includes('src/claude-cli-backend.mjs'));
  for (const [edge, extra] of [['static', "\nimport './agent-backend.mjs';"], ['dynamic', "\nawait import('./agent-backend.mjs');"]]) {
    const mixed = graph(root, { 'src/config.mjs': extra });
    assert.ok(cyclicEdges(mixed).some(item => item === 'src/config.mjs -> src/agent-backend.mjs'), edge);
  }
  if (!baseline) {
    t.skip(ORPHAN_BASELINE_SKIP);
    return;
  }
  const oldCycles = new Set(cyclicEdges(graph(baseline.folder)));
  assert.deepEqual(cyclicEdges(current).filter(edge => !oldCycles.has(edge)), []);
});

test('D07 the launcher reads an isolated user configuration without touching workflow files', async t => {
  const f = await box(t);
  const workflow = path.join(f.workspace, 'AGENTS.md');
  const roles = path.join(f.home, 'roles.md');
  await writeFile(workflow, 'user workflow sentinel\n');
  await writeFile(roles, 'untouched user input\n');
  await writeFile(f.configFile, JSON.stringify({ teamConfigPath: 'roles.md', timeoutTiers: { low: 45 }, agentAutoCleanup: false }));
  const original = [sha(await readFile(workflow)), sha(await readFile(roles))];
  const config = await loadConfig(f.configFile);
  assert.equal(config.teamConfigPath, undefined);
  assert.equal(config.timeoutTiers, undefined);
  const result = run(f, 'src/cli.mjs', ['profiles', '--config', f.configFile]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).defaultProfile.workspace, f.workspace);
  assert.deepEqual([sha(await readFile(workflow)), sha(await readFile(roles))], original);
});

async function packageFixture(f) {
  const sourceRoot = path.join(f.home, 'runtime with \u4e2d\u6587 \u{03B1} \u{1F980}');
  await mkdir(sourceRoot);
  await cp(path.join(root, 'skills'), path.join(sourceRoot, 'skills'), { recursive: true });
  for (const folder of ['.codex-plugin', '.claude-plugin']) {
    await cp(path.join(root, folder), path.join(sourceRoot, folder), { recursive: true });
  }
  await cp(path.join(root, 'package.json'), path.join(sourceRoot, 'package.json'));
  await cp(path.join(root, 'install.ps1'), path.join(sourceRoot, 'install.ps1'));
  await cp(path.join(root, 'src'), path.join(sourceRoot, 'src'), { recursive: true });
  await mkdir(path.join(sourceRoot, 'scripts'));
  await cp(path.join(root, 'scripts', 'install-plugin.mjs'), path.join(sourceRoot, 'scripts', 'install-plugin.mjs'));
  const deps = path.join(sourceRoot, 'node_modules');
  const windows = process.platform === 'win32';
  await symlink(path.join(root, 'node_modules'), deps, windows ? 'junction' : 'dir');
  f.cleanup(() => windows ? rmdir(deps) : unlink(deps));
  const probe = path.join(sourceRoot, 'src', 'cli.mjs');
  await writeFile(probe, "console.log(JSON.stringify({ executable:process.execPath, config:process.env.FUTUREAIDE_CONFIG, argv:process.argv.slice(2), warnings:process.execArgv.includes('--no-warnings') })); process.exitCode=Number(process.argv.at(-1))||0;");
  return sourceRoot;
}

test('I01 three installers preserve disabled registrations and real cmd and POSIX shims carry Unicode, flags and exit codes', async t => {
  const f = await box(t);
  const sourceRoot = await packageFixture(f);
  const codexHome = path.join(f.home, 'codex');
  const antigravityPluginDir = path.join(f.home, 'agy-plugins');
  const binDir = path.join(f.home, 'bins with spaces');
  const codexConfig = "[plugins.\"futureaide-control@futureaide-control\"]\nenabled = false\n\n[unrelated]\nkept = true\n";
  await mkdir(codexHome);
  await writeFile(path.join(codexHome, 'config.toml'), codexConfig);
  const calls = [];
  const fakeClaude = path.join(f.home, 'fake-claude.mjs');
  const fakeClaudeRegistration = path.join(f.home, 'claude-user-plugin.json');
  await writeFile(fakeClaudeRegistration, 'futureaide-control@futureaide');
  await writeFile(fakeClaude, `
    import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
    const [group, operation, id] = process.argv.slice(2);
    if (group !== 'plugin' || !['marketplace', 'update', 'uninstall', 'install', 'list'].includes(operation)) process.exit(2);
    const registration = ${JSON.stringify(fakeClaudeRegistration)};
    if (operation === 'update' && !existsSync(registration)) {
      console.log(JSON.stringify({ outcome: 'failed', failureCode: 'not_installed' }));
      process.exit(1);
    }
    if (operation === 'install') writeFileSync(registration, id);
    if (operation === 'uninstall') unlinkSync(registration);
    const receipt = operation === 'list' ? [{ id: readFileSync(registration, 'utf8'), scope: 'user', version: '3.0.0' }]
      : { outcome: 'ok', ...(operation === 'update' ? { newVersion: '3.0.0' } : {}) };
    console.log(JSON.stringify(receipt));
  `);
  const execute = promisify(execFile);
  const runClaude = (cli, args) => runClaudeCommand(cli, args, {
    exec: (executable, argv, options) => {
      calls.push(argv);
      return execute(process.execPath, [executable, ...argv], { ...options, env: f.env, timeout: 5000 });
    },
  });
  const install = () => installPlugin({ sourceRoot, codexHome, configFile: f.configFile, antigravityPluginDir, binDir,
    claudeCli: fakeClaude, runClaude });
  const installed = await install();
  assert.ok(installed.codex.registered && installed.claude.registered && installed.antigravity.registered && installed.shims.registered);
  assert.equal(installed.claude.version, '3.0.0');
  assert.equal(installed.antigravity.version, '3.0.0');
  const launcherNames = ['fac', 'fac-wait', 'futureaide', 'futureaide-wait'];
  const windows = process.platform === 'win32';
  const launcherFiles = [...launcherNames, ...(windows ? launcherNames.map(name => name + '.cmd') : [])].sort();
  assert.deepEqual(installed.shims.files.map(file => path.basename(file)).sort(), launcherFiles);
  const claudePluginRoot = path.join(installed.claude.marketplaceRoot, 'plugins', 'futureaide-control');
  for (const [plugin, manifest, entry, script] of [
    [installed.codex.cacheRoot, '.mcp.json', 'futureaide', 'mcp-server.mjs'],
    [claudePluginRoot, '.mcp.json', 'futureaide-report', 'claude-report-bootstrap.mjs'],
    [antigravityPluginDir, 'mcp_config.json', 'futureaide', 'antigravity-caller-bootstrap.mjs'],
  ]) {
    const { mcpServers } = await json(path.join(plugin, manifest));
    const binding = mcpServers[entry];
    assert.equal(binding.command, process.execPath);
    assert.equal(binding.args[0], path.join(sourceRoot, 'src', script));
    assert.equal(binding.env.FUTUREAIDE_CONFIG, f.configFile);
    if (plugin === antigravityPluginDir) assert.deepEqual(binding.tools,
      Object.fromEntries([...PUBLIC_TOOLS, ...PARENT_TOOLS].map(name => [name, { eager: true }])));
    for (const doc of ['SKILL.md', 'REFERENCE.md']) {
      const relative = path.join('skills', 'futureaide-control', doc);
      assert.deepEqual(await readFile(path.join(plugin, relative)), await readFile(path.join(sourceRoot, relative)));
    }
  }
  const oldLaunchers = installed.shims.files.filter(file => path.basename(file).startsWith('futureaide'));
  for (const file of oldLaunchers) await writeFile(file, 'previous version launcher\n');
  await writeFile(f.configFile, JSON.stringify({ reportPort: 0, agentAutoCleanup: false, idleSessionCleanup: false }));
  assert.deepEqual((await install()).shims.files, installed.shims.files);
  for (const file of oldLaunchers) {
    const current = path.join(binDir, path.basename(file).replace(/^futureaide/, 'fac'));
    assert.deepEqual(await readFile(file), await readFile(current));
  }
  assert.ok(calls.every(args => args[1] !== 'install'));
  assert.match(await readFile(path.join(codexHome, 'config.toml'), 'utf8'), /enabled = false[\s\S]*kept = true/);
  const otherConfig = path.join(f.home, 'alternate \u00E9.json');
  const args = ['--names', 'lead/\u4e2d\u6587 with space', '--dry-run', '19'];
  const nodeExe = path.join(f.home, path.basename(process.execPath));
  await cp(process.execPath, nodeExe);
  const bindings = await installCliShims({ sourceRoot, configFile: f.configFile, binDir, nodeExecutable: nodeExe });
  if (windows) {
    for (const name of launcherNames) {
      const isWait = name.endsWith('-wait');
      const file = name + '.cmd';
      const expectedConfig = isWait ? otherConfig : f.configFile;
      const actualArgs = isWait ? ['wait', ...args] : args;
      const shim = path.join(binDir, file);
      assert.ok(bindings.files.includes(shim));
      const cmdline = '"' + [shim, ...args].map(arg => '"' + arg + '"').join(' ') + '"';
      const env = { ...f.env, ...(isWait ? { FUTUREAIDE_CONFIG: otherConfig } : {}) };
      const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', cmdline],
        { env, windowsVerbatimArguments: true, encoding: 'utf8', timeout: 15000, windowsHide: true });
      assert.equal(result.stderr, '');
      assert.equal(result.status, 19, result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), { executable: nodeExe, config: expectedConfig, argv: actualArgs, warnings: true });
    }
  }

  // Use an actual POSIX shell under Git for Windows, and /bin/sh on Unix.
  const gitLocation = process.platform === 'win32'
    ? execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', env: f.env, windowsHide: true }).split(/\r?\n/)[0]
    : undefined;
  const sh = gitLocation ? path.resolve(path.dirname(gitLocation), '..', 'bin', 'sh.exe') : 'sh';
  if (gitLocation) assert.ok(existsSync(sh), 'POSIX shim requires the Git for Windows shell');
  const shellPath = filename => process.platform === 'win32'
    ? '/' + filename[0].toLowerCase() + filename.slice(2).replaceAll('\\', '/') : filename;
  const shellWait = path.join(binDir, 'futureaide-wait');
  assert.ok(bindings.files.includes(shellWait));
  const result = spawnSync(sh, [shellPath(shellWait), ...args], {
    env: f.env, encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 19, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { executable: nodeExe, config: f.configFile, argv: ['wait', ...args], warnings: true });
  if (windows) {
    await cp(path.join(root, 'src', 'cli.mjs'), path.join(sourceRoot, 'src', 'cli.mjs'));
    const wait = path.join(binDir, 'futureaide-wait.cmd');
    const actualWait = (conv, taskKey) => spawnSync(process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', '""' + wait + '" --conv ' + conv + ' --keys ' + taskKey + ' --timeout 2"'],
      { cwd: f.workspace, env: f.env, windowsVerbatimArguments: true, encoding: 'utf8', timeout: 15000, windowsHide: true });
    const rejected = actualWait('d1-invalid', 'missing-task');
    assert.equal(rejected.status, 1);
    assert.equal(JSON.parse(rejected.stderr).code, 'task-receipt-unavailable');
    const store = new RosterStore(f.roster);
    let taskKey;
    try {
      const record = seed(store, f, 'completed', { target: 'codex-cli', ownerId: ownerIdForSource('antigravity', 'd1-install') },
        { conversationId: 'd1-install' });
      store.submitParentMessage(record.agentId, { kind: 'report', message: 'real wait receipt', final: true },
        { taskId: record.task.taskId, requestId: record.requestId, target: record.target });
      const current = store.get(record.agentId);
      store.save({ ...current, state: 'completed', observation: { taskId: record.task.taskId, tree: { settled: true, running: false, nodes: [] } } });
      taskKey = record.taskKey;
    } finally { store.close(); }
    const accepted = actualWait('d1-install', taskKey);
    assert.equal(accepted.stderr, '');
    assert.equal(accepted.status, 0, accepted.stdout);
    const payload = JSON.parse(accepted.stdout);
    assert.equal(payload.done, true, accepted.stdout);
    assert.equal(payload.results[0].message, 'real wait receipt');
  }
  const installer = path.join(sourceRoot, 'scripts', 'install-plugin.mjs');
  const installerArgs = ['--skip-claude', '--skip-antigravity', '--skip-shims', '--config', f.configFile, '--codex-home', codexHome];
  const retired = run(f, installer, ['--skip-host', '--dsh-home', path.join(f.home, 'forbidden'), ...installerArgs]);
  assert.equal(retired.status, 0, retired.stderr);
  const current = run(f, installer, installerArgs);
  assert.deepEqual([retired.status, retired.stdout, retired.stderr], [current.status, current.stdout, current.stderr]);
  assert.equal(await exists(path.join(f.home, 'forbidden')), false);
  if (windows) {
    const powershell = path.join(f.env.SystemRoot ?? f.env.SYSTEMROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const setup = extra => spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(sourceRoot, 'install.ps1'), '-SkipClaude', '-SkipAntigravity', '-Config', f.configFile,
      '-CodexHome', codexHome, ...extra],
    { cwd: f.workspace, env: f.env, encoding: 'utf8', timeout: 15000, windowsHide: true });
    const result = setup(['-SkipHost', '-DshHome', path.join(f.home, 'forbidden')]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).installed, true);
    const receipt = setup([]);
    assert.ifError(receipt.error);
    const withoutPid = stderr => stderr.replace(/^\(node:\d+\) /gm, '');
    assert.deepEqual([result.status, result.stdout, withoutPid(result.stderr)],
      [receipt.status, receipt.stdout, withoutPid(receipt.stderr)]);
    assert.equal(await exists(path.join(f.home, 'forbidden')), false);
  }

  const configBeforeRemoval = await readFile(f.configFile);
  const codexConfigFile = path.join(codexHome, 'config.toml');
  const unrelatedConfig = '[unrelated]\nkept = true\n';
  const codexContents = await readFile(codexConfigFile, 'utf8');
  await writeFile(codexConfigFile, codexContents
    .replace(/^\[plugins\."futureaide-control@futureaide-control"\]\r?\n[^[]*/m, '')
    .replace(/^\["marketplaces"\."futureaide-control"\]\r?\n[^[]*/m, '').trimEnd() + '\n');
  await rm(installed.codex.cacheRoot, { recursive: true });
  assert.equal(await readFile(fakeClaudeRegistration, 'utf8'), installed.claude.pluginId);
  await runClaude(fakeClaude, ['plugin', 'uninstall', installed.claude.pluginId, '--scope', 'user', '--json']);
  await rm(antigravityPluginDir, { recursive: true });
  const unrelatedLauncher = path.join(binDir, 'other-tool');
  await writeFile(unrelatedLauncher, 'keep');
  for (const file of bindings.files) await unlink(file);
  assert.equal(await readFile(codexConfigFile, 'utf8'), unrelatedConfig);
  assert.equal(await exists(installed.codex.cacheRoot), false);
  assert.equal(await exists(fakeClaudeRegistration), false);
  assert.equal(await exists(antigravityPluginDir), false);
  assert.deepEqual(readdirSync(binDir), ['other-tool']);
  assert.deepEqual(await readFile(f.configFile), configBeforeRemoval);
  if (windows) assert.equal(await exists(f.roster), true);

  const callsBeforeReinstall = calls.length;
  const reinstalled = await install();
  assert.ok(reinstalled.codex.registered && reinstalled.claude.registered && reinstalled.antigravity.registered);
  assert.deepEqual(calls.slice(callsBeforeReinstall).map(args => args[1]), ['marketplace', 'update', 'install', 'list']);
  assert.deepEqual(readdirSync(binDir).sort(), [...launcherFiles, 'other-tool'].sort());
  assert.match(await readFile(codexConfigFile, 'utf8'), /kept = true[\s\S]*enabled = true/);
  assert.deepEqual(await readFile(f.configFile), configBeforeRemoval);
  if (windows) assert.equal(await exists(f.roster), true);
});

async function predecessorListener(f) {
  const script = path.join(f.home, 'predecessor.mjs');
  await writeFile(script, `
    import { loadConfig } from ${JSON.stringify(new URL('../src/config.mjs', import.meta.url).href)};
    import { createScopedAgents } from ${JSON.stringify(new URL('../src/scoped-agents.mjs', import.meta.url).href)};
    import { startReportService } from ${JSON.stringify(new URL('../src/claude-report-server.mjs', import.meta.url).href)};
    import { scopedManagement } from ${JSON.stringify(new URL('../src/mcp-server.mjs', import.meta.url).href)};
    const config = await loadConfig(process.argv[2]);
    const service = createScopedAgents(config, { startSharedMonitor: async () => true });
    const listener = await startReportService({ store: service.store, port: 0,
      antigravityCallerTokenFile: config.antigravityCallerTokenFile, managedCliTokenFile: process.argv[3],
      management: scopedManagement({ service }) });
    process.on('message', async action => {
      if (action === 'close') { await listener.close(); process.send('closed'); }
      if (action === 'exit') { service.close(); process.disconnect(); }
    });
    process.send(listener.port);
  `);
  const child = fork(script, [f.configFile, f.managedToken], { cwd: f.workspace, env: f.env, execArgv: [], windowsHide: true });
  const exited = once(child, 'exit');
  f.cleanup(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  const [port] = await Promise.race([once(child, 'message'), exited.then(([code]) => { throw new Error('Predecessor exited: ' + code); })]);
  return { port, pid: child.pid,
    async close() { const closed = once(child, 'message'); child.send('close'); assert.equal((await closed)[0], 'closed'); },
    async exit() { child.send('exit'); assert.deepEqual(await exited, [0, null]); },
  };
}

async function assertOpenRequiresListenerAuthentication(t) {
  const f = await box(t);
  await writeFile(f.configFile, JSON.stringify({ stateDirectory: path.dirname(f.roster), workspace: f.workspace,
    reportPort: 0, antigravityCallerTokenFile: f.desktopToken }));
  const config = await loadConfig(f.configFile);
  const store = new RosterStore(f.roster);
  f.cleanup(() => store.close());
  const options = { store, rosterId: store.identity(), port: 0, antigravityCallerTokenFile: f.desktopToken,
    managedCliTokenFile: f.managedToken, management: () => {} };
  const original = await startHttpService(options);
  f.cleanup(() => original.close());
  assert.equal((await runMonitorHandover(config, store, 'seal')).phase, 'sealed');
  const tokens = await Promise.all([readFile(f.desktopToken), readFile(f.managedToken)]);
  await original.close();

  const holder = `monitor-${randomUUID()}`;
  const binding = monitorHandoverBinding(config, store);
  store.claimMonitorHandover(binding, holder, {}, 60000);
  const startedAt = await processStartTime(process.pid);
  assert.ok(startedAt);
  assert.equal(recordMonitorPid(store, holder, process.pid, startedAt), true);
  assert.equal(store.claimLease('idle-monitor:ready', holder, 60000), true);
  const other = await startHttpService({ ...options, port: original.port });
  f.cleanup(() => other.close());
  await Promise.all([writeFile(f.desktopToken, tokens[0]), writeFile(f.managedToken, tokens[1])]);
  assert.equal(store.verifyMonitorHandover(binding, holder, `${holder}:${process.pid}:${startedAt}`, original.port), true);
  await assert.rejects(runMonitorHandover(config, store, 'open'), { code: 'handover-caller-tokens-unverified' });
  assert.equal(store.intakeSealed(), true);
  assert.equal(store.lease('idle-monitor').holder, holder);
}

test('I02 seal fences frozen stdio and only a verified replacement monitor can open intake after a crash', async t => {
  const f = await box(t);
  const old = await frozen(t);
  if (!old) {
    await assertOpenRequiresListenerAuthentication(t);
    t.skip(ORPHAN_BASELINE_SKIP);
    return;
  }
  const store = new RosterStore(f.roster);
  f.cleanup(() => store.close());
  store.db.exec('ALTER TABLE team_board_messages ADD COLUMN authorRole TEXT');
  const lead = seed(store, f, 'lead');
  const child = seed(store, f, 'scout', { parentAgentId: lead.agentId, role: 'scout', readOnlyScout: true });
  const settings = { configFile: f.configFile, stateDirectory: path.dirname(f.roster), workspace: f.workspace,
    reportPort: 0, antigravityCallerTokenFile: f.desktopToken, agentAutoCleanup: false,
    idleSessionCleanup: false, antigravityColdStartMonitor: false };
  await writeFile(f.configFile, JSON.stringify(settings));
  const config = await loadConfig(f.configFile);
  const legacy = await (await old.load('claude-report-server')).startHttpService({ store, rosterId: store.identity(), port: 0,
    antigravityCallerTokenFile: f.desktopToken, managedCliTokenFile: f.managedToken, management: () => {} });
  try {
    await assert.rejects(runMonitorHandover(config, store, 'seal'), { code: 'handover-seal-unsupported' });
    assert.equal(store.intakeSealed(), false);
    assert.equal(store.monitorHandover(), undefined);
  } finally { await legacy.close(); }
  const live = await predecessorListener(f);
  const online = await legacyBridge(f, old, lead, live.port);
  assert.ok((await tools(online)).includes('futureaide_team'), 'frozen bridge sees compatible online tool list');
  const token = sha(await readFile(f.managedToken));
  const originalBearer = (await json(f.managedToken)).token;
  const originalDesktopBearer = (await json(f.desktopToken)).token;
  const shape = schema(store);
  assert.equal(store.claimLease('idle-monitor', 'old-monitor', 60000), true);
  await assert.rejects(runMonitorHandover({ ...config, reportPort: live.port === 65535 ? 65534 : live.port + 1 }, store, 'seal'),
    { code: 'handover-loopback-unavailable' });
  assert.equal(store.intakeSealed(), false);
  assert.equal(store.monitorHandover(), undefined);
  assert.equal((await runMonitorHandover(config, store, 'seal')).phase, 'sealed');
  assert.equal((await runMonitorHandover(config, store, 'seal')).phase, 'sealed');
  await assert.rejects(runMonitorHandover(config, store, 'start'), { code: 'handover-predecessor-present' });
  await assert.rejects(runMonitorHandover(config, store, 'open'), { code: 'handover-not-verified' });
  assert.throws(() => store.setIntakeSealed(false), { code: 'handover-not-verified' });
  const before = rows(store);
  const deny = await call(online, 'futureaide_board_post', { message: '@scout through compatible listener' });
  assert.equal(deny.error?.code, 'intake-sealed', JSON.stringify(deny));
  assert.equal((await call(online, 'futureaide_run_agent', { name: 'scout', message: 'sealed' })).error?.code, 'intake-sealed');
  assert.equal(store.claimLease('idle-monitor', 'incoming-monitor', 60000), false);
  assert.deepEqual(rows(store), before);
  assert.equal(sha(await readFile(f.managedToken)), token);
  await online.close();
  await live.close();
  store.releaseLease('idle-monitor', 'old-monitor');
  assert.equal(store.lease('idle-monitor'), undefined);
  assert.equal(processAlive(live.pid), true);
  await assert.rejects(runMonitorHandover(config, store, 'start'), { code: 'handover-predecessor-present' });
  await live.exit();
  const drainedLeaseRows = { ...before, leases: 0 };

  const offline = await legacyBridge(f, old, lead, live.port);
  const offlineTools = await tools(offline);
  assert.ok(offlineTools.includes('futureaide_board_post') && !offlineTools.includes('futureaide_run_agent'), 'real v2.4 fallback discovery');
  const failed = await call(offline, 'futureaide_board_post', { message: '@scout through frozen local writer' });
  assert.ok(failed.error, JSON.stringify(failed));
  assert.match(JSON.stringify(failed), /cutover-sealed/);
  assert.throws(() => store.db.prepare(`INSERT INTO team_board_routes(rootOwner,seq,targetAgent,requestId,urgent,status,body)
    VALUES (?,1,?,'frozen-direct',0,'pending','{}')`).run(lead.ownerId, child.agentId), /cutover-sealed/);
  assert.deepEqual(rows(store), drainedLeaseRows);
  for (const [message, final] of [['existing milestone', false], ['existing final', true]]) {
    const accepted = await call(offline, 'report_parent', { message, final });
    assert.ok(accepted.submissionId, JSON.stringify(accepted));
  }
  assert.deepEqual(rows(store), { ...drainedLeaseRows, submissions: before.submissions + 2 });
  assert.deepEqual(schema(store), shape);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'intake_sealed_%'").get().n, 2);

  let spawns = 0;
  assert.equal(await ensureSharedMonitor(config, store, { spawnProcess: () => { spawns++; } }), false);
  assert.equal(store.lease('idle-monitor'), undefined);
  assert.equal(spawns, 0);
  await assert.rejects(runMonitorHandover(config, store, 'start'), { code: 'handover-not-drained' });
  for (const member of [lead, child]) {
    const record = store.get(member.agentId);
    record.state = record.task.state = 'completed';
    assert.equal(store.save(record), true);
    for (const row of store.submissions(record.agentId, record.task.taskId))
      assert.equal(store.saveSubmissionDelivery(row.id, { state: 'delivered' }), true);
  }
  const withJournal = store.get(lead.agentId);
  withJournal.worktreeMerge = { key: 'I02-outstanding' };
  assert.equal(store.save(withJournal), true);
  await assert.rejects(runMonitorHandover(config, store, 'start'), { code: 'handover-not-drained' });
  delete withJournal.worktreeMerge;
  assert.equal(store.save(withJournal, { expectedTurn: { ...withJournal, worktreeMerge: { key: 'I02-outstanding' } } }), true);
  await assert.rejects(runMonitorHandover({ ...config, configFile: path.join(f.home, 'wrong.json') }, store, 'start'),
    { code: 'handover-binding-changed' });
  await assert.rejects(runMonitorHandover({ ...config, reportPort: live.port === 65535 ? 65534 : live.port + 1 }, store, 'start'),
    { code: 'handover-binding-changed' });

  // The starter exits, leaving only the actual detached candidate and its durable stage.
  const cutover = action => {
    const result = run(f, 'src/cli.mjs', ['cleanup', 'cutover', action, '--config', f.configFile],
      { FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: f.managedToken });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const waitFor = async (condition, description) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const value = condition();
      if (value) return value;
      await pause(100);
    }
    assert.fail(description);
  };
  const stop = async pid => {
    if (processAlive(pid)) process.kill(pid);
    await waitFor(() => !processAlive(pid), 'isolated monitor did not exit');
  };
  const claimed = cutover('start');
  assert.equal(claimed.phase, 'claimed');
  const reopen = new RosterStore(f.roster);
  const pids = new Set();
  f.cleanup(async () => {
    try { for (const pid of pids) await stop(pid); }
    finally { reopen.close(); }
  });
  const verified = async holder => {
    const identity = await waitFor(() => monitorProcess(reopen, holder), 'candidate never registered its process identity');
    pids.add(identity.pid);
    await waitFor(() => reopen.monitorHandover()?.phase === 'verified', 'candidate never verified the handover');
    assert.equal(reopen.intakeSealed(), true);
    assert.equal(reopen.lease('idle-monitor').holder, holder);
    assert.equal(reopen.lease('idle-monitor:ready').holder, holder);
    return identity.pid;
  };
  const crashed = await verified(claimed.holder);
  await stop(crashed);
  const crashedBearer = (await json(f.managedToken)).token;
  pids.delete(crashed);
  await assert.rejects(runMonitorHandover(config, reopen, 'open'), { code: 'handover-not-verified' });
  assert.equal(reopen.monitorHandover().phase, 'verified', 'the verified phase survived the candidate crash');
  const successor = cutover('start');
  assert.notEqual(successor.holder, claimed.holder);
  const successorPid = await verified(successor.holder);
  const tokenFile = await readFile(f.managedToken);
  const currentToken = JSON.parse(tokenFile);
  await writeFile(f.managedToken, JSON.stringify({ ...currentToken, token: 'a'.repeat(64) }));
  try {
    await assert.rejects(runMonitorHandover(config, reopen, 'open'), { code: 'handover-caller-tokens-unverified' });
    assert.equal(store.intakeSealed(), true);
    assert.equal(store.lease('idle-monitor').holder, successor.holder);
  } finally { await writeFile(f.managedToken, tokenFile); }
  assert.deepEqual(cutover('open'), { phase: 'open', holder: successor.holder });
  assert.equal(store.intakeSealed(), false);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'intake_sealed_%'").get().n, 0);
  assert.equal(store.claimLease('idle-monitor', 'incoming-monitor', 60000), false);
  assert.equal(store.lease('idle-monitor').holder, successor.holder);
  const replacementEndpoint = await json(f.managedToken);
  const desktopEndpoint = await json(f.desktopToken);
  assert.equal(replacementEndpoint.pid, successorPid);
  assert.equal(replacementEndpoint.port, live.port);
  assert.equal(replacementEndpoint.roster, store.identity());
  assert.equal(crashedBearer, originalBearer, 'the first candidate retained the frozen bridge bearer');
  assert.equal(replacementEndpoint.token, originalBearer, 'the restarted listener retained the frozen bridge bearer');
  assert.equal(desktopEndpoint.token, originalDesktopBearer, 'the restarted listener retained the desktop bearer');
  assert.equal(desktopEndpoint.pid, successorPid);
  await assert.rejects(runMonitorHandover(config, reopen, 'start'), { code: 'handover-not-sealed' });
  const OldStore = (await old.load('roster-store')).RosterStore;
  const previous = new OldStore(f.roster);
  try {
    const posted = previous.postBoardMessage({ rootOwnerId: lead.ownerId, text: 'cut back' });
    assert.equal(posted.text, 'cut back');
    assert.deepEqual(schema(store), shape);
  } finally { previous.close(); }
  await assertOpenRequiresListenerAuthentication(t);
});

test('I03 verified online backup round-trips cross-branch same-name stubs through a frozen writer', async t => {
  const f = await box(t);
  const old = await frozen(t);
  if (!old) {
    t.skip(ORPHAN_BASELINE_SKIP);
    return;
  }
  const store = new RosterStore(f.roster);
  const snapshot = path.join(f.home, 'verified-copy.sqlite');
  const entries = ['lead1', 'lead2'].map((branch, index) => {
    const record = seed(store, f, 'member' + index, { lifetime: 'once',
      state: 'completed', worktreeMerge: { key: 'journal-' + index, worktreeRemoved: true } });
    const stub = { agentId: record.agentId, rootOwnerId: record.ownerId, ownerId: record.ownerId,
      target: record.target, name: 'builder1', agentPath: branch + '/builder1', workspace: f.workspace,
      lastTaskSummary: 'original ' + index };
    return { record, stub };
  });
  const receipt = { applied: true, worktreeRemoved: true, recordClosed: true, stubSaved: true };
  try {
    for (const { record, stub } of entries) {
      assert.equal(store.closeMergedOnce(record, { taskKey: record.taskKey, stub, receipt }).recordClosed, true);
      assert.equal(store.get(record.agentId), undefined);
    }
    store.db.exec('ALTER TABLE team_agent_stubs ADD COLUMN role TEXT; ALTER TABLE team_agent_stubs ADD COLUMN readOnlyScout INTEGER');
    await backup(store.db, snapshot);
  } finally { store.close(); }
  const OldStore = (await old.load('roster-store')).RosterStore;
  const writer = new OldStore(snapshot);
  try {
    assert.equal(writer.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    for (const { record } of entries) assert.equal(writer.resolveTaskKey(record.ownerId, record.taskKey).agentId, record.agentId);
    assert.equal(writer.saveAgentStub({ ...entries[1].stub, lastTaskSummary: 'updated while rolled back' }), true);
  } finally { writer.close(); }
  const reopened = new RosterStore(snapshot);
  try {
    for (const [index, { record, stub: expected }] of entries.entries()) {
      const stub = reopened.getAgentStub(expected.rootOwnerId, expected.agentPath);
      assert.equal(stub?.agentId, expected.agentId);
      assert.equal(stub.lastTaskSummary, index === 1 ? 'updated while rolled back' : 'original 0');
      const key = reopened.resolveTaskKeyAnyOwner(record.taskKey, { readOnly: true });
      assert.equal(key.agentId, record.agentId);
      assert.equal(key.taskId, record.task.taskId);
      assert.deepEqual(reopened.mergeReceipt(record.taskKey).receipt, receipt);
    }
    assert.equal(reopened.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { reopened.close(); }
});

test('I04 non-default and existing default config bindings keep config, roster and token samples byte-for-byte', async t => {
  const f = await box(t);
  const sourceRoot = await packageFixture(f);
  const codexHome = path.join(f.home, 'codex');
  const settings = { sourceRoot, codexHome, skipClaude: true, skipAntigravity: true,
    binDir: path.join(f.home, 'shims') };
  const oldDefault = path.join(codexHome, 'futureaide-control', 'config.json');
  for (const configFile of [oldDefault, f.configFile]) {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, '{ "unexpected": {"old":true}, "disabledTargets": ["agy-cli"] }\n');
    const config = await loadConfig(configFile);
    const store = new RosterStore(path.join(config.stateDirectory, 'roster.sqlite'));
    store.close();
    const token = path.join(config.stateDirectory, 'managed-cli-caller.json');
    await writeFile(token, 'synthetic JSON token bytes');
    const paths = [configFile, path.join(config.stateDirectory, 'roster.sqlite'), token];
    const digestFiles = () => Promise.all(paths.map(file => readFile(file).then(sha)));
    const before = await digestFiles();
    for (let iteration = 0; iteration < 2; iteration++) {
      const installed = await installPlugin({ ...settings, ...(configFile === oldDefault ? {} : { configFile }) });
      assert.equal(installed.configFile, configFile);
      assert.deepEqual(await digestFiles(), before);
      const mcp = await json(path.join(installed.codex.cacheRoot, '.mcp.json'));
      assert.equal(mcp.mcpServers.futureaide.env.FUTUREAIDE_CONFIG, configFile);
    }
  }
});
