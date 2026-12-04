import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CLI_CALLBACK_PATH, createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { reportCallerTokenPaths, startReportService } from '../src/claude-report-server.mjs';
import { loadConfig } from '../src/config.mjs';
import { MANAGED_TOKEN_FILENAME } from '../src/managed-cli-policy.mjs';
import { reportUrl } from '../src/report-endpoint.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { CURRENT_SURFACE, PUBLIC_TOOL_DEFINITIONS, SERVER_VERSION } from '../src/tool-contract.mjs';

const desktopFilename = 'antigravity-caller.json';
const healthPath = new URL('healthz', reportUrl(0)).pathname;
const decode = result => JSON.parse(result.content[0].text);
const runArgs = { name: 'child', message: 'Run exactly once.' };
const writeJson = (file, value) => writeFile(file, JSON.stringify(value));

function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function listen(t, handler, bindPort = 0) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(bindPort, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const close = async () => {
    if (!server.listening) return;
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  };
  t.after(close);
  return { port, close };
}

async function fixture(t) {
  const sandbox = await mkdtemp(path.join(tmpdir(), 'fa-bridge-'));
  const root = path.join(sandbox, 'state');
  await mkdir(root);
  const store = new RosterStore(path.join(root, 'roster.sqlite'));
  const roster = store.identity();
  const dispatch = { agentId: 'fixture-lead', taskId: 'fixture-task', requestId: 'fixture-request', target: 'codex-cli' };
  store.insert({
    agentId: dispatch.agentId, name: 'lead', ownerId: 'fixture-owner', roleTier: 'lead',
    target: dispatch.target, workspace: root, state: 'running',
    task: { taskId: dispatch.taskId, dispatches: [{ requestId: dispatch.requestId }] },
  });
  const bridges = [];
  t.after(async () => {
    for (const bridge of bridges) await bridge.close();
    store.close();
    await rm(sandbox, { recursive: true, force: true });
  });
  return {
    root, store, roster,
    bridge(options = {}) {
      const bridge = createCliCallbackServer({ ...dispatch, roster: store.location,
        env: { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: store.location }, ...options });
      bridges.push(bridge);
      return bridge;
    },
    async endpoint(key, { identity = roster, beforeCall, onCallback, bindPort, deny = false, legacyHealth = false } = {}) {
      const events = [];
      const authorizations = [];
      const healthRequests = [];
      const version = legacyHealth ? '2.7.0' : SERVER_VERSION;
      const tools = legacyHealth ? PUBLIC_TOOL_DEFINITIONS.map(tool => ({
        ...tool, _meta: { ...tool._meta, 'futureaide/version': version },
      })) : [];
      const endpoint = await listen(t, async (req, res) => {
        const raw = await new Response(req).text();
        if (req.method === 'GET') {
          events.push('health');
          healthRequests.push({ url: req.url, authorization: req.headers.authorization, body: raw });
          json(res, { ok: true, roster: identity, management: true,
            surface: legacyHealth ? undefined : CURRENT_SURFACE, version });
          return;
        }
        const body = JSON.parse(raw);
        events.push(body.params?.name ?? body.kind ?? body.method);
        authorizations.push(req.headers.authorization);
        if (req.url === CLI_CALLBACK_PATH && req.headers['x-futureaide-roster-id'] !== identity) {
          json(res, { ok: false, error: { code: 'report-service-foreign-roster' } }, 409);
          return;
        }
        if (deny || req.headers.authorization !== 'Bearer ' + key) {
          json(res, { jsonrpc: '2.0', id: null,
            error: { code: -32001, message: 'Denied', data: { code: 'managed-cli-auth-required' } } }, 401);
          return;
        }
        if (req.url === CLI_CALLBACK_PATH) {
          const receipt = store.submitParentMessage(dispatch.agentId, body, dispatch);
          if (onCallback) return onCallback(res, body, receipt);
          json(res, { ok: true, receipt });
          return;
        }
        if (await beforeCall?.(req, res, body)) return;
        const result = body.method === 'tools/list' ? { tools }
          : { content: [{ type: 'text', text: JSON.stringify({ endpoint: key, tool: body.params.name }) }] };
        json(res, { jsonrpc: '2.0', id: body.id, result });
      }, bindPort);
      return { ...endpoint, events, authorizations, healthRequests, entry: { port: endpoint.port, token: key, roster: identity } };
    },
  };
}

