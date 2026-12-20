import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Memory, PROT_READ, PROT_WRITE, PROT_EXEC } from '../src/memory.js';
import { WasmMemory, BIAS } from '../src/wasm-memory.js';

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
