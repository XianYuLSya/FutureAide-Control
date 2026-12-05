import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isolatedEnvironment } from '../test/isolated-env.mjs';
import { loadConfig } from '../src/config.mjs';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { createScopedContext } from '../src/scoped-context.mjs';
import { resolveCliRoute } from '../src/cli-proxy.mjs';
import { CLAUDE_TURN_FILES, discoverClaudeModels, probeClaudeCli, readClaudeTurn, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { CODEX_TURN_FILES, probeCodexCli, readCodexTurn, startCodexTurn } from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { AGY_TURN_FILES, probeAgyCli, readAgyTurn, startAgyTurn } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';

const exec = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const claudeFixture = new URL('../fixtures/claude-cli.mjs', import.meta.url).href;
const targets = [
  ['codex-cli', startCodexTurn, runCodexTurn, CODEX_TURN_FILES, readCodexTurn, probeCodexCli],
  ['claude-cli', startClaudeTurn, runClaudeTurn, CLAUDE_TURN_FILES, readClaudeTurn, probeClaudeCli],
  ['agy-cli', startAgyTurn, runAgyTurn, AGY_TURN_FILES, readAgyTurn, probeAgyCli],
];
const fakeCli = `
  import { appendFileSync } from 'node:fs';
  import { createInterface } from 'node:readline';
  const args = process.argv.slice(2);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:(?:http|https|all|no)_proxy|CLAUDE_CONFIG_DIR|CODEX_HOME)$/i.test(key)));
  appendFileSync(process.env.FIXTURE_CAPTURE, JSON.stringify({ args, env }) + '\\n');
  if (args.join(' ') === 'auth status') {
    const loggedIn = process.env.FIXTURE_LOGGED_OUT !== '1';
    console.log(JSON.stringify({ loggedIn, authMethod: 'oauth' }));
    process.exitCode = loggedIn ? 0 : 1;
  } else if (args[0] === '--help') {
    console.log('--permission-mode <mode> (choices: "auto", "plan")\\n--permission-prompts <target> "host" or "none"');
  } else if (args[0] === '--version') {
    console.log('fixture version');
  } else if (args.join(' ') === 'login status') {
    console.log('Logged in');
  } else if (args[0] === 'auth' || args[0] === 'login') {
    process.exitCode = 0;
  } else if (args.includes('stream-json') && args.includes('--input-format') && !process.env.FIXTURE_TARGET) {
    for await (const line of createInterface({ input: process.stdin })) {
      const { request_id, request } = JSON.parse(line);
      const model = 'claude-fixture';
      const response = request.subtype === 'list_models' ? { models: [{ resolvedModel: model }] }
        : request.subtype === 'get_settings' ? { applied: { model } } : {};
      console.log(JSON.stringify({ type: 'control_response',
        response: { request_id, subtype: 'success', response } }));
    }
  } else if (process.env.FIXTURE_TARGET === 'claude-cli') {
    await import(${JSON.stringify(claudeFixture)});
  } else {
    const events = {
      'codex-cli': [{ type: 'thread.started', thread_id: 'fixture-thread' }, { type: 'turn.completed' }],
      'agy-cli': [{ event: 'init', conversation_id: 'fixture' }, { event: 'result', status: 'SUCCESS', response: 'done' }],
    };
    for (const event of events[process.env.FIXTURE_TARGET]) console.log(JSON.stringify(event));
  }
`;

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-v3-p-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cli = path.join(root, 'fake.mjs');
  const capture = path.join(root, 'capture.jsonl');
  const env = { ...isolatedEnvironment(root), CODEX_HOME: path.join(root, 'codex'),
    FIXTURE_CAPTURE: capture };
  await writeFile(cli, fakeCli);
  const calls = async () => {
    const lines = await readFile(capture, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    return lines.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  return { root, env, cli, calls, input: { cli, workspace: root, message: 'Fixture', name: 'fixture',
    requestId: 'fixture-request', sessionId: '11111111-2222-4333-8444-555555555555' } };
}

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const port = server.address().port;
  return { port, url: `http://127.0.0.1:${port}` };
}

async function httpProxy(t) {
  const proxies = http.createServer((req, res) => res.writeHead(405).end());
  const upstreams = new Set();
  const connects = [];
  proxies.on('connect', (req, downstream, head) => {
    const address = /^127\.0\.0\.1:(\d+)$/.exec(req.url);
    if (!address) { downstream.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    connects.push(req.url);
    const upstream = net.connect({ host: '127.0.0.1', port: Number(address[1]) });
    upstreams.add(upstream);
    upstream.once('close', () => { upstreams.delete(upstream); downstream.destroy(); });
    downstream.once('close', () => upstream.destroy());
    upstream.once('error', () => downstream.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    upstream.once('connect', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(downstream).pipe(upstream);
    });
  });
  t.after(() => { for (const socket of upstreams) socket.destroy(); });
  return { ...await listen(t, proxies), connects, close: () => new Promise(resolve => proxies.close(resolve)) };
}

for (const [target, start] of targets) {
  test(`P1 ${target} refuses an unbound launch even with legacy requireProxy false and inherited proxy`,
    { timeout: 8000 }, async t => {
      const f = await fixture(t);
      let launches = 0;
      const env = { ...f.env, hTtP_pRoXy: 'http://127.0.0.1:1' };
      const outcome = await start({ ...f.input, directory: path.join(f.root, 'turn'), config: { requireProxy: false } },
        { env, spawnWorker: async () => { launches++; return { pid: process.pid }; } })
        .then(() => 'accepted', error => error.code);
      assert.deepEqual({ outcome, launches }, { outcome: 'proxy-required', launches: 0 });
    });
}

for (const response of ['TCP only', 'plain HTTP 200', '407 with challenge', '502 with forged Proxy-Status']) {
  test(`P2 rejects ${response} at a configured listening port`, { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const replies = {
      'plain HTTP 200': '200 OK\r\nContent-Length: 0',
      '407 with challenge': '407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"',
      '502 with forged Proxy-Status': '502 Bad Gateway\r\nProxy-Status: fake; error=connection_refused',
    };
    const endpoint = await listen(t, net.createServer(socket => {
      if (response === 'TCP only') socket.end();
      else socket.once('data', () => socket.end('HTTP/1.1 ' + replies[response] + '\r\n\r\n'));
    }));
    const route = await resolveCliRoute({ target: 'codex-cli', env: f.env,
      config: { cliRoutes: { 'codex-cli': endpoint.url } } });
    assert.deepEqual({ ready: route.ok, code: route.code }, { ready: false, code: 'proxy-unavailable' });
  });
}

async function runFake(t, f, [target, start, run], config, extra = {}, dependencies = {}) {
  let child;
  let exited;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const env = { ...f.env, FIXTURE_TARGET: target, FAKE_CLAUDE_SCENARIO: 'echo' };
  const directory = path.join(f.root, target);
  await start({ ...f.input, config, directory, ...extra }, { env, spawnWorker: async () => ({ pid: process.pid }), ...dependencies });
  const result = await run({ directory, env, pollMs: 25, spawn(command, args, options) {
    child = spawn(command, args, { ...options, windowsHide: true });
    exited = once(child, 'exit');
    return child;
  } });
  await exited;
  assert.equal(result.state, 'ended', JSON.stringify(result.error));
  return (await f.calls()).at(-1);
}

test('P2 a real loopback CONNECT tunnel is verified and the fake CLI receives the selected proxy',
  { timeout: 12_000 }, async t => {
    const f = await fixture(t);
    const proxy = await httpProxy(t);
    const unexpected = 'http://127.0.0.1:1';
    const call = await runFake(t, f, targets[0], { cliRoutes: { 'codex-cli': proxy.url } }, {
      callerEnv: { hTtPs_PrOxY: unexpected },
      reportConfig: { env: { all_proxy: unexpected } },
    });
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
      const matches = Object.entries(call.env).filter(([key]) => key.toUpperCase() === name);
      assert.ok(matches.length && matches.every(([, value]) => value === proxy.url), name);
    }
    const loopback = Object.entries(call.env).find(([key]) => /^no_proxy$/i.test(key))?.[1];
    for (const host of ['127.0.0.1', 'localhost', '::1']) assert.ok(loopback.split(',').includes(host));
    assert.ok(proxy.connects.length > 0, 'TCP accept alone is not proof of a working CONNECT tunnel');
  });

async function claudeProfile(f) {
  const configFile = path.join(f.root, 'config.json');
  const profiles = path.join(f.root, 'profiles');
  const chosen = path.join(profiles, 'account');
  const env = f.env;
  const desktop = path.join(env.CLAUDE_CONFIG_DIR, '.credentials.json');
  await mkdir(path.dirname(desktop), { recursive: true });
  await mkdir(chosen, { recursive: true });
  await writeFile(desktop, '{"offlineFixture":true}');
  const digest = async () => createHash('sha256').update(await readFile(desktop)).digest('hex');
  const expectedDigest = await digest();
  await writeFile(configFile, JSON.stringify({ workspace: f.root, claudeCliPath: f.cli,
    claudeConfigDir: 'base-account', cliRoutes: Object.fromEntries(targets.map(([target]) => [target, 'direct'])) }));
  await writeFile(path.join(profiles, 'fixture.json'), JSON.stringify({ workspace: f.root, claudeConfigDir: 'account' }));
  return { configFile, config: await loadConfig(configFile, 'fixture'), chosen, digest, expectedDigest };
}

const configDirs = call => Object.entries(call.env).filter(([key]) => /^claude_config_dir$/i.test(key)).map(([, value]) => value);
test('P3 Claude model, status and fake login share the selected profile directory', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const { configFile, config, chosen, digest, expectedDigest } = await claudeProfile(f);
  const options = { config, env: f.env, findCli: async () => f.cli, cli: f.cli, workspace: f.root };
  assert.equal((await probeClaudeCli(options)).authReady, true);
  await assert.rejects(probeClaudeCli({ ...options, env: { ...f.env, FIXTURE_LOGGED_OUT: '1' } }),
    { authReady: false });
  await discoverClaudeModels({ ...options, timeoutMs: 3000 });
  await exec(process.execPath, [cliEntry, 'auth', 'login', 'claude', '--config', configFile, '--profile', 'fixture',
    '--', '--fixture', 'value with spaces'], { env: f.env, cwd: f.root, timeout: 5000, windowsHide: true });
  const calls = await f.calls();
  assert.deepEqual(calls.map(call => call.args.slice(0, 2)), [
    ['auth', 'status'], ['--help'], ['auth', 'status'], ['-p', '--input-format'], ['auth', 'login'],
  ]);
  assert.deepEqual(calls.at(-1).args, ['auth', 'login', '--fixture', 'value with spaces']);
  assert.equal(await digest(), expectedDigest);
  assert.deepEqual(calls.map(configDirs), calls.map(() => [chosen]));
});

