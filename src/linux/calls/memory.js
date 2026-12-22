// System calls on mappings and the program break.
// Methods of Kernel (kernel.js).

import { SharedPages, fileShared } from '../../shared.js';
import { PROT_READ, PROT_WRITE, PROT_EXEC, PAGE_SIZE } from '../../memory.js';
import * as E from '../errno.js';
import { errno, RegularFile, Device } from '../files.js';
import { MAP_SHARED, MAP_FIXED, MAP_ANONYMOUS, MAP_FIXED_NOREPLACE } from '../abi.js';

const NO_ROOM = Symbol('no room'); // ENOMEM for want of address space: see roomy()

export class MemoryCalls {
  /**
   * Run a memory syscall; if it found no room in the address space and the
   * address space can move to a larger one (a WebAssembly memory of its own,
   * see wasm-memory.js), move it and try once more.
   */
  roomy(fn) {
    try { return fn(); } catch (e) {
      if (e === NO_ROOM && this.mem.expand?.()) return fn();
      throw e === NO_ROOM ? errno(E.ENOMEM) : e;
    }
  }

  sysBrk(addr) {
    const p = this.proc;
    if (addr <= p.brkStart) return p.brk;
    const oldTop = Math.ceil(p.brk / PAGE_SIZE) * PAGE_SIZE;
    const newTop = Math.ceil(addr / PAGE_SIZE) * PAGE_SIZE;
    if (newTop > oldTop) {
      if (newTop > this.mem.layout.limit && !this.mem.expand?.()) return p.brk;
      if (this.mem.overlaps(oldTop, newTop - oldTop)) return p.brk;
      this.mem.map(oldTop, newTop - oldTop, PROT_READ | PROT_WRITE, null, 0, '[heap]');
    } else if (newTop < oldTop) {
      this.mem.unmap(newTop, oldTop - newTop);
    }
    p.brk = addr;
    return p.brk;
  }

  sysMmap(addr, len, prot, flags, fd, off) {
    if (len <= 0 || off % PAGE_SIZE) throw errno(E.EINVAL);
    const size = Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    const isShared = (flags & MAP_SHARED) !== 0; // MAP_SHARED, or MAP_SHARED_VALIDATE
    let file = null, name = '', shared = null;
    if (!(flags & MAP_ANONYMOUS)) {
      const f = this.fd(fd);
      if (!(f instanceof RegularFile)) throw errno(f instanceof Device ? E.ENODEV : E.EACCES);
      if (isShared && prot & PROT_WRITE && !f.writable) throw errno(E.EACCES);
      // A shared mapping of a file opened for writing shares its pages with
      // every such mapping and writes them back (shared.js). Through a
      // read-only descriptor it cannot change the file, so it is a private
      // copy, which misses other processes' later writes.
      if (isShared && f.writable) (shared = fileShared(f.node)).save();
      file = f.node.contents();
      name = f.path;
      if (prot & PROT_EXEC && this.onExecutable) this.onExecutable(this.realpath(name));
    } else if (isShared) {
      shared = new SharedPages();
      name = '/dev/zero (deleted)';
    }
    let at;
    if (flags & (MAP_FIXED | MAP_FIXED_NOREPLACE)) {
      if (addr % PAGE_SIZE) throw errno(E.EINVAL);
      if (addr < this.mem.layout.floor || addr + size > this.mem.layout.limit) throw NO_ROOM;
      if (flags & MAP_FIXED_NOREPLACE && this.mem.overlaps(addr, size)) throw errno(E.EEXIST);
      at = addr;
    } else {
      // A free hint is honoured; otherwise the lowest free range above the mmap base.
      const L = this.mem.layout;
      const free = addr > 0 && addr >= L.floor && addr % PAGE_SIZE === 0 && addr + size <= L.limit && !this.mem.overlaps(addr, size);
      at = free ? addr : this.mem.findFree(size, L.mmapBase);
      if (at < 0) throw NO_ROOM;
    }
    // File pages are copied on first touch, so mapping a large library costs
    // only the pages the program uses.
    this.mem.map(at, size, prot, file, off, name, shared);
    if (shared) shared.holder = this.mem; // the pages it just mapped are the store's
    return at;
  }

  sysMunmap(addr, len) {
    if (addr % PAGE_SIZE || len <= 0) throw errno(E.EINVAL);
    this.mem.unmap(addr, len);
    return 0;
  }

  sysMremap(addr, oldLen, newLen, flags, newAddr) {
    const MREMAP_MAYMOVE = 1, MREMAP_FIXED = 2;
    if (addr % PAGE_SIZE || newLen <= 0 || flags & ~3 || (flags & MREMAP_FIXED && !(flags & MREMAP_MAYMOVE))) throw errno(E.EINVAL);
    const mem = this.mem;
    const oldSize = Math.ceil(oldLen / PAGE_SIZE) * PAGE_SIZE, newSize = Math.ceil(newLen / PAGE_SIZE) * PAGE_SIZE;
    const vma = mem.vmaAt(addr);
    if (!vma || !mem.isMapped(addr, oldSize)) throw errno(E.EFAULT);
    if (!(flags & MREMAP_FIXED)) {
      if (newSize <= oldSize) { if (newSize < oldSize) mem.unmap(addr + newSize, oldSize - newSize); return addr; }
      if (!mem.overlaps(addr + oldSize, newSize - oldSize)) {
        mem.widen(addr + oldSize, newSize - oldSize, vma.prot);
        return addr;
      }
      if (!(flags & MREMAP_MAYMOVE)) throw errno(E.ENOMEM);
    }
    const at = flags & MREMAP_FIXED ? newAddr : mem.findFree(newSize, mem.layout.mmapBase);
    if (at < 0 || at < mem.layout.floor || at + newSize > mem.layout.limit) throw NO_ROOM;
    const keep = Math.min(oldSize, newSize);
    const pages = [];
    for (let a = 0; a < keep; a += PAGE_SIZE) pages.push(mem.pageData(addr + a, 0).slice());
    mem.map(at, newSize, vma.prot, null, vma.shared ? vma.offset + (addr - vma.start) : 0, vma.name, vma.shared);
    pages.forEach((d, i) => mem.writeBytes(at + i * PAGE_SIZE, d));
    mem.unmap(addr, oldSize);
    return at;
  }

  sysMprotect(addr, len, prot) {
    if (addr % PAGE_SIZE) throw errno(E.EINVAL);
    if (!this.mem.protect(addr, Math.ceil(len / PAGE_SIZE) * PAGE_SIZE, prot)) throw errno(E.ENOMEM);
    return 0;
  }

  /** mincore: every mapped page counts as resident. */
  sysMincore(addr, len, vec) {
    if (addr % PAGE_SIZE) throw errno(E.EINVAL);
    const pages = Math.ceil(len / PAGE_SIZE);
    if (!this.mem.isMapped(addr, Math.max(len, 1))) throw errno(E.ENOMEM);
    this.copyOut(vec, new Uint8Array(pages).fill(1));
    return 0;
  }

  sysMadvise(addr, len, advice) {
    const MADV_DONTNEED = 4;
    if (advice === MADV_DONTNEED) this.mem.zero(addr, len);
    return 0;
  }
}
