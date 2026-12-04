import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  buildCliProxyEnv,
  checkProxyReachable,
  normalizeProxySpec,
  publicRouteSummary,
  readFaswitchRoute,
  resolveCliRoute,
} from '../src/cli-proxy.mjs';
import { probeAgyCli } from '../src/agy-cli-runner.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { discoverClaudeModels, probeClaudeCli, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { probeCodexCli } from '../src/codex-cli-runner.mjs';
import { loadConfig } from '../src/config.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

async function startTcpServer() {
  const server = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    port,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function getClosedPort() {
  const temp = await startTcpServer();
  const { port } = temp;
  await temp.close();
  return port;
}

async function makeFaswitchFixture(root, {
  profileId = '1b37fed7-2a5d-4b5a-976b-8571bbcde341',
  profileName = 'xiayuip-win',
  codexHome = path.join(root, 'codex-home'),
  accountProfileId = profileId,
  activationState = 'active',
  activationProfileId = profileId,
  port,
  node = 'fa:clash-verge-rev:b5ded46ce7:XiaYuip-Windows',
} = {}) {
  await mkdir(path.join(root, 'state'), { recursive: true });
  await mkdir(path.join(root, 'runtime'), { recursive: true });
  await writeFile(path.join(root, 'state', 'current-profile.json'), JSON.stringify({
    schema_version: 2,
    active: { profile_id: profileId, name: profileName },
    roots: { home: codexHome },
  }));
  await writeFile(path.join(root, 'state', 'current-accounts.json'), JSON.stringify({
    schema_version: 1,
    codex: { profile_id: accountProfileId },
  }));
  await writeFile(path.join(root, 'runtime', 'proxy-activation.json'), JSON.stringify({
    schema_version: 2,
    state: activationState,
    profile_id: activationProfileId,
    port,
    node,
    pid: process.pid,
  }));
}

test('normalizeProxySpec accepts ports, URLs, direct, and route objects and rejects invalid inputs', () => {
  assert.deepEqual(normalizeProxySpec(17913), { mode: 'proxy', proxyUrl: 'http://127.0.0.1:17913', port: 17913 });
  assert.deepEqual(normalizeProxySpec('17913'), { mode: 'proxy', proxyUrl: 'http://127.0.0.1:17913', port: 17913 });
  assert.deepEqual(normalizeProxySpec('socks5://127.0.0.1:7897'), { mode: 'proxy', proxyUrl: 'socks5://127.0.0.1:7897', port: 7897 });
  assert.deepEqual(normalizeProxySpec('direct'), { mode: 'direct', proxyUrl: null, port: null });
  assert.deepEqual(normalizeProxySpec({ port: 17913 }), { mode: 'proxy', proxyUrl: 'http://127.0.0.1:17913', port: 17913 });
  assert.deepEqual(normalizeProxySpec({ mode: 'direct' }), { mode: 'direct', proxyUrl: null, port: null });
  assert.equal(normalizeProxySpec(''), undefined);

  assert.throws(() => normalizeProxySpec(0), /Invalid proxy port/);
  assert.throws(() => normalizeProxySpec(70000), /Invalid proxy port/);
  assert.throws(() => normalizeProxySpec('ftp://127.0.0.1:8080'), /Unsupported proxy protocol/);
  assert.throws(() => normalizeProxySpec('not-a-url'), /Invalid proxy URL/);
});

test('resolveCliRoute follows FAswitch 3.2 active profile & port and fails closed on mismatch or inactive proxy', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-cli-proxy-'));
  const proxy = await startTcpServer();
  try {
    await makeFaswitchFixture(dir, { port: proxy.port });
    const route = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir },
      env: {},
    });
    assert.equal(route.ok, true);
    assert.equal(route.source, 'faswitch');
    assert.equal(route.mode, 'proxy');
    assert.equal(route.profileName, 'xiayuip-win');
    assert.equal(route.port, proxy.port);
    assert.equal(route.proxyUrl, `http://127.0.0.1:${proxy.port}`);
    assert.equal(route.node, 'fa:clash-verge-rev:b5ded46ce7:XiaYuip-Windows');
    assert.equal(publicRouteSummary(route).profile, 'xiayuip-win');

    // Profile mismatch between current-profile.json and proxy-activation.json -> fail closed
    await makeFaswitchFixture(dir, { port: proxy.port, activationProfileId: 'other-profile-id' });
    const mismatch = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir },
      env: {},
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'faswitch-profile-mismatch');

    // Proxy inactive -> fail closed
    await makeFaswitchFixture(dir, { port: proxy.port, activationState: 'inactive' });
    const inactive = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir },
      env: {},
    });
    assert.equal(inactive.ok, false);
    assert.equal(inactive.code, 'faswitch-proxy-inactive');

    // Closed port -> fail closed
    const closedPort = await getClosedPort();
    await makeFaswitchFixture(dir, { port: closedPort });
    const unreachable = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir },
      env: {},
    });
    assert.equal(unreachable.ok, false);
    assert.equal(unreachable.code, 'proxy-unavailable');
    assert.equal(unreachable.port, closedPort);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveCliRoute honors manual port/URL/direct overrides ahead of FAswitch and verifies TCP reachability', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-cli-manual-'));
  const manualProxy = await startTcpServer();
  const closedPort = await getClosedPort();
  try {
    // Even if FAswitch is broken/inactive, explicit manual binding overrides it.
    await makeFaswitchFixture(dir, { port: closedPort, activationState: 'inactive' });

    const viaConfig = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir, cliRoutes: { 'codex-cli': manualProxy.port } },
      env: {},
    });
    assert.equal(viaConfig.ok, true);
    assert.equal(viaConfig.source, 'manual');
    assert.equal(viaConfig.port, manualProxy.port);
    assert.equal(viaConfig.proxyUrl, `http://127.0.0.1:${manualProxy.port}`);

    // Env overrides config.cliRoutes
    const viaEnv = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir, cliRoutes: { 'codex-cli': closedPort } },
      env: { FUTUREAIDE_CODEX_CLI_PROXY: String(manualProxy.port) },
    });
    assert.equal(viaEnv.ok, true);
    assert.equal(viaEnv.source, 'manual');
    assert.equal(viaEnv.port, manualProxy.port);

    // Explicit direct skips TCP probe and disables proxy injection
    const viaDirect = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir, codexCliProxy: 'direct' },
      env: {},
    });
    assert.equal(viaDirect.ok, true);
    assert.equal(viaDirect.source, 'manual');
    assert.equal(viaDirect.mode, 'direct');
    assert.equal(viaDirect.proxyUrl, null);

    // Manual override pointing at closed port still fails closed
    const badManual = await resolveCliRoute({
      target: 'codex-cli',
      config: { faswitchHome: dir, codexCliProxyPort: closedPort },
      env: {},
    });
    assert.equal(badManual.ok, false);
    assert.equal(badManual.code, 'proxy-unavailable');
    assert.equal(badManual.source, 'manual');
  } finally {
    await manualProxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCliProxyEnv replaces stale parent proxy vars and preserves loopback NO_PROXY', () => {
  const base = {
    PATH: 'C:\\Windows\\System32',
    HTTP_PROXY: 'http://127.0.0.1:7901',
    https_proxy: 'http://127.0.0.1:7901',
    ALL_PROXY: 'socks5://127.0.0.1:7901',
    NO_PROXY: 'corp.local',
  };

  const proxied = buildCliProxyEnv(
    base,
    { mode: 'proxy', proxyUrl: 'http://127.0.0.1:17913', codexHome: path.resolve('fixture-codex-home') },
  );
  assert.equal(proxied.HTTP_PROXY, 'http://127.0.0.1:17913');
  assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:17913');
  assert.equal(proxied.ALL_PROXY, 'http://127.0.0.1:17913');
  assert.equal(proxied.http_proxy, 'http://127.0.0.1:17913');
  assert.equal(proxied.https_proxy, 'http://127.0.0.1:17913');
  assert.equal(proxied.all_proxy, 'http://127.0.0.1:17913');
  assert.match(proxied.NO_PROXY, /127\.0\.0\.1/);
  assert.match(proxied.NO_PROXY, /localhost/);
  assert.match(proxied.NO_PROXY, /corp\.local/);
  assert.equal(proxied.CODEX_HOME, path.resolve('fixture-codex-home'));

  const direct = buildCliProxyEnv(base, { mode: 'direct', proxyUrl: null });
  assert.equal(direct.HTTP_PROXY, undefined);
  assert.equal(direct.https_proxy, undefined);
  assert.equal(direct.ALL_PROXY, undefined);
});

