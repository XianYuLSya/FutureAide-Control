import http from 'node:http';
import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { diagnoseTarget, resolveBackend, TARGETS } from '../src/agent-backend.mjs';
import { createDesktopCleanup } from '../src/cleanup-desktop.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import {
  buildCodexCliArgs,
  probeCodexCli,
  readCodexCliModels,
  readCodexTurn,
  resolveCodexHome,
} from '../src/codex-cli-runner.mjs';

const FRESH_REPLY = 'Fresh reply: ok [--proxy-pass="fixture secret"] [-U"fixture user":fixture-pass] [12:30] Build finished.';
const SAFE_FRESH_REPLY = 'Fresh reply: ok [--proxy-pass=[redacted]] [-U[redacted]] [12:30] Build finished.';

async function startTcpServer() {
  const server = http.createServer();
  server.on('connect', (request, socket, head) => {
    const port = /^127\.0\.0\.1:(\d+)$/.exec(request.url)?.[1];
    if (!port) { socket.destroy(); return; }
    const upstream = net.connect(Number(port), '127.0.0.1');
    socket.once('close', () => upstream.destroy());
    upstream.once('error', () => socket.destroy());
    upstream.once('close', () => socket.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
  });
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

async function createFakeCodexScript(dir) {
  const scriptPath = path.join(dir, 'fake-codex.mjs');
  const script = `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.171.0-fake');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.FAKE_CODEX_LOGGED_OUT === '1') {
    console.log('Not logged in');
    process.exit(1);
  }
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (args[0] === 'exec') {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  const recordFile = process.env.FAKE_CODEX_RECORD_FILE;
  if (recordFile) {
    writeFileSync(recordFile, JSON.stringify({
      args,
      cwd: process.cwd(),
      stdin,
      httpProxy: process.env.HTTP_PROXY ?? null,
      httpsProxy: process.env.HTTPS_PROXY ?? null,
      codexHome: process.env.CODEX_HOME ?? null,
    }, null, 2));
  }
  const isResume = args[1] === 'resume';
  const threadId = isResume ? args[args.length - 2] : 'thread-fake-001';
  console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
  console.log(JSON.stringify({ type: 'turn.started' }));
  if (stdin.includes('HANG_FOREVER')) {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  const reply = isResume ? 'Resumed reply: ' + stdin.trim().slice(-40) : ${JSON.stringify(FRESH_REPLY)};
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: reply },
  }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
  process.exit(0);
}
console.error('Unknown args: ' + args.join(' '));
process.exit(2);
`;
  await writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

async function waitFor(fn, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for condition.');
}

async function assertCachedFailureProjections(requestDirectory) {
  const taskId = 'legacy-task';
  const failedId = 'legacy-failed';
  const missingId = 'legacy-missing';
  const reminderId = 'reminder';
  const code = 'codex-cli-exit-nonzero';
  const userInfo = 'fixture-user:fixture%20secret';
  const proxy = `http://${userInfo}@proxy.example:8080`;
  const message = `Proxy handshake failed using ${proxy}`;
  const safeMessage = 'Proxy handshake failed using http://proxy.example:8080';
  const cached = { code, source: 'model', message };
  const failed = { taskId, status: 'accepted', terminal: { failure: cached, lastActivity: message } };
  const reminderMessage = { role: 'assistant', text: 'Reminder received.' };
  const requests = { [failedId]: failed, [missingId]: failed, [reminderId]: { taskId, status: 'accepted' } };
  let active;
  const reads = [];
  const backend = createCodexCliBackend({ sessionId: 'legacy-session', task: {
    taskId, dispatches: [{ requestId: reminderId, reminder: true }],
  } }, {
    requestDirectory: () => requestDirectory,
    readNativeState: () => structuredClone({ requests, active }),
    readParentSubmissions: async () => ({}),
    runner: { readCodexTurn: async directory => {
      reads.push(path.basename(directory));
      return readCodexTurn(directory);
    } },
  });
  const writeTurn = async (id, snapshot, route) => {
    const dir = path.join(requestDirectory, 'codex-cli', 'turns', id);
    await mkdir(dir, { recursive: true });
    await Promise.all([
      writeFile(path.join(dir, 'turn.json'), JSON.stringify({ requestId: snapshot.requestId, route })),
      writeFile(path.join(dir, 'state.json'), JSON.stringify(snapshot)),
    ]);
  };
  const native = { requestId: failedId, state: 'failed', error: { code, message }, lastActivity: message };
  const route = { mode: 'proxy', proxyUrl: proxy };
  await writeTurn(failedId, native, route);
  await writeTurn(reminderId, { requestId: reminderId, state: 'ended', messages: [reminderMessage] });

  const assertObserve = async (id, detail, reply) => {
    const view = await backend.observe();
    assert.deepEqual(view.turnFailure, { requestId: id, ...detail });
    assert.deepEqual(view.tree.rootSummary, { ready: true, state: 'failed', ...reply });
  };
  const codeOnly = { code, source: 'model' };
  await assertObserve(missingId, codeOnly);
  reads.length = 0;
  assert.deepEqual(await backend.history({ requestId: missingId }), {
    messages: [reminderMessage], hasMore: false, failure: codeOnly,
  });
  assert.deepEqual(reads, [reminderId, missingId, failedId]);

  reads.length = 0;
  const safeFailure = { ...codeOnly, message: safeMessage };
  assert.deepEqual(await backend.history({ requestId: failedId, maxMessages: 1 }), {
    messages: [reminderMessage], hasMore: true, failure: safeFailure,
  });
  assert.deepEqual(reads, [reminderId, failedId]);
  assert.deepEqual(await backend.history(), { messages: [reminderMessage], hasMore: false });

  delete requests[missingId];
  await assertObserve(failedId, { ...safeFailure, lastActivity: safeMessage }, { reply: safeMessage });
  for (const mismatch of [
    { ...native, requestId: 'different-request' },
    { ...native, error: { ...native.error, code: 'different-error' } },
  ]) {
    await writeTurn(failedId, mismatch, route);
    await assertObserve(failedId, codeOnly);
    assert.deepEqual((await backend.history({ requestId: failedId })).failure, codeOnly);
  }

  const stateFile = path.join(requestDirectory, 'codex-cli', 'turns', failedId, 'state.json');
  await writeFile(stateFile, '{"requestId":');
  await assertObserve(failedId, codeOnly);
  reads.length = 0;
  assert.deepEqual(await backend.history({ requestId: failedId }), {
    messages: [reminderMessage], hasMore: false, failure: codeOnly,
  });
  assert.deepEqual(reads, [reminderId, failedId]);
  reads.length = 0;
  assert.deepEqual(await backend.history({ requestId: failedId, maxMessages: 1 }), {
    messages: [reminderMessage], hasMore: true, failure: codeOnly,
  });
  assert.deepEqual(reads, [reminderId, failedId]);

  active = failedId;
  requests[failedId] = { taskId, status: 'accepted' };
  await assert.rejects(backend.observe(), SyntaxError);
  await assert.rejects(backend.history({ requestId: failedId }), SyntaxError);
  assert.equal(cached.message, message);
}

test('TARGETS includes codex-cli and buildCodexCliArgs injects stdin prompt and callback MCP without --cd on resume', () => {
  assert.ok(TARGETS.includes('codex-cli'));

  const fresh = buildCodexCliArgs({
    workspace: 'D:\\repo',
    model: 'gpt-6.2-sol',
    effort: 'high',
    turnDir: 'D:\\state\\turn1',
    reportConfig: { serverName: 'futureaide_report', command: process.execPath, args: ['mcp.mjs', '--codex-cli-reports'] },
  });
  assert.equal(fresh[0], 'exec');
  assert.ok(fresh.includes('--json'));
  assert.ok(fresh.includes('--skip-git-repo-check'));
  assert.ok(fresh.includes('--cd'));
  assert.ok(fresh.includes('gpt-6.2-sol'));
  assert.ok(fresh.some(arg => arg.includes('model_reasoning_effort="high"')));
  assert.ok(fresh.some(arg => arg.includes('mcp_servers.futureaide_report.command=')));
  assert.equal(fresh.at(-1), '-');

  const resumed = buildCodexCliArgs({
    workspace: 'D:\\repo',
    threadId: 'thread-abc',
    resume: true,
    model: 'gpt-6.2-sol',
  });
  assert.deepEqual(resumed.slice(0, 2), ['exec', 'resume']);
  assert.ok(!resumed.includes('--cd'), 'codex exec resume must not pass --cd');
  assert.equal(resumed.at(-2), 'thread-abc');
  assert.equal(resumed.at(-1), '-');
});

test('readCodexCliModels parses models_cache.json and config.toml default model', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'fa-codex-home-'));
  try {
    await writeFile(path.join(home, 'config.toml'), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "xhigh"\n');
    await writeFile(path.join(home, 'models_cache.json'), JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'gpt-6.2-sol',
          visibility: 'list',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'xhigh' }],
        },
        {
          slug: 'hidden-internal',
          visibility: 'hide',
        },
      ],
    }));
    const catalog = await readCodexCliModels({ codexHome: home });
    assert.equal(catalog.default.provider, 'openai');
    assert.equal(catalog.default.model, 'gpt-6.2-sol');
    assert.equal(catalog.default.reasoningEffort, 'xhigh');
    assert.deepEqual(catalog.groups[0].models.map(m => m.id), ['gpt-6.2-sol']);
    assert.deepEqual(catalog.groups[0].models[0].reasoning.efforts.map(e => e.id), ['low', 'high', 'xhigh']);
    await assertBackendModelHomes(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function assertBackendModelHomes(dir) {
  const rawHome = ' audit-home';
  const workspace = path.join(dir, 'member');
  const host = path.join(dir, 'host');
  const memberHome = path.join(workspace, rawHome);
  const hostHome = path.join(host, rawHome);
  for (const [home, slug] of [[memberHome, 'member'], [hostHome, 'host']]) {
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'models_cache.json'), JSON.stringify({ models: [{ slug }] }));
  }

  const previousCwd = process.cwd();
  try {
    process.chdir(host);

    const probe = await probeCodexCli({
      workspace,
      cli: process.execPath,
      env: { CODEX_HOME: rawHome },
      resolveRoute: async () => ({ ok: true, source: 'manual', mode: 'direct' }),
      exec: async (_command, args, { env }) => {
        if (args[0] === '--version') return { stdout: 'codex-cli 0.171.0-fake' };
        const cache = JSON.parse(await readFile(path.join(env.CODEX_HOME, 'models_cache.json'), 'utf8'));
        return { stdout: cache.models[0].slug };
      },
    });
    assert.equal(probe.auth?.detail, 'member');

    const legacyProbe = { ok: probe.ok, route: probe.route };
    const resolvedProbe = { ...probe, codexHome: probe.codexHome ?? memberHome };
    const memberRoute = { ok: true, mode: 'direct', codexHome: memberHome };
    const brokenRoute = () => { throw new Error('route failed'); };
    for (const [message, record, info, fallbackHome, expected, boundHome, resolveRoute] of [
      ['uses the probed home before the fallback', { workspace }, resolvedProbe, hostHome, 'member', hostHome, brokenRoute],
      ['resolves the fallback from the loaded workspace', { workspace }, legacyProbe, rawHome, 'member'],
      ['resolves the fallback from cwd without a workspace', {}, legacyProbe, rawHome, 'host'],
      ['uses the bound home without a probe result', { workspace }, null, hostHome, 'member', memberHome],
      ['uses the bound home when the probe rejects', { workspace }, new Error('probe failed'), hostHome, 'member', memberHome],
      ['uses the member route without a probe result', { workspace }, null, hostHome, 'member', undefined, async opts => {
        assert.equal(opts.target, 'codex-cli');
        assert.equal(opts.client, 'codex');
        assert.equal(opts.config.requireProxy, true);
        assert.equal(opts.requireProxy, true);
        return memberRoute;
      }],
      ['uses the member route when the probe rejects', { workspace }, new Error('probe failed'), hostHome, 'member',
        undefined, async () => memberRoute],
      ['keeps the host fallback when route lookup fails', { workspace }, null, hostHome, 'host', undefined, brokenRoute],
    ]) {
      let catalogHome;
      const backend = createCodexCliBackend({ workspace: host }, {
        load: () => record,
        config: { requireProxy: true },
        readNativeState: () => boundHome && { codexHome: boundHome },
        resolveRoute,
        runner: {
          probeCodexCli: async () => {
            if (info instanceof Error) throw info;
            return info;
          },
          resolveCodexHome: options => resolveCodexHome({ ...options, env: { CODEX_HOME: fallbackHome } }),
          readCodexCliModels: options => {
            catalogHome = options.codexHome;
            return readCodexCliModels(options);
          },
        },
      });
      const catalog = await backend.models();
      assert.equal(catalogHome, expected === 'member' ? memberHome : hostHome, message);
      assert.deepEqual(catalog.groups[0].models.map(model => model.id), [expected], message);
    }

    await writeFile(path.join(memberHome, 'auth.json'), '{}');
    const selectedHome = await realpath(memberHome);
    const record = { workspace };
    const config = { codexHomes: [memberHome], cliRoutes: { 'codex-cli': 'direct' } };
    await writeFile(path.join(hostHome, 'auth.json'), '{}');
    const homesState = path.join(dir, 'codex-homes-state.json');
    const poolConfig = { configFile: path.join(dir, 'config.json'), codexHomes: [hostHome, memberHome],
      cliRoutes: { 'codex-cli': 'direct' } };
    await writeFile(poolConfig.configFile, JSON.stringify(poolConfig));
    await writeFile(homesState, JSON.stringify({ activeHome: selectedHome }));
    const pooledBackend = createCodexCliBackend(record, {
      config: poolConfig,
      resolveRoute: async () => ({ ok: true, mode: 'direct', codexHome: hostHome }),
      runner: {
        probeCodexCli: async () => null,
        resolveCodexHome: options => resolveCodexHome({ ...options, env: { CODEX_HOME: hostHome } }),
        readCodexCliModels,
      },
    });
    const pooledCatalog = await pooledBackend.models();
    assert.deepEqual(pooledCatalog.groups[0].models.map(model => model.id), ['member']);

    const versionCalls = [];
    const versionResults = [];
    const unavailableRunner = {
      probeCodexCli: async opts => {
        const result = await probeCodexCli({
          ...opts,
          cli: process.execPath,
          env: { CODEX_HOME: hostHome },
          exec: async (_command, args, { env }) => {
            versionCalls.push([args, env.CODEX_HOME]);
            throw Object.assign(new Error('version unavailable'), { code: 1 });
          },
        });
        versionResults.push(result);
        return result;
      },
      resolveCodexHome: options => resolveCodexHome({ ...options, env: { CODEX_HOME: hostHome } }),
      readCodexCliModels,
    };
    for (const [modelConfig, boundHome, probedHome] of [
      [config, undefined, selectedHome],
      [{ cliRoutes: { 'codex-cli': 'direct' } }, memberHome, hostHome],
    ]) {
      const backend = createCodexCliBackend(record, {
        config: modelConfig,
        readNativeState: () => boundHome && { codexHome: boundHome },
        runner: unavailableRunner,
      });
      const catalog = await backend.models();
      assert.deepEqual(catalog.groups[0].models.map(model => model.id), ['member']);
      assert.deepEqual(versionCalls.splice(0), [[['--version'], probedHome]]);
      const [result] = versionResults.splice(0);
      assert.equal(result?.code, 'codex-cli-probe-failed');
      assert.equal(result?.codexHome, probedHome);
    }

    const threadId = 'member-thread';
    const activeHome = await realpath(hostHome);
    await writeFile(homesState, JSON.stringify({ activeHome, threadHomes: { [threadId]: selectedHome } }));
    const threadBackend = createCodexCliBackend(record, {
      config: poolConfig,
      readNativeState: () => ({ threadId }),
      runner: unavailableRunner,
    });
    const catalogs = await Promise.all([threadBackend.models(), threadBackend.models()]);
    for (const catalog of catalogs) assert.deepEqual(catalog.groups[0].models.map(model => model.id), ['member']);
    assert.deepEqual(versionCalls.splice(0).map(([args, home]) => [args.join(' '), home]).sort(),
      [activeHome, activeHome, selectedHome, selectedHome].sort().map(home => ['--version', home]));
    assert.deepEqual(versionResults.splice(0).map(result => result.code), ['codex-cli-probe-failed', 'codex-cli-probe-failed']);

    for (const codexHomes of [[], [{ home: memberHome, enabled: false }], [path.join(dir, 'missing-home')]]) {
      const unavailable = {
        ...unavailableRunner,
        resolveCodexHome: () => assert.fail('resolved a host fallback for an unavailable pool'),
        readCodexCliModels: () => assert.fail('read a catalog for an unavailable pool'),
      };
      const config = { ...poolConfig, codexHomes };
      await writeFile(config.configFile, JSON.stringify(config));
      const backend = createCodexCliBackend(record, { config, runner: unavailable });
      await assert.rejects(backend.models(), { code: 'codex-cli-no-enabled-home' });
      const configured = createCodexCliBackend(record, {
        config: { ...config, models: { 'codex-cli': ['configured-model'] } },
        runner: unavailable,
      });
      const catalog = await configured.models();
      assert.equal(catalog.modelError?.code, 'codex-cli-no-enabled-home');
      assert.deepEqual(catalog.groups[0].models.map(model => model.id), ['configured-model']);
    }

    const inaccessible = path.join(dir, 'denied-home');
    await mkdir(inaccessible);
    const deniedAuth = path.join(await realpath(inaccessible), 'auth.json');
    const lstat = fs.lstat;
    const denied = mock.method(fs, 'lstat', async (name, ...options) => {
      if (name === deniedAuth) throw Object.assign(new Error('Cannot inspect ' + name), { code: 'EACCES', path: name });
      return lstat(name, ...options);
    });
    syncBuiltinESMExports();
    try {
      const catalogHomes = [];
      const deniedRunner = {
        ...unavailableRunner,
        readCodexCliModels: opts => {
          catalogHomes.push(opts.codexHome);
          return readCodexCliModels(opts);
        },
      };
      const brokenConfig = { ...poolConfig, codexHomes: [inaccessible] };
      await writeFile(brokenConfig.configFile, JSON.stringify(brokenConfig));
      const backend = createCodexCliBackend(record, { config: brokenConfig, runner: deniedRunner });
      await assert.rejects(backend.models(), error => {
        assert.equal(error.code, 'EACCES');
        assert.doesNotMatch(error.message, /[\\/]denied-home/);
        return true;
      });
      const configured = createCodexCliBackend(record, {
        config: { ...brokenConfig, models: { 'codex-cli': ['configured-model'] } }, runner: deniedRunner,
      });
      const configuredCatalog = await configured.models();
      assert.equal(configuredCatalog.modelError?.code, 'EACCES');
      assert.deepEqual(configuredCatalog.groups[0].models.map(model => model.id), ['configured-model']);
      assert.deepEqual(catalogHomes, []);

      const boundConfig = { ...poolConfig, codexHomes: [inaccessible, memberHome] };
      await writeFile(boundConfig.configFile, JSON.stringify(boundConfig));
      const bound = createCodexCliBackend(record, {
        config: boundConfig,
        readNativeState: () => ({ threadId }), runner: deniedRunner,
      });
      assert.deepEqual((await bound.models()).groups[0].models.map(model => model.id), ['member']);
      assert.deepEqual(catalogHomes, [selectedHome]);
      assert.equal(versionCalls.length, 0);
    } finally {
      denied.mock.restore();
      syncBuiltinESMExports();
    }

    const loginHomes = [];
    const runner = {
      probeCodexCli: async opts => {
        const result = await probeCodexCli({
          ...opts,
          cli: process.execPath,
          env: { CODEX_HOME: hostHome },
          exec: async (_command, args, { env }) => {
            if (args[0] === '--version') return { stdout: 'codex-cli 0.171.0-fake' };
            assert.deepEqual(args, ['login', 'status']);
            loginHomes.push(env.CODEX_HOME);
            throw Object.assign(new Error(`Not logged in at ${env.CODEX_HOME}`), { code: 1 });
          },
        });
        assert.equal(result.code, 'codex-cli-auth-required');
        assert.equal(result.codexHome, selectedHome);
        return result;
      },
      resolveCodexHome: options => resolveCodexHome({ ...options, env: { CODEX_HOME: hostHome } }),
      readCodexCliModels,
    };
    const route = { source: 'manual', mode: 'direct', configuredVia: 'config:cliRoutes.codex-cli' };
    const backend = createCodexCliBackend(record, { config, runner });
    await assert.rejects(backend.probe(), error => {
      assert.equal(error.code, 'codex-cli-auth-required');
      assert.ok(!error.message.includes(selectedHome));
      assert.equal('codexHome' in error, false);
      assert.deepEqual(error.route, route);
      return true;
    });
    const catalog = await backend.models();
    assert.deepEqual(catalog.groups[0].models.map(model => model.id), ['member']);
    assert.deepEqual(loginHomes, [selectedHome, selectedHome]);

    const diagnosed = await diagnoseTarget('codex-cli', { record, config, deps: { runner } });
    assert.equal(diagnosed.ready, false);
    assert.equal(diagnosed.reason.code, 'codex-cli-auth-required');
    assert.ok(!diagnosed.reason.message.includes(selectedHome));
    assert.equal('codexHome' in diagnosed, false);
    assert.deepEqual(diagnosed.route, route);
    assert.deepEqual(diagnosed.models, ['member']);
    assert.deepEqual(loginHomes, Array(4).fill(selectedHome));
  } finally {
    process.chdir(previousCwd);
  }
}

