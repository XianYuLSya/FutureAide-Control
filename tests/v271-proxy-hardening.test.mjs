import http from 'node:http';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startAgyTurn } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { discoverClaudeModels, probeClaudeCli, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { loginWithCliRoute } from '../src/cli.mjs';
import { buildCliProxyEnv } from '../src/cli-proxy.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { startCodexTurn } from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { taskFailureError } from '../src/control-errors.mjs';

const exec = promisify(execFile);
const workerEntry = fileURLToPath(new URL('../src/codex-cli-worker.mjs', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const wrongProxy = 'http://wrong.invalid:8123';
const loopback = '127.0.0.1,localhost,::1';
const proxyKey = /^(?:http|https|all|no)_proxy$/i;
const streams = {
  'claude-cli': [{ type: 'result', subtype: 'success', result: 'done' }],
  'codex-cli': [{ type: 'thread.started', thread_id: 'fixture-thread' }, { type: 'turn.completed' }],
  'agy-cli': [{ event: 'init', conversation_id: 'fixture' }, { event: 'result', status: 'SUCCESS', response: 'done' }],
};
const fakeCli = `
  import { appendFileSync } from 'node:fs';
  const args = process.argv.slice(2);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:(?:http|https|all|no)_proxy|CODEX_HOME|CLAUDE_CONFIG_DIR|FIXTURE_MARKER|FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE)$/i.test(key)));
  appendFileSync(process.env.FIXTURE_CAPTURE, JSON.stringify({ args, env }) + '\\n');
  if (args.join(' ') === 'auth status') {
    console.log(JSON.stringify({ loggedIn: process.env.FIXTURE_LOGGED_OUT !== '1', authMethod: 'oauth' }));
  } else if (args[0] === '--help') {
    console.log('--permission-mode <mode> (choices: "auto", "plan")\\n--permission-prompts <target> "host" or "none"');
  } else if (args[0] === '--version') {
    console.log('fixture 1.0.0');
  } else if (args.join(' ') === 'login status') {
    console.log('Not logged in');
    process.exitCode = 1;
  } else if (args[0] === 'auth' || args[0] === 'login') {
    process.exitCode = Number(process.env.FIXTURE_EXIT || 0);
  } else {
    for (const event of ${JSON.stringify(streams)}[process.env.FIXTURE_TARGET]) console.log(JSON.stringify(event));
  }
`;

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa271-proxy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = path.join(root, 'fake.mjs');
  const capture = path.join(root, 'capture.jsonl');
  const codexHome = path.join(root, 'codex');
  await mkdir(codexHome);
  await writeFile(cli, fakeCli);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:path|systemroot|windir|temp|tmp|tmpdir)$/i.test(key))),
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
    CODEX_HOME: codexHome, FIXTURE_CAPTURE: capture,
    hTtP_pRoXy: wrongProxy, NO_PROXY: '*, .*, *.*, , . , 0.0.0.0/0, ::/0, fixture.internal',
  };
  return {
    root, cli, env, codexHome,
    calls: async () => (await readFile(capture, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line)),
    input: { cli, workspace: root, message: 'fixture', name: 'fixture', requestId: 'fixture-request',
      sessionId: '11111111-2222-4333-8444-555555555555' },
  };
}

async function localProxy(t) {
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
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { port, url: 'http://127.0.0.1:' + port };
}

const overrides = {
  reportConfig: {
    callerEnv: { HtTp_PrOxY: wrongProxy, No_PrOxY: '*', FIXTURE_MARKER: 'first' },
    env: { http_proxy: wrongProxy, ALL_PROXY: wrongProxy, nO_pRoXy: 'injected.invalid', FIXTURE_MARKER: 'last' },
  },
  callerEnv: { hTtPs_PrOxY: wrongProxy, no_proxy: '*.*', FIXTURE_MARKER: 'second',
    FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE: 'blocked' },
};

