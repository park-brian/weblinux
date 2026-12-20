// Experiment 9: the cost of suspending and resuming a deep WebAssembly stack
// with JavaScript Promise Integration, against unwinding it by returning to
// the scheduler. Needs an engine with JSPI (WebAssembly.Suspending).

import { Module, OP } from '../src/wasm/encode.js';

const now = () => performance.now();

/** deep(n): recurses n frames, then calls the import `yield` once; returns n. */
function build() {
  const m = new Module();
  const yieldT = m.type([], ['i32']);
  const yieldFn = m.importFunc('env', 'yield', yieldT);
  const t = m.type(['i32'], ['i32']);
  const deep = m.func(t, [], (c) => c
    .localGet(0).op(OP.i32_eqz).if('i32').call(yieldFn).else().localGet(0).i32Const(1).op(OP.i32_sub).call(1).i32Const(1).op(OP.i32_add).end());
  m.export('deep', 'func', deep);
  return m.bytes();
}

export async function run({ depths = [1, 100, 1000], reps = 2000 } = {}) {
  if (typeof WebAssembly.Suspending !== 'function') return { available: false };
  const out = { available: true };
  const bytes = build();
  // Suspending: the import returns a promise; the stack is kept and resumed.
  const suspending = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { yield: new WebAssembly.Suspending(() => Promise.resolve(0)) },
  });
  const deepAsync = WebAssembly.promising(suspending.exports.deep);
  // Baseline: the same calls with a synchronous import, so the difference is the suspension.
  const plain = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { yield: () => 0 } });
  // An await of a resolved promise with no WebAssembly, for the event loop's share.
  const tick = async () => { await Promise.resolve(0); };
  for (let i = 0; i < 200; i++) { await deepAsync(10); await tick(); }
  let t = now();
  for (let i = 0; i < reps; i++) await tick();
  out.awaitOnlyUs = +(((now() - t) * 1000) / reps).toFixed(2);
  for (const d of depths) {
    t = now();
    for (let i = 0; i < reps; i++) await deepAsync(d);
    const susp = ((now() - t) * 1000) / reps;
    t = now();
    for (let i = 0; i < reps; i++) plain.exports.deep(d);
    const sync = ((now() - t) * 1000) / reps;
    out[`depth${d}`] = { suspendResumeUs: +susp.toFixed(2), syncCallUs: +sync.toFixed(2) };
  }
  return out;
}