test('P3 the managed Claude child overrides each caller environment layer without routing Codex or Agy to its account',
  { timeout: 14_000 }, async t => {
    const f = await fixture(t);
    const { config, chosen, digest, expectedDigest } = await claudeProfile(f);
    const calls = [];
    for (const target of targets) {
      const overrides = target[0] === 'claude-cli' ? {
        callerEnv: { ClaUde_CONFIG_DIR: path.join(f.root, 'caller') },
        reportConfig: { callerEnv: { claude_config_dir: path.join(f.root, 'report-caller') },
          env: { CLAUDE_CONFIG_DIR: path.join(f.root, 'report') } },
      } : {};
      calls.push(await runFake(t, f, target, config, overrides));
    }
    assert.equal(await digest(), expectedDigest);
    assert.deepEqual(calls.map(configDirs), [[f.env.CLAUDE_CONFIG_DIR], [chosen], [f.env.CLAUDE_CONFIG_DIR]]);
  });

test('P3 proxy failure leaves authReady unknown and never invokes fake Claude', { timeout: 7000 }, async t => {
  const f = await fixture(t);
  const tcp = await listen(t, net.createServer(socket => socket.end()));
  const config = { claudeCliPath: f.cli, cliRoutes: { 'claude-cli': tcp.url } };
  const state = await probeClaudeCli({ config, env: f.env, findCli: async () => f.cli })
    .then(value => value.authReady, error => error.authReady);
  assert.deepEqual({ authReady: state, launches: (await f.calls()).length }, { authReady: null, launches: 0 });
});

