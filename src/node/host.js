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

import { Fault, Memory, PROT_READ, PROT_WRITE } from '../memory.js';
import { Task } from '../linux/kernel.js';
import * as E from '../linux/errno.js';
import { errno, Pending, O_NONBLOCK, S_IFMT, S_IFDIR } from '../linux/files.js';
import { utf8, concat, u64le, CLONE_VM } from '../linux/abi.js';
import * as S from '../linux/signals.js';
import * as C from './channel.js';
import { TSFN_CALL, TSFN_ACQUIRE, TSFN_RELEASE, TSFN_CONTEXT } from './stub.js';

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
  pageCount() { return this.u8.length / 4096; }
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
  constructor(proc, { mem, worker, sab }, index) {
    this.proc = proc;
    /** Where this thread's calls point: threads of a hosted process have memory of their own. */
    this.mem = mem;
    this.worker = worker;
    this.index = index;
    this.i32 = new Int32Array(sab, C.channelAt(index), 2);
    this.f64 = new Float64Array(sab, C.channelAt(index), 8);
  }
  get requested() { return Atomics.load(this.i32, 0) === C.REQUEST; }
}

/** What a hosted process has beyond the kernel's: its threads, and the messages between them. */
class Hosted {
  constructor(host, kernel, proc, main) {
    this.host = host;
    this.kernel = kernel;
    this.proc = proc;
    this.main = main;
    /** number -> {parent, sab, mem, worker, tasks}: the worker threads, from when they start. */
    this.threads = new Map();
    this.nextThread = 1;
    /** number -> {queue, parts, watcher, closed, group}: ends of message channels between threads. */
    this.ports = new Map();
    this.nextPort = 2;
    /** Memory and modules that messages share: key -> objects, or the worker that waits for them. */
    this.shared = new Map();
    this.wanted = new Map();
    /** The guest processes with native addons: pid -> what they ask, and calls from their threads. */
    this.addons = new Map();
    this.listenTo(main);
  }

  listenTo(w) {
    w.onMessage = (m) => {
      if (m.type === 'log') this.kernel.onHostedLog?.(m.text);
      else if (m.type === 'share') {
        const to = this.wanted.get(m.key);
        this.wanted.delete(m.key);
        if (to) to(m.objects); else this.shared.set(m.key, m.objects);
      } else if (m.type === 'want') {
        const give = (objects) => w.worker.postMessage({ type: 'shared', key: m.key, port: m.port, objects });
        const objects = this.shared.get(m.key);
        this.shared.delete(m.key);
        if (objects) give(objects); else this.wanted.set(m.key, give);
      }
    };
  }
  /** A child's end may be any thread's to hear of; every other signal is the main one's. */
  signal(sig) {
    const m = { type: 'signal', signal: sig };
    this.main.worker.postMessage(m);
    if (sig === S.SIGCHLD) for (const t of this.threads.values()) t.worker.postMessage(m);
  }
  addTask(w, channel) {
    const t = new Task(this.kernel.allocPid(), this.proc, new Registers(w.mem));
    t.hosted = new Channel(this.proc, w, channel);
    t.sigmask = ~0n & 0xffffffffffffffffn; // signals go to the main thread
    this.proc.tasks.add(t);
    this.kernel.tasks.push(t);
    return t;
  }

  startThread(id, { thread, ...start }, parent) {
    const w = this.host.worker(thread);
    w.mem = new SharedMemory(w.sab, () => {});
    w.parent = parent;
    this.listenTo(w);
    w.tasks = [this.addTask(w, C.MAIN), this.addTask(w, C.REACTOR)];
    this.threads.set(id, w);
    w.worker.postMessage({ type: 'start', ...start, pid: this.proc.pid, ppid: this.proc.parent?.pid ?? 1, cwd: this.proc.cwd });
    return 0;
  }
  endThread(id, code) {
    const w = this.threads.get(id);
    if (!w) return;
    this.threads.delete(id);
    for (const [n, t] of [...this.threads]) if (t.parent === w.worker) this.endThread(n, 1);
    w.worker.terminate();
    for (const t of w.tasks) this.kernel.endTask(t);
    for (const [n, p] of [...this.ports]) if (p.watcher === w.worker) this.closePort(n);
    w.parent.postMessage({ type: 'ended', id, code });
  }
  threadOf(worker) { for (const [id, t] of this.threads) if (t.worker === worker) return id; return 0; }
  // ---- native addons (addon.js): the guest processes they run in ----

