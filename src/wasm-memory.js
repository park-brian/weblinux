// The WebAssembly back end of guest memory: the same mappings and checks as
// the sparse back end (memory.js), with every page stored in a
// WebAssembly.Memory that translated code can import.
//
// Guest address g lives at byte g - 0x10000 of its WebAssembly memory, so the
// first 64 KB of the guest wrap past the end of memory and trap in unchecked
// code, and guest addresses stop at 4 GB. Each address space starts with a
// runtime area just under 2 MB (CPU records and caches, see the spec) that the kernel
// never maps for the guest. Programs are laid out bottom-up so a memory stays
// as small as its processes; it grows to cover every mapping and never
// shrinks.
//
// Pages are eager. Translated code reads and writes the memory directly, with
// no first-touch path, so a private file mapping is copied in when it is
// mapped, and the memory always covers every mapping. What a process holds is
// then simply its mapped pages that are not zero: fork copies those, a slot
// swap saves those, and release zeroes those. Untouched pages read as zero
// and cost nothing (the browser commits them on first write), so scanning
// for them is the price of not knowing which pages translated code wrote.
//
// Browsers allow only about 124 such memories per page (experiment 7), so a
// MemoryPool lets small processes share them. Their sizes count too, used or
// not: with some gigabytes of memories, Chromium collects garbage nearly all
// the time (step 8.9), so slots are small and a memory grows a little at a
// time. A shared memory is cut into
// slots of `sliceSize` bytes; a process that outgrows its slot moves, at the
// same addresses, to a memory of its own (a memory with one slot).
//
// A copy for fork must keep the parent's addresses, so it needs the same slot
// in another memory. When no such slot is free, the child becomes a second
// tenant of its parent's slot: only one task runs at a time, so a slot holds
// the pages of whichever tenant ran last, and the others keep theirs in
// JavaScript (the sparse page store of memory.js) until the scheduler calls
// activate(). Most children exec soon after fork and move to a fresh slot, so
// the swapping lasts only that long. fork therefore never fails for want of
// memories.

import { Memory, PAGE_SIZE, PROT_READ, PROT_WRITE } from './memory.js';
import { RUNTIME } from './x86/record.js';
import { Module, OP } from './wasm/encode.js';

export const BIAS = 0x10000;
const WASM_PAGE = 65536;
const MAX_WASM_PAGES = 65535; // 4 GB minus the 64 KB bias
const FULL = MAX_WASM_PAGES * WASM_PAGE;
const GROW = 1024; // a memory doubles as it grows, up to this many pages (64 MB) at a time

const PROT_NONE = 0;
// Bits of a page's byte in the runtime area's permission table, where an
// unmapped page's byte is 0. Translated loads exit unless READABLE is set,
// and stores unless WRITABLE is.
/** The page is mapped readable. */
export const READABLE = 0x01;
/** The page is mapped readable and writable, and holds no decoded instructions. */
export const WRITABLE = 0x02;

/**
 * held(at, end): the first page at or after byte `at` and before `end` (both
 * page aligned) with a byte that is not zero, else `end`. A scan in
 * WebAssembly, 64 bytes a step, is about six times faster than one in
 * JavaScript, and release, fork and swaps scan every mapped page.
 */
const HELD = (() => {
  const m = new Module();
  m.importMemory('m', 'mem', { min: 0, max: MAX_WASM_PAGES });
  m.func(m.type(['i32', 'i32'], ['i32']), ['i32'], (c) => {
    const at = 0, end = 1, pageEnd = 2;
    const load = (offset) => c.localGet(at).simd('v128_load', offset);
    c.loop() // pages
      .localGet(at).localGet(end).op(OP.i32_ge_u).if().localGet(end).return().end()
      .localGet(at).i32Const(PAGE_SIZE).op(OP.i32_add).localSet(pageEnd)
      .loop(); // 64 bytes at a time
    load(0); load(16); c.simd('v128_or'); load(32); load(48); c.simd('v128_or').simd('v128_or').simd('v128_any_true');
    c.if().localGet(at).i32Const(-PAGE_SIZE).op(OP.i32_and).return().end()
      .localGet(at).i32Const(64).op(OP.i32_add).localTee(at).localGet(pageEnd).op(OP.i32_lt_u).brIf(0)
      .end()
      .br(0)
      .end()
      .op(OP.unreachable);
  });
  m.export('held', 'func', 0).funcName(0, 'held');
  return new WebAssembly.Module(new Uint8Array(m.bytes()));
})();

