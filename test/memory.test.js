import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Memory, PROT_READ, PROT_WRITE, PROT_EXEC } from '../src/memory.js';
import { WasmMemory, MemoryPool, BIAS, READABLE, WRITABLE } from '../src/wasm-memory.js';
import { RUNTIME } from '../src/x86/record.js';
import { SharedPages } from '../src/shared.js';

// Every test runs on both back ends, at addresses both can map.
const B = 0x1000000;

for (const [name, Back] of [['sparse', Memory], ['wasm', WasmMemory]]) {
  test(`${name}: pages are allocated on first touch`, () => {
    const m = new Back();
    m.map(B, 1 << 30, PROT_READ | PROT_WRITE); // 1 GB costs nothing until used
    assert.equal(m.pageCount(), 0);
    m.write32(B + 12345678, 0xdeadbeef);
    assert.equal(m.read32(B + 12345678), 0xdeadbeef);
    assert.equal(m.pageCount(), 1);
  });

  test(`${name}: file mappings copy lazily and keep their offset when split`, () => {
    const file = Uint8Array.from({ length: 3 * 4096 }, (_, i) => (i >> 12) + 1);
    const m = new Back();
    m.map(B, 3 * 4096, PROT_READ, file, 0);
    m.protect(B + 0x1000, 4096, PROT_READ | PROT_WRITE); // split into three ranges
    assert.equal(m.vmas.length, 3);
    assert.equal(m.read8(B), 1);
    assert.equal(m.read8(B + 0x1000), 2);
    assert.equal(m.read8(B + 0x2fff), 3);
    m.write8(B + 0x1000, 9);
    assert.throws(() => m.write8(B + 0x2000, 9), /protected/);
  });

  test(`${name}: findFree skips mapped ranges`, () => {
    const m = new Back();
    m.map(B + 0x100000, 0x2000, PROT_READ);
    assert.equal(m.findFree(0x1000, B + 0x100000), B + 0x102000);
    assert.equal(m.findFree(0x1000, B + 0x0ff000), B + 0x0ff000);
    assert.equal(m.findFree(0x2000, B + 0x0ff000), B + 0x102000);
  });

  test(`${name}: unmapped and protected accesses fault`, () => {
    const m = new Back();
    assert.throws(() => m.read8(B + 0x5000), (e) => e.signal === 'SIGSEGV');
    m.map(B + 0x5000, 4096, 0);
    assert.throws(() => m.read8(B + 0x5000), /protected/);
  });

  test(`${name}: widen keeps contents and fills gaps`, () => {
    const m = new Back();
    m.map(B, 4096, PROT_READ);
    m.writeBytes(B, Uint8Array.of(7));
    m.widen(B, 3 * 4096, PROT_WRITE);
    assert.equal(m.read8(B), 7);
    m.write8(B, 8);
    m.write8(B + 0x2000, 9);
    assert.ok(m.canAccess(B, 3 * 4096, PROT_WRITE));
  });

  test(`${name}: unmapping zeroes, remapping reads zero, fork copies`, () => {
    const m = new Back();
    m.map(B, 0x3000, PROT_READ | PROT_WRITE);
    m.write64(B + 0x1ff8, 0x1122334455667788n);
    const child = m.clone();
    m.write8(B, 1);
    assert.equal(child.read64(B + 0x1ff8), 0x1122334455667788n);
    assert.equal(child.read8(B), 0);
    m.unmap(B, 0x3000);
    m.map(B, 0x3000, PROT_READ);
    assert.equal(m.read64(B + 0x1ff8), 0n);
  });

  test(`${name}: shared pages survive splits, unmapping part, and DONTNEED; a file mapping writes the file`, () => {
    const a = new Back(), shared = new SharedPages();
    a.map(B, 3 * 4096, PROT_READ | PROT_WRITE, null, 0, '', shared);
    shared.holder = a;
    const b = a.clone();
    a.protect(B + 4096, 4096, PROT_READ); // split into three
    a.write8(B + 8192, 3);
    a.zero(B, 3 * 4096); // shared pages keep their contents
    a.unmap(B + 8192, 4096); // its page goes to the store on the way out
    b.syncShared();
    assert.equal(b.read8(B + 8192), 3);
    b.write8(B, 7);
    a.syncShared();
    assert.equal(a.read8(B), 7);

    const file = { data: new Uint8Array(6000), contents() { return this.data; }, write(off, d) { this.data.set(d, off); } };
    const f = new SharedPages(file);
    const c = new Back();
    c.map(B, 8192, PROT_READ | PROT_WRITE, file.data, 0, '', f);
    f.holder = c;
    c.write8(B + 5999, 1);
    c.write8(B + 6000, 2); // past the end of the file: not kept
    c.saveShared(B, B + 8192); // msync
    assert.equal(file.data[5999], 1);
    assert.equal(file.data.length, 6000);
  });

  test(`${name}: decoded code on a page is dropped when the page is written or remapped`, () => {
    const m = new Back();
    m.map(B, 0x2000, PROT_READ | PROT_WRITE | PROT_EXEC);
    m.addCode(B + 0xffe, { len: 4 }); // crosses into the second page
    m.write8(B + 0x1000, 0x90);
    assert.equal(m.code.size, 0);
    m.addCode(B + 0x10, { len: 2 });
    m.protect(B + 0x1000, 0x1000, PROT_READ);
    assert.equal(m.code.size, 1);
    m.protect(B, 0x1000, PROT_READ);
    assert.equal(m.code.size, 0);
  });
}

