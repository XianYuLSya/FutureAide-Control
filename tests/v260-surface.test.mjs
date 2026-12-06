import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ownerIdForSource } from '../src/calling-context.mjs';
import { postLoopbackJsonRpc } from '../src/antigravity-caller-bootstrap.mjs';
import { createCliCallbackServer, createSseRpcReader } from '../src/cli-callback-bridge.mjs';
import { CLI_CALLBACK_PATH, startHttpService } from '../src/claude-report-server.mjs';
import { registerScopedTools, scopedManagement } from '../src/mcp-server.mjs';
import { reportUrl } from '../src/report-endpoint.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import {
  CURRENT_SURFACE, SURFACE_HEADER, currentContractHeaders, forwardCall, inspectSchema, publicTool, v25ContractHeaders,
} from '../src/tool-contract.mjs';

async function connect(t, service, options = {}) {
  const server = new McpServer({ name: 'surface-fixture', version: '1.0.0' });
  registerScopedTools(server, { service, ...options });
  const client = new Client({ name: 'surface-test', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError, data: JSON.parse(result.content[0].text) };
}

const longBody = '中文🧭"\n'.repeat(5000);

test('v2.6 MCP wait keeps two full reports, cursor and parent answers in both views', async t => {
  const parentAnswers = [{ answerId: 'parent-answer', message: 'Parent answer:\n继续。' }];
  const events = ['甲', '乙'].map(name => ({ name, type: 'final', message: longBody }));
  const client = await connect(t, {
    wait(args, extra) {
      assert.equal(extra.contract, '2.6');
      assert.equal(args.barrier, 'all');
      assert.equal(args.taskKeys, undefined);
      return { events, parentAnswers, nextCursor: 'continue', reason: 'event' };
    },
  });
  for (const detail of [false, true]) {
    const result = await call(client, 'fac_wait', { detail });
    assert.deepEqual(result.data.events.map(event => event.message), [longBody, longBody]);
    assert.deepEqual(result.data.parentAnswers, [{ message: parentAnswers[0].message }]);
    assert.equal(result.data.nextCursor, 'continue');
  }
});

test('v2.6 inspect forwards selectors, publishes full report and returns failed member as data', async t => {
  const error = { code: 'turn-failed', message: 'ended' };
  const service = {
    inspect(args, extra) {
      assert.equal(extra.contract, '2.6');
      if (args.view === 'report') {
        assert.equal(args.name, '甲');
        assert.equal(args.submissionId, undefined);
        return { text: longBody };
      }
      assert.equal(args.target, '甲');
      assert.equal(args.taskKey, 'original');
      return { name: '甲', state: 'failed', error, reports: {
        total: 1, items: [{ submission_ref: 'report', final: true, characters: 25000 }],
      } };
    },
  };
  const client = await connect(t, service);
  assert.equal((await call(client, 'fac_inspect', { view: 'report', name: '甲' })).data.text, longBody);
  const summary = await call(client, 'fac_inspect', { target: '甲', task_key: 'original' });
  assert.equal(summary.isError, undefined);
  assert.deepEqual(summary.data.error, error);
  assert.deepEqual(summary.data.reports.items, [{ submission_ref: 'report', final: true, characters: 25000 }]);
  const oldClient = await connect(t, service, { surface: CURRENT_SURFACE, contract: undefined });
  const legacy = await call(oldClient, 'futureaide_inspect', { view: 'report', name: '甲' });
  assert.equal(legacy.data.error.code, 'invalid-arguments');
});

test('v2.7 short receipts keep named dispatch keys and one wake command', async t => {
  const received = [];
  const item = (name, taskKey) => ({ name, taskKey, spec: 'codex-cli model (high)', timeoutMinutes: 120,
    wakeCmd: 'fac-wait', worktreePath: 'worktree', delivery: 'local-pending' });
  const client = await connect(t, {
    run(args, extra) {
      assert.equal(extra.contract, '2.6');
      received.push(args);
      return args.tasks
        ? { batch: true, items: args.tasks.map(({ name }, index) => item(name, 'key-' + index)), wakeCmd: 'fac-wait' }
        : item(args.name, 'original');
    },
  });
  const run = await call(client, 'fac_run', { name: 'member', message: 'work', timeout: 'medium' });
  assert.deepEqual(run.data, { name: 'member', wakeCmd: 'fac-wait', taskKey: 'original' });
  const tasks = [{ name: 'first', message: 'one' }, { name: 'second', message: 'two', timeout: 'max' }];
  const batch = await call(client, 'fac_run', { tasks, timeout: 'medium' });
  assert.deepEqual(batch.data, { items: [{ name: 'first', taskKey: 'key-0' }, { name: 'second', taskKey: 'key-1' }],
    wakeCmd: 'fac-wait' });
  for (const args of [{ name: 'missing-message' }, { message: 'missing name' },
    { tasks: [{ name: 'valid', message: 'yes' }, { name: 'empty-message', message: ' ' }] }]) {
    assert.equal((await call(client, 'fac_run', args)).data.error.code, 'invalid-arguments');
  }
  assert.equal(received.length, 2);
  assert.equal(received[0].timeout, undefined);
  assert.deepEqual(received[1].tasks, tasks.map(({ timeout, ...task }) => task));
});

test('forwarder uses the advertised older schema for lossless aliases and rejects latest-report requests', () => {
  const directory = [{ name: 'futureaide_board' }, publicTool('futureaide_inspect', 'inspect', inspectSchema)];
  assert.deepEqual(forwardCall('fac_inspect', { target: '甲' }, directory),
    { name: 'futureaide_inspect', arguments: { name: '甲' } });
  assert.throws(() => forwardCall('fac_inspect', { view: 'report', name: '甲' }, directory),
    { code: 'surface-upgrade-required' });
});

test('HTTP selects schemas per authenticated request and progress skips the online callback', async t => {
  const agentId = 'member';
  const taskId = 'task';
  const requestId = 'dispatch';
  const target = 'codex-cli';
  const binding = { agentId, taskId, requestId, target };
  const persisted = [];
  const notified = [];
  const store = {
    get: () => ({ task: { taskId, dispatches: [{ requestId }] }, target }),
    submitParentMessage(_id, value) { persisted.push(value); return { accepted: true }; },
  };
  const server = await startHttpService({ port: 0, store,
    resolveCaller: async () => ({ sessionId: '12345678-4321-4321-4321-123456789012', cwd: tmpdir() }),
    management: scopedManagement({ service: { inspect: () => ({ text: longBody }) } }),
    onCliSubmission: ({ kind, final }) => notified.push({ kind, final }),
  });
  t.after(server.close);
  const surfaces = [
    { headers: { [SURFACE_HEADER]: CURRENT_SURFACE }, prefix: 'futureaide', contract: undefined, expectedTool: 'futureaide_wait' },
    { headers: v25ContractHeaders, prefix: 'futureaide', contract: '2.6', expectedTool: 'futureaide_wait' },
    { headers: currentContractHeaders, prefix: 'fac', contract: '2.6', expectedTool: 'FAC_team' },
  ];
  for (const { headers, prefix, contract, expectedTool } of surfaces) {
    const remote = new Client({ name: 'surface-http-test', version: '1.0.0' });
    await remote.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
    try {
      const result = await call(remote, `${prefix}_inspect`, { view: 'report', name: '甲' });
      if (contract) assert.equal(result.data.text, longBody);
      else assert.equal(result.data.error.code, 'invalid-arguments');
      const listed = (await remote.listTools()).tools.find(tool => tool.name === expectedTool);
      assert.ok(listed, `Expected ${expectedTool} for ${JSON.stringify(headers)}`);
      assert.equal(listed._meta?.['futureaide/contract'], contract);
    } finally { await remote.close(); }
  }
  const callback = new URL(CLI_CALLBACK_PATH, server.url);
  for (const [kind, final] of [['report', false], ['report', false], ['ask', false], ['report', true]]) {
    const response = await fetch(callback, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...binding, kind, final, message: 'test' }) });
    assert.equal(response.status, 200, JSON.stringify(await response.json()));
  }
  assert.equal(persisted.length, 4);
  assert.deepEqual(notified, [{ kind: 'ask', final: false }, { kind: 'report', final: true }]);
});