  addon(pid) {
    let a = this.addons.get(pid);
    if (!a) this.addons.set(pid, a = { questions: [], tsfns: new Map(), events: [], asking: new Map(), worker: null });
    return a;
  }
  /** The addon's system call: answered here if any thread may ask it, by the hosted process otherwise. */
  addonAsks() {
    const k = this.kernel, { task } = k, a = this.addon(k.proc.pid), index = k.argInt(0), block = k.argPtr(1);
    if (index >= 0 && index <= TSFN_CONTEXT) {
      const w = new DataView(k.copyIn(block, 16).buffer), arg = (i) => w.getBigUint64(8 * i, true);
      const id = Number(arg(0)), f = a.tsfns.get(id);
      let status = 0;
      if (!f) status = 1;
      else if (index === TSFN_CONTEXT) k.copyOut(Number(arg(1)), u64le(f.context));
      else if (f.closing && index !== TSFN_RELEASE) status = 16; // napi_closing
      else if (index === TSFN_CALL) this.addonEvent(a, BigInt(id), arg(1));
      else if (index === TSFN_ACQUIRE) f.threads++;
      else if (f.threads > 0 && (--f.threads === 0 || Number(arg(1) & 0xffffffffn)) && !f.closing) { f.closing = true; this.addonEvent(a, BigInt(id) | (1n << 32n), 0n); }
      k.copyOut(block, u64le(status));
      return 0;
    }
    const call = (task.call ??= {});
    if (!call.asked) {
      call.asked = true;
      const words = k.copyIn(block, 64), stack = Number(new DataView(words.buffer).getBigUint64(56, true));
      const more = index >= 0 && k.mem.isMapped(stack, 64) ? k.copyIn(stack, 64) : new Uint8Array(64);
      a.questions.push({ task, index, words: concat(words, more) });
      call.answer = null;
      a.asking.set(task.tid, call);
      k.changed();
    }
    if (!call.answer) return k.block();
    const { status, words, writes } = call.answer;
    for (const [at, b] of writes) k.copyOut(at, b);
    k.copyOut(block, words);
    return status;
  }
  addonEvent(a, word, data) { a.events.push(word, data); if (a.events.length === 2) a.worker?.postMessage({ type: 'addon' }); }
  /** The hosted process's: give the answer, and wait for a question. */
  addonRun(pid, buf, length, worker) {
    const k = this.kernel, a = this.addon(pid), call = (k.task.call ??= {});
    a.worker = worker;
    if (length && !call.answered) {
      call.answered = true;
      const b = k.copyIn(buf, length), d = new DataView(b.buffer), count = d.getInt32(8, true), writes = [];
      let p = 16 + 8 * count;
      for (let i = d.getInt32(12, true); i-- > 0;) { const n = d.getInt32(p + 8, true); writes.push([d.getFloat64(p, true), b.slice(p + 12, p + 12 + n)]); p += 12 + n; }
      const asked = a.asking.get(d.getInt32(0, true));
      if (asked) { asked.answer = { status: d.getInt32(4, true), words: b.slice(16, 16 + 8 * count), writes }; a.asking.delete(d.getInt32(0, true)); k.changed(); }
    }
    const q = a.questions.shift();
    if (q) {
      const head = new Uint8Array(8);
      new DataView(head.buffer).setInt32(0, q.task.tid, true); new DataView(head.buffer).setInt32(4, q.index, true);
      k.copyOut(buf, concat(head, q.words));
      return 0;
    }
    if (k.procs.get(pid)?.state !== 'live') return -E.ESRCH;
    return k.block();
  }

  end() {
    for (const pid of this.addons.keys()) { const p = this.kernel.procs.get(pid); if (p) this.kernel.exitProcess(p, 9); }
    this.main.worker.terminate();
    for (const t of this.threads.values()) t.worker.terminate();
  }

  addPort(id, group = null) { this.ports.set(id, { queue: [], parts: [], watcher: null, closed: false, group }); }
  tell(id) { this.ports.get(id)?.watcher?.postMessage({ type: 'port', id }); }
  sendPart(id, bytes, last) {
    const from = this.ports.get(id);
    if (!from) return;
    from.parts.push(bytes);
    if (!last) return;
    const message = concat(...from.parts);
    from.parts = [];
    for (const n of from.group ? [...this.ports].filter(([k, p]) => p.group === from.group && k !== id).map(([k]) => k) : [id ^ 1]) {
      this.ports.get(n)?.queue.push(message);
      this.tell(n);
    }
  }
  closePort(id) {
    const p = this.ports.get(id);
    this.ports.delete(id);
    if (p && !p.group && this.ports.has(id ^ 1)) { this.ports.get(id ^ 1).closed = true; this.tell(id ^ 1); }
  }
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

