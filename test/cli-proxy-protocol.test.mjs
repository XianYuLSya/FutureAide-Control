import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { isolatedEnvironment } from './isolated-env.mjs';
import { checkProxyReachable, normalizeProxySpec, resolveCliRoute } from '../src/cli-proxy.mjs';
import { probeProxyProtocol } from '../src/cli-proxy-protocol.mjs';

const exec = promisify(execFile);
const address = '127.0.0.1';
const connected = 'HTTP/1.1 200 Connection Established\r\n\r\n';

async function listen(t, server, host = address) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await once(server.listen(0, host), 'listening');
  return server.address().port;
}

function relay(downstream, port, connected, head = Buffer.alloc(0)) {
  const upstream = net.connect({ host: address, port });
  downstream.once('close', () => upstream.destroy());
  upstream.once('close', () => downstream.destroy());
  upstream.once('error', () => downstream.destroy());
  upstream.once('connect', () => {
    downstream.write(connected);
    if (head.length) upstream.write(head);
    upstream.pipe(downstream).pipe(upstream);
  });
}

function httpFixture(server, { authenticated = false, report = () => {} } = {}) {
  server.on('connect', (req, socket, head) => {
    if (socket.remoteAddress !== address) return socket.destroy();
    const target = /^127\.0\.0\.1:(\d+)$/.exec(req.url);
    report(req.url, req.headers['proxy-authorization']);
    if (!target) return socket.destroy();
    if (authenticated && req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from('test-user:test secret').toString('base64')) {
      return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
    }
    relay(socket, Number(target[1]), connected, head);
  });
  return server;
}

test('HTTP readiness needs a live tunnel and the configured Basic credentials', async t => {
  const server = httpFixture(http.createServer(), { authenticated: true });
  const port = await listen(t, server);
  const endpoint = `${address}:${port}`;
  for (const userInfo of ['', 'test-user:wrong-secret@', 'test-user:test%20secret@']) {
    const result = await checkProxyReachable(`http://${userInfo}${endpoint}`);
    assert.equal(result.ok, userInfo.includes('%20'), result.error);
    assert.doesNotMatch(JSON.stringify(result), /test-user|wrong-secret|test%20secret|test secret/);
  }
  const decoy = await listen(t, net.createServer(socket => {
    socket.once('data', () => {
      socket.write(connected);
      socket.on('data', chunk => socket.write(chunk)); // Echoing the challenge is insufficient.
    });
  }));
  const result = await checkProxyReachable(`http://${address}:${decoy}`, { timeoutMs: 500 });
  assert.equal(result.code, 'proxy-unavailable');
});

test('HTTP probing a remote route requires a second protocol exchange within the self tunnel', async t => {
  const seen = [];
  const port = await listen(t, httpFixture(http.createServer(), { report: target => seen.push(target) }));
  const options = { hostname: address, address, port, protocol: 'http:', local: false };
  await probeProxyProtocol({ ...options, signal: AbortSignal.timeout(1500) });
  assert.deepEqual(seen, Array(2).fill(`${address}:${port}`));
  const decoy = await listen(t, net.createServer(socket => {
    socket.once('data', () => socket.end(connected));
  }));
  await assert.rejects(probeProxyProtocol({ ...options, port: decoy, signal: AbortSignal.timeout(500) }));
});