for (const [target, start, run, files, read] of targets) {
  test(`R4-01 ${target} checks current authorization for legacy route snapshots`, { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const directory = path.join(f.root, 'old-turn');
    const env = { ...f.env, FIXTURE_TARGET: target, FAKE_CLAUDE_SCENARIO: 'echo' };
    // Generate a turn with an explicit binding, then replace its launch inputs with a legacy snapshot.
    await start({ ...f.input, directory, config: { cliRoutes: { [target]: 'direct' } } },
      { env, spawnWorker: async () => ({ pid: process.pid }) });
    const filename = path.join(directory, files.turn);
    const { routeConfig: _routeConfig, route: _route, ...record } = JSON.parse(await readFile(filename, 'utf8'));
    const legacyDirect = { ok: true, source: 'manual', mode: 'direct', configuredVia: `config:cliRoutes.${target}` };
    const rejected = [undefined, { ok: true, mode: 'inherit' }, legacyDirect];
    const legacyProxy = { ok: true, source: 'local-proxy', mode: 'proxy', proxyUrl: 'http://127.0.0.1:19182' };
    if (target === 'agy-cli') rejected.push(legacyProxy);
    for (const route of rejected) {
      await writeFile(filename, JSON.stringify({ ...record, route }));
      let launches = 0;
      let proxyChecks = 0;
      const result = await run({ directory, env, checkProxy: async () => { proxyChecks++; return { ok: true }; },
        spawn: () => { launches++; assert.fail('Unbound legacy CLI was spawned'); } });
      assert.equal(result.error?.code, 'proxy-required');
      assert.deepEqual({ launches, proxyChecks }, { launches: 0, proxyChecks: 0 });
    }
    for (const file of [files.stdout, files.stderr, files.state]) {
      await rm(path.join(directory, file), { force: true });
    }
    await writeFile(filename, JSON.stringify({ ...record, route: target === 'agy-cli' ? legacyProxy : legacyDirect }));
    const configFile = path.join(f.root, 'current-config.json');
    await writeFile(configFile, JSON.stringify({ cliRoutes: { [target]: 'direct' } }));
    let exited;
    const result = await run({ directory, env: { ...env, FUTUREAIDE_CONFIG: configFile }, pollMs: 25, spawn(command, args, options) {
      const child = spawn(command, args, { ...options, windowsHide: true });
      exited = once(child, 'exit');
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      });
      return child;
    } });
    await exited;
    assert.equal(result.state, 'ended', JSON.stringify(result.error));
    const calls = await f.calls();
    assert.equal(calls.length, 1);
    assert.equal(Object.keys(calls[0].env).some(key => /^(?:http|https|all)_proxy$/i.test(key)), false);
    await writeFile(filename, JSON.stringify({ ...record, route: legacyDirect }));
    assert.equal((await read(directory, { isAlive: () => false })).state, 'ended');
  });

  test(`R4-01 ${target} preserves explicit authorization for a new turn`, { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const call = await runFake(t, f, [target, start, run], undefined, { route: { mode: 'direct' } });
    assert.ok(call);
  });
}

