// Guest memory: mappings, permissions and page contents.
//
// `Memory` is the sparse back end: a paged 64-bit address space whose pages
// are allocated on first touch. Addresses are JavaScript numbers, which hold
// every canonical user-space address (below 2^47) exactly. It lets the
// interpreter run a process at the addresses Linux would use, which lockstep
// needs. `WasmMemory` (wasm-memory.js) keeps the same mappings over one
// WebAssembly memory, for the browser and translated code; the two differ
// only in the page store methods at the end of this class and in `layout`.

import { RUNTIME, RECORD_SIZE } from './x86/record.js';

export const PAGE_SIZE = 4096;
const PAGE_MASK = PAGE_SIZE - 1;

export const PROT_READ = 1;
export const PROT_WRITE = 2;
export const PROT_EXEC = 4;

const USER_LIMIT = 2 ** 47;

/** Where the loader and kernel place things: Linux's choices with randomisation off. */
export const LINUX_LAYOUT = {
  floor: 0,
  limit: USER_LIMIT,
  execBase: 0x555555554000,   // ELF_ET_DYN_BASE, for PIE executables
  interpBase: 0x7ffff7fc3000, // roughly where ld.so lands
  stackTop: 0x7ffffffff000,
  mmapBase: 0x7f0000000000,
  bottomUp: false,
};

export class Fault extends Error {
  /**
   * @param {string} signal e.g. 'SIGSEGV'
   * @param {number|null} addr faulting address, if any
   * @param {string} message
   */
  constructor(signal, addr, message) {
    super(message);
    this.signal = signal;
    this.addr = addr;
  }
}

/** Part [start, end) of a mapping, keeping its offset (in its file or shared pages) in step. */
function slice(v, start, end) {
  const out = { start, end, prot: v.prot, used: v.used };
  if (v.name) out.name = v.name;
  if (v.file) out.file = v.file;
  if (v.shared) out.shared = v.shared;
  if (v.file || v.shared) out.offset = v.offset + (start - v.start);
  return out;
}

export class Memory {
  constructor() {
    /**
     * Mapped ranges, sorted and non-overlapping: { start, end, prot, used } with page-aligned bounds. One
     * that is not `used` only reserves addresses: never accessible, it holds nothing to copy or clear.
     */
    this.vmas = [];
    /** Page contents, allocated on first touch. Untouched mapped pages read as zero. */
    this.data = new Map();
    this.lastPageNo = -1;
    this.lastData = null;
    this.lastProt = 0;
    /** Decoded instructions by address, shared by every thread of the address space. */
    this.code = new Map();
    this.codePages = new Map();
    /** Touched pages allowed before the process is killed as out of memory. */
    this.maxPages = (512 << 20) / PAGE_SIZE;
    /** Processes using this address space. */
    this.users = 1;
    /** Where the loader and kernel place things. */
    this.layout = LINUX_LAYOUT;
    /** Whether any mapping is shared (shared.js): only then is there anything to sync. */
    this.hasShared = false;
  }


  /** A private copy for fork. File-backed pages not yet touched stay lazy. */
  clone() {
    const m = new this.constructor();
    m.vmas = this.vmas.map((v) => ({ ...v }));
    m.maxPages = this.maxPages;
    m.hasShared = this.hasShared;
    m.copyPages(this);
    return m;
  }

  /** Cache a decoded instruction, indexed by the pages its bytes occupy. */
  addCode(addr, insn) {
    this.code.set(addr, insn);
    this.addCodeRange(addr, insn.len);
  }

  /** Note that [addr, addr + len) holds code (decoded or translated): a store to its pages drops what came from it. */
  addCodeRange(addr, len) {
    const first = Math.floor(addr / PAGE_SIZE), last = Math.floor((addr + len - 1) / PAGE_SIZE);
    for (let p = first; p <= last; p++) {
      const list = this.codePages.get(p);
      if (list) list.push(addr); else this.codePages.set(p, [addr]);
    }
  }

  /** Called when a store hits an executable page: drop decodings from it, and the translator's counts. */
  onCodeWrite(page) {
    this.regions?.drop(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const list = this.codePages.get(page);
    if (!list) return;
    for (const addr of list) {
      this.code.delete(addr);
      if (this.regions?.hits.has(addr)) this.regions.hits.set(addr, 0);
    }
    this.codePages.delete(page);
  }

  /** Drop cached decodings of [start, end), after a mapping change there. */
  flushCode(start = 0, end = Infinity) {
    this.regions?.drop(start, end);
    if (!this.code.size) return;
    if (end === Infinity) { this.code.clear(); this.codePages.clear(); return; }
    const first = Math.floor(start / PAGE_SIZE), last = Math.ceil(end / PAGE_SIZE);
    if (last - first < this.codePages.size) {
      for (let p = first; p < last; p++) this.onCodeWrite(p);
    } else {
      for (const p of [...this.codePages.keys()]) if (p >= first && p < last) this.onCodeWrite(p);
    }
  }

  vmaAt(addr) {
    const v = this.vmas;
    let lo = 0, hi = v.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (addr < v[mid].start) hi = mid - 1;
      else if (addr >= v[mid].end) lo = mid + 1;
      else return v[mid];
    }
    return null;
  }