test('loadConfig validates and inherits cliRoutes, faswitchHome, and codexCliProxyPort', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-cli-cfg-'));
  const cfgPath = path.join(dir, 'config.json');
  try {
    await writeFile(cfgPath, JSON.stringify({
      faswitchHome: dir,
      codexCliProxyPort: 17913,
      cliRoutes: { 'codex-cli': 'http://127.0.0.1:17913', antigravity: 'direct' },
    }));
    const loaded = await loadConfig(cfgPath);
    assert.equal(loaded.faswitchHome, dir);
    assert.equal(loaded.codexCliProxyPort, 17913);
    assert.deepEqual(loaded.cliRoutes, { 'codex-cli': 'http://127.0.0.1:17913', antigravity: 'direct' });

    await writeFile(cfgPath, JSON.stringify({ cliRoutes: { 'codex-cli': 'ftp://bad:21' } }));
    await assert.rejects(() => loadConfig(cfgPath), /Unsupported proxy protocol/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('checkProxyReachable detects listening vs closed loopback ports', async () => {
  const server = await startTcpServer();
  const closedPort = await getClosedPort();
  try {
    const ok = await checkProxyReachable(`http://127.0.0.1:${server.port}`);
    assert.equal(ok.ok, true);
    assert.equal(ok.port, server.port);
    const bad = await checkProxyReachable(`http://127.0.0.1:${closedPort}`, { timeoutMs: 300 });
    assert.equal(bad.ok, false);
  } finally {
    await server.close();
  }
});

test('readFaswitchRoute returns present:false when FAswitch directory does not exist', async () => {
  const missing = path.join(tmpdir(), `no-faswitch-${Date.now()}`);
  const result = await readFaswitchRoute({ faswitchHome: missing, env: {} });
  assert.equal(result.present, false);
});

test('Antigravity CLI binds port 7901 and checks it in status for all backends', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-agy-proxy-'));
  const configFile = path.join(dir, 'config.json');
  await writeFile(configFile, JSON.stringify({ cliRoutes: { 'codex-cli': 'direct', 'claude-cli': 'direct' } }));
  const seen = [];
  const service = createScopedAgents({ workspace: dir, stateDirectory: dir, configFile, faswitchHome: dir,
    cliRoutes: { 'codex-cli': 'direct', 'claude-cli': 'direct' },
  }, {
    checkCliProxy: async url => { seen.push(url); return { ok: true }; },
  });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  const bound = await service.manageCliProxy({ action: 'bind', target: 'agy-cli', proxy: 7901 });
  assert.equal(bound.ok, true);
  const all = await service.manageCliProxy({ target: 'all' });
  assert.equal(all.ok, true);
  assert.deepEqual(all.routes.map(item => [item.target, item.port]), [
    ['codex-cli', null], ['claude-cli', null], ['agy-cli', 7901],
  ]);
  assert.deepEqual(seen, ['http://127.0.0.1:7901', 'http://127.0.0.1:7901']);
});

function createFakeCatalogChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  let buf = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', chunk => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type !== 'control_request') continue;
      const subtype = msg.request?.subtype;
      const response = subtype === 'list_models'
        ? { models: [{ resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] }] }
        : subtype === 'get_settings'
          ? { applied: { model: 'claude-sonnet-4-6', effort: 'high' } }
          : {};
      child.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { request_id: msg.request_id, subtype: 'success', response },
      }) + '\n');
    }
  });
  return child;
}

