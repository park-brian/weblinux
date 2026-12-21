import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { runProgramAsync } from '../src/index.js';
import { relayConnector } from '../src/linux/relay.js';
import { HostFS } from '../tools/lib/hostfs.js';
import { hostConnect } from '../tools/lib/connect.js';
import { serve } from '../tools/serve.js';

// The guest reaches this machine at 10.0.2.2: an echo server that upper-cases, and a port nobody listens on.
const python = '/usr/bin/python3';
const script = (port, closed) => `import socket, asyncio
s = socket.create_connection(('10.0.2.2', ${port}))
s.sendall(b'blocking\\n')
print(s.makefile().readline().strip(), s.getsockname()[0], s.getpeername() == ('10.0.2.2', ${port}))
s.close()
async def main():
    r, w = await asyncio.open_connection('10.0.2.2', ${port})
    w.write(b'non-blocking\\n'); await w.drain()
    print((await r.readline()).decode().strip())
    w.close()
asyncio.run(main())
try: socket.create_connection(('10.0.2.2', ${closed}))
except ConnectionRefusedError: print('refused')
`;

async function withEcho(fn) {
  const echo = net.createServer((c) => c.on('data', (d) => c.write(d.toString().toUpperCase())));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const closedPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  try { await fn(echo.address().port, closedPort); } finally { echo.close(); }
}

const run = async (port, closed, connect) => {
  const r = await runProgramAsync({ path: python, argv: [python, '-c', script(port, closed)], fs: new HostFS('/'), cwd: '/tmp', connect, maxInstructions: 1e9 });
  return new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr);
};
const expected = 'BLOCKING 10.0.2.15 True\nNON-BLOCKING\nrefused\n';

test('relay: connections leave the guest through the host', { skip: !existsSync(python) && 'no python3' }, () => withEcho(async (port, closed) => {
  assert.equal(await run(port, closed, (a, events) => hostConnect({ ...a, ip: '127.0.0.1' }, events)), expected);
}));

test('relay: and through the development server\'s WebSocket relay', { skip: !existsSync(python) && 'no python3' }, () => withEcho(async (port, closed) => {
  const server = await serve({ port: 0, quiet: true, relay: true });
  try {
    assert.equal(await run(port, closed, relayConnector(`ws://127.0.0.1:${server.address().port}/relay`)), expected);
  } finally { server.close(); server.closeAllConnections?.(); }
}));

test('the relay answers pages only from its own origin and the ones allowed', async () => {
  const server = await serve({ port: 0, quiet: true, relay: true, relayOrigins: ['https://allowed.example'] });
  const { port } = server.address();
  const upgrade = (origin) => new Promise((resolve) => {
    const req = http.request({ port, host: '127.0.0.1', path: '/relay?host=10.0.2.2&port=1', headers: {
      connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...(origin && { origin }) } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('error', () => resolve('refused'));
    req.end();
  });
  try {
    assert.deepEqual(await Promise.all([undefined, `http://127.0.0.1:${port}`, 'https://allowed.example', 'https://elsewhere.example'].map(upgrade)),
      [101, 101, 101, 'refused']);
  } finally { server.closeAllConnections(); server.close(); }
});