test('wasm: guest addresses are biased into one WebAssembly memory, which grows', () => {
  const m = new WasmMemory();
  const start = m.wasm.buffer.byteLength;
  m.map(0x40000000, 4096, PROT_READ | PROT_WRITE);
  m.write32(0x40000000, 0xcafef00d);
  assert.ok(m.wasm.buffer.byteLength > start);
  assert.equal(new DataView(m.wasm.buffer).getUint32(0x40000000 - BIAS, true), 0xcafef00d);
  assert.throws(() => m.map(0x10000, 4096, PROT_READ), /outside/); // the runtime area
  assert.throws(() => m.map(2 ** 32, 4096, PROT_READ), /outside/);
});

test('a memory grows by little more than its mappings need', () => {
  const m = new WasmMemory();
  for (let at = 1; at <= 12; at++) m.map(at * 0x4000000, 4096, PROT_READ); // 64 MB further each time
  assert.ok(m.wasm.buffer.byteLength <= 13 * 0x4000000, `${m.wasm.buffer.byteLength >> 20} MB`);
});

test('pool: small address spaces share memories in slots at their own addresses', () => {
  const pool = new MemoryPool({ maxMemories: 2, sliceSize: 64 << 20 });
  const a = pool.create(), b = pool.create(), low = pool.create({ low: true });
  assert.equal(pool.memories, 1);
  assert.equal(low.layout.floor, 2 << 20); // slot 0 starts at the bottom
  for (const m of [a, b]) assert.ok(m.layout.floor >= 64 << 20 && m.layout.limit - m.layout.floor === (64 << 20) - RUNTIME.SIZE);
  a.map(a.layout.floor, 4096, PROT_READ | PROT_WRITE);
  b.map(b.layout.floor, 4096, PROT_READ | PROT_WRITE);
  a.write32(a.layout.floor, 1);
  b.write32(b.layout.floor, 2);
  assert.equal(a.read32(a.layout.floor), 1);
  assert.throws(() => a.map(a.layout.limit, 4096, PROT_READ), /outside/);
  b.release();
  const c = pool.create();
  assert.equal(c.layout.floor, b.layout.floor); // the slot is reused, and was zeroed
  c.map(c.layout.floor, 4096, PROT_READ);
  assert.equal(c.read32(c.layout.floor), 0);
});

test('pool: fork copies into the same slot elsewhere, or shares it and swaps on activate', () => {
  const pool = new MemoryPool({ maxMemories: 2, sliceSize: 64 << 20, keep: 0 });
  const p = pool.create();
  const at = p.layout.floor;
  p.map(at, 8192, PROT_READ | PROT_WRITE);
  p.write32(at, 7);
  const kids = [];
  for (let i = 0; i < 5; i++) { const k = p.clone(); k.write32(at + 4096, i); kids.push(k); }
  assert.equal(pool.memories, 2);
  assert.equal(kids[0].resident, true);  // the same slot in a second memory
  assert.equal(kids[1].resident, false); // no memory left: a second tenant of the parent's slot
  for (const k of kids) assert.equal(k.layout.floor, at);
  kids.forEach((k, i) => { k.activate(); assert.equal(k.read32(at), 7); assert.equal(k.read32(at + 4096), i); });
  assert.equal(p.resident, false);
  p.activate();
  assert.equal(p.read32(at + 4096), 0);
  assert.equal(new DataView(p.wasm.buffer).getUint32(at - BIAS, true), 7); // its pages are back in the slot
  kids[3].write32(at, 9); // writes to a tenant that is not resident go to its own pages
  assert.equal(p.read32(at), 7);
  for (const k of kids) k.release();
  assert.equal(p.space.tenants[p.slot].size, 1);
});