test('CLI selects an active owner without flags and preserves the bounded service payload', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-v260-surface-'));
  const config = path.join(workspace, 'config.json');
  const roster = path.join(workspace, 'state', 'roster.sqlite');
  await writeFile(config, '{}');
  await mkdir(path.dirname(roster));
  const store = new RosterStore(roster);
  const nativeSessionId = '12345678-4321-4321-4321-123456789012';
  const ownerId = ownerIdForSource('claude-desktop', nativeSessionId);
  store.saveOwner({ ownerId, source: 'claude-desktop', nativeSessionId, workspace });
  store.insert({ ownerId, agentId: 'agent-fixture', name: '甲', target: 'codex-cli', workspace,
    state: 'running', lifetime: 'once', task: { taskId: 'task-fixture' } });
  store.close();
  const resultFile = path.join(workspace, 'result.json');
  const preload = path.join(workspace, 'test-loader.mjs');
  const serviceUrl = new URL('../src/scoped-agents.mjs', import.meta.url).href;
  await writeFile(preload, `
    import { registerHooks } from 'node:module';
    import { readFileSync } from 'node:fs';
    const fixture = JSON.parse(readFileSync(${JSON.stringify(resultFile)}, 'utf8'));
    registerHooks({ load(url, context, nextLoad) {
      if (url !== ${JSON.stringify(serviceUrl)}) return nextLoad(url, context);
      return { shortCircuit: true, format: 'module', source: \x60
        export const createScopedAgents = () => ({
          wait(args, extra, owner) {
            if (extra.contract !== '2.6' || owner !== '${ownerId}' || args.barrier !== 'all') throw Error('wrong binding');
            return { ...\x24{JSON.stringify(fixture)}, ...(args.raw ? { raw: true, after: args.after } : {}) };
          },
          flushSettlements() {}, close() {}
        });\x60 };
    } });
  `);
  const command = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(FUTUREAIDE_|CODEX_|ANTIGRAVITY_|CLAUDE_|AGY_|NODE_OPTIONS)/i.test(name)));
  const run = async args => JSON.parse((await promisify(execFile)(process.execPath,
    ['--no-warnings', '--import', pathToFileURL(preload).href, command, 'wait', '--config', config, '--timeout', '0', ...args],
    { cwd: workspace, env, encoding: 'utf8', timeout: 10000, windowsHide: true })).stdout);
  const hints = { reportFile: path.join(workspace, 'report.md'), submissionRef: 'later-report' };
  const parentAnswers = [{ answerId: 'parent-answer', message: 'Parent answer:\ncontinue' }];
  await writeFile(resultFile, JSON.stringify({ nextCursor: 'page-token', reason: 'event', parentAnswers,
    events: [
      { name: '甲', type: 'final', message: longBody },
      { name: '乙', type: 'final', message: longBody },
      { name: '丙', type: 'final', ...hints },
    ],
  }));
  const waited = await run([]);
  assert.deepEqual(waited.results.slice(0, 2).map(item => item.message), [longBody, longBody]);
  assert.equal(waited.results[2].reportFile, hints.reportFile);
  assert.equal(waited.results[2].submissionRef, hints.submissionRef);
  assert.deepEqual(waited.parentAnswers, parentAnswers);
  assert.equal(waited.nextCursor, undefined);
  const raw = await run(['-c', nativeSessionId.slice(0, 8), '--raw', '--after', 'earlier']);
  assert.equal(raw.nextCursor, 'page-token');
  assert.equal(raw.after, 'earlier');
  assert.equal(raw.raw, true);
  assert.ok((await readFile(resultFile, 'utf8')).length > 40000);
});

