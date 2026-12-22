// Node's start, hashing, compression, a child process, a worker and a server.
const { createHash } = require('node:crypto');
const { execSync } = require('node:child_process');
const { get, createServer } = require('node:http');
const { gzipSync, gunzipSync } = require('node:zlib');
const { Worker } = require('node:worker_threads');

console.log(createHash('sha256').update('x').digest('hex'), String(gunzipSync(gzipSync('zz'))), String(execSync('echo child')).trim());
new Worker('require("worker_threads").parentPort.postMessage(6 * 7)', { eval: true }).on('message', (m) => {
  console.log('worker', m);
  const server = createServer((req, res) => res.end(`hello ${req.url}`)).listen(0, '127.0.0.1', () => {
    get({ port: server.address().port, path: '/x', agent: false }, (res) => res.on('data', (d) => { console.log(String(d)); server.close(); }));
  });
});
