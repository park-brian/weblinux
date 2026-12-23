// The Linux system call layer: processes, threads, files, pipes and signals.
//
// One Kernel holds every process. Each process has an address space, a
// descriptor table, a working directory and signal actions; each task (a
// thread) has a CPU and a signal mask. The scheduler runs one task at a time
// for a slice of instructions.
//
// A system call that must wait throws BLOCK. The kernel then moves rip back
// over the `syscall` instruction, leaving rax holding the call number, and
// the task sleeps until something changes (`changed()`) or its deadline
// passes. Running the task again repeats the call from its arguments, so
// every blocking call is written to be restartable, which is also what
// signal restart needs. State a call must keep across retries, such as a
// sleep's deadline, lives in `task.call` and is cleared when the call returns.
// A filesystem whose contents are still being fetched throws Pending instead:
// the call waits the same way, until they arrive.
//
// The calls are in calls/, by kind; here are the processes, the scheduler,
// signal delivery, what the calls share, and the dispatch to them.
//
// Unknown system calls return ENOSYS and are counted by name, which tells the
// bulk run tool what to implement next.

import { procRoot } from './procfs.js';
import { Creds } from './creds.js';
import { Epoll } from './events.js';
import { DnsServer, RESOLVER, RESOLV_CONF } from './dns.js';
import { Ports } from './sockets.js';
import { Memory, PROT_WRITE, Fault } from '../memory.js';
import { CPU, RAX, RDI, RSI, RDX, RSP } from '../x86/cpu.js';
import * as E from './errno.js';
import { BLOCK, Pending, Errno, errno, RegularFile, Directory, Source, Sink, S_IFMT, S_IFDIR, S_IFREG, S_IFLNK, S_IFCHR } from './files.js';
import * as S from './signals.js';
import { loadProgram } from './loader.js';
import { Vfs, Inode, normalize } from './vfs.js';
import { Tty, TtyFile } from './tty.js';
import { crashReport } from './diagnostics.js';
import { writeRecord, readRecord, recordOffset } from '../x86/record.js';
import { Translator } from '../translate.js';
import { endsBlock } from '../x86/lift.js';
import {
  AT_FDCWD, AT_SYMLINK_NOFOLLOW, O_CREAT, O_TRUNC, O_CLOEXEC, CLONE_VM, CLONE_FILES, CLONE_SIGHAND, CLONE_VFORK, CLONE_PARENT, CLONE_THREAD,
  CLONE_SETTLS, CLONE_PARENT_SETTID, CLONE_CHILD_CLEARTID, CLONE_CHILD_SETTID, NORETURN, u64le, u32le, concat, utf8,
} from './abi.js';
import { NR_ADDON } from '../node/stub.js';
import { SYSCALL_NAMES } from './calls/names.js';
import { ProcessCalls } from './calls/processes.js';
import { FileCalls } from './calls/files.js';
import { EventCalls } from './calls/events.js';
import { SocketCalls } from './calls/sockets.js';
import { MemoryCalls } from './calls/memory.js';
import { InfoCalls } from './calls/info.js';

export { Errno } from './files.js';
export const { SIGNAL_NAMES } = S;

const R10 = 10, R8 = 8, R9 = 9;
const SYSCALL_INSN = 2;
const RECENT = 64; // system calls kept for crash reports
const INIT_PID = 1;
const FALLOC_FL_KEEP_SIZE = 1;
const MAX_RANDOM = (1 << 25) - 1; // bytes from one getrandom, as on Linux

export class Process {
  constructor(pid, parent) {
    this.pid = pid;
    this.parent = parent;
    this.pgid = parent ? parent.pgid : pid;
    this.sid = parent ? parent.sid : pid;
    this.children = new Set();
    this.tasks = new Set();
    this.mem = null;
    /** fd -> { d: OpenFile, cloexec } */
    this.fds = new Map();
    this.cwd = '/';
    this.umask = 0o022;
    this.nice = 0;
    this.maxFds = [1024, 4096]; // RLIMIT_NOFILE: the limit in force, and how far it can be raised
    this.creds = parent ? parent.creds.copy() : new Creds();
    /** Shared by CLONE_SIGHAND: signal -> { handler, flags, restorer, mask } (BigInt fields). */
    this.actions = new Map();
    this.pending = 0n;
    this.exePath = '/';
    this.comm = 'weblinux';
    this.argv = parent?.argv ?? [];
    this.env = parent?.env ?? [];
    this.brkStart = 0;
    this.brk = 0;
    this.state = 'live'; // live, zombie, reaped
    this.wstatus = 0;
    this.fault = null;
    this.alarm = null;
    this.tty = parent ? parent.tty : null; // controlling terminal
    this.stopped = 0;   // the signal that stopped it, while stopped
    this.waitStop = 0;  // a stop not yet reported to wait
    this.waitCont = false;
  }
}

export class Task {
  constructor(tid, proc, cpu) {
    this.tid = tid;
    this.proc = proc;
    this.cpu = cpu;
    this.sigmask = 0n;
    this.pending = 0n;
    this.blocked = null; // { events, deadline }
    this.call = null;    // state of a blocking call kept across retries
    this.vforkChild = null;
    this.clearTid = 0;
    this.altstack = null;
    this.dead = false;
    this.futexWoken = false;
    this.insns = 0;
    this.hosted = null;  // the channel of a thread that runs outside the kernel (node/host.js)
  }
}

export class Kernel {
  /**
   * @param {object} opts
   * @param {object} opts.fs a Vfs, or a read-only filesystem (see memfs.js) to show under a writable one
   * @param {Uint8Array|Source} [opts.stdin] all of standard input, or a Source the host pushes to over time
   * @param {(fd: number, bytes: Uint8Array) => void} opts.output called for writes to the host's fd 1 and 2
   * @param {string} [opts.cwd]
   * @param {boolean} [opts.trace] record every system call
   * @param {() => number} [opts.now] wall clock in ms
   * @param {(n: number) => Uint8Array} [opts.random] random bytes for the guest, whose keys are made from them; by default the same ones each time, so that runs are repeatable
   * @param {(opts: {low?: boolean, exe?: string, whole?: boolean}) => Memory} [opts.createMemory]
   * @param {boolean|Translator} [opts.translate] run hot blocks as WebAssembly (with a WebAssembly memory back end)
   * @param {boolean} [opts.recordRoundTrip] pass every task's state through its CPU record in the runtime area around each slice (a check of x86/record.js)
   * @param {(name: string, type: 'A'|'AAAA') => string[]|null|Promise<string[]|null>} [opts.resolve] name resolution for the guest (dns.js);
   *   without it, only /etc/hosts and the lower filesystem's resolver configuration apply
   * @param {(address: {family: number, ip: string, port: number}, events: {data(b: Uint8Array): void, end(): void, close(): void}) =>
   *   Promise<{write(b: Uint8Array): void, end(): void, close(): void}>} [opts.connect] TCP connections that leave the guest
   *   (sockets.js, connectOut): resolves to the connection once it is made, or rejects with an errno; without it they fail with ENETUNREACH
   * @param {import('../node/host.js').NodeHost} [opts.host] runs node programs outside the guest's processor
   */
  constructor({ fs, stdin = new Uint8Array(0), output = () => {}, cwd = '/', trace = false, now = () => Date.now(), random = null, createMemory = () => new Memory(), recordRoundTrip = false, translate = false, resolve = null, connect = null, host = null }) {
    this.host = host;
    this.recordRoundTrip = recordRoundTrip;
    this.translator = translate === true ? new Translator() : translate || null;
    this.wallClock = now;
    this.skew = 0;
    // Every change to files stays in memory, over whatever filesystem the host gave.
    this.fs = fs instanceof Vfs ? fs : new Vfs(fs, { now: () => this.now() });
    this.fs.root.dir().set('proc', procRoot(this)); // over any /proc of the lower filesystem
    // shm_open and sem_open (POSIX shared memory and semaphores) make files in /dev/shm.
    for (const [path, mode] of [['/dev', 0o755], ['/dev/shm', 0o1777]]) if (!this.fs.walk(path, false).node) this.fs.mkdir(path, mode);
    // /dev/pts lists the guest's terminals, not the host's.
    const pts = new Inode(this.fs, S_IFDIR | 0o755);
    this.pts = pts.entries = new Map();
    this.fs.get('/dev').dir().set('pts', pts);
    this.cwd = cwd;
    this.rng = 1; // random32()'s state
    if (random) this.randomBytes = random;
    this.createMemory = createMemory;
    this.console = [stdin instanceof Source ? stdin : new Source(stdin), new Sink(1, output), new Sink(2, output)];
    this.console[0].onChange = () => this.changed();
    this.procs = new Map();
    this.tasks = [];
    this.nextPid = 1000;
    this.nextIno = 1 << 20;
    this.events = 0;
    this.task = null;
    this.resched = false;
    this.insns = 0;
    this.pending = 0; // fetches that system calls wait for (Pending)
    this.trace = trace ? [] : null;
    this.recent = [];
    this.recentNext = 0;
    /** Reports for processes killed by a fault (diagnostics.js), oldest first. */
    this.crashes = [];
    /** Called with each crash report as it happens. */
    this.onCrash = null;
    /** Called with the real path of each file mapped to be run: programs, their interpreters, and libraries. */
    this.onExecutable = null;
    this.unknown = new Map(); // syscall number -> count
    this.futexWaiters = new Map();
    this.unixNames = new Map(); // abstract socket name -> listening or bound socket
    this.ports = new Ports();   // internet sockets, by protocol and port
    this.connectOut = connect;
    if (resolve) {
      this.ports.bind(new DnsServer(this, resolve), RESOLVER);
      if (!this.fs.walk('/etc', false).node) this.fs.mkdir('/etc', 0o755);
      if (this.fs.walk('/etc/resolv.conf', false).node) this.fs.unlink('/etc/resolv.conf'); // often a link, on the host
      this.fs.create('/etc/resolv.conf', 0o644).write(0, new TextEncoder().encode(RESOLV_CONF));
    }
    this.boot = this.now();
    /** Called on every change that may unblock a task (the engine's wake). */
    this.onChange = null;
  }

