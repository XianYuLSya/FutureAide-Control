import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { isolatedEnvironment } from '../test/isolated-env.mjs';
import { installCliShims } from '../scripts/install-plugin.mjs';
import { startHttpService } from '../src/claude-report-server.mjs';
import { makeScopedServer, scopedManagement } from '../src/mcp-server.mjs';
import { reportUrl } from '../src/report-endpoint.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedInput } from '../src/scoped-input.mjs';
import { forwardCall } from '../src/tool-contract.mjs';

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
const operations = ['answer', 'board', 'inspect', 'list', 'run', 'status', 'team', 'wait'];
const publicOperations = ['answer', 'run', 'team'];
const names = prefix => operations.map(operation => prefix + '_' + operation);
const publicNames = () => publicOperations.map(operation => 'FAC_' + operation);
const identity = '11111111-2222-4333-8444-555555555555';
const contract = { 'x-futureaide-contract': '2.6' };
const timeout = { timeout: 5000 };
const tool = (tools, operation) => tools.find(item => new RegExp('^(?:FAC|fac|futureaide)_' + operation + '$').test(item.name));

function runInstalledShim({ root, env }, binDir, name, args) {
  const options = { env, cwd: root, encoding: 'utf8', timeout: 5000, windowsHide: true };
  if (process.platform === 'win32') {
    const shim = path.join(binDir, name + '.cmd');
    const shell = env.ComSpec ?? env.COMSPEC ?? 'cmd.exe';
    return spawnSync(`"${shim}" ${args.join(' ')}`, { ...options, shell });
  }
  return spawnSync(path.join(binDir, name), args, options);
}