test('pool: shared pages follow whichever address space runs, resident in a slot or not', () => {
  const pool = new MemoryPool({ maxMemories: 2, sliceSize: 64 << 20, keep: 0 });
  const p = pool.create();
  const at = p.layout.floor, shared = new SharedPages();
  p.map(at, 8192, PROT_READ | PROT_WRITE, null, 0, '', shared);
  shared.holder = p;
  p.map(at + 8192, 4096, PROT_READ | PROT_WRITE); // private
  p.write32(at, 1);
  const kids = [p.clone(), p.clone(), p.clone()];
  assert.deepEqual(kids.map((k) => k.resident), [true, false, false]);
  kids.forEach((k, i) => {
    k.syncShared(); // as the kernel does before a task runs, then activate()
    k.activate();
    assert.equal(k.read32(at), 1 + i);
    k.write32(at, 2 + i);
    k.write32(at + 4096 + 4 * i, i + 10);
    k.write32(at + 8192, 99);
  });
  p.syncShared();
  p.activate();
  assert.equal(p.read32(at), 4);
  assert.deepEqual([0, 1, 2].map((i) => p.read32(at + 4096 + 4 * i)), [10, 11, 12]);
  assert.equal(p.read32(at + 8192), 0);
  p.write32(at, 5);
  p.release(); // the last holder going saves its pages
  kids[0].syncShared();
  kids[0].activate();
  assert.equal(kids[0].read32(at), 5);
  for (const k of kids) k.release();
});

test('pool: a released slot keeps its regions for the next address space running the same program', () => {
  const pool = new MemoryPool({ maxMemories: 4, sliceSize: 64 << 20 });
  const a = pool.create({ exe: '/bin/a' }), b = pool.create({ exe: '/bin/b' });
  const left = [a, b].map((m) => m.regions = { space: m.space }); // as translate.js leaves them
  a.release();
  b.release();
  assert.equal(pool.memories, 1); // kept, empty
  const c = pool.create({ exe: '/bin/b' }), d = pool.create({ exe: '/bin/c' });
  assert.equal(c.slot, b.slot);
  assert.equal(c.warm, left[1]); // b's regions, passed on
  assert.equal(d.warm, null);
  const e = pool.create({ exe: '/bin/a' });
  assert.equal(e.warm, null); // its slot was given to d, which runs another program
});

test('pool: an address space that outgrows its slot moves to a memory of its own', () => {
  const pool = new MemoryPool({ maxMemories: 2, sliceSize: 64 << 20 });
  const m = pool.create();
  const at = m.layout.floor;
  m.map(at, 4096, PROT_READ | PROT_WRITE);
  m.write32(at, 5);
  assert.ok(m.expand());
  assert.equal(m.slot, null);
  assert.ok(m.layout.limit > 1 << 30);
  assert.equal(m.read32(at), 5);
  assert.equal(pool.shared[0].tenants.every((t) => !t.size), true);
  assert.equal(m.expand(), false);
  const other = pool.create(); // no free memory but a free slot
  assert.notEqual(other.space, m.space);
});

test('pool: a program that outgrew a slot starts in the memory it left, while others keep theirs', () => {
  const pool = new MemoryPool({ maxMemories: 4, sliceSize: 64 << 20, keep: 2 });
  const run = (exe) => { const m = pool.create({ exe }); m.expand(); m.regions = { space: m.space }; m.release(); return m; };
  const a = run('/bin/a'), b = run('/bin/b');
  assert.notEqual(a.space, b.space); // a's was kept for a
  for (const old of [a, b]) {
    const m = pool.create({ exe: old.exe });
    assert.equal(m.slot, null);
    assert.equal(m.space, old.space);
    assert.equal(m.warm?.space, old.space);
  }
  const more = [pool.create({ exe: '/bin/a' }), pool.create({ exe: '/bin/a' })];
  assert.deepEqual(more.map((m) => m.slot === null), [true, false]); // no memory left, so a slot
});

test('pool: a large program gets a memory of its own, or shares one when no more can be made', () => {
  const pool = new MemoryPool({ maxMemories: 2, sliceSize: 64 << 20, keep: 0 });
  const small = pool.create(), big = pool.create({ whole: true }), second = pool.create({ whole: true });
  assert.equal(big.layout.floor, 2 << 20); // where lld links executables that are not position independent
  assert.equal(second.space, big.space);
  assert.equal(small.expand(), true);
  const at = 0x10000000;
  for (const [i, m] of [big, second, small].entries()) { m.activate(); m.map(at, 4096, PROT_READ | PROT_WRITE); m.write32(at, i + 1); }
  for (const [i, m] of [big, second, small].entries()) { m.activate(); assert.equal(m.read32(at), i + 1); }
});

