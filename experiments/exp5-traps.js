// Experiment 5: catching a memory trap in JavaScript and re-entering the same
// instance, telling a trap apart from stack overflow and from an exception
// thrown by a JavaScript helper, and the cost of a trap round trip.

import { Module, OP } from '../src/wasm/encode.js';

// In this container, Chromium's signal-based trap handler crashes the page on
// the first out-of-bounds access (Node's works), so the browser run uses
// explicit bounds checks. Other machines should be tried without this flag.
export const browserFlags = ['--disable-features=WebAssemblyTrapHandler'];

const now = () => performance.now();

export async function run() {
  const m = new Module();
  const helperT = m.type(['i32'], ['i32']);
  const helper = m.importFunc('env', 'helper', helperT);
  m.memory({ min: 1, max: 65536 });
  const t = m.type(['i32'], ['i32']);
  const load = m.func(t, [], (c) => c.localGet(0).mem('i32_load'));
  const recurse = m.func(t, [], (c) => c.localGet(0).i32Const(1).op(OP.i32_add).call(2).i32Const(1).op(OP.i32_add)); // function 2 is itself (1 import first)
  const viaHelper = m.func(t, [], (c) => c.localGet(0).call(helper).i32Const(1).op(OP.i32_add));
  m.export('load', 'func', load);
  m.export('recurse', 'func', recurse);
  m.export('viaHelper', 'func', viaHelper);
  m.export('mem', 'memory', 0);
  class GuestFault extends Error {}
  const { instance } = await WebAssembly.instantiate(m.bytes(), { env: { helper: (a) => { if (a < 0) throw new GuestFault('helper fault'); return a * 2; } } });
  const x = instance.exports;

  const kind = (fn) => {
    try { fn(); return 'none'; } catch (e) {
      return `${e.constructor.name}: ${e.message}`;
    }
  };
  const out = {
    outOfBounds: kind(() => x.load(1 << 20)),
    stackOverflow: kind(() => x.recurse(0)),
    helperThrow: kind(() => x.viaHelper(-1)),
  };
  // Same instance still usable after each, with memory intact.
  new Uint32Array(x.mem.buffer)[1] = 1234;
  out.reentryAfterTraps = x.load(4) === 1234 && x.viaHelper(5) === 11;
  out.trapIsRuntimeError = (() => { try { x.load(1 << 20); } catch (e) { return e instanceof WebAssembly.RuntimeError; } })();
  out.overflowIsRangeError = (() => { try { x.recurse(0); } catch (e) { return e instanceof RangeError; } })();
  out.helperErrorPassesThrough = (() => { try { x.viaHelper(-1); } catch (e) { return e instanceof GuestFault; } })();

  // Round trip: trap, catch, re-enter.
  const n = 20000;
  const t0 = now();
  for (let i = 0; i < n; i++) { try { x.load(1 << 20); } catch { /* expected */ } }
  out.trapRoundTripUs = +(((now() - t0) * 1000) / n).toFixed(2);
  const t1 = now();
  for (let i = 0; i < n; i++) { try { x.viaHelper(-1); } catch { /* expected */ } }
  out.helperThrowRoundTripUs = +(((now() - t1) * 1000) / n).toFixed(2);
  return out;
}
