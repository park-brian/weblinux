// Signal numbers, default actions, and the x86-64 signal frame.
//
// The frame is the one Linux builds (arch/x86/kernel/signal_64.c) when the
// processor saves state with FXSAVE, which is what our cpuid reports: the
// return address (the C library's restorer), a ucontext, a siginfo, and the
// 512-byte floating-point image, which compilers' use of xmm registers in
// ordinary code makes essential.

import { RAX, RCX, RDX, RBX, RSP, RBP, RSI, RDI } from '../x86/cpu.js';

export const SIGHUP = 1, SIGINT = 2, SIGQUIT = 3, SIGILL = 4, SIGTRAP = 5, SIGABRT = 6, SIGBUS = 7, SIGFPE = 8, SIGKILL = 9,
  SIGUSR1 = 10, SIGSEGV = 11, SIGUSR2 = 12, SIGPIPE = 13, SIGALRM = 14, SIGTERM = 15, SIGCHLD = 17, SIGCONT = 18,
  SIGSTOP = 19, SIGTSTP = 20, SIGTTIN = 21, SIGTTOU = 22, SIGXCPU = 24, SIGXFSZ = 25, SIGWINCH = 28, SIGSYS = 31;

export const SIGNAL_NAMES = {
  1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 4: 'SIGILL', 5: 'SIGTRAP', 6: 'SIGABRT', 7: 'SIGBUS', 8: 'SIGFPE', 9: 'SIGKILL',
  10: 'SIGUSR1', 11: 'SIGSEGV', 12: 'SIGUSR2', 13: 'SIGPIPE', 14: 'SIGALRM', 15: 'SIGTERM', 16: 'SIGSTKFLT', 17: 'SIGCHLD',
  18: 'SIGCONT', 19: 'SIGSTOP', 20: 'SIGTSTP', 21: 'SIGTTIN', 22: 'SIGTTOU', 23: 'SIGURG', 24: 'SIGXCPU', 25: 'SIGXFSZ',
  26: 'SIGVTALRM', 27: 'SIGPROF', 28: 'SIGWINCH', 29: 'SIGIO', 30: 'SIGPWR', 31: 'SIGSYS',
};
export const SIGNAL_NUMBERS = Object.fromEntries(Object.entries(SIGNAL_NAMES).map(([n, s]) => [s, Number(n)]));
export const signalName = (sig) => SIGNAL_NAMES[sig] ?? `SIGRT${sig - 34}`;

export const SIG_DFL = 0n, SIG_IGN = 1n;
export const SA_NOCLDSTOP = 1, SA_NOCLDWAIT = 2, SA_SIGINFO = 4, SA_RESTORER = 0x04000000, SA_ONSTACK = 0x08000000,
  SA_RESTART = 0x10000000, SA_NODEFER = 0x40000000, SA_RESETHAND = 0x80000000;
export const SS_ONSTACK = 1, SS_DISABLE = 2;
export const SI_USER = 0, SI_KERNEL = 0x80, SI_TKILL = -6, CLD_EXITED = 1, CLD_KILLED = 2, CLD_DUMPED = 3,
  SEGV_MAPERR = 1, SEGV_ACCERR = 2, ILL_ILLOPN = 2, FPE_INTDIV = 1;

const IGNORE = new Set([SIGCHLD, SIGCONT, 23, SIGWINCH]);
const STOP = new Set([SIGSTOP, SIGTSTP, SIGTTIN, SIGTTOU]);
const CORE = new Set([SIGQUIT, SIGILL, SIGTRAP, SIGABRT, SIGBUS, SIGFPE, SIGSEGV, SIGXCPU, SIGXFSZ, SIGSYS]);

/** 'ignore', 'stop', 'core' or 'term'. */
export function defaultAction(sig) {
  if (IGNORE.has(sig)) return 'ignore';
  if (STOP.has(sig)) return 'stop';
  return CORE.has(sig) ? 'core' : 'term';
}

export const bit = (sig) => 1n << BigInt(sig - 1);
export const UNBLOCKABLE = bit(SIGKILL) | bit(SIGSTOP);

/** Calls that return EINTR after a handler even with SA_RESTART, as on Linux. */
export const NEVER_RESTART = new Set([7, 23, 34, 35, 128, 130, 230, 232, 270, 271, 281]);

// Offsets in the frame, from its start (the restorer address).
const UC = 8, MCTX = UC + 40, MASK = UC + 296, INFO = UC + 304, FRAME_SIZE = INFO + 128;
// sigcontext register order.
const SC_REGS = [8, 9, 10, 11, 12, 13, 14, 15, RDI, RSI, RBP, RBX, RDX, RAX, RCX, RSP];
const USER_FLAGS = 0x1 | 0x4 | 0x10 | 0x40 | 0x80 | 0x100 | 0x400 | 0x800 | 0x40000 | 0x200000;

