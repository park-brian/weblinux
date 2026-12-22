// Program loader: maps an ELF executable (and its interpreter, if dynamic) and
// builds the initial stack the way Linux does for execve.

import { parseElf, PT_LOAD, PT_PHDR, PF_R, PF_W, PF_X, ET_DYN } from '../elf.js';
import { PAGE_SIZE, PROT_READ, PROT_WRITE, PROT_EXEC } from '../memory.js';
import { RSP } from '../x86/cpu.js';

// Addresses come from the memory's layout (see LINUX_LAYOUT in memory.js):
// Linux's own on the sparse back end, bottom-up on the WebAssembly one.
export const STACK_SIZE = 8 << 20;

const AT_NULL = 0, AT_PHDR = 3, AT_PHENT = 4, AT_PHNUM = 5, AT_PAGESZ = 6, AT_BASE = 7, AT_FLAGS = 8, AT_ENTRY = 9,
  AT_UID = 11, AT_EUID = 12, AT_GID = 13, AT_EGID = 14, AT_PLATFORM = 15, AT_HWCAP = 16, AT_CLKTCK = 17, AT_SECURE = 23,
  AT_RANDOM = 25, AT_HWCAP2 = 26, AT_EXECFN = 31;

function protOf(flags) {
  return (flags & PF_R ? PROT_READ : 0) | (flags & PF_W ? PROT_WRITE : 0) | (flags & PF_X ? PROT_EXEC : 0);
}

/** Map an ELF image's PT_LOAD segments. Returns { elf, base, start, end }. */
export function mapElf(mem, bytes, base, name = '') {
  const elf = parseElf(bytes);
  if (elf.header.type !== ET_DYN) base = 0;
  const loads = elf.segments.filter((s) => s.type === PT_LOAD && s.memsz > 0);
  // Before anything is written: another process may own what is outside.
  if (loads.some((s) => Number(s.vaddr) + base < mem.layout.floor || Number(s.vaddr) + base + s.memsz > mem.layout.limit)) {
    throw Object.assign(new Error('executable outside the address space'), { errno: 12 });
  }
  let start = Infinity, end = 0;
  for (const s of loads) {
    const vaddr = Number(s.vaddr) + base;
    const begin = Math.floor(vaddr / PAGE_SIZE) * PAGE_SIZE;
    const stop = Math.ceil((vaddr + s.memsz) / PAGE_SIZE) * PAGE_SIZE;
    const prot = protOf(s.flags);
    // Segments can share a page at their boundary: keep what is there and
    // widen its permissions rather than wiping it.
    mem.widen(begin, stop - begin, prot);
    mem.writeBytes(vaddr, bytes.subarray(s.offset, s.offset + s.filesz));
    start = Math.min(start, begin);
    end = Math.max(end, stop);
  }
  if (name) mem.label(start, end, name);
  return { elf, base, start, end };
}

/**
 * Load a program into a fresh address space and set up the CPU to run it.
 * @param {object} p
 * @param {import('../memory.js').Memory} p.mem
 * @param {import('../x86/cpu.js').CPU} p.cpu
 * @param {import('./kernel.js').Kernel} p.kernel for the filesystem and random bytes
 * @param {object} [p.proc] receives `brk`, the end of the executable, and `interp`, the interpreter's path if there is one
 * @param {Uint8Array} p.bytes executable
 * @param {string} p.path path of the executable, for AT_EXECFN and /proc/self/exe
 * @param {string[]} p.argv
 * @param {string[]} p.env
 */
