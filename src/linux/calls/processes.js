// System calls on processes and threads: starting, waiting, signals, timers and
// futexes.
// Methods of Kernel (kernel.js).

import { Fault } from '../../memory.js';
import { RSP } from '../../x86/cpu.js';
import * as E from '../errno.js';
import { errno } from '../files.js';
import * as S from '../signals.js';
import { WNOHANG, WUNTRACED, WEXITED, WCONTINUED, WNOWAIT, NORETURN, u64le, u32le, concat } from '../abi.js';

export class ProcessCalls {
  /** The process getpriority and setpriority name; a group or a user stands for the caller. */
  priorityOf(which, who) {
    if (which < 0 || which > 2) throw errno(E.EINVAL);
    return which === 0 && who ? this.procById(who) : this.proc;
  }

  procById(pid) {
    if (pid === 0) return this.proc;
    const p = this.procs.get(pid);
    if (!p || p.state !== 'live') throw errno(E.ESRCH);
    return p;
  }

  sysExecve(pathPtr, argvPtr, envPtr) {
    const path = this.str(pathPtr);
    const argv = this.strArray(argvPtr);
    const env = this.strArray(envPtr);
    this.exec(this.task, path, argv, env);
    this.resched = true;
    return NORETURN;
  }

  sysExit(code) {
    const proc = this.proc;
    if (proc.tasks.size === 1) this.exitProcess(proc, (code & 0xff) << 8);
    else this.endTask(this.task);
    return NORETURN;
  }

  childMatches(c, pid) {
    if (pid > 0) return c.pid === pid;
    if (pid === -1) return true;
    return c.pgid === (pid === 0 ? this.proc.pgid : -pid);
  }

  sysWait4(pid, statusPtr, options, rusage) {
    const kids = [...this.proc.children].filter((c) => this.childMatches(c, pid));
    if (!kids.length) throw errno(E.ECHILD);
    const z = kids.find((c) => c.state === 'zombie');
    if (!z) {
      const st = options & WUNTRACED && kids.find((c) => c.waitStop);
      if (st) { if (statusPtr > 0) this.copyOut(statusPtr, u32le((st.waitStop << 8) | 0x7f)); st.waitStop = 0; return st.pid; }
      const ct = options & WCONTINUED && kids.find((c) => c.waitCont);
      if (ct) { if (statusPtr > 0) this.copyOut(statusPtr, u32le(0xffff)); ct.waitCont = false; return ct.pid; }
      if (options & WNOHANG) return 0;
      return this.block();
    }
    if (statusPtr > 0) this.copyOut(statusPtr, u32le(z.wstatus));
    if (rusage > 0) this.copyOut(rusage, new Uint8Array(144));
    this.reap(z);
    return z.pid;
  }

  sysWaitid(idtype, id, infop, options) {
    const P_ALL = 0, P_PID = 1, P_PGID = 2;
    const pid = idtype === P_ALL ? -1 : idtype === P_PID ? id : idtype === P_PGID ? -id : NaN;
    const WSTOPPED = 2;
    if (Number.isNaN(pid) || !(options & (WEXITED | WSTOPPED | WCONTINUED))) throw errno(E.EINVAL);
    const kids = [...this.proc.children].filter((c) => this.childMatches(c, pid));
    if (!kids.length) throw errno(E.ECHILD);
    const z = options & WEXITED && kids.find((c) => c.state === 'zombie');
    if (!z) {
      const st = options & WSTOPPED && kids.find((c) => c.waitStop);
      if (st) { if (infop > 0) this.copyOut(infop, S.siginfo(S.SIGCHLD, 5, { pid: st.pid, status: st.waitStop })); if (!(options & WNOWAIT)) st.waitStop = 0; return 0; }
      const ct = options & WCONTINUED && kids.find((c) => c.waitCont);
      if (ct) { if (infop > 0) this.copyOut(infop, S.siginfo(S.SIGCHLD, 6, { pid: ct.pid, status: S.SIGCONT })); if (!(options & WNOWAIT)) ct.waitCont = false; return 0; }
      if (options & WNOHANG) { if (infop > 0) this.copyOut(infop, new Uint8Array(128)); return 0; }
      return this.block();
    }
    const killed = (z.wstatus & 0x7f) !== 0;
    if (infop > 0) this.copyOut(infop, S.siginfo(S.SIGCHLD, killed ? (z.wstatus & 0x80 ? S.CLD_DUMPED : S.CLD_KILLED) : S.CLD_EXITED, { pid: z.pid, status: killed ? z.wstatus & 0x7f : z.wstatus >> 8 }));
    if (!(options & WNOWAIT)) this.reap(z);
    return 0;
  }