  /** Page contents for `addr`, checking `access` (a PROT_ bit; 0 skips the check). */
  pageData(addr, access) {
    const no = Math.floor(addr / PAGE_SIZE);
    if (no !== this.lastPageNo) {
      const vma = this.vmaAt(addr);
      if (!vma) throw new Fault('SIGSEGV', addr, `unmapped address 0x${addr.toString(16)}`);
      let d = this.getPage(no);
      if (!d) {
        if (this.pageCount() >= this.maxPages) throw new Fault('SIGKILL', addr, 'out of memory');
        d = this.newPage(no);
        vma.used = true;
        if (vma.file) {
          // Private file mapping: copy this page from the file on first touch.
          const off = vma.offset + (no * PAGE_SIZE - vma.start);
          if (off < vma.file.length) d.set(vma.file.subarray(off, Math.min(off + PAGE_SIZE, vma.file.length)));
        }
      }
      this.lastPageNo = no;
      this.lastData = d;
      this.lastProt = vma.prot;
    }
    if (access && (this.lastProt & access) === 0) {
      throw new Fault('SIGSEGV', addr, `${access === PROT_WRITE ? 'write to' : access === PROT_EXEC ? 'execute at' : 'read of'} protected address 0x${addr.toString(16)}`);
    }
    return this.lastData;
  }

  /** Check access without returning data (used to make multi-byte stores all-or-nothing). */
  page(addr, access) {
    this.pageData(addr, access);
  }

  /** Page contents for a store at `addr`, after dropping decodings of the page if it holds code. */
  storePage(addr) {
    const d = this.pageData(addr, PROT_WRITE);
    if (this.lastProt & PROT_EXEC) this.onCodeWrite(Math.floor(addr / PAGE_SIZE));
    return d;
  }

  // ---- mapping ----

  /** Remove [start, end) from the range list, splitting ranges that straddle it. */
  carve(start, end) {
    const out = [];
    for (const v of this.vmas) {
      if (v.end <= start || v.start >= end) { out.push(v); continue; }
      if (v.start < start) out.push(slice(v, v.start, start));
      if (v.end > end) out.push(slice(v, end, v.end));
    }
    this.vmas = out;
  }

  /** Forget the contents of the mappings in [start, end), but for the shared ones when `shared` is false. */
  dropData(start, end, shared = true) {
    for (const v of this.vmas) {
      if (v.used && v.end > start && v.start < end && (shared || !v.shared)) this.dropPages(Math.max(v.start, start) / PAGE_SIZE, Math.min(v.end, end) / PAGE_SIZE);
    }
  }

  insert(vma) {
    vma.used ||= !!(vma.prot || vma.file || vma.shared);
    const v = this.vmas;
    let i = 0;
    while (i < v.length && v[i].start < vma.start) i++;
    v.splice(i, 0, vma);
  }

  /**
   * Map [addr, addr+len), replacing anything there. Pages are zero-filled, or
   * when `file` is given, copied lazily from file[offset...] (a private mapping).
   * `name` (a path, or [stack], [heap]) is for crash reports and /proc maps.
   * `shared` (shared.js) makes the pages those of every mapping of it, from
   * its page `offset / PAGE_SIZE` on.
   */
  map(addr, len, prot, file = null, offset = 0, name = '', shared = null) {
    if (addr % PAGE_SIZE) throw new Error('map: unaligned');
    const end = addr + Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    if (addr < this.layout.floor || end > this.layout.limit) throw new Fault('SIGSEGV', addr, 'mapping outside the address space');
    this.saveShared(addr, end);
    this.dropData(addr, end);
    this.carve(addr, end);
    const vma = { start: addr, end, prot, used: false };
    if (file) vma.file = file;
    if (shared) { vma.shared = shared; this.hasShared = true; }
    if (file || shared) vma.offset = offset;
    if (name) vma.name = name;
    this.insert(vma);
    this.lastPageNo = -1;
    this.flushCode(addr, end);
  }

  unmap(addr, len) {
    const end = addr + Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    this.saveShared(addr, end);
    this.dropData(addr, end);
    this.carve(addr, end);
    this.lastPageNo = -1;
    this.flushCode(addr, end);
  }

