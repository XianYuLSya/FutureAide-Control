import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { makeScopedServer } from '../src/mcp-server.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

function trackIntervals(t) {
  const timers = new Map();
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const handle = { unref() {} };
    timers.set(handle, { callback, delay });
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => timers.delete(handle));
  return timers;
}

async function realServiceFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-review-server-'));
  const config = { stateDirectory: directory, workspace: directory, idleSessionCleanup: false };
  const service = createScopedAgents(config);
  t.after(async () => {
    if (service.store.db.isOpen) service.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal(service.store.db.isOpen, true);
  return { config, service };
}

async function connectClient(server) {
  const client = new Client({ name: 'close-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test('A03 closing MCP cancels monitor health and fences configuration and resume already in flight', async t => {
  await t.test('closing before configuration resolves never constructs a service', async sub => {
    const timers = trackIntervals(sub);
    const config = Promise.withResolvers();
    let created = 0;
    const server = makeScopedServer({ configReady: config.promise, env: {}, scopedFactory: () => { created++; } });
    await server.close();
    config.resolve({});
    await setImmediate();
    assert.equal(created, 0);
    assert.equal(timers.size, 0);
  });

  await t.test('closing during resume prevents later monitor startup', async sub => {
    const timers = trackIntervals(sub);
    const { config, service } = await realServiceFixture(sub);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let launches = 0;
    let resumedWithOpenRoster;
    const resumeService = service.resume;
    sub.mock.method(service, 'resume', async () => {
      entered.resolve();
      await resume.promise;
      await resumeService();
      resumedWithOpenRoster = service.store.db.isOpen;
    });
    sub.mock.method(service, 'ensureIdleMonitor', async () => { launches++; });
    const server = makeScopedServer({ configReady: Promise.resolve(config), env: {}, scopedFactory: () => service });
    await entered.promise;
    const closing = server.close();
    resume.resolve();
    await closing;
    assert.equal(resumedWithOpenRoster, true, 'resume can still read the roster while unwinding');
    assert.equal(launches, 0);
    assert.equal(timers.size, 0);
    assert.equal(service.store.db.isOpen, false);
  });

  await t.test('a transport close removes the timer and closes the running service SQLite connection', async sub => {
    const timers = trackIntervals(sub);
    const { config, service } = await realServiceFixture(sub);
    const finishCheck = Promise.withResolvers();
    let checks = 0;
    const ensureMonitor = service.ensureIdleMonitor;
    sub.mock.method(service, 'ensureIdleMonitor', async () => {
      if (++checks === 2) await finishCheck.promise;
      return ensureMonitor();
    });
    const server = makeScopedServer({ configReady: Promise.resolve(config), env: {}, scopedFactory: () => service });
    const client = await connectClient(server);
    try {
      await setImmediate();
      assert.equal(timers.size, 1);
      const [{ callback, delay }] = [...timers.values()];
      assert.equal(delay, 30000);
      const pendingCheck = callback();
      assert.equal(checks, 2);
      await client.close();
      assert.equal(timers.size, 0);
      assert.equal(service.store.db.isOpen, true, 'a health check is still reading this service');
      finishCheck.resolve();
      await pendingCheck;
      await setImmediate();
      assert.equal(service.store.db.isOpen, false, 'protocol close alone releases the database');
      await callback();
      assert.equal(checks, 2);
    } finally {
      finishCheck.resolve();
      await client.close();
      await server.close();
    }
  });

  await t.test('a service created after disconnect is closed once and explicit close awaits cleanup', async sub => {
    const timers = trackIntervals(sub);
    const directory = await mkdtemp(path.join(tmpdir(), 'fa-review-late-'));
    const config = { stateDirectory: directory, workspace: directory, idleSessionCleanup: false };
    const factoryStarted = Promise.withResolvers();
    const createService = Promise.withResolvers();
    const closeService = Promise.withResolvers();
    let service;
    let closeCalls = 0;
    let resumeCalls = 0;
    const server = makeScopedServer({ configReady: Promise.resolve(config), env: {}, async scopedFactory() {
      factoryStarted.resolve();
      await createService.promise;
      service = createScopedAgents(config);
      sub.mock.method(service, 'resume', () => { resumeCalls++; });
      const close = service.close;
      sub.mock.method(service, 'close', async () => {
        closeCalls++;
        await closeService.promise;
        close();
      });
      return service;
    } });
    const client = await connectClient(server);
    try {
      await factoryStarted.promise;
      await client.close();
      createService.resolve();
      await setImmediate();
      assert.equal(closeCalls, 1, 'protocol close cleans up the late instance');
      assert.equal(resumeCalls, 0);
      assert.equal(service.store.db.isOpen, true, 'async cleanup is still in progress');
      let finished = false;
      const closing = server.close().then(() => { finished = true; });
      const closingAgain = server.close();
      await setImmediate();
      assert.equal(finished, false);
      closeService.resolve();
      await Promise.all([closing, closingAgain]);
      assert.equal(closeCalls, 1);
      assert.equal(timers.size, 0);
      assert.equal(service.store.db.isOpen, false);
    } finally {
      createService.resolve();
      closeService.resolve();
      await client.close();
      await server.close();
      if (service?.store.db.isOpen) await service.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  for (const phase of ['resume', 'ensureIdleMonitor']) {
    await t.test(`initialization failure in ${phase} closes SQLite and preserves the error`, async sub => {
      const timers = trackIntervals(sub);
      const { config, service } = await realServiceFixture(sub);
      sub.mock.method(service, phase, async () => { throw new Error(`failed in ${phase}`); });
      const server = makeScopedServer({ configReady: Promise.resolve(config), env: {}, scopedFactory: () => service });
      const client = await connectClient(server);
      try {
        const result = await client.callTool({ name: 'futureaide_list', arguments: {} });
        assert.equal(result.isError, true);
        assert.equal(JSON.parse(result.content[0].text).error.message, `failed in ${phase}`);
        assert.equal(service.store.db.isOpen, false);
        assert.equal(timers.size, 0);
      } finally { await client.close(); await server.close(); }
    });
  }
});

test('A09 oversized batch diagnostics never replace durable receipts with an opaque preview', async () => {
  const taskKey = '7dbc4765-5680-43e1-8d54-b82e13253683';
  const wakeCmd = 'futureaide-wait --task-keys "' + taskKey + '" --follow-chain';
  const error = { code: 'worktree-io-failed', message: '"'.repeat(1200) };
  const failed = Array.from({ length: 19 }, (_, n) => ({ name: 'failed-' + n, error }));
  const server = makeScopedServer({ configReady: Promise.resolve({}), env: {}, scopedFactory: () => ({
    async run() { return { batch: true, items: [...failed, { name: 'accepted', taskKey, wakeCmd }], errors: failed, wakeCmd }; },
  }) });
  const client = new Client({ name: 'batch-receipt-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    for (const name of ['futureaide_run', 'futureaide_run_agent']) {
      for (const detail of [false, true]) {
        const result = await client.callTool({ name, arguments: { detail, tasks: [{ name: 'accepted', message: 'dispatch' }] } });
        assert.notEqual(result.isError, true);
        const receipt = JSON.parse(result.content[0].text);
        assert.equal(receipt.truncated, undefined);
        assert.equal(receipt.wakeCmd, wakeCmd);
        const items = name === 'futureaide_run' ? receipt.items : receipt.agents;
        assert.equal(items.at(-1).taskKey, taskKey);
        assert.equal(items[0].error.code, error.code);
      }
    }
  } finally { await client.close(); await server.close(); }
});
