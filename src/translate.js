// Translated execution: hot code runs as WebAssembly (steps 3.4 and 4.1).
//
// The interpreter counts how often each block start runs (a block starts
// after any control transfer, lift.js's endsBlock). At `threshold` runs the
// block is lifted to a module as the entry of a region (with the blocks it
// branches to that have run, which loop inside the region), compiled once for every address space (the
// cache is keyed by address and bytes, since branch targets and rip-relative
// addresses are baked in), and instantiated per address space on its
// WebAssembly memory.
//
// Regions made in an earlier visit, or with the image (preload), are compiled
// by the hundred into one module (step 8.14); one lifted here has its own.
//
// Control may enter a region at any of its blocks (step 8.7), so a block is
// not counted, nor lifted again as an entry of its own, where a region
// already has it.
//
// A region lifted once is kept with the bytes it was lifted from, so a later
// process running the same code at the same address (every BusyBox applet
// runs much of the same code) instantiates it on the first execution of one
// of its blocks, without counting to the threshold or lifting again (step
// 4.3).
//
// An address space's regions outlive it: the pool leaves them with its slot
// (wasm-memory.js), and the next address space there that runs the same
// program takes them over without instantiating, once their bytes are
// checked: all whose bytes are mapped when it first enters translated code,
// already chained through the lookup cache, and the rest at the first run
// of one of their blocks (steps 5.1 and 5.3). A shell loop's every process thus finds the
// code the last one translated ready to run.
//
// enter() copies the CPU's registers into the task record and runs regions
// back to back while the next rip has one (they tail-call each other where
// the lookup cache knows the next one), copying the record back only when
// it stops: at a block without a region, an exit before an instruction the
// interpreter must run, or the end of the budget. Only the WebAssembly
// memory back end can run translated code; with the sparse one the
// interpreter runs everything.

import { liftRegion, regionModule, lookupEntry, lookupTarget, regionKey, pcmpistri, CHAIN } from './x86/lift.js';
import { EXIT, R, RUNTIME, recordOffset, recordRip, writeRegisters, readRegisters } from './x86/record.js';
import { Fault, PAGE_SIZE, PROT_EXEC, PROT_WRITE } from './memory.js';

/**
 * Where each region's function is, by key, shared by every address space and
 * translator: { bundle, index }. A bundle is the regions of one module: their
 * function bodies until one is first run, then the module, null if it does
 * not compile. A region lifted here is a bundle of its own at first; preloaded
 * ones share theirs (step 8.14), because control passing between modules costs
 * many times what it does inside one when they are thousands: each has its
 * own instance, and code on pages of its own.
 */
const modules = new Map();
/**
 * The regions in one bundle: V8 compiles each function when it first runs,
 * but decodes them all at once. As many regions lifted here are compiled
 * again as one (gather), since each module takes two memory mappings in V8,
 * and Linux gives a process 65,530: at about 32,000 modules V8 aborts, with
 * the tab, and npm run a few times, or rustc, makes as many regions.
 */
const BUNDLE = 1024;
let alone = []; // regions with a module each: { key, body, bundle }
/** Lifted regions by the rip of each of their blocks, shared likewise: [{ rip, key, blocks, code (each block's bytes), stops (rips) }]. */
const lifted = new Map();
const LIFTED_PER_RIP = 4;

/** Regions kept before all are dropped and hot code is translated again: each holds some kilobytes of machine code. */
const MAX_REGIONS = 65536;
let compiledRegions = 0;
const everyRegions = new Set(); // a WeakRef to each Regions, for flush()

/** Compile the regions with a module each as one bundle, and run them from it wherever they run. Not while translated code runs. */
function gather() {
  const bundle = { bodies: null, module: regionModule(alone.map((e) => e.body)) }, from = new Set(alone.map((e) => e.bundle));
  alone.forEach(({ key }, index) => modules.set(key, { bundle, index }));
  alone = [];
  for (const ref of everyRegions) {
    const regions = ref.deref();
    if (regions) regions.move(from, bundle); else everyRegions.delete(ref);
  }
}

