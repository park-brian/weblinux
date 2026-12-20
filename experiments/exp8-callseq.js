// Experiment 8: the region call and return sequence in four variants, and the
// cost of keeping the CPU record in memory 1 rather than memory 0.
//
// A dispatcher loop calls a region through a table N times. Each region
// loads four guest registers, does a little arithmetic, stores two, and
// returns the next guest address. The variants differ in where registers
// live across the call:
//   mem0     the CPU record in guest memory 0 (at a reserved offset)
//   mem1     the CPU record in a second, small runtime memory
//   globals  registers in mutable i64 globals
//   params   registers passed as parameters and returned as multiple results

import { Module, OP } from '../src/wasm/encode.js';

const now = () => performance.now();
const N = 10_000_000;

function build(variant) {
  const m = new Module();
  m.memory({ min: 1, max: 65536 });
  if (variant === 'mem1') m.memory({ min: 1, max: 1 });
  const g = variant === 'globals' ? [0, 1, 2, 3].map(() => m.global('i64', true, 1)) : null;
  const regionT = variant === 'params' ? m.type(['i64', 'i64', 'i64', 'i64'], ['i32', 'i64', 'i64', 'i64', 'i64']) : m.type([], ['i32']);
  m.table({ min: 1 });
  const memIdx = variant === 'mem1' ? 1 : 0;
  const base = variant === 'mem1' ? 0 : 4096;
  const region = m.func(regionT, [], (c) => {
    if (variant === 'params') {
      c.i32Const(7) // next rip
        .localGet(0).localGet(1).op(OP.i64_add)
        .localGet(1).localGet(2).op(OP.i64_xor)
        .localGet(2).localGet(3);
      return;
    }
    const load = (r) => (g ? c.globalGet(g[r]) : c.i32Const(0).mem('i64_load', base + r * 8, memIdx));
    if (g) {
      load(0); load(1); c.op(OP.i64_add).globalSet(g[0]);
      load(1); load(2); c.op(OP.i64_xor).globalSet(g[1]);
      load(3).op(OP.drop);
    } else {
      c.i32Const(0); load(0); load(1); c.op(OP.i64_add).mem('i64_store', base, memIdx);
      c.i32Const(0); load(1); load(2); c.op(OP.i64_xor).mem('i64_store', base + 8, memIdx);
      load(3).op(OP.drop);
    }
    c.i32Const(7);
  });
  m.elem([region], { offset: 0 });
  // run(n): the dispatcher.
  const locals = variant === 'params' ? ['i64', 'i64', 'i64', 'i64', 'i32'] : [];
  const run = m.func(m.type(['i32'], ['i32']), locals, (c) => {
    c.block().loop().localGet(0).op(OP.i32_eqz).brIf(1);
    if (variant === 'params') {
      c.localGet(1).localGet(2).localGet(3).localGet(4).i32Const(0).callIndirect(regionT)
        .localSet(4).localSet(3).localSet(2).localSet(1).localSet(5);
    } else c.i32Const(0).callIndirect(regionT).op(OP.drop);
    c.localGet(0).i32Const(1).op(OP.i32_sub).localSet(0).br(0).end().end().i32Const(0);
  });
  m.export('run', 'func', run);
  return new WebAssembly.Instance(new WebAssembly.Module(m.bytes())).exports.run;
}

export async function run() {
  const out = {};
  for (const v of ['mem0', 'mem1', 'globals', 'params']) {
    try {
      const f = build(v);
      f(N / 10);
      const t = now();
      f(N);
      out[`${v}Ns`] = +(((now() - t) * 1e6) / N).toFixed(2);
    } catch (e) { out[`${v}Ns`] = `${e.name}: ${e.message}`; }
  }
  return out;
}
