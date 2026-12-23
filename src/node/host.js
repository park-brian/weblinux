// Node programs on the browser's own JavaScript engine.
//
// `node` in the guest is V8, an x86-64 program that compiles JavaScript to
// x86-64 code, which the translator turns into WebAssembly, which the
// browser's V8 compiles again. A hosted process leaves the middle out: when a
// process executes a node binary this host has a library for (node's own
// JavaScript, extracted from the binary by tools/build-node-lib.js), it becomes
// a worker that runs that library, and the program, directly.
//
// It is still a process of this kernel. The worker makes Linux system calls
// through memory it shares with the kernel (channel.js), so it has the same
// files, pipes, terminals, sockets, signals and children as every other
// process, and `ps`, pipelines and ^C work on it.
//
// The kernel sees a task whose `hosted` is a channel. Its CPU is a set of
// registers and no more: the scheduler (Kernel.run) loads a request into
// them and makes the call, which may block and be retried like any other.
//
// This needs SharedArrayBuffer, so a page isolated from other origins
// (web/isolate.js). Without it, or with WEBLINUX_NODE=guest in the
// environment, the guest's own node runs, translated.

import { Fault, Memory } from '../memory.js';
import { Task } from '../linux/kernel.js';
import * as E from '../linux/errno.js';
import { errno, Pending, O_NONBLOCK, S_IFMT, S_IFDIR } from '../linux/files.js';
import { utf8, concat, CLONE_VM } from '../linux/abi.js';
import * as S from '../linux/signals.js';
import * as C from './channel.js';

const RAX = 0, RDI = 7, RSI = 6, RDX = 2, R10 = 10, R8 = 8, R9 = 9, RSP = 4;
const ARG_REGS = [RDI, RSI, RDX, R10, R8, R9];
/** A hosted process that asked for a signal has this for a handler. */
export const HOSTED_HANDLER = 2n;

/** An address space that is the shared memory, all of it readable and writable. */
class SharedMemory {
  constructor(sab, onRelease) {
    this.u8 = new Uint8Array(sab);
    this.dv = new DataView(sab);
    this.users = 1;
    this.vmas = [];
    this.hasShared = false;
    this.layout = new Memory().layout;
    this.onRelease = onRelease;
  }
  check(addr, len) { if (!this.canAccess(addr, len)) throw new Fault('SIGSEGV', addr, 'outside a hosted process\'s memory'); }
  canAccess(addr, len) { return addr >= C.PAGE && addr + len <= this.u8.length; }
  isMapped(addr, len = 1) { return this.canAccess(addr, len); }
  readBytes(addr, len) { this.check(addr, len); return this.u8.slice(addr, addr + len); }
  writeBytes(addr, bytes) { this.check(addr, bytes.length); this.u8.set(bytes, addr); }
  readCString(addr, max = 4096) {
    this.check(addr, 1);
    const end = this.u8.indexOf(0, addr);
    return end < 0 || end - addr >= max ? null : this.u8.slice(addr, end);
  }
  read8(addr) { this.check(addr, 1); return this.u8[addr]; }
  read32(addr) { this.check(addr, 4); return this.dv.getUint32(addr, true); }
  write32(addr, v) { this.check(addr, 4); this.dv.setUint32(addr, v, true); }
  saveShared() {}
  syncShared() {}
  release() { this.onRelease(); }
}

/** What the kernel uses of a CPU for a task that has none. */
class Registers {
  constructor(mem) { this.mem = mem; this.r = new Array(16).fill(0n); this.rip = 0; this.insnCount = 0; this.fsBase = 0n; }
  clone(mem) { return new Registers(mem); }
}

/** One thread's slot for system calls. */
class Channel {
  constructor(proc, sab, index) {
    this.proc = proc;
    this.index = index;
    this.i32 = new Int32Array(sab, C.channelAt(index), 2);
    this.f64 = new Float64Array(sab, C.channelAt(index), 8);
  }
  get requested() { return Atomics.load(this.i32, 0) === C.REQUEST; }
}

export class NodeHost {
  /**
   * @param {object} opts
   * @param {(onMessage: (m: any) => void) => {postMessage(m: any): void, terminate(): void}} opts.createWorker starts a worker (worker.js)
   * @param {object} opts.start what every worker is told first, such as the library's URL
   * @param {Record<string, number>} opts.binaries the node programs the library was made from: path -> size
   */
  constructor({ createWorker, start, binaries }) {
    this.createWorker = createWorker;
    this.start = start;
    this.binaries = binaries;
    /** Incremented by a worker with each request, so the kernel can wait for any. */
    this.doorbell = new Int32Array(new SharedArrayBuffer(4));
    this.seen = 0;
    this.live = 0;
    /** Programs started here, in all. */
    this.started = 0;
    this.calls = 0;
    this.spare = null;
    this.prepare();
  }

