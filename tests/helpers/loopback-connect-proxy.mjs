import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';

export async function startLoopbackConnectProxy(port = 0) {
  const server = http.createServer();
  const connections = new Set();
  server.on('connection', socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.on('connect', (request, socket, head) => {
    const destination = /^127\.0\.0\.1:(\d+)$/.exec(request.url)?.[1];
    if (!destination) { socket.destroy(); return; }
    const upstream = net.connect(Number(destination), '127.0.0.1');
    socket.once('close', () => upstream.destroy());
    upstream.once('error', () => socket.destroy());
    upstream.once('close', () => socket.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
  });
  await once(server.listen(port, '127.0.0.1'), 'listening');
  const boundPort = server.address().port;
  return { port: boundPort, proxyUrl: 'http://127.0.0.1:' + boundPort, close: async () => {
    if (!server.listening) return;
    for (const socket of connections) socket.destroy();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}