test('P0-R2 managed bridge releases terminal and cancelled waits and offline SQLite handles', { timeout: 12000 }, async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-r2-'));
  const store = new RosterStore(path.join(workspace, 'roster.sqlite'));
  const ownerId = 'bridge-owner';
  const seed = (name, parentAgentId) => {
    const agent = { agentId: name, name, ownerId, workspace, target: 'codex-cli', state: 'running', roleTier: 'lead',
      parentAgentId, task: { taskId: 'task-' + name, dispatches: [{ requestId: 'request-' + name }], message: longBody } };
    store.insert(agent);
    return store.saveTaskKey(ownerId, agent.agentId, agent.task.dispatches[0].requestId, agent.task.taskId);
  };
  seed('lead');
  const heldKey = seed('held', 'lead');
  const owner = { agentId: 'lead', taskId: 'task-lead', requestId: 'request-lead', target: 'codex-cli' };
  const body = JSON.stringify({ events: [{ message: longBody }, { message: longBody }] });

  // Count only connections owned by the bridge. Closing the fixture's seeding
  // connection cannot hide a bridge connection or its cached agent bodies.
  const stores = new Set();
  let openedStores = 0;
  const get = RosterStore.prototype.get;
  const observeStore = connection => {
    if (connection.location === store.location && connection !== store && !stores.has(connection)) {
      stores.add(connection);
      openedStores++;
      const close = connection.close.bind(connection);
      connection.close = () => { close(); stores.delete(connection); };
    }
  };
  t.mock.method(RosterStore.prototype, 'get', function (...args) {
    observeStore(this);
    return get.apply(this, args);
  });
  const submit = RosterStore.prototype.submitParentMessage;
  t.mock.method(RosterStore.prototype, 'submitParentMessage', function (...args) {
    observeStore(this);
    return submit.apply(this, args);
  });
  let offline = false;
  let calls = 0;
  let callbacks = 0;
  let health = 0;
  const sockets = new Set();
  const waits = new Set();
  const servingHeld = new Set();
  const waitForHeld = () => new Promise(resolve => servingHeld.add(resolve));
  const healthPath = new URL('healthz', reportUrl(0)).pathname;
  const rpc = (res, result) => res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: 1, result }) + '\n\n');
  const endpoint = http.createServer(async (req, res) => {
    if (req.url === healthPath) {
      health++;
      res.end(JSON.stringify({ ok: true, roster: store.identity(), surface: 'fac-v3', management: !offline }));
      return;
    }
    let raw = '';
    for await (const part of req.setEncoding('utf8')) raw += part;
    if (req.url === CLI_CALLBACK_PATH) {
      callbacks++;
      res.writeHead(503).end(JSON.stringify({ error: { code: 'cli-callback-store-unavailable' } }));
      return;
    }
    const { params } = JSON.parse(raw);
    if (params.name !== 'fac_wait') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{}' }] } }));
      return;
    }
    calls++;
    waits.add(res);
    res.once('close', () => waits.delete(res));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (params.arguments.taskKeys[0] === heldKey) {
      const progressToken = params._meta?.progressToken;
      if (progressToken) {
        for (let progress = 1; progress <= 32; progress++) {
          res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress',
            params: { progressToken, progress } }) + '\n\n');
        }
      } else res.flushHeaders();
      for (const ready of servingHeld) ready();
      servingHeld.clear();
      return;
    }
    // A complete terminal frame followed by an open connection. Independent
    // responses keep working while an unrelated wait is still pending.
    rpc(res, { content: [{ type: 'text', text: body }] });
  });
  endpoint.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const bridge = createCliCallbackServer({ roster: store.location, ...owner, port: endpoint.address().port,
    token: 'fixture', env: { FUTUREAIDE_MANAGED_CLI: '1' } });
  const controllers = [new AbortController(), new AbortController()];
  t.after(async () => {
    controllers.forEach(controller => controller.abort());
    await bridge.close();
    endpoint.closeAllConnections();
    await new Promise(resolve => endpoint.close(resolve));
    store.close();
  });
  const snapshot = label => ({
    label, calls, health, callbacks, sockets: sockets.size, waits: waits.size, sqliteHandles: stores.size,
    cachedBytes: [...stores].flatMap(connection => [...connection.bodies.values()])
      .reduce((total, record) => total + Buffer.byteLength(record.text), 0),
  });
  const samples = [snapshot('cold')];
  const settleNetwork = async expected => {
    const deadline = Date.now() + 500;
    while ((waits.size !== expected || sockets.size !== expected) && Date.now() < deadline) await pause(5);
  };
  const doWait = (key, signal, extra = {}) => bridge.callTool('fac_wait', { taskKeys: [key] }, { signal, ...extra });
  const ready = waitForHeld();
  let heldSettled = false;
  let progress = 0;
  const delivered = Promise.withResolvers();
  const held = doWait(heldKey, controllers[0].signal, { _meta: { progressToken: 'held' },
    sendNotification: () => { progress++; return delivered.promise; } }).then(() => { heldSettled = true; });
  await ready;
  let receipts = 0;
  for (const wave of ['warmup', 'steady-one', 'steady-two']) {
    const work = Array.from({ length: 8 }, (_, index) => {
      const name = wave + '-' + index;
      return { name, key: seed(name, 'lead') };
    });
    const replies = await Promise.all(work.map(({ key }) => doWait(key, AbortSignal.timeout(600))));
    receipts += replies.filter(reply => reply.content[0].text === body).length;
    for (const { name } of work) store.db.prepare('DELETE FROM agents WHERE id=?').run(name);
    await settleNetwork(1);
    samples.push(snapshot(wave));
  }
  const stayedPending = !heldSettled;
  controllers[0].abort();
  await held;
  delivered.resolve();
  await settleNetwork(0);
  samples.push(snapshot('cancelled'));

  offline = true;
  const board = await bridge.callTool('fac_board', {});
  const report = await bridge.callTool('report_parent', { message: 'offline progress' });
  await settleNetwork(0);
  samples.push(snapshot('offline'));
  offline = false;
  const closingReady = waitForHeld();
  const closing = doWait(heldKey, controllers[1].signal);
  await closingReady;
  await bridge.close();
  await settleNetwork(0);
  const closedWait = waits.size === 0;
  controllers[1].abort();
  await closing;
  samples.push(snapshot('closed'));
  const afterClose = await bridge.callTool('fac_board', {});
  samples.push(snapshot('after-close'));
  t.diagnostic(JSON.stringify({ receipts, progress, stayedPending, closedWait, openedStores, samples }));
  assert.equal(receipts, 24, 'terminal SSE results must release the connection without waiting for EOF');
  assert.equal(progress, 1);
  assert.equal(stayedPending, true);
  assert.ok(samples.every(sample => sample.sqliteHandles === 0 && sample.cachedBytes === 0));
  assert.deepEqual(samples.map(sample => sample.waits), [0, 1, 1, 1, 0, 0, 0, 0]);
  assert.deepEqual(samples.map(sample => sample.sockets), [0, 1, 1, 1, 0, 0, 0, 0]);
  assert.equal(closedWait, true);
  assert.deepEqual(JSON.parse(board.content[0].text), { messages: [], latestSeq: 0 });
  assert.equal(JSON.parse(report.content[0].text).accepted, true);
  assert.equal(store.submissions('lead', 'task-lead').length, 1);
  assert.equal(afterClose.isError, true);
});