  /** Have a worker with node's library loaded, for the next process to start in. */
  prepare() {
    const sab = new SharedArrayBuffer(C.MEMORY_SIZE);
    const w = { sab, onMessage: null };
    w.worker = this.createWorker((m) => w.onMessage?.(m));
    w.worker.postMessage({ type: 'prepare', memory: sab, doorbell: this.doorbell.buffer, ...this.start });
    this.spare = w;
  }

  /**
   * Whether this host runs the program at `exe`, known by its size, for a
   * process with `argv` and `env`. Its contents are not read: they need
   * not even be fetched.
   */
  accepts(exe, size, argv, env, proc) {
    if (this.binaries[exe] !== size || proc.guestNode || env.includes('WEBLINUX_NODE=guest')) return false;
    return !argv.some((a) => /^--(inspect|prof|cpu-prof|heap-prof|build-snapshot)/.test(a));
  }

  /** Make `task`'s process a hosted one. Returns its memory and registers, as the loader would. */
  load(kernel, task, exe, argv, env) {
    const { sab, worker } = this.spare;
    const w = this.spare;
    this.live++;
    this.started++;
    const proc = task.proc;
    const mem = new SharedMemory(sab, () => { this.live--; worker.terminate(); });
    const started = () => {
      task.hosted = new Channel(proc, sab, C.MAIN);
      const reactor = new Task(kernel.allocPid(), proc, new Registers(mem));
      reactor.hosted = new Channel(proc, sab, C.REACTOR);
      reactor.sigmask = ~0n & 0xffffffffffffffffn; // signals go to the main thread
      proc.tasks.add(reactor);
      kernel.tasks.push(reactor);
      proc.hosted = { worker };
      worker.postMessage({ type: 'start', argv, env, exe, pid: proc.pid, ppid: proc.parent?.pid ?? 1, cwd: proc.cwd });
      this.prepare();
    };
    w.onMessage = (m) => { if (m.type === 'log') kernel.onHostedLog?.(m.text); };
    return { mem, cpu: new Registers(mem), started };
  }

  /** Make the call a hosted task asks for. */
  serve(kernel, task) {
    const ch = task.hosted, cpu = task.cpu;
    const nr = ch.i32[C.NR];
    cpu.r[RAX] = BigInt(nr);
    for (let i = 0; i < 6; i++) cpu.r[ARG_REGS[i]] = BigInt.asUintN(64, BigInt(Math.trunc(ch.f64[C.ARGS + i])));
    this.calls++;
    kernel.syscall(cpu);
    if (task.dead || task.blocked || task.hosted !== ch) return;
    ch.f64[C.RET] = Number(BigInt.asIntN(64, cpu.r[RAX]));
    Atomics.store(ch.i32, 0, C.DONE);
    if (ch.index === C.MAIN) Atomics.notify(ch.i32, 0);
    else ch.proc.hosted.worker.postMessage({ type: 'events' });
  }

  /**
   * Nothing in the guest can run: wait a moment for a hosted process's next
   * request, which usually follows the last one closely. Returns whether one came.
   */
  spin(ms) {
    if (!this.live) return false;
    Atomics.wait(this.doorbell, 0, this.seen, ms);
    return this.rang();
  }

  rang() {
    const now = Atomics.load(this.doorbell, 0);
    if (now === this.seen) return false;
    this.seen = now;
    return true;
  }

  /** Call `wake` once a request comes. */
  listen(wake) {
    if (!this.live || this.listening) return;
    const r = Atomics.waitAsync(this.doorbell, 0, this.seen);
    if (!r.async) { wake(); return; }
    this.listening = true;
    r.value.then(() => { this.listening = false; wake(); });
  }

  // ---- calls beyond Linux's (channel.js), with `k` the kernel ----