/** Drop every compiled region. Preloaded ones not compiled yet stay. Not while translated code runs. */
function flush() {
  for (const [key, m] of modules) if (m.bundle.module !== undefined) modules.delete(key);
  for (const [rip, list] of lifted) {
    const left = list.filter((e) => modules.has(e.key));
    if (left.length) lifted.set(rip, left); else lifted.delete(rip);
  }
  for (const ref of everyRegions) {
    const regions = ref.deref();
    if (regions) regions.clear(); else everyRegions.delete(ref);
  }
  alone = [];
  compiledRegions = 0;
}

/** Where region `key`'s function is, its bundle compiled, or null if there is none. */
function compiled(key) {
  const m = modules.get(key);
  if (!m) return null;
  const { bundle } = m;
  if (bundle.module === undefined) {
    try { bundle.module = regionModule(bundle.bodies); } catch { bundle.module = null; }
    compiledRegions += bundle.bodies.length;
    bundle.bodies = null;
  }
  return bundle.module && m;
}

/** Keep lifted region `e` ({ rip, key, blocks, code, stops }) for any address space to take. */
function keep(e) {
  for (const { rip } of e.blocks) {
    const list = lifted.get(rip) ?? [];
    if (list.length < LIFTED_PER_RIP) lifted.set(rip, [...list, e]);
    else if (rip === e.rip) lifted.set(rip, [...list.slice(1), e]);
  }
}

/**
 * Regions lifted elsewhere, as `onLift` gave them (web/translation-cache.js):
 * kept as if lifted here, and compiled, with those near them in the list,
 * when an address space first takes one.
 */
export function preload(regions) {
  let bundle = null;
  for (const { rip, body, blocks, code, stops } of regions) {
    const key = regionKey(blocks, code);
    if (modules.has(key)) continue;
    if (!bundle || bundle.bodies.length === BUNDLE) bundle = { bodies: [], module: undefined };
    modules.set(key, { bundle, index: bundle.bodies.push(body) - 1 });
    keep({ rip, key, blocks, code, stops });
  }
}

/** The modules a region's code depends on, from src/: a change to any makes earlier translations stale. */
export const TRANSLATOR_FILES = ['translate.js', 'x86/lift.js', 'wasm/encode.js', 'x86/decode.js', 'x86/record.js', 'wasm-memory.js', 'memory.js'];
/** Table slots past which regions are not passed on to the next process: those of dropped regions are never reused. */
const MAX_SLOTS = 16384;

/**
 * One address space's regions, and the table that regions tail-call each
 * other through. The lookup cache in the runtime
 * area maps a rip to its region's table slot; it is only a hint, filled
 * whenever the JavaScript loop meets a region, and cleared whenever another
 * address space may have filled it (a new Regions, or a slot changing
 * tenant, wasm-memory.js). memory.js calls drop() when code changes.
 */
class Regions {
  constructor(mem) {
    this.mem = mem;
    this.space = mem.space; // instances are bound to this memory
    // The regions of the slot's last address space, instantiated on this
    // slot's part of this memory, wait in `kept` until their entry runs here.
    const warm = mem.warm?.space === mem.space && mem.warm.slots < MAX_SLOTS ? mem.warm : null;
    mem.warm = null;
    this.table = warm?.table ?? new WebAssembly.Table({ element: 'anyfunc', initial: 64 });
    this.slots = warm?.slots ?? 0;
    this.kept = warm ? new Map([...warm.kept, ...warm.run]) : new Map();
    this.lookup = mem.runtimeArea().base + RUNTIME.LOOKUP;
    const chain = () => new WebAssembly.Instance(CHAIN, { m: { tab: this.table } }).exports.chain;
    this.imports = warm?.imports ?? { m: { x87: x87Helper, pcmpistri, chain: chain(), mem: mem.space.wasm, lo: BigInt(mem.layout.floor), hi: BigInt(mem.layout.limit), marks: mem.marksBase(), lookup: this.lookup } };
    this.instances = warm?.instances ?? new Map(); // bundle -> its functions here
    this.run = new Map(); // block rip -> the region that runs it: { fn, entry, blocks, checked (runs from each block), slot, owner }
    this.pages = new Map(); // page -> regions with a block on it (some since dropped), for drop()
    this.lo = Infinity;     // [lo, hi) holds every block of `run`, so drop() skips other ranges at once
    this.hi = 0;
    this.hits = new Map(); // block start rip -> runs here (memory.js sets it to 0 when the code is written)
    mem.clearLookup();
    this.ref = new WeakRef(this);
    everyRegions.delete(warm?.ref); // its table and regions are this one's now
    everyRegions.add(this.ref);
  }