  /** A worker that has started to load node's library, as a thread of a process or for one to come. */
  worker(thread) {
    const sab = new SharedArrayBuffer(C.MEMORY_SIZE);
    const w = { sab, onMessage: null };
    w.worker = this.createWorker((m) => w.onMessage?.(m));
    w.worker.postMessage({ type: 'prepare', memory: sab, doorbell: this.doorbell.buffer, thread, ...this.start });
    return w;
  }
  /** Have one ready for the next process. */
  prepare() { this.spare = this.worker(null); }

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
    const w = this.spare;
    this.live++;
    this.started++;
    const proc = task.proc, state = new Hosted(this, kernel, proc, w);
    const mem = w.mem = new SharedMemory(w.sab, () => { this.live--; state.end(); });
    const started = () => {
      task.hosted = new Channel(proc, w, C.MAIN);
      state.addTask(w, C.REACTOR);
      proc.hosted = state;
      w.worker.postMessage({ type: 'start', argv, env, exe, pid: proc.pid, ppid: proc.parent?.pid ?? 1, cwd: proc.cwd });
      this.prepare();
    };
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
    else ch.worker.postMessage({ type: 'events' });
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
    const h = k.proc.hosted, me = k.task.hosted.worker;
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
      case C.HOST_THREAD_NEW: return h.nextThread++;
      case C.HOST_THREAD_START: return h.startThread(k.argInt(0), JSON.parse(utf8(k.copyIn(k.argPtr(1), k.argNum(2)))), me);
      case C.HOST_THREAD_STOP: h.endThread(k.argInt(0), 1); return 0;
      case C.HOST_THREAD_EXIT: h.endThread(h.threadOf(me), k.argInt(0)); return 0;
      case C.HOST_PORT_NEW: { const id = h.nextPort; h.nextPort += 2; h.addPort(id); h.addPort(id + 1); return id; }
      case C.HOST_PORT_JOIN: { const id = h.nextPort; h.nextPort += 2; h.addPort(id, utf8(k.copyIn(k.argPtr(0), k.argNum(1)))); return id; }
      case C.HOST_PORT_SEND: h.sendPart(k.argInt(0), k.copyIn(k.argPtr(1), k.argNum(2)), k.argInt(3)); return 0;
      case C.HOST_PORT_TAKE: {
        const p = h.ports.get(k.argInt(0)), m = p?.queue[0];
        if (!m) return p && !p.closed ? -E.EAGAIN : -E.EPIPE;
        const end = k.argNum(3) + k.argNum(2);
        k.copyOut(k.argPtr(1), m.subarray(k.argNum(3), end));
        if (end >= m.length) p.queue.shift();
        return m.length;
      }
      case C.HOST_PORT_WATCH: {
        const p = h.ports.get(k.argInt(0));
        if (p) { p.watcher = k.argInt(1) ? me : null; if (p.queue.length || p.closed) h.tell(k.argInt(0)); }
        return 0;
      }
      case C.HOST_PORT_CLOSE: h.closePort(k.argInt(0)); return 0;
      case C.HOST_ADDON_RUN: return h.addonRun(k.argInt(0), k.argPtr(1), k.argNum(2), me);
      case C.HOST_ADDON_PEEK: case C.HOST_ADDON_POKE: {
        const mem = k.procs.get(k.argInt(0))?.mem, at = k.argPtr(1), buf = k.argPtr(2), n = k.argNum(3);
        if (!mem || !n) return mem ? 0 : -E.ESRCH;
        if (!mem.canAccess(at, n, nr === C.HOST_ADDON_PEEK ? PROT_READ : PROT_WRITE)) return -E.EFAULT;
        if (nr === C.HOST_ADDON_PEEK) k.copyOut(buf, mem.readBytes(at, n)); else mem.writeBytes(at, k.copyIn(buf, n));
        return 0;
      }
      case C.HOST_ADDON_TSFN: h.addon(k.argInt(0)).tsfns.set(k.argInt(1), { context: k.arg(2), threads: k.argInt(3), closing: false }); return 0;
      case C.HOST_ADDON_EVENTS: {
        const { events } = h.addon(k.argInt(0)), words = events.splice(0, 2 * Math.floor(k.argNum(2) / 16));
        k.copyOut(k.argPtr(1), concat(...words.map(u64le)));
        if (events.length) me.postMessage({ type: 'addon' });
        return words.length / 2;
      }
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