  /** Change protection; false if any part of the range is unmapped. */
  protect(addr, len, prot) {
    const end = addr + Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    if (!this.isMapped(addr, end - addr)) return false;
    const touched = this.vmas.filter((v) => v.end > addr && v.start < end);
    this.carve(addr, end);
    for (const v of touched) this.insert({ ...slice(v, Math.max(v.start, addr), Math.min(v.end, end)), prot });
    this.lastPageNo = -1;
    this.flushCode(addr, end);
    return true;
  }

  /** Name every mapping inside [start, end), as map() does. */
  label(start, end, name) {
    for (const v of this.vmas) if (v.start >= start && v.end <= end) v.name = name;
  }

  /** Add `prot` to every page in the range, mapping any gaps (loader: segments that share a page). */
  widen(addr, len, prot) {
    const end = addr + Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    const pieces = [];
    let a = addr;
    for (const v of this.vmas) {
      if (v.end <= a || v.start >= end) continue;
      if (v.start > a) pieces.push({ start: a, end: v.start, prot });
      const e = Math.min(v.end, end);
      pieces.push({ ...slice(v, Math.max(v.start, a), e), prot: v.prot | prot });
      a = e;
    }
    if (a < end) pieces.push({ start: a, end, prot });
    this.carve(addr, end);
    for (const p of pieces) this.insert(p);
    this.lastPageNo = -1;
  }

  isMapped(addr, len = 1) {
    let a = Math.floor(addr / PAGE_SIZE) * PAGE_SIZE;
    const end = addr + len;
    while (a < end) {
      const v = this.vmaAt(a);
      if (!v) return false;
      a = v.end;
    }
    return true;
  }

  /** Whether every byte of the range is mapped with `access` (a PROT_ bit). */
  canAccess(addr, len, access) {
    let a = addr;
    const end = addr + len;
    while (a < end) {
      const v = this.vmaAt(a);
      if (!v || !(v.prot & access)) return false;
      a = v.end;
    }
    return true;
  }

  /** Whether any page of the range is mapped. */
  overlaps(addr, len) {
    return this.vmas.some((v) => v.start < addr + len && v.end > addr);
  }

  /** Lowest free, page-aligned range of `len` bytes at or above `hint`. */
  findFree(len, hint) {
    len = Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    let a = Math.ceil(hint / PAGE_SIZE) * PAGE_SIZE;
    for (const v of this.vmas) {
      if (v.end <= a) continue;
      if (v.start >= a + len) break;
      a = v.end;
    }
    return a + len <= this.layout.limit ? a : -1;
  }

  /** Zero a range in place (MADV_DONTNEED). Shared pages keep their contents, as on Linux. */
  zero(addr, len) {
    const start = Math.floor(addr / PAGE_SIZE) * PAGE_SIZE, end = addr + Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    this.dropData(start, end, false);
    this.lastPageNo = -1;
    this.flushCode(start, end);
  }

  // ---- shared mappings (shared.js) ----

  /** Before this address space runs: take over the pages of every shared mapping that another one holds. */
  syncShared() {
    for (const v of this.vmas) v.shared?.claim(this);
  }

  /**
   * Save to their stores the shared pages this address space holds in
   * [start, end) (msync, and before they are unmapped). With no range: all of
   * them, and it holds them no longer (it is going).
   */
  saveShared(start = 0, end = Infinity) {
    if (!this.hasShared) return;
    for (const v of this.vmas) {
      if (v.shared?.holder !== this || v.end <= start || v.start >= end) continue;
      v.shared.save();
      if (end === Infinity) v.shared.holder = null;
    }
  }

  // ---- bulk access, ignoring permissions (loader and kernel validate first) ----

  writeBytes(addr, bytes) {
    let i = 0;
    while (i < bytes.length) {
      const d = this.pageData(addr + i, 0);
      if (this.lastProt & PROT_EXEC) this.onCodeWrite(Math.floor((addr + i) / PAGE_SIZE));
      const off = (addr + i) & PAGE_MASK;
      const n = Math.min(PAGE_SIZE - off, bytes.length - i);
      d.set(bytes.subarray(i, i + n), off);
      i += n;
    }
  }

  readBytes(addr, len) {
    const out = new Uint8Array(len);
    let i = 0;
    while (i < len) {
      const d = this.pageData(addr + i, 0);
      const off = (addr + i) & PAGE_MASK;
      const n = Math.min(PAGE_SIZE - off, len - i);
      out.set(d.subarray(off, off + n), i);
      i += n;
    }
    return out;
  }

  /** Read a NUL-terminated string (bytes, without the NUL). */
  /** The bytes before the first NUL, or null if there is none within `max` bytes. */
  readCString(addr, max = 4096) {
    const parts = [];
    let total = 0;
    while (total < max) {
      const d = this.pageData(addr + total, PROT_READ);
      const off = (addr + total) & PAGE_MASK;
      const chunk = d.subarray(off, off + Math.min(PAGE_SIZE - off, max - total));
      const nul = chunk.indexOf(0);
      if (nul >= 0) {
        parts.push(chunk.subarray(0, nul));
        total += nul;
        const out = new Uint8Array(total);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
      }
      parts.push(chunk);
      total += chunk.length;
    }
    return null;
  }

