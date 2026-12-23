// System calls about the system and a process: names, limits, times and clocks.
// Methods of Kernel (kernel.js).

import * as E from '../errno.js';
import { errno } from '../files.js';
import { u64le, concat, utf8, encoder } from '../abi.js';

const M64 = 0xffffffffffffffffn;

export class InfoCalls {
  sysArchPrctl(code, addr) {
    const ARCH_SET_GS = 0x1001, ARCH_SET_FS = 0x1002, ARCH_GET_FS = 0x1003, ARCH_GET_GS = 0x1004;
    switch (code) {
      case ARCH_SET_FS: this.cpu.fsBase = addr; return 0;
      case ARCH_SET_GS: this.cpu.gsBase = addr; return 0;
      case ARCH_GET_FS: this.copyOut(Number(addr), u64le(this.cpu.fsBase)); return 0;
      case ARCH_GET_GS: this.copyOut(Number(addr), u64le(this.cpu.gsBase)); return 0;
      default: throw errno(E.EINVAL);
    }
  }

  sysPrctl(option, arg) {
    const PR_SET_PDEATHSIG = 1, PR_GET_DUMPABLE = 3, PR_SET_DUMPABLE = 4, PR_SET_NAME = 15, PR_GET_NAME = 16;
    switch (option) {
      case PR_SET_NAME: this.proc.comm = utf8(this.copyIn(arg, 16)).split('\0')[0].slice(0, 15); return 0;
      case PR_GET_NAME: { const b = new Uint8Array(16); b.set(encoder.encode(this.proc.comm).subarray(0, 15)); this.copyOut(arg, b); return 0; }
      case PR_SET_PDEATHSIG: case PR_SET_DUMPABLE: return 0;
      case PR_GET_DUMPABLE: return 1;
      default: throw errno(E.EINVAL);
    }
  }

  sysCapget(dataPtr) {
    if (dataPtr > 0) this.copyOut(dataPtr, new Uint8Array(24));
    return 0;
  }

  sysUname(buf) {
    const fields = ['Linux', 'weblinux', '6.1.0', '#1 SMP weblinux', 'x86_64', '(none)'];
    const b = new Uint8Array(65 * 6);
    fields.forEach((s, i) => b.set(encoder.encode(s), i * 65));
    this.copyOut(buf, b);
    return 0;
  }

  sysPrlimit(resource, newp, oldp) {
    const RLIMIT_STACK = 3, RLIMIT_NOFILE = 7;
    if (resource < 0 || resource > 15) throw errno(E.EINVAL);
    if (oldp > 0) {
      let cur = M64, max = M64;
      if (resource === RLIMIT_STACK) cur = 8n << 20n;
      if (resource === RLIMIT_NOFILE) [cur, max] = this.proc.maxFds.map(BigInt);
      this.copyOut(oldp, concat(u64le(cur), u64le(max)));
    }
    if (newp > 0 && resource === RLIMIT_NOFILE) { // the others are taken and not enforced
      const cur = this.readU64(newp), max = this.readU64(newp + 8);
      if (cur > max) throw errno(E.EINVAL);
      if (max > BigInt(this.proc.maxFds[1])) throw errno(E.EPERM);
      this.proc.maxFds = [Number(cur), Number(max)];
    }
    return 0;
  }

  sysGetrusage(who, ptr) {
    const b = new Uint8Array(144);
    const dv = new DataView(b.buffer);
    // User time from the instruction count, at a nominal 100 million per second.
    const insns = who === 0 ? [...this.proc.tasks].reduce((s, t) => s + t.insns, 0) : who === 1 ? this.task.insns : 0;
    const us = Math.floor(insns / 100);
    dv.setBigInt64(0, BigInt(Math.floor(us / 1e6)), true);
    dv.setBigInt64(8, BigInt(us % 1e6), true);
    dv.setBigInt64(32, 4096n, true); // ru_maxrss in KB
    this.copyOut(ptr, b);
    return 0;
  }

  sysTimes(ptr) {
    const ticks = Math.floor((this.now() - this.boot) / 10) + 1;
    if (ptr > 0) {
      const insns = [...this.proc.tasks].reduce((s, t) => s + t.insns, 0);
      this.copyOut(ptr, concat(u64le(BigInt(Math.floor(insns / 1e6))), u64le(0n), u64le(0n), u64le(0n)));
    }
    return ticks;
  }

  sysGettimeofday(tv) {
    if (tv > 0) {
      const ms = this.now();
      this.copyOut(tv, concat(u64le(BigInt(Math.floor(ms / 1000))), u64le(BigInt(Math.floor((ms % 1000) * 1000)))));
    }
    return 0;
  }

  sysClockGettime(clock, tp) {
    if (clock < 0 || clock > 11) throw errno(E.EINVAL);
    // Monotonic and boot-time clocks count from boot; process and thread CPU
    // clocks from the instruction count; the rest are the wall clock.
    this.copyOut(tp, this.timespec(this.clockNow(clock)));
    return 0;
  }

  /** A clock's reading in ms. Monotonic and boot-time clocks start 1 s after boot. */
  clockNow(clock) {
    if (clock === 1 || clock === 4 || clock === 7) return this.now() - this.boot + 1000;
    if (clock === 2 || clock === 3) return this.task.insns / 1e5;
    return this.now();
  }

  sysSchedGetaffinity(len, p) {
    if (len < 8) throw errno(E.EINVAL);
    this.copyOut(p, u64le(1n)); // one CPU
    return 8;
  }

  sysSysinfo(buf) {
    const b = new Uint8Array(112);
    const dv = new DataView(b.buffer);
    dv.setBigUint64(0, BigInt(Math.floor((this.now() - this.boot) / 1000) + 1), true); // uptime
    dv.setBigUint64(32, 2n << 30n, true);       // totalram
    dv.setBigUint64(40, 1n << 30n, true);       // freeram
    dv.setUint16(80, this.tasks.length, true);  // procs
    dv.setUint32(104, 1, true);                 // mem_unit
    this.copyOut(buf, b);
    return 0;
  }
}