  /** Forget every region, and every run counted, as in a new address space. */
  clear() {
    for (const map of [this.run, this.kept]) for (const r of map.values()) { r.owner = null; r.fn = null; } // instructions may still point at it
    for (const map of [this.run, this.kept, this.pages, this.hits, this.instances]) map.clear();
    for (let i = 0; i < this.slots; i++) this.table.set(i, null);
    this.slots = 0;
    this.lo = Infinity;
    this.hi = 0;
    if (this.mem.resident) this.mem.clearLookup(); // else activate() does, before this one runs again
  }

  /** Give region r a table slot. */
  add(r) {
    if (this.slots === this.table.length) this.table.grow(this.table.length);
    r.slot = this.slots++;
    this.table.set(r.slot, r.fn);
    this.own(r);
  }

  /** The functions of a bundle's regions here. */
  functions(bundle) {
    let fns = this.instances.get(bundle);
    if (!fns) this.instances.set(bundle, fns = new WebAssembly.Instance(bundle.module, this.imports).exports);
    return fns;
  }

  /** Run the regions here whose functions are from the bundles `from` from `bundle`, which has them all. */
  move(from, bundle) {
    for (const r of new Set([...this.run.values(), ...this.kept.values()])) {
      const m = modules.get(r.entry.key);
      if (!r.fn || m?.bundle !== bundle) continue;
      r.fn = this.functions(bundle)[m.index];
      this.table.set(r.slot, r.fn);
    }
    for (const b of from) this.instances.delete(b);
  }

  /** Region r, which has a table slot, runs here: every block of it that no other region here has. */
  own(r) {
    r.owner = this;
    for (const b of r.blocks) {
      if (!this.run.has(b.rip)) this.run.set(b.rip, r);
      this.mem.addCodeRange(b.rip, b.len); // a store to the region's pages exits to the interpreter, which drops it
      for (let p = Math.floor(b.rip / PAGE_SIZE); p * PAGE_SIZE < b.rip + b.len; p++) {
        const set = this.pages.get(p);
        if (set) set.add(r); else this.pages.set(p, new Set([r]));
      }
      this.lo = Math.min(this.lo, b.rip);
      this.hi = Math.max(this.hi, b.rip + b.len);
    }
  }

  /** Put region r's block at rip in the lookup cache, so other regions chain to it. */
  link(dv, rip, r, block) {
    if (rip >= 2 ** 32) return;
    const e = this.lookup + lookupEntry(rip);
    dv.setUint32(e, rip, true);
    dv.setUint32(e + 4, lookupTarget(r.slot, block), true);
  }

  /** Drop regions overlapping [start, end), and their lookup cache entries. */
  drop(start, end) {
    if (end <= this.lo || start >= this.hi) return;
    const first = Math.floor(Math.max(start, this.lo) / PAGE_SIZE), last = Math.ceil(Math.min(end, this.hi) / PAGE_SIZE);
    const pages = last - first > this.pages.size
      ? [...this.pages.keys()].filter((p) => p >= first && p < last)
      : Array.from({ length: last - first }, (_, i) => first + i);
    for (const p of pages) {
      const set = this.pages.get(p);
      if (!set) continue;
      for (const r of set) if (r.owner !== this || this.dropIf(r, start, end)) set.delete(r);
      if (!set.size) this.pages.delete(p);
    }
  }

  /** Drop region r if a block of it overlaps [start, end). */
  dropIf(r, start, end) {
    if (!r.blocks.some((b) => b.rip < end && b.rip + b.len > start)) return false;
    this.table.set(r.slot, null);
    // Its instructions may still point at it, and outlive this address space.
    r.owner = null;
    r.fn = null;
    const dv = this.mem.resident && new DataView(this.space.wasm.buffer); // a tenant's entries were cleared when it left
    for (const { rip } of r.blocks) {
      if (this.run.get(rip) !== r) continue;
      this.run.delete(rip);
      if (rip >= 2 ** 32 || !dv) continue;
      const e = this.lookup + lookupEntry(rip);
      if (dv.getUint32(e, true) === rip) dv.setUint32(e + 4, 0, true);
    }
    return true;
  }
}