for (const [target, , , , , probe] of targets) {
  const commands = target === 'claude-cli' ? ['auth status', '--help']
    : target === 'codex-cli' ? ['--version', 'login status'] : ['--version'];
  for (const scenario of ['stable', 'unreachable after discovery', 'rebound after discovery',
    ...(commands.length > 1 ? ['unreachable before second exec', 'rebound before second exec'] : [])]) {
    test(`R4-02 ${target} status with route ${scenario}`, { timeout: 8000 }, async t => {
      const f = await fixture(t);
      const calls = [];
      const config = { cliRoutes: { [target]: 'http://127.0.0.1:19181' } };
      let reachable = true;
      const change = () => {
        if (scenario.startsWith('unreachable')) reachable = false;
        if (scenario.startsWith('rebound')) config.cliRoutes[target] = 'direct';
      };
      const result = await probe({
        config, env: f.env, workspace: f.root,
        resolveRoute: options => resolveCliRoute({ ...options, checkProxy: async () => ({ ok: reachable }) }),
        findCli: async () => {
          if (scenario.endsWith('after discovery')) change();
          return f.cli;
        },
        exec: async (_command, args) => {
          const command = args.slice(1).join(' ');
          calls.push(command);
          if (calls.length === 1 && scenario.endsWith('before second exec')) change();
          return { stdout: {
            '--version': 'fixture version', 'login status': 'Logged in',
            'auth status': '{"loggedIn":true,"authMethod":"oauth"}',
            '--help': '--permission-mode <mode> (choices: "auto", "plan")\n--permission-prompts <target> "host" or "none"',
          }[command] ?? '' };
        },
      }).catch(error => error);
      if (scenario === 'stable') {
        assert.equal(result.authReady, target === 'agy-cli' ? null : true);
        assert.equal(result.route.ok, true);
        assert.deepEqual(calls, commands);
      } else {
        assert.deepEqual({ code: result.code, authReady: result.authReady, calls }, {
          code: 'proxy-unavailable', authReady: null,
          calls: scenario.endsWith('before second exec') ? commands.slice(0, 1) : [],
        });
      }
    });
  }
}

