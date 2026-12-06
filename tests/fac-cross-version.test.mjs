import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { isolatedEnvironment } from '../test/isolated-env.mjs';
import { createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { reportUrl } from '../src/report-endpoint.mjs';
import { RosterStore } from '../src/roster-store.mjs';

const modern = ['answer', 'board', 'inspect', 'list', 'run', 'status', 'team', 'wait'];
const split = ['run_agent', 'send_agent', 'wait_agents', 'status'];
const mixed = ['run', 'run_agent', 'board_post'];
const definition = (prefix, operation) => ({
  name: prefix + operation,
  inputSchema: { type: 'object', properties: prefix === 'futureaide_' && ['run', 'team'].includes(operation)
    ? { timeout: { type: 'string' } } : {} },
  _meta: { 'futureaide/contract': '2.6', 'futureaide/version': '2.7.1' },
});
const deadline = { timeout: 5000 };
const healthPath = new URL('healthz', reportUrl(0)).pathname;

for (const [host, entry] of [['Codex'], ['Claude', 'claude-report-bootstrap'], ['Antigravity', 'antigravity-caller-bootstrap']]) {
  test(`N2-01/B6-01 ${host} forwards cached launches only to an advertised unlimited tool`, { timeout: 15000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'fac-interop-'));
    const stateDirectory = path.join(root, 'state');
    const tokenFile = path.join(root, 'token.json');
    const config = path.join(root, 'config.json');
    const rosterPath = path.join(stateDirectory, 'roster.sqlite');
    const roster = new RosterStore(rosterPath);
    const rosterId = roster.identity();
    const ownerId = 'fixture-owner';
    const agentId = 'fixture-parent';
    const taskId = 'fixture-task';
    const requestId = 'fixture-request';
    const target = 'codex-cli';
    if (!entry) {
      roster.saveOwner({ ownerId, source: 'codex', conversationId: 'fixture-conversation', workspace: root });
      roster.insert({ name: 'parent', ownerId, agentId, target, workspace: root, state: 'running',
        task: { taskId, requestId, dispatches: [{ requestId, kind: 'task', accepted: true }] } });
      roster.insert({ name: 'child', ownerId, agentId: 'fixture-child', parentAgentId: agentId,
        target, workspace: root, state: 'idle' });
    }
    roster.close();
    const lists = [];
    const calls = [];
    let unlimited;
    let mixedUnlimitedTool = 'run';
    let directory = 'v2.5';
    const server = http.createServer(async (req, res) => {
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.url === healthPath) return send(200, { ok: true, management: true, roster: rosterId, surface: 'v2.5', version: '2.7.1' });
      if (req.method !== 'POST') return res.writeHead(405).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined) return res.writeHead(202).end();
      const surface = req.headers['x-futureaide-surface'];
      const prefix = directory === 'fac-v3' ? 'fac_' : 'futureaide_';
      const selected = directory === 'mixed' ? mixed
        : directory === 'fac-v3' || (directory === 'v2.5' && surface === 'v2.5') ? modern : split;
      const reply = result => send(200, { jsonrpc: '2.0', id, result });
      if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: 'frozen-protocol', version: '2.7.1' } });
      if (method === 'tools/list') {
        lists.push([surface, req.headers['x-futureaide-contract']]);
        return reply({ tools: selected.map(name => {
          const tool = definition(prefix, name);
          if (directory === 'mixed') {
            tool._meta['futureaide/version'] = '2.6.0';
            if (name === mixedUnlimitedTool) tool._meta['futureaide/unlimited'] = true;
          } else if (unlimited !== undefined) tool._meta['futureaide/unlimited'] = unlimited;
          return tool;
        }) });
      }
      if (method !== 'tools/call') return send(400, {});
      calls.push([surface, params.name, params.arguments]);
      if (!selected.some(name => params.name === prefix + name)) return send(400, {});
      return reply({ content: [{ type: 'text', text: JSON.stringify({ name: params.name }) }] });
    });
    let client;
    let bridge;
    t.after(async () => {
      await client?.close();
      await bridge?.close();
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const port = server.address().port;
    await writeFile(tokenFile, JSON.stringify({ port, token: 'fixture' }));
    await writeFile(config, JSON.stringify({ workspace: root, reportPort: port, idleSessionCleanup: false,
      antigravityColdStartMonitor: false, antigravityCallerTokenFile: tokenFile }));
    const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex') };
    client = new Client({ name: 'cross-version-host', version: '1' });
    if (entry) {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../src/' + entry + '.mjs', import.meta.url))],
        cwd: root, stderr: 'pipe',
        env: { ...env, DSH_CONTROL_CONFIG: config, FUTUREAIDE_CONFIG: config,
          ANTIGRAVITY_CONVERSATION_ID: 'offline-fixture', ANTIGRAVITY_WORKSPACE: root },
      }), deadline);
      const { tools } = await client.listTools({}, deadline);
      assert.deepEqual(tools.map(tool => tool.name).sort(), ['FAC_answer', 'FAC_run', 'FAC_team']);
      assert.equal(tools.find(tool => tool.name === 'FAC_run')._meta?.['futureaide/unlimited'], undefined);
      assert.deepEqual(lists.slice(0, 2), [['fac-v3', '2.6'], ['v2.5', '2.6']]);
    } else {
      const [left, right] = InMemoryTransport.createLinkedPair();
      bridge = createCliCallbackServer({ roster: rosterPath, agentId, taskId, requestId, target, port, token: 'fixture',
        env: { ...env, FUTUREAIDE_MANAGED_CLI: '1' } });
      await bridge.server.connect(right);
      await client.connect(left, deadline);
    }
    const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, deadline);
    const reads = [['status', {}], ['wait', {}], ['inspect', { name: 'child', view: 'report', task: 1 }]];
    for (const [name, args] of reads) {
      const result = await call('fac_' + name, args);
      assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
      assert.equal(JSON.parse(result.content[0].text).name, 'futureaide_' + name);
    }
    assert.deepEqual(calls.splice(0).map(([surface, name]) => [surface, name]),
      reads.map(([name]) => ['v2.5', 'futureaide_' + name]));
    const run = { name: 'child', message: 'Run offline', mode: 'steer', model: 'fixture-model', effort: 'low' };
    const batch = { target: 'claude-cli', mode: 'queue', tasks: [{ name: 'child', message: 'Batch fixture' }] };
    const resume = { action: 'resume', name: 'child' };
    const launches = [
      ['fac_run', { ...run, timeout: 'low', timeout_minutes: 3 }, 'run', run],
      ['futureaide_run_agent', { ...batch, timeout: 'max', tasks: [{ ...batch.tasks[0], timeout_minutes: 2 }] }, 'run', batch],
      ['futureaide_send_agent', run, 'run', run],
      ['fac_team', { ...resume, timeout: 'medium' }, 'team', resume],
    ];
    if (entry) {
      const adopt = { action: 'adopt', name: 'child', message: 'Adopt offline' };
      launches.push(['fac_team', { ...adopt, timeout_minutes: 2 }, 'team', adopt]);
    }
    for (directory of ['v2.5', 'fac-v3']) {
      unlimited = directory === 'fac-v3' ? 'true' : undefined;
      for (const [name, args] of launches) {
        const result = await call(name, args);
        assert.equal(result.isError, true, JSON.stringify(result.content));
        assert.equal(JSON.parse(result.content[0].text).error.code, 'surface-upgrade-required');
      }
      assert.deepEqual(calls, []);
      unlimited = true;
      for (const [name, args, operation, expected] of launches) {
        const result = await call(name, args);
        const selected = (directory === 'fac-v3' ? 'fac_' : 'futureaide_') + operation;
        assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
        assert.deepEqual(JSON.parse(result.content[0].text), { name: selected });
        assert.deepEqual(calls.shift(), [directory, selected, expected]);
      }
      assert.deepEqual(calls, []);
    }
    directory = 'split';
    const plain = { name: 'child', message: 'Legacy fixture' };
    const aliases = ['futureaide_run_agent', 'futureaide_send_agent'];
    unlimited = false;
    for (const name of ['fac_run', ...aliases]) {
      const result = await call(name, plain);
      assert.equal(result.isError, true, JSON.stringify(result.content));
      assert.equal(JSON.parse(result.content[0].text).error.code, 'surface-upgrade-required');
    }
    assert.deepEqual(calls, []);
    unlimited = true;
    for (const [name, target, args] of [['fac_run', aliases[0], { ...plain, mode: 'queue' }],
      ...aliases.map(alias => [alias, alias, plain])]) {
      const result = await call(name, plain);
      assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
      assert.deepEqual(JSON.parse(result.content[0].text), { name: target });
      assert.deepEqual(calls.shift(), ['v2.5', target, args]);
    }
    assert.deepEqual(calls, []);
    directory = 'mixed';
    const mixedLaunches = ['fac_run', aliases[0]];
    const results = [];
    for (const name of mixedLaunches) results.push(await call(name, plain));
    assert.deepEqual(calls, [], `Calls reached the unmarked legacy tool: ${JSON.stringify(calls)}`);
    for (const result of results) {
      assert.equal(result.isError, true, JSON.stringify(result.content));
      assert.equal(JSON.parse(result.content[0].text).error.code, 'surface-upgrade-required');
    }
    mixedUnlimitedTool = 'run_agent';
    for (const name of mixedLaunches) {
      const result = await call(name, plain);
      assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
      assert.deepEqual(JSON.parse(result.content[0].text), { name: aliases[0] });
      assert.deepEqual(calls.shift(), ['fac-v3', aliases[0], { ...plain, mode: 'queue' }]);
    }
    assert.deepEqual(calls, []);
  });
}