  get proc() { return this.task.proc; }
  get mem() { return this.task.hosted?.mem ?? this.task.proc.mem; }
  get cpu() { return this.task.cpu; }
  get fds() { return this.task.proc.fds; }

  now() { return this.wallClock() + this.skew; }

  /** Something a blocked task may be waiting for has happened. */
  changed() { this.events++; this.onChange?.(); }

  // ---- processes ----

  /**
   * Create a process with the host console as fds 0 to 2 and no program.
   * Used by spawn, and by tests that call system calls directly.
   */
  createProcess({ mem = this.createMemory(), parent = null, cwd = this.cwd, tty = null } = {}) {
    const pid = this.allocPid();
    const proc = new Process(pid, parent);
    proc.mem = mem;
    proc.cwd = cwd;
    if (tty) {
      // A new session with the terminal as its controlling terminal and fds 0 to 2.
      const f = new TtyFile(tty, 2);
      for (let fd = 0; fd < 3; fd++) this.installFd(proc, fd, f, false);
      proc.tty = tty;
      tty.sid = tty.fg = pid;
    } else for (let fd = 0; fd < 3; fd++) this.installFd(proc, fd, this.console[fd], false);
    const task = new Task(pid, proc, this.newCpu(mem));
    proc.tasks.add(task);
    this.procs.set(pid, proc);
    this.tasks.push(task);
    this.task = task;
    return proc;
  }

  /** A terminal whose output goes to the host. Feed it keystrokes with `input`. */
  createTty(output) {
    this.ttys ??= [];
    const free = this.ttys.indexOf(null);
    const tty = new Tty(this, output, free < 0 ? this.ttys.length : free);
    this.ttys[tty.index] = tty;
    tty.node = new Inode(this.fs, S_IFCHR | 0o620);
    tty.node.rdev = 0x8800 + tty.index;
    this.pts.set(String(tty.index), tty.node);
    return tty;
  }

  removeTty(tty) {
    this.ttys[tty.index] = null;
    this.pts.delete(String(tty.index));
  }

  /** Open a terminal; a session leader without one acquires it. */
  openTty(tty, flags) {
    const { proc } = this;
    if (!(flags & 0o400 /* O_NOCTTY */) && proc.sid === proc.pid && !proc.tty && !tty.sid) { tty.sid = proc.sid; tty.fg = proc.pgid; proc.tty = tty; }
    if (tty.master) tty.master.opened = true;
    return new TtyFile(tty, flags & ~O_CLOEXEC);
  }

  allocPid() {
    while (this.procs.has(this.nextPid)) this.nextPid++;
    return this.nextPid++;
  }

  newCpu(mem) {
    const cpu = new CPU(mem);
    cpu.onSyscall = (c) => this.syscall(c);
    return cpu;
  }

  /** Start a program as a new top-level process. Throws Errno if it cannot be executed. */
  spawn({ path, argv = [path], env = [], cwd = this.cwd, tty = null }) {
    const proc = this.createProcess({ cwd, tty });
    try {
      this.exec(this.task, path, argv, env);
    } catch (e) {
      this.dropMemory(proc.mem);
      this.reap(proc);
      this.tasks = this.tasks.filter((t) => t.proc !== proc);
      throw e;
    }
    return proc;
  }

  /** spawn(), once the files it reads have arrived from a filesystem that fetches them (Pending). */
  async spawnAsync(opts) {
    for (;;) {
      try {
        return this.spawn(opts);
      } catch (e) {
        if (!(e instanceof Pending)) throw e;
        await e.promise;
      }
    }
  }

  /** Replace the task's process image. Throws Errno, leaving the old image intact, if the file cannot run. */
  exec(task, path, argv, env, depth = 0) {
    const proc = task.proc;
    const abs = this.resolve(path);
    const st = this.fs.stat(abs, true);
    if (!st) throw errno(E.ENOENT);
    if ((st.mode & S_IFMT) === S_IFDIR) throw errno(E.EACCES);
    if (!(st.mode & 0o111)) throw errno(E.EACCES);
    const hostedExe = this.host && this.realpath(abs);
    if (hostedExe && this.host.accepts(hostedExe, st.size, argv, env, task.proc)) {
      const { mem, cpu, started } = this.host.load(this, task, hostedExe, argv, env);
      this.replaceImage(task, { mem, cpu, brk: 0, abs, exe: hostedExe, argv, env });
      started();
      return;
    }
    const bytes = this.fs.readFile(abs);
    if (bytes[0] === 0x23 && bytes[1] === 0x21) { // #!
      if (depth > 4) throw errno(E.ELOOP);
      let end = bytes.indexOf(10);
      if (end < 0) end = Math.min(bytes.length, 256);
      const line = utf8(bytes.subarray(2, end)).trim();
      const sp = line.search(/[ \t]/);
      const interp = sp < 0 ? line : line.slice(0, sp);
      const arg = sp < 0 ? '' : line.slice(sp).trim();
      if (!interp) throw errno(E.ENOEXEC);
      return this.exec(task, interp, [interp, ...(arg ? [arg] : []), path, ...argv.slice(1)], env, depth + 1);
    }
    if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) throw errno(E.ENOEXEC);

