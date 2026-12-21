#!/usr/bin/env node
// A static file server for the repository, for the browser shell:
//
//   node tools/serve.js [--port 8080] [--host 127.0.0.1]
//
// then open http://127.0.0.1:8080/ (the page is web/index.html).

import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.json': 'application/json', '.tar': 'application/x-tar', '.wasm': 'application/wasm', '.md': 'text/plain; charset=utf-8' };
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Start serving; resolves to the server once it listens. */
export function serve({ port = 8080, host = '127.0.0.1', root = ROOT, quiet = false } = {}) {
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
      'access-control-allow-origin': '*' });
    createReadStream(path).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const server = await serve({ port: +opt('--port', 8080), host: opt('--host', '127.0.0.1') });
  const { address, port } = server.address();
  console.log(`serving the repository at http://${address}:${port}/ (the shell is at /web/)`);
}
