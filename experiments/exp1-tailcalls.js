// Experiment 1: the cost of a tail call, direct and through a table, within
// one instance and across instances sharing the table, and the time to
// compile modules that use them.
//
// Each variant runs a chain of N calls that counts down a parameter, so the
// work per call is one compare, one subtract and the call.

import { Module, OP } from '../src/wasm/encode.js';

const N = 20_000_000;
const now = () => performance.now();

/** A module whose `f(n)` tail-calls slot `target` of the shared table until n is 0. */
function chain({ kind, imported = true, extra = 0 }) {
  const m = new Module();
  const t = m.type(['i32'], ['i32']);
  if (imported) m.importTable('env', 'table', { min: 2 });
  else m.table({ min: 2 });
  const slot = m.importGlobal('env', 'slot', 'i32');
  const f = m.func(t, [], (c) => {
    c.localGet(0).op(OP.i32_eqz).if().i32Const(0).return().end();
    c.localGet(0).i32Const(1).op(OP.i32_sub);
    if (kind === 'direct') c.returnCall(0 + 0); // patched below: index of f itself
    else c.globalGet(slot).returnCallIndirect(t);
  });
  // Filler functions, to measure compile time of larger modules.
  for (let i = 0; i < extra; i++) {
    m.func(t, ['i64'], (c) => {
      for (let j = 0; j < 20; j++) c.localGet(0).i32Const(j).op(OP.i32_add).localSet(0);
      c.localGet(0).globalGet(slot).returnCallIndirect(t);
    });
  }
  m.export('f', 'func', f);
  const bytes = m.bytes();
  return bytes;
}

function time(fn) {
  fn(1000); // warm up and tier up
  fn(N / 10);
  const t = now();
  const r = fn(N);
  const ms = now() - t;
  if (r !== 0) throw new Error('bad result');
  return +((ms * 1e6) / N).toFixed(2); // ns per call
}

export async function run() {
  const out = {};
  const table = new WebAssembly.Table({ element: 'anyfunc', initial: 2 });

  // Direct tail call to itself (function index 0: there are no imported functions).
  {
    const { instance } = await WebAssembly.instantiate(chain({ kind: 'direct' }), { env: { table, slot: new WebAssembly.Global({ value: 'i32' }, 0) } });
    out.directNs = time(instance.exports.f);
  }
  // Indirect, same instance: slot 0 holds this instance's f.
  {
    const { instance } = await WebAssembly.instantiate(chain({ kind: 'indirect' }), { env: { table, slot: new WebAssembly.Global({ value: 'i32' }, 0) } });
    table.set(0, instance.exports.f);
    out.indirectSameNs = time(instance.exports.f);
  }
  // Indirect, alternating between two instances of one module.
  {
    const mod = new WebAssembly.Module(chain({ kind: 'indirect' }));
    const a = new WebAssembly.Instance(mod, { env: { table, slot: new WebAssembly.Global({ value: 'i32' }, 1) } });
    const b = new WebAssembly.Instance(mod, { env: { table, slot: new WebAssembly.Global({ value: 'i32' }, 0) } });
    table.set(0, a.exports.f);
    table.set(1, b.exports.f);
    out.indirectCrossInstanceNs = time(a.exports.f);
  }
  // Compile time per function and per kilobyte, for a module of 2,000 such functions.
  {
    const bytes = chain({ kind: 'indirect', extra: 2000 });
    let t = now();
    await WebAssembly.compile(bytes);
    const asyncMs = now() - t;
    t = now();
    new WebAssembly.Module(bytes);
    const syncMs = now() - t;
    out.compile = { functions: 2001, kb: +(bytes.length / 1024).toFixed(1), asyncMs: +asyncMs.toFixed(2), syncMs: +syncMs.toFixed(2), usPerFunction: +((syncMs * 1000) / 2001).toFixed(2) };
  }
  return out;
}