test('createClaudeCliBackend forwards config, cliPath and resolveRoute into probeClaudeCli, discoverClaudeModels and startClaudeTurn', async () => {
  const probeArgs = [];
  const modelArgs = [];
  const startArgs = [];
  const fakeFaswitch = path.resolve('fixture-faswitch');
  const fakeWorkspace = path.resolve('fixture-repo');
  const fakeState = path.resolve('fixture-state');
  const fakeCliPath = path.resolve('fixture-claude.exe');
  const resolvedRoute = {
    ok: true,
    source: 'faswitch',
    mode: 'proxy',
    proxyUrl: 'http://user:secret@127.0.0.1:17900',
    port: 17900,
    profileName: 'claude-team',
  };
  const fakeConfig = { faswitchHome: fakeFaswitch, claudeCliPath: fakeCliPath, requireProxy: true };
  const fakeResolveRoute = async () => resolvedRoute;
  const record = {
    agentId: 'agent-1', ownerId: 'owner-1', name: 'helper', sessionId: 'sess-1',
    workspace: fakeWorkspace, target: 'claude-cli', created: false, task: { taskId: 'task-1' },
  };
  let savedState;
  const runner = {
    async probeClaudeCli(...args) {
      probeArgs.push(args);
      return { cli: fakeCliPath, auth: { loggedIn: true }, route: resolvedRoute };
    },
    async discoverClaudeModels(options) {
      modelArgs.push(options);
      return { default: { provider: 'claude-cli', model: 'claude-sonnet-4-6' }, routableProviders: ['claude-cli'], groups: [] };
    },
    async readClaudeTurn() {
      throw Object.assign(new Error('missing'), { code: 'claude-turn-not-found' });
    },
    async startClaudeTurn(input, deps) {
      startArgs.push([input, deps]);
      return { accepted: true };
    },
  };

  const backend = createClaudeCliBackend(record, {
    config: fakeConfig,
    resolveRoute: fakeResolveRoute,
    runner,
    requestDirectory: () => fakeState,
    readNativeState: () => savedState,
    writeNativeState: value => { savedState = structuredClone(value); return true; },
    readParentSubmissions: async () => ({ questions: [], reports: [] }),
    claudeReportConfig: () => ({ mcpServers: { futureaide: { command: process.execPath, args: ['bridge.mjs'] } } }),
  });
  const probed = await backend.probe();
  assert.deepEqual(probed.route, {
    source: 'faswitch',
    mode: 'proxy',
    profile: 'claude-team',
    port: 17900,
    proxy: 'http://127.0.0.1:17900',
  });
  await backend.models();
  await backend.deliver({ requestId: 'req-route-1', message: 'Check route forwarding' });

  assert.equal(probeArgs.length, 1);
  assert.deepEqual(probeArgs[0], [{ cliPath: fakeCliPath, config: fakeConfig, resolveRoute: fakeResolveRoute }]);
  assert.equal(modelArgs.length, 1);
  assert.deepEqual(modelArgs[0], {
    cli: fakeCliPath,
    workspace: fakeWorkspace,
    route: resolvedRoute,
    config: fakeConfig,
    resolveRoute: fakeResolveRoute,
  });
  assert.equal(startArgs.length, 1);
  assert.deepEqual(startArgs[0][1], { resolveRoute: fakeResolveRoute, route: resolvedRoute });

  // Backward compatibility: no config/resolveRoute -> probeClaudeCli() called with 0 args,
  // probe() omits route when absent, models() passes only cli/workspace, and startClaudeTurn gets undefined deps.
  const bareProbeArgs = [];
  const bareModelArgs = [];
  const bareStartArgs = [];
  let bareSaved;
  const bareBackend = createClaudeCliBackend(record, {
    requestDirectory: () => fakeState,
    readNativeState: () => bareSaved,
    writeNativeState: value => { bareSaved = structuredClone(value); return true; },
    readParentSubmissions: async () => ({ questions: [], reports: [] }),
    claudeReportConfig: () => ({ mcpServers: { futureaide: { command: process.execPath, args: ['bridge.mjs'] } } }),
    runner: {
      async probeClaudeCli(...args) { bareProbeArgs.push(args); return { cli: 'claude.exe', auth: { loggedIn: true } }; },
      async discoverClaudeModels(options) { bareModelArgs.push(options); return { groups: [] }; },
      async readClaudeTurn() { throw Object.assign(new Error('missing'), { code: 'claude-turn-not-found' }); },
      async startClaudeTurn(...args) { bareStartArgs.push(args); return { accepted: true }; },
    },
  });
  const bareProbed = await bareBackend.probe();
  assert.equal(Object.hasOwn(bareProbed, 'route'), false);
  await bareBackend.models();
  await bareBackend.deliver({ requestId: 'req-bare-1', message: 'Bare dispatch' });
  assert.deepEqual(bareProbeArgs, [[]]);
  assert.deepEqual(bareModelArgs, [{ cli: 'claude.exe', workspace: fakeWorkspace }]);
  assert.equal(bareStartArgs[0][1], undefined);
});