  dispatch(k, nr) {
    switch (nr) {
      case C.HOST_STAT_KIND: {
        const st = k.fs.stat(k.resolve(k.str(k.argPtr(0))), true);
        return !st ? -E.ENOENT : (st.mode & S_IFMT) === S_IFDIR ? 1 : 0;
      }
      case C.HOST_READ_FILE: {
        const path = k.resolve(k.str(k.argPtr(0)));
        const st = k.fs.stat(path, true);
        if (!st) throw errno(E.ENOENT);
        if ((st.mode & S_IFMT) === S_IFDIR) throw errno(E.EISDIR);
        if ((st.mode & S_IFMT) !== 0o100000) throw errno(E.EAGAIN); // not a plain file: the caller opens and reads it
        const node = k.lookup(path);
        const bytes = node.contents();
        if (bytes.length <= k.argNum(2)) k.copyOut(k.argPtr(1), bytes);
        return bytes.length;
      }
      case C.HOST_WRITE_FILE: {
        const fd = k.sysOpen(-100, k.argPtr(0), k.argInt(1) | 0o2000000, k.argInt(2));
        try { k.fd(fd).write(k, k.copyIn(k.argPtr(3), k.argNum(4))); } finally { k.closeFd(k.proc, fd); }
        return 0;
      }
      case C.HOST_READ: case C.HOST_WRITE: {
        const f = k.fd(k.argInt(0)), was = f.flags;
        f.flags |= O_NONBLOCK;
        try {
          return nr === C.HOST_READ ? k.sysRead(k.argInt(0), k.argPtr(1), k.argNum(2)) : k.sysWrite(k.argInt(0), k.argPtr(1), k.argNum(2));
        } finally { f.flags = (f.flags & ~O_NONBLOCK) | (was & O_NONBLOCK); }
      }
      case C.HOST_GUEST: k.proc.guestNode = true; return 0;
      case C.HOST_SPAWN: return this.spawn(k, JSON.parse(utf8(k.copyIn(k.argPtr(0), k.argNum(1)))));
    }
    return -E.ENOSYS;
  }

  /**
   * fork, set up descriptors, and exec, in one call: a hosted process has no
   * memory a child could run on in.
   * @param {{file: string, args: string[], env: string[], cwd?: string, fds: number[], detached?: boolean, uid?: number, gid?: number}} o
   *   `fds[i]` is the parent's descriptor that becomes the child's i, or -1
   */
  spawn(k, o) {
    const parent = k.task;
    const cwd = o.cwd ? k.resolve(o.cwd) : k.proc.cwd;
    if ((k.fs.stat(cwd, true)?.mode & S_IFMT) !== S_IFDIR) throw errno(E.ENOENT);
    const candidates = o.file.includes('/') ? [o.file]
      : (o.env.find((e) => e.startsWith('PATH='))?.slice(5) ?? '/usr/local/bin:/bin:/usr/bin').split(':').map((d) => `${d || '.'}/${o.file}`);
    const pid = k.clone(CLONE_VM | S.SIGCHLD, 0, 0, 0, 0);
    const proc = k.procs.get(pid), task = [...proc.tasks][0];
    const undo = () => {
      k.task = parent;
      for (const t of [...proc.tasks]) { t.dead = true; proc.tasks.delete(t); }
      k.tasks = k.tasks.filter((t) => t !== task);
      for (const fd of [...proc.fds.keys()]) k.closeFd(proc, fd);
      k.dropMemory(proc.mem);
      k.reap(proc);
    };
    try {
      k.task = task;
      proc.cwd = cwd;
      proc.actions = new Map([...proc.actions].filter(([, a]) => a.handler === S.SIG_IGN));
      const inherited = o.fds.map((fd) => (fd >= 0 ? k.fd(fd) : null));
      for (const d of inherited) if (d) d.refs++;
      for (const fd of [...proc.fds.keys()]) k.closeFd(proc, fd);
      inherited.forEach((d, i) => { if (d) { k.installFd(proc, i, d, false); d.refs--; } });
      if (o.detached) k.sysSetsid();
      if (o.gid !== undefined) proc.creds.set('gid', o.gid);
      if (o.uid !== undefined) proc.creds.set('uid', o.uid);
      let error = errno(E.ENOENT);
      for (const path of candidates) {
        try { k.exec(task, path, o.args, o.env); error = null; break; } catch (e) {
          if (e instanceof Pending) throw e;
          if (!(e.code === E.ENOENT || e.code === E.ENOTDIR || e.code === E.EACCES)) throw e;
          if (e.code === E.EACCES) error = e;
        }
      }
      if (error) throw error;
      k.task = parent;
      return pid;
    } catch (e) {
      undo();
      throw e;
    }
  }
}