function assertLocked(env, proxy, { exact = false } = {}) {
  const actual = Object.fromEntries(Object.entries(env).filter(([key]) => proxyKey.test(key)));
  if (exact || process.platform !== 'win32') assert.equal(Object.keys(actual).length, 8);
  const canonical = {};
  for (const [key, value] of Object.entries(actual)) {
    assert.ok(key === key.toUpperCase() || key === key.toLowerCase(), key);
    canonical[key.toUpperCase()] = value;
    assert.equal(value, /^no_proxy$/i.test(key) ? loopback + ',fixture.internal' : proxy, key);
  }
  assert.deepEqual(canonical, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    NO_PROXY: loopback + ',fixture.internal' });
  assert.equal(env.FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE, undefined);
}

test('bound and direct routes own every spelling of proxy variables after all environment layers merge', () => {
  const base = { No_Proxy: ' *, fixture.internal, , .*, *.*, localhost, ::/0', HTTP_PROXY: wrongProxy };
  const extras = [overrides.reportConfig.callerEnv, overrides.callerEnv, overrides.reportConfig.env];
  const route = { mode: 'proxy', proxyUrl: 'http://proxy.invalid:8123' };
  assertLocked(buildCliProxyEnv(base, route, ...extras), route.proxyUrl, { exact: true });
  const direct = buildCliProxyEnv(base, { mode: 'direct' }, ...extras);
  assert.deepEqual(Object.keys(direct).filter(key => proxyKey.test(key)), ['NO_PROXY', 'no_proxy']);
  assert.equal(direct.NO_PROXY, loopback + ',*,fixture.internal,.*,*.*,::/0');
  assert.equal(direct.FIXTURE_MARKER, 'last');
  const inherited = buildCliProxyEnv(base, { mode: 'inherit' }, ...extras);
  assert.equal(inherited.HtTp_PrOxY, wrongProxy);
  assert.equal(inherited.no_proxy, '*.*');
});

for (const [target, start, worker] of [
  ['claude-cli', startClaudeTurn, runClaudeTurn],
  ['codex-cli', startCodexTurn, runCodexTurn],
  ['agy-cli', startAgyTurn, runAgyTurn],
]) {
  test(target + ' passes the locked route through the runner and into an actual fake child', async t => {
    const f = await fixture(t);
    const proxy = await localProxy(t);
    const directory = path.join(f.root, 'turn');
    const env = { ...f.env, FIXTURE_TARGET: target };
    await start({ ...f.input, ...overrides, directory, config: { cliRoutes: { [target]: proxy.port } } }, {
      env, spawnWorker: async (_, options) => {
        assertLocked(options.env, proxy.url, { exact: true });
        return { pid: process.pid };
      },
    });
    await worker({ directory, env, pollMs: 10,
      spawn(command, args, options) {
        assertLocked(options.env, proxy.url, { exact: true });
        return spawn(command, args, options);
      },
    });
    const [call] = await f.calls();
    assertLocked(call.env, proxy.url);
    assert.equal(call.env.FIXTURE_MARKER, 'last');
  });
}