test('management skips missing, foreign and unreachable preferred files', async t => {
  const box = await fixture(t);
  const dead = await box.endpoint('closed');
  const foreign = await box.endpoint('foreign', { identity: 'foreign-roster' });
  const correct = await box.endpoint('local');
  await dead.close();
  await writeJson(path.join(box.root, MANAGED_TOKEN_FILENAME), correct.entry);
  const preferred = path.join(box.root, 'preferred.json');
  const bridge = box.bridge({ tokenFile: preferred });
  assert.equal(decode(await bridge.callTool('futureaide_status')).endpoint, 'local');
  await writeJson(preferred, foreign.entry);
  assert.equal(decode(await bridge.callTool('futureaide_status')).endpoint, 'local');
  assert.deepEqual(foreign.events, []);
  await writeJson(preferred, { ...foreign.entry, roster: box.roster });
  assert.equal(decode(await bridge.callTool('futureaide_status')).endpoint, 'local');
  assert.deepEqual(foreign.events, ['health']);
  await writeJson(preferred, dead.entry);
  assert.equal(decode(await bridge.callTool('futureaide_run', runArgs)).endpoint, 'local');
  assert.deepEqual(correct.events.filter(event => event === 'futureaide_run'), ['futureaide_run']);
});

test('the configured desktop file locates a new port while its sibling supplies the managed credential', async t => {
  const box = await fixture(t);
  const preferred = path.join(box.root, 'preferred.json');
  const configFile = path.join(path.dirname(box.root), 'config.json');
  const configDir = path.join(box.root, 'caller-files');
  await mkdir(configDir);
  const desktopFile = path.join(configDir, desktopFilename);
  const dead = await box.endpoint('closed');
  const live = await box.endpoint('managed');
  await dead.close();
  await writeJson(configFile, { workspace: box.root, antigravityCallerTokenFile: desktopFile });
  await writeJson(preferred, { ...dead.entry, roster: 'foreign-roster' });
  await writeJson(path.join(configDir, MANAGED_TOKEN_FILENAME), { ...live.entry, port: dead.port });
  await writeJson(desktopFile, { port: live.port, token: 'desktop-only' });
  const bridge = box.bridge({ configFile, tokenFile: preferred, port: dead.port });
  assert.equal(decode(await bridge.callTool('futureaide_status')).endpoint, 'managed');
  assert.deepEqual(live.events, ['health', 'futureaide_status']);

  const rotated = box.bridge({ configFile, tokenFile: preferred, port: live.port, token: 'env-old' });
  assert.equal(decode(await rotated.callTool('futureaide_status')).endpoint, 'managed');
  assert.deepEqual(live.authorizations, ['Bearer managed', 'Bearer env-old', 'Bearer managed']);
});

for (const [tool, args, retryDiscovery] of [['futureaide_status', {}, false], ['futureaide_run', runArgs, true]]) {
  test(`${tool} rotates through three credentials on the same port with legacy health`, async t => {
    const box = await fixture(t);
    const configFile = path.join(path.dirname(box.root), 'config.json');
    const configDir = path.join(box.root, 'caller-files');
    await mkdir(configDir);
    const desktopFile = path.join(configDir, desktopFilename);
    let writes = 0;
    let discoveryInterrupted = false;
    const live = await box.endpoint('roster-current', { legacyHealth: true, beforeCall(req, _res, body) {
      if (body.params?.name === 'futureaide_run') writes++;
      if (retryDiscovery && body.method === 'tools/list' && !discoveryInterrupted) {
        discoveryInterrupted = true;
        req.socket.destroy();
        return true;
      }
    } });
    await writeJson(configFile, { workspace: box.root, antigravityCallerTokenFile: desktopFile });
    await writeJson(desktopFile, { ...live.entry, token: 'desktop-only' });
    await writeJson(path.join(configDir, MANAGED_TOKEN_FILENAME), { ...live.entry, token: 'config-old' });
    await writeJson(path.join(box.root, MANAGED_TOKEN_FILENAME), live.entry);

    const bridge = box.bridge({ configFile, port: live.port, token: 'env-old' });
    const result = decode(await bridge.callTool(tool, args));
    assert.deepEqual(result, { endpoint: 'roster-current', tool });
    const discoveryTokens = ['env-old', 'config-old', 'roster-current'];
    if (retryDiscovery) discoveryTokens.push('roster-current');
    assert.deepEqual(live.events.filter(event => event !== 'health'), [...discoveryTokens.map(() => 'tools/list'), tool]);
    assert.deepEqual(live.authorizations, [...discoveryTokens, 'roster-current'].map(token => `Bearer ${token}`));
    assert.equal(writes, tool === 'futureaide_run' ? 1 : 0);
  });
}

