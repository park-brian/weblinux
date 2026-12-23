// System calls from a hosted process: requests in the memory it shares with
// the kernel, and the wait for their results.

import * as C from './channel.js';

export let u8, dv;
let i32, f64, bell, reactorI32, reactorF64;

export function attach(memory, doorbell) {
  u8 = new Uint8Array(memory);
  dv = new DataView(memory);
  i32 = new Int32Array(memory, C.channelAt(C.MAIN), 2);
  f64 = new Float64Array(memory, C.channelAt(C.MAIN), 8);
  reactorI32 = new Int32Array(memory, C.channelAt(C.REACTOR), 2);
  reactorF64 = new Float64Array(memory, C.channelAt(C.REACTOR), 8);
  bell = new Int32Array(doorbell);
}

/** Whether this process has done what cannot be done twice: said something, taken input, started a program or listened (runtime.js, `useGuestNode`). */
export let committed = false;
export function commit() { committed = true; }
export function withoutCommitting(fn) { const was = committed; try { return fn(); } finally { committed = was; } }

/** Make a call and wait for it. Returns the kernel's result: negative for an errno. */
export function sys(nr, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0) {
  if ((nr === 1 || nr === C.HOST_WRITE || nr === 20) ? a === 1 || a === 2 : (nr === 0 || nr === C.HOST_READ) ? a === 0 : nr === C.HOST_SPAWN || nr === 50) committed = true;
  i32[C.NR] = nr;
  f64[1] = a; f64[2] = b; f64[3] = c; f64[4] = d; f64[5] = e; f64[6] = f;
  Atomics.store(i32, 0, C.REQUEST);
  Atomics.add(bell, 0, 1);
  Atomics.notify(bell, 0);
  while (Atomics.load(i32, 0) !== C.DONE) Atomics.wait(i32, 0, C.REQUEST);
  Atomics.store(i32, 0, C.IDLE);
  return f64[C.RET];
}

/** Start a call on the reactor channel. An 'events' message says it is done. */
export function startReactor(nr, a = 0, b = 0, c = 0, d = 0) {
  reactorI32[C.NR] = nr;
  reactorF64[1] = a; reactorF64[2] = b; reactorF64[3] = c; reactorF64[4] = d; reactorF64[5] = 0; reactorF64[6] = 0;
  Atomics.store(reactorI32, 0, C.REQUEST);
  Atomics.add(bell, 0, 1);
  Atomics.notify(bell, 0);
}
export function reactorResult() { Atomics.store(reactorI32, 0, C.IDLE); return reactorF64[C.RET]; }

// ---- data in the shared memory ----

const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { ignoreBOM: true });
export const DATA = C.DATA;
/** Room for paths and small structures before the data of a call. */
export const HEAD = 16384;
export const BUF = C.DATA + HEAD, BUF_SIZE = C.DATA_SIZE - HEAD;

/** Write a string and a NUL at `at`; returns where the next thing may go. */
export function putString(at, s) {
  const n = s.length;
  if (n < 512) {
    let i = 0;
    for (; i < n; i++) { const c = s.charCodeAt(i); if (c > 127) break; u8[at + i] = c; }
    if (i === n) { u8[at + n] = 0; return (at + n + 8) & ~7; }
  }
  const b = enc.encode(s);
  u8.set(b, at);
  u8[at + b.length] = 0;
  return (at + b.length + 8) & ~7;
}

/** A path argument: a string, or bytes. */
export function putPath(at, p) {
  if (typeof p === 'string') return putString(at, p);
  u8.set(p, at);
  u8[at + p.length] = 0;
  return (at + p.length + 8) & ~7;
}

/** Decode UTF-8 from the shared memory (which TextDecoder does not read). */
export function getString(at, len) {
  if (len < 64) {
    let s = '';
    for (let i = 0; i < len; i++) { const c = u8[at + i]; if (c > 127) return dec.decode(u8.slice(at, at + len)); s += String.fromCharCode(c); }
    return s;
  }
  return dec.decode(u8.slice(at, at + len));
}
export function getCString(at) { let n = 0; while (u8[at + n]) n++; return getString(at, n); }

/** A call with a path as its only pointer. */
export function pathCall(nr, path, ...rest) { putPath(DATA, path); return sys(nr, DATA, ...rest); }

export { enc, dec };