test('the Codex pooled launch keeps the selected home and proxy in the fake child', async t => {
  const f = await fixture(t);
  const base = await localProxy(t);
  const pool = await localProxy(t);
  const directory = path.join(f.root, 'pool');
  const poolHome = path.join(f.root, 'pool-home');
  await mkdir(poolHome);
  await writeFile(path.join(poolHome, 'auth.json'), '{}');
  const env = { ...f.env, FIXTURE_TARGET: 'codex-cli' };
  let closed;
  const result = await startCodexTurn({ ...f.input, ...overrides, directory, config: {
    requireProxy: true, cliRoutes: { 'codex-cli': base.port },
    codexHomes: [{ home: poolHome, proxyPort: pool.port }],
  } }, { env, spawnWorker: async (dir, options) => {
    const child = spawn(process.execPath, [workerEntry, '--turn', dir], {
      env: options.env, windowsHide: true, stdio: 'ignore',
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    closed = once(child, 'exit');
    return child;
  } });
  assert.equal(result.accepted, true);
  assert.deepEqual(await closed, [0, null]);
  const [call] = await f.calls();
  assertLocked(call.env, pool.url);
  assert.equal(call.env.CODEX_HOME, poolHome);
  assert.equal(call.env.FIXTURE_MARKER, 'last');
});

test('unbound strict Agy and Codex routes refuse dispatch before probing a proxy or spawning', async t => {
  const f = await fixture(t);
  for (const start of [startAgyTurn, startCodexTurn]) {
    await assert.rejects(start({ ...f.input, config: { requireProxy: true }, directory: path.join(f.root, 'blocked') }, {
      env: f.env, checkProxy: () => assert.fail('Unexpected TCP probe'), spawnWorker: () => assert.fail('Worker spawned'),
    }), { code: 'proxy-required', notSent: true });
  }
  const proxyModule = new URL('../src/cli-proxy.mjs', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    import net from 'node:net';
    import { resolveCliRoute } from ${JSON.stringify(proxyModule)};
    net.createConnection = () => assert.fail('Strict route tried to connect to the implicit local proxy');
    for (const target of ['agy-cli', 'antigravity']) {
      assert.equal((await resolveCliRoute({ target, requireProxy: true })).code, 'proxy-required');
    }
  `;
  // Use process.env and the default probe in the fresh process, including the legacy fallback conditions.
  const env = Object.fromEntries(Object.entries(f.env).filter(([key]) => !proxyKey.test(key)));
  await exec(process.execPath, ['--input-type=module', '-e', code], { env, timeout: 5000 });
});

test('unreachable bound routes prevent model, turn, and auth-probe launches', async t => {
  const f = await fixture(t);
  const proxy = await localProxy(t);
  const unavailable = async () => ({ ok: false, error: 'fixture refusal' });
  const cli = f.cli;
  const noSpawn = () => assert.fail('CLI or worker spawned');
  for (const [target, start, worker] of [
    ['claude-cli', startClaudeTurn, runClaudeTurn],
    ['codex-cli', startCodexTurn, runCodexTurn],
    ['agy-cli', startAgyTurn, runAgyTurn],
  ]) {
    const input = { ...f.input, config: { cliRoutes: { [target]: proxy.port } }, directory: path.join(f.root, target) };
    await assert.rejects(start(input, { env: f.env, checkProxy: unavailable, spawnWorker: noSpawn }),
      { code: 'proxy-unavailable', notSent: true });
    await start(input, { env: f.env, spawnWorker: () => ({ pid: process.pid }) });
    const result = await worker({ directory: input.directory, env: f.env, checkProxy: unavailable, spawn: noSpawn });
    assert.equal(result.error.code, 'proxy-unavailable');
  }
  const resolveRoute = async () => ({ ok: false, code: 'proxy-unavailable', error: 'fixture refusal' });
  await assert.rejects(probeClaudeCli({ env: f.env, resolveRoute, findCli: noSpawn, exec: noSpawn }),
    { code: 'proxy-unavailable' });
  await assert.rejects(discoverClaudeModels({ cli, workspace: f.root, env: f.env, resolveRoute, spawn: noSpawn }),
    { code: 'proxy-unavailable' });
});

test('Claude auth status and help share the bound proxy and signed-out errors name the managed command', async t => {
  const f = await fixture(t);
  const proxy = await localProxy(t);
  const proxyUrl = proxy.url.replace('://', '://fixture:secret@');
  const config = { cliRoutes: { 'claude-cli': proxyUrl } };
  const options = { config, env: f.env, findCli: async () => f.cli };
  await probeClaudeCli(options);
  const calls = await f.calls();
  assert.deepEqual(calls.map(call => call.args), [['auth', 'status'], ['--help']]);
  for (const call of calls) assertLocked(call.env, proxyUrl);
  const rejectedProbe = () => probeClaudeCli({ ...options, env: { ...f.env, FIXTURE_LOGGED_OUT: '1' } });
  const claude = createClaudeCliBackend({}, { runner: { probeClaudeCli: rejectedProbe } });
  await assert.rejects(claude.probe(), error => {
    assert.equal(error.code, 'claude-cli-auth-required');
    assert.match(error.message, /not signed in.*futureaide auth login claude-cli/);
    assert.equal(error.route.proxy, proxy.url);
    assert.doesNotMatch(JSON.stringify(error), /secret/);
    return true;
  });
  const codex = createCodexCliBackend({ workspace: f.root }, {
    runner: { probeCodexCli: async () => ({ ok: false, code: 'codex-cli-auth-required',
      error: 'run codex login', route: { mode: 'proxy', proxyUrl } }) },
  });
  await assert.rejects(codex.probe(), error => {
    assert.equal(error.code, 'codex-cli-auth-required');
    assert.match(error.message, /not signed in.*futureaide auth login codex-cli/);
    assert.equal(error.route.proxy, proxy.url);
    return true;
  });
  assert.match(taskFailureError({ code: 'agy-cli-auth-required' }).action, /Sign in to Antigravity/);
});

test('public auth login uses the configured executable, locked proxy and literal passthrough arguments', async t => {
  const f = await fixture(t);
  const proxy = await localProxy(t);
  const proxyUrl = proxy.url.replace('://', '://fixture:secret@');
  const configFile = path.join(f.root, 'config.json');
  await writeFile(configFile, JSON.stringify({ requireProxy: true, claudeCliPath: f.cli, codexCliPath: f.cli,
    cliRoutes: { 'claude-cli': proxyUrl, 'codex-cli': proxyUrl } }));
  for (const target of ['claude', 'codex-cli']) {
    const { stderr } = await exec(process.execPath, [cliEntry, 'auth', 'login', target, '--config', configFile,
      '--', '--flag', 'value with spaces', '--help'], { env: f.env, timeout: 10000 });
    assert.ok(stderr.includes(proxy.url));
    assert.match(stderr, /isolated browser for this account/);
    assert.doesNotMatch(stderr, /fixture:secret/);
  }
  const calls = await f.calls();
  assert.deepEqual(calls.map(call => call.args), [
    ['auth', 'login', '--flag', 'value with spaces', '--help'],
    ['login', '--flag', 'value with spaces', '--help'],
  ]);
  for (const call of calls) assertLocked(call.env, proxyUrl);
  await assert.rejects(exec(process.execPath, [cliEntry, '--config', configFile, 'auth', 'login', 'codex'],
    { env: { ...f.env, FIXTURE_EXIT: '7' }, timeout: 10000 }), { code: 7 });

  const otherHome = path.join(f.root, 'other-home');
  await writeFile(configFile, JSON.stringify({ requireProxy: true, codexCliPath: f.cli,
    codexCliProxyPort: proxy.port, codexFallbackHomes: [path.join(f.root, 'fallback')] }));
  const poolArgs = [cliEntry, 'auth', 'login', 'codex', '--config', configFile, '--codex-home'];
  await assert.rejects(exec(process.execPath, [...poolArgs, otherHome], { env: f.env, timeout: 10000 }),
    { code: 1, stderr: /must match the default Codex Home/ });
  await exec(process.execPath, [...poolArgs, f.codexHome], { env: f.env, timeout: 10000 });
  const pooledDefault = (await f.calls()).at(-1);
  assertLocked(pooledDefault.env, proxy.url);
  assert.equal(pooledDefault.env.CODEX_HOME, f.codexHome);
});

test('managed auth refuses missing or unreachable routes without locating or spawning a CLI', async t => {
  const f = await fixture(t);
  const noSpawn = () => assert.fail('Authentication executable was resolved or spawned');
  const deps = { env: f.env, findCli: noSpawn, spawnChild: noSpawn, write: noSpawn };
  for (const target of ['claude-cli', 'codex-cli']) {
    for (const config of [{}, { requireProxy: false }, { requireProxy: true }]) {
      await assert.rejects(loginWithCliRoute({ target }, { ...deps, load: async () => config }),
        { code: 'proxy-required' });
    }
  }
  await assert.rejects(loginWithCliRoute({ target: 'claude-cli' }, {
    ...deps, load: async () => ({ requireProxy: true, claudeCliProxy: null }),
  }), { code: 'proxy-required' });
  await assert.rejects(loginWithCliRoute({ target: 'claude-cli' }, {
    ...deps, load: async () => ({ claudeCliProxy: null }),
  }), { code: 'proxy-required' });
  await assert.rejects(loginWithCliRoute({ target: 'codex' }, {
    ...deps, load: async () => ({ cliRoutes: { 'codex-cli': 8123 } }),
    checkProxy: async () => ({ ok: false, error: 'fixture refusal' }),
  }), { code: 'proxy-unavailable' });
  await assert.rejects(loginWithCliRoute({ target: 'agy' }, { ...deps, load: noSpawn }),
    { code: 'agy-cli-login-unsupported', message: /Sign in to Antigravity/ });
  const configFile = path.join(f.root, 'closed.json');
  await writeFile(configFile, JSON.stringify({ requireProxy: true, claudeCliPath: f.cli }));
  const env = f.env;
  await assert.rejects(exec(process.execPath, [cliEntry, 'auth', 'login', 'claude-cli', '--config', configFile],
    { env, timeout: 10000 }), { code: 1, stderr: /"code": "proxy-required"/ });
  await assert.rejects(exec(process.execPath, [cliEntry, 'auth', 'login', 'agy', '--config', configFile],
    { env, timeout: 10000 }), { code: 1, stderr: /"code": "agy-cli-login-unsupported"/ });
  await assert.rejects(f.calls(), { code: 'ENOENT' });
});

test('Claude login chooses a configured path or label and its proxy before the first sign-in', async t => {
  const f = await fixture(t);
  const primary = path.join(f.root, 'primary');
  const backup = path.join(f.root, 'backup');
  const off = path.join(f.root, 'disabled');
  const shared = await localProxy(t);
  const dedicated = await localProxy(t);
  const configFile = path.join(f.root, 'config.json');
  const config = { claudeConfigDir: primary, claudeCliPath: f.cli, cliRoutes: { 'claude-cli': shared.port } };
  const entry = { home: backup, label: 'backup account', proxyPort: dedicated.port };
  await writeFile(configFile, JSON.stringify({ ...config, claudeFallbackHomes: [
    entry, path.join(backup, '..', 'backup'), { path: off, enabled: false },
  ] }));
  const options = { env: { ...f.env, FUTUREAIDE_CLAUDE_CLI_PROXY_PORT: String(shared.port) }, timeout: 10000 };
  const login = (...args) => exec(process.execPath, [cliEntry, 'auth', 'login', 'claude-cli', '--config', configFile, ...args], options);
  await assert.rejects(login(), { code: 1, stderr: /--claude-home <path\|label>/ });
  await assert.rejects(login('--claude-home', off), { code: 1, stderr: /must match an enabled Claude Home/ });
  await assert.rejects(f.calls(), { code: 'ENOENT' });
  await login('--claude-home', entry.label, '--', '--flag', 'literal value');
  await login('--claude-home', '~/backup');
  await login('--claude-home', primary);
  const calls = await f.calls();
  assert.deepEqual(calls.map(call => call.env.CLAUDE_CONFIG_DIR), [backup, backup, primary]);
  assert.deepEqual(calls[0].args, ['auth', 'login', '--flag', 'literal value']);
  assertLocked(calls[0].env, dedicated.url);
  assertLocked(calls[1].env, dedicated.url);
  assertLocked(calls[2].env, shared.url);

  await writeFile(configFile, JSON.stringify({ ...config, claudeHomes: [entry] }));
  await assert.rejects(login('--claude-home', primary), { code: 1, stderr: /must match an enabled Claude Home/ });
  await login();
  assert.equal((await f.calls()).at(-1).env.CLAUDE_CONFIG_DIR, backup);
  await writeFile(configFile, JSON.stringify({ ...config, claudeHomes: [entry, { home: primary, label: entry.label }] }));
  await assert.rejects(login('--claude-home', entry.label), { code: 1, stderr: /label matches multiple accounts/ });
  await writeFile(configFile, JSON.stringify({ ...config, claudeHomes: [] }));
  await assert.rejects(login(), { code: 1, stderr: /No enabled Claude Home/ });
  assert.equal((await f.calls()).length, 4);
});

test('Claude login preserves its native default and selects configured or inherited homes', async t => {
  const f = await fixture(t);
  const configFile = path.join(f.root, 'config.json');
  const config = { claudeCliPath: f.cli, cliRoutes: { 'claude-cli': 'direct' } };
  await writeFile(configFile, JSON.stringify(config));
  const args = [cliEntry, 'auth', 'login', 'claude-cli', '--config', configFile];
  const inherited = { ...f.env, CLAUDE_CONFIG_DIR: path.join(f.root, 'inherited') };
  await exec(process.execPath, args, { env: f.env, timeout: 10000 });
  await exec(process.execPath, [...args, '--claude-home', '~/.claude'], { env: f.env, timeout: 10000 });
  await exec(process.execPath, args, { env: inherited, timeout: 10000 });
  await writeFile(configFile, JSON.stringify({ ...config, claudeConfigDir: '~/primary' }));
  await exec(process.execPath, [...args, '--claude-home', '~/primary'], { env: inherited, timeout: 10000 });
  const homes = (await f.calls()).map(call => call.env.CLAUDE_CONFIG_DIR);
  assert.deepEqual(homes, [undefined, undefined, inherited.CLAUDE_CONFIG_DIR, path.join(f.root, 'primary')]);
});

test('Codex login selects an enabled account home and its own proxy before spawning', async t => {
  const f = await fixture(t);
  const first = await localProxy(t);
  const second = await localProxy(t);
  const global = await localProxy(t);
  const account = { home: path.join(f.root, 'first'), label: 'first account', proxyPort: first.port };
  const alternative = { home: path.join(f.root, 'second'), label: 'second account', proxyPort: second.port };
  const configFile = path.join(f.root, 'pool-config.json');
  const cliArgs = [cliEntry, 'auth', 'login', 'codex', '--config', configFile];
  const config = { requireProxy: true, codexCliPath: f.cli };

  await writeFile(configFile, JSON.stringify({ ...config, codexHomes: [account] }));
  await exec(process.execPath, cliArgs, { env: f.env, timeout: 10000 });
  const callsAfterSingle = await f.calls();
  assert.equal(callsAfterSingle[0].env.CODEX_HOME, account.home);
  assertLocked(callsAfterSingle[0].env, first.url);

  await writeFile(configFile, JSON.stringify({
    ...config, codexHomes: [account, alternative], cliRoutes: { 'codex-cli': global.port },
  }));
  const env = { ...f.env, FUTUREAIDE_CODEX_CLI_PROXY_PORT: String(global.port) };
  await assert.rejects(exec(process.execPath, cliArgs, { env, timeout: 10000 }),
    { code: 1, stderr: /"code": "codex-cli-login-home-required"/ });
  assert.deepEqual(await f.calls(), callsAfterSingle);
  await exec(process.execPath, [...cliArgs, '--codex-home', alternative.home, '--', '--device-auth'],
    { env, timeout: 10000 });
  const selected = (await f.calls()).at(-1);
  assert.equal(selected.env.CODEX_HOME, alternative.home);
  assert.deepEqual(selected.args, ['login', '--device-auth']);
  assertLocked(selected.env, second.url);
  await exec(process.execPath, [...cliArgs, '--codex-home', account.label], { env, timeout: 10000 });
  const selectedByLabel = (await f.calls()).at(-1);
  assert.equal(selectedByLabel.env.CODEX_HOME, account.home);
  assertLocked(selectedByLabel.env, first.url);
  await writeFile(configFile, JSON.stringify({
    ...config, codexHomes: [account, { ...alternative, label: account.label }],
  }));
  await assert.rejects(exec(process.execPath, [...cliArgs, '--codex-home', account.label],
    { env, timeout: 10000 }), { code: 1, stderr: /label matches multiple accounts/ });
  assert.equal((await f.calls()).length, 3);
});

test('explicit direct login strips inherited proxy settings with default or explicit requireProxy', async t => {
  const f = await fixture(t);
  const configFile = path.join(f.root, 'direct.json');
  const env = { ...f.env, HTTPS_PROXY: wrongProxy, all_proxy: wrongProxy };
  for (const requireProxy of [undefined, true, false]) {
    await writeFile(configFile, JSON.stringify({ requireProxy, claudeCliPath: f.cli, codexCliPath: f.cli,
      cliRoutes: { 'claude-cli': 'direct', 'codex-cli': { mode: 'direct' } } }));
    for (const target of ['claude', 'codex']) {
      const { stderr } = await exec(process.execPath, [cliEntry, 'auth', 'login', target, '--config', configFile],
        { env, timeout: 10000 });
      assert.ok(stderr.includes(target + '-cli route direct'));
    }
  }
  const calls = await f.calls();
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.deepEqual(Object.keys(call.env).filter(key => /^(?:http|https|all)_proxy$/i.test(key)), []);
  }
});

test('Codex login refuses a relative path and label that select different accounts', async t => {
  const f = await fixture(t);
  const primary = await localProxy(t);
  const secondary = await localProxy(t);
  const first = path.join(f.root, 'first');
  const second = { home: path.join(f.root, 'second'), label: 'first', proxyPort: secondary.port };
  const configFile = path.join(f.root, 'ambiguous.json');
  const config = { requireProxy: true, codexCliPath: f.cli };
  const args = [cliEntry, 'auth', 'login', 'codex', '--config', configFile, '--codex-home'];
  const setup = { env: f.env, cwd: f.root, timeout: 10000 };
  const ambiguous = { code: 1, stderr: /path and label match different accounts/ };
  await mkdir(first);

  await writeFile(configFile, JSON.stringify({
    ...config, codexHomes: [{ home: first, proxyPort: primary.port }, second],
  }));
  await assert.rejects(exec(process.execPath, [...args, 'first'], setup), ambiguous);
  await assert.rejects(f.calls(), { code: 'ENOENT' });
  await exec(process.execPath, [...args, first], setup);

  await writeFile(configFile, JSON.stringify({
    ...config, codexHomes: [{ home: first, label: 'first', proxyPort: primary.port },
      { ...second, label: 'second' }],
  }));
  await exec(process.execPath, [...args, 'first'], setup);

  await writeFile(configFile, JSON.stringify({
    ...config, codexFallbackHomes: [second], cliRoutes: { 'codex-cli': primary.port },
  }));
  const setupWithDefault = { ...setup, env: { ...f.env, CODEX_HOME: first } };
  await assert.rejects(exec(process.execPath, [...args, 'first'], setupWithDefault), ambiguous);
  assert.equal((await f.calls()).length, 2);
  await exec(process.execPath, [...args, first], setupWithDefault);
  for (const call of await f.calls()) {
    assert.equal(call.env.CODEX_HOME, first);
    assertLocked(call.env, primary.url);
  }
});