    const exe = this.realpath(abs);
    const image = {};
    let mem, cpu;
    const load = (whole) => {
      mem = this.createMemory({ low: bytes[16] === 2, exe, whole }); // ET_EXEC: linked at fixed, low addresses
      cpu = this.newCpu(mem);
      loadProgram({ mem, cpu, kernel: this, proc: image, bytes, path, argv, env });
    };
    try {
      try { load(false); } catch (e) {
        if (e.errno !== E.ENOMEM || !mem.pool) throw e;
        mem.release(); // too large for a slot of a shared memory: one of its own
        load(true);
      }
    } catch (e) {
      mem.release();
      // A malformed file (a fault or a parse error while loading) is not
      // executable; a bug in this code is not hidden behind ENOEXEC.
      if (e instanceof Errno) throw e;
      if (e instanceof Fault || e instanceof RangeError || e.errno !== undefined || e.message === 'not an ELF64 x86-64 file') throw errno(e.errno ?? E.ENOEXEC);
      throw e;
    }
    this.onExecutable?.(exe);
    if (image.interp) this.onExecutable?.(this.realpath(image.interp));
    this.replaceImage(task, { mem, cpu, brk: image.brk, abs, exe, argv, env });
  }

  /** The end of exec: the process goes on with a new memory and registers. */
  replaceImage(task, { mem, cpu, brk, abs, exe, argv, env }) {
    const proc = task.proc;
    // Point of no return: other threads end, the old memory goes.
    for (const t of proc.tasks) if (t !== task) this.endTask(t);
    this.dropMemory(proc.mem);
    proc.mem = mem;
    task.cpu = cpu;
    proc.brkStart = proc.brk = brk;
    task.hosted = proc.hosted = null;
    proc.exePath = exe;
    proc.comm = abs.slice(abs.lastIndexOf('/') + 1).slice(0, 15);
    proc.argv = argv;
    proc.env = env;
    for (const [fd, slot] of proc.fds) if (slot.cloexec) this.closeFd(proc, fd);
    // Caught signals revert to their default; ignored ones stay ignored.
    const actions = new Map();
    for (const [sig, a] of proc.actions) if (a.handler === S.SIG_IGN) actions.set(sig, { ...a, flags: 0 });
    proc.actions = actions;
    task.altstack = null;
    task.clearTid = 0;
    this.finishVfork(task);
    this.changed();
  }

  dropMemory(mem) {
    if (mem && --mem.users === 0) mem.release();
  }

  finishVfork(task) {
    if (task.vforkParent) { task.vforkParent.vforkChild = null; task.vforkParent = null; this.changed(); }
  }

  clone(flags, stack, ptid, ctid, tls) {
    const parent = this.task, pp = parent.proc;
    const exitSignal = flags & 0xff;
    flags &= ~0xff;
    if (flags & CLONE_THREAD && !(flags & CLONE_VM && flags & CLONE_SIGHAND)) throw errno(E.EINVAL);
    if (flags & CLONE_SIGHAND && !(flags & CLONE_VM)) throw errno(E.EINVAL);
    const tid = this.allocPid();
    let proc;
    let mem;
    if (flags & CLONE_THREAD) {
      proc = pp;
      mem = pp.mem;
    } else {
      if (flags & CLONE_VM) { mem = pp.mem; mem.users++; } else mem = pp.mem.clone();
      proc = new Process(tid, flags & CLONE_PARENT ? pp.parent : pp);
      proc.parent?.children.add(proc);
      proc.mem = mem;
      proc.cwd = pp.cwd;
      proc.umask = pp.umask;
      proc.nice = pp.nice;
      proc.maxFds = [...pp.maxFds];
      proc.creds = pp.creds.copy(); // the caller's, with CLONE_PARENT too
      proc.exePath = pp.exePath;
      proc.comm = pp.comm;
      proc.brkStart = pp.brkStart;
      proc.brk = pp.brk;
      proc.exitSignal = exitSignal;
      if (flags & CLONE_FILES) proc.fds = pp.fds;
      else for (const [fd, slot] of pp.fds) this.installFd(proc, fd, slot.d, slot.cloexec);
      proc.actions = flags & CLONE_SIGHAND ? pp.actions : new Map([...pp.actions].map(([k, v]) => [k, { ...v }]));
      this.procs.set(tid, proc);
    }
    const cpu = parent.cpu.clone(mem);
    cpu.r[RAX] = 0n;
    if (stack) cpu.r[RSP] = BigInt.asUintN(64, BigInt(stack));
    if (flags & CLONE_SETTLS) cpu.fsBase = BigInt.asUintN(64, BigInt(tls));
    const task = new Task(tid, proc, cpu);
    task.sigmask = parent.sigmask;
    if (flags & CLONE_CHILD_CLEARTID) task.clearTid = ctid;
    proc.tasks.add(task);
    this.tasks.push(task);
    if (flags & CLONE_PARENT_SETTID) this.copyOut(ptid, u32le(tid));
    if (flags & CLONE_CHILD_SETTID) { this.task = task; try { this.copyOut(ctid, u32le(tid)); } finally { this.task = parent; } }
    if (flags & CLONE_VFORK) {
      parent.vforkChild = task;
      task.vforkParent = parent;
      this.resched = true;
    }
    this.changed();
    return tid;
  }

  /** End one task. The process ends with its last task. */
  endTask(task) {
    if (task.dead) return;
    task.dead = true;
    this.giveUp(task);
    this.futexUnwait(task);
    task.proc.tasks.delete(task);
    this.tasks = this.tasks.filter((t) => t !== task);
    if (task.clearTid && task.proc.mem) {
      try { task.proc.mem.write32(task.clearTid, 0); } catch { /* unmapped: ignore, as Linux does */ }
      this.futexWake(task.proc.mem, task.clearTid, 1);
    }
    this.finishVfork(task);
    if (task === this.task) this.resched = true;
    this.changed();
  }

  /** End every task of a process with a wait status. */
  exitProcess(proc, wstatus) {
    if (proc.state !== 'live') return;
    for (const t of [...proc.tasks]) this.endTask(t);
    proc.state = 'zombie';
    proc.wstatus = wstatus;
    for (const fd of [...proc.fds.keys()]) this.closeFd(proc, fd);
    this.dropMemory(proc.mem);
    proc.alarm = null;
    if (proc.tty && proc.tty.sid === proc.pid) {
      // The controlling process is gone: the terminal hangs up its foreground job.
      const tty = proc.tty;
      tty.signalGroup(S.SIGHUP);
      tty.sid = tty.fg = 0;
    }
    for (const c of proc.children) {
      c.parent = null;
      c.adopted = true;
      if (c.state === 'zombie') this.reap(c);
    }
    proc.children.clear();
    const parent = proc.parent;
    if (parent && parent.state === 'live') {
      const act = parent.actions.get(S.SIGCHLD);
      if (act && (act.handler === S.SIG_IGN || act.flags & S.SA_NOCLDWAIT)) this.reap(proc);
      if (proc.exitSignal !== 0) this.sendProcess(parent, proc.exitSignal ?? S.SIGCHLD, S.siginfo(S.SIGCHLD, wstatus & 0x7f ? S.CLD_KILLED : S.CLD_EXITED, { pid: proc.pid, status: wstatus & 0x7f || wstatus >> 8 }));
    } else if (!parent) {
      // Orphans are adopted by an init that reaps at once. Top-level
      // processes are kept so their host can read the status.
      if (proc.adopted) this.reap(proc);
    }
    this.changed();
  }

  stopProcess(proc, sig) {
    if (proc.stopped || proc.state !== 'live') return;
    proc.stopped = sig;
    proc.waitStop = sig;
    proc.waitCont = false;
    for (const t of proc.tasks) if (t === this.task) this.resched = true;
    const parent = proc.parent;
    if (parent && parent.state === 'live' && !(this.action(parent, S.SIGCHLD).flags & S.SA_NOCLDSTOP)) {
      this.sendProcess(parent, S.SIGCHLD, S.siginfo(S.SIGCHLD, 5 /* CLD_STOPPED */, { pid: proc.pid, status: sig }));
    }
    this.changed();
  }

  continueProcess(proc) {
    proc.stopped = 0;
    proc.waitStop = 0;
    proc.waitCont = true;
    const parent = proc.parent;
    if (parent && parent.state === 'live' && !(this.action(parent, S.SIGCHLD).flags & S.SA_NOCLDSTOP)) {
      this.sendProcess(parent, S.SIGCHLD, S.siginfo(S.SIGCHLD, 6 /* CLD_CONTINUED */, { pid: proc.pid, status: S.SIGCONT }));
    }
    this.changed();
  }

  reap(proc) {
    proc.state = 'reaped';
    proc.parent?.children.delete(proc);
    if (!proc.topLevel) this.procs.delete(proc.pid);
  }

  // ---- the scheduler ----

  /**
   * Run until every task has ended, or the instruction budget is spent.
   * Sleeps take no real time: when every task waits for a deadline, the
   * clock jumps to it.
   * @param {object} [opts]
   * @param {number} [opts.maxInstructions] stop with timedOut once this many have run, in all
   * @param {number} [opts.slice] instructions a task runs before the next has a turn
   * @param {boolean} [opts.realTime] return when every task waits, instead of jumping the clock
   * @param {number} [opts.yieldAt] return with `yielded` after the slice that ends past this `performance.now()`
   * @returns {{timedOut: boolean, deadlock: boolean, done?: boolean, idle?: boolean, deadline?: number, yielded?: boolean}}
   */
  run({ maxInstructions = Infinity, slice = 50000, realTime = false, yieldAt = Infinity } = {}) {
    while (this.tasks.length) {
      let ran = false;
      const events = this.events;
      this.fireTimers();
      for (const task of [...this.tasks]) {
        if (task.dead || task.vforkChild || task.proc.stopped) continue;
        // A call whose wait is over finishes before a signal, as a named pipe's writer may have come and gone.
        if (this.deliverable(task) && !(task.blocked && task.call?.met?.())) this.deliverSignal(task);
        if (task.dead || task.proc.stopped) continue;
        if (task.blocked) {
          const b = task.blocked;
          if (b.events === this.events && !(b.deadline <= this.now())) continue;
          task.blocked = null;
        }
        if (task.hosted) {
          if (!task.hosted.requested) continue;
          ran = true;
          this.task = task;
          this.host.serve(this, task);
        } else {
          ran = true;
          this.runSlice(task, slice);
        }
        if (this.insns >= maxInstructions) return { timedOut: true, deadlock: false };
        if (yieldAt !== Infinity && performance.now() >= yieldAt) return { timedOut: false, deadlock: false, yielded: true };
      }
      if (!ran && this.events === events) {
        const next = this.nextDeadline();
        if (this.host?.spin(Math.min(0.3, Math.max(0, next - this.now())))) continue;
        // Everything waits. With a real clock, or while the host works on
        // something a task waits for (a fetch, a name), the host calls again
        // at the deadline or on a change; otherwise time jumps to the deadline.
        if (realTime || this.pending > 0 || next === Infinity) return { timedOut: false, deadlock: next === Infinity, idle: true, deadline: next };
        if (next > this.now()) this.skew += next - this.now();
      }
    }
    return { timedOut: false, deadlock: false, done: true };
  }

  runSlice(task, budget) {
    this.task = task;
    this.resched = false;
    const cpu = task.cpu;
    const start = cpu.insnCount;
    const mem = task.proc.mem;
    if (mem.hasShared) mem.syncShared();
    const tr = this.translator && Translator.supports(mem) ? this.translator : null;
    try {
      // At a block start (after a control transfer, or after an instruction
      // a block stopped before) translated code may run on; whatever it
      // returns, the interpreter runs the next instruction.
      let atStart = true;
      for (let i = 0; i < budget && !this.resched; i++) {
        // A task sharing a slot of a WebAssembly memory (wasm-memory.js) gets
        // its pages put back before it runs on. Not before the first
        // instruction: a blocked call that is retried and blocks again would
        // swap for nothing. (Translated code activates it on entry.)
        if (i === 1) mem.activate?.();
        if (tr && atStart) {
          i += tr.enter(cpu, mem, budget - i);
          if (i >= budget) break;
        }
        const insn = cpu.step();
        if (tr) atStart = insn.blockEnd ??= endsBlock(insn);
      }
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      this.fault(task, e);
    } finally {
      const n = cpu.insnCount - start; // the slice's CPU, though exec replaced it
      this.insns += n;
      task.insns += n;
      if (this.recordRoundTrip && !task.dead) {
        const { u8, base } = task.proc.mem.runtimeArea();
        writeRecord(task.cpu, u8, base + recordOffset(0));
        readRecord(task.cpu, u8, base + recordOffset(0));
      }
    }
  }

  nextDeadline() {
    let t = Infinity;
    for (const task of this.tasks) if (task.blocked && task.blocked.deadline !== undefined) t = Math.min(t, task.blocked.deadline);
    for (const p of this.procs.values()) if (p.alarm) t = Math.min(t, p.alarm.at);
    return t;
  }

  fireTimers() {
    const now = this.now();
    for (const p of this.procs.values()) {
      if (!p.alarm || p.alarm.at > now) continue;
      const a = p.alarm;
      p.alarm = a.interval ? { at: a.at + a.interval, interval: a.interval } : null;
      this.sendProcess(p, S.SIGALRM, S.siginfo(S.SIGALRM, S.SI_KERNEL));
    }
  }

  /** A blocked call is not going to be run again. */
  giveUp(task) {
    task.call?.end?.release(this); // a named pipe's, waiting for its other end
    task.call = null;
  }

  /** Block the current call until something changes or `deadline` passes. */
  block(deadline) {
    this.blockDeadline = deadline;
    throw BLOCK;
  }

  /** An absolute deadline for a blocking call, fixed on its first attempt. */
  deadline(ms) {
    const c = (this.task.call ??= {});
    if (c.deadline === undefined) c.deadline = this.now() + ms;
    return c.deadline;
  }

  /**
   * Pass all of `len` bytes to or from a pipe or stream with `step(done)`,
   * which passes some and returns how many: 0 at the end of the input. When
   * it can pass none it blocks or throws EAGAIN. What is done is kept while
   * the call blocks, to go on from there.
   */
  transfer(len, step) {
    const c = (this.task.call ??= {});
    c.done ??= 0;
    try {
      for (let n = 1; n && (c.done < len || !len); c.done += n) n = step(c.done);
    } catch (e) {
      if (!c.done || !(e instanceof Errno)) throw e;
    }
    const { done } = c;
    c.done = 0; // sendmmsg goes on with another message
    return done;
  }

  // ---- signals ----

  action(proc, sig) {
    return proc.actions.get(sig) ?? { handler: S.SIG_DFL, flags: 0, restorer: 0n, mask: 0n };
  }

  ignored(proc, sig) {
    const a = this.action(proc, sig);
    return a.handler === S.SIG_IGN || (a.handler === S.SIG_DFL && S.defaultAction(sig) === 'ignore');
  }

  sendProcess(proc, sig, info) {
    if (proc.state !== 'live' || !sig) return;
    if (sig === S.SIGKILL) { this.exitProcess(proc, S.SIGKILL); return; }
    const STOPS = S.bit(S.SIGSTOP) | S.bit(S.SIGTSTP) | S.bit(S.SIGTTIN) | S.bit(S.SIGTTOU);
    if (sig === S.SIGCONT) {
      proc.pending &= ~STOPS;
      for (const t of proc.tasks) t.pending &= ~STOPS;
      if (proc.stopped) this.continueProcess(proc);
    } else if (STOPS & S.bit(sig)) {
      proc.pending &= ~S.bit(S.SIGCONT);
      if (sig === S.SIGSTOP) { this.stopProcess(proc, sig); return; }
    }
    if (this.ignored(proc, sig) && ![...proc.tasks].some((t) => t.sigmask & S.bit(sig))) return;
    proc.pending |= S.bit(sig);
    (proc.siginfo ??= new Map()).set(sig, info ?? S.siginfo(sig, S.SI_USER, { pid: this.task?.proc.pid ?? 0 }));
    this.changed();
  }

  signalTask(task, sig, info) {
    if (task.dead) return;
    if (sig === S.SIGKILL) { this.exitProcess(task.proc, S.SIGKILL); return; }
    if (this.ignored(task.proc, sig) && !(task.sigmask & S.bit(sig))) return;
    task.pending |= S.bit(sig);
    (task.siginfo ??= new Map()).set(sig, info ?? S.siginfo(sig, S.SI_TKILL, { pid: this.task?.proc.pid ?? 0 }));
    this.changed();
  }

  deliverable(task) {
    const set = (task.pending | task.proc.pending) & ~(task.sigmask & ~S.UNBLOCKABLE);
    return set;
  }

  /** Deliver the lowest-numbered deliverable signal to a task about to run. */
  deliverSignal(task) {
    const set = this.deliverable(task);
    let sig = 1;
    while (!(set & S.bit(sig))) sig++;
    const fromTask = (task.pending & S.bit(sig)) !== 0n;
    const owner = fromTask ? task : task.proc;
    owner.pending &= ~S.bit(sig);
    const info = owner.siginfo?.get(sig) ?? S.siginfo(sig, S.SI_USER);
    owner.siginfo?.delete(sig);
    this.dispatchSignal(task, sig, { bytes: info });
  }

  dispatchSignal(task, sig, info) {
    const proc = task.proc;
    const act = this.action(proc, sig);
    if (act.handler === S.SIG_IGN) return;
    if (proc.hosted && act.handler !== S.SIG_DFL) { proc.hosted.signal(sig); return; }
    if (act.handler === S.SIG_DFL) {
      const kind = S.defaultAction(sig);
      if (kind === 'ignore') return;
      if (kind === 'stop') { this.stopProcess(proc, sig); return; }
      this.exitProcess(proc, sig); // no core dumps, as with a core size limit of 0
      return;
    }
    const cpu = task.cpu;
    // The mask to restore at sigreturn: the one a sigsuspend, ppoll or
    // pselect6 replaced, if the signal interrupts one.
    const saved = task.call?.savedMask ?? task.sigmask;
    // A task interrupted inside a blocking call: restart it or make it fail with EINTR.
    if (task.blocked) {
      const nr = Number(cpu.r[RAX]);
      task.blocked = null;
      this.futexUnwait(task);
      const done = task.call?.done;
      if (done) { // a transfer that got part of the way
        cpu.r[RAX] = BigInt(done);
        cpu.rip += SYSCALL_INSN;
      } else if (!(act.flags & S.SA_RESTART) || S.NEVER_RESTART.has(nr) || task.call?.savedMask !== undefined) {
        cpu.r[RAX] = BigInt.asUintN(64, BigInt(-E.EINTR));
        cpu.rip += SYSCALL_INSN;
        const rem = task.call?.rem;
        if (rem) { try { task.proc.mem.writeBytes(rem, this.timespec(Math.max(0, task.call.deadline - this.now()))); } catch { /* unwritable: ignore */ } }
      }
      this.giveUp(task);
    }
    try {
      S.pushFrame(task, sig, act, info, saved);
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      this.exitProcess(proc, S.SIGSEGV);
      return;
    }
    task.sigmask = (saved | act.mask | (act.flags & S.SA_NODEFER ? 0n : S.bit(sig))) & ~S.UNBLOCKABLE;
    if (act.flags & S.SA_RESETHAND) proc.actions.set(sig, { handler: S.SIG_DFL, flags: 0, restorer: 0n, mask: 0n });
  }

  /** A processor fault in a task: deliver it, or end the process. */
  fault(task, e) {
    const sig = S.SIGNAL_NUMBERS[e.signal] ?? S.SIGSEGV;
    const proc = task.proc;
    const act = this.action(proc, sig);
    const blocked = (task.sigmask & S.bit(sig)) !== 0n;
    if (sig === S.SIGKILL || sig === S.SIGXFSZ && e.message.startsWith('output limit') || act.handler === S.SIG_DFL || act.handler === S.SIG_IGN || blocked) {
      proc.fault = e;
      const report = crashReport(this, task, e);
      this.crashes.push(report);
      this.onCrash?.(report);
      this.exitProcess(proc, sig);
      return;
    }
    const code = sig === S.SIGSEGV ? (e.message.includes('protected') ? S.SEGV_ACCERR : S.SEGV_MAPERR) : sig === S.SIGFPE ? S.FPE_INTDIV : sig === S.SIGILL ? S.ILL_ILLOPN : S.SI_KERNEL;
    const trapno = { [S.SIGSEGV]: 14, [S.SIGFPE]: 0, [S.SIGILL]: 6, [S.SIGBUS]: 17, [S.SIGTRAP]: 3 }[sig];
    this.dispatchSignal(task, sig, { bytes: S.siginfo(sig, code, { addr: e.addr ?? 0 }), addr: e.addr ?? 0, trapno });
  }

  // ---- helpers ----

  arg(i) {
    return this.cpu.r[[RDI, RSI, RDX, R10, R8, R9][i]];
  }

  argInt(i) { return Number(BigInt.asIntN(32, this.arg(i))); }
  argNum(i) { return Number(BigInt.asIntN(64, this.arg(i))); }
  argU32(i) { return Number(BigInt.asUintN(32, this.arg(i))); }
  argPtr(i) { const v = this.arg(i); return v >= 0x800000000000n ? -1 : Number(v); }

  /** A NUL-terminated string: a path (PATH_MAX) unless `max` says otherwise. */
  str(ptr, max = 4096, tooLong = E.ENAMETOOLONG) {
    if (ptr <= 0) throw errno(E.EFAULT);
    let b;
    try { b = this.mem.readCString(ptr, max); } catch (e) { if (e instanceof Fault) throw errno(E.EFAULT); throw e; }
    if (b === null) throw errno(tooLong);
    return utf8(b);
  }

  copyIn(ptr, len) {
    if (ptr < 0) throw errno(E.EFAULT);
    try {
      return this.mem.readBytes(ptr, len);
    } catch (e) {
      if (e instanceof Fault) throw errno(E.EFAULT);
      throw e;
    }
  }

  copyOut(ptr, bytes) {
    if (ptr < 0 || !this.mem.canAccess(ptr, bytes.length, PROT_WRITE)) throw errno(E.EFAULT);
    this.mem.writeBytes(ptr, bytes);
  }

  readU64(ptr) { return new DataView(this.copyIn(ptr, 8).buffer).getBigUint64(0, true); }

  /** A NULL-terminated array of string pointers, as execve takes. */
  strArray(ptr) {
    const out = [];
    if (ptr <= 0) return out;
    for (let i = 0; ; i++) {
      const p = this.readU64(ptr + i * 8);
      if (!p) return out;
      if (i > 65536) throw errno(E.E2BIG);
      out.push(this.str(Number(p), 131072, E.E2BIG)); // MAX_ARG_STRLEN
    }
  }

  readTimespec(ptr) {
    const b = new DataView(this.copyIn(ptr, 16).buffer);
    const sec = Number(b.getBigInt64(0, true)), nsec = Number(b.getBigInt64(8, true));
    if (sec < 0 || nsec < 0 || nsec >= 1e9) throw errno(E.EINVAL);
    return sec * 1000 + nsec / 1e6;
  }

  timespec(ms) {
    return concat(u64le(BigInt(Math.floor(ms / 1000))), u64le(BigInt(Math.floor((ms % 1000) * 1e6))));
  }

  resolve(path, dirfd = AT_FDCWD) {
    if (path === '') throw errno(E.ENOENT);
    let base = this.task ? this.proc.cwd : this.cwd;
    if (!path.startsWith('/') && dirfd !== AT_FDCWD) {
      const d = this.fd(dirfd);
      if (!(d instanceof Directory)) throw errno(E.ENOTDIR);
      base = d.path;
    }
    if (/[^/]{256}/.test(path)) throw errno(E.ENAMETOOLONG);
    const full = path.startsWith('/') ? path : `${base}/${path}`;
    const p = path.includes('..') ? this.dotDots(full) : normalize(full);
    // The one /proc entry programs rely on before /proc exists: BusyBox
    // re-executes itself through it to run applets.
    if (p === '/proc/self/exe' && this.task) return this.proc.exePath;
    if (path.endsWith('/') && this.fs.walk(p).node?.isDir === false) throw errno(E.ENOTDIR);
    return p;
  }

  /** Normalise an absolute path with `..` in it, each the parent of the directory before it once links are followed. */
  dotDots(path) {
    let cur = '';
    for (const part of path.split('/')) {
      if (part === '..') {
        if (!this.fs.get(cur).isDir) throw errno(E.ENOTDIR);
        cur = this.realpath(cur).replace(/\/[^/]*$/, '');
      } else if (part && part !== '.') cur += `/${part}`;
    }
    return cur || '/';
  }

  /** Resolve every symbolic link in an absolute path, as /proc/self/exe shows it. */
  realpath(path, depth = 0) {
    const parts = normalize(path).split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length; i++) {
      const next = `${cur}/${parts[i]}`;
      const st = this.fs.stat(next, false);
      if (st && (st.mode & S_IFMT) === S_IFLNK && depth < 40) {
        const target = this.fs.readlink(next);
        const rest = parts.slice(i + 1).join('/');
        return this.realpath(`${target.startsWith('/') ? target : `${cur}/${target}`}/${rest}`, depth + 1);
      }
      cur = next;
    }
    return cur || '/';
  }

  installFd(proc, fd, d, cloexec) {
    const old = proc.fds.get(fd);
    d.refs++;
    proc.fds.set(fd, { d, cloexec });
    if (old && --old.d.refs === 0) old.d.release(this);
  }

  allocFd(desc, min = 0, cloexec = false) {
    let fd = min;
    while (this.fds.has(fd)) fd++;
    if (fd >= this.proc.maxFds[0]) throw errno(E.EMFILE);
    this.installFd(this.proc, fd, desc, cloexec);
    return fd;
  }

  closeFd(proc, fd) {
    const slot = proc.fds.get(fd);
    if (!slot) return false;
    proc.fds.delete(fd);
    if (slot.d.node?.locks) this.dropLocks(slot.d.node, proc);
    if (--slot.d.refs === 0) slot.d.release(this);
    return true;
  }

  random32() {
    // xorshift32: deterministic, so runs are repeatable.
    let x = this.rng;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    this.rng = x;
    return x;
  }

  randomBytes(n) {
    const b = new Uint8Array(n);
    for (let i = 0; i < n; i++) b[i] = this.random32() & 0xff;
    return b;
  }

  // ---- dispatch ----

  syscall(cpu) {
    const task = this.task;
    const nr = Number(cpu.r[RAX]);
    let ret;
    const args = [0, 1, 2, 3, 4, 5].map((i) => this.arg(i));
    this.blockDeadline = undefined;
    try {
      ret = this.dispatch(nr);
    } catch (e) {
      if (e instanceof Pending) {
        this.pending++;
        const done = () => { this.pending--; this.changed(); };
        e.promise.then(done, done);
      }
      if (e === BLOCK || e instanceof Pending) {
        cpu.rip -= SYSCALL_INSN;
        task.blocked = { events: this.events, deadline: this.blockDeadline };
        this.resched = true;
        return;
      }
      if (e instanceof Errno) ret = -e.code;
      else throw e;
    }
    if (task.cpu === cpu) task.call = null;
    const entry = { pid: task.tid, nr, name: SYSCALL_NAMES[nr] ?? `syscall_${nr}`, args, ret: ret === NORETURN ? 0 : ret };
    if (this.trace) this.trace.push(entry);
    // The last calls of every task, for crash reports.
    this.recent[this.recentNext++ % RECENT] = entry;
    if (ret !== NORETURN && task.cpu === cpu) cpu.r[RAX] = BigInt.asUintN(64, BigInt(ret));
    // Signals the call raised, such as SIGPIPE, are delivered before the next instruction.
    if (this.deliverable(task)) this.resched = true;
  }

  dispatch(nr) {
    switch (nr) {
      case 0: return this.sysRead(this.argInt(0), this.argPtr(1), this.argNum(2));
      case 1: return this.sysWrite(this.argInt(0), this.argPtr(1), this.argNum(2));
      case 2: return this.sysOpen(AT_FDCWD, this.argPtr(0), this.argInt(1), this.argInt(2));
      case 3: return this.sysClose(this.argInt(0));
      case 85: return this.sysOpen(AT_FDCWD, this.argPtr(0), O_CREAT | O_TRUNC | 1 /* O_WRONLY */, this.argInt(1)); // creat
      case 213: if (this.argInt(0) <= 0) throw errno(E.EINVAL); return this.allocFd(new Epoll(0, this), 0, false);
      case 291: if (this.argInt(0) & ~O_CLOEXEC) throw errno(E.EINVAL); return this.allocFd(new Epoll(0, this), 0, (this.argInt(0) & O_CLOEXEC) !== 0);
      case 233: return this.sysEpollCtl(this.argInt(0), this.argInt(1), this.argInt(2), this.argPtr(3));
      case 232: return this.sysEpollWait(this.argInt(0), this.argPtr(1), this.argInt(2), this.argInt(3) < 0 ? undefined : this.argInt(3));
      case 281: return this.sysEpollWait(this.argInt(0), this.argPtr(1), this.argInt(2), this.argInt(3) < 0 ? undefined : this.argInt(3), this.argPtr(4));
      case 441: return this.sysEpollWait(this.argInt(0), this.argPtr(1), this.argInt(2), this.argPtr(3) > 0 ? this.readTimespec(this.argPtr(3)) : undefined, this.argPtr(4));
      case 285: { // fallocate: files have no blocks to reserve, so only the size can change
        const f = this.fd(this.argInt(0)), mode = this.argInt(1), off = this.argNum(2), len = this.argNum(3);
        if (!(f instanceof RegularFile)) throw errno(E.ENODEV);
        if (!f.writable) throw errno(E.EBADF);
        if (off < 0 || len <= 0) throw errno(E.EINVAL);
        if (mode & ~FALLOC_FL_KEEP_SIZE) throw errno(E.EOPNOTSUPP);
        return mode || off + len <= f.node.stat().size ? 0 : this.sysTruncate(f.node, off + len);
      }
      case 284: return this.sysEventfd(this.argU32(0), 0);
      case 290: return this.sysEventfd(this.argU32(0), this.argInt(1));
      case 283: return this.sysTimerfdCreate(this.argInt(0), this.argInt(1));
      case 286: return this.sysTimerfdSettime(this.argInt(0), this.argInt(1), this.argPtr(2), this.argPtr(3));
      case 287: return this.sysTimerfdSettime(this.argInt(0), 0, 0, this.argPtr(1));
      case 282: return this.sysSignalfd(this.argInt(0), this.argPtr(1), 0);
      case 289: return this.sysSignalfd(this.argInt(0), this.argPtr(1), this.argInt(3));
      case 436: return this.sysCloseRange(this.argU32(0), this.argU32(1), this.argInt(2));
      case 4: return this.sysStat(this.str(this.argPtr(0)), this.argPtr(1), true);
      case 5: return this.sysFstat(this.argInt(0), this.argPtr(1));
      case 6: return this.sysStat(this.str(this.argPtr(0)), this.argPtr(1), false);
      case 7: return this.sysPoll(this.argPtr(0), this.argNum(1), this.argInt(2));
      case 8: return this.sysLseek(this.argInt(0), this.argNum(1), this.argInt(2));
      case 9: return this.roomy(() => this.sysMmap(this.argNum(0), this.argNum(1), this.argInt(2), this.argInt(3), this.argInt(4), this.argNum(5)));
      case 10: return this.sysMprotect(this.argNum(0), this.argNum(1), this.argInt(2));
      case 11: return this.sysMunmap(this.argNum(0), this.argNum(1));
      case 12: return this.sysBrk(this.argNum(0));
      case 13: return this.sysSigaction(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argNum(3));
      case 14: return this.sysSigprocmask(this.argInt(0), this.argPtr(1), this.argPtr(2));
      case 15: return this.sysSigreturn();
      case 16: return this.sysIoctl(this.argInt(0), this.argNum(1) >>> 0, this.argPtr(2));
      case 17: return this.sysPread(this.argInt(0), this.argPtr(1), this.argNum(2), this.argNum(3));
      case 18: return this.sysPwrite(this.argInt(0), this.argPtr(1), this.argNum(2), this.argNum(3));
      case 19: return this.sysReadv(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 20: return this.sysWritev(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 21: return this.sysAccess(AT_FDCWD, this.argPtr(0), this.argInt(1));
      case 22: return this.sysPipe(this.argPtr(0), 0);
      case 23: return this.sysSelect(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argPtr(3), this.argPtr(4), false);
      case 24: this.resched = true; return 0;
      case 25: return this.roomy(() => this.sysMremap(this.argNum(0), this.argNum(1), this.argNum(2), this.argInt(3), this.argNum(4)));
      case 26: this.mem.saveShared(this.argNum(0), this.argNum(0) + this.argNum(1)); return 0; // msync
      case 73: return this.sysFlock(this.argInt(0), this.argInt(1));
      case 74: case 75: case 221: case 162: case 277: return 0; // fsync, fdatasync, fadvise64, sync, sync_file_range
      case 76: return this.sysTruncate(this.lookup(this.resolve(this.str(this.argPtr(0)))), this.argNum(1));
      case 77: { const f = this.fd(this.argInt(0)); if (!(f instanceof RegularFile) || !f.writable) throw errno(E.EINVAL); return this.sysTruncate(f.node, this.argNum(1)); }
      case 82: return this.sysRename(AT_FDCWD, this.argPtr(0), AT_FDCWD, this.argPtr(1), 0);
      case 264: return this.sysRename(this.argInt(0), this.argPtr(1), this.argInt(2), this.argPtr(3), 0);
      case 316: return this.sysRename(this.argInt(0), this.argPtr(1), this.argInt(2), this.argPtr(3), this.argInt(4));
      case 83: return this.sysMkdir(AT_FDCWD, this.argPtr(0), this.argInt(1));
      case 258: return this.sysMkdir(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 84: return this.sysUnlink(AT_FDCWD, this.argPtr(0), 0x200);
      case 87: return this.sysUnlink(AT_FDCWD, this.argPtr(0), 0);
      case 263: return this.sysUnlink(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 86: return this.sysLink(AT_FDCWD, this.argPtr(0), AT_FDCWD, this.argPtr(1), 0);
      case 265: return this.sysLink(this.argInt(0), this.argPtr(1), this.argInt(2), this.argPtr(3), this.argInt(4));
      case 88: return this.sysSymlink(this.argPtr(0), AT_FDCWD, this.argPtr(1));
      case 266: return this.sysSymlink(this.argPtr(0), this.argInt(1), this.argPtr(2));
      case 133: return this.sysMknod(AT_FDCWD, this.argPtr(0), this.argInt(1), this.argNum(2));
      case 259: return this.sysMknod(this.argInt(0), this.argPtr(1), this.argInt(2), this.argNum(3));
      case 90: return this.sysChmod(this.pathNode(AT_FDCWD, this.argPtr(0), true), this.argInt(1));
      case 91: return this.sysChmod(this.fdNode(this.argInt(0)), this.argInt(1));
      case 268: return this.sysChmod(this.pathNode(this.argInt(0), this.argPtr(1), true), this.argInt(2));
      case 92: return this.sysChown(this.pathNode(AT_FDCWD, this.argPtr(0), true), this.argInt(1), this.argInt(2));
      case 93: return this.sysChown(this.fdNode(this.argInt(0)), this.argInt(1), this.argInt(2));
      case 94: return this.sysChown(this.pathNode(AT_FDCWD, this.argPtr(0), false), this.argInt(1), this.argInt(2));
      case 260: return this.sysChown(this.pathNode(this.argInt(0), this.argPtr(1), !(this.argInt(4) & AT_SYMLINK_NOFOLLOW), this.argInt(4)), this.argInt(2), this.argInt(3));
      case 280: return this.sysUtimensat(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argInt(3));
      case 132: case 235: return this.sysUtimes(this.argPtr(0), this.argPtr(1), nr === 132);
      case 28: return this.sysMadvise(this.argNum(0), this.argNum(1), this.argInt(2));
      case 27: return this.sysMincore(this.argNum(0), this.argNum(1), this.argPtr(2));
      case 32: return this.sysDup(this.argInt(0));
      case 33: return this.sysDup3(this.argInt(0), this.argInt(1), 0, true);
      case 34: return this.block();
      case 35: return this.sysNanosleep(this.argPtr(0), this.argPtr(1), false);
      case 36: return this.sysGetitimer(this.argInt(0), this.argPtr(1));
      case 37: return this.sysAlarm(this.argNum(0) >>> 0);
      case 38: return this.sysSetitimer(this.argInt(0), this.argPtr(1), this.argPtr(2));
      case 39: return this.proc.pid;
      case 40: return this.sysSendfile(this.argInt(0), this.argInt(1), this.argPtr(2), this.argNum(3));
      case 41: return this.sysSocket(this.argInt(0), this.argInt(1), this.argInt(2));
      case 53: return this.sysSocketpair(this.argInt(0), this.argInt(1), this.argPtr(3));
      case 42: return this.sysConnect(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 43: return this.sysAccept(this.argInt(0), this.argPtr(1), this.argPtr(2), 0);
      case 288: return this.sysAccept(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argInt(3));
      case 44: return this.sysSendto(this.argInt(0), this.argPtr(1), this.argNum(2), this.argInt(3), this.argPtr(4), this.argInt(5));
      case 45: return this.sysRecvfrom(this.argInt(0), this.argPtr(1), this.argNum(2), this.argInt(3), this.argPtr(4), this.argPtr(5));
      case 46: return this.sysSendmsg(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 47: return this.sysRecvmsg(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 299: return this.mmsg(this.argInt(0), this.argPtr(1), this.argInt(2), this.argInt(3), (fd, m, f) => this.sysRecvmsg(fd, m, f));
      case 307: return this.mmsg(this.argInt(0), this.argPtr(1), this.argInt(2), this.argInt(3), (fd, m, f) => this.sysSendmsg(fd, m, f));
      case 48: { const how = this.argInt(1); if (how < 0 || how > 2) throw errno(E.EINVAL); this.socket(this.argInt(0)).shutdown(how); return 0; }
      case 49: return this.sysBind(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 50: return this.sysListen(this.argInt(0));
      case 51: { const so = this.socket(this.argInt(0)); return this.putAddress(so, so.name, this.argPtr(1), this.argPtr(2)); }
      case 52: { const so = this.socket(this.argInt(0)); if (!so.peer) throw errno(E.ENOTCONN); return this.putAddress(so, so.remote ?? so.peer.name, this.argPtr(1), this.argPtr(2)); }
      case 54: return this.sysSetsockopt(this.argInt(0), this.argInt(1), this.argInt(2), this.argPtr(3), this.argInt(4));
      case 55: return this.sysGetsockopt(this.argInt(0), this.argInt(1), this.argInt(2), this.argPtr(3), this.argPtr(4));
      case 56: return this.clone(this.argNum(0), this.argNum(1), this.argPtr(2), this.argPtr(3), this.argNum(4));
      case 57: return this.clone(S.SIGCHLD, 0, 0, 0, 0);
      case 58: return this.clone(CLONE_VM | CLONE_VFORK | S.SIGCHLD, 0, 0, 0, 0);
      case 59: return this.sysExecve(this.argPtr(0), this.argPtr(1), this.argPtr(2));
      case 60: return this.sysExit(this.argInt(0));
      case 231: this.exitProcess(this.proc, (this.argInt(0) & 0xff) << 8); return NORETURN;
      case 61: return this.sysWait4(this.argInt(0), this.argPtr(1), this.argInt(2), this.argPtr(3));
      case 62: return this.sysKill(this.argInt(0), this.argInt(1));
      case 63: return this.sysUname(this.argPtr(0));
      case 72: return this.sysFcntl(this.argInt(0), this.argInt(1), this.argNum(2));
      case 78: return -E.ENOSYS;
      case 79: return this.sysGetcwd(this.argPtr(0), this.argNum(1));
      case 80: return this.sysChdir(this.str(this.argPtr(0)));
      case 81: { const d = this.fd(this.argInt(0)); if (!(d instanceof Directory)) throw errno(E.ENOTDIR); this.proc.cwd = d.path; return 0; }
      case 89: return this.sysReadlink(AT_FDCWD, this.argPtr(0), this.argPtr(1), this.argNum(2));
      case 95: { const old = this.proc.umask; this.proc.umask = this.argInt(0) & 0o777; return old; }
      case 96: return this.sysGettimeofday(this.argPtr(0));
      case 97: return this.sysPrlimit(this.argInt(0), 0, this.argPtr(1));
      case 98: return this.sysGetrusage(this.argInt(0), this.argPtr(1));
      case 99: return this.sysSysinfo(this.argPtr(0));
      case 100: return this.sysTimes(this.argPtr(0));
      case 102: return this.proc.creds.uid[0];
      case 104: return this.proc.creds.gid[0];
      case 107: return this.proc.creds.uid[1];
      case 108: return this.proc.creds.gid[1];
      case 105: this.proc.creds.set('uid', this.argInt(0)); return 0;
      case 106: this.proc.creds.set('gid', this.argInt(0)); return 0;
      case 113: this.proc.creds.setReal('uid', this.argInt(0), this.argInt(1)); return 0;
      case 114: this.proc.creds.setReal('gid', this.argInt(0), this.argInt(1)); return 0;
      case 117: this.proc.creds.setAll('uid', this.argInt(0), this.argInt(1), this.argInt(2)); return 0;
      case 119: this.proc.creds.setAll('gid', this.argInt(0), this.argInt(1), this.argInt(2)); return 0;
      case 118: case 120: {
        const ids = this.proc.creds[nr === 118 ? 'uid' : 'gid'];
        for (let i = 0; i < 3; i++) this.copyOut(this.argPtr(i), u32le(ids[i]));
        return 0;
      }
      case 115: return this.sysGetgroups(this.argInt(0), this.argPtr(1));
      case 116: {
        const size = this.argInt(0);
        if (size < 0 || size > 65536) throw errno(E.EINVAL);
        const dv = new DataView(this.copyIn(this.argPtr(1), size * 4).buffer);
        this.proc.creds.setGroups(Array.from({ length: size }, (_, i) => dv.getUint32(i * 4, true)));
        return 0;
      }
      case 109: return this.sysSetpgid(this.argInt(0), this.argInt(1));
      case 110: return this.proc.parent?.pid ?? INIT_PID;
      case 111: return this.proc.pgid;
      case 112: return this.sysSetsid();
      case 121: return this.procById(this.argInt(0)).pgid;
      case 124: return this.procById(this.argInt(0)).sid;
      case 125: return this.sysCapget(this.argPtr(1));
      case 127: this.copyOut(this.argPtr(0), u64le((this.task.pending | this.proc.pending) & this.task.sigmask)); return 0;
      case 128: return this.sysSigtimedwait(this.argPtr(0), this.argPtr(1), this.argPtr(2));
      case 130: return this.sysSigsuspend(this.argPtr(0));
      case 131: return this.sysSigaltstack(this.argPtr(0), this.argPtr(1));
      case 137: this.statPath(this.str(this.argPtr(0)), true); return this.sysStatfs(this.argPtr(1));
      case 138: this.fd(this.argInt(0)); return this.sysStatfs(this.argPtr(1));
      case 140: return 20 - this.priorityOf(this.argInt(0), this.argInt(1)).nice; // getpriority, as the kernel encodes it
      case 141: this.priorityOf(this.argInt(0), this.argInt(1)).nice = Math.max(-20, Math.min(19, this.argInt(2))); return 0; // kept, though every task has the same turn
      case 144: case 203: return 0;
      case 149: case 150: case 151: case 152: return 0; // mlock and its kin: nothing is ever swapped out
      case 160: return this.sysPrlimit(this.argInt(0), this.argPtr(1), 0);
      case 143: this.copyOut(this.argPtr(1), u32le(0)); return 0;
      case 145: case 146: case 147: return 0;
      case 157: return this.sysPrctl(this.argInt(0), this.argPtr(1));
      case 158: return this.sysArchPrctl(this.argInt(0), this.arg(1));
      case 186: return this.task.tid;
      case 200: return this.sysTgkill(-1, this.argInt(0), this.argInt(1));
      case 201: { const t = Math.floor(this.now() / 1000); const p = this.argPtr(0); if (p > 0) this.copyOut(p, u64le(BigInt(t))); return t; }
      case 202: return this.sysFutex(this.argPtr(0), this.argInt(1), this.argInt(2) >>> 0, this.argPtr(3), this.argPtr(4), this.argInt(5) >>> 0);
      case 204: return this.sysSchedGetaffinity(this.argNum(1), this.argPtr(2));
      case 217: return this.sysGetdents64(this.argInt(0), this.argPtr(1), this.argNum(2));
      case 218: this.task.clearTid = this.argPtr(0); return this.task.tid;
      case 228: return this.sysClockGettime(this.argInt(0), this.argPtr(1));
      case 229: { const p = this.argPtr(1); if (p > 0) this.copyOut(p, concat(u64le(0n), u64le(1n))); return 0; }
      case 230: return this.sysClockNanosleep(this.argInt(0), this.argInt(1), this.argPtr(2), this.argPtr(3));
      case 234: return this.sysTgkill(this.argInt(0), this.argInt(1), this.argInt(2));
      case 247: return this.sysWaitid(this.argInt(0), this.argInt(1), this.argPtr(2), this.argInt(3));
      case 257: return this.sysOpen(this.argInt(0), this.argPtr(1), this.argInt(2), this.argInt(3));
      case 262: return this.sysFstatat(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argInt(3));
      case 267: return this.sysReadlink(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argNum(3));
      case 269: case 439: return this.sysAccess(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 270: return this.sysSelect(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argPtr(3), this.argPtr(4), true, this.argPtr(5));
      case 271: return this.sysPpoll(this.argPtr(0), this.argNum(1), this.argPtr(2), this.argPtr(3));
      case 273: return 0;
      case 292: return this.sysDup3(this.argInt(0), this.argInt(1), this.argInt(2), false);
      case 293: return this.sysPipe(this.argPtr(0), this.argInt(1));
      case 302: return this.sysPrlimit(this.argInt(1), this.argPtr(2), this.argPtr(3));
      case 309: for (let i = 0; i < 2; i++) { const p = this.argPtr(i); if (p > 0) this.copyOut(p, u32le(0)); } return 0;
      case 324: return this.argInt(0) === 0 ? 0x1f : 0; // membarrier: one task runs at a time, so every barrier has been; QUERY lists GLOBAL to REGISTER_PRIVATE_EXPEDITED
      case 319: { // memfd_create: a file in no directory
        const flags = this.argInt(1);
        if (flags & ~7) throw errno(E.EINVAL); // MFD_CLOEXEC, MFD_ALLOW_SEALING, MFD_HUGETLB
        const f = new RegularFile(`/memfd:${this.str(this.argPtr(0), 250)} (deleted)`, new Inode(this.fs, S_IFREG | 0o777), 2 /* O_RDWR */);
        return this.allocFd(f, 0, (flags & 1) !== 0);
      }
      case 318: { const n = Math.min(Number(this.arg(1)), MAX_RANDOM); this.copyOut(this.argPtr(0), this.randomBytes(n)); return n; }
      case 332: case 334: case 434: case 435: case 437: case 452: return -E.ENOSYS; // statx, rseq, pidfd_open, clone3, openat2, fchmodat2: callers fall back
    }
    if (nr >= 5000 && this.proc.hosted) return this.host.dispatch(this, nr);
    if (nr === NR_ADDON && this.proc.parent?.hosted) return this.proc.parent.hosted.addonAsks();
    this.unknown.set(nr, (this.unknown.get(nr) ?? 0) + 1);
    return -E.ENOSYS;
  }
}

// The system calls themselves, by kind, in calls/: each a class whose methods are Kernel's too.
for (const { prototype } of [ProcessCalls, FileCalls, EventCalls, SocketCalls, MemoryCalls, InfoCalls]) {
  const { constructor, ...methods } = Object.getOwnPropertyDescriptors(prototype);
  Object.defineProperties(Kernel.prototype, methods);
}
