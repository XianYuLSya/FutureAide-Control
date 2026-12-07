import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveCliRoute } from '../src/cli-proxy.mjs';
import { cliLaunchConfig, loadConfig } from '../src/config.mjs';
import { ensureProxyLaunched, launchDetachedProxy, normalizeProxyLaunch, proxyLaunchFor } from '../src/proxy-launch.mjs';

async function scratch(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-proxy-launch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('proxyLaunch entries resolve from the config folder and reject malformed values', () => {
  const base = path.resolve('fixture-config-dir');
  assert.deepEqual(normalizeProxyLaunch({ 19999: { command: 'bin/mihomo.exe', args: ['-d', '.'] } }, base), {
    19999: { command: path.join(base, 'bin', 'mihomo.exe'), args: ['-d', '.'], cwd: path.join(base, 'bin'), startupTimeoutMs: 15000 },
  });
  for (const bad of [[], { abc: { command: 'x' } }, { 0: { command: 'x' } }, { 70000: { command: 'x' } }, { 19999: {} },
    { 19999: { command: 'x', args: 'one' } }, { 19999: { command: 'x', startupTimeoutMs: 10 } }, { 19999: { command: 'x', cwd: ' ' } }]) {
    assert.throws(() => normalizeProxyLaunch(bad, base), { code: 'invalid-proxy-config' }, JSON.stringify(bad));
  }
  const config = { proxyLaunch: { 19999: { command: path.resolve('proxy', 'mihomo.exe') } } };
  assert.equal(proxyLaunchFor(config, 'http://10.0.0.5:19999', 19999), undefined, 'only a proxy on this machine is started');
  assert.equal(proxyLaunchFor(config, 'http://127.0.0.1:20000', 20000), undefined);
  assert.equal(proxyLaunchFor(config, 'http://127.0.0.1:19999', 19999).command, path.resolve('proxy', 'mihomo.exe'));
  assert.equal(proxyLaunchFor(config, 'http://localhost:19999', 19999).cwd, path.resolve('proxy'));
});

test('the loaded config and every launch snapshot keep the proxy start command', async t => {
  const dir = await scratch(t);
  const file = path.join(dir, 'config.json');
  await writeFile(file, JSON.stringify({ cliRoutes: { 'claude-cli': 19999 },
    proxyLaunch: { 19999: { command: 'proxy/mihomo.exe', args: ['-d', 'proxy'] } } }));
  const config = await loadConfig(file);
  const expected = { 19999: { command: path.join(dir, 'proxy', 'mihomo.exe'), args: ['-d', 'proxy'],
    cwd: path.join(dir, 'proxy'), startupTimeoutMs: 15000 } };
  assert.deepEqual(config.proxyLaunch, expected);
  assert.deepEqual(cliLaunchConfig(config, undefined, 'claude-cli').proxyLaunch, expected);

  await writeFile(file, JSON.stringify({ proxyLaunch: { 19999: { command: '' } } }));
  await assert.rejects(loadConfig(file), { code: 'invalid-proxy-config' });
});

test('an unready bound proxy is started once and every route waits for it', async t => {
  const dir = await scratch(t);
  let up = false;
  const launches = [];
  const config = { cliRoutes: { 'codex-cli': 19999, 'claude-cli': 19999 },
    proxyLaunch: { 19999: { command: path.join(dir, 'proxy.exe'), args: ['-d', dir], startupTimeoutMs: 5000 } } };
  const checkProxy = async () => ({ ok: up });
  const launchProxy = async spec => {
    launches.push(spec);
    setTimeout(() => { up = true; }, 200);
    return { pid: 4242 };
  };
  const routes = await Promise.all(['codex-cli', 'claude-cli', 'codex-cli'].map(target =>
    resolveCliRoute({ target, config, checkProxy, launchProxy, proxyLockDir: dir })));
  for (const route of routes) assert.equal(route.ok, true, JSON.stringify(route));
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0], { command: path.join(dir, 'proxy.exe'), args: ['-d', dir], cwd: dir, startupTimeoutMs: 5000 });
  assert.deepEqual(routes.map(route => route.proxyLaunched).filter(Boolean), [{ pid: 4242 }]);

  const ready = await resolveCliRoute({ target: 'codex-cli', config, checkProxy, launchProxy, proxyLockDir: dir });
  assert.equal(ready.ok, true);
  assert.equal(ready.proxyLaunched, undefined);
  assert.equal(launches.length, 1);
});

test('a failed or slow start still fails closed and says what happened', async t => {
  const dir = await scratch(t);
  const proxyLaunch = { 19999: { command: path.join(dir, 'proxy.exe'), startupTimeoutMs: 1000 } };
  const config = { cliRoutes: { 'claude-cli': 19999 }, proxyLaunch };
  const down = async () => ({ ok: false });
  const route = options => resolveCliRoute({ target: 'claude-cli', config, checkProxy: down, proxyLockDir: dir, ...options });

  const failed = await route({ launchProxy: async () => { throw new Error('boom'); } });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'proxy-unavailable');
  assert.match(failed.error, /Starting .*proxy\.exe failed: boom/);

  const slow = await route({ launchProxy: async () => ({ pid: 7 }) });
  assert.equal(slow.ok, false);
  assert.deepEqual(slow.proxyLaunched, { pid: 7 });
  assert.match(slow.error, /Started .*proxy\.exe, but it was not ready within 1000ms/);

  const other = await route({ config: { ...config, cliRoutes: { 'claude-cli': 20000 } },
    launchProxy: async () => assert.fail('20000 has no launch entry') });
  assert.equal(other.ok, false);
  assert.doesNotMatch(other.error, /Start/);
});

test('a port another program already listens on is not started again', async t => {
  const dir = await scratch(t);
  if (process.platform === 'win32') {
    const server = net.createServer(socket => socket.destroy());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    const config = { cliRoutes: { 'claude-cli': port },
      proxyLaunch: { [port]: { command: path.join(dir, 'proxy.exe'), startupTimeoutMs: 1000 } } };
    const failed = await resolveCliRoute({ target: 'claude-cli', config, proxyLockDir: dir,
      launchProxy: async () => assert.fail('the port is taken') });
    assert.equal(failed.ok, false);
    assert.match(failed.error, new RegExp(`Another process holds port ${port}, so .*proxy\\.exe was not started`));
  }

  // A listener that appears while the lock is taken is waited on instead of launched again.
  let probes = 0;
  const started = await ensureProxyLaunched({ port: 19999, lockDir: dir,
    spec: { command: path.join(dir, 'proxy.exe'), args: [], cwd: dir, startupTimeoutMs: 1000 },
    probe: async () => (++probes > 2 ? { ok: true } : { ok: false, listening: true }),
    launch: async () => assert.fail('a listener already appeared'), sleep: async () => {} });
  assert.equal(started.ok, true);
  assert.equal(started.launched, undefined);
});

test('the Windows launcher starts the command hidden and outside this process', { skip: process.platform !== 'win32' }, async () => {
  const { pid } = await launchDetachedProxy({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 20000)'],
    cwd: path.dirname(process.execPath), startupTimeoutMs: 5000 });
  try {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    await delay(200);
    assert.doesNotThrow(() => process.kill(pid, 0), 'the launched process is running');
  } finally {
    try { process.kill(pid); } catch { /* already gone */ }
  }
});
