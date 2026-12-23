// Buffers, streams, compression, hashes, URLs, text and printing.
const { pipeline } = require('node:stream/promises'), { Readable, Transform } = require('node:stream');
const fs = require('node:fs'), zlib = require('node:zlib'), crypto = require('node:crypto'), util = require('node:util'), vm = require('node:vm'), path = require('node:path');
(async () => {
  const b = Buffer.from('héllo wörld');
  console.log(b, b.toString('base64'), b.toString('latin1'), b.indexOf('w'), b.readUInt32BE(1), Buffer.concat([b, Buffer.alloc(2)]).length, Buffer.from('ff0', 'hex'));
  fs.writeFileSync('big.txt', Array.from({ length: 50000 }, (_, i) => `row ${i}`).join('\n'));
  await pipeline(fs.createReadStream('big.txt'), zlib.createGzip(), fs.createWriteStream('big.gz'));
  const sum = crypto.createHash('sha256');
  await pipeline(fs.createReadStream('big.gz'), zlib.createGunzip(), new Transform({ transform(c, e, cb) { cb(null, c.toString().toUpperCase()); } }), sum);
  console.log(sum.digest('hex'), crypto.createHmac('sha1', 'k').update('d').digest('base64'), crypto.randomUUID().length);
  console.log((await fs.promises.readdir('.', { withFileTypes: true })).filter((d) => d.name.startsWith('big')).map((d) => [d.name, d.isFile()]));
  let n = 0;
  for await (const line of require('node:readline').createInterface({ input: fs.createReadStream('big.txt') })) n += line.length;
  console.log(n, await Readable.from([1, 2, 3]).map((x) => x * 2).toArray());
  class Point { #hidden = 1; constructor() { this.x = 1; this.self = this; } get y() { return 2; } }
  console.log(util.inspect({ p: new Point(), m: new Map([[{ a: 1 }, new Set([1, 'x'])]]), f: function named() {}, d: new Date(0), r: /x/g, n: null, big: 10n, s: Symbol('s'), long: 'x'.repeat(120), nested: { a: { b: { c: {} } } } }, { depth: 3 }));
  console.log(new URL('../b?q=1&r=é#h', 'https://user@例え.jp:8080/a/c/').href, path.relative('/a/b/c', '/a/d'), new TextDecoder('utf-16le').decode(new Uint8Array([104, 0, 105, 0])));
  const context = vm.createContext({ out: [], console });
  vm.runInContext('var seen = typeof process; out.push(seen, 1 + 1); globalThis.z = 3', context);
  console.log(context.out, context.z, context.seen, vm.runInNewContext('a + 1', { a: 1 }));
  console.log(structuredClone({ a: new Date(5), b: [new Uint8Array(3)] }), util.format('%s %d %j %o', 'a', 1.5, { x: 1 }, [1]));
  console.table([{ a: 1, b: 2 }]);
  try { fs.readFileSync('/no/such'); } catch (e) { console.log(e.message, e.errno, e.code); }
  try { JSON.parse('{'); } catch (e) { console.log(e.name); }
})();