/** One WebAssembly.Memory and the address spaces in its slots. */
class Space {
  constructor(slots) {
    this.wasm = new WebAssembly.Memory({ initial: 256, maximum: MAX_WASM_PAGES }); // 16 MB to start
    this.scan = new WebAssembly.Instance(HELD, { m: { mem: this.wasm } }).exports.held;
    this.u8 = new Uint8Array(this.wasm.buffer);
    this.tenants = Array.from({ length: slots }, () => new Set()); // slot -> its address spaces
    this.resident = new Array(slots).fill(null);                   // slot -> the one whose pages are in it
    this.warm = new Array(slots).fill(null);                       // slot -> { exe, regions } its last address space left
  }

  /** Grow so that bytes [0, end) exist. Every resident address space drops its cached page view. */
  ensure(end) {
    if (end <= this.u8.length) return;
    const pages = this.u8.length / WASM_PAGE;
    const want = Math.min(MAX_WASM_PAGES, Math.max(Math.ceil(end / WASM_PAGE), pages + Math.min(pages, GROW)));
    this.wasm.grow(want - pages);
    this.u8 = new Uint8Array(this.wasm.buffer);
    for (const m of this.resident) if (m) m.lastPageNo = -1;
  }

  get empty() { return this.tenants.every((t) => !t.size); }

  /** Call fn(host) for each page in bytes [start, end) that is not all zero (pages past the memory's end are). */
  eachHeld(start, end, fn) {
    end = Math.min(end, this.u8.length);
    for (let host = start; (host = this.scan(host, end) >>> 0) < end; host += PAGE_SIZE) fn(host);
  }
}

export class MemoryPool {
  /**
   * @param {object} [opts]
   * @param {number} [opts.maxMemories] WebAssembly memories this pool may create
   * @param {number} [opts.sliceSize] bytes of guest address space in each slot of a shared memory
   * @param {number} [opts.keep] empty memories kept for reuse rather than dropped, of one slot and shared each
   */
  constructor({ maxMemories = 100, sliceSize = 64 << 20, keep = 4 } = {}) {
    if (!(maxMemories >= 1)) throw new RangeError('a pool needs at least one memory');
    this.maxMemories = maxMemories;
    this.sliceSize = sliceSize;
    this.keep = keep;
    this.shared = [];    // memories cut into slots
    this.dedicated = []; // memories of one slot
    this.spare = [];     // empty memories of one slot, kept for reuse
    this.outgrew = new Set(); // programs that outgrew a slot, which start in a memory of their own from then on
  }

  get memories() { return this.shared.length + this.dedicated.length + this.spare.length; }

  newSpace(slots) {
    if (this.memories >= this.maxMemories) {
      if (!this.spare.length) return null;
      this.spare.shift(); // give a spare back rather than fail
    }
    return new Space(slots);
  }

  /**
   * A free slot in a shared memory: slot `index` if given, else any, keeping
   * slot 0 (the only one that holds executables linked at low addresses) for
   * last. A slot that last ran `exe` comes first.
   */
  slot(index = -1, exe = null) {
    const free = (s, i) => !s.tenants[i].size && (index < 0 ? i > 0 : i === index);
    if (exe) for (const s of this.shared) { const i = s.warm.findIndex((w, i) => w?.exe === exe && free(s, i)); if (i >= 0) return [s, i]; }
    for (const s of this.shared) { const i = index >= 0 ? (free(s, index) ? index : -1) : s.tenants.findIndex((t, i) => free(s, i)); if (i >= 0) return [s, i]; }
    if (index < 0) for (const s of this.shared) if (!s.tenants[0].size) return [s, 0];
    const s = this.newSpace(Math.floor(FULL / this.sliceSize));
    if (!s) return null;
    this.shared.push(s);
    return [s, index >= 0 ? index : 1];
  }

  /** A memory of its own: a spare that last ran `exe`, else a new one, else the spare unused the longest. */
  whole(exe = null) {
    const i = exe ? this.spare.findIndex((s) => s.warm[0]?.exe === exe) : -1;
    const s = i < 0 && this.spare.length < this.keep ? this.newSpace(1) : this.spare.splice(Math.max(i, 0), 1)[0] ?? this.newSpace(1);
    if (s) this.dedicated.push(s);
    return s;
  }

