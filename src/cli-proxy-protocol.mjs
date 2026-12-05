import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

export const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:', 'socks:']);

export function proxyCredentials(url) {
  if (!url.username && !url.password) return undefined;
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const controls = /[\x00-\x1f\x7f]/;
  if (controls.test(username) || controls.test(password)) throw new Error('Invalid proxy credentials.');
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (username.includes(':')) throw new Error('Invalid Basic proxy username.');
  } else if (url.protocol === 'socks4:') {
    if (password) throw new Error('SOCKS4 accepts a user ID only.');
  } else if (!username || !password || Buffer.byteLength(username) > 255 || Buffer.byteLength(password) > 255) {
    throw new Error('Invalid SOCKS5 username or password length.');
  }
  return { username, password };
}

function ownSocket(socket, signal, sockets) {
  const abort = () => socket.destroy();
  socket.on('error', () => {}); // A close can race a read or the transition to TLS.
  signal.addEventListener('abort', abort, { once: true });
  socket.once('close', () => {
    sockets.delete(socket);
    signal.removeEventListener('abort', abort);
  });
  sockets.add(socket);
  return socket;
}

async function secureSocket(socket, hostname, signal, sockets) {
  signal.throwIfAborted();
  const secured = ownSocket(tls.connect({
    socket,
    host: hostname,
    servername: net.isIP(hostname) ? undefined : hostname,
    rejectUnauthorized: true,
    ca: [...tls.getCACertificates('default'), ...tls.getCACertificates('system')],
    checkServerIdentity: (_name, cert) => tls.checkServerIdentity(hostname, cert),
  }), signal, sockets);
  await once(secured, 'secureConnect', { signal });
  return secured;
}

function readFrame(socket, frameSize, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const closed = () => finish(new Error('Proxy closed the connection before completing the handshake.'));
    const aborted = () => finish(signal.reason);
    function finish(error, value) {
      signal.removeEventListener('abort', aborted);
      socket.off('readable', read);
      socket.off('close', closed);
      socket.off('end', closed);
      if (error) reject(error);
      else resolve(value);
    }
    function read() {
      const chunk = socket.read();
      if (!chunk) return;
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const size = frameSize(buffer);
        if (!size || buffer.length < size) return;
        finish(null, buffer.subarray(0, size));
        if (buffer.length > size) socket.unshift(buffer.subarray(size));
      } catch (error) {
        finish(error);
      }
    }
    signal.addEventListener('abort', aborted, { once: true });
    socket.on('readable', read);
    socket.once('end', closed);
    socket.once('close', closed);
    read();
    if (socket.destroyed || socket.readableEnded) closed();
  });
}

const readBytes = (socket, length, signal) => readFrame(socket, () => length, signal);
const authority = (address, port) => net.isIPv6(address) ? `[${address}]:${port}` : `${address}:${port}`;

async function httpConnect(socket, { address, port }, credentials, signal) {
  const target = authority(address, port);
  const auth = credentials
    ? 'Proxy-Authorization: Basic ' + Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64') + '\r\n'
    : '';
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
  const header = await readFrame(socket, buffer => {
    const end = buffer.indexOf('\r\n\r\n');
    if ((end === -1 ? buffer.length : end + 4) > 8192) throw new Error('Proxy response header is too large.');
    return end === -1 ? 0 : end + 4;
  }, signal);
  const response = header.toString('latin1');
  const status = /^HTTP\/1\.[01] (\d{3})(?= |\r\n)/.exec(response);
  if (status?.[1] === '407') throw new Error('Proxy authentication was refused.');
  if (!status?.[1].startsWith('2') || /\r\n(?:content-length|transfer-encoding):/i.test(response)) {
    throw new Error('Proxy did not establish the CONNECT tunnel.');
  }
}

async function socks5Handshake(socket, credentials, signal) {
  const method = credentials ? 2 : 0;
  socket.write(Buffer.from([5, 1, method]));
  const reply = await readBytes(socket, 2, signal);
  if (reply[0] !== 5 || reply[1] !== method) throw new Error('SOCKS5 authentication method was refused.');
  if (!credentials) return;
  const username = Buffer.from(credentials.username);
  const password = Buffer.from(credentials.password);
  socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]));
  const auth = await readBytes(socket, 2, signal);
  if (auth[0] !== 1 || auth[1] !== 0) throw new Error('SOCKS5 authentication was refused.');
}

async function socks4Connect(socket, host, port, credentials, signal) {
  const request = Buffer.from([4, 1, 0, 0, 0, 0, 0, 1]);
  request.writeUInt16BE(port, 2);
  const ipv4 = net.isIPv4(host);
  if (ipv4) Buffer.from(host.split('.').map(Number)).copy(request, 4);
  const user = Buffer.from((credentials?.username ?? '') + '\0');
  const domain = ipv4 ? Buffer.alloc(0) : Buffer.from(host + '\0');
  socket.write(Buffer.concat([request, user, domain]));
  const reply = await readBytes(socket, 8, signal);
  if (reply[0] !== 0 || reply[1] !== 90) throw new Error('SOCKS4 connection was refused.');
}

async function startChallenge(signal, sockets) {
  const challenge = randomBytes(24);
  const answer = randomBytes(24);
  const address = '127.0.0.1';
  const server = net.createServer(socket => {
    ownSocket(socket, signal, sockets);
    void readBytes(socket, challenge.length, signal).then(received => {
      if (received.equals(challenge)) socket.end(answer);
      else socket.destroy();
    }, () => socket.destroy());
  });
  try {
    await once(server.listen(0, address), 'listening', { signal });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    address, port: server.address().port, close: () => server.close(),
    async verify(socket) {
      socket.write(challenge);
      const received = await readBytes(socket, answer.length, signal);
      if (!received.equals(answer)) throw new Error('Proxy tunnel did not carry the loopback challenge.');
    },
  };
}

/** Verify the configured protocol on one already selected address. */
export async function probeProxyProtocol({ hostname, address, port, protocol, credentials, local, signal }) {
  signal.throwIfAborted();
  const sockets = new Set();
  let challenge;
  try {
    const transport = ownSocket(net.createConnection({ host: address, port }), signal, sockets);
    await once(transport, 'connect', { signal });
    const socket = protocol === 'https:' ? await secureSocket(transport, hostname, signal, sockets) : transport;
    if (protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks:') {
      await socks5Handshake(socket, credentials, signal);
      return;
    }
    challenge = local ? await startChallenge(signal, sockets) : null;
    if (protocol === 'socks4:') {
      const destination = challenge && !net.isIPv4(hostname) ? 'localhost' : challenge?.address ?? hostname;
      await socks4Connect(socket, destination, challenge?.port ?? port, credentials, signal);
    } else {
      const destination = challenge ?? { address, port };
      await httpConnect(socket, destination, credentials, signal);
      if (!challenge) {
        const tunnel = protocol === 'https:' ? await secureSocket(socket, hostname, signal, sockets) : socket;
        await httpConnect(tunnel, destination, credentials, signal);
      }
    }
    await challenge?.verify(socket);
  } finally {
    challenge?.close();
    for (const socket of sockets) socket.destroy();
  }
}