  sysGetgroups(size, ptr) {
    const { groups } = this.proc.creds;
    if (size === 0) return groups.length;
    if (size < groups.length) throw errno(E.EINVAL);
    const out = new Uint8Array(groups.length * 4);
    groups.forEach((g, i) => new DataView(out.buffer).setUint32(i * 4, g, true));
    this.copyOut(ptr, out);
    return groups.length;
  }

  sysSetpgid(pid, pgid) {
    const p = pid === 0 ? this.proc : this.procs.get(pid);
    if (!p || (p !== this.proc && p.parent !== this.proc)) throw errno(E.ESRCH);
    if (pgid < 0) throw errno(E.EINVAL);
    if (p.sid === p.pid || p.sid !== this.proc.sid) throw errno(E.EPERM);
    p.pgid = pgid || p.pid;
    return 0;
  }

  sysSetsid() {
    const p = this.proc;
    for (const q of this.procs.values()) if (q.state === 'live' && q.pgid === p.pid) throw errno(E.EPERM);
    p.sid = p.pgid = p.pid;
    p.tty = null;
    return p.sid;
  }

  sysKill(pid, sig) {
    if (sig < 0 || sig > 64) throw errno(E.EINVAL);
    let targets;
    if (pid > 0) targets = [this.procs.get(pid)].filter((p) => p && p.state === 'live');
    else if (pid === -1) targets = [...this.procs.values()].filter((p) => p.state === 'live' && p !== this.proc);
    else { const g = pid === 0 ? this.proc.pgid : -pid; targets = [...this.procs.values()].filter((p) => p.state === 'live' && p.pgid === g); }
    if (!targets.length) throw errno(E.ESRCH);
    if (sig === 0) return 0;
    for (const p of targets) this.sendProcess(p, sig, S.siginfo(sig, S.SI_USER, { pid: this.proc.pid }));
    if (targets.includes(this.proc)) this.resched = true;
    return 0;
  }

  sysTgkill(tgid, tid, sig) {
    if (sig < 0 || sig > 64) throw errno(E.EINVAL);
    const task = this.tasks.find((t) => t.tid === tid && (tgid === -1 || t.proc.pid === tgid));
    if (!task) throw errno(E.ESRCH);
    if (sig === 0) return 0;
    this.signalTask(task, sig, S.siginfo(sig, S.SI_TKILL, { pid: this.proc.pid }));
    if (task === this.task) this.resched = true;
    return 0;
  }

  sysSigaction(sig, act, oldact, size) {
    if (sig < 1 || sig > 64 || size !== 8) throw errno(E.EINVAL);
    if (act > 0 && (sig === S.SIGKILL || sig === S.SIGSTOP)) throw errno(E.EINVAL);
    const old = this.action(this.proc, sig);
    let next = null;
    if (act > 0) {
      const dv = new DataView(this.copyIn(act, 32).buffer);
      next = { handler: dv.getBigUint64(0, true), flags: Number(dv.getBigUint64(8, true) & 0xffffffffn), restorer: dv.getBigUint64(16, true), mask: dv.getBigUint64(24, true) & ~S.UNBLOCKABLE };
    }
    if (oldact > 0) this.copyOut(oldact, concat(u64le(old.handler), u64le(BigInt(old.flags >>> 0)), u64le(old.restorer), u64le(old.mask)));
    if (next) {
      this.proc.actions.set(sig, next);
      // Setting a signal to be ignored discards it if pending.
      if (this.ignored(this.proc, sig)) {
        this.proc.pending &= ~S.bit(sig);
        for (const t of this.proc.tasks) t.pending &= ~S.bit(sig);
      }
    }
    return 0;
  }

  sysSigprocmask(how, set, oldset) {
    const t = this.task;
    const old = t.sigmask;
    if (set > 0) {
      const v = this.readU64(set);
      if (how === 0) t.sigmask |= v;
      else if (how === 1) t.sigmask &= ~v;
      else if (how === 2) t.sigmask = v;
      else throw errno(E.EINVAL);
    }
    t.sigmask &= ~S.UNBLOCKABLE;
    if (oldset > 0) this.copyOut(oldset, u64le(old));
    this.resched = true; // a signal may have become deliverable
    return 0;
  }

  sysSigreturn() {
    const task = this.task;
    let r;
    try { r = S.popFrame(task); } catch (e) {
      if (!(e instanceof Fault)) throw e;
      this.exitProcess(task.proc, S.SIGSEGV);
      return NORETURN;
    }
    task.sigmask = r.mask & ~S.UNBLOCKABLE;
    this.resched = true;
    return NORETURN;
  }