for (const scenario of ['rebinds a live proxy', 'removes the manual binding']) {
  test(`R4-02 route configuration ${scenario} during status`, { timeout: 25_000 }, async t => {
    const f = await fixture(t);
    const before = await httpProxy(t);
    const removesBinding = scenario === 'removes the manual binding';
    const after = removesBinding ? undefined : await httpProxy(t);
    const configFile = path.join(f.root, 'config.json');
    const profiles = path.join(f.root, 'profiles');
    const profileFile = path.join(profiles, 'fixture.json');
    const bindingFile = removesBinding ? profileFile : configFile;
    const home = path.join(f.root, 'codex-account');
    const homeProxy = removesBinding ? await httpProxy(t) : undefined;
    const cliRoutes = Object.fromEntries(targets.map(([target]) => [target, before.url]));
    await mkdir(profiles);
    await mkdir(home);
    await writeFile(path.join(home, 'auth.json'), '{}');
    await writeFile(profileFile, JSON.stringify({ workspace: f.root, claudeConfigDir: 'account',
      ...(removesBinding ? { cliRoutes, codexHomes: [{ home, proxyPort: homeProxy.port }] } : {}) }));
    await writeFile(configFile, JSON.stringify({ workspace: f.root,
      ...(!removesBinding ? { cliRoutes } : {}) }));

    const outcomes = [];
    for (const [target, , , , , probe] of targets) {
      const config = await loadConfig(configFile, 'fixture');
      const beforeCalls = (await f.calls()).length;
      const firstExec = removesBinding && target !== 'agy-cli';
      let bindResult;
      const rebind = () => bindResult ??= (async () => {
        if (removesBinding) {
          const disk = JSON.parse(await readFile(bindingFile, 'utf8'));
          delete disk.cliRoutes[target];
          await writeFile(bindingFile, JSON.stringify(disk));
          return;
        }
        const { stdout } = await exec(process.execPath, [cliEntry, 'proxy', 'bind', target, after.url,
          '--config', bindingFile], { env: f.env, cwd: f.root, timeout: 7000, windowsHide: true });
        assert.equal(JSON.parse(stdout).routes[0].proxyUrl, after.url);
      })();
      const result = await probe({
        config, env: f.env, workspace: f.root,
        ...(removesBinding ? { resolveRoute: options => resolveCliRoute({
          ...options, config: { ...config, ...options.config },
        }) } : {}),
        findCli: async () => {
          if (!firstExec) await rebind();
          return f.cli;
        },
        exec: async (...args) => {
          const output = await exec(...args);
          if (firstExec) await rebind();
          return output;
        },
      }).catch(error => error);
      await bindResult;
      assert.equal(config.cliRoutes[target], before.url, 'the other process only changes disk');
      const calls = (await f.calls()).slice(beforeCalls);
      if (firstExec) {
        assert.equal(calls[0]?.env.HTTP_PROXY, target === 'codex-cli' ? homeProxy.url : before.url);
        if (target === 'claude-cli') assert.deepEqual(configDirs(calls[0]), [path.join(profiles, 'account')]);
        if (target === 'codex-cli') assert.equal(calls[0]?.env.CODEX_HOME, home);
      }
      outcomes.push({ target, code: result.code, authReady: result.authReady, commands: calls.map(call => call.args) });
    }
    assert.deepEqual(outcomes, targets.map(([target]) => ({
      target, code: 'proxy-unavailable', authReady: null,
      commands: removesBinding && target === 'codex-cli' ? [['--version']]
        : removesBinding && target === 'claude-cli' ? [['auth', 'status']] : [],
    })));
  });
}