test('a persistent bridge rereads the new port and token for ask and management', async t => {
  const box = await fixture(t);
  const old = await box.endpoint('old');
  const fresh = await box.endpoint('fresh');
  const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
  const bridge = box.bridge({ env: { FUTUREAIDE_MANAGED_CLI: '1',
    FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: tokenFile, FUTUREAIDE_REPORT_PORT: String(old.port) } });
  await writeJson(tokenFile, old.entry);
  assert.equal(decode(await bridge.callTool('futureaide_status')).endpoint, 'old');
  await old.close();
  await writeJson(tokenFile, fresh.entry);
  assert.equal(decode(await bridge.callTool('futureaide_run', runArgs)).endpoint, 'fresh');
  const ask = decode(await bridge.callTool('ask_parent', { message: 'Still connected?' }));
  const report = decode(await bridge.callTool('report_parent', { message: 'Connection restored.' }));
  assert.equal(ask.accepted, true);
  assert.equal(report.accepted, true);
  assert.deepEqual(fresh.events, ['health', 'futureaide_run', 'health', 'ask', 'health', 'report']);
  assert.deepEqual(fresh.authorizations, Array(3).fill('Bearer fresh'));
  assert.deepEqual(box.store.submissions('fixture-lead', 'fixture-task').map(row => row.id).sort(),
    [ask.submissionId, report.submissionId].sort());
  t.diagnostic('refreshed listener: ask POST=1, report POST=1, durable rows=2');
});

test('parent callbacks use local fallback when a foreign roster reuses the callback port', async t => {
  const box = await fixture(t);
  const old = await box.endpoint('stale-token');
  const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
  await writeJson(tokenFile, old.entry);
  const bridge = box.bridge({ tokenFile });
  await old.close();
  const foreign = await box.endpoint('foreign', { bindPort: old.port, identity: 'foreign-roster' });

  const ask = decode(await bridge.callTool('ask_parent', { message: 'Local question only' }));
  const report = decode(await bridge.callTool('report_parent', { message: 'Local report only' }));
  assert.equal(ask.accepted, true);
  assert.equal(report.accepted, true);
  assert.deepEqual(foreign.events, ['health', 'health']);
  assert.deepEqual(foreign.authorizations, []);
  assert.deepEqual(foreign.healthRequests, Array(2).fill({ url: healthPath, authorization: undefined, body: '' }));
  assert.deepEqual(box.store.submissions('fixture-lead', 'fixture-task').map(row => row.id).sort(),
    [ask.submissionId, report.submissionId].sort());
  t.diagnostic('foreign listener: health GETs=2, POST=0, Authorization=0, request body bytes=0, local rows=2');
});

test('parent callbacks check an explicit port even when the token file points to the current roster', async t => {
  const box = await fixture(t);
  const live = await box.endpoint('current-token');
  const foreign = await box.endpoint('foreign', { identity: 'foreign-roster' });
  const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
  await writeJson(tokenFile, live.entry);
  const bridge = box.bridge({ tokenFile, port: foreign.port });

  assert.equal(decode(await bridge.callTool('report_parent', { message: 'Local report only' })).accepted, true);
  assert.deepEqual(live.events, []);
  assert.deepEqual(foreign.events, ['health']);
  assert.deepEqual(foreign.healthRequests, [{ url: healthPath, authorization: undefined, body: '' }]);
});

test('verified callbacks reconcile a truncated ask receipt and never replay an uncertain report', async t => {
  const box = await fixture(t);
  const live = await box.endpoint('current-token', { legacyHealth: true, onCallback(res, body) {
    if (body.kind === 'ask') {
      res.writeHead(200).flushHeaders();
      res.socket.end();
    } else res.destroy();
  } });
  const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
  await writeJson(tokenFile, live.entry);
  const bridge = box.bridge({ tokenFile });

  const ask = decode(await bridge.callTool('ask_parent', { message: 'A question with a truncated receipt' }));
  const report = decode(await bridge.callTool('report_parent', { message: 'A report with no receipt' }));
  assert.equal(ask.accepted, true);
  assert.equal(report.error.code, 'write-outcome-unknown');
  assert.deepEqual(live.events, ['health', 'ask', 'health', 'report']);
  const rows = box.store.submissions('fixture-lead', 'fixture-task');
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.kind === 'ask').id, ask.submissionId);
  assert.equal(rows.filter(row => row.kind === 'report').length, 1);
  t.diagnostic('interrupted receipts: ask recovered from 1 row, report uncertain with 1 row, POST per kind=1');
});

for (const [tool, args] of [['futureaide_run', runArgs], ['futureaide_wait', { timeout_seconds: 0 }]]) {
  test(`a disconnected ${tool} stays uncertain after a replacement endpoint publishes files`, async t => {
    const box = await fixture(t);
    const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
    const fresh = await box.endpoint('fresh');
    const old = await box.endpoint('old', { async beforeCall(req) {
      await writeJson(tokenFile, fresh.entry);
      req.socket.destroy();
      return true;
    } });
    await writeJson(tokenFile, old.entry);
    const bridge = box.bridge({ tokenFile });
    const { error } = decode(await bridge.callTool(tool, args));
    assert.equal(error.code, 'write-outcome-unknown');
    assert.match(error.message, /futureaide_list/);
    assert.deepEqual(old.events, ['health', tool]);
    assert.deepEqual(fresh.events, []);
    assert.equal(decode(await bridge.callTool('futureaide_status')).endpoint, 'fresh');
  });
}

