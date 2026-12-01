import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CLI_CALLBACK_PATH, createCliCallbackServer, submitCliCallback } from '../src/cli-callback-bridge.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { ensureReportService, readReportStatus, reportUrl } from '../src/report-endpoint.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { CURRENT_SURFACE, LEGACY_SURFACE, legacyTeamSchema, publicTool } from '../src/tool-contract.mjs';

const localCallbacks = ['ask_parent', 'feedback', 'report_parent'];
const baseDirectory = [...localCallbacks, 'futureaide_board'].sort();
const healthPath = new URL('healthz', reportUrl(0)).pathname;
const health = (res, roster, surface = CURRENT_SURFACE) => {
  reply(res, { ok: true, roster, management: true, surface });
};
const reply = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
const rpc = (res, result) => reply(res, { jsonrpc: '2.0', id: 1, result });
const disconnect = res => res.destroy();
const names = tools => tools.map(tool => tool.name).sort();
const advertised = name => ({ name, inputSchema: { type: 'object' } });
const comparable = tools => Object.fromEntries(tools.map(({ name, inputSchema }) => [name, inputSchema]));
const data = result => JSON.parse(result.content[0].text);

function dispatch(record) {
  return { agentId: record.agentId, taskId: record.task.taskId, requestId: record.task.dispatches[0].requestId,
    target: record.target };
}

async function connect(server) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'bridge-harness', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function onlineDirectory(store, record) {
  const managedCaller = verifyManagedCaller(store, dispatch(record));
  const server = new McpServer({ name: 'roster-directory', version: '1.0.0' });
  scopedManagement({ service: { store } })({ server, managedCaller, trusted: managedCaller, surface: CURRENT_SURFACE });
  const client = await connect(server);
  try { return (await client.listTools()).tools; }
  finally { await client.close(); await server.close(); }
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'v252-bridge-'));
  const workspace = path.join(root, 'fixture-workspace');
  await mkdir(workspace);
  const store = new RosterStore(path.join(root, 'roster.sqlite'));
  const roster = store.identity();
  const seed = (name, roleTier, parent) => {
    const record = { agentId: 'test-' + name, name, role: 'fixture-role', roleTier, workspace, state: 'running',
      ownerId: 'test-owner', parentAgentId: parent?.agentId, target: 'codex-cli',
      task: { taskId: 'task-' + name, dispatches: [{ requestId: 'request-' + name }] } };
    store.insert(record);
    return record;
  };
  const bridges = [];
  const events = [];
  let handlers = {};
  let started = performance.now();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const stage = req.url === healthPath ? 'health' : req.url === CLI_CALLBACK_PATH ? 'callback'
      : message.method === 'tools/list' ? 'list' : 'call';
    const at = performance.now() - started;
    events.push({ stage, at, ...(message?.params?.name ? { tool: message.params.name } : {}) });
    const handler = handlers[stage];
    if (handler) handler(res, events.filter(event => event.stage === stage).length, message, req);
    else if (stage === 'health') health(res, roster);
    else if (stage === 'list') rpc(res, { tools: [] });
    else assert.fail('Unexpected write request: ' + stage);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const bridge of bridges) await bridge.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, store, roster, seed, port,
    bridge(record, options = {}) {
      const env = { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: store.location,
        FUTUREAIDE_CALLER_ROLE_TIER: 'lead' };
      const bridge = createCliCallbackServer({ roster: store.location, port, token: 'fixture-token',
        ...dispatch(record), env, ...options });
      bridges.push(bridge);
      return bridge;
    },
    prepare(next = {}) {
      handlers = next;
      events.length = 0;
      started = performance.now();
    },
    evidence(sub, counts) {
      const elapsedMs = Math.round(performance.now() - started);
      const totals = ['health', 'list', 'call', 'callback'].map(stage => events.filter(event => event.stage === stage).length);
      sub.diagnostic(JSON.stringify({ elapsedMs, health: totals[0], list: totals[1], call: totals[2], callback: totals[3],
        events: events.map(event => ({ ...event, at: Math.round(event.at) })) }));
      assert.deepEqual(totals, counts);
      return elapsedMs;
    },
    backoff(stage, timeout = 0) {
      const [first, second] = events.filter(event => event.stage === stage);
      assert.ok(second.at - first.at >= timeout + 95, `${stage} interval: ${second.at - first.at} ms`);
    },
  };
}