for (const [target, , , , , probe] of targets) {
  for (const unbind of [false, true]) {
    test(`R4-02 ${target} samples disk after another process ${unbind ? 'unbinds' : 'rebinds'} before status`, async t => {
      const f = await fixture(t);
      const a = await httpProxy(t);
      const b = unbind ? undefined : await httpProxy(t);
      const file = path.join(f.root, 'config.json');
      await writeFile(file, JSON.stringify({ workspace: f.root, cliRoutes: { [target]: a.url } }));
      const config = await loadConfig(file);
      const resolveRoute = options => resolveCliRoute({ ...options, config: { ...config, ...options.config } });
      const member = { agentId: 'fixture-member', target, workspace: f.root };
      const context = createScopedContext({ config, store: { get: () => member },
        backendAdapters: { [target]: (_record, deps) => ({
          ...Object.fromEntries(BACKEND_METHODS.map(method => [method, async () => {}])),
          probe: () => probe({ config: deps.config, resolveRoute: deps.resolveRoute,
            env: f.env, workspace: f.root, findCli: async () => f.cli }),
        }) } });
      const managed = await context.backendFor(member);
      if (unbind) {
        await writeFile(file, JSON.stringify({ workspace: f.root }));
      } else {
        const change = await exec(process.execPath, [cliEntry, 'proxy', 'bind', target, b.url,
          '--config', file], { env: f.env, cwd: f.root, windowsHide: true });
        assert.equal(JSON.parse(change.stdout).routes[0].proxyUrl, b.url);
      }
      for (const run of [() => managed.probe(), () => probe({ config, resolveRoute,
        workspace: f.root, env: f.env, findCli: async () => f.cli })]) {
        const count = (await f.calls()).length;
        const result = await run().catch(error => error);
        const calls = (await f.calls()).slice(count);
        if (unbind) {
          assert.deepEqual(calls.map(call => call.args), []);
          assert.equal(result.authReady, null);
        } else {
          assert.ok(calls.length > 0);
          assert.deepEqual(calls.map(call => call.env.HTTP_PROXY), calls.map(() => b.url));
        }
      }
      const beforeStaleProbe = (await f.calls()).length;
      const stale = await probe({ config, resolveRoute: options => resolveCliRoute({ ...options, config }),
        workspace: f.root, env: f.env, findCli: async () => f.cli }).catch(error => error);
      assert.equal(stale.authReady, null);
      assert.equal((await f.calls()).length, beforeStaleProbe);
      const approved = await httpProxy(t);
      member.proxyOverride = approved.url;
      const count = (await f.calls()).length;
      await managed.probe();
      const authorizedCalls = (await f.calls()).slice(count);
      assert.ok(authorizedCalls.length > 0);
      assert.deepEqual(authorizedCalls.map(call => call.env.HTTP_PROXY), authorizedCalls.map(() => approved.url));
    });
  }
}

