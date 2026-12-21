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
// it stops: at a block without a region, an exit before an instruction the
// interpreter must run, or the end of the budget. Only the WebAssembly
// memory back end can run translated code; with the sparse one the
// interpreter runs everything.

import { liftBlock } from './x86/lift.js';
import { EXIT, recordOffset, recordRip, writeRegisters, readRegisters } from './x86/record.js';

/** Compiled modules by key, shared by every address space and translator. */
const modules = new Map();

/** One address space's regions and execution counts. memory.js calls drop() when code changes. */
class Regions {
  constructor(mem) {
    this.space = mem.space; // instances are bound to this memory
    this.imports = { m: { mem: mem.space.wasm, lo: BigInt(mem.layout.floor), hi: BigInt(mem.layout.limit) } };
    this.run = new Map();    // rip -> { fn, len }
    this.counts = new Map(); // rip -> executions so far; -1 once lifting failed
  }

  /** Drop regions overlapping [start, end). */
  drop(start, end) {
    for (const [rip, r] of this.run) {
      if (rip < end && rip + r.len > start) { this.run.delete(rip); this.counts.delete(rip); }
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
    this.stats = { lifted: 0, compiled: 0, failed: 0, entries: 0, insns: 0 };
  }

  /** Whether this address space can run translated code. */
  static supports(mem) { return !!mem.space; }

  /** The region at rip, translating it if this execution makes it hot; null if it has none. */
  region(cpu, regions, rip) {
    const r = regions.run.get(rip);
    if (r) return r.fn;
    const n = (regions.counts.get(rip) ?? 0) + 1;
    if (n <= 0) return null;
    regions.counts.set(rip, n);
    return n < this.threshold ? null : this.translate(cpu, regions, rip);
  }

  translate(cpu, regions, rip) {
    // Lifting stops at code that cannot be fetched.
    const block = liftBlock(rip, (at) => { try { return cpu.fetch(at); } catch { return null; } });
    if (!block) { regions.counts.set(rip, -1); this.stats.failed++; return null; }
    let mod = modules.get(block.key);
    if (!mod) { modules.set(block.key, mod = new WebAssembly.Module(block.bytes)); this.stats.compiled++; }
    const fn = new WebAssembly.Instance(mod, regions.imports).exports.run;
    regions.run.set(rip, { fn, len: block.len });
    this.stats.lifted++;
    return fn;
  }

  /**
   * Run translated regions from cpu.rip, if it has one (or just became hot),
   * for at most about `budget` instructions, and return how many ran. The
   * interpreter then runs at least one instruction before entering again,
   * so an exit before an instruction it must run makes progress.
   */
  enter(cpu, mem, budget) {
    let regions = mem.regions;
    if (regions?.space !== mem.space) regions = mem.regions = new Regions(mem); // new, or moved by expand()
    let fn = this.region(cpu, regions, cpu.rip);
    if (!fn) return 0;
    mem.activate();
    const { u8, base } = mem.runtimeArea();
    const dv = new DataView(u8.buffer);
    const off = base + recordOffset(0);
    writeRegisters(cpu, dv, off);
    let n = 0;
    for (;;) {
      const ret = fn(off);
      n += ret >>> 2;
      if ((ret & 3) !== EXIT.NEXT || n >= budget || !(fn = this.region(cpu, regions, recordRip(dv, off)))) break;
    }
    readRegisters(cpu, dv, off);
    cpu.insnCount += n;
    this.stats.entries++;
    this.stats.insns += n;
    return n;
  }
}