const surfaceThread = 'e42e8569-29d4-4bfe-ad13-d2ec1fb05670';
const surfaceEntry = name => fileURLToPath(new URL('../src/' + name + '.mjs', import.meta.url));

async function reviewFixture(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-surface-review-'));
  const configFile = path.join(workspace, 'config.json');
  await writeFile(configFile, JSON.stringify({ workspace, idleSessionCleanup: false, antigravityColdStartMonitor: false,
    disabledTargets: ['dsh', 'codex-desktop'], teamConfigPath: path.join(workspace, 'roles.md') }));
  const store = new RosterStore(path.join(workspace, 'state', 'roster.sqlite'));
  t.after(() => store.close());
  const ownerId = ownerIdForSource('codex-desktop', surfaceThread);
  store.saveOwner({ ownerId, source: 'codex-desktop', threadId: surfaceThread, workspace });
  assert.equal(store.claimLease('idle-monitor', 'surface-review-fixture', 60000), true);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(FUTUREAIDE_|DSH_|CODEX_|ANTIGRAVITY_|CLAUDE_|AGY_|NODE_OPTIONS)/i.test(name)));
  const seed = (name, state, error) => {
    const agentId = 'agent-' + name;
    const requestId = 'request-' + name;
    const taskId = 'task-' + name;
    store.insert({ name, agentId, ownerId, workspace, state, error, lifetime: 'persistent', target: 'codex-cli',
      created: true, sessionId: 'session-' + name,
      task: { taskId, requestId, state, reports: [], answers: [], dispatches: [{ requestId, kind: 'task', accepted: true }] },
    });
    const key = store.saveTaskKey(ownerId, agentId, requestId, taskId);
    return { agentId, taskId, requestId, key };
  };
  return { workspace, configFile, store, env: { ...env, FUTUREAIDE_CONFIG: configFile }, seed };
}