for (const entry of targets) {
  const [target, start, , files] = entry;
  for (const scenario of ['rebound', 'old proxy stopped', 'new proxy stopped', 'unbound', 'member override']) {
    test(`R4-02 runner-worker handoff ${target} with ${scenario}`, async t => {
      const f = await fixture(t);
      const a = await httpProxy(t);
      const b = await httpProxy(t);
      const file = path.join(f.root, 'config.json');
      const bind = proxy => writeFile(file, JSON.stringify({ workspace: f.root,
        ...(proxy && { cliRoutes: { [target]: proxy.url } }) }));
      await bind(a);
      const config = await loadConfig(file);
      const member = { agentId: 'fixture-member', target, workspace: f.root };
      let deps;
      const context = createScopedContext({ config, store: { get: () => member },
        backendAdapters: { [target]: (_record, adapterDeps) => {
          deps = adapterDeps;
          return Object.fromEntries(BACKEND_METHODS.map(method => [method, async () => {}]));
        } } });
      await context.backendFor(member);
      await bind(scenario === 'unbound' ? undefined : b);
      if (scenario === 'old proxy stopped') await a.close();
      if (scenario === 'new proxy stopped') await b.close();
      const selected = scenario === 'member override' ? await httpProxy(t) : b;
      if (scenario === 'member override') member.proxyOverride = selected.url;
      let workers = 0;
      const launch = { resolveRoute: deps.resolveRoute, spawnWorker: async () => { workers++; return { pid: process.pid }; } };
      const directory = path.join(f.root, target);
      if (scenario === 'unbound' || scenario === 'new proxy stopped') {
        await assert.rejects(start({ ...f.input, config: deps.config, directory }, { ...launch, env: f.env }),
          { code: scenario === 'unbound' ? 'proxy-required' : 'proxy-unavailable' });
        assert.equal(workers, 0);
        assert.deepEqual(await f.calls(), []);
        return;
      }
      const resume = scenario === 'old proxy stopped';
      if (resume && target === 'codex-cli') {
        const sessions = path.join(f.env.CODEX_HOME, 'sessions');
        await mkdir(sessions, { recursive: true });
        await writeFile(path.join(sessions, 'rollout-fixture-thread.jsonl'), '');
      }
      const input = resume ? { resume, threadId: 'fixture-thread', conversationId: 'fixture' } : {};
      const call = await runFake(t, f, entry, deps.config, input, launch);
      const turn = JSON.parse(await readFile(path.join(directory, files.turn), 'utf8'));
      assert.equal(turn.resume, resume);
      assert.deepEqual([turn.route.proxyUrl, turn.routeConfig.cliRoutes[target], call.env.HTTP_PROXY],
        [selected.url, selected.url, selected.url]);
      assert.equal(workers, 1);
    });
  }
}

test('R4-02 Codex Home pool stops after its selected route loses reachability', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const homes = ['first', 'second'].map(name => path.join(f.root, name));
  for (const home of homes) {
    await mkdir(home);
    await writeFile(path.join(home, 'auth.json'), '{}');
  }
  const ports = [19181, 19182];
  const proxyChecks = [];
  const commands = [];
  const result = await probeCodexCli({
    config: { codexHomes: homes.map((home, index) => ({ home, proxyPort: ports[index] })) },
    env: f.env, workspace: f.root, findCli: async () => f.cli,
    resolveRoute: options => resolveCliRoute({ ...options, checkProxy: async url => {
      const port = Number(new URL(url).port);
      proxyChecks.push(port);
      return { ok: port === ports[1] || commands.length === 0 };
    } }),
    exec: async (_command, args) => {
      commands.push(args.slice(1).join(' '));
      return { stdout: 'fixture version' };
    },
  });
  assert.equal(result.code, 'proxy-unavailable');
  assert.equal(result.authReady, null);
  assert.deepEqual(commands, ['--version']);
  assert.deepEqual(proxyChecks, [ports[0], ports[0], ports[0]]);
});