export class Translator {
  /**
   * @param {object} [opts]
   * @param {number} [opts.threshold] executions of a block start before it is translated: lifting,
   *   compiling and instantiating a block costs about as much as interpreting it a few hundred
   *   times, so a short-lived block is better left to the interpreter (tools/bench.js, browser-shell.js)
   * @param {number} [opts.check] entries of each region also run in the interpreter and compared (the region check)
   * @param {(e: {rip: number, body: Uint8Array, blocks: object[], code: Uint8Array[], stops: number[], file: string}) => void} [opts.onLift]
   *   called with each region compiled for the first time, and its function's body, to keep for preload();
   *   `file` names the mapping its entry is in (the program's or a library's path, or '')
   * @param {number} [opts.maxRegions] regions kept, by every translator, before all are dropped
   */
  constructor({ threshold = 100, check = 0, onLift = null, maxRegions = MAX_REGIONS } = {}) {
    this.maxRegions = maxRegions;
    this.threshold = threshold;
    this.check = check;
    this.onLift = onLift;
    this.stats = { lifted: 0, reused: 0, adopted: 0, compiled: 0, failed: 0, flushed: 0, entries: 0, insns: 0 };
  }

  /** Whether this address space can run translated code. */
  static supports(mem) { return !!mem.space; }

  /**
   * The decoded instruction at rip with, as `region` and `block`, the region
   * that runs it and the number of the block it starts there, translating
   * it if this execution makes it hot; null if it has none.
   */
  region(cpu, regions, rip) {
    // A region is found on the block's first decoded instruction (memory.js's
    // code cache, dropped when its code changes): one lookup.
    let insn = regions.mem.code.get(rip);
    if (!insn) try { insn = cpu.fetch(rip); } catch { return null; } // the interpreter reports the fault
    if (insn.region?.owner === regions) return insn;
    const here = regions.run.get(rip);
    if (here) return at(insn, here, rip);
    if (insn.failed) return null; // in this address space or another: decodings are shared (cpu.js)
    // Counts are kept per address space: a region costs an instance in each,
    // so it is worth one where the code runs often. The first run takes the
    // region lifted before from the same bytes, if there is one, or this
    // address space's own when another left its region on the instruction.
    // Code written since counts again from zero, as new code would.
    // Runs are also counted on the decoding, over every address space with
    // the same bytes: a block that is hot only over many processes is lifted
    // then, and from then on its first run in an address space takes it
    // (steps 5.2 and 5.3).
    const hits = regions.hits.get(rip);
    const n = (hits ?? 0) + 1;
    regions.hits.set(rip, n);
    insn.runs++;
    if (n < this.threshold && insn.runs >= this.threshold && !insn.lifted) {
      insn.lifted = true;
      if (!this.known(cpu, regions, rip)) this.lift(cpu, regions, rip, insn);
    }
    if (hits !== undefined && n < this.threshold) return null;
    const r = this.adopt(cpu, regions, rip) ?? this.reuse(cpu, regions, rip) ?? (n < this.threshold ? null : this.translate(cpu, regions, rip, insn));
    return r && at(insn, r, rip);
  }

  /** The region the slot's last address space left at rip, if its bytes are here; null if there is none. */
  adopt(cpu, regions, rip) {
    const r = regions.kept.get(rip);
    if (!r) return null;
    regions.kept.delete(rip);
    return r.fn && r.owner !== regions && matches(cpu, regions.mem, r.entry) ? this.take(regions, r) : null;
  }

  /**
   * Take over every region the slot's last address space left whose bytes
   * are already here, and put them in the lookup cache, so that they chain
   * to each other from the start instead of each going through enter() once.
   * The others wait for their first run (code not mapped yet, as a library's
   * before the dynamic linker maps it).
   */
  adoptAll(cpu, regions) {
    if (!regions.kept.size || !regions.mem.resident) return;
    const dv = new DataView(regions.space.wasm.buffer);
    for (const r of new Set(regions.kept.values())) {
      if (!r.fn || !matches(cpu, regions.mem, r.entry)) continue; // dropped, or other code
      this.take(regions, r);
      if (this.check) continue; // the region check leaves the cache empty
      r.blocks.forEach((b, i) => { if (regions.run.get(b.rip) === r) regions.link(dv, b.rip, r, i); });
    }
    for (const [rip, r] of regions.kept) if (r.owner === regions) regions.kept.delete(rip);
  }