  /**
   * A new, empty address space. `low` asks for one whose addresses start at
   * the bottom of the guest range, for executables that are not position
   * independent; `exe`, the program it will run, for a slot that last ran it
   * (whose translated code it can take over); `whole`, for a memory of its
   * own, for a program too large for a slot. With every memory in use it
   * shares the least crowded slot.
   */
  create({ low = false, exe = null, whole = false } = {}) {
    let s = whole || this.outgrew.has(exe) ? this.whole(exe) : null;
    const got = whole || s ? null : this.slot(low ? 0 : -1, exe);
    if (got) return new WasmMemory({ pool: this, space: got[0], slot: got[1], exe });
    s ??= this.whole(exe);
    if (s) return new WasmMemory({ pool: this, space: s, slot: null, exe });
    const [space, i] = (whole && this.leastCrowded(this.dedicated)) || this.leastCrowded([...this.shared, ...this.dedicated], low);
    return new WasmMemory({ pool: this, space, slot: space.tenants.length > 1 ? i : null, resident: false, exe });
  }

  /** [space, slot] with the fewest tenants among `spaces`, or null if there are none; `low` as in create(). */
  leastCrowded(spaces, low = false) {
    let best = null;
    for (const sp of spaces) {
      for (const i of low ? [0] : sp.tenants.keys()) if (!best || sp.tenants[i].size < best[0].tenants[best[1]].size) best = [sp, i];
    }
    return best;
  }

  /** An address space no longer uses its slot. The last one leaves `regions` (translate.js) there for the next. */
  leave(space, slot, m, regions = null) {
    const i = slot ?? 0;
    space.tenants[i].delete(m);
    if (space.resident[i] === m) space.resident[i] = null;
    if (space.tenants[i].size) return;
    space.warm[i] = regions && { exe: m.exe, regions };
    if (slot === null) {
      this.dedicated.splice(this.dedicated.indexOf(space), 1);
      this.spare.push(space);
      if (this.spare.length > this.keep) this.spare.shift();
    } else if (space.empty && this.shared.filter((s) => s.empty).length > Math.max(1, this.keep)) {
      this.shared.splice(this.shared.indexOf(space), 1); // keep a few empty shared memories, with what their slots last ran
    }
  }
}

export class WasmMemory extends Memory {
  /**
   * Standalone, it has a memory of its own. A MemoryPool passes a space and a
   * slot (null for a memory of one slot), and `resident: false` for a second
   * tenant of a slot, whose pages stay in JavaScript until activate().
   * `exe` names the program it runs: the regions a slot's last address space
   * left are passed on (as `warm`) only to one running the same program.
   */
  constructor({ pool = null, space = null, slot = null, resident = true, exe = null } = {}) {
    super();
    this.pool = pool;
    this.space = space ?? new Space(1);
    this.slot = slot;
    this.exe = exe;
    this.resident = false;
    const i = slot ?? 0;
    if (!this.space.tenants[i].size) {
      const w = this.space.warm[i];
      this.space.warm[i] = null;
      this.warm = exe && w?.exe === exe ? w.regions : null;
    }
    this.space.tenants[i].add(this);
    this.layout = this.place();
    if (resident) this.activate();
  }

  get wasm() { return this.space.wasm; }

  /** The layout of its slot, or of a whole memory. */
  place() {
    const size = this.slot === null ? FULL : this.pool.sliceSize;
    const base = (this.slot ?? 0) * size + BIAS; // the address space's first guest address
    return {
      floor: base + RUNTIME.SIZE,             // the runtime area comes first
      limit: base + size,
      runtimeArea: base,
      execBase: base - BIAS + 0x1000000,      // PIE executables 16 MB in
      stackBase: base + RUNTIME.SIZE,         // the stack right above the runtime area, when it fits
      brkHole: Math.min(64 << 20, size / 8),  // room for the program break above the executable
      mmapBase: base - BIAS + 0x1000000,      // moved by the loader above everything it placed
      bottomUp: true,
    };
  }

  /** Put this address space's pages in its slot, moving the current tenant's out. Called before it runs. */
  activate() {
    if (this.resident) return;
    const i = this.slot ?? 0;
    this.space.resident[i]?.evict();
    this.space.resident[i] = this;
    this.resident = true;
    const saved = this.data;
    this.data = new Map();
    this.cover();
    for (const [no, d] of saved) this.getPage(no).set(d);
    this.lastPageNo = -1;
    this.permit(this.layout.floor, this.layout.limit); // the table may hold the slot's other tenant's
    if (this.regions) this.clearLookup(); // it may hold another tenant's regions (a new Regions clears it too)
  }

  /** Empty the region lookup cache in the runtime area (translate.js). */
  clearLookup() {
    const { u8, base } = this.runtimeArea();
    u8.fill(0, base + RUNTIME.LOOKUP, base + RUNTIME.LOOKUP + RUNTIME.LOOKUP_SIZE);
  }

