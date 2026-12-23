// The parts of hosted node (src/node/) that run anywhere, against node itself.
// The rest runs in a browser: tools/browser-node.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import v8 from 'node:v8';
import zlib from 'node:zlib';
import { inspect } from 'node:util';
import { Stream, crc32, INFLATE, GUNZIP, DEFLATE, GZIP, DEFLATERAW, INFLATERAW } from '../src/node/zlib.js';
import { Digest, Hmac, digestNames, pbkdf2, hkdf, scrypt } from '../src/node/hash.js';
import { Reader, Writer } from '../src/node/serialize.js';
import { transformModule } from '../src/node/transform.js';
import { nodeLibFiles } from '../tools/build-node-lib.js';

/** Data that compresses well, not at all, and none. */
const text = Buffer.from(Array.from({ length: 20000 }, (_, i) => `line ${i * 7919 % 1000} of ${i % 13}\n`).join(''));
const SAMPLES = { text, short: text.subarray(0, 100), random: crypto.randomBytes(100_000), run: Buffer.alloc(200_000, 97), empty: Buffer.alloc(0) };

/** Pass `input` through a stream in pieces, with room for only so much output at a time, as node's streams do. */
function pump(stream, input, inSize, outSize) {
  const out = [];
  for (let at = 0; ; at += inSize) {
    const last = at + inSize >= input.length;
    let part = input.subarray(at, at + inSize);
    for (;;) {
      const room = new Uint8Array(outSize);
      const [outLeft, inLeft] = stream.step(part, last ? 4 /* Z_FINISH */ : 0, room);
      out.push(room.subarray(0, outSize - outLeft));
      part = part.subarray(part.length - inLeft);
      if (outLeft) break;
    }
    if (last) return Buffer.concat(out);
  }
}

test('hosted node: inflate reads what zlib writes, in pieces of any size', () => {
  const formats = { gzip: [GUNZIP, zlib.gzipSync], deflate: [INFLATE, zlib.deflateSync], raw: [INFLATERAW, zlib.deflateRawSync], stored: [GUNZIP, (b) => zlib.gzipSync(b, { level: 0 })] };
  for (const [what, data] of Object.entries(SAMPLES)) {
    for (const [format, [mode, compress]] of Object.entries(formats)) {
      for (const [inSize, outSize] of [[1e9, 65536], [16384, 16384], [7, 1000]]) {
        assert.ok(pump(new Stream(mode), compress(data), inSize, outSize).equals(data), `${format} of ${what}, ${inSize} in, ${outSize} out`);
      }
    }
  }
  const two = Buffer.concat([zlib.gzipSync('ab'), zlib.gzipSync('cd')]);
  assert.equal(pump(new Stream(GUNZIP), two, 5, 100).toString(), 'abcd'); // members one after another
});

test('hosted node: zlib reads what deflate writes', () => {
  for (const [what, data] of Object.entries(SAMPLES)) {
    for (const [mode, expand] of [[GZIP, zlib.gunzipSync], [DEFLATE, zlib.inflateSync], [DEFLATERAW, zlib.inflateRawSync]]) {
      for (const level of [-1, 1, 9]) assert.ok(expand(pump(new Stream(mode, level), data, 16384, 16384)).equals(data), `${what}, mode ${mode}, level ${level}`);
    }
  }
  assert.equal(crc32(text), zlib.crc32(text));
});

test('hosted node: digests, HMACs and key derivation match OpenSSL', () => {
  const hex = (b) => Buffer.from(b).toString('hex');
  for (const name of digestNames) {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 111, 112, 127, 128, 129, 10_003]) {
      const data = crypto.randomBytes(length), key = data.subarray(0, 200);
      const digest = new Digest(name);
      for (let i = 0; i < length; i += 37) digest.update(data.subarray(i, i + 37));
      assert.equal(hex(digest.digest()), crypto.createHash(name).update(data).digest('hex'), `${name} of ${length} bytes`);
      assert.equal(hex(new Hmac(name, key).update(data).digest()), crypto.createHmac(name, key).update(data).digest('hex'), `HMAC-${name} of ${length} bytes`);
    }
  }
  const [password, salt] = [Buffer.from('password'), Buffer.from('salt')];
  assert.equal(hex(pbkdf2('sha512', password, salt, 100, 100)), hex(crypto.pbkdf2Sync(password, salt, 100, 100, 'sha512')));
  assert.equal(hex(hkdf('sha256', password, salt, Buffer.from('info'), 70)), hex(crypto.hkdfSync('sha256', password, salt, 'info', 70)));
  assert.equal(hex(scrypt(password, salt, 1024, 8, 2, 64)), hex(crypto.scryptSync(password, salt, 64, { N: 1024, r: 8, p: 2 })));
});

// node's own copy of the parser that the transform uses.
const acorn = (() => {
  const module = { exports: {} };
  const warned = process.emitWarning;
  process.emitWarning = () => {}; // process.binding is deprecated
  const source = process.binding('natives')['internal/deps/acorn/acorn/dist/acorn'];
  process.emitWarning = warned;
  new Function('exports', 'module', source)(module.exports, module);
  return module.exports;
})();

