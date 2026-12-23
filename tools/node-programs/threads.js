// Worker threads: data, errors, exits, shared memory, ports, and a synchronous answer.
const { Worker, isMainThread, parentPort, workerData, threadId, MessageChannel, receiveMessageOnPort, BroadcastChannel } = require('node:worker_threads');
const once = require('node:events').once;
if (!isMainThread) {
  const { job } = workerData;
  if (job === 'sum') {
    parentPort.on('message', (m) => {
      if (m === 'stop') { parentPort.close(); return; }
      parentPort.postMessage({ id: threadId, sum: m.list.reduce((a, b) => a + b, 0), when: m.when, back: m.bytes }, [m.bytes.buffer]);
    });
  } else if (job === 'throw') throw Object.assign(new RangeError('from the thread'), { extra: 1 });
  else if (job === 'exit') { console.log('printed by the thread'); process.exit(3); } else if (job === 'sync') {
    const { port, flag } = workerData;
    port.on('message', (m) => { port.postMessage({ answer: m * 2 }); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); });
  } else if (job === 'spin') for (;;) Atomics.add(workerData.flag, 0, 1);
  else if (job === 'fs') { const fs = require('fs'); fs.writeFileSync('t', 'x'.repeat(100000)); parentPort.postMessage([fs.readFileSync('t').length, require('child_process').execSync('echo child').toString(), process.cwd() === workerData.cwd]); }
} else (async () => {
  const start = (job, more = {}, transferList = []) => new Worker(__filename, { workerData: { job, ...more }, transferList });
  const sum = start('sum');
  await once(sum, 'online');
  const bytes = new Uint8Array([1, 2, 3]);
  sum.postMessage({ list: [1, 2, 3], when: new Date(0), bytes }, [bytes.buffer]);
  console.log(bytes.length, (await once(sum, 'message'))[0]);
  sum.postMessage({ list: new Array(300000).fill(1), bytes: new Uint8Array(5e6) });
  const [big] = await once(sum, 'message');
  console.log(big.sum, big.back.length);
  sum.postMessage('stop');
  console.log(await once(sum, 'exit'));
  const [error] = await once(start('throw'), 'error');
  console.log(error.name, error.message, error.extra, error instanceof RangeError);
  console.log(await once(start('exit'), 'exit'));
  const { port1, port2 } = new MessageChannel(), flag = new Int32Array(new SharedArrayBuffer(4));
  const sync = start('sync', { port: port2, flag }, [port2]);
  for (const n of [21, 4]) {
    Atomics.store(flag, 0, 0);
    port1.postMessage(n);
    Atomics.wait(flag, 0, 0, 5000);
    console.log(receiveMessageOnPort(port1), receiveMessageOnPort(port1));
  }
  console.log(await sync.terminate());
  const counter = new Int32Array(new SharedArrayBuffer(4)), spin = start('spin', { flag: counter });
  while (!Atomics.load(counter, 0)) await new Promise((r) => setTimeout(r, 5));
  console.log(await spin.terminate(), counter[0] > 0);
  console.log((await once(start('fs', { cwd: process.cwd() }), 'message'))[0]);
  const all = await Promise.all([1, 2, 3, 4].map(async (n) => { const w = start('sum'); w.postMessage({ list: [n, n], bytes: new Uint8Array(1) }); const [m] = await once(w, 'message'); await w.terminate(); return m.sum; }));
  console.log(all);
  const inline = new Worker('const { parentPort } = require("worker_threads"); const b = new BroadcastChannel("news"); b.onmessage = (e) => { parentPort.postMessage(e.data); b.close(); }; parentPort.postMessage("ready")', { eval: true });
  await once(inline, 'message');
  const news = new BroadcastChannel('news');
  news.postMessage({ hello: [1] });
  console.log((await once(inline, 'message'))[0]);
  news.close();
  const map = new Map([['a', { b: 1 }]]);
  console.log(structuredClone(map), require('v8').deserialize(require('v8').serialize({ map, buffer: Buffer.from('ab') })));
  try { structuredClone({ f() {} }); } catch (e) { console.log(e.name, e.message, e.code); }
})();