  take(regions, r) {
    regions.own(r);
    this.stats.adopted++;
    return r;
  }

  /** A region lifted before with a block at rip, from the bytes that are here. */
  known(cpu, regions, rip) { return lifted.get(rip)?.find((e) => matches(cpu, regions.mem, e) && compiled(e.key)); }

  /** That region instantiated here; null if there is none. */
  reuse(cpu, regions, rip) {
    const e = this.known(cpu, regions, rip);
    if (!e) return null;
    this.stats.reused++;
    return this.instantiate(regions, e);
  }

  translate(cpu, regions, rip, insn) {
    const e = this.lift(cpu, regions, rip, insn);
    return e && this.instantiate(regions, e);
  }

  /** The region at rip lifted and compiled, or null if it cannot be. */
  lift(cpu, regions, rip, insn) {
    insn.lifted = true;
    // Lifting stops at code that cannot be fetched, and takes in the blocks that have run.
    const fetch = (at) => { try { return cpu.fetch(at); } catch { return null; } };
    const region = liftRegion(rip, fetch, (at) => regions.hits.get(at) > 0);
    // The interpreter runs an instruction a block stopped before; a block starts after it.
    for (const stop of region?.stops ?? []) stop.insn.blockEnd = true;
    if (!region?.body) { insn.failed = true; this.stats.failed++; return null; }
    const { blocks } = region;
    const e = { rip, key: region.key, blocks, code: blocks.map((b) => regions.mem.readBytes(b.rip, b.len)), stops: region.stops.map((s) => s.rip) };
    if (!compiled(e.key)) {
      const bundle = { bodies: null, module: regionModule([region.body]) };
      modules.set(e.key, { bundle, index: 0 });
      compiledRegions++;
      alone.push({ key: e.key, body: region.body, bundle });
      this.stats.compiled++;
      keep(e);
      this.onLift?.({ rip, body: region.body, blocks, code: e.code, stops: e.stops, file: regions.mem.vmaAt(rip)?.name ?? '' });
    }
    this.stats.lifted++;
    return e;
  }

  /** Region `e` (a lifted entry) instantiated in this address space. */
  instantiate(regions, e) {
    const { bundle, index } = compiled(e.key);
    const r = { fn: regions.functions(bundle)[index], entry: e, blocks: e.blocks, checked: e.blocks.map(() => 0), slot: -1, owner: null };
    regions.add(r);
    return r;
  }

  /**
   * Run translated regions from cpu.rip, if it has one (or just became hot),
   * for at most about `budget` instructions, and return how many ran.
   * Regions chain to each other directly through the lookup cache; this loop
   * takes over where the cache misses, and fills it. The
   * interpreter then runs at least one instruction before entering again,
   * so an exit before an instruction it must run makes progress.
   */
  enter(cpu, mem, budget) {
    if (compiledRegions >= this.maxRegions) { flush(); this.stats.flushed++; } else if (alone.length >= BUNDLE) gather();
    let regions = mem.regions;
    if (regions?.space !== mem.space) this.adoptAll(cpu, regions = mem.regions = new Regions(mem)); // new, or moved by expand()
    let to = this.region(cpu, regions, cpu.rip);
    if (!to) return 0;
    mem.activate();
    running = cpu;
    const { u8, base } = mem.runtimeArea();
    const dv = new DataView(u8.buffer);
    const off = base + recordOffset(0);
    writeRegisters(cpu, dv, off);
    let n = 0, rip = cpu.rip;
    for (;;) {
      // The region check runs one region at a time: it leaves the lookup cache empty.
      const { region: r, block } = to;
      if (!this.check) regions.link(dv, rip, r, block);
      const ret = r.checked[block] < this.check ? this.compare(cpu, mem, dv, off, r, block) : call(r.fn, dv, off, budget - n, block);
      n += ret >>> 2;
      if ((ret & 3) !== EXIT.NEXT || n >= budget || !(to = this.region(cpu, regions, rip = recordRip(dv, off)))) break;
    }
    readRegisters(cpu, dv, off);
    cpu.insnCount += n;
    this.stats.entries++;
    this.stats.insns += n;
    return n;
  }