test('wasm: stores made straight into the WebAssembly memory, as translated code makes them, survive fork and slot swaps', () => {
  const pool = new MemoryPool({ maxMemories: 1, sliceSize: 64 << 20 });
  const p = pool.create();
  const at = p.layout.floor + 0x100000;
  const file = Uint8Array.from({ length: 6000 }, (_, i) => i & 0xff);
  p.map(at, 3 * 4096, PROT_READ | PROT_WRITE, file, 0);
  // File contents are in the memory as soon as it is mapped: no first touch.
  assert.equal(p.wasm.buffer.byteLength >= at + 3 * 4096 - BIAS, true);
  assert.equal(new Uint8Array(p.wasm.buffer)[at + 5000 - BIAS], 5000 & 0xff);
  new DataView(p.wasm.buffer).setUint32(at + 8192 - BIAS, 0xfeedface, true); // never went through the page store
  const child = p.clone(); // one memory only: a second tenant of the same slot
  assert.equal(child.resident, false);
  child.activate();
  assert.equal(child.read32(at + 8192), 0xfeedface);
  assert.equal(child.read8(at + 5000), 5000 & 0xff);
  new DataView(child.wasm.buffer).setUint32(at - BIAS, 1, true);
  p.activate();
  assert.equal(p.read32(at), 0x03020100);
  child.activate();
  assert.equal(child.read32(at), 1);
  child.release();
  p.activate();
  p.release();
  assert.ok(new Uint8Array(p.wasm.buffer).subarray(at - BIAS, at - BIAS + 3 * 4096).every((b) => b === 0)); // the slot is clean for the next process
});

test('pool: the permission table follows mappings, code and slot swaps', () => {
  const pool = new MemoryPool({ maxMemories: 1, sliceSize: 64 << 20, keep: 0 });
  const p = pool.create();
  const at = p.layout.floor, RW = READABLE | WRITABLE;
  const table = (m) => [0, 1, 2, 3].map((i) => m.space.u8[m.marksBase() + i]);
  p.map(at, 3 * 4096, PROT_READ | PROT_WRITE | PROT_EXEC);
  assert.deepEqual(table(p), [RW, RW, RW, 0]);
  p.protect(at + 4096, 4096, PROT_READ);
  p.protect(at + 8192, 4096, 0);
  assert.deepEqual(table(p), [RW, READABLE, 0, 0]);
  p.addCodeRange(at + 2, 1); // decoded code: stores exit, loads do not
  assert.deepEqual(table(p), [READABLE, READABLE, 0, 0]);
  p.write8(at + 2, 1);       // the interpreter's store drops it
  assert.deepEqual(table(p), [RW, READABLE, 0, 0]);
  const k = p.clone();       // no memory left: a second tenant, with its own mappings
  k.activate();
  k.unmap(at, 4096);
  assert.deepEqual(table(k), [0, READABLE, 0, 0]);
  p.activate();
  assert.deepEqual(table(p), [RW, READABLE, 0, 0]);
});

for (const [name, Back] of [['sparse', Memory], ['wasm', WasmMemory]]) test(`${name}: reserved addresses keep what was written while they were accessible`, () => {
  const m = new Back();
  m.map(B, 8 * 4096, 0);
  assert.equal(m.vmas[0].used, false);
  m.protect(B + 4096, 4096, PROT_READ | PROT_WRITE);
  m.write32(B + 4096, 7);
  m.protect(B + 4096, 4096, 0);
  const copy = m.clone();
  copy.protect(B, 8 * 4096, PROT_READ);
  assert.equal(copy.read32(B + 4096), 7);
  m.map(B, 8 * 4096, PROT_READ); // over it all: zeros again
  assert.equal(m.read32(B + 4096), 0);
});

test('wasm: a page is in use when any of its bytes is not zero', () => {
  const m = new WasmMemory();
  m.map(B, 64 * 4096, PROT_READ | PROT_WRITE);
  const u8 = () => new Uint8Array(m.wasm.buffer);
  const set = [[0, 0], [1, 63], [2, 64], [5, 2048], [6, 4095], [40, 4032], [63, 4095]]; // [page, offset]
  for (const [p, off] of set) u8()[B + p * 4096 + off - BIAS] = 1;
  assert.equal(m.pageCount(), set.length);
  m.dropPages((B >> 12) + 2, (B >> 12) + 40); // pages 2, 5 and 6
  assert.equal(m.pageCount(), 4);
  assert.equal(u8()[B + 5 * 4096 + 2048 - BIAS], 0);
  m.release();
  assert.ok(u8().subarray(B - BIAS, B + 64 * 4096 - BIAS).every((b) => b === 0));
});