test('v2.5.2 H1 bounds health and discovery from the managed MCP directory', async t => {
  const box = await fixture(t);
  const lead = box.seed('lead', 'lead');
  const expected = await onlineDirectory(box.store, lead);
  const client = await connect(box.bridge(lead).server);
  t.after(() => client.close());
  const normalList = res => rpc(res, { tools: expected });

  await t.test('an 800 ms health check succeeds on the first request', async sub => {
    box.prepare({ health: res => setTimeout(() => health(res, box.roster), 800), list: normalList });
    assert.deepEqual(names((await client.listTools()).tools), names(expected));
    assert.ok(box.evidence(sub, [1, 1, 0, 0]) >= 790);
  });

  for (const stage of ['health', 'list']) {
    await t.test(`a disconnected ${stage} request gets one delayed retry`, async sub => {
      const normal = stage === 'health' ? res => health(res, box.roster) : normalList;
      box.prepare({ list: normalList, [stage]: (res, attempt) => attempt === 1 ? disconnect(res) : normal(res) });
      assert.deepEqual(names((await client.listTools()).tools), names(expected));
      box.evidence(sub, stage === 'health' ? [2, 1, 0, 0] : [1, 2, 0, 0]);
      box.backoff(stage);
    });
  }

  await t.test('two timed-out discovery requests yield the online names and schemas', async sub => {
    box.prepare({ list: res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const drip = setInterval(() => res.write(': still alive\n\n'), 250);
      const fixtureLimit = setTimeout(() => res.destroy(), 7000);
      res.once('close', () => {
        clearInterval(drip);
        clearTimeout(fixtureLimit);
      });
    } });
    const online = (await client.listTools()).tools;
    const elapsed = box.evidence(sub, [1, 2, 0, 0]);
    assert.ok(elapsed >= 6050 && elapsed < 8000, `discovery took ${elapsed} ms`);
    box.backoff('list', 3000);
    assert.deepEqual(names(online), names(expected));
    assert.deepEqual(comparable(online.filter(tool => !localCallbacks.includes(tool.name))),
      comparable(expected.filter(tool => !localCallbacks.includes(tool.name))));
  });

  await t.test('both health timeouts are bounded and do not reach MCP discovery', async sub => {
    box.prepare({ health: () => {} });
    assert.deepEqual(names((await client.listTools()).tools), names(expected));
    const elapsed = box.evidence(sub, [2, 0, 0, 0]);
    assert.ok(elapsed >= 3050 && elapsed < 4700, `health took ${elapsed} ms`);
    box.backoff('health', 1500);
  });

  await t.test('default health is single probe and startup caps its polling probes', async sub => {
    box.prepare({ health: disconnect });
    const status = await readReportStatus({ port: box.port, expectedRoster: box.roster });
    assert.equal(status.reason?.code, 'report-service-connect-failed');
    box.evidence(sub, [1, 0, 0, 0]);

    const logged = [];
    box.prepare({ health: (res, attempt) => { if (attempt === 1) disconnect(res); } });
    const startup = await ensureReportService({ store: box.store, port: box.port, timeoutMs: 300, log: message => logged.push(message) });
    assert.equal(startup.ready, false);
    assert.equal(startup.reason.cause, 'report-service-health-timeout');
    assert.match(logged[0], /report-port-in-use/);
    const elapsed = box.evidence(sub, [2, 0, 0, 0]);
    assert.ok(elapsed >= 280 && elapsed < 650, `startup polling took ${elapsed} ms`);

    box.prepare({ health: () => {} });
    const silent = await ensureReportService({ store: box.store, port: box.port, timeoutMs: 400 });
    assert.equal(silent.ready, false);
    assert.equal(silent.reason.cause, 'report-service-health-timeout');
    assert.ok(box.evidence(sub, [1, 0, 0, 0]) < 650);
  });
});