test('a pre-dispatch credential refusal rechecks the replacement listener before forwarding run', async t => {
  const box = await fixture(t);
  const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
  const fresh = await box.endpoint('fresh');
  const old = await box.endpoint('old', { async beforeCall(_req, res) {
    await writeJson(tokenFile, fresh.entry);
    json(res, { jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'Denied', data: { code: 'managed-cli-auth-required' } } }, 401);
    return true;
  } });
  await writeJson(tokenFile, old.entry);
  const bridge = box.bridge({ tokenFile });
  assert.equal(decode(await bridge.callTool('futureaide_run', runArgs)).endpoint, 'fresh');
  assert.deepEqual(old.events, ['health', 'futureaide_run']);
  assert.deepEqual(fresh.events, ['health', 'futureaide_run']);
});

test('loopback failures identify a closed listener, foreign roster, and denied credential', async t => {
  const box = await fixture(t);
  const dead = await box.endpoint('closed');
  const foreign = await box.endpoint('foreign', { identity: 'foreign-roster' });
  const denied = await box.endpoint('denied', { deny: true });
  await dead.close();
  const tokenFile = path.join(box.root, MANAGED_TOKEN_FILENAME);
  const bridge = box.bridge({ tokenFile });
  for (const [entry, code, guidance] of [
    [dead.entry, 'report-service-connect-failed', /Start this roster/],
    [{ ...foreign.entry, roster: box.roster }, 'report-service-foreign-roster', /Restore the token files/],
    [denied.entry, 'managed-cli-token-rejected', /current managed CLI token/],
  ]) {
    await writeJson(tokenFile, entry);
    const { error } = decode(await bridge.callTool('futureaide_status'));
    assert.equal(error.code, code);
    assert.match(error.message, guidance);
  }
});

test('F report caller token paths isolate a different test roster from inherited files', async t => {
  const box = await fixture(t);
  const inheritedRoot = path.join(box.root, 'inherited');
  const runtimeDir = path.join(box.root, 'listener');
  await mkdir(inheritedRoot);
  const alias = path.join(box.root, 'inherited-alias');
  await symlink(inheritedRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const inherited = {
    FUTUREAIDE_ROSTER_PATH: path.join(inheritedRoot, 'roster.sqlite'),
    FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE: path.join(inheritedRoot, desktopFilename),
    FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: path.join(inheritedRoot, MANAGED_TOKEN_FILENAME),
  };
  const previous = Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]]));
  const sentinels = Object.values(inherited).slice(1);
  for (const file of sentinels) await writeFile(file, 'inherited sentinel');
  Object.assign(process.env, inherited);
  let service;
  try {
    const paths = reportCallerTokenPaths({ store: box.store, runtimeDir });
    assert.deepEqual(paths, { desktop: path.join(runtimeDir, desktopFilename),
      managed: path.join(runtimeDir, MANAGED_TOKEN_FILENAME) });
    assert.deepEqual(reportCallerTokenPaths({ store: box.store, runtimeDir,
      antigravityCallerTokenFile: path.join(alias, desktopFilename),
      managedCliTokenFile: path.join(alias, MANAGED_TOKEN_FILENAME),
    }), paths);
    service = await startReportService({ store: box.store, runtimeDir, port: 0 });
    const managed = JSON.parse(await readFile(paths.managed, 'utf8'));
    assert.equal(managed.roster, box.roster);
    assert.equal(managed.port, service.port);
    await service.close();
    const explicit = {
      antigravityCallerTokenFile: path.join(runtimeDir, 'explicit-desktop.json'),
      managedCliTokenFile: path.join(runtimeDir, 'explicit-managed.json'),
    };
    const configFile = path.join(box.root, 'config.json');
    await writeJson(configFile, { antigravityCallerTokenFile: explicit.antigravityCallerTokenFile });
    const loaded = await loadConfig(configFile);
    service = await startReportService({ store: box.store, runtimeDir, port: 0,
      antigravityCallerTokenFile: loaded.antigravityCallerTokenFile, managedCliTokenFile: explicit.managedCliTokenFile });
    assert.equal(JSON.parse(await readFile(explicit.antigravityCallerTokenFile, 'utf8')).port, service.port);
    assert.equal(JSON.parse(await readFile(explicit.managedCliTokenFile, 'utf8')).roster, box.roster);
    assert.deepEqual(reportCallerTokenPaths({ store: { location: ':memory:' } }),
      { desktop: undefined, managed: undefined });
    for (const file of sentinels) assert.equal(await readFile(file, 'utf8'), 'inherited sentinel');
  } finally {
    await service?.close();
    await unlink(alias);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
