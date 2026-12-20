// The WebAssembly back end of guest memory: the same mappings and checks as
// the sparse back end (memory.js), with every page stored in one
// WebAssembly.Memory that translated code can import.
//
// Guest address g lives at byte g - 0x10000 of the WebAssembly memory, so the
// first 64 KB of the guest wrap past the end of memory and trap in unchecked
// code, and guest addresses stop at 4 GB. The first 2 MB above the bias are
// the runtime area (CPU records and caches, see the spec), which the kernel
// never maps for the guest. Programs are laid out bottom-up so the memory
// stays as small as the process; it grows as higher pages are touched and
// never shrinks.

import { Memory, PAGE_SIZE } from './memory.js';

export const BIAS = 0x10000;
const WASM_PAGE = 65536;
const MAX_WASM_PAGES = 65535;   // 4 GB minus the 64 KB bias
const INITIAL = 16 << 20;
export const RUNTIME_AREA = 2 << 20;

export class WasmMemory extends Memory {
  constructor() {
    super();
    this.wasm = new WebAssembly.Memory({ initial: INITIAL / WASM_PAGE, maximum: MAX_WASM_PAGES });
    this.u8 = new Uint8Array(this.wasm.buffer);
    this.touched = new Set();
    this.mmapBase = 0x1000000;
  }

  get layout() {
    return {
      floor: BIAS + RUNTIME_AREA,       // nothing of the guest's below: the bias and the runtime area
      limit: 2 ** 32,
      execBase: 0x1000000,              // PIE executables at 16 MB
      stackBase: BIAS + RUNTIME_AREA,   // the stack right above the runtime area, when it fits
      brkHole: 64 << 20,                // room for the program break above the executable
      mmapBase: this.mmapBase,          // set by the loader above everything it placed
      bottomUp: true,
    };
  }

  clone() {
    const m = super.clone();
    m.mmapBase = this.mmapBase;
    return m;
  }

  /** Grow so that host bytes [0, end) exist. */
  ensure(end) {
    if (end <= this.u8.length) return;
    const want = Math.min(MAX_WASM_PAGES, Math.max(Math.ceil(end / WASM_PAGE), (this.u8.length / WASM_PAGE) * 2));
    this.wasm.grow(want - this.u8.length / WASM_PAGE);
    this.u8 = new Uint8Array(this.wasm.buffer);
    this.lastPageNo = -1; // the old views are detached
  }

  // ---- page store ----

  getPage(no) {
    if (!this.touched.has(no)) return undefined;
    const host = no * PAGE_SIZE - BIAS;
    return this.u8.subarray(host, host + PAGE_SIZE);
  }

  newPage(no) {
    const host = no * PAGE_SIZE - BIAS;
    this.ensure(host + PAGE_SIZE);
    this.touched.add(no);
    return this.u8.subarray(host, host + PAGE_SIZE); // zero: never used, or zeroed when dropped
  }

  pageCount() { return this.touched.size; }

  dropPages(first, last) {
    const drop = (no) => { this.u8.fill(0, no * PAGE_SIZE - BIAS, (no + 1) * PAGE_SIZE - BIAS); this.touched.delete(no); };
    if (last - first < this.touched.size) {
      for (let no = first; no < last; no++) if (this.touched.has(no)) drop(no);
    } else {
      for (const no of [...this.touched]) if (no >= first && no < last) drop(no);
    }
  }

  copyPages(from) {
    this.ensure(from.u8.length);
    this.u8.set(from.u8);
    this.touched = new Set(from.touched);
  }

  release() {
    super.release();
    this.touched.clear();
  }
}