test('HTTPS validates trust and hostname before CONNECT and repeats TLS inside a remote tunnel', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = isolatedEnvironment(directory);
  const { stdout } = await exec('git.exe', ['--exec-path'], { env, timeout: 3000, windowsHide: true });
  const openssl = path.resolve(stdout.trim(), '../../../usr/bin/openssl.exe');
  const config = 'test.cnf';
  await writeFile(path.join(directory, config), `[req]
prompt = no
distinguished_name = subject
x509_extensions = certificate

[subject]
CN = localhost

[certificate]
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
basicConstraints = critical, CA:TRUE
subjectAltName = DNS:localhost
`);
  await exec(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config,
    '-keyout', 'test.key', '-out', 'test.crt'],
  { env, cwd: directory, timeout: 5000, windowsHide: true });
  const [key, cert] = await Promise.all(['test.key', 'test.crt'].map(file => readFile(path.join(directory, file))));
  const calls = [];
  const port = await listen(t, httpFixture(https.createServer({ key, cert }), {
    report: (target, auth) => calls.push({ target, auth }), authenticated: true,
  }));
  const proxyUrl = `https://test-user:test%20secret@localhost:${port}`;
  assert.equal((await checkProxyReachable(proxyUrl)).code, 'proxy-unavailable');
  assert.equal(calls.length, 0);
  const originalCa = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...originalCa, cert.toString()]);
  try {
    const wrongHost = await checkProxyReachable(proxyUrl.replace('localhost', address));
    assert.equal(wrongHost.code, 'proxy-unavailable');
    assert.equal(calls.length, 0);
    const trusted = await checkProxyReachable(proxyUrl);
    assert.equal(trusted.ok, true, trusted.error);
    assert.equal(calls.length, 1);
    const tlsOnly = await listen(t, tls.createServer({ key, cert }, socket => socket.end()));
    assert.equal((await checkProxyReachable(`https://localhost:${tlsOnly}`)).code, 'proxy-unavailable');
    await probeProxyProtocol({ hostname: 'localhost', address, port, protocol: 'https:', local: false,
      credentials: { username: 'test-user', password: 'test secret' }, signal: AbortSignal.timeout(2000) });
    assert.deepEqual(calls.slice(1).map(call => call.target), Array(2).fill(`${address}:${port}`));
  } finally {
    tls.setDefaultCACertificates(originalCa);
  }
});

test('SOCKS5, SOCKS5h and SOCKS require the offered method and RFC1929 success', async t => {
  const scenarios = [
    { scheme: 'socks5', reply: [5, 0], ok: true },
    { scheme: 'socks5h', reply: [5, 255], ok: false },
    { scheme: 'socks', reply: [4, 0], ok: false },
    { scheme: 'socks5', reply: [5, 2], auth: [1, 0], ok: true },
    { scheme: 'socks5h', reply: [5, 2], auth: [1, 1], ok: false },
    { scheme: 'socks', reply: [5, 2], auth: [5, 0], ok: false },
    { scheme: 'socks', reply: [5, 0], auth: [1, 0], ok: false },
  ];
  for (const { scheme, reply, auth, ok } of scenarios) {
    const seen = [];
    const server = net.createServer(socket => {
      socket.once('data', greeting => {
        seen.push(greeting);
        socket.write(Buffer.from(reply.slice(0, 1)));
        setImmediate(() => socket.write(Buffer.from(reply.slice(1))));
        socket.once('data', request => {
          seen.push(request);
          if (auth) socket.write(Buffer.from(auth));
        });
      });
    });
    const port = await listen(t, server);
    const result = await checkProxyReachable(`${scheme}://${auth ? 'user:pass%20word@' : ''}${address}:${port}`);
    assert.equal(result.ok, ok, JSON.stringify({ scheme, reply, auth, result }));
    assert.deepEqual(seen[0], Buffer.from([5, 1, auth ? 2 : 0]));
    if (auth && reply[1] === 2) {
      assert.deepEqual(seen[1], Buffer.concat([Buffer.from([1, 4]), Buffer.from('user\x09pass word')]));
    } else assert.equal(seen.length, 1);
  }
  for (const credentials of ['user:@', 'user:%00@', '%FF:password@', 'user:' + 'a'.repeat(256) + '@']) {
    assert.throws(() => normalizeProxySpec(`socks5://${credentials}${address}:1080`), { code: 'invalid-proxy-config' });
  }
});