/** Evaluate a module as hosted node does. Returns its exports, and the names exported before it ran. */
function evaluate(source, imports = []) {
  const { code } = transformModule(acorn, source);
  const out = {}, setters = [];
  const body = (0, eval)(code)(
    (name, v) => { out[name] = v; },
    (v, ...pairs) => { for (let i = 0; i < pairs.length; i += 2) out[pairs[i]] = pairs[i + 1]; return v; },
    (f) => Object.defineProperty(f, 'name', { value: 'default' }), { url: 'file:///m.mjs' }, () => {}, setters);
  body.next();
  const early = Object.keys(out).sort();
  setters.forEach((set, i) => set(imports[i]));
  body.next();
  return { out, early };
}

test('hosted node: an ES module\'s exports follow its variables', () => {
  assert.deepEqual(evaluate('export let a = 1, b = 2; a = b = 5; export function f() { a++; } f(); export { a as z };').out.z, 6);
  assert.deepEqual({ ...evaluate('var va = 3; var Oa = { ...{ q: 1 } }; export { va as default, Oa as parsers };').out }, { default: 3, parsers: { q: 1 } });
  assert.deepEqual(evaluate('export let a; for (a of [1, 2]); ({ a } = { a: a + 7 });').out.a, 9);
  assert.deepEqual(evaluate('let i = 0; export { i }; { let i = 5; i++; } i += 2; for (i = 0; i < 3; i++);').out.i, 3);
  assert.deepEqual(evaluate('export default import.meta.url').out.default, 'file:///m.mjs');
});

test('hosted node: functions and vars are exported before a module runs, for cycles', () => {
  const { early, out } = evaluate('export default function () { return v; } export { v }; var v = 1; export const c = 2;');
  assert.deepEqual(early, ['default', 'v']);
  assert.equal(out.default(), 1);
  assert.equal(out.default.name, 'default');
});

test('hosted node: imports are read where they are used', () => {
  const { out } = evaluate('import d, { x as y } from "m"; export { y }; export const g = () => { let { p, ...rest } = y; return [d, p, rest]; };', [1, { p: 2, t: 3 }]);
  assert.deepEqual(out.g(), [1, 2, { t: 3 }]);
});

test('node-lib: each module becomes a function; large and rare ones a file of their own', () => {
  const sources = { fs: 'module.exports = 1;', 'internal/bootstrap/realm': 'return process;', 'internal/http2/core': 'x', 'internal/deps/v8/tools/csvparser': 'x', big: ' '.repeat(500_000) };
  const files = new Map(nodeLibFiles({ facts: { natives: Object.keys(sources), versions: { node: '22.0.0' } }, sources }));
  assert.deepEqual([...files.keys()], ['lib.js', 'internal-http2-core.lib.js', 'big.lib.js']);
  const self = {};
  new Function('self', files.get('lib.js'))(self);
  assert.deepEqual(Object.keys(self.nodeLib.modules), ['fs', 'internal/bootstrap/realm']);
  assert.equal(self.nodeLib.modules['internal/bootstrap/realm']('p'), 'p');
  assert.deepEqual(self.nodeLib.lazy, { 'internal/http2/core': 'internal-http2-core.lib.js', big: 'big.lib.js' });
});

test('hosted node: values are written as V8 writes them, and read back', () => {
  const cycle = { a: 1 };
  cycle.self = cycle;
  const shared = new Uint8Array([1, 2, 3, 4]).buffer;
  const values = [undefined, null, true, 0, -0, -1, 2 ** 31 - 1, 2 ** 31, 1.5, NaN, 10n, -(2n ** 70n), 0n, '', 'abc', 'é', '日本', 'x日',
    { a: 1, 2: 'b', c: { d: [] } }, [1, 'two', , 4], [1, 2], Object.assign([1], { extra: true }), new Date(5), /a+/gi, cycle, [cycle, cycle], // eslint-disable-line no-sparse-arrays
    new Map([[1, { a: 2 }], ['k', new Set([1, 'x'])]]), Object(1), Object('s'), Object(false), Object(3n),
    shared, new Uint8Array(shared, 1, 2), [new Uint16Array(shared), new DataView(shared, 2)], new Float64Array([1.5, 2]),
    new TypeError('bad', { cause: { code: 1 } }), new class Point { constructor() { this.x = 1; } }()];
  for (const v of values) {
    const real = new v8.Serializer(), w = new Writer();
    real.writeHeader(); real.writeValue(v);
    w.header(); w.value(v);
    const bytes = real.releaseBuffer();
    if (!(v instanceof Error)) assert.equal(Buffer.from(w.bytes()).toString('hex'), bytes.toString('hex'), inspect(v)); // V8 versions differ in the order of an error's parts
    const d = new v8.Deserializer(bytes), r = new Reader(bytes);
    d.readHeader(); r.header();
    assert.deepStrictEqual(r.value(), d.readValue());
    const back = new Reader(w.bytes());
    back.header();
    const got = back.value();
    if (v instanceof Error) assert.deepEqual([got.constructor, got.message, got.cause, got.stack], [TypeError, 'bad', { code: 1 }, v.stack]);
  }
  for (const v of [() => 1, Symbol('s'), { f() {} }, new WeakMap(), Promise.resolve()]) assert.throws(() => new Writer().value(v), /could not be cloned/);
});
