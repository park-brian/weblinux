// Program loader: maps an ELF executable (and its interpreter, if dynamic) and
// builds the initial stack the way Linux does for execve.

import { parseElf, PT_LOAD, PT_INTERP, PT_PHDR, PF_R, PF_W, PF_X, ET_DYN } from '../elf.js';
import { PAGE_SIZE, PROT_READ, PROT_WRITE, PROT_EXEC } from '../memory.js';
import { RSP } from '../x86/cpu.js';

// Where Linux puts things when address randomisation is off.
export const EXEC_BASE = 0x555555554000;   // ELF_ET_DYN_BASE for PIE executables
export const INTERP_BASE = 0x7ffff7fc3000; // roughly where ld.so lands
export const STACK_TOP = 0x7ffffffff000;
export const STACK_SIZE = 8 << 20;

const AT_NULL = 0, AT_PHDR = 3, AT_PHENT = 4, AT_PHNUM = 5, AT_PAGESZ = 6, AT_BASE = 7, AT_FLAGS = 8, AT_ENTRY = 9,
  AT_UID = 11, AT_EUID = 12, AT_GID = 13, AT_EGID = 14, AT_PLATFORM = 15, AT_HWCAP = 16, AT_CLKTCK = 17, AT_SECURE = 23,
  AT_RANDOM = 25, AT_HWCAP2 = 26, AT_EXECFN = 31;

function protOf(flags) {
  return (flags & PF_R ? PROT_READ : 0) | (flags & PF_W ? PROT_WRITE : 0) | (flags & PF_X ? PROT_EXEC : 0);
}

/** Map an ELF image's PT_LOAD segments. Returns { elf, base, end }. */
export function mapElf(mem, bytes, base) {
  const elf = parseElf(bytes);
  if (elf.header.type !== ET_DYN) base = 0;
  let end = 0;
  for (const s of elf.segments) {
    if (s.type !== PT_LOAD || s.memsz === 0) continue;
    const vaddr = Number(s.vaddr) + base;
    const start = Math.floor(vaddr / PAGE_SIZE) * PAGE_SIZE;
    const stop = Math.ceil((vaddr + s.memsz) / PAGE_SIZE) * PAGE_SIZE;
    const prot = protOf(s.flags);
    // Segments can share a page at their boundary: keep what is there and
    // widen its permissions rather than wiping it.
    mem.widen(start, stop - start, prot);
    mem.writeBytes(vaddr, bytes.subarray(s.offset, s.offset + s.filesz));
    end = Math.max(end, stop);
  }
  return { elf, base, end };
}

/**
 * Load a program into a fresh address space and set up the CPU to run it.
 * @param {object} p
 * @param {import('../memory.js').Memory} p.mem
 * @param {import('../x86/cpu.js').CPU} p.cpu
 * @param {import('./kernel.js').Kernel} p.kernel for the filesystem and random bytes
 * @param {object} [p.proc] receives `brk`, the end of the executable
 * @param {Uint8Array} p.bytes executable
 * @param {string} p.path path of the executable, for AT_EXECFN and /proc/self/exe
 * @param {string[]} p.argv
 * @param {string[]} p.env
 */
export function loadProgram({ mem, cpu, kernel, proc, bytes, path, argv, env }) {
  const exe = mapElf(mem, bytes, EXEC_BASE);
  let entry = Number(exe.elf.header.entry) + exe.base;
  let interpBase = 0;
  if (exe.elf.interp) {
    const interpPath = exe.elf.interp;
    const st = kernel.fs.stat(interpPath, true);
    if (!st) throw Object.assign(new Error(`interpreter ${interpPath} not found`), { errno: 2 });
    const interp = mapElf(mem, kernel.fs.readFile(interpPath), INTERP_BASE);
    interpBase = interp.base;
    entry = Number(interp.elf.header.entry) + interp.base;
  }

  if (proc) proc.brk = exe.end;

  // Program headers: from PT_PHDR if present, else inside the first segment.
  const phdrSeg = exe.elf.segments.find((s) => s.type === PT_PHDR);
  let phdr;
  if (phdrSeg) phdr = Number(phdrSeg.vaddr) + exe.base;
  else {
    const first = exe.elf.segments.find((s) => s.type === PT_LOAD && s.offset === 0);
    phdr = Number(first.vaddr) + exe.base + exe.elf.header.phoff;
  }

  // Stack.
  mem.map(STACK_TOP - STACK_SIZE, STACK_SIZE, PROT_READ | PROT_WRITE);
  const enc = new TextEncoder();
  let sp = STACK_TOP;
  const pushBytes = (b) => { sp -= b.length; mem.writeBytes(sp, b); return sp; };
  const pushStr = (s) => pushBytes(enc.encode(s + '\0'));

  const execfn = pushStr(path);
  const envPtrs = env.map(pushStr);
  const argPtrs = argv.map(pushStr);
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