async function fixture(t, { listener = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-n-'));
  const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex') };
  const configFile = path.join(root, 'config.json');
  const stateDirectory = path.join(root, 'state');
  const token = path.join(root, 'caller.json');
  const config = { workspace: root, idleSessionCleanup: false, antigravityColdStartMonitor: false,
    antigravityCallerTokenFile: token };
  const seen = { run: [], team: [], status: 0, wait: [] };
  const service = {
    async status() { seen.status++; return { ready: true, backends: {} }; },
    async run(args) {
      seen.run.push(args);
      return { name: args.name, target: 'codex-cli', state: 'queued', accepted: true, taskKey: 'fixture-key' };
    },
    async manageTeam(args) {
      seen.team.push(args);
      return { action: args.action, name: args.name ?? args.target, state: 'queued', accepted: true };
    },
    async wait(args) {
      seen.wait.push(args);
      return { items: [], done: true, timedOut: false };
    },
  };
  const resources = [];
  t.after(async () => {
    try { for (const close of resources.reverse()) await close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  let endpoint;
  if (listener) {
    const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
    resources.push(() => store.close());
    endpoint = await startHttpService({ store, rosterId: store.identity(), port: 0,
      antigravityCallerTokenFile: token, managedCliTokenFile: false,
      management: scopedManagement({ service }),
      resolveCaller: async () => ({ sessionId: identity, cwd: root, pid: process.pid }) });
    resources.push(() => endpoint.close());
  }
  await writeFile(configFile, JSON.stringify({ ...config, ...(endpoint ? { reportPort: endpoint.port } : {}) }));
  const connect = async transport => {
    const client = new Client({ name: 'fixture-host', version: '1.0.0' });
    resources.push(() => client.close());
    await client.connect(transport, timeout);
    return client;
  };
  return { root, env, configFile, seen,
    async codex() {
      const [left, right] = InMemoryTransport.createLinkedPair();
      const server = makeScopedServer({ configPath: configFile, env, scopedFactory: () => service });
      resources.push(() => server.close());
      await server.connect(right);
      return connect(left);
    },
    http(surface) {
      const headers = surface === undefined ? {} : { ...contract, 'x-futureaide-surface': surface };
      return connect(new StreamableHTTPClientTransport(new URL(reportUrl(endpoint.port)), { requestInit: { headers } }));
    },
    stdio(entry) {
      return connect(new StdioClientTransport({ command: process.execPath, cwd: root, stderr: 'pipe',
        args: [path.join(sourceRoot, 'src', entry + '.mjs')],
        env: { ...env, DSH_CONTROL_CONFIG: configFile, FUTUREAIDE_CONFIG: configFile,
          ANTIGRAVITY_CONVERSATION_ID: identity, ANTIGRAVITY_WORKSPACE: root } }));
    },
  };
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, timeout);
  assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
  return JSON.parse(result.content[0].text);
}

test('N1 Codex, Claude and Antigravity SDK list and call the same three public operations',
  { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const clients = [await f.codex(), await f.stdio('claude-report-bootstrap'),
      await f.stdio('antigravity-caller-bootstrap')];
    const directories = [];
    for (const client of clients) {
      const { tools } = await client.listTools({}, timeout);
      const team = tool(tools, 'team');
      assert.ok(team, 'the advertised team tool must be callable');
      assert.equal((await call(client, team.name, { action: 'status' })).ready, true);
      directories.push(tools.map(item => item.name).sort());
    }
    assert.equal(f.seen.status, 3);
    assert.deepEqual(directories, clients.map(() => publicNames()));
  });

function taskTimeoutFields(schema) {
  if (!schema || typeof schema !== 'object') return [];
  const own = Object.keys(schema.properties ?? {}).filter(key => key === 'timeout' || key === 'timeout_minutes');
  return [...own, ...Object.values(schema).flatMap(taskTimeoutFields)];
}

test('N1/T1 live run and team schemas drop task time limits while legacy wait retains 0–45 seconds',
  { timeout: 8000 }, async t => {
    const f = await fixture(t, { listener: false });
    const client = await f.codex();
    const { tools } = await client.listTools({}, timeout);
    assert.equal(tool(tools, 'wait'), undefined);
    await call(client, 'fac_wait', { timeout_seconds: 0 });
    await call(client, 'fac_wait');
    assert.deepEqual(f.seen.wait.map(options => options.timeoutSeconds), [0, 45]);
    assert.deepEqual(Object.fromEntries(['run', 'team'].map(operation =>
      [operation, [...new Set(taskTimeoutFields(tool(tools, operation)?.inputSchema))].sort()])), { run: [], team: [] });
  });

test('N2 the v2.5 worker header preserves the old directory and accepts cached run/team arguments',
  { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const client = await f.http('v2.5');
    const { tools } = await client.listTools({}, timeout);
    assert.deepEqual(tools.map(item => item.name).sort(), names('futureaide'));
    await call(client, 'futureaide_run', { name: 'cached-run', target: 'codex-cli',
      message: 'Offline dispatch', timeout: 'low', timeout_minutes: 2 });
    await call(client, 'futureaide_team', { action: 'resume', name: 'cached-run',
      message: 'Offline resume', timeout: 'medium', timeout_minutes: 3 });
    assert.equal(f.seen.run[0]?.name, 'cached-run');
    assert.equal(f.seen.team[0]?.name ?? f.seen.team[0]?.target, 'cached-run');
    const fields = args => Object.keys(args).filter(key => /^timeout/i.test(key)).sort();
    assert.deepEqual([fields(f.seen.run[0]), fields(f.seen.team[0])], [[], []]);
  });

test('N2 unmarked SDK and fac-v3 header list and call the new worker surface', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const actual = [];
  for (const surface of [undefined, 'fac-v3']) {
    const client = await f.http(surface);
    const { tools } = await client.listTools({}, timeout);
    assert.equal((await call(client, tool(tools, 'team').name, { action: 'status' })).ready, true);
    actual.push(tools.map(item => item.name).sort());
  }
  assert.deepEqual(actual, [publicNames(), publicNames()]);
});

test('B6-01 forwarding requires a boolean unlimited marker on the selected launch tool', () => {
  const definition = (name, unlimited) => ({ name, _meta: { 'futureaide/unlimited': unlimited } });
  const task = { name: 'child', message: 'Offline dispatch' };
  for (const [name, args] of [['fac_run', task], ['futureaide_run_agent', task], ['futureaide_send_agent', task],
    ['fac_team', { action: 'resume', name: 'child' }], ['fac_team', { action: 'adopt', ...task }]]) {
    const isTeam = name === 'fac_team';
    const current = isTeam ? 'fac_team' : 'fac_run';
    const compatible = isTeam ? 'futureaide_team' : 'futureaide_run';
    for (const unlimited of [undefined, false, 'true']) {
      assert.throws(() => forwardCall(name, args, [definition(current, unlimited), definition(compatible, true)]),
        { code: 'surface-upgrade-required' });
    }
    assert.deepEqual(forwardCall(name, args, [definition(current, true), definition(compatible, false)]),
      { name: current, arguments: args });
  }
  for (const name of ['futureaide_run_agent', 'futureaide_send_agent']) {
    assert.throws(() => forwardCall(name, task, [definition(name, false), definition('fac_status', true)]),
      { code: 'surface-upgrade-required' });
    assert.deepEqual(forwardCall(name, task, [definition(name, true)]), { name, arguments: task });
  }
  assert.throws(() => forwardCall('fac_run', task, [definition('futureaide_run_agent', 'true')]),
    { code: 'surface-upgrade-required' });
  assert.deepEqual(forwardCall('fac_run', task, [definition('futureaide_run_agent', true)]),
    { name: 'futureaide_run_agent', arguments: { mode: 'queue', ...task } });
});

test('B6-02 Codex plugin description omits configurable task time limits', async () => {
  const manifest = JSON.parse(await readFile(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'));
  assert.doesNotMatch(manifest.interface.longDescription, /可配置任务时限/u);
});

test('N1 installed fac and fac-wait preserve the old shim stdout, stderr, and exit code', { timeout: 15_000 }, async t => {
  const f = await fixture(t, { listener: false });
  const binDir = path.join(f.root, 'bin');
  const scripts = await installCliShims({ sourceRoot, configFile: f.configFile, binDir });
  assert.equal(scripts.registered, true);
  const run = (name, args) => {
    const result = runInstalledShim(f, binDir, name, args);
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const { status, stdout, stderr } = result;
    return { status, stdout, stderr };
  };
  const wait = ['--conv', 'offline-unknown', '--timeout', '0', '--raw'];
  const old = run('futureaide', ['wait', ...wait]);
  const oldWait = run('futureaide-wait', wait);
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(JSON.parse(old.stdout), { items: [], timedOut: false });
  assert.deepEqual(oldWait, old);
  const fresh = run('fac', ['wait', ...wait]);
  const freshWait = run('fac-wait', wait);
  assert.deepEqual({ fac: fresh, 'fac-wait': freshWait }, { fac: old, 'fac-wait': old });
});

test('N1 the generated wakeCmd runs through the installed fac-wait entry', { timeout: 10000 }, async t => {
  const f = await fixture(t, { listener: false });
  const binDir = path.join(f.root, 'bin');
  const shims = await installCliShims({ sourceRoot, configFile: f.configFile, binDir });
  assert.equal(shims.registered, true);
  const input = createScopedInput({});
  const wakeCmd = input.buildWakeCmd({ source: 'antigravity' }, 'abc123', { extra: { contract: '2.6' } });
  const [command, ...wakeArgs] = wakeCmd.split(' ');
  const args = [...wakeArgs, '--conv', 'offline-unknown', '--timeout', '0', '--raw'];
  const result = runInstalledShim(f, binDir, command, args);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { items: [], timedOut: false });
  assert.equal(command, 'fac-wait');
});

test('T1/N1 CLI help retains the wait deadline and drops the team task deadline', { timeout: 8000 }, async t => {
  const f = await fixture(t, { listener: false });
  const result = spawnSync(process.execPath, [path.join(sourceRoot, 'src', 'cli.mjs'), '--help'],
    { env: f.env, cwd: f.root, encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const usage = result.stdout.split(/\r?\n/);
  assert.match(result.stdout, /--config PATH\s+可选的本地配置文件/);
  assert.match(result.stdout, /写入结果不明确时，命令不会自动重试/);
  const wait = usage.find(line => /^\s+wait\s/.test(line));
  assert.match(wait, /--timeout(?:-seconds)? SECONDS/);
  const team = usage.slice(1, usage.indexOf(wait)).join('\n');
  assert.doesNotMatch(team, /--timeout(?:-minutes)?\b/);
});