test('codex-cli backend runs fresh turn, resumes threadId, injects proxy env, answers questions, cancels, and cleans up', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-codex-e2e-'));
  const proxy = await startTcpServer();
  const fakeScript = await createFakeCodexScript(dir);
  const recordFile = path.join(dir, 'last-invocation.json');
  const codexHome = path.join(dir, 'codex-home');
  const stateDir = path.join(dir, 'state');
  const prevCodexHome = process.env.CODEX_HOME;
  const prevRecordFile = process.env.FAKE_CODEX_RECORD_FILE;
  process.env.FAKE_CODEX_RECORD_FILE = recordFile;
  try {
    process.env.CODEX_HOME = codexHome;
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(codexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n');
    await writeFile(path.join(codexHome, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'gpt-6.2-sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] }],
    }));

    let nativeState;
    const submissions = { questions: [], reports: [] };
    const record = {
      agentId: 'agent-1',
      ownerId: 'owner-1',
      sessionId: 'session-1',
      name: 'codex-worker',
      target: 'codex-cli',
      workspace: dir,
      created: false,
      task: { taskId: 'task-1' },
      presetPrompt: 'PRESET RULE',
      teamDir: path.join(dir, '.agents', 'team1'),
      teamFolder: path.join(dir, '.agents', 'team1', 'codex-worker'),
    };
    const requestDir = path.join(stateDir, 'scoped', record.ownerId, record.agentId);
    const cliSpec = { command: process.execPath, prefixArgs: [fakeScript] };
    const route = {
      ok: true,
      source: 'manual',
      mode: 'proxy',
      proxyUrl: `http://127.0.0.1:${proxy.port}`,
      port: proxy.port,
      profileName: 'fixture-profile',
      profileId: 'prof-1',
      node: 'fa:clash:fixture-node',
      codexHome,
    };

    const runnerModule = await import('../src/codex-cli-runner.mjs');
    const wrappedRunner = {
      ...runnerModule,
      probeCodexCli: opts => probeCodexCli({
        ...opts,
        cli: cliSpec,
        resolveRoute: async () => route,
      }),
    };

    const backend = createCodexCliBackend(record, {
      load: () => record,
      requestDirectory: () => requestDir,
      readNativeState: () => nativeState,
      writeNativeState: value => { nativeState = structuredClone(value); return true; },
      readParentSubmissions: async () => submissions,
      codexCliReportConfig: reqId => ({
        serverName: 'futureaide_report',
        command: process.execPath,
        args: ['fake-mcp.mjs', '--codex-cli-reports', reqId],
      }),
      config: { cliRoutes: { 'codex-cli': proxy.port } },
      runner: wrappedRunner,
    });

    // 1. Probe surfaces route summary & protocol=1
    const probed = await backend.probe();
    assert.equal(probed.treeProtocol, 1);
    assert.equal(probed.reportProtocol, 1);
    assert.equal(probed.route.profile, 'fixture-profile');
    assert.equal(probed.route.port, proxy.port);

    // 2. Create reserves session with 0 model requests
    const created = await backend.create();
    assert.equal(created.sessionId, 'session-1');
    assert.equal(created.modelRequestsStarted, 0);
    record.created = true;

    // 3. Begin task & deliver fresh turn
    await backend.beginTask();
    const sent1 = await backend.deliver({
      requestId: 'req-1',
      message: 'Check status',
      model: { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
    });
    assert.equal(sent1.accepted, true);
    assert.equal(sent1.actualModel, 'gpt-6.2-sol');
    assert.equal(sent1.actualEffort, 'medium');

    await waitFor(async () => (await backend.turn({ requestId: 'req-1' })).state === 'ended');
    const obs1 = await backend.observe();
    assert.equal(obs1.running, false);
    assert.equal(nativeState.threadId, 'thread-fake-001');

    const inv1 = JSON.parse(await readFile(recordFile, 'utf8'));
    assert.equal(inv1.httpProxy, `http://127.0.0.1:${proxy.port}`);
    assert.equal(inv1.httpsProxy, `http://127.0.0.1:${proxy.port}`);
    assert.equal(inv1.codexHome, codexHome);
    assert.ok(inv1.args.some(a => a.includes('mcp_servers.futureaide_report.command=')));
    // A team member's first turn names its own folder and the shared one before its preset prompt.
    const folderLine = inv1.stdin.indexOf(`你的目录：${record.teamFolder}。`);
    assert.ok(folderLine >= 0, inv1.stdin);
    assert.ok(inv1.stdin.includes(path.join(record.teamDir, 'teams')), inv1.stdin);
    assert.ok(folderLine < inv1.stdin.indexOf('PRESET RULE'));
    assert.ok(inv1.stdin.indexOf('PRESET RULE') < inv1.stdin.indexOf('Check status'));

    const turnDir = path.join(requestDir, 'codex-cli', 'turns', 'req-1');
    const savedTurn = JSON.parse(await readFile(path.join(turnDir, 'state.json'), 'utf8'));
    const hist1 = await backend.history({ maxMessages: 10 });
    for (const { messages } of [savedTurn, await readCodexTurn(turnDir), hist1]) {
      assert.equal(messages.find(m => m.role === 'assistant')?.text, SAFE_FRESH_REPLY);
    }

    // 4. Question & answer flow
    submissions.questions.push({ id: 'q-1', taskId: 'task-1', state: 'pending', message: 'Proceed?' });
    const answered = await backend.answer({ answerId: 'ans-1', message: 'Yes proceed' });
    assert.deepEqual(answered.consumedQuestionIds, ['q-1']);
    assert.match(answered.continuation, /Yes proceed/);

    // 5. Second deliver uses `codex exec resume thread-fake-001 -`
    const sent2 = await backend.deliver({
      requestId: 'req-2',
      message: answered.continuation,
      model: { provider: 'openai', model: 'gpt-6.2-sol' },
    });
    assert.equal(sent2.accepted, true);
    await waitFor(async () => (await backend.turn({ requestId: 'req-2' })).state === 'ended');
    const inv2 = JSON.parse(await readFile(recordFile, 'utf8'));
    assert.deepEqual(inv2.args.slice(0, 2), ['exec', 'resume']);
    assert.ok(!inv2.args.includes('--cd'));
    assert.equal(inv2.args.at(-2), 'thread-fake-001');

    // 6. Cancel a hanging turn cleanly
    const sent3 = await backend.deliver({
      requestId: 'req-3',
      message: 'HANG_FOREVER',
      model: { provider: 'openai', model: 'gpt-6.2-sol' },
    });
    assert.equal(sent3.accepted, true);
    await waitFor(async () => (await backend.observe()).running === true);
    const cancelled = await backend.cancel();
    assert.equal(cancelled.cancelRequested, true);
    const turn3 = await backend.turn({ requestId: 'req-3' });
    assert.equal(turn3.state, 'ended');
    assert.equal(turn3.completionReason.kind, 'cancelled');

    // 7. Cleanup desktop adapter recognizes codex-cli and retains native history
    const cleanup = createDesktopCleanup({ stateDirectory: stateDir });
    const inspected = await cleanup.inspect(record, nativeState);
    assert.equal(inspected.running, false);
    assert.equal(inspected.historyPresent, true);
    const removed = await cleanup.remove(record, nativeState, inspected);
    assert.equal(removed.removed, true);
    assert.equal(removed.nativeSessionRetained, true);

    await assertCachedFailureProjections(path.join(dir, 'legacy-state'));
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevRecordFile === undefined) delete process.env.FAKE_CODEX_RECORD_FILE;
    else process.env.FAKE_CODEX_RECORD_FILE = prevRecordFile;
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('disabledTargets blocks codex-cli in both diagnoseTarget and resolveBackend', async () => {
  const diagnosed = await diagnoseTarget('codex-cli', { config: { disabledTargets: ['codex-cli'] } });
  assert.equal(diagnosed.ready, false);
  assert.equal(diagnosed.disabled, true);
  assert.equal(diagnosed.reason.code, 'target-disabled');

  await assert.rejects(
    () => resolveBackend({ target: 'codex-cli' }, { config: { disabledTargets: ['codex-cli'] } }),
    error => error.code === 'target-disabled',
  );
});