  sysSigsuspend(maskPtr) {
    const t = this.task;
    const c = (t.call ??= {});
    if (c.savedMask === undefined) {
      c.savedMask = t.sigmask;
      t.sigmask = this.readU64(maskPtr) & ~S.UNBLOCKABLE;
    }
    return this.block();
  }

  /** Take the lowest pending signal of task `t` in `set` (the task's own first): { sig, info }, or null. */
  takeSignal(t, set) {
    const ready = (t.pending | t.proc.pending) & set;
    if (!ready) return null;
    let sig = 1;
    while (!(ready & S.bit(sig))) sig++;
    const owner = t.pending & S.bit(sig) ? t : t.proc;
    owner.pending &= ~S.bit(sig);
    const info = owner.siginfo?.get(sig) ?? S.siginfo(sig, S.SI_USER);
    owner.siginfo?.delete(sig);
    return { sig, info };
  }

  sysSigtimedwait(setPtr, infoPtr, tsPtr) {
    const taken = this.takeSignal(this.task, this.readU64(setPtr));
    if (taken) {
      if (infoPtr > 0) this.copyOut(infoPtr, taken.info);
      return taken.sig;
    }
    const until = tsPtr > 0 ? this.deadline(this.readTimespec(tsPtr)) : undefined;
    if (until !== undefined && this.now() >= until) throw errno(E.EAGAIN);
    return this.block(until);
  }

  sysSigaltstack(ssPtr, oldPtr) {
    const t = this.task;
    if (oldPtr > 0) {
      const a = t.altstack;
      const sp = Number(this.cpu.r[RSP]);
      const on = a && sp > a.sp && sp <= a.sp + a.size;
      this.copyOut(oldPtr, concat(u64le(BigInt(a?.sp ?? 0)), u32le(a ? (on ? S.SS_ONSTACK : a.flags) : S.SS_DISABLE), u32le(0), u64le(BigInt(a?.size ?? 0))));
    }
    if (ssPtr > 0) {
      const dv = new DataView(this.copyIn(ssPtr, 24).buffer);
      const flags = dv.getInt32(8, true);
      if (flags & ~(S.SS_DISABLE | (1 << 31))) throw errno(E.EINVAL);
      const size = Number(dv.getBigUint64(16, true));
      if (!(flags & S.SS_DISABLE) && size < 2048) throw errno(E.ENOMEM);
      t.altstack = flags & S.SS_DISABLE ? null : { sp: Number(dv.getBigUint64(0, true)), size, flags: 0 };
    }
    return 0;
  }

  sysAlarm(secs) {
    const p = this.proc;
    const left = p.alarm ? Math.max(1, Math.ceil((p.alarm.at - this.now()) / 1000)) : 0;
    p.alarm = secs ? { at: this.now() + secs * 1000, interval: 0 } : null;
    return left;
  }

  sysSetitimer(which, newPtr, oldPtr) {
    if (which !== 0) throw errno(E.EINVAL); // ITIMER_REAL only
    if (oldPtr > 0) this.sysGetitimer(which, oldPtr);
    if (newPtr > 0) {
      const dv = new DataView(this.copyIn(newPtr, 32).buffer);
      const tv = (o) => Number(dv.getBigInt64(o, true)) * 1000 + Number(dv.getBigInt64(o + 8, true)) / 1000;
      const interval = tv(0), value = tv(16);
      this.proc.alarm = value ? { at: this.now() + value, interval } : null;
    }
    return 0;
  }

  sysGetitimer(which, ptr) {
    if (which !== 0) throw errno(E.EINVAL);
    const a = this.proc.alarm;
    const tv = (ms) => concat(u64le(BigInt(Math.floor(ms / 1000))), u64le(BigInt(Math.floor((ms % 1000) * 1000))));
    this.copyOut(ptr, concat(tv(a?.interval ?? 0), tv(a ? Math.max(0, a.at - this.now()) : 0)));
    return 0;
  }

  sysNanosleep(reqPtr, remPtr) {
    const until = this.deadline(this.readTimespec(reqPtr));
    if (this.now() < until) {
      if (remPtr > 0) this.task.call.rem = remPtr;
      return this.block(until);
    }
    return 0;
  }

  sysClockNanosleep(clock, flags, reqPtr, remPtr) {
    const TIMER_ABSTIME = 1;
    if (clock < 0 || clock > 11) throw errno(E.EINVAL);
    if (flags & TIMER_ABSTIME) {
      const at = this.readTimespec(reqPtr);
      const base = this.clockNow(clock);
      return base < at ? this.block(this.now() + (at - base)) : 0;
    }
    return this.sysNanosleep(reqPtr, remPtr);
  }

