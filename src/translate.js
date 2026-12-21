// Translated execution: hot blocks run as WebAssembly (step 3.4).
//
// The interpreter counts how often each block start runs (a block starts
// after any control transfer, lift.js's endsBlock). At `threshold` runs the
// block is lifted to a module, compiled once for every address space (the
// cache is keyed by address and bytes, since branch targets and rip-relative
// addresses are baked in), and instantiated per address space on its
// WebAssembly memory.
//
// enter() copies the CPU's registers into the task record and calls regions
// back to back while the next rip has one, copying the record back only when
// it stops: at a block without a region, an exit before a faulting or
// unhandled instruction, or the end of the budget. Only the WebAssembly
// memory back end can run translated code; with the sparse one the
// interpreter runs everything.

import { liftBlock, endsBlock } from './x86/lift.js';
import { R, EXIT, recordOffset } from './x86/record.js';

export { endsBlock };

/** Compiled modules by key, shared by every address space and translator. */
const modules = new Map();

/** One address space's regions: instances on its memory, and execution counts. */
class Regions {
  constructor(mem) {
    this.space = mem.space;
    this.imports = { m: { mem: mem.space.wasm, lo: BigInt(mem.layout.floor), hi: BigInt(mem.layout.limit) } };
    this.run = new Map();    // rip -> exported function
    this.len = new Map();    // rip -> bytes the region covers
    this.counts = new Map(); // rip -> executions so far; -1 once lifting failed
  }

  /** Drop regions overlapping [start, end). */
  drop(start, end) {
    for (const [rip, len] of this.len) {
      if (rip < end && rip + len > start) { this.run.delete(rip); this.len.delete(rip); this.counts.delete(rip); }
    }
  }
}

export class Translator {
  /**
   * @param {object} [opts]
   * @param {number} [opts.threshold] executions of a block start before it is translated
   */
  constructor({ threshold = 50 } = {}) {
    this.threshold = threshold;
    this.stats = { lifted: 0, compiled: 0, instances: 0, failed: 0, entries: 0, insns: 0 };
  }

  /** Whether this address space can run translated code. */
  static supports(mem) { return !!mem.space; }

  /** The region at rip, translating it if this execution makes it hot; null if it has none yet. */
  region(cpu, mem, regions, rip) {
    const fn = regions.run.get(rip);
    if (fn) return fn;
    const n = (regions.counts.get(rip) ?? 0) + 1;
    if (n <= 0) return null;
    regions.counts.set(rip, n);
    if (n < this.threshold) return null;
    return this.translate(cpu, mem, regions, rip);
  }

  translate(cpu, mem, regions, rip) {
    const block = liftBlock(rip, (at) => {
      // Stay on decoded, fetchable code; a block never runs into a page it cannot read.
      try { return cpu.fetch(at); } catch { return null; }
    });
    if (!block) { regions.counts.set(rip, -1); this.stats.failed++; return null; }
    this.stats.lifted++;
    let mod = modules.get(block.key);
    if (!mod) {
      mod = new WebAssembly.Module(block.bytes);
      modules.set(block.key, mod);
      this.stats.compiled++;
    }
    const fn = new WebAssembly.Instance(mod, regions.imports).exports.run;
    this.stats.instances++;
    regions.run.set(rip, fn);
    regions.len.set(rip, block.len);
    return fn;
  }

  /**
   * Run translated regions from cpu.rip, if it has one (or just became hot),
   * for at most about `budget` instructions. Returns the instructions run; 0
   * means the interpreter runs the next instruction. Afterwards the
   * interpreter always runs at least one instruction before entering again,
   * so an exit before a faulting instruction makes progress.
   */
  enter(cpu, mem, budget) {
    let regions = mem.regions;
    if (!regions || regions.space !== mem.space) regions = mem.regions = new Regions(mem);
    let fn = this.region(cpu, mem, regions, cpu.rip);
    if (!fn) return 0;
    mem.activate();
    const { u8, base } = mem.runtimeArea();
    const off = base + recordOffset(0);
    const dv = new DataView(u8.buffer);
    for (let i = 0; i < 16; i++) dv.setBigUint64(off + R.GPR + 8 * i, cpu.r[i], true);
    dv.setUint32(off + R.RIP, cpu.rip % 0x100000000, true);
    dv.setUint32(off + R.RIP + 4, Math.floor(cpu.rip / 0x100000000), true);
    dv.setUint32(off + R.FLAGS, cpu.flags, true);
    dv.setUint32(off + R.FLAGS + 4, 0, true);
    dv.setBigUint64(off + R.FS_BASE, cpu.fsBase, true);
    dv.setBigUint64(off + R.GS_BASE, cpu.gsBase, true);
    let n = 0;
    this.stats.entries++;
    for (;;) {
      const ret = fn(off);
      n += ret >>> 2;
      if ((ret & 3) !== EXIT.NEXT || n >= budget) break;
      const rip = dv.getUint32(off + R.RIP, true) + dv.getUint32(off + R.RIP + 4, true) * 0x100000000;
      fn = this.region(cpu, mem, regions, rip);
      if (!fn) break;
    }
    for (let i = 0; i < 16; i++) cpu.r[i] = dv.getBigUint64(off + R.GPR + 8 * i, true);
    cpu.rip = dv.getUint32(off + R.RIP, true) + dv.getUint32(off + R.RIP + 4, true) * 0x100000000;
    cpu.flags = dv.getUint32(off + R.FLAGS, true);
    cpu.insnCount += n;
    this.stats.insns += n;
    return n;
  }
}