  /** Move this address space's pages out of its slot, into JavaScript. */
  evict() {
    if (!this.resident) return;
    const u8 = this.space.u8;
    this.eachHeld((no, host) => {
      this.data.set(no, u8.slice(host, host + PAGE_SIZE));
      u8.fill(0, host, host + PAGE_SIZE);
    });
    this.space.resident[this.slot ?? 0] = null;
    this.resident = false;
    this.lastPageNo = -1;
  }

  /** Call fn(pageNo, hostOffset) for every mapped page that is not zero, while resident. */
  eachHeld(fn) {
    for (const v of this.vmas) if (v.used) this.space.eachHeld(v.start - BIAS, v.end - BIAS, (host) => fn((host + BIAS) / PAGE_SIZE, host));
  }

  /** Grow the memory to cover every accessible mapping, so its pages are always present. */
  cover() {
    if (!this.resident) return;
    let end = 0;
    for (const v of this.vmas) if (v.prot !== PROT_NONE) end = Math.max(end, v.end);
    this.space.ensure(end - BIAS);
  }

  // Mapping changes: the base class edits the mapping list and zeroes what
  // was there; here the memory grows to cover it and file contents go in.

  map(addr, len, prot, file = null, offset = 0, name = '', shared = null) {
    super.map(addr, len, prot, file, offset, name, shared);
    this.cover();
    this.permit(addr, addr + len);
    if (file && offset < file.length) {
      const n = Math.min(Math.ceil(len / PAGE_SIZE) * PAGE_SIZE, file.length - offset);
      this.writeBytes(addr, file.subarray(offset, offset + n));
    }
  }

  unmap(addr, len) {
    super.unmap(addr, len);
    this.permit(addr, addr + len);
  }

  protect(addr, len, prot) {
    const ok = super.protect(addr, len, prot);
    if (ok) { this.cover(); this.permit(addr, addr + len); }
    return ok;
  }

  widen(addr, len, prot) {
    super.widen(addr, len, prot);
    this.cover();
    this.permit(addr, addr + len);
  }

  /** A copy at the same addresses, for fork. */
  clone() {
    let space = null, slot = null, resident = true;
    if (this.pool) {
      const got = this.slot !== null ? this.pool.slot(this.slot, this.exe) : null;
      if (got) [space, slot] = got;
      else if (!(space = this.pool.whole(this.exe))) [space, slot, resident] = [this.space, this.slot, false];
    }
    const m = new WasmMemory({ pool: this.pool, space, slot, resident, exe: this.exe });
    m.vmas = this.vmas.map((v) => ({ ...v }));
    m.maxPages = this.maxPages;
    m.hasShared = this.hasShared;
    m.layout.mmapBase = this.layout.mmapBase;
    m.cover();
    m.permit(m.layout.floor, m.layout.limit);
    m.copyPages(this);
    return m;
  }

  /**
   * Move to a memory of its own, at the same addresses, when the slot is too
   * small, or to share the least crowded such memory when no more can be
   * made. False if it already has one or there is none to share.
   */
  expand() {
    if (this.slot === null || !this.pool) return false;
    const s = this.pool.whole() ?? this.pool.leastCrowded(this.pool.dedicated)?.[0];
    if (!s) return false;
    if (this.exe) this.pool.outgrew.add(this.exe);
    this.evict();
    this.pool.leave(this.space, this.slot, this, this.regions); // its regions stay with the slot they are bound to
    this.regions = null;
    this.space = s;
    this.slot = null;
    s.warm[0] = null;
    s.tenants[0].add(this);
    this.layout = { ...this.place(), mmapBase: this.layout.mmapBase };
    this.activate(); // covers the mappings in the new memory
    return true;
  }

  // ---- the permission table ----
  //
  // Translated code checks the bytes of the pages it reads or writes in the
  // permission table and exits before an access the mappings do not allow,
  // so that the interpreter makes it and raises the fault, and before a
  // store to a page that holds decoded instructions, so that the
  // interpreter makes the store and drops the stale decodings and regions
  // (memory.js, onCodeWrite). Only a resident address space keeps its
  // table; it writes it all again when it becomes resident.

  /** Index in the permission table of guest page `page`. */
  markIndex(page) { return page - this.layout.runtimeArea / PAGE_SIZE; }

  /** The byte offset in the memory of the mark of the first page the guest can use (layout.floor). */
  marksBase() { return this.runtimeArea().base + RUNTIME.PERMISSIONS + this.markIndex(this.layout.floor / PAGE_SIZE); }

  /** The bits of page `page` in the table, from its mapping and whether it holds code. */
  access(page) {
    const v = this.vmaAt(page * PAGE_SIZE);
    if (!v || !(v.prot & PROT_READ)) return 0;
    return v.prot & PROT_WRITE && !this.codePages.has(page) ? READABLE | WRITABLE : READABLE;
  }