/** A 128-byte siginfo. */
export function siginfo(sig, code, fields = {}) {
  const b = new Uint8Array(128);
  const dv = new DataView(b.buffer);
  dv.setInt32(0, sig, true);
  dv.setInt32(8, code, true);
  if (fields.addr !== undefined) dv.setBigUint64(16, BigInt(fields.addr ?? 0), true);
  if (fields.pid !== undefined) { dv.setInt32(16, fields.pid, true); dv.setInt32(20, fields.uid ?? 0, true); }
  if (fields.status !== undefined) dv.setInt32(24, fields.status, true);
  return b;
}

/**
 * Build a signal frame on the task's stack from its current registers (the
 * caller has already adjusted them for system call restart) and point the CPU
 * at the handler. `savedMask` is the signal mask sigreturn restores.
 */
export function pushFrame(task, sig, act, info, savedMask) {
  const cpu = task.cpu, mem = task.proc.mem;
  let sp = Number(cpu.r[RSP]);
  const alt = task.altstack;
  const onAlt = alt && !(alt.flags & SS_DISABLE) && sp > alt.sp && sp <= alt.sp + alt.size;
  if (act.flags & SA_ONSTACK && alt && !(alt.flags & SS_DISABLE) && !onAlt) sp = alt.sp + alt.size;
  else sp -= 128; // red zone
  sp = Math.floor((sp - 512) / 64) * 64;
  const fpstate = sp;
  sp = Math.floor((sp - FRAME_SIZE) / 16) * 16 - 8;

  const f = new Uint8Array(FRAME_SIZE);
  const dv = new DataView(f.buffer);
  dv.setBigUint64(0, act.restorer, true);
  dv.setBigUint64(UC, 2n | 4n, true); // UC_SIGCONTEXT_SS | UC_STRICT_RESTORE_SS
  if (alt) {
    dv.setBigUint64(UC + 16, BigInt(alt.sp), true);
    dv.setInt32(UC + 24, onAlt ? SS_ONSTACK : alt.flags, true);
    dv.setBigUint64(UC + 32, BigInt(alt.size), true);
  } else dv.setInt32(UC + 24, SS_DISABLE, true);
  SC_REGS.forEach((r, i) => dv.setBigUint64(MCTX + i * 8, cpu.r[r], true));
  dv.setBigUint64(MCTX + 128, BigInt(cpu.rip), true);
  dv.setBigUint64(MCTX + 136, BigInt(cpu.flags), true);
  dv.setUint16(MCTX + 144, 0x33, true); // cs
  dv.setUint16(MCTX + 150, 0x2b, true); // ss
  if (info.trapno !== undefined) dv.setBigUint64(MCTX + 160, BigInt(info.trapno), true);
  dv.setBigUint64(MCTX + 168, savedMask, true); // oldmask
  if (info.addr !== undefined) dv.setBigUint64(MCTX + 176, BigInt(info.addr ?? 0), true); // cr2
  dv.setBigUint64(MCTX + 184, BigInt(fpstate), true);
  dv.setBigUint64(MASK, savedMask, true);
  f.set(info.bytes, INFO);

  mem.writeBytes(fpstate, cpu.fxImage());
  mem.writeBytes(sp, f);

  cpu.r[RSP] = BigInt(sp);
  cpu.r[RDI] = BigInt(sig);
  cpu.r[RSI] = BigInt(sp + INFO);
  cpu.r[RDX] = BigInt(sp + UC);
  cpu.r[RAX] = 0n;
  cpu.rip = Number(act.handler);
  cpu.flags &= ~(0x100 | 0x400 | 0x40000); // TF, DF, AC cleared for the handler
}

/** rt_sigreturn: restore registers, flags, mask and FP state from the frame at rsp - 8. Returns the mask. */
export function popFrame(task) {
  const cpu = task.cpu, mem = task.proc.mem;
  const base = Number(cpu.r[RSP]) - 8;
  const f = mem.readBytes(base, FRAME_SIZE);
  const dv = new DataView(f.buffer);
  SC_REGS.forEach((r, i) => { cpu.r[r] = dv.getBigUint64(MCTX + i * 8, true); });
  cpu.rip = Number(dv.getBigUint64(MCTX + 128, true));
  cpu.flags = (cpu.flags & ~USER_FLAGS) | (Number(dv.getBigUint64(MCTX + 136, true) & 0xffffffffn) & USER_FLAGS);
  const fp = Number(dv.getBigUint64(MCTX + 184, true));
  if (fp) cpu.loadFxImage(mem.readBytes(fp, 512));
  return { mask: dv.getBigUint64(MASK, true), stack: { sp: Number(dv.getBigUint64(UC + 16, true)), flags: dv.getInt32(UC + 24, true), size: Number(dv.getBigUint64(UC + 32, true)) } };
}