  // ---- checked scalar access (interpreter) ----

  read8(addr) {
    return this.pageData(addr, PROT_READ)[addr & PAGE_MASK];
  }

  read16(addr) {
    const off = addr & PAGE_MASK;
    if (off <= PAGE_SIZE - 2) { const d = this.pageData(addr, PROT_READ); return d[off] | (d[off + 1] << 8); }
    return this.read8(addr) | (this.read8(addr + 1) << 8);
  }

  read32(addr) {
    const off = addr & PAGE_MASK;
    if (off <= PAGE_SIZE - 4) {
      const d = this.pageData(addr, PROT_READ);
      return (d[off] | (d[off + 1] << 8) | (d[off + 2] << 16) | (d[off + 3] << 24)) >>> 0;
    }
    return (this.read16(addr) | (this.read16(addr + 2) << 16)) >>> 0;
  }

  read64(addr) {
    return BigInt(this.read32(addr)) | (BigInt(this.read32(addr + 4)) << 32n);
  }

  /** Read `size` bytes (1, 2, 4 or 8) as a BigInt. */
  read(addr, size) {
    switch (size) {
      case 1: return BigInt(this.read8(addr));
      case 2: return BigInt(this.read16(addr));
      case 4: return BigInt(this.read32(addr));
      case 8: return this.read64(addr);
      default: throw new Error(`bad size ${size}`);
    }
  }

  write8(addr, v) {
    this.storePage(addr)[addr & PAGE_MASK] = v;
  }

  write16(addr, v) {
    this.write8(addr, v & 0xff);
    this.write8(addr + 1, (v >>> 8) & 0xff);
  }

  write32(addr, v) {
    const off = addr & PAGE_MASK;
    if (off <= PAGE_SIZE - 4) {
      const d = this.storePage(addr);
      d[off] = v; d[off + 1] = v >>> 8; d[off + 2] = v >>> 16; d[off + 3] = v >>> 24;
      return;
    }
    this.write16(addr, v & 0xffff);
    this.write16(addr + 2, (v >>> 16) & 0xffff);
  }

  write64(addr, v) {
    // Check both halves before writing either, so a fault leaves memory unchanged.
    this.page(addr, PROT_WRITE);
    this.page(addr + 7, PROT_WRITE);
    this.write32(addr, Number(v & 0xffffffffn));
    this.write32(addr + 4, Number((v >> 32n) & 0xffffffffn));
  }

  /** Write the low `size` bytes of BigInt `v`. */
  write(addr, size, v) {
    switch (size) {
      case 1: return this.write8(addr, Number(v & 0xffn));
      // Check both ends first, so a fault leaves memory unchanged and reports the first byte.
      case 2: this.page(addr, PROT_WRITE); this.page(addr + 1, PROT_WRITE); return this.write16(addr, Number(v & 0xffffn));
      case 4: this.page(addr, PROT_WRITE); this.page(addr + 3, PROT_WRITE); return this.write32(addr, Number(v & 0xffffffffn));
      case 8: return this.write64(addr, v);
      default: throw new Error(`bad size ${size}`);
    }
  }

  /**
   * Where this address space's runtime area (CPU records and caches, see
   * x86/record.js) lives: bytes [base, base + RUNTIME.SIZE) of `u8`. The
   * sparse back end has no room in guest memory for it, so it gets a small
   * buffer holding the task records only.
   */
  runtimeArea() {
    this.scratch ??= new Uint8Array(RUNTIME.RECORDS + RUNTIME.MAX_RECORDS * RECORD_SIZE);
    return { u8: this.scratch, base: 0 };
  }

  // ---- page store: what back ends replace ----

  /** The contents of page `no`, or undefined if it was never touched. */
  getPage(no) { return this.data.get(no); }
  /** A zeroed page for `no`, now counted as touched. */
  newPage(no) { const d = new Uint8Array(PAGE_SIZE); this.data.set(no, d); return d; }
  pageCount() { return this.data.size; }
  /** Forget pages [first, last): they read as zero (or as their file) when next touched. */
  dropPages(first, last) {
    if (last - first < this.data.size) {
      for (let no = first; no < last; no++) this.data.delete(no);
    } else {
      for (const no of this.data.keys()) if (no >= first && no < last) this.data.delete(no);
    }
  }
  copyPages(from) { for (const [no, d] of from.data) this.data.set(no, d.slice()); }
  /** Drop everything, when the last user of the address space is gone. */
  release() { this.saveShared(); this.vmas = []; this.data.clear(); this.flushCode(); this.regions = null; this.lastPageNo = -1; }
}
