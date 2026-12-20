// Experiment 2: compile a region module once and instantiate it in many
// address spaces, each with its own memory and table. Measures instantiation
// cost, how many instances and tables can exist, and the table size limit.

import { Module, OP } from '../src/wasm/encode.js';

const now = () => performance.now();

/** A region module: imports a memory and a table, and has a passive element segment of its functions. */
function regionModule(functions) {
  const m = new Module();
  const t = m.type(['i32'], ['i32']);
  m.importMemory('env', 'mem', { min: 1, max: 65536 });
  m.importTable('env', 'table', { min: 1 });
  const fs = [];
  for (let i = 0; i < functions; i++) {
    fs.push(m.func(t, [], (c) => c.localGet(0).mem('i32_load').i32Const(i).op(OP.i32_add)));
  }
  // init(base): copy the functions into the table at base.
  const init = m.func(m.type(['i32'], []), [], (c) => c.localGet(0).i32Const(0).i32Const(functions).op(0xfc, 12, 0, 0)); // table.init seg 0, table 0
  m.elem(fs, { mode: 'passive' });
  m.export('init', 'func', init);
  return m.bytes();
}

export async function run({ functions = 200, instances = 1000 } = {}) {
  const out = {};
  const bytes = regionModule(functions);
  let t = now();
  const mod = await WebAssembly.compile(bytes);
  out.compileMs = +(now() - t).toFixed(2);

  // Instantiate in `instances` address spaces (each needs its own memory and table).
  const spaces = [];
  t = now();
  let made = 0, error = null;
  for (let i = 0; i < instances; i++) {
    try {
      const mem = new WebAssembly.Memory({ initial: 1, maximum: 65536 });
      const table = new WebAssembly.Table({ element: 'anyfunc', initial: functions });
      const inst = new WebAssembly.Instance(mod, { env: { mem, table } });
      inst.exports.init(0);
      spaces.push({ mem, table, inst });
      made++;
    } catch (e) { error = `${e.name}: ${e.message}`; break; }
  }
  out.instances = made;
  out.instancesError = error;
  out.instantiateAndInitUs = +(((now() - t) * 1000) / Math.max(1, made)).toFixed(1);

  // Many instances in one address space, sharing its memory and one table:
  // the per-instance cost at 100, 300 and 1,000 instances.
  const { mem } = spaces[0];
  out.instancesPerSpaceUs = {};
  for (const n of [100, 300, 1000]) {
    const big = new WebAssembly.Table({ element: 'anyfunc', initial: functions * n });
    t = now();
    for (let i = 0; i < n; i++) new WebAssembly.Instance(mod, { env: { mem, table: big } }).exports.init(i * functions);
    out.instancesPerSpaceUs[n] = +(((now() - t) * 1000) / n).toFixed(1);
  }

  // The largest table that can be created and grown to.
  let size = 1 << 20;
  for (;;) {
    try { new WebAssembly.Table({ element: 'anyfunc', initial: size * 2 }); size *= 2; if (size >= 1 << 28) break; } catch { break; }
  }
  out.maxTableEntries = size;
  return out;
}
