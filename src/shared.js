// Shared mappings (MAP_SHARED): pages that every address space mapping them
// sees, across fork and between processes that map the same file.
//
// Only one task runs at a time, so the pages need not live in one place.
// They live in the memory of the address space that last ran among those
// mapping them (the holder). Before another one runs, the kernel calls its
// syncShared() (memory.js), which saves the holder's pages to the store and
// copies them into the one about to run. The store is a page map for
// anonymous memory and the file itself for a file, which so gets the
// holder's writes at msync, munmap and exit, and whenever another process
// that maps it runs. A mapping used by one address space costs nothing.

import { PAGE_SIZE } from './memory.js';

export class SharedPages {
  /** `file`: the inode (vfs.js) of a shared file mapping, or null for anonymous memory. */
  constructor(file = null) {
    this.file = file;
    this.pages = file ? null : new Map(); // anonymous: page index -> contents; missing pages are zero
    this.holder = null;                   // the address space whose memory has the current contents
  }

  /** Page `i` of the store (fewer bytes at the end of a file), or undefined for zeros. */
  get(i) {
    if (!this.file) return this.pages.get(i);
    const d = this.file.contents(), off = i * PAGE_SIZE;
    return off < d.length ? d.subarray(off, Math.min(off + PAGE_SIZE, d.length)) : undefined;
  }

  /** Store page `i`. Bytes past the end of a file are not kept, as on Linux. */
  put(i, d) {
    if (!this.file) { this.pages.set(i, d.slice()); return; }
    const off = i * PAGE_SIZE, size = this.file.contents().length;
    if (off < size) this.file.write(off, d.subarray(0, Math.min(PAGE_SIZE, size - off)));
  }

  /** Each page of `mem`'s mappings of this: fn(page number, store index). */
  eachPage(mem, fn) {
    for (const v of mem.vmas) {
      if (v.shared !== this) continue;
      for (let a = v.start; a < v.end; a += PAGE_SIZE) fn(a / PAGE_SIZE, (v.offset + a - v.start) / PAGE_SIZE);
    }
  }

  /** Copy the holder's pages to the store. A page the holder never touched is what the store has. */
  save() {
    const m = this.holder;
    if (!m) return;
    this.eachPage(m, (no, i) => {
      const d = m.getPage(no);
      if (d) this.put(i, d);
    });
  }

  /** Make `mem` the holder: the holder's pages go to the store and from there into `mem`. */
  claim(mem) {
    if (this.holder === mem) return;
    this.save();
    this.eachPage(mem, (no, i) => {
      const src = this.get(i), d = mem.getPage(no) ?? (src && mem.newPage(no));
      if (!d) return;
      if (src) d.set(src);
      d.fill(0, src?.length ?? 0);
      if (mem.codePages.has(no)) mem.onCodeWrite(no);
    });
    mem.lastPageNo = -1;
    this.holder = mem;
  }
}

/** The shared pages of a file: one for every mapping of it, so that they all see the same bytes. */
export const fileShared = (node) => (node.shared ??= new SharedPages(node));