test('v2.6 bare CLI finds a sole unclaimed failure in its workspace', { timeout: 10000 }, async t => {
  const fixture = await reviewFixture(t);
  const { key } = fixture.seed('ended', 'failed', { code: 'turn-failed', message: 'fixture failure' });
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--no-warnings', surfaceEntry('cli'), 'wait', '--timeout', '0', ...args,
    ], { cwd: fixture.workspace, env: fixture.env, encoding: 'utf8', timeout: 5500, windowsHide: true });
    return JSON.parse(stdout);
  };
  const initial = await run();
  const repeated = await run();
  const explicit = await run('-c', surfaceThread);
  t.diagnostic(JSON.stringify({ first: initial.results, repeated: repeated.results, explicit: explicit.results }));
  assert.deepEqual(initial.results.map(item => [item.name, item.type, item.reason?.code]), [['ended', 'failed', 'turn-failed']]);
  const { reason } = initial.results[0];
  assert.equal(initial.results[0].error, undefined);
  assert.deepEqual(initial.events, [{ name: 'ended', type: 'failed', taskKey: key, error: reason }]);
  assert.deepEqual(repeated, { done: true, results: [], timedOut: false });
  assert.deepEqual(explicit.results, []);
});

test('v2.6 Antigravity settles complete matching SSE frames on open connections', { timeout: 7500 }, async t => {
  const frame = (id, result) => 'data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\r\n\r\n';
  const result = { content: [{ type: 'text', text: longBody }] };
  let response;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    const { id } = JSON.parse(raw);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame(id + 1, {}));
    res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress',
      params: { progressToken: id, progress: 1 } }) + '\r\n\r\n');
    response.resolve({ res, id });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const samples = [];
  for (const observeProgress of [false, true]) {
    response = Promise.withResolvers();
    const controller = new AbortController();
    let progress = 0;
    let reply;
    const completion = postLoopbackJsonRpc({ port: server.address().port, token: 'fixture', conversationId: 'surface-sse',
      body: { jsonrpc: '2.0', id: 45, method: 'tools/call', params: { name: 'fac_wait', arguments: {} } },
      timeoutMs: 0, signal: controller.signal, ...(observeProgress ? { onProgress: () => { progress++; } } : {}),
    }).then(rpc => { reply = rpc; }, () => {});
    const { res, id } = await response.promise;
    const closed = once(res, 'close').then(() => true);
    const payload = frame(id, result);
    res.write(payload.slice(0, -3));
    await pause(20);
    const pendingUntilComplete = reply === undefined;
    res.write(payload.slice(-3));
    await Promise.race([completion, pause(500)]);
    const terminal = reply?.body?.result?.content?.[0]?.text === longBody;
    const released = terminal && await Promise.race([closed, pause(500, false)]);
    controller.abort();
    await completion;
    await closed;
    samples.push({ observeProgress, pendingUntilComplete, terminal, released, progress });
  }
  t.diagnostic(JSON.stringify(samples));
  assert.deepEqual(samples, [false, true].map(observeProgress => ({
    observeProgress, pendingUntilComplete: true, terminal: true, released: true, progress: Number(observeProgress),
  })));
});