  /**
   * The region check: run region `r` from its block number `block` and the
   * state in the record, and the interpreter from the same state, and throw
   * if they disagree. The
   * interpreter goes first, with a snapshot of each page before its first
   * write to it, so its writes can be undone before the region runs. Both
   * go on from a block's end to one of the region's next blocks while fewer
   * than CHECK_BUDGET instructions have run. Returns what the region returned.
   */
  compare(cpu, mem, dv, off, r, block) {
    const fn = r.fn; // the interpreter may drop the region
    r.checked[block]++;
    readRegisters(cpu, dv, off);
    const start = snapshot(cpu);
    const insnCount = cpu.insnCount;
    const saved = new Map(); // page number -> contents before the interpreter wrote it
    const pageData = mem.pageData;
    mem.pageData = function (addr, access) {
      const no = Math.floor(addr / PAGE_SIZE);
      if (access & PROT_WRITE && !saved.has(no)) saved.set(no, pageData.call(this, addr, 0).slice());
      return pageData.call(this, addr, access);
    };
    const states = [snapshot(cpu)]; // after each step
    let fault = null, ended = false;
    try {
      for (let b = r.blocks[block], i = 0; ;) {
        cpu.step();
        states.push(snapshot(cpu));
        if (++i < b.count) continue;
        if (states.length - 1 >= CHECK_BUDGET || !b.next.includes(cpu.rip)) { ended = true; break; }
        b = r.blocks.find((x) => x.rip === cpu.rip);
        i = 0;
      }
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      fault = e;
    } finally {
      delete mem.pageData;
    }
    const steps = states.length - 1;
    const written = [...saved.keys()].map((no) => [no, mem.readBytes(no * PAGE_SIZE, PAGE_SIZE)]);
    for (const [no, d] of saved) mem.writeBytes(no * PAGE_SIZE, d);
    for (const b of r.blocks) mem.addCodeRange(b.rip, b.len); // marked again, if the interpreter's stores cleared them
    mem.lastPageNo = -1;
    cpu.insnCount = insnCount;
    cpu.r = start.r; cpu.rip = start.rip; cpu.flags = start.flags; cpu.xmm.set(start.xmm); cpu.x87.setState(start.x87);

    const ret = fn(off, 0, CHECK_BUDGET, block);
    const k = ret >>> 2, status = ret & 3;
    readRegisters(cpu, dv, off);
    const got = snapshot(cpu);
    const where = `region at 0x${start.rip.toString(16)} (${r.blocks.length} blocks, run ${r.checked[block]} from block ${block})`;
    const fail = (why) => { throw new Error(`region check: ${where}: ${why}`); };
    if (status === EXIT.NEXT && (!ended || k !== steps)) fail(`ran ${k} instructions, the interpreter ${steps}${fault ? ` then faulted: ${fault.message}` : ''}`);
    if (status === EXIT.FAULT && (!fault || steps !== k)) fail(`exited before instruction ${k} for a fault; the interpreter ${fault ? `faulted at ${steps}` : 'did not fault'}`);
    if (status === EXIT.FALLBACK && steps < k) fail(`fell back at instruction ${k}; the interpreter faulted at ${steps}: ${fault?.message}`);
    const diff = differ(states[k], got);
    if (diff) fail(`after ${k} instructions, ${diff}`);
    // Memory as the interpreter left it, when it ran exactly as far.
    if (steps === k && !(fault && status !== EXIT.FAULT)) {
      for (const [no, want] of written) {
        const have = mem.readBytes(no * PAGE_SIZE, PAGE_SIZE);
        const i = want.findIndex((b, j) => b !== have[j]);
        if (i >= 0) fail(`memory at 0x${(no * PAGE_SIZE + i).toString(16)} is 0x${have[i].toString(16)}, the interpreter wrote 0x${want[i].toString(16)}`);
      }
    }
    return ret;
  }
}

/**
 * Run a chain of regions from `fn`. Should the stack run out as one hands
 * over to the next, the record holds all there is to go on from: the slice
 * ends there, taken to have run its budget. Inside a region it is an error.
 */