  /** Set page `page`'s byte, after it gained code (`on`) or lost it. */
  mark(page, on) {
    if (!this.resident) return;
    const { u8, base } = this.runtimeArea();
    const i = base + RUNTIME.PERMISSIONS + this.markIndex(page);
    u8[i] = on ? u8[i] & ~WRITABLE : this.access(page);
  }

  /** Set the bytes of the pages of [start, end), after a change to their mappings. */
  permit(start, end) {
    if (!this.resident) return;
    start = Math.max(start, this.layout.floor);
    end = Math.min(Math.ceil(end / PAGE_SIZE) * PAGE_SIZE, this.layout.limit);
    if (start >= end) return;
    const { u8, base } = this.runtimeArea();
    const at = (a) => base + RUNTIME.PERMISSIONS + this.markIndex(a / PAGE_SIZE);
    u8.fill(0, at(start), at(end));
    for (const v of this.vmas) {
      if (v.end <= start || v.start >= end || !(v.prot & PROT_READ)) continue;
      u8.fill(v.prot & PROT_WRITE ? READABLE | WRITABLE : READABLE, at(Math.max(v.start, start)), at(Math.min(v.end, end)));
    }
    const first = start / PAGE_SIZE, last = end / PAGE_SIZE;
    if (last - first < this.codePages.size) {
      for (let p = first; p < last; p++) if (this.codePages.has(p)) u8[at(p * PAGE_SIZE)] &= ~WRITABLE;
    } else {
      for (const p of this.codePages.keys()) if (p >= first && p < last) u8[at(p * PAGE_SIZE)] &= ~WRITABLE;
    }
  }

  addCodeRange(addr, len) {
    super.addCodeRange(addr, len);
    for (let p = Math.floor(addr / PAGE_SIZE), last = Math.floor((addr + len - 1) / PAGE_SIZE); p <= last; p++) this.mark(p, true);
  }

  onCodeWrite(page) {
    super.onCodeWrite(page);
    this.mark(page, false);
  }

  flushCode(start = 0, end = Infinity) {
    const pages = [...this.codePages.keys()].filter((page) => page * PAGE_SIZE < end && (page + 1) * PAGE_SIZE > start);
    super.flushCode(start, end);
    for (const page of pages) this.mark(page, false);
  }

  /** The runtime area at the bottom of its slot (or memory), grown into existence. Valid until the memory next grows. */
  runtimeArea() {
    const base = this.layout.runtimeArea - BIAS;
    this.space.ensure(base + RUNTIME.SIZE);
    return { u8: this.space.u8, base };
  }

  // ---- page store: in the slot while resident, else memory.js's ----
  //
  // While resident every mapped page is present (the memory covers it, and
  // file contents went in at map time), so the base class never sees a page
  // missing and never copies from a file on first touch.

  getPage(no) {
    if (!this.resident) return super.getPage(no);
    const host = no * PAGE_SIZE - BIAS;
    this.space.ensure(host + PAGE_SIZE);
    return this.space.u8.subarray(host, host + PAGE_SIZE);
  }

  newPage(no) { return this.resident ? this.getPage(no) : super.newPage(no); }

  /** Pages holding something other than zeros. */
  pageCount() {
    if (!this.resident) return super.pageCount();
    let n = 0;
    this.eachHeld(() => n++);
    return n;
  }

  dropPages(first, last) {
    if (!this.resident) return super.dropPages(first, last);
    const sp = this.space;
    sp.eachHeld(first * PAGE_SIZE - BIAS, last * PAGE_SIZE - BIAS, (host) => sp.u8.fill(0, host, host + PAGE_SIZE));
  }

  /** The pages of `from` (any back end) copied in. */
  copyPages(from) {
    if (from instanceof WasmMemory && from.resident) {
      const src = from.space.u8;
      from.eachHeld((no, host) => (this.getPage(no) ?? this.newPage(no)).set(src.subarray(host, host + PAGE_SIZE)));
    } else {
      for (const [no, d] of from.data) this.newPage(no).set(d);
    }
  }

  /**
   * The last user is gone: zero what it held, so its slot can be reused,
   * and leave its translated regions there for the next address space.
   */
  release() {
    this.saveShared(); // before the pages are zeroed
    if (this.resident) {
      const u8 = this.space.u8;
      this.eachHeld((no, host) => u8.fill(0, host, host + PAGE_SIZE));
    }
    const regions = this.regions?.space === this.space ? this.regions : null;
    this.regions = null; // kept whole, not dropped as code being unmapped
    super.release();
    this.pool?.leave(this.space, this.slot, this, regions);
  }
}
