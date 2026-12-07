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
const publicOperations = ['answer', 'new_A', 'new_T', 'run', 'team'];
const publicNames = () => publicOperations.map(operation => 'FAC_' + operation);
const identity = '11111111-2222-4333-8444-555555555555';
const contract = { 'x-futureaide-contract': '2.6' };
const timeout = { timeout: 5000 };
const tool = (tools, operation) => tools.find(item => item.name === 'FAC_' + operation);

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
  const seen = { run: [], say: [], team: [], list: 0 };
  const service = {
    async list() { seen.list++; return { scope: 'team', items: [] }; },
    async run(args) {
      seen.run.push(args);
      return { name: args.name, target: 'codex-cli', state: 'queued', accepted: true, taskKey: 'fixture-key', wakeCmd: 'fac-wait' };
    },
    async say(args) {
      seen.say.push(args);
      return { name: args.name, target: 'codex-cli', state: 'queued', accepted: true, taskKey: 'say-key', wakeCmd: 'fac-wait' };
    },
    async manageTeam(args) {
      seen.team.push(args);
      return { action: args.action, name: args.name, ok: true };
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

async function callError(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, timeout);
  assert.equal(result.isError, true, JSON.stringify(result.content));
  return JSON.parse(result.content[0].text);
}

test('N1 Codex, Claude and Antigravity SDK list and call the same five public operations',
  { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const clients = [await f.codex(), await f.stdio('claude-report-bootstrap'),
      await f.stdio('antigravity-caller-bootstrap')];
    const directories = [];
    for (const client of clients) {
      const { tools } = await client.listTools({}, timeout);
      const team = tool(tools, 'team');
      const say = tool(tools, 'run');
      assert.ok(team, 'the advertised team tool must be callable');
      assert.ok(say, 'the advertised run tool must be callable');
      assert.deepEqual((await call(client, team.name, {})).items, []);
      assert.equal((await call(client, say.name, { name: 'helper', message: 'urgent' })).taskKey, 'say-key');
      directories.push(tools.map(item => item.name).sort());
    }
    assert.equal(f.seen.list, 3);
    assert.equal(f.seen.say.length, 3);
    assert.deepEqual(directories, clients.map(() => publicNames()));
  });

function taskTimeoutFields(schema) {
  if (!schema || typeof schema !== 'object') return [];
  const own = Object.keys(schema.properties ?? {}).filter(key => key === 'timeout' || key === 'timeout_minutes');
  return [...own, ...Object.values(schema).flatMap(taskTimeoutFields)];
}

test('N1/T1 live schemas drop task time limits and reject removed MCP wait tool',
  { timeout: 8000 }, async t => {
    const f = await fixture(t, { listener: false });
    const client = await f.codex();
    const { tools } = await client.listTools({}, timeout);
    assert.equal(tool(tools, 'wait'), undefined);
    assert.equal((await callError(client, 'fac_wait', { timeout_seconds: 0 })).error.code, 'unknown-tool');
    assert.deepEqual(Object.fromEntries(['new_A', 'run', 'team'].map(operation =>
      [operation, [...new Set(taskTimeoutFields(tool(tools, operation)?.inputSchema))].sort()])), { new_A: [], run: [], team: [] });
  });

test('N2 all HTTP surfaces serve only the strict five FAC_* tools with zero legacy compatibility',
  { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const actual = [];
    for (const surface of [undefined, 'fac-v3', 'v2.5']) {
      const client = await f.http(surface);
      const { tools } = await client.listTools({}, timeout);
      assert.deepEqual((await call(client, tool(tools, 'team').name, {})).items, []);
      assert.equal((await callError(client, 'futureaide_run', { name: 'x', message: 'y' })).error.code, 'unknown-tool');
      assert.equal((await callError(client, 'FAC_team', { action: 'status' })).error.code, 'invalid-arguments');
      assert.equal((await callError(client, 'FAC_team', { action: 'kick', name: 'x' })).error.code, 'invalid-arguments');
      actual.push(tools.map(item => item.name).sort());
    }
    assert.deepEqual(actual, [publicNames(), publicNames(), publicNames()]);
  });

test('B6-01 forwarding requires boolean unlimited and team markers on FAC_new_A and FAC_run and rejects legacy calls', () => {
  const definition = (name, unlimited, teams = true) => ({ name,
    _meta: { 'futureaide/unlimited': unlimited, ...(teams ? { 'futureaide/teams': true } : {}) } });
  const task = { name: 'child', message: 'Offline dispatch' };
  for (const name of ['FAC_new_A', 'FAC_run']) {
    for (const unlimited of [undefined, false, 'true']) {
      assert.throws(() => forwardCall(name, task, [definition(name, unlimited)]),
        { code: 'surface-upgrade-required' });
    }
    // An older service still runs FAC_run as create-or-continue.
    assert.throws(() => forwardCall(name, task, [definition(name, true, false)]), { code: 'surface-upgrade-required' });
    assert.deepEqual(forwardCall(name, task, [definition(name, true)]), { name, arguments: task });
  }
  assert.throws(() => forwardCall('FAC_new_T', { root: 'D:/project' }, [definition('FAC_new_T', true, false)]),
    { code: 'surface-upgrade-required' });
  assert.deepEqual(forwardCall('FAC_new_T', { root: 'D:/project' }, [definition('FAC_new_T', true)]),
    { name: 'FAC_new_T', arguments: { root: 'D:/project' } });
  for (const legacy of ['FAC_say']) {
    assert.throws(() => forwardCall(legacy, task, [definition(legacy, true)]), { code: 'unknown-tool' });
  }
  for (const legacy of ['fac_run', 'futureaide_run_agent', 'futureaide_send_agent', 'fac_team']) {
    assert.throws(() => forwardCall(legacy, task, [definition(legacy, true)]), { code: 'unknown-tool' });
  }
  for (const removedAction of ['status', 'resume', 'adopt', 'priority', 'kick']) {
    assert.throws(() => forwardCall('FAC_team', { action: removedAction, name: 'child' }, [definition('FAC_team', true)]),
      { code: 'invalid-arguments' });
  }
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
