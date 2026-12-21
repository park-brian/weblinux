import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Module, Code, OP, uleb, sleb } from '../src/wasm/encode.js';

test('LEB128', () => {
  assert.deepEqual(uleb(0), [0]);
  assert.deepEqual(uleb(624485), [0xe5, 0x8e, 0x26]);
  assert.deepEqual(sleb(-1), [0x7f]);
  assert.deepEqual(sleb(63), [0x3f]);
  assert.deepEqual(sleb(64), [0xc0, 0x00]);
  assert.deepEqual(sleb(-123456), [0xc0, 0xbb, 0x78]);
  assert.deepEqual(sleb(-(2n ** 63n)), [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7f]);
  // Numbers take a 32-bit fast path: it agrees with BigInt at its edges.
  for (const n of [0x7f, 0x80, 0x7fffffff, 0x80000000, 0xffffffff, 2 ** 32, 2 ** 53 - 1]) assert.deepEqual(uleb(n), uleb(BigInt(n)), `uleb ${n}`);
  for (const n of [-64, -65, 2 ** 31 - 1, -(2 ** 31), 2 ** 31, -(2 ** 31) - 1, 2 ** 40]) assert.deepEqual(sleb(n), sleb(BigInt(n)), `sleb ${n}`);
  assert.deepEqual(new Code().i32Const(0xffffffff).b, new Code().i32Const(-1).b);
  assert.deepEqual(new Code().i64Const(2 ** 40).b, new Code().i64Const(2n ** 40n).b);
});

test('arithmetic, locals, loops and i64', async () => {
  const m = new Module();
  // sum(n) = 1 + 2 + ... + n, in i64
  const t = m.type(['i64'], ['i64']);
  const f = m.func(t, ['i64'], (c) => c
    .block().loop()
    .localGet(0).op(OP.i64_eqz).brIf(1)
    .localGet(1).localGet(0).op(OP.i64_add).localSet(1)
    .localGet(0).i64Const(1).op(OP.i64_sub).localSet(0)
    .br(0).end().end()
    .localGet(1));
  m.export('sum', 'func', f);
  const bytes = m.bytes();
  assert.ok(WebAssembly.validate(bytes));
  const { instance } = await WebAssembly.instantiate(bytes);
  assert.equal(instance.exports.sum(100000n), 5000050000n);
});

test('memory, data segments, imports and globals', async () => {
  const m = new Module();
  const logT = m.type(['i32'], []);
  const log = m.importFunc('env', 'log', logT);
  m.importMemory('env', 'mem', { min: 1 });
  const g = m.global('i32', true, 7);
  m.data([1, 2, 3, 4], { offset: 16 });
  const f = m.func(m.type([], ['i32']), [], (c) => c
    .i32Const(0).mem('i32_load', 16).call(log)
    .i32Const(32).i64Const(-1n).mem('i64_store')
    .globalGet(g).i32Const(1).op(OP.i32_add).globalSet(g)
    .globalGet(g));
  m.export('run', 'func', f);
  const mem = new WebAssembly.Memory({ initial: 1 });
  const seen = [];
  const { instance } = await WebAssembly.instantiate(m.bytes(), { env: { log: (v) => seen.push(v >>> 0), mem } });
  assert.equal(instance.exports.run(), 8);
  assert.deepEqual(seen, [0x04030201]);
  assert.equal(new BigUint64Array(mem.buffer, 32, 1)[0], 2n ** 64n - 1n);
});

test('tables, passive elements and tail calls', async () => {
  const m = new Module();
  const t = m.type(['i32'], ['i32']);
  m.table({ min: 4 });
  const dbl = m.func(t, [], (c) => c.localGet(0).i32Const(1).op(OP.i32_shl));
  // count(n): tail-calls itself through the table n times, then doubles.
  const count = m.func(t, [], (c) => c
    .localGet(0).op(OP.i32_eqz).if().i32Const(21).localGet(0).returnCall(dbl).end()
    .localGet(0).i32Const(1).op(OP.i32_sub).i32Const(1).returnCallIndirect(t));
  m.elem([dbl, count], { offset: 0 });
  m.elem([dbl], { mode: 'passive' });
  m.export('count', 'func', count);
  const bytes = m.bytes();
  assert.ok(WebAssembly.validate(bytes));
  const { instance } = await WebAssembly.instantiate(bytes);
  // A million tail calls do not grow the stack.
  assert.equal(instance.exports.count(1_000_000), 0);
});

test('v128', async () => {
  const m = new Module();
  m.memory({ min: 1 });
  const f = m.func(m.type([], ['i32']), [], (c) => c
    .i32Const(0).i32Const(0).simd('v128_load').i32Const(16).simd('v128_load').simd('i32x4_add').simd('v128_store')
    .i32Const(0).mem('i32_load', 12));
  m.export('run', 'func', f);
  m.export('mem', 'memory', 0);
  const { instance } = await WebAssembly.instantiate(m.bytes());
  const u32 = new Uint32Array(instance.exports.mem.buffer, 0, 8);
  u32.set([1, 2, 3, 4, 10, 20, 30, 40]);
  assert.equal(instance.exports.run(), 44);
});

test('Code chains standalone', () => {
  assert.deepEqual(new Code().i32Const(-1).op(OP.drop).b, [0x41, 0x7f, 0x1a]);
});

test('function names go in the name section', () => {
  const m = new Module();
  m.funcName(m.func(m.type([], []), [], () => {}), 'f');
  const [names] = WebAssembly.Module.customSections(new WebAssembly.Module(m.bytes()), 'name');
  assert.deepEqual([...new Uint8Array(names)], [1, 4, 1, 0, 1, 0x66]); // function names: one, index 0, "f"
});