test('v2.6 SSE skips one optional UTF-8 BOM only at the start of each stream', () => {
  const reply = { jsonrpc: '2.0', id: 71, result: { message: '\uFEFFpreserved' } };
  const frame = Buffer.from('data: ' + JSON.stringify(reply) + '\r\n\r\n');
  const bom = Buffer.from('\uFEFF');
  const cases = [
    { name: 'plain', chunks: [frame], expected: [reply] },
    { name: 'BOM with first frame', chunks: [Buffer.concat([bom, frame])], expected: [reply] },
    { name: 'BOM split across three reads', chunks: [bom.subarray(0, 1), bom.subarray(1, 2), bom.subarray(2), frame],
      expected: [reply] },
    { name: 'two BOMs', chunks: [bom, bom, frame], expected: [] },
    { name: 'BOM after a comment', chunks: [Buffer.from(': keepalive\n\n'), bom, frame], expected: [] },
  ];
  for (const { name, chunks, expected } of cases) {
    const decoder = new StringDecoder('utf8');
    const replies = [];
    const reader = createSseRpcReader({ id: reply.id, onReply: value => replies.push(value) });
    for (const chunk of chunks) reader.read(decoder.write(chunk));
    assert.deepEqual(replies, expected, name);
  }
});

test('v2.6 installed and managed stdio release input backing buffers after complete frames', { timeout: 12000 }, async t => {
  const fixture = await reviewFixture(t);
  const member = fixture.seed('reporter', 'running');
  const observer = path.join(fixture.workspace, 'stdio-observer.mjs');
  await writeFile(observer, `
    import { appendFileSync } from 'node:fs';
    import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};
    function sample(transport, stage, id) {
      const buffer = transport._readBuffer._buffer;
      appendFileSync(process.env.FA_SURFACE_STDIO_LOG, JSON.stringify({ stage, id,
        unread: buffer?.length ?? 0, backing: buffer?.buffer.byteLength ?? 0 }) + '\\n');
    }
    const start = StdioServerTransport.prototype.start;
    StdioServerTransport.prototype.start = function () {
      const data = this._ondata;
      this._ondata = chunk => {
        if (chunk.at(-1) !== 10) return data(chunk);
        data(chunk.subarray(0, -1));
        sample(this, 'partial');
        data(chunk.subarray(-1));
      };
      return start.call(this);
    };
    const send = StdioServerTransport.prototype.send;
    StdioServerTransport.prototype.send = async function (message) {
      if (Object.hasOwn(message, 'id')) sample(this, 'reply', message.id);
      return send.call(this, message);
    };
  `);
  const callback = await startHttpService({ port: 0, store: fixture.store, rosterId: fixture.store.identity() });
  t.after(callback.close);
  const samples = [];
  for (const managed of [false, true]) {
    const observed = path.join(fixture.workspace, (managed ? 'managed' : 'host') + '.ndjson');
    const launch = managed ? ['cli-callback-bridge', '--codex-cli-reports', fixture.store.location,
      member.agentId, member.taskId, member.requestId, fixture.configFile] : ['mcp-server'];
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ['--no-warnings', '--import', pathToFileURL(observer).href, surfaceEntry(launch[0]), ...launch.slice(1)],
      cwd: fixture.workspace, stderr: 'pipe', env: { ...fixture.env, FA_SURFACE_STDIO_LOG: observed,
        ...(managed ? { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_REPORT_PORT: String(callback.port) } : {}),
      } });
    const client = new Client({ name: 'surface-stdio-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      const message = '\u4e2d'.repeat(managed ? 25000 : 4000);
      const rpc = await client.callTool({ name: managed ? 'report_parent' : 'fac_board', arguments: { message },
        _meta: { threadId: surfaceThread } });
      const receipt = JSON.parse(rpc.content[0].text);
      assert.equal(managed ? receipt.accepted : receipt.posted, true, JSON.stringify(receipt));
      const records = (await readFile(observed, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      samples.push({ managed, partial: records.filter(row => row.stage === 'partial').at(-1), reply: records.at(-1) });
    } finally { await client.close(); }
  }
  t.diagnostic(JSON.stringify(samples));
  assert.ok(samples.every(({ partial, reply }) => partial.unread > 12000 && reply.unread === 0 && reply.backing === 0));
});