test('SOCKS4 and SOCKS4a verify the request, full reply and permission code', async t => {
  for (const { host, version, code, length, ok } of [
    { host: address, version: 0, code: 90, length: 8, ok: true },
    { host: 'localhost', version: 0, code: 90, length: 8, ok: true },
    { host: address, version: 0, code: 91, length: 8, ok: false },
    { host: address, version: 4, code: 90, length: 8, ok: false },
    { host: address, version: 0, code: 90, length: 7, ok: false },
  ]) {
    let request;
    const port = await listen(t, net.createServer(socket => socket.once('data', chunk => {
      request = chunk;
      const reply = Buffer.from([version, code, 0, 0, 0, 0, 0, 0]).subarray(0, length);
      if (ok) relay(socket, chunk.readUInt16BE(2), reply);
      else socket.end(reply);
    })));
    const result = await checkProxyReachable(`socks4://alice@${host}:${port}`);
    assert.equal(result.ok, ok, result.error);
    assert.deepEqual(request.subarray(0, 2), Buffer.from([4, 1]));
    assert.deepEqual(request.subarray(4, 8), Buffer.from(host === 'localhost' ? [0, 0, 0, 1] : [127, 0, 0, 1]));
    assert.equal(request.subarray(8).toString(), host === 'localhost' ? 'alice\0localhost\0' : 'alice\0');
  }
  for (const spec of ['socks4a://localhost:1234', 'socks4://user:password@localhost:1234']) {
    assert.throws(() => normalizeProxySpec(spec), { code: 'invalid-proxy-config' });
  }
});

test('local listener ownership uses address family and a fresh PID before and after handshaking', async t => {
  for (const host of ['0.0.0.0', '[::]', '[::ffff:0.0.0.0]']) {
    assert.equal((await checkProxyReachable(`http://${host}:8080`)).code, 'invalid-proxy-config');
  }
  const ownerCheck = await listen(t, net.createServer(), '::1');
  const wrongFamily = await checkProxyReachable(`socks5://127.0.0.1:${ownerCheck}`, { expectedPid: process.pid });
  assert.equal(wrongFamily.code, 'proxy-unavailable');
  assert.match(wrongFamily.error, /owning PID/);
  const ipv6 = await listen(t, net.createServer(socket => socket.once('data', () => socket.write(Buffer.from([5, 0])))), '::1');
  assert.equal((await checkProxyReachable(`socks5://[::1]:${ipv6}`)).listenerPid, process.pid);
  const wildcard = await listen(t, httpFixture(http.createServer()), '0.0.0.0');
  assert.equal((await checkProxyReachable(`http://127.0.0.1:${wildcard}`)).listenerPid, process.pid);
  const closing = net.createServer(socket => socket.once('data', () => {
    closing.close();
    socket.write(Buffer.from([5, 0]));
  }));
  const port = await listen(t, closing);
  const result = await checkProxyReachable(`socks5://127.0.0.1:${port}`, { expectedPid: process.pid });
  assert.equal(result.code, 'proxy-unavailable');
  assert.match(result.error, /listener changed/);
});

test('manual probe injection retains its one-argument contract and direct must be explicit', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'rt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...isolatedEnvironment(root), hTtPs_prOxY: 'http://127.0.0.1:1' };
  const resolve = (cliRoutes, checkProxy) => resolveCliRoute({
    target: 'codex-cli', env, config: { cliRoutes, requireProxy: false }, checkProxy,
  });
  const calls = [];
  const check = async (...args) => { calls.push(args); return { ok: true }; };
  for (const cliRoutes of [undefined, { 'codex-cli': {} }, { 'agy-cli': 'direct' }]) {
    assert.equal((await resolve(cliRoutes, check)).code, 'proxy-required');
  }
  assert.equal((await resolve({ 'codex-cli': { mode: 'direct' } }, check)).mode, 'direct');
  assert.deepEqual(calls, []);
  const manual = await resolve({ 'codex-cli': 1 }, check);
  assert.equal(manual.ok, true);
  assert.deepEqual(calls, [['http://127.0.0.1:1']]);
  const secret = 'synthetic-password';
  const rejected = await resolve({ 'codex-cli': `http://test:${secret}@127.0.0.1:1` }, async () => {
    throw new Error(secret);
  });
  assert.equal(rejected.code, 'proxy-unavailable');
  assert.ok(!rejected.error.includes(secret));
});

test('a stalled proxy handshake is bounded and releases the connection', async t => {
  const server = net.createServer(() => {});
  const port = await listen(t, server);
  const peer = once(server, 'connection').then(([socket]) => {
    socket.resume();
    return once(socket, 'close');
  });
  const result = await checkProxyReachable(`socks5://127.0.0.1:${port}`, { timeoutMs: 750 });
  assert.equal(result.code, 'proxy-unavailable');
  assert.match(result.error, /timed out/);
  await peer;
});
