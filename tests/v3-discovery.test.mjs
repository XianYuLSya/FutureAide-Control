import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListRootsRequestSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { isolatedEnvironment } from '../test/isolated-env.mjs';
import { startAntigravityCallerBridge } from '../src/antigravity-caller-bootstrap.mjs';
import { startColdStartBridge } from '../src/claude-report-bootstrap.mjs';
import { rosterIdentityFromPath } from '../src/cli-callback-bridge.mjs';
import { reportUrl } from '../src/report-endpoint.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { ensureSharedMonitor, MONITOR_LEASE } from '../src/shared-monitor.mjs';

const advertised = { name: 'fac_status', inputSchema: { type: 'object', properties: {} }, description: 'Fixture status' };
const healthPath = new URL('healthz', reportUrl(0)).pathname;

async function fixture(t, { start = startAntigravityCallerBridge, coldStart = true, waitMs,
  tools = [advertised], hangList = false, hangHealth = false, bridgeOptions = {}, listRoots } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-d-'));
  const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex'),
    ANTIGRAVITY_CONVERSATION_ID: 'fixture-conversation', ...(!listRoots && { ANTIGRAVITY_WORKSPACE: root }) };
  const configPath = path.join(root, 'config.json');
  const tokenFile = path.join(root, 'caller.json');
  let roster = 'fixture-roster';
  let statusCode = 200;
  let healthRequests = 0;
  let openHealth = 0;
  let ready = false;
  let wakes = 0;
  let bridge;
  let client;
  let availability;
  let earlyProbe = 0;
  let initialized = false;
  let openLists = 0;
  const notifications = [];
  const cancelled = [];
  const endpoint = http.createServer(async (req, res) => {
    if (!initialized) earlyProbe++;
    if (req.url === healthPath) {
      healthRequests++;
      if (hangHealth) {
        openHealth++;
        res.once('close', () => { openHealth--; });
        return;
      }
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: ready, roster, management: ready }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!ready) { res.writeHead(503).end(); return; }
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (body.id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (body.method === 'initialize') {
      result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fixture-worker', version: '1.0.0' } };
    } else if (body.method === 'tools/list') {
      if (statusCode !== 200) { res.writeHead(statusCode).end(); return; }
      if (hangList) {
        openLists++;
        res.once('close', () => { openLists--; });
        return;
      }
      result = { tools: typeof tools === 'function' ? tools(req) : tools };
    } else if (body.method === 'tools/call' && body.params.name === advertised.name) {
      result = { content: [{ type: 'text', text: 'fixture-ready' }] };
    } else {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  t.after(async () => {
    clearTimeout(availability);
    await client?.close();
    await bridge?.server.close();
    await bridge?.close();
    endpoint.closeAllConnections();
    if (endpoint.listening) await new Promise(resolve => endpoint.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await once(endpoint.listen(0, '127.0.0.1'), 'listening');
  const port = endpoint.address().port;
  await writeFile(configPath, JSON.stringify({ workspace: root, reportPort: port,
    antigravityColdStartMonitor: coldStart, antigravityCallerTokenFile: tokenFile }));
  await writeFile(tokenFile, JSON.stringify({ token: 'fixture-token', port }));
  return {
    root,
    get earlyProbe() { return earlyProbe; },
    get wakes() { return wakes; },
    get openLists() { return openLists; },
    get openHealth() { return openHealth; },
    get healthRequests() { return healthRequests; },
    notifications,
    cancelled,
    setStatus(code) { statusCode = code; },
    setRoster(value) { roster = value; },
    rotateToken() { return writeFile(tokenFile, JSON.stringify({ token: 'replacement-token', port })); },
    async close() { await client?.close(); await bridge?.close(); },
    readyAfter(ms) { availability = setTimeout(() => { ready = true; }, ms); },
    setReady() { ready = true; },
    async connect() {
      bridge = await start({ env, configPath, tokenFile, port, ...(waitMs === undefined ? {} : { waitMs }),
        pollMs: 100, timeoutMs: 2800, ensure: async () => { wakes++; return true; },
        storeFor: () => ({ identity: () => 'fixture-roster', close() {} }), log() {}, ...bridgeOptions });
      const [left, right] = InMemoryTransport.createLinkedPair();
      const send = right.send.bind(right);
      right.send = (message, ...args) => {
        if (message.method === 'notifications/cancelled') cancelled.push(message.params.requestId);
        return send(message, ...args);
      };
      client = new Client({ name: 'fixture-host', version: '1.0.0' },
        listRoots ? { capabilities: { roots: {} } } : undefined);
      if (listRoots) client.setRequestHandler(ListRootsRequestSchema, listRoots);
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifications.push(Date.now()); });
      await bridge.server.connect(right);
      await client.connect(left);
      initialized = true;
      return client;
    },
  };
}

for (const [host, start] of [['Antigravity', startAntigravityCallerBridge], ['Claude', startColdStartBridge]]) {
  test(`#1 D1 ${host} initializes before probing and its first list sees the worker after 7 seconds`,
    { timeout: 14_000 }, async t => {
      const box = await fixture(t, { start });
      // Arm the worker before initialization so a pre-initialize probe is observable on M.
      box.readyAfter(7000);
      const started = performance.now();
      const client = await box.connect();
      const initializedMs = performance.now() - started;
      const responses = await Promise.all([
        client.listTools({}, { timeout: 11_500 }), client.listTools({}, { timeout: 11_500 }),
      ]);
      t.diagnostic(JSON.stringify({ initializedMs: Math.round(initializedMs),
        elapsedMs: Math.round(performance.now() - started), preInitializeHttpRequests: box.earlyProbe, wakes: box.wakes }));
      assert.deepEqual(responses.map(response => response.tools), [[advertised], [advertised]]);
      assert.equal(box.wakes, 1, 'only one worker wake is needed');
      assert.equal(box.earlyProbe, 0, 'worker discovery must wait for an initialized SDK connection');
    });
}

const shape = error => ({ code: error?.code, retryable: error?.data?.retryable });
const retryableDiscovery = { code: -32002, retryable: true };

test('D1-01 managed Antigravity connects over stdio before config or discovery and rechecks authorization',
  { timeout: 5000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-managed-'));
    const roster = path.join(root, 'roster.sqlite');
    const configPath = path.join(root, 'config.json');
    const store = new RosterStore(roster);
    const binding = { agentId: 'fixture-agent', taskId: 'fixture-task', requestId: 'fixture-request' };
    const record = { agentId: binding.agentId, name: 'fixture', ownerId: 'fixture-owner', workspace: root,
      state: 'running', target: 'agy-cli', task: { taskId: binding.taskId, state: 'running',
        dispatches: [{ requestId: binding.requestId }] } };
    store.insert(record);
    const env = { ...isolatedEnvironment(root), FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: roster,
      FUTUREAIDE_PARENT_AGENT_ID: binding.agentId, FUTUREAIDE_PARENT_TASK_ID: binding.taskId,
      FUTUREAIDE_PARENT_REQUEST_ID: binding.requestId };
    let loads = 0;
    let diagnostics = 0;
    const bridge = await startAntigravityCallerBridge({ env,
      load: async () => { loads++; await pause(100); return { configFile: configPath, stateDirectory: root }; },
      log: () => { diagnostics++; } });
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output });
    const client = new Client({ name: 'managed-stdio-fixture', version: '1.0.0' });
    const transport = {
      async start() { lines.on('line', line => this.onmessage(JSON.parse(line))); },
      async send(message) { input.write(JSON.stringify(message) + '\n'); },
      async close() { lines.close(); },
    };
    t.after(async () => {
      await client.close();
      await bridge.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await bridge.server.connect(new StdioServerTransport(input, output));
    await client.connect(transport);
    t.diagnostic(JSON.stringify({ loadsBeforeFirstList: loads, diagnosticsBeforeFirstList: diagnostics, toolsBeforeFirstList: bridge.tools }));
    assert.deepEqual({ loads, diagnostics, tools: bridge.tools }, { loads: 0, diagnostics: 0, tools: 0 });
    const allowed = await client.listTools();
    assert.ok(allowed.tools.some(tool => tool.name === 'report_parent'));
    assert.equal(loads, 1);
    const stale = { ...record, task: { ...record.task, dispatches: [{ requestId: 'replacement-request' }] } };
    assert.equal(store.db.prepare('UPDATE agents SET body=? WHERE id=?').run(JSON.stringify(stale), binding.agentId).changes, 1);
    assert.deepEqual((await client.listTools()).tools, []);
    const denied = await client.callTool({ name: 'report_parent', arguments: { message: 'stale', final: true } });
    assert.equal(JSON.parse(denied.content[0].text).error.code, 'permission-denied');
  });

test('D2-01 Claude identity reads a locked legacy roster within the ten-second deadline',
  { timeout: 14_000 }, async t => {
    let stateDirectory;
    const box = await fixture(t, { start: startColdStartBridge, coldStart: false, bridgeOptions: {
      storeFor: undefined,
      load: async file => {
        await pause(6500);
        return { ...JSON.parse(await readFile(file, 'utf8')), configFile: file, stateDirectory };
      },
    } });
    stateDirectory = box.root;
    const roster = path.join(stateDirectory, 'roster.sqlite');
    const store = new RosterStore(roster);
    store.close();
    const writer = new DatabaseSync(roster);
    writer.exec('PRAGMA journal_mode=DELETE; DROP INDEX agents_parent_v2; BEGIN EXCLUSIVE');
    try {
      const client = await box.connect();
      const started = performance.now();
      const first = await client.listTools({}, { timeout: 12_000 }).catch(shape);
      const elapsedMs = Math.round(performance.now() - started);
      t.diagnostic(JSON.stringify({ first, elapsedMs, healthRequests: box.healthRequests }));
      assert.deepEqual(first, retryableDiscovery);
      assert.ok(elapsedMs < 10_500);
      assert.equal(box.healthRequests, 0);
      assert.equal(writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='agents_parent_v2'").get(), undefined);
    } finally {
      await box.close();
      writer.close();
    }
  });

for (const [host, start] of [['Claude', startColdStartBridge], ['Antigravity', startAntigravityCallerBridge]]) {
  test(`D2-01 ${host} default cold start meets the deadline on a locked legacy WAL roster`,
    { timeout: 22_000 }, async t => {
      let stateDirectory;
      let firstLoad = true;
      const box = await fixture(t, { start, bridgeOptions: {
        ensure: undefined,
        storeFor: undefined,
        load: async file => {
          if (firstLoad) {
            firstLoad = false;
            await pause(6500);
          }
          return { ...JSON.parse(await readFile(file, 'utf8')), stateDirectory, configFile: file,
            idleSessionCleanup: false };
        },
      } });
      stateDirectory = path.join(box.root, 'state');
      const roster = path.join(stateDirectory, 'roster.sqlite');
      const store = new RosterStore(roster);
      store.claimLease(MONITOR_LEASE, 'fixture-monitor', 60_000);
      store.close();
      const writer = new DatabaseSync(roster);
      try {
        writer.exec('DROP INDEX agents_parent_v2; BEGIN IMMEDIATE');
        const client = await box.connect();
        const started = performance.now();
        const first = await client.listTools({}, { timeout: 18_000 }).catch(shape);
        const elapsedMs = performance.now() - started;
        t.diagnostic(JSON.stringify({ first, elapsedMs, healthRequests: box.healthRequests }));
        assert.deepEqual(first, retryableDiscovery);
        assert.ok(elapsedMs < 10_000, `discovery took ${elapsedMs} ms`);
        assert.ok(box.healthRequests > 0);
        assert.equal(writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='agents_parent_v2'").get(), undefined);
      } finally {
        await box.close();
        writer.close();
      }
    });
}

const legacyOnly = [{ ...advertised, name: 'futureaide_create_agent' }];

for (const [host, start] of [['Antigravity', startAntigravityCallerBridge], ['Claude', startColdStartBridge]]) {
  test(`D2-02 ${host} polls until the projected tool directory is publishable`, { timeout: 4500 }, async t => {
    let tools = legacyOnly;
    let listReads = 0;
    const box = await fixture(t, { start, coldStart: false, waitMs: 450,
      tools: () => { listReads++; return tools; } });
    box.setReady();
    const client = await box.connect();
    const first = await client.listTools().catch(shape);
    assert.deepEqual(first, retryableDiscovery);
    assert.ok(listReads > 2, 'both contract versions were checked again');
    assert.equal(box.notifications.length, 0);
    const readsBeforeRetry = listReads;
    const listing = client.listTools();
    for (let attempt = 0; attempt < 30 && listReads <= readsBeforeRetry; attempt++) await pause(10);
    assert.ok(listReads > readsBeforeRetry);
    tools = [advertised];
    assert.deepEqual((await listing).tools, [advertised]);
    t.diagnostic(JSON.stringify({ first, listReads, notifications: box.notifications.length }));
    assert.equal(box.wakes, 0);
    assert.equal(box.notifications.length, 0);
  });

  test(`D3-01 ${host} observes a late publishable list once without creating roster state`,
    { timeout: 5000 }, async t => {
      let stateDirectory;
      let loads = 0;
      let tools = legacyOnly;
      const box = await fixture(t, { start, coldStart: false, waitMs: 180, tools: () => tools, bridgeOptions: {
        storeFor: undefined,
        load: async file => {
          if (++loads === 1) await pause(350);
          return { ...JSON.parse(await readFile(file, 'utf8')), configFile: file, stateDirectory };
        },
      } });
      stateDirectory = path.join(box.root, 'state');
      box.setRoster(rosterIdentityFromPath(path.join(stateDirectory, 'roster.sqlite')));
      box.setReady();
      const client = await box.connect();
      const initialFiles = (await readdir(box.root, { recursive: true })).sort();
      assert.deepEqual(await client.listTools().catch(shape), retryableDiscovery);
      for (let attempt = 0; attempt < 60 && !box.healthRequests; attempt++) await pause(20);
      assert.ok(box.healthRequests > 0, 'the late observer ran');
      assert.equal(box.notifications.length, 0, 'an empty projection is not published');
      assert.deepEqual((await readdir(box.root, { recursive: true })).sort(), initialFiles);
      await mkdir(stateDirectory);
      const roster = path.join(stateDirectory, 'roster.sqlite');
      const old = new DatabaseSync(roster);
      try { old.exec('CREATE TABLE legacy_fixture (value TEXT); INSERT INTO legacy_fixture VALUES (\'fixture\')'); }
      finally { old.close(); }
      const bytes = await readFile(roster);
      const legacyFiles = (await readdir(box.root, { recursive: true })).sort();
      tools = [advertised];
      for (let attempt = 0; attempt < 80 && !box.notifications.length; attempt++) await pause(20);
      assert.equal(box.notifications.length, 1);
      assert.deepEqual(await readFile(roster), bytes);
      assert.deepEqual((await client.listTools()).tools, [advertised]);
      await pause(600);
      const unchanged = (await readdir(box.root, { recursive: true })).sort();
      t.diagnostic(JSON.stringify({ wakes: box.wakes, notifications: box.notifications.length,
        filesystemUnchanged: JSON.stringify(unchanged) === JSON.stringify(legacyFiles), rosterUnchanged: (await readFile(roster)).equals(bytes) }));
      assert.deepEqual(unchanged, legacyFiles);
      assert.deepEqual(await readFile(roster), bytes);
      assert.equal(box.notifications.length, 1);
      assert.equal(box.wakes, 0);
    });
}

test('#1 D2 a hanging tools/list socket shares the total discovery budget and is released',
  { timeout: 9500 }, async t => {
    const box = await fixture(t, { waitMs: 750, hangList: true });
    box.setReady();
    const client = await box.connect();
    const started = performance.now();
    const result = await client.listTools({}, { timeout: 3500 }).then(value => ({ tools: value.tools }), shape);
    const elapsed = performance.now() - started;
    for (let attempt = 0; attempt < 10 && box.openLists; attempt++) await pause(25);
    t.diagnostic(JSON.stringify({ elapsedMs: Math.round(elapsed), openLists: box.openLists }));
    assert.deepEqual({ result, withinBudget: elapsed < 2000, openLists: box.openLists },
      { result: retryableDiscovery, withinBudget: true, openLists: 0 });
  });

for (const [name, tools] of [['unavailable', null], ['empty', []], ['invalid schema',
  [{ ...advertised, inputSchema: { type: 'string' } }]]]) {
  test(`#1 D2 ${name} discovery errors instead of publishing an empty or invalid list`,
    { timeout: 7000 }, async t => {
      const box = await fixture(t, { coldStart: false, waitMs: 450, tools });
      if (tools) box.setReady();
      const client = await box.connect();
      const settled = await client.listTools({}, { timeout: 4000 }).then(
        result => ({ tools: result.tools }), shape);
      assert.equal(box.wakes, 0, 'cold start disabled means zero wakes');
      assert.deepEqual(settled, retryableDiscovery);
    });
}

test('#1 D3 a timed-out first list receives one late-ready notification without another list',
  { timeout: 30_000 }, async t => {
    const box = await fixture(t, { waitMs: 1000 });
    const client = await box.connect();
    box.readyAfter(2000);
    const first = await client.listTools({}, { timeout: 12_000 }).then(result => ({ tools: result.tools }), shape);
    for (let attempt = 0; attempt < 120 && !box.notifications.length; attempt++) await pause(100);
    assert.deepEqual({ first, notifications: box.notifications.length }, { first: retryableDiscovery, notifications: 1 });
    const listed = await client.listTools({}, { timeout: 2500 });
    assert.deepEqual(listed.tools, [advertised]);
    const result = await client.callTool({ name: listed.tools[0].name, arguments: {} }, undefined, { timeout: 2500 });
    assert.equal(result.content[0].text, 'fixture-ready');
    await pause(500);
    assert.equal(box.notifications.length, 1, 'the host re-list must not start a notification loop');
    assert.equal(box.wakes, 1, 'late observation must not wake a second worker');
  });

test('#1 D3 Claude sends one late-ready notification without waking a disabled monitor',
  { timeout: 6000 }, async t => {
    const box = await fixture(t, { start: startColdStartBridge, waitMs: 300, coldStart: false });
    const client = await box.connect();
    box.readyAfter(900);
    assert.deepEqual(await client.listTools().catch(shape), retryableDiscovery);
    for (let attempt = 0; attempt < 25 && !box.notifications.length; attempt++) await pause(100);
    assert.equal(box.notifications.length, 1);
    assert.deepEqual((await client.listTools()).tools, [advertised]);
    assert.equal((await client.callTool({ name: advertised.name })).content[0].text, 'fixture-ready');
    await pause(600);
    assert.equal(box.notifications.length, 1);
    assert.equal(box.wakes, 0);
  });

test('#1 D2 a hanging SDK roots request uses the same first-list deadline',
  { timeout: 5000 }, async t => {
    const box = await fixture(t, { waitMs: 250, listRoots: () => new Promise(() => {}) });
    const client = await box.connect();
    assert.deepEqual(await client.listTools({}, { timeout: 1500 }).catch(shape), retryableDiscovery);
    assert.deepEqual(box.cancelled, [0]);
    assert.equal(box.healthRequests, 0);
  });

for (const [host, start] of [['Antigravity', startAntigravityCallerBridge], ['Claude', startColdStartBridge]]) {
  test(`#1 D2 ${host} closes a hanging health request when the SDK connection closes`,
    { timeout: 5000 }, async t => {
      const box = await fixture(t, { start, hangHealth: true });
      const client = await box.connect();
      const list = client.listTools().catch(shape);
      for (let attempt = 0; attempt < 30 && !box.openHealth; attempt++) await pause(25);
      assert.equal(box.openHealth, 1);
      await box.close();
      await list;
      for (let attempt = 0; attempt < 20 && box.openHealth; attempt++) await pause(25);
      assert.equal(box.openHealth, 0);
      assert.equal(box.wakes, 0);
      await pause(600);
      assert.equal(box.healthRequests, 1, 'closed connections stop probing');
    });
}

test('#1 D2 the first request expires at the default ten-second deadline even when ensure never settles',
  { timeout: 14_000 }, async t => {
    let ensureSignal;
    const box = await fixture(t, { bridgeOptions: {
      ensure: (_config, _store, { signal }) => {
        ensureSignal = signal;
        return new Promise(() => {});
      },
    } });
    const client = await box.connect();
    const started = performance.now();
    assert.deepEqual(await client.listTools({}, { timeout: 12_000 }).catch(shape), retryableDiscovery);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 9800 && elapsed < 11_500, 'absolute discovery deadline: ' + Math.round(elapsed));
    assert.equal(ensureSignal?.aborted, true);
  });

test('#1 D2 hanging token and configuration reads both use the discovery deadline',
  { timeout: 5000 }, async t => {
    await Promise.all([
      fixture(t, { waitMs: 200, bridgeOptions: { read: () => new Promise(() => {}) } }),
      fixture(t, { start: startColdStartBridge, waitMs: 200,
        bridgeOptions: { load: () => new Promise(() => {}) } }),
    ].map(async work => {
      const box = await work;
      const client = await box.connect();
      assert.deepEqual(await client.listTools({}, { timeout: 1200 }).catch(shape), retryableDiscovery);
      assert.equal(box.healthRequests, 0);
      assert.equal(box.wakes, 0);
    }));
  });

test('#1 D2 cancelling an SDK waiter does not cancel another waiter or duplicate the wake',
  { timeout: 5000 }, async t => {
    const box = await fixture(t, { waitMs: 1600 });
    const client = await box.connect();
    const waiter = new AbortController();
    const cancelled = client.listTools({}, { signal: waiter.signal }).catch(error => error);
    const remaining = client.listTools();
    for (let attempt = 0; attempt < 30 && !box.wakes; attempt++) await pause(25);
    assert.equal(box.wakes, 1);
    waiter.abort(new Error('caller cancelled'));
    assert.match((await cancelled).message, /caller cancelled/);
    box.setReady();
    assert.deepEqual((await remaining).tools, [advertised]);
    assert.equal(box.wakes, 1);
    assert.equal(box.notifications.length, 0);
  });

test('#1 D2 distinct Antigravity conversations share one wake without sharing tool permissions',
  { timeout: 5000 }, async t => {
    const limited = { ...advertised, name: 'fixture_limited' };
    const box = await fixture(t, { waitMs: 1500,
      tools: req => [req.headers['x-antigravity-conversation-id'] === 'limited' ? limited : advertised] });
    const client = await box.connect();
    const ordinary = client.listTools();
    const restricted = client.listTools({ _meta: { 'antigravity.google/conversation_id': 'limited' } });
    box.readyAfter(600);
    assert.deepEqual((await ordinary).tools, [advertised]);
    assert.deepEqual((await restricted).tools, [limited]);
    assert.equal(box.wakes, 1);
  });

test('#1 D2 the validated Antigravity cache cannot cross conversation, token or roster boundaries',
  { timeout: 5000 }, async t => {
    const box = await fixture(t, { waitMs: 300, coldStart: false });
    box.setReady();
    const client = await box.connect();
    assert.deepEqual((await client.listTools()).tools, [advertised]);
    box.setStatus(503);
    assert.deepEqual((await client.listTools()).tools, [advertised]);
    assert.deepEqual(await client.listTools({ _meta: { 'antigravity.google/conversation_id': 'other' } })
      .catch(shape), retryableDiscovery);
    await box.rotateToken();
    assert.deepEqual(await client.listTools().catch(shape), retryableDiscovery);
    box.setStatus(200);
    assert.deepEqual((await client.listTools()).tools, [advertised]);
    box.setStatus(401);
    assert.deepEqual(await client.listTools().catch(shape), retryableDiscovery);
    box.setStatus(503);
    assert.deepEqual(await client.listTools().catch(shape), retryableDiscovery);
    box.setStatus(200);
    assert.deepEqual((await client.listTools()).tools, [advertised]);
    box.setRoster('different-roster');
    assert.deepEqual(await client.listTools().catch(shape), retryableDiscovery);
    assert.equal(box.wakes, 0);
  });

test('#1 D2 cancellation releases the Windows monitor launch lock wait before the worker starts',
  { timeout: 5000, skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-lock-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const config = { configFile: path.join(root, 'config.json'), stateDirectory: root };
    const store = new RosterStore(path.join(root, 'roster.sqlite'));
    const lockName = store.location + '.monitor-launch-lock';
    const lock = new DatabaseSync(lockName);
    const controller = new AbortController();
    lock.exec('BEGIN IMMEDIATE');
    try {
      const attempt = ensureSharedMonitor(config, store, { signal: controller.signal });
      const rejected = assert.rejects(attempt, { name: 'AbortError' });
      await pause(80);
      controller.abort();
      await rejected;
      assert.equal(store.lease(MONITOR_LEASE), undefined);
    } finally {
      controller.abort();
      lock.close();
      store.close();
    }
    await rm(lockName);
  });

for (const entry of ['antigravity-caller-bootstrap.mjs', 'claude-report-bootstrap.mjs']) {
  test(`#1 D3 ${entry} applies idle cleanup configuration at stdio EOF before the first list`,
    { timeout: 6500 }, async t => {
      const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-eof-'));
      const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex') };
      const script = fileURLToPath(new URL('../src/' + entry, import.meta.url));
      const configPath = path.join(root, 'config.json');
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
      for (const enabled of [false, true]) {
        await writeFile(configPath, JSON.stringify({ workspace: root, idleSessionCleanup: enabled }));
        // A referenced timer keeps the child alive long enough to distinguish
        // intentional EOF shutdown from unreferenced handles draining naturally.
        const child = spawn(process.execPath, ['--import', 'data:text/javascript,' +
          encodeURIComponent('setTimeout(() => process.exit(19), 1500)'), script, '--config', configPath],
        { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        const exited = once(child, 'exit');
        let stderr = '';
        child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
        child.stdout.resume();
        try {
          child.stdin.end();
          const [code] = await exited;
          assert.equal(code, enabled ? 0 : 19, stderr);
        } finally {
          if (child.exitCode === null) child.kill();
          await exited;
        }
      }
    });
}

test('D4/R04 the public, isolated tests and unpacked npm projections exclude private role literals',
  { timeout: 35_000 }, async t => {
    const scanner = new URL('../docs/project/doing/v2.5-slim-and-purge/E/public-scan.mjs', import.meta.url);
    if (!existsSync(scanner)) return t.skip('internal release-gate scanner not present in standalone checkout');
    const { enumerate, isHistory, isTestFile, pack, project } = await import(scanner);
    const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-r04-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const env = { ...isolatedEnvironment(path.join(root, 'environment')), CODEX_HOME: path.join(root, 'codex') };
    const source = fileURLToPath(new URL('..', import.meta.url));
    const tracked = spawnSync('git', ['ls-files', '-z', '--', '.'],
      { cwd: source, env, encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.ifError(tracked.error);
    assert.equal(tracked.status, 0, tracked.stderr);
    // The release gate owns the projection boundaries and the package listing.
    const publicFiles = tracked.stdout.split('\0').filter(file => file && !isHistory(file)).sort();
    const publicRoot = path.join(root, 'public');
    const testRoot = path.join(root, 'tests-only');
    project(source, publicRoot, publicFiles);
    project(source, testRoot, publicFiles.filter(isTestFile));
    const { root: unpacked } = pack(publicRoot, root, env);

    const words = [
      '\u4e3b\u63a7', '\u6267\u884c\u5e08', '\u5ba1\u67e5\u5b98', '\u8c03\u67e5\u5458', '\u8de8\u7aef\u5ba1\u67e5', '\u540e\u7aef\u6267\u884c', '\u4ee3\u7801\u5ba1\u67e5', '\u9ad8\u5371\u5ba1\u67e5',
      '\u56e2\u961f\u957f', '\u4e25\u8c28\u9f99', '\u5916\u7f6e\u5927\u8111', '\u79d8\u4e66', '\u89c4\u5212\u5e08', '\u56e2\u961f\u914d\u7f6e', 'Boss\u534f\u8bae', '\u6c5d\u7687',
      'xiay' + 'uls_workflow', 'xiay' + 'us-workflow', 'Futu' + 'reAideMAP', '\u81ea\u7531\u753b\u5e03', 'work' + '-workflow', 'proj' + 'ect-map',
    ];
    const role = /(?:\u524d\u7aef|\u540e\u7aef)(?:[0-9]+|['"\u201d])/u;
    const encodings = ['utf-8', 'utf-16le', 'utf-16be'];
    const find = value => words.filter(word => value.toLowerCase().includes(word.toLowerCase()))
      .concat(role.test(value) ? ['role name'] : []);
    const faults = (file, bytes) => ['name', ...encodings].flatMap(encoding => {
      const value = encoding === 'name' ? file : new TextDecoder(encoding).decode(bytes);
      const matches = find(value);
      return matches.length ? [{ file, encoding, matches }] : [];
    });
    const sentinel = words[8];
    for (const encoding of encodings) {
      const bytes = Buffer.from(sentinel, encoding === 'utf-8' ? 'utf8' : 'utf16le');
      if (encoding === 'utf-16be') bytes.swap16();
      assert.deepEqual(faults('control.txt', bytes), [{ file: 'control.txt', encoding, matches: [sentinel] }]);
    }
    assert.deepEqual(faults(sentinel + '.txt', Buffer.from('clean')),
      [{ file: sentinel + '.txt', encoding: 'name', matches: [sentinel] }]);
    const violations = {};
    for (const [name, directory] of Object.entries({ public: publicRoot, tests: testRoot, unpacked })) {
      violations[name] = [];
      for (const file of enumerate(directory)) {
        violations[name].push(...faults(file, await readFile(path.join(directory, file))));
      }
      t.diagnostic(name + ' matched files: ' + new Set(violations[name].map(hit => hit.file)).size);
    }
    assert.deepEqual(violations, { public: [], tests: [], unpacked: [] });
  });