test('createClaudeCliBackend clears failed preflight promises so subsequent probe and models calls recover', async () => {
  const fakeWorkspace = path.resolve('fixture-recover-repo');
  const record = {
    agentId: 'agent-recover', ownerId: 'owner-1', name: 'helper', sessionId: 'sess-recover',
    workspace: fakeWorkspace, target: 'claude-cli', created: false,
  };
  const healthyRoute = {
    ok: true,
    source: 'manual',
    mode: 'proxy',
    proxyUrl: 'http://acct:pw@127.0.0.1:17902',
    port: 17902,
    proxyReachable: true,
  };
  let attempt = 0;
  let discoverCalls = 0;
  const backend = createClaudeCliBackend(record, {
    config: { requireProxy: true },
    runner: {
      async probeClaudeCli() {
        attempt += 1;
        if (attempt === 1) {
          throw Object.assign(new Error('Proxy down'), {
            code: 'proxy-unavailable',
            route: { ok: false, source: 'manual', mode: 'proxy', proxyUrl: 'http://acct:pw@127.0.0.1:17902', port: 17902 },
          });
        }
        if (attempt === 2) return { cli: '', auth: { loggedIn: true } };
        if (attempt === 3) return { cli: 'claude.exe', auth: { loggedIn: false } };
        return { cli: 'claude.exe', auth: { loggedIn: true }, route: healthyRoute };
      },
      async discoverClaudeModels() {
        discoverCalls += 1;
        return {
          default: { provider: 'claude-cli', model: 'claude-sonnet-4-6' },
          routableProviders: ['claude-cli'],
          groups: [{ id: 'claude-cli', models: [{ id: 'claude-sonnet-4-6' }] }],
        };
      },
    },
  });

  await assert.rejects(
    () => backend.probe(),
    err => err.code === 'proxy-unavailable' && err.route?.proxy === 'http://127.0.0.1:17902',
  );
  await assert.rejects(() => backend.models(), err => err.code === 'claude-cli-not-found');
  await assert.rejects(() => backend.probe(), err => err.code === 'claude-cli-auth-required');

  const recoveredProbe = await backend.probe();
  assert.deepEqual(recoveredProbe.route, {
    source: 'manual',
    mode: 'proxy',
    port: 17902,
    proxy: 'http://127.0.0.1:17902',
    proxyReachable: true,
  });
  const recoveredModels = await backend.models();
  assert.equal(recoveredModels.default.model, 'claude-sonnet-4-6');
  assert.equal(attempt, 4, 'recovered preflight promise is cached once healthy');
  assert.equal(discoverCalls, 1);
});

