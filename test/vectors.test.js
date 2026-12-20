// Replays the per-instruction vectors that tools/gen-vectors.js recorded
// from the real processor: each case sets the whole state, runs one
// instruction in the interpreter, and compares every register, the defined
// flags, MXCSR (without its exception flags), xmm0-15 and the memory window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Memory, PAGE_SIZE } from '../src/memory.js';
import { CPU } from '../src/x86/cpu.js';

const dir = new URL('vectors/', import.meta.url);
const CODE = 0x7000000;
const FLAGS = 0xcd5; // CF PF AF ZF SF DF OF

const fromHex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

function runCase(t, c, memBase) {
  const mem = new Memory();
  mem.map(CODE, PAGE_SIZE, 5);
  mem.writeBytes(CODE, fromHex(t.bytes));
  mem.map(memBase, 2 * PAGE_SIZE, 3);
  if (c.mem) mem.writeBytes(memBase, fromHex(c.mem));
  const cpu = new CPU(mem);
  c.r.forEach((v, i) => { cpu.r[i] = BigInt('0x' + v); });
  const inFlags = parseInt(c.f, 16);
  cpu.flags = inFlags;
  cpu.mxcsr = c.m ? parseInt(c.m, 16) : 0x1f80;
  for (const [k, v] of Object.entries(c.x ?? {})) cpu.xmm.set(fromHex(v), 16 * Number(k));
  cpu.rip = CODE;
  cpu.step();

  const diffs = [];
  const o = c.out;
  for (let i = 0; i < 16; i++) {
    const want = o.r?.[i] ?? c.r[i];
    const got = cpu.r[i].toString(16);
    if (got !== want) diffs.push(`r${i} ${got} want ${want}`);
  }
  const defined = FLAGS & ~(c.u ?? 0);
  const wantFlags = o.f ? parseInt(o.f, 16) : inFlags;
  if ((cpu.flags & defined) !== (wantFlags & defined)) diffs.push(`flags ${cpu.flags.toString(16)} want ${wantFlags.toString(16)} (defined ${defined.toString(16)})`);
  const wantMx = o.m ? parseInt(o.m, 16) : cpu.mxcsr === undefined ? 0 : (c.m ? parseInt(c.m, 16) : 0x1f80);
  if ((cpu.mxcsr & ~0x3f) !== (wantMx & ~0x3f)) diffs.push(`mxcsr ${cpu.mxcsr.toString(16)} want ${wantMx.toString(16)}`);
  for (let k = 0; k < 16; k++) {
    const want = o.x?.[k] ?? c.x?.[k] ?? '0'.repeat(32);
    const got = Buffer.from(cpu.xmm.subarray(16 * k, 16 * k + 16)).toString('hex');
    if (got !== want) diffs.push(`xmm${k} ${got} want ${want}`);
  }
  if (c.mem) {
    const win = c.mem.length / 2;
    const got = mem.readBytes(memBase, win);
    const want = fromHex(c.mem);
    for (const [a, v] of Object.entries(o.mem ?? {})) want.set(fromHex(v), Number(a));
    for (let a = 0; a < win; a += 8) {
      const g = Buffer.from(got.subarray(a, a + 8)).toString('hex'), w = Buffer.from(want.subarray(a, a + 8)).toString('hex');
      if (g !== w) diffs.push(`mem+${a} ${g} want ${w}`);
    }
  }
  return diffs;
}

for (const file of readdirSync(dir).filter((f) => f.endsWith('.json.gz')).sort()) {
  test(`instruction vectors: ${file.replace('.json.gz', '')}`, () => {
    const { memBase, tests } = JSON.parse(gunzipSync(readFileSync(new URL(file, dir))).toString());
    const base = parseInt(memBase, 16);
    const failures = [];
    let n = 0;
    for (const t of tests) {
      for (const c of t.cases) {
        n++;
        let diffs;
        try { diffs = runCase(t, c, base); } catch (e) { diffs = [String(e.message)]; }
        if (diffs.length) failures.push(`${t.asm} [${t.bytes}]: ${diffs.slice(0, 3).join('; ')}`);
      }
    }
    const forms = new Set(failures.map((f) => f.split(' [')[0]));
    assert.equal(failures.length, 0, `${failures.length} of ${n} cases differ, in ${forms.size} forms:\n  ${[...new Map(failures.map((f) => [f.split(' [')[0], f])).values()].slice(0, 40).join('\n  ')}`);
  });
}
