// Experiment 7: how many memories with a 4 GB maximum can exist at once, what
// happens at the limit, what creating, growing and zeroing them costs, and
// whether dropping them gives the capacity back.
//
// Runs in Node and in a browser page: `run()` returns plain data.

const PAGE = 65536;
const now = () => performance.now();

export async function run({ limit = 2000, growTo = 16 << 20, gc = globalThis.gc } = {}) {
  const out = {};

  // Creation cost and the limit.
  let mems = [];
  const t0 = now();
  let error = null;
  for (let i = 0; i < limit; i++) {
    try {
      mems.push(new WebAssembly.Memory({ initial: 1, maximum: 65536 }));
    } catch (e) {
      error = `${e.name}: ${e.message}`;
      break;
    }
  }
  out.created = mems.length;
  out.createMs = +((now() - t0) / Math.max(1, mems.length)).toFixed(4);
  out.limitError = error;

  // Growth: one memory to growTo, touched page by page, then zeroed in place.
  const m = mems[0] ?? new WebAssembly.Memory({ initial: 1, maximum: 65536 });
  let t = now();
  m.grow(growTo / PAGE - 1);
  out.growMs = +(now() - t).toFixed(3);
  let u8 = new Uint8Array(m.buffer);
  t = now();
  for (let i = 0; i < u8.length; i += 4096) u8[i] = 1;
  out.touchMsPerMB = +((now() - t) / (growTo >> 20)).toFixed(3);
  t = now();
  u8.fill(0);
  out.zeroMsPerMB = +((now() - t) / (growTo >> 20)).toFixed(3);

  // Release: drop every memory, collect, and create the same number again.
  mems = [];
  u8 = null;
  if (gc) { for (let i = 0; i < 3; i++) { gc(); await new Promise((r) => setTimeout(r, 50)); } }
  else { const junk = []; for (let i = 0; i < 200; i++) junk.push(new ArrayBuffer(1 << 20)); await new Promise((r) => setTimeout(r, 500)); }
  let again = [];
  for (let i = 0; i < out.created; i++) {
    try { again.push(new WebAssembly.Memory({ initial: 1, maximum: 65536 })); } catch { break; }
  }
  out.createdAfterRelease = again.length;
  out.explicitGc = !!gc;
  again = [];

  // A smaller maximum, for comparison: how many 256 MB memories fit?
  const small = [];
  for (let i = 0; i < limit; i++) {
    try { small.push(new WebAssembly.Memory({ initial: 1, maximum: 4096 })); } catch { break; }
  }
  out.created256MB = small.length;
  return out;
}
