// Experiment 6: the cost of calling a JavaScript import from WebAssembly and
// returning, against calling a WebAssembly function; and the cost of
// JavaScript reading and writing guest memory through typed-array views,
// against the same loop inside WebAssembly.

import { Module, OP } from '../src/wasm/encode.js';

const now = () => performance.now();
const N = 10_000_000;

export async function run() {
  const m = new Module();
  const t1 = m.type(['i32'], ['i32']);
  const jsAdd = m.importFunc('env', 'add', t1);
  const jsBig = m.importFunc('env', 'big', m.type(['i64'], ['i64']));
  m.memory({ min: 256 });
  const wasmAdd = m.func(t1, [], (c) => c.localGet(0).i32Const(1).op(OP.i32_add));
  // loop(n, callee): calls the callee n times, threading the value through.
  const loop = (callee) => m.func(m.type(['i32'], ['i32']), ['i32'], (c) => c
    .block().loop()
    .localGet(0).op(OP.i32_eqz).brIf(1)
    .localGet(1).call(callee).localSet(1)
    .localGet(0).i32Const(1).op(OP.i32_sub).localSet(0)
    .br(0).end().end()
    .localGet(1));
  const callJs = loop(jsAdd), callWasm = loop(wasmAdd);
  const callJsBig = m.func(m.type(['i32'], ['i64']), ['i64'], (c) => c
    .block().loop()
    .localGet(0).op(OP.i32_eqz).brIf(1)
    .localGet(1).call(jsBig).localSet(1)
    .localGet(0).i32Const(1).op(OP.i32_sub).localSet(0)
    .br(0).end().end()
    .localGet(1));
  // sum64(n): adds the first n 64-bit words of memory.
  const sum64 = m.func(m.type(['i32'], ['i64']), ['i64', 'i32'], (c) => c
    .block().loop()
    .localGet(2).localGet(0).op(OP.i32_ge_u).brIf(1)
    .localGet(1).localGet(2).i32Const(3).op(OP.i32_shl).mem('i64_load').op(OP.i64_add).localSet(1)
    .localGet(2).i32Const(1).op(OP.i32_add).localSet(2)
    .br(0).end().end()
    .localGet(1));
  m.export('callJs', 'func', callJs);
  m.export('callWasm', 'func', callWasm);
  m.export('callJsBig', 'func', callJsBig);
  m.export('sum64', 'func', sum64);
  m.export('mem', 'memory', 0);
  const { instance } = await WebAssembly.instantiate(m.bytes(), { env: { add: (x) => (x + 1) | 0, big: (x) => x + 1n } });
  const x = instance.exports;

  const per = (fn, n) => { fn(n / 10); const t = now(); fn(n); return +(((now() - t) * 1e6) / n).toFixed(2); };
  const out = {
    wasmToWasmNs: per(x.callWasm, N),
    wasmToJsNs: per(x.callJs, N),
    wasmToJsI64Ns: per(x.callJsBig, N / 10),
  };

  // Memory access: 1M 64-bit words, summed in wasm, through BigUint64Array, and through DataView.
  const words = 1 << 20;
  const u64 = new BigUint64Array(x.mem.buffer, 0, words);
  for (let i = 0; i < words; i++) u64[i] = BigInt(i);
  const u32 = new Uint32Array(x.mem.buffer, 0, words * 2);
  const dv = new DataView(x.mem.buffer);
  const reps = 5;
  const timed = (fn) => { fn(); const t = now(); for (let r = 0; r < reps; r++) fn(); return +(((now() - t) * 1e6) / (reps * words)).toFixed(2); };
  out.sumNsPerWord = {
    wasm: timed(() => x.sum64(words)),
    jsBigUint64Array: timed(() => { let s = 0n; for (let i = 0; i < words; i++) s += u64[i]; return s; }),
    jsUint32PairsAsNumbers: timed(() => { let s = 0; for (let i = 0; i < words * 2; i += 2) s += u32[i] + u32[i + 1] * 4294967296; return s; }),
    jsDataViewBigInt: timed(() => { let s = 0n; for (let i = 0; i < words; i++) s += dv.getBigUint64(i * 8, true); return s; }),
  };
  return out;
}