function call(fn, dv, off, budget, block) {
  try {
    return fn(off, 0, budget, block);
  } catch (e) {
    if (!(e instanceof RangeError) || dv.getUint32(off + R.STATUS, true) === EXIT.RUNNING) throw e;
    return (budget << 2) | EXIT.NEXT;
  }
}

/** Instruction `insn`, at rip, marked as starting one of region r's blocks. */
function at(insn, r, rip) {
  insn.region = r;
  insn.block = r.blocks.findIndex((b) => b.rip === rip);
  return insn;
}

/**
 * Whether memory holds the bytes lifted entry `e` was made from, executable.
 * If so, the instructions its blocks stopped before are marked as block
 * ends, as translate() marked them where it was lifted.
 */
function matches(cpu, mem, e) {
  if (!e.blocks.every((b, i) => holds(mem, b.rip, e.code[i]))) return false;
  for (const at of e.stops) try { cpu.fetch(at).blockEnd = true; } catch { /* the interpreter reports the fault */ }
  return true;
}

/** Whether memory holds `code` at addr, executable. */
function holds(mem, addr, code) {
  try {
    for (let i = 0; i < code.length;) {
      const d = mem.pageData(addr + i, PROT_EXEC), off = (addr + i) & (PAGE_SIZE - 1), n = Math.min(PAGE_SIZE - off, code.length - i);
      for (let j = 0; j < n; j++) if (d[off + j] !== code[i + j]) return false;
      i += n;
    }
  } catch (e) {
    if (e instanceof Fault) return false;
    throw e;
  }
  return true;
}

/** Instructions the region check lets a region and the interpreter run: loops go round a few times. */
const CHECK_BUDGET = 100;

const snapshot = (cpu) => ({ r: cpu.r.slice(), rip: cpu.rip, flags: cpu.flags, xmm: cpu.xmm.slice(), x87: cpu.x87.state() });

/** How two snapshots differ, or null. */
function differ(want, got) {
  const hex = (v) => '0x' + v.toString(16);
  for (let i = 0; i < 16; i++) if (want.r[i] !== got.r[i]) return `register ${i} is ${hex(got.r[i])}, the interpreter has ${hex(want.r[i])}`;
  if (want.rip !== got.rip) return `rip is ${hex(got.rip)}, the interpreter has ${hex(want.rip)}`;
  if (want.flags !== got.flags) return `flags are ${hex(got.flags)}, the interpreter has ${hex(want.flags)}`;
  const j = want.xmm.findIndex((b, i) => b !== got.xmm[i]);
  if (j >= 0) return `xmm${j >> 4} byte ${j & 15} is ${hex(got.xmm[j])}, the interpreter has ${hex(want.xmm[j])}`;
  const [a, b] = [want.x87, got.x87].map((s) => JSON.stringify(s, (k, v) => (typeof v === 'bigint' ? hex(v) : v)));
  if (a !== b) return `the x87 state is ${b}, the interpreter has ${a}`;
  return null;
}

const NOT_HERE = () => { throw new Fault('SIGILL', null, 'not implemented'); };

/**
 * The CPU that translated code runs for, set by enter(). Not one per
 * Regions: a region instantiated for one address space runs in the next
 * one its slot holds (adopt), and its imports are the first one's.
 */
let running = null;

/**
 * m.x87 (lift.js, step 4.8): run the x87 instruction at `rip` on the CPU's
 * x87 state with the interpreter's exact code, its memory operand at `addr`
 * (checked by the region) and the flags `flags`. Returns the flags it leaves,
 * or the status word for fnstsw ax, or -1 with nothing changed if it faults
 * or is not implemented, for the interpreter to run it.
 */
function x87Helper(rip, addr, flags) {
  const cpu = running;
  const insn = cpu.fetch(rip), x = cpu.x87;
  const saved = insn.mod !== 3 ? x.state() : null; // a fault can come after part of the instruction is done
  cpu.flags = flags;
  try {
    x.exec(insn, NOT_HERE, addr);
  } catch (e) {
    if (!(e instanceof Fault)) throw e;
    if (saved) x.setState(saved);
    return -1;
  }
  return insn.opcode === 0xdf && insn.mod === 3 && (insn.reg & 7) === 4 ? x.status() : cpu.flags;
}
