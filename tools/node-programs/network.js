// TCP, a local socket, HTTP with keep-alive and chunks, and fetch, inside the guest.
const net = require('node:net'), http = require('node:http'), dns = require('node:dns');
const once = require('node:events').once;
(async () => {
  for (const where of [{ port: 0, host: '127.0.0.1' }, { path: `${process.cwd()}/s.sock` }]) {
    const server = net.createServer((s) => { s.on('data', (d) => s.write(d.toString().toUpperCase())); s.on('end', () => s.end('bye')); }).listen(where);
    await once(server, 'listening');
    const c = net.connect(where.path ? where : server.address());
    c.write('hello ');
    c.end('there');
    let got = '';
    for await (const d of c) got += d;
    console.log(got);
    server.close();
    await once(server, 'close');
  }
  let connections = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/big') { res.writeHead(200, { 'x-a': ['1', '2'] }); for (let i = 0; i < 100; i++) res.write('x'.repeat(1000)); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ method: req.method, url: req.url, body, type: req.headers['content-type'] }));
  }).on('connection', () => connections++).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`, agent = new http.Agent({ keepAlive: true });
  for (const p of ['/one', '/two?x=1']) {
    const req = http.request(base + p, { method: 'PUT', agent });
    req.end('data');
    const [res] = await once(req, 'response');
    let text = '';
    for await (const c of res) text += c;
    console.log(res.statusCode, text);
  }
  console.log(connections);
  const r = await fetch(`${base}/three`, { method: 'POST', body: JSON.stringify({ a: 1 }), headers: { 'content-type': 'application/json' } });
  console.log(r.status, r.headers.get('content-type'), await r.json());
  console.log((await (await fetch(`${base}/big`)).text()).length);
  try { await fetch('http://127.0.0.1:9999/'); } catch (e) { console.log(e.message, e.cause?.code); }
  console.log(await dns.promises.lookup('localhost', 4));
  agent.destroy();
  server.closeAllConnections();
  server.close(() => console.log('closed'));
})();