test('v2.5.2 H2 preserves the verified directory and prevents writes from replaying', async t => {
  const box = await fixture(t);
  const lead = box.seed('lead', 'lead');
  const review = box.seed('review', 'review');
  const scout = box.seed('scout', 'scout', review);
  const base = box.seed('base', 'base');
  const diagnostics = [];
  const bridge = box.bridge(lead, { log: message => diagnostics.push(message) });
  const boardRows = () => box.store.listBoardMessages(lead.ownerId).messages;

  await t.test('transport failure gives each verified role its online directory and no elevated action', async sub => {
    for (const record of [lead, review, scout, base]) {
      const expected = await onlineDirectory(box.store, record);
      const current = record === lead ? bridge : box.bridge(record);
      box.prepare({ list: disconnect });
      assert.deepEqual(names(await current.listTools()), names(expected), record.name);
      box.evidence(sub, [1, 2, 0, 0]);
      if (record === scout || record === base) {
        assert.equal(data(await current.callTool('futureaide_run', { role: 'fixture-role' })).error.code, 'permission-denied');
      }
      if (record === review) {
        assert.equal(data(await current.callTool('futureaide_team', { action: 'kick', target: lead.name })).error.code,
          'permission-denied');
      }
    }
    box.prepare({ health: disconnect });
    const stale = box.bridge(lead, { requestId: 'retired-request' });
    const foreign = box.bridge(lead, { env: { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: path.join(box.root, 'foreign.sqlite') } });
    assert.deepEqual(await stale.listTools(), []);
    assert.deepEqual(await foreign.listTools(), []);
    box.evidence(sub, [0, 0, 0, 0]);
  });

  await t.test('health HTTP responses, corrupt documents and a foreign roster stop discovery', async sub => {
    const cases = [
      [res => reply(res, { ok: false }, 401), 'report-service-http-error (HTTP 401)'],
      [res => reply(res, { ok: false }, 403), 'report-service-http-error (HTTP 403)'],
      [res => reply(res, { ok: false }, 503), 'report-service-http-error (HTTP 503)'],
      [res => reply(res, { ok: 'yes' }), 'report-service-invalid-health'],
      [res => health(res, 'other-roster'), 'report-service-foreign-roster'],
    ];
    for (const [fault, diagnostic] of cases) {
      box.prepare({ health: fault });
      assert.deepEqual(names(await bridge.listTools()), baseDirectory);
      assert.equal(diagnostics.at(-1), diagnostic);
      box.evidence(sub, [1, 0, 0, 0]);
    }
  });

  await t.test('discovery rejects HTTP and protocol errors without retry or a write preflight bypass', async sub => {
    const cases = [
      [res => reply(res, {}, 401), 'managed-cli-token-rejected (HTTP 401)', 'managed-cli-token-rejected'],
      [res => reply(res, {}, 403), 'report-service-http-error (HTTP 403)', 'report-service-http-error'],
      [res => reply(res, {}, 503), 'report-service-http-error (HTTP 503)', 'report-service-http-error'],
      [res => res.socket.end('This is not HTTP.\r\n'), 'report-service-invalid-rpc', 'report-service-invalid-rpc'],
      [res => res.end('invalid JSON'), 'report-service-invalid-rpc (HTTP 200)', 'report-service-invalid-rpc'],
      [res => reply(res, { jsonrpc: '1.0', id: 1, result: { tools: [] } }), 'report-service-invalid-rpc (HTTP 200)', 'report-service-invalid-rpc'],
      [res => rpc(res, { tools: [{ name: 'futureaide_run' }] }), 'report-service-invalid-rpc (HTTP 200)', 'report-service-invalid-rpc'],
      [res => reply(res, { jsonrpc: '2.0', id: 1,
        error: { code: -32601, message: 'Refused', data: { code: 'report-service-rpc-disconnected' } } }),
      'report-service-rpc-disconnected (HTTP 200)', 'report-service-rpc-disconnected'],
    ];
    const oldHealth = res => health(res, box.roster, LEGACY_SURFACE);
    for (const [fault, diagnostic, code] of cases) {
      box.prepare({ health: oldHealth, list: fault });
      assert.deepEqual(names(await bridge.listTools()), baseDirectory);
      assert.equal(diagnostics.at(-1), diagnostic);
      box.evidence(sub, [1, 1, 0, 0]);
      box.prepare({ health: oldHealth, list: fault });
      assert.equal(data(await bridge.callTool('futureaide_board', { message: 'blocked preflight' })).error.code, code);
      box.evidence(sub, [1, 1, 0, 0]);
    }
    assert.equal(boardRows().length, 0);
  });

  await t.test('a successful empty or narrower directory controls remote availability', async sub => {
    const expected = await onlineDirectory(box.store, lead);
    const team = expected.find(tool => tool.name === 'futureaide_team');
    for (const remote of [[], [team, advertised('futureaide_status'), advertised('unrelated')]]) {
      box.prepare({ list: res => rpc(res, { tools: remote }) });
      const result = await bridge.listTools();
      assert.deepEqual(names(result), [...localCallbacks, ...(remote.length ? [team.name] : [])].sort());
      if (remote.length) assert.deepEqual(result.find(tool => tool.name === team.name), team);
      box.evidence(sub, [1, 1, 0, 0]);
    }
    const demoted = box.seed('demoted', 'lead');
    const demotedBridge = box.bridge(demoted);
    box.prepare({ list: res => {
      box.store.save({ ...box.store.get(demoted.agentId), roleTier: 'base' });
      rpc(res, { tools: [] });
    } });
    assert.deepEqual(names(await demotedBridge.listTools()), localCallbacks);
    box.evidence(sub, [1, 1, 0, 0]);
    for (const current of [demotedBridge, box.bridge(scout), box.bridge(base)]) {
      box.prepare();
      assert.deepEqual(names(await current.listTools()), localCallbacks);
      box.evidence(sub, [1, 1, 0, 0]);
    }
  });

  await t.test('complete SSE directory replies settle while their streams are open', async sub => {
    for (const ending of ['CR', 'split CRLF']) {
      for (const refused of [false, true]) {
        let blankLineSent = false;
        box.prepare({ list: res => {
          const response = refused
            ? { error: { code: -32601, message: 'Unavailable' } }
            : { result: { tools: [] } };
          const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, ...response });
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const close = setTimeout(() => res.end(), 3500);
          if (ending === 'CR') {
            blankLineSent = true;
            res.write('event: message\rdata: ' + payload + '\r\r');
            res.once('close', () => clearTimeout(close));
            return;
          }
          // Finish the data line's CRLF before sending the actual empty line.
          res.write('event: message\r\ndata: ' + payload + '\r');
          const line = setTimeout(() => res.write('\n'), 10);
          const blank = setTimeout(() => {
            blankLineSent = true;
            res.write('\r');
          }, 100);
          res.once('close', () => {
            clearTimeout(line);
            clearTimeout(blank);
            clearTimeout(close);
          });
        } });
        assert.deepEqual(names(await bridge.listTools()), refused ? baseDirectory : localCallbacks, ending);
        assert.equal(blankLineSent, true, 'A split CRLF must not create an extra empty line');
        assert.ok(box.evidence(sub, [1, 1, 0, 0]) < 1500);
      }
    }
  });

  await t.test('legacy alias preflight retries its discovery and sends one mapped write', async sub => {
    const legacyBoard = advertised('futureaide_board_post');
    box.prepare({ health: res => health(res, box.roster, LEGACY_SURFACE),
      list: res => rpc(res, { tools: [legacyBoard, advertised('futureaide_run_agent')] }) });
    assert.deepEqual(names(await bridge.listTools()), [...baseDirectory, 'futureaide_run'].sort());
    box.evidence(sub, [1, 1, 0, 0]);

    box.prepare({ health: res => health(res, box.roster, LEGACY_SURFACE),
      list: (res, attempt) => attempt === 1 ? disconnect(res) : rpc(res, { tools: [legacyBoard] }),
      call: (res, _attempt, message) => {
        assert.equal(message.params.name, legacyBoard.name);
        box.store.postBoardMessage({ rootOwnerId: lead.ownerId, text: message.params.arguments.message });
        rpc(res, { content: [{ type: 'text', text: JSON.stringify({ posted: true }) }] });
      } });
    assert.equal(data(await bridge.callTool('futureaide_board', { message: 'one mapped write' })).posted, true);
    box.evidence(sub, [1, 2, 1, 0]);
    box.backoff('list');
    assert.equal(boardRows().filter(message => message.text === 'one mapped write').length, 1);

    box.prepare({ health: res => health(res, box.roster, LEGACY_SURFACE), list: disconnect });
    assert.equal(data(await bridge.callTool('futureaide_board', { message: 'discovery lost' })).error.code,
      'report-service-rpc-disconnected');
    box.evidence(sub, [1, 2, 0, 0]);
    assert.equal(boardRows().length, 1);

    const child = box.seed('legacy-child', 'base', lead);
    const team = publicTool('futureaide_team', 'Govern team membership and recovery.', legacyTeamSchema);
    box.prepare({ health: res => health(res, box.roster, LEGACY_SURFACE),
      list: res => rpc(res, { tools: [team] }),
      call: (res, _attempt, message) => rpc(res, { content: [{ type: 'text', text: JSON.stringify(message.params) }] }) });
    assert.deepEqual(names(await bridge.listTools()), [...localCallbacks, team.name].sort());
    const args = { action: 'resume', target: child.name };
    assert.deepEqual(data(await bridge.callTool(team.name, args)), { name: team.name, arguments: args });
    box.evidence(sub, [2, 2, 1, 0]);
  });

  await t.test('a read-only 401 recovers if the credential rotates', async sub => {
    const tokenFile = path.join(box.root, 'rotating.json');
    const tokenInfo = token => JSON.stringify({ port: box.port, roster: box.roster, token });
    await writeFile(tokenFile, tokenInfo('original-token'));
    const rotating = box.bridge(lead, { token: undefined, env: { FUTUREAIDE_MANAGED_CLI: '1',
      FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: tokenFile } });
    const rotate = async (res, attempt, _message, req) => {
      if (attempt === 1) {
        assert.equal(req.headers.authorization, 'Bearer original-token');
        await writeFile(tokenFile, tokenInfo('rotated-token'));
        reply(res, {}, 401);
      } else {
        assert.equal(req.headers.authorization, 'Bearer rotated-token');
        rpc(res, { tools: [advertised('futureaide_run')] });
      }
    };
    for (const interrupted of [false, true]) {
      await writeFile(tokenFile, tokenInfo('original-token'));
      box.prepare({ health: (res, attempt) => interrupted && attempt === 1 ? disconnect(res) : health(res, box.roster),
        list: rotate });
      assert.deepEqual(names(await rotating.listTools()), [...localCallbacks, 'futureaide_run'].sort());
      box.evidence(sub, [2, 2, 0, 0]);
    }
  });

  await t.test('MCP request and input cancellation stop health and both directory paths during backoff', async sub => {
    const client = await connect(bridge.server);
    const input = new AbortController();
    const withInput = box.bridge(lead, { inputSignal: input.signal });
    const abortSoon = controller => res => {
      disconnect(res);
      setTimeout(() => controller.abort(), 25);
    };
    try {
      const discovery = new AbortController();
      box.prepare({ list: abortSoon(discovery) });
      await assert.rejects(client.listTools({}, { signal: discovery.signal }), /abort|cancel/i);
      await pause(150);
      box.evidence(sub, [1, 1, 0, 0]);

      box.prepare({ health: abortSoon(input) });
      await assert.rejects(withInput.listTools(), /abort|cancel/i);
      await pause(150);
      box.evidence(sub, [1, 0, 0, 0]);

      const preflight = new AbortController();
      box.prepare({ health: res => health(res, box.roster, LEGACY_SURFACE), list: abortSoon(preflight) });
      await assert.rejects(client.callTool({ name: 'futureaide_board', arguments: { message: 'cancelled' } },
        undefined, { signal: preflight.signal }), /abort|cancel/i);
      await pause(150);
      box.evidence(sub, [1, 1, 0, 0]);
      assert.equal(boardRows().some(message => message.text === 'cancelled'), false);
    } finally { await client.close(); }
  });

  await t.test('retiring the binding during discovery prevents fallback and forwarding', async sub => {
    for (const preflight of [false, true]) {
      const member = box.seed(preflight ? 'retire-write' : 'retire-list', 'lead');
      const current = box.bridge(member);
      box.prepare({ health: res => health(res, box.roster, LEGACY_SURFACE),
        list: res => {
          disconnect(res);
          setTimeout(() => {
            const record = box.store.get(member.agentId);
            box.store.save({ ...record, state: 'cancelled' });
          }, 25);
        } });
      if (preflight) {
        assert.equal(data(await current.callTool('futureaide_board', { message: 'stale write' })).error.code,
          'permission-denied');
      } else {
        assert.deepEqual(await current.listTools(), []);
      }
      box.evidence(sub, [1, 1, 0, 0]);
    }
  });

  await t.test('writes with missing receipts stay uncertain and perform one durable write', async sub => {
    box.prepare({ call: (res, attempt, message) => {
      assert.equal(attempt, 1);
      box.store.postBoardMessage({ rootOwnerId: lead.ownerId, text: message.params.arguments.message });
      disconnect(res);
    } });
    const result = await bridge.callTool('futureaide_board', { message: 'committed board post' });
    assert.equal(data(result).error.code, 'write-outcome-unknown');
    assert.equal(boardRows().filter(message => message.text === 'committed board post').length, 1);
    box.evidence(sub, [1, 0, 1, 0]);

    for (const [tool, kind] of [['ask_parent', 'ask'], ['report_parent', 'report']]) {
      box.prepare({ callback: (res, attempt, message) => {
        assert.equal(attempt, 1);
        assert.equal(message.kind, kind);
        box.store.submitParentMessage(lead.agentId, { kind, message: message.message }, dispatch(lead));
        disconnect(res);
      } });
      const message = 'committed ' + kind;
      assert.equal(data(await bridge.callTool(tool, { message })).error.code, 'write-outcome-unknown');
      assert.equal(box.store.submissions(lead.agentId, lead.task.taskId).filter(row => row.message === message).length, 1);
      box.evidence(sub, [0, 0, 0, 1]);
    }
  });

  await t.test('a truncated success recovers only the durable question from its active dispatch', async sub => {
    for (const scenario of ['confirmed', 'headless without row', 'success without row', 'refusal', 'truncated refusal',
      'retired dispatch', 'other dispatch', 'report']) {
      const member = box.seed('receipt-' + scenario, 'base', lead);
      const binding = dispatch(member);
      const message = 'Same question in each dispatch';
      const kind = scenario === 'report' ? 'report' : 'ask';
      let saved;
      box.prepare({ callback: (res, attempt, payload) => {
        assert.equal(attempt, 1);
        assert.deepEqual(payload, { ...binding, kind, message, final: false });
        if (['retired dispatch', 'other dispatch'].includes(scenario)) {
          const record = box.store.get(member.agentId);
          if (scenario === 'retired dispatch') {
            saved = box.store.submitParentMessage(member.agentId, { kind, message }, binding);
          }
          record.task.preemption = { requestId: 'next-request', oldRequestId: binding.requestId };
          assert.equal(box.store.save(record), true);
          if (scenario === 'other dispatch') {
            saved = box.store.submitParentMessage(member.agentId, { kind, message }, { ...binding, requestId: 'next-request' });
          }
        } else if (['confirmed', 'refusal', 'truncated refusal', 'report'].includes(scenario)) {
          saved = box.store.submitParentMessage(member.agentId, { kind, message }, binding);
        }
        if (scenario === 'headless without row') return disconnect(res);
        if (scenario === 'refusal') return reply(res, { error: { code: 'task-cancelled' } }, 400);
        res.writeHead(scenario === 'truncated refusal' ? 403 : 200).flushHeaders();
        disconnect(res);
      } });
      const submission = submitCliCallback({ ...binding, kind, message, port: box.port, roster: box.store.location,
        env: {}, getStore: () => assert.fail('Recovery must never open the write fallback') });
      if (scenario === 'confirmed') {
        assert.deepEqual(await submission, saved);
      } else {
        await assert.rejects(submission, { code: scenario === 'refusal' ? 'task-cancelled' : 'write-outcome-unknown' });
      }
      assert.deepEqual(box.store.submissions(member.agentId, binding.taskId).map(row => row.id), saved ? [saved.submissionId] : []);
      sub.diagnostic(JSON.stringify({ scenario, rows: saved ? 1 : 0, recovered: scenario === 'confirmed' }));
      box.evidence(sub, [0, 0, 0, 1]);
    }
  });

  await t.test('offline board and parent writes each persist once', async sub => {
    const offline = box.bridge(lead, { token: undefined });
    box.prepare();
    assert.equal(data(await offline.callTool('futureaide_board', { message: 'offline board post' })).posted, true);
    assert.equal(boardRows().filter(row => row.text === 'offline board post').length, 1);
    box.evidence(sub, [0, 0, 0, 0]);

    box.prepare({ callback: res => reply(res, { error: { code: 'report-service-foreign-roster' } }, 409) });
    assert.equal(data(await offline.callTool('report_parent', { message: 'offline parent report' })).accepted, true);
    assert.equal(box.store.submissions(lead.agentId, lead.task.taskId).filter(row => row.message === 'offline parent report').length, 1);
    box.evidence(sub, [0, 0, 0, 1]);
  });
});