test('discoverClaudeModels injects resolved proxy env and fails closed when proxy is unreachable', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-claude-models-'));
  const proxy = await startTcpServer();
  const closedPort = await getClosedPort();
  const syntheticPath = path.resolve('fixture-system-bin');
  try {
    await makeFaswitchFixture(dir, { port: proxy.port });
    await writeFile(path.join(dir, 'state', 'current-accounts.json'), JSON.stringify({
      schema_version: 1,
      claude: { profile_id: '1b37fed7-2a5d-4b5a-976b-8571bbcde341' },
      codex: { profile_id: '1b37fed7-2a5d-4b5a-976b-8571bbcde341' },
    }));

    const spawnCalls = [];
    const catalog = await discoverClaudeModels({
      cli: 'claude.exe',
      workspace: dir,
      config: { faswitchHome: dir, requireProxy: true },
      env: {
        PATH: syntheticPath,
        HTTP_PROXY: 'http://127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'http://127.0.0.1:7897',
      },
      spawn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return createFakeCatalogChild();
      },
    });
    assert.equal(catalog.default.model, 'claude-sonnet-4-6');
    assert.equal(spawnCalls.length, 1);
    const childEnv = spawnCalls[0].opts.env;
    assert.equal(childEnv.HTTP_PROXY, `http://127.0.0.1:${proxy.port}`);
    assert.equal(childEnv.HTTPS_PROXY, `http://127.0.0.1:${proxy.port}`);
    assert.equal(childEnv.ALL_PROXY, `http://127.0.0.1:${proxy.port}`);
    assert.equal(childEnv.https_proxy, `http://127.0.0.1:${proxy.port}`);
    assert.match(childEnv.NO_PROXY, /127\.0\.0\.1/);

    // Explicit rejected proxy route (even with a listening port) must fail closed without spawning
    let spawnedOnRejected = 0;
    await assert.rejects(
      () => discoverClaudeModels({
        cli: 'claude.exe',
        workspace: dir,
        route: {
          ok: false,
          mode: 'proxy',
          proxyUrl: `http://127.0.0.1:${proxy.port}`,
          port: proxy.port,
          code: 'faswitch-profile-mismatch',
          error: 'Profile mismatch',
        },
        spawn: () => { spawnedOnRejected += 1; return createFakeCatalogChild(); },
      }),
      err => err.code === 'faswitch-profile-mismatch',
    );
    assert.equal(spawnedOnRejected, 0);

    // route: null falls through to config route resolution instead of skipping it
    const nullRouteCalls = [];
    await discoverClaudeModels({
      cli: 'claude.exe',
      workspace: dir,
      route: null,
      config: { faswitchHome: dir, requireProxy: true },
      env: { PATH: syntheticPath, HTTP_PROXY: 'http://127.0.0.1:7897' },
      spawn: (cmd, args, opts) => {
        nullRouteCalls.push({ cmd, args, opts });
        return createFakeCatalogChild();
      },
    });
    assert.equal(nullRouteCalls.length, 1);
    assert.equal(nullRouteCalls[0].opts.env.HTTP_PROXY, `http://127.0.0.1:${proxy.port}`);

    // Explicit unreachable proxy route must fail closed before spawning any process
    let spawnedOnDead = 0;
    await assert.rejects(
      () => discoverClaudeModels({
        cli: 'claude.exe',
        workspace: dir,
        route: { ok: true, mode: 'proxy', proxyUrl: `http://127.0.0.1:${closedPort}`, port: closedPort },
        spawn: () => { spawnedOnDead += 1; return createFakeCatalogChild(); },
      }),
      err => err.code === 'proxy-unavailable',
    );
    assert.equal(spawnedOnDead, 0);

    // Backward compatibility: calling with only { cli, workspace } does not require proxy resolution
    const bareCalls = [];
    const bareCatalog = await discoverClaudeModels({
      cli: 'claude.exe',
      workspace: dir,
      env: { PATH: syntheticPath },
      spawn: (cmd, args, opts) => {
        bareCalls.push({ cmd, args, opts });
        return createFakeCatalogChild();
      },
    });
    assert.equal(bareCatalog.default.model, 'claude-sonnet-4-6');
    assert.equal(bareCalls.length, 1);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeClaudeCli, startClaudeTurn, probeAgyCli and probeCodexCli enforce requireProxy fail-closed on direct calls', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-require-proxy-'));
  const missingFaswitch = path.join(dir, 'absent-faswitch');
  const strictConfig = { faswitchHome: missingFaswitch, requireProxy: true };
  const sessionUuid = '11111111-2222-4333-8444-555555555555';
  let cliSpawned = 0;
  try {
    await assert.rejects(
      () => probeClaudeCli({
        config: strictConfig,
        env: {},
        findCli: async () => { cliSpawned += 1; return 'claude.exe'; },
        exec: async () => { cliSpawned += 1; return { stdout: '' }; },
      }),
      err => err.code === 'proxy-required',
    );

    await assert.rejects(
      () => startClaudeTurn({
        directory: path.join(dir, 'turn-1'),
        cli: 'claude.exe',
        workspace: dir,
        sessionId: sessionUuid,
        message: 'Must fail closed when proxy required',
        config: strictConfig,
      }, {
        env: {},
        spawnWorker: () => { cliSpawned += 1; return { pid: 999999 }; },
      }),
      err => err.code === 'proxy-required' && err.terminal === true && err.notSent === true,
    );

    const agyProbe = await probeAgyCli({
      config: strictConfig,
      env: {},
      findCli: async () => { cliSpawned += 1; return 'agy.exe'; },
      exec: async () => { cliSpawned += 1; return { stdout: '1.0.0' }; },
    });
    assert.equal(agyProbe.ok, false);
    assert.equal(agyProbe.code, 'proxy-required');

    const codexProbe = await probeCodexCli({
      config: strictConfig,
      env: {},
      findCli: async () => { cliSpawned += 1; return 'codex.exe'; },
      exec: async () => { cliSpawned += 1; return { stdout: '1.0.0' }; },
    });
    assert.equal(codexProbe.ok, false);
    assert.equal(codexProbe.code, 'proxy-required');
    assert.equal(cliSpawned, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