  sysFutex(uaddr, op, val, timeout, uaddr2, val3) {
    const FUTEX_WAIT = 0, FUTEX_WAKE = 1, FUTEX_REQUEUE = 3, FUTEX_CMP_REQUEUE = 4, FUTEX_WAKE_OP = 5, FUTEX_WAIT_BITSET = 9, FUTEX_WAKE_BITSET = 10;
    const cmd = op & 0x7f;
    const mem = this.mem;
    const read = (a) => { try { return mem.read32(a) >>> 0; } catch { throw errno(E.EFAULT); } };
    // A futex is a word of an address space, or, unless FUTEX_PRIVATE_FLAG,
    // of the shared pages (shared.js) it is in, which other processes map.
    const where = (a) => {
      const v = op & 128 ? null : mem.vmaAt(a);
      return v?.shared ? [v.shared, v.offset + (a - v.start)] : [mem, a];
    };
    switch (cmd) {
      case FUTEX_WAIT: case FUTEX_WAIT_BITSET: {
        const t = this.task;
        if (t.futexWoken) { this.futexUnwait(t); return 0; }
        let until;
        if (timeout > 0) {
          const ms = this.readTimespec(timeout);
          if (cmd === FUTEX_WAIT_BITSET) {
            // Absolute, on the monotonic clock unless FUTEX_CLOCK_REALTIME.
            until = this.deadline(ms - this.clockNow(op & 256 ? 0 : 1));
          } else until = this.deadline(ms);
        }
        if (!t.call?.waiting) {
          if (read(uaddr) !== val) throw errno(E.EAGAIN);
          (t.call ??= {}).waiting = true;
          this.futexQueue(t, where(uaddr));
        }
        if (until !== undefined && this.now() >= until) { this.futexUnwait(t); throw errno(E.ETIMEDOUT); }
        return this.block(until);
      }
      case FUTEX_WAKE: case FUTEX_WAKE_BITSET: return this.futexWake(...where(uaddr), val);
      case FUTEX_REQUEUE: case FUTEX_CMP_REQUEUE: {
        if (cmd === FUTEX_CMP_REQUEUE && read(uaddr) !== val3) throw errno(E.EAGAIN);
        const [space, key] = where(uaddr), to = where(uaddr2);
        const n = this.futexWake(space, key, val);
        const moved = this.futexWaiters.get(space)?.get(key)?.splice(0, timeout >>> 0) ?? []; // val2 is passed in the timeout argument
        for (const t of moved) this.futexQueue(t, to);
        return n + moved.length;
      }
      case FUTEX_WAKE_OP: {
        const oparg = (val3 >> 12) & 0xfff, cmparg = val3 & 0xfff, opc = (val3 >> 28) & 7, cmpc = (val3 >> 24) & 15;
        const arg = (val3 >> 28) & 8 ? 1 << oparg : oparg;
        const old = read(uaddr2);
        const nv = [arg, old + arg, old | arg, old & ~arg, old ^ arg][opc];
        mem.write32(uaddr2, nv >>> 0);
        let n = this.futexWake(...where(uaddr), val);
        const c = [old === cmparg, old !== cmparg, old < cmparg, old <= cmparg, old > cmparg, old >= cmparg][cmpc];
        if (c) n += this.futexWake(...where(uaddr2), timeout >>> 0);
        return n;
      }
      default: throw errno(E.ENOSYS);
    }
  }

  /** Queue task `t` as a waiter on word `key` of `space` (an address space or shared pages). */
  futexQueue(t, [space, key]) {
    let m = this.futexWaiters.get(space);
    if (!m) this.futexWaiters.set(space, (m = new Map()));
    let list = m.get(key);
    if (!list) m.set(key, (list = []));
    list.push(t);
    t.futexKey = [space, key];
  }

  /** Wake up to `n` waiters on word `key` of `space`. */
  futexWake(space, key, n) {
    const list = this.futexWaiters.get(space)?.get(key);
    if (!list) return 0;
    let woken = 0;
    while (list.length && woken < n) {
      const t = list.shift();
      t.futexWoken = true;
      t.futexKey = null;
      woken++;
    }
    if (woken) this.changed();
    return woken;
  }

  futexUnwait(t) {
    t.futexWoken = false;
    if (!t.futexKey) return;
    const [space, key] = t.futexKey;
    const list = this.futexWaiters.get(space)?.get(key);
    if (list) { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); }
    t.futexKey = null;
  }
}
