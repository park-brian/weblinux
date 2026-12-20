import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Memory, PROT_READ, PROT_WRITE } from '../src/memory.js';

test('pages are allocated on first touch', () => {
  const m = new Memory();
  m.map(0x10000, 1 << 30, PROT_READ | PROT_WRITE); // 1 GB costs nothing until used
  assert.equal(m.data.size, 0);
  m.write32(0x10000 + 12345678, 0xdeadbeef);
  assert.equal(m.read32(0x10000 + 12345678), 0xdeadbeef);
  assert.equal(m.data.size, 1);
});

test('file mappings copy lazily and keep their offset when split', () => {
  const file = Uint8Array.from({ length: 3 * 4096 }, (_, i) => (i >> 12) + 1);
  const m = new Memory();
  m.map(0x20000, 3 * 4096, PROT_READ, file, 0);
  m.protect(0x21000, 4096, PROT_READ | PROT_WRITE); // split into three ranges
  assert.equal(m.vmas.length, 3);
  assert.equal(m.read8(0x20000), 1);
  assert.equal(m.read8(0x21000), 2);
  assert.equal(m.read8(0x22fff), 3);
  m.write8(0x21000, 9);
  assert.throws(() => m.write8(0x22000, 9), /protected/);
});

test('findFree skips mapped ranges', () => {
  const m = new Memory();
  m.map(0x100000, 0x2000, PROT_READ);
  assert.equal(m.findFree(0x1000, 0x100000), 0x102000);
  assert.equal(m.findFree(0x1000, 0x0ff000), 0x0ff000);
  assert.equal(m.findFree(0x2000, 0x0ff000), 0x102000);
});

test('unmapped and protected accesses fault', () => {
  const m = new Memory();
  assert.throws(() => m.read8(0x5000), (e) => e.signal === 'SIGSEGV');
  m.map(0x5000, 4096, 0);
  assert.throws(() => m.read8(0x5000), /protected/);
});

test('widen keeps contents and fills gaps', () => {
  const m = new Memory();
  m.map(0x10000, 4096, PROT_READ);
  m.writeBytes(0x10000, Uint8Array.of(7));
  m.widen(0x10000, 3 * 4096, PROT_WRITE);
  assert.equal(m.read8(0x10000), 7);
  m.write8(0x10000, 8);
  m.write8(0x12000, 9);
  assert.ok(m.canAccess(0x10000, 3 * 4096, PROT_WRITE));
});
