import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CPU } from '../src/x86/cpu.js';
import { Memory } from '../src/memory.js';
import { WasmMemory, MemoryPool, BIAS } from '../src/wasm-memory.js';
import { writeRecord, readRecord, recordOffset, R, RECORD_SIZE, RUNTIME } from '../src/x86/record.js';

let seed = 12345;
const rnd32 = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
const rnd64 = () => (BigInt(rnd32()) << 32n) | BigInt(rnd32());

function randomCpu() {
  const c = new CPU(new Memory());
  for (let i = 0; i < 16; i++) c.r[i] = rnd64();
  c.rip = rnd32() * 4096 + (rnd32() & 0xfff);
  c.flags = (rnd32() & 0xcd5) | 0x202;
  c.fsBase = rnd64();
  c.gsBase = rnd64();
  for (let i = 0; i < 256; i++) c.xmm[i] = rnd32() & 0xff;
  c.mxcsr = rnd32() & 0xffbf;
  // x87: a few values pushed, a control word, flags in the status word.
  const fx = c.fxImage();
  const dv = new DataView(fx.buffer);
  dv.setUint16(0, 0x037f ^ (rnd32() & 0x0c00), true);
  dv.setUint16(2, (rnd32() & 0x4700) | ((rnd32() & 7) << 11), true);
  fx[4] = rnd32() & 0xff;
  for (let i = 0; i < 8; i++) for (let j = 0; j < 10; j++) fx[32 + 16 * i + j] = rnd32() & 0xff;
  c.loadFxImage(fx);
  return c;
}

const state = (c) => ({ r: [...c.r], rip: c.rip, flags: c.flags, fs: c.fsBase, gs: c.gsBase, fx: [...c.fxImage()] });

test('a round trip through a CPU record leaves every register unchanged', () => {
  const buf = new Uint8Array(RECORD_SIZE + 64);
  for (let n = 0; n < 200; n++) {
    const a = randomCpu();
    writeRecord(a, buf, 32);
    const b = new CPU(new Memory());
    readRecord(b, buf, 32);
    assert.deepEqual(state(b), state(a));
  }
});

test('records sit at fixed offsets: what translated code will read', () => {
  const a = randomCpu();
  const buf = new Uint8Array(RECORD_SIZE);
  writeRecord(a, buf, 0);
  const dv = new DataView(buf.buffer);
  assert.equal(dv.getBigUint64(R.GPR + 8 * 4, true), a.r[4]);
  assert.equal(Number(dv.getBigUint64(R.RIP, true)), a.rip);
  assert.equal(dv.getUint32(R.FX + 24, true), a.mxcsr);
  assert.deepEqual([...buf.subarray(R.FX + 160, R.FX + 176)], [...a.xmm.subarray(0, 16)]);
  assert.ok(recordOffset(RUNTIME.MAX_RECORDS) <= RUNTIME.LOOKUP);
});

test('the runtime area is the bottom of each address space', () => {
  const m = new WasmMemory();
  const ra = m.runtimeArea();
  assert.equal(ra.base, m.layout.runtimeArea - BIAS);
  assert.equal(ra.base + RUNTIME.SIZE, m.layout.floor - BIAS);
  const pool = new MemoryPool({ sliceSize: 64 << 20 });
  const a = pool.create(), b = pool.create();
  assert.equal(b.runtimeArea().base - a.runtimeArea().base, 64 << 20);
  assert.ok(a.runtimeArea().u8.length >= b.runtimeArea().base + RUNTIME.SIZE);
  assert.ok(new Memory().runtimeArea().u8.length >= recordOffset(RUNTIME.MAX_RECORDS));
});
