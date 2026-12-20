// Experiment 3: how deep real (non-tail) calls can go in WebAssembly, with
// small and large frames, and what checking a returned value costs per call
// (the translator's return check: did the callee return to the expected guest
// address?).

import { Module, OP } from '../src/wasm/encode.js';

const now = () => performance.now();

/** depth(n): recurses n times through a real call, with `locals` extra i64 locals live across the call. */
function recursive(locals, check) {
  const m = new Module();
  const t = m.type(['i32'], ['i32']);
  const f = m.func(t, Array(locals).fill('i64'), (c) => {
    for (let i = 0; i < locals; i++) c.localGet(0).op(OP.i64_extend_i32_u).localSet(1 + i);
    c.localGet(0).op(OP.i32_eqz).if('i32').i32Const(0).else().localGet(0).i32Const(1).op(OP.i32_sub).call(0);
    if (check) c.localGet(0).i32Const(1).op(OP.i32_sub).op(OP.i32_ne).if().op(OP.unreachable).end().localGet(0).i32Const(1).op(OP.i32_sub); // the callee must return n - 1
    c.i32Const(1).op(OP.i32_add).end();
    for (let i = 0; i < locals; i++) c.localGet(1 + i).op(OP.i32_wrap_i64).op(OP.drop);
  });
  m.export('f', 'func', f);
  return new WebAssembly.Instance(new WebAssembly.Module(m.bytes())).exports.f;
}

function maxDepth(f) {
  let lo = 1000, hi = 1 << 24;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    try { f(mid); lo = mid; } catch { hi = mid - 1; }
  }
  return lo;
}

function nsPerCall(f, depth = 1000, reps = 20000) {
  for (let i = 0; i < 200; i++) f(depth);
  const t = now();
  for (let i = 0; i < reps; i++) f(depth);
  return +(((now() - t) * 1e6) / (depth * reps)).toFixed(2);
}

export async function run() {
  const small = recursive(0, false), large = recursive(16, false), checked = recursive(0, true);
  return {
    maxDepthSmallFrame: maxDepth(small),
    maxDepth16Locals: maxDepth(large),
    callReturnNs: nsPerCall(small),
    callReturnCheckedNs: nsPerCall(checked),
  };
}
