#!/usr/bin/env node
// A static file server for the repository, for the browser shell:
//
//   node tools/serve.js [--port 8080] [--host 127.0.0.1] [--relay] [--relay-origin ORIGIN ...]
//
// then open http://127.0.0.1:8080/ (the page is web/index.html).
//
// With --relay it is also a WebSocket relay at /relay?host=H&port=P for the
// guest's connections out of the page (src/linux/relay.js, step 7.3): it
// connects to H:P, says "open", and carries bytes both ways. 10.0.2.2, the
// host in QEMU's user networking, is this machine. Anyone who can reach the
// server can connect anywhere through it, so keep it on 127.0.0.1. Pages
// in a browser may use it only from this server and from the origins
// allowed, by default the project's Pages site, so that its page can install
// packages:
//
//   node tools/serve.js --relay, then https://park-brian.github.io/weblinux/web/?relay=ws://127.0.0.1:8080/relay

import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { accept } from './lib/websocket.js';
import { ERRNO } from './lib/connect.js';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.json': 'application/json', '.tar': 'application/x-tar', '.wasm': 'application/wasm', '.md': 'text/plain; charset=utf-8' };
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Origins whose pages may use the relay, besides the server's own. */
export const RELAY_ORIGINS = ['https://park-brian.github.io'];

/** Start serving; resolves to the server once it listens. */
export function serve({ port = 8080, host = '127.0.0.1', root = ROOT, quiet = false, relay = false, relayOrigins = RELAY_ORIGINS, isolated = true } = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') { res.writeHead(302, { location: '/web/' }); res.end(); return; }
    let path = normalize(join(root, decodeURIComponent(url.pathname)));
    if (!path.startsWith(root)) { res.writeHead(403); res.end(); return; }
    let st;
    try { st = statSync(path); if (st.isDirectory()) { path = join(path, 'index.html'); st = statSync(path); } } catch { st = null; }
    if (!st) { res.writeHead(404); res.end('not found'); if (!quiet) console.log(404, url.pathname); return; }
    // Any origin may load it, as from a CDN (tools/browser-shell.js --cross-origin).
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-cache',
      'access-control-allow-origin': '*',
      // Pages of this server may share memory with their workers (web/node-host.js); without, web/isolate.js sees to it, as on GitHub Pages.
      ...(isolated && { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'cross-origin' }) });
    createReadStream(path).pipe(res);
  });
  if (relay) server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://x');
    // A browser says which page asks; a program that is not a browser can connect anywhere anyway.
    const origin = req.headers.origin;
    const allowed = !origin || origin === `http://${req.headers.host}` || relayOrigins.includes(origin);
    if (url.pathname !== '/relay' || !req.headers['sec-websocket-key'] || !allowed) { socket.destroy(); return; }
    relayOne(accept(req, socket), url.searchParams.get('host'), +url.searchParams.get('port'));
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

/** Connect the relay's WebSocket ws to host:port. */
function relayOne(ws, host, port) {
  const tcp = net.connect({ host: host === '10.0.2.2' ? '127.0.0.1' : host, port });
  let open = false;
  tcp.once('connect', () => { open = true; ws.send('open'); });
  tcp.on('data', (b) => ws.send(b));
  tcp.on('end', () => ws.send('end'));
  tcp.on('close', () => ws.close(1000));
  tcp.once('error', (e) => { if (!open) ws.close(4000 + (ERRNO[e.code] ?? 111)); });
  ws.onmessage = (m) => { if (typeof m !== 'string') tcp.write(m); else if (m === 'end') tcp.end(); };
  ws.onclose = () => tcp.destroy();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const origins = args.flatMap((a, i) => (args[i - 1] === '--relay-origin' ? [a] : []));
  const server = await serve({ port: +opt('--port', 8080), host: opt('--host', '127.0.0.1'), relay: args.includes('--relay'), relayOrigins: [...RELAY_ORIGINS, ...origins] });
  const { address, port } = server.address();
  console.log(`serving the repository at http://${address}:${port}/ (the shell is at /web/)`);
}
