// The translation cache (web/translation-cache.js): its records, the regions
// it gives the translator, and the files its version is taken from.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROT_READ, PROT_WRITE, PROT_EXEC } from '../src/memory.js';
import { WasmMemory } from '../src/wasm-memory.js';
import { CPU } from '../src/x86/cpu.js';
import { Translator, preload, TRANSLATOR_FILES } from '../src/translate.js';
import { liftRegion, regionKey } from '../src/x86/lift.js';
import { encode, decode } from '../web/translation-cache.js';

const CODE = 0x400000, STACK = 0x700000;
const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src');

function space(at, bytes) {
  const mem = new WasmMemory();
  mem.map(CODE, 0x10000, PROT_READ | PROT_EXEC);
  mem.map(STACK, 0x10000, PROT_READ | PROT_WRITE);
  mem.writeBytes(at, bytes);
  const cpu = new CPU(mem);
  cpu.rip = at;
  return { mem, cpu };
}

test('the version covers every module translated code depends on', () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of readFileSync(join(SRC, file), 'utf8').matchAll(/^import .* from '(\.[^']+)';$/gm)) visit(relative(SRC, join(SRC, dirname(file), spec)));
  };
  visit('translate.js');
  assert.deepEqual([...seen].sort(), [...TRANSLATOR_FILES].sort());
});

test('regions given to onLift come back from their records, up to one cut short', () => {
  // add rax, 3; int3, at an address and with bytes no other test uses.
  const at = CODE + 0x9000, bytes = Uint8Array.of(0x48, 0x83, 0xc0, 0x03, 0xcc);
  const lifts = [];
  const tr = new Translator({ threshold: 1, onLift: (e) => lifts.push(e) });
  const { cpu, mem } = space(at, bytes);
  assert.equal(tr.enter(cpu, mem, 10), 1);
  assert.equal(lifts.length, 1);
  const [e] = lifts;
  assert.deepEqual([e.rip, e.code], [at, [bytes.subarray(0, 4)]]);
  const records = [encode(e), encode({ ...e, rip: at + 1 })];
  const data = new Uint8Array(records[0].length + records[1].length);
  data.set(records[0]);
  data.set(records[1], records[0].length);
  const whole = decode(data);
  assert.equal(whole.length, 2);
  assert.deepEqual(whole[0], { rip: e.rip, blocks: e.blocks, stops: e.stops, code: e.code, body: e.body });
  assert.equal(whole[1].rip, at + 1);
  for (const cut of [records[0].length + 3, records[0].length + 20, data.length - 1]) assert.equal(decode(data.subarray(0, cut)).length, 1);
});

test('a preloaded region runs at its first run, where memory holds its bytes', () => {
  // add rax, 5; int3, at an address and with bytes no other test uses.
  const at = CODE + 0xa000, bytes = Uint8Array.of(0x48, 0x83, 0xc0, 0x05, 0xcc);
  const { cpu } = space(at, bytes);
  const region = liftRegion(at, (rip) => cpu.fetch(rip));
  const code = region.blocks.map((b) => bytes.subarray(b.rip - at, b.rip - at + b.len));
  assert.equal(regionKey(region.blocks, code), region.key);
  preload([{ rip: at, body: region.body, blocks: region.blocks, code, stops: region.stops.map((s) => s.rip) }]);

  const tr = new Translator();
  const a = space(at, bytes);
  assert.equal(tr.enter(a.cpu, a.mem, 10), 1);
  assert.equal(a.cpu.r[0], 5n);
  assert.deepEqual([tr.stats.reused, tr.stats.compiled], [1, 0]);
  const b = space(at, Uint8Array.of(0x48, 0x83, 0xc0, 0x06, 0xcc)); // add rax, 6
  assert.equal(tr.enter(b.cpu, b.mem, 10), 0);
});

test('a preloaded region whose module does not compile is passed over', () => {
  // add rax, 7; int3, at an address and with bytes no other test uses.
  const at = CODE + 0xb000, bytes = Uint8Array.of(0x48, 0x83, 0xc0, 0x07, 0xcc);
  const { cpu } = space(at, bytes);
  const region = liftRegion(at, (rip) => cpu.fetch(rip));
  const code = region.blocks.map((b) => bytes.subarray(b.rip - at, b.rip - at + b.len));
  preload([{ rip: at, body: region.body.subarray(0, 20), blocks: region.blocks, code, stops: [] }]);
  const tr = new Translator({ threshold: 1 });
  const a = space(at, bytes);
  assert.equal(tr.enter(a.cpu, a.mem, 10), 1); // lifted here instead
  assert.equal(a.cpu.r[0], 7n);
  assert.deepEqual([tr.stats.reused, tr.stats.compiled], [0, 1]);
});

test('regions preloaded together share a module, and chain to each other', () => {
  // A: inc rax; jmp B.  B: dec rcx; jnz A; int3, at addresses and with bytes no other test uses.
  const at = CODE + 0xc000, bytes = Uint8Array.of(0x48, 0xff, 0xc0, 0xeb, 0x0b), B = at + 16;
  const { mem, cpu } = space(at, bytes);
  mem.writeBytes(B, Uint8Array.of(0x48, 0xff, 0xc9, 0x75, 0xeb, 0xcc));
  preload([at, B].map((rip) => {
    const { body, blocks } = liftRegion(rip, (a) => cpu.fetch(a)); // one block each: no other has run
    return { rip, body, blocks, code: blocks.map((b) => mem.readBytes(b.rip, b.len)), stops: [] };
  }));
  const tr = new Translator();
  cpu.r[1] = 1000n;
  assert.equal(tr.enter(cpu, mem, 1e6), 4000);
  assert.deepEqual([cpu.r[0], cpu.rip, tr.stats.reused, tr.stats.entries, mem.regions.instances.size], [1000n, B + 5, 2, 1, 1]);
});
