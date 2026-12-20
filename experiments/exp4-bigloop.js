// Experiment 4: a large interpreter loop, as one function with a loop around a
// br_table switch, and as one function per handler linked by tail calls.
// Measures time until optimised code runs and steady-state speed. Engines may
// not replace a running frame with optimised code (V8 has no on-stack
// replacement for WebAssembly), so a single long call is measured apart from
// many short ones.

import { Module, OP } from '../src/wasm/encode.js';

const now = () => performance.now();
const HANDLERS = 250, WORK = 100; // about 400 KB of handler code; opcodes are bytes

function handlerBody(c, i, acc) {
  for (let r = 0; r < WORK; r++) {
    c.localGet(acc).i32Const(31 + r).op(OP.i32_mul).i32Const(i ^ r).op(OP.i32_xor)
      .localGet(acc).i32Const(3).op(OP.i32_shr_u).op(OP.i32_add).localSet(acc);
  }
}

function switchModule() {
  const m = new Module();
  m.importMemory('env', 'mem', { min: 1 });
  // run(pc) -> acc; locals: acc (1), op (2)
  const run = m.func(m.type(['i32'], ['i32']), ['i32', 'i32'], (c) => {
    c.loop();
    c.block(); // halt target
    for (let i = 0; i < HANDLERS; i++) c.block();
    c.localGet(0).mem('i32_load8_u').localSet(2).localGet(0).i32Const(1).op(OP.i32_add).localSet(0);
    c.localGet(2).brTable([...Array(HANDLERS).keys()], HANDLERS);
    for (let i = 0; i < HANDLERS; i++) {
      c.end(); // handler i follows the end of block i
      handlerBody(c, i, 1);
      c.br(HANDLERS - i); // back to the loop
    }
    c.end(); // halt
    c.localGet(1).return();
    c.end(); // loop
    c.op(OP.unreachable);
  });
  m.export('run', 'func', run);
  return m.bytes();
}

function threadedModule() {
  const m = new Module();
  m.importMemory('env', 'mem', { min: 1 });
  const t = m.type(['i32', 'i32'], ['i32']); // (pc, acc) -> acc
  m.table({ min: HANDLERS + 1 });
  const fs = [];
  for (let i = 0; i < HANDLERS; i++) {
    fs.push(m.func(t, [], (c) => {
      handlerBody(c, i, 1);
      c.localGet(0).i32Const(1).op(OP.i32_add).localGet(1).localGet(0).mem('i32_load8_u').returnCallIndirect(t);
    }));
  }
  fs.push(m.func(t, [], (c) => c.localGet(1))); // halt
  m.elem(fs, { offset: 0 });
  const run = m.func(m.type(['i32'], ['i32']), [], (c) => c.localGet(0).i32Const(1).op(OP.i32_add).i32Const(0).localGet(0).mem('i32_load8_u').returnCallIndirect(t));
  m.export('run', 'func', run);
  return m.bytes();
}

export async function run({ program = 1 << 16 } = {}) {
  const mem = new WebAssembly.Memory({ initial: 2 });
  const code = new Uint8Array(mem.buffer);
  let seed = 1;
  for (let i = 0; i < program; i++) { seed = (seed * 1103515245 + 12345) >>> 0; code[i] = (seed >>> 8) % HANDLERS; }
  code[program] = HANDLERS; // halt
  const out = {};
  for (const [name, bytes] of [['switch', switchModule()], ['threaded', threadedModule()]]) {
    const r = { kb: +(bytes.length / 1024).toFixed(0) };
    let t = now();
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { mem } });
    r.compileAndInstantiateMs = +(now() - t).toFixed(2);
    // Successive calls over the same program: how long until the speed settles?
    const times = [];
    const start = now();
    let result;
    for (let i = 0; i < 60; i++) {
      t = now();
      const v = inst.exports.run(0);
      times.push(now() - t);
      if (result === undefined) result = v; else if (v !== result) throw new Error('nondeterministic');
    }
    const nsPerOp = (ms) => +((ms * 1e6) / program).toFixed(1);
    r.firstCallNsPerOp = nsPerOp(times[0]);
    r.steadyNsPerOp = nsPerOp(Math.min(...times.slice(-10)));
    const settled = times.findIndex((x) => x < Math.min(...times) * 1.3);
    r.msUntilSettled = +(times.slice(0, settled).reduce((a, b) => a + b, 0)).toFixed(1);
    r.totalMs = +(now() - start).toFixed(1);
    out[name] = r;
  }
  return out;
}