export function loadProgram({ mem, cpu, kernel, proc, bytes, path, argv, env }) {
  const L = mem.layout;
  const exe = mapElf(mem, bytes, L.execBase, path);
  let entry = Number(exe.elf.header.entry) + exe.base;
  // Bottom-up, the program break gets a hole after the executable and
  // everything else goes above it.
  let next = L.bottomUp ? exe.end + L.brkHole : 0;
  let interpBase = 0;
  if (exe.elf.interp) {
    const interpPath = exe.elf.interp;
    const st = kernel.fs.stat(interpPath, true);
    if (!st) throw Object.assign(new Error(`interpreter ${interpPath} not found`), { errno: 2 });
    const interp = mapElf(mem, kernel.fs.readFile(interpPath), L.bottomUp ? next : L.interpBase, interpPath);
    interpBase = interp.base;
    entry = Number(interp.elf.header.entry) + interp.base;
    if (L.bottomUp) next = interp.end;
  }

  if (proc) { proc.brk = exe.end; proc.interp = exe.elf.interp; }

  // Program headers: from PT_PHDR if present, else inside the first segment.
  const phdrSeg = exe.elf.segments.find((s) => s.type === PT_PHDR);
  let phdr;
  if (phdrSeg) phdr = Number(phdrSeg.vaddr) + exe.base;
  else {
    const first = exe.elf.segments.find((s) => s.type === PT_LOAD && s.offset === 0);
    phdr = Number(first.vaddr) + exe.base + exe.elf.header.phoff;
  }

  // Stack: at the layout's stack base if the executable leaves room there, else above everything.
  let stackTop = L.stackTop;
  if (L.bottomUp) {
    const low = L.stackBase;
    const fits = !mem.overlaps(low, STACK_SIZE) && (low + STACK_SIZE <= exe.start || low >= exe.end + L.brkHole);
    const at = fits ? low : mem.findFree(STACK_SIZE, next);
    if (at < 0) throw Object.assign(new Error('no room for the stack'), { errno: 12 });
    stackTop = at + STACK_SIZE;
    L.mmapBase = Math.max(next, fits ? 0 : stackTop);
  }
  mem.map(stackTop - STACK_SIZE, STACK_SIZE, PROT_READ | PROT_WRITE, null, 0, '[stack]');
  const enc = new TextEncoder();
  let sp = stackTop;
  const pushBytes = (b) => { sp -= b.length; mem.writeBytes(sp, b); return sp; };
  const pushStr = (s) => pushBytes(enc.encode(s + '\0'));

  const execfn = pushStr(path);
  // In order and without gaps, the arguments below the environment, as on
  // Linux: a program that renames itself, as npm does, writes over them.
  const pushAll = (list) => list.toReversed().map(pushStr).reverse();
  const envPtrs = pushAll(env);
  const argPtrs = pushAll(argv);
  const platform = pushStr('x86_64');
  const random = pushBytes(Uint8Array.from({ length: 16 }, () => kernel.random32() & 0xff));

  const auxv = [
    [AT_PHDR, phdr], [AT_PHENT, 56], [AT_PHNUM, exe.elf.header.phnum], [AT_PAGESZ, PAGE_SIZE],
    [AT_BASE, interpBase], [AT_FLAGS, 0], [AT_ENTRY, Number(exe.elf.header.entry) + exe.base],
    [AT_UID, 0], [AT_EUID, 0], [AT_GID, 0], [AT_EGID, 0], [AT_SECURE, 0],
    [AT_HWCAP, cpu.hwcap()], [AT_HWCAP2, 0], [AT_CLKTCK, 100],
    [AT_PLATFORM, platform], [AT_RANDOM, random], [AT_EXECFN, execfn], [AT_NULL, 0],
  ];
  const words = [argv.length, ...argPtrs, 0, ...envPtrs, 0, ...auxv.flat()];
  sp = Math.floor((sp - words.length * 8) / 16) * 16;
  const block = new Uint8Array(words.length * 8);
  const dv = new DataView(block.buffer);
  words.forEach((w, i) => dv.setBigUint64(i * 8, BigInt(w), true));
  mem.writeBytes(sp, block);

  cpu.r.fill(0n);
  cpu.r[RSP] = BigInt(sp);
  cpu.rip = entry;
  cpu.flags = 0x202;
  return { entry, sp, exe, interpBase };
}
