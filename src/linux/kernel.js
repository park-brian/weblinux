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
// Unknown system calls return ENOSYS and are counted by name, which tells the
// bulk run tool what to implement next.

import { procRoot } from './procfs.js';
import { Creds } from './creds.js';
import { Epoll, EventFd, TimerFd, SignalFd, wakeAt } from './events.js';
import { DnsServer, RESOLVER, RESOLV_CONF } from './dns.js';
import { Socket, Ports, NOWHERE, connectOut, connectPair, encodeAddress, decodeAddress, isLocal, sourceFor, isSocketNode, S_IFSOCK, QUEUE_BYTES, AF_UNIX, AF_INET, AF_INET6, SOCK_STREAM, SOCK_DGRAM, SOCK_SEQPACKET } from './sockets.js';
import { SharedPages, fileShared } from '../shared.js';
import { Memory, PROT_READ, PROT_WRITE, PROT_EXEC, PAGE_SIZE, Fault } from '../memory.js';
import { CPU, RAX, RDI, RSI, RDX, RSP } from '../x86/cpu.js';
import * as E from './errno.js';
import {
  BLOCK, Pending, Errno, errno, OpenFile, RegularFile, Directory, Device, DEVICES, Source, Sink, Pipe, PipeEnd,
  S_IFMT, S_IFDIR, S_IFREG, S_IFCHR, S_IFLNK, O_ACCMODE, O_NONBLOCK, POLLIN, POLLOUT, POLLERR, POLLHUP, POLLNVAL,
} from './files.js';
import * as S from './signals.js';
import { loadProgram } from './loader.js';
import { Vfs, Inode, normalize } from './vfs.js';
import { Tty, TtyFile } from './tty.js';
import { crashReport } from './diagnostics.js';
import { writeRecord, readRecord, recordOffset } from '../x86/record.js';
import { Translator } from '../translate.js';
import { endsBlock } from '../x86/lift.js';

export { Errno } from './files.js';
export const { SIGNAL_NAMES } = S;

const R10 = 10, R8 = 8, R9 = 9;
const M64 = 0xffffffffffffffffn;
const AT_FDCWD = -100, AT_SYMLINK_NOFOLLOW = 0x100, AT_EMPTY_PATH = 0x1000;
const O_CREAT = 0o100, O_EXCL = 0o200, O_TRUNC = 0o1000, O_APPEND = 0o2000, O_DIRECTORY = 0o200000, O_CLOEXEC = 0o2000000;
const MAP_SHARED = 1, MAP_FIXED = 0x10, MAP_ANONYMOUS = 0x20, MAP_FIXED_NOREPLACE = 0x100000;
const CLONE_VM = 0x100, CLONE_FS = 0x200, CLONE_FILES = 0x400, CLONE_SIGHAND = 0x800, CLONE_VFORK = 0x4000,
  CLONE_PARENT = 0x8000, CLONE_THREAD = 0x10000, CLONE_SETTLS = 0x80000, CLONE_PARENT_SETTID = 0x100000,
  CLONE_CHILD_CLEARTID = 0x200000, CLONE_CHILD_SETTID = 0x1000000;
const WNOHANG = 1, WUNTRACED = 2, WEXITED = 4, WCONTINUED = 8, WNOWAIT = 0x1000000;
const SYSCALL_INSN = 2;
const NORETURN = Symbol('noreturn');
const RECENT = 64; // system calls kept for crash reports
const NO_ROOM = Symbol('no room'); // ENOMEM for want of address space: see roomy()
const INIT_PID = 1;
const FALLOC_FL_KEEP_SIZE = 1;

export const SYSCALL_NAMES = {
  0: 'read', 1: 'write', 2: 'open', 3: 'close', 4: 'stat', 5: 'fstat', 6: 'lstat', 7: 'poll', 8: 'lseek', 9: 'mmap',
  10: 'mprotect', 11: 'munmap', 12: 'brk', 13: 'rt_sigaction', 14: 'rt_sigprocmask', 15: 'rt_sigreturn', 16: 'ioctl',
  17: 'pread64', 18: 'pwrite64', 19: 'readv', 20: 'writev', 21: 'access', 22: 'pipe', 23: 'select', 24: 'sched_yield',
  25: 'mremap', 26: 'msync', 27: 'mincore', 28: 'madvise', 32: 'dup', 33: 'dup2', 34: 'pause', 35: 'nanosleep',
  36: 'getitimer', 37: 'alarm', 38: 'setitimer', 39: 'getpid', 40: 'sendfile', 41: 'socket', 42: 'connect', 43: 'accept', 44: 'sendto',
  45: 'recvfrom', 46: 'sendmsg', 47: 'recvmsg', 48: 'shutdown', 49: 'bind', 50: 'listen', 51: 'getsockname',
  52: 'getpeername', 53: 'socketpair', 54: 'setsockopt', 55: 'getsockopt', 56: 'clone',
  57: 'fork', 58: 'vfork', 59: 'execve', 60: 'exit', 61: 'wait4', 62: 'kill', 63: 'uname', 72: 'fcntl', 73: 'flock',
  74: 'fsync', 75: 'fdatasync', 77: 'ftruncate', 78: 'getdents', 79: 'getcwd', 80: 'chdir', 81: 'fchdir', 82: 'rename',
  83: 'mkdir', 84: 'rmdir', 85: 'creat', 86: 'link', 87: 'unlink', 88: 'symlink', 89: 'readlink', 90: 'chmod', 91: 'fchmod',
  92: 'chown', 93: 'fchown', 94: 'lchown', 95: 'umask', 96: 'gettimeofday', 97: 'getrlimit', 98: 'getrusage',
  99: 'sysinfo', 100: 'times', 102: 'getuid', 104: 'getgid', 105: 'setuid', 106: 'setgid', 107: 'geteuid', 108: 'getegid',
  109: 'setpgid', 110: 'getppid', 111: 'getpgrp', 112: 'setsid', 113: 'setreuid', 114: 'setregid', 115: 'getgroups',
  116: 'setgroups', 117: 'setresuid', 118: 'getresuid', 119: 'setresgid', 120: 'getresgid', 121: 'getpgid', 124: 'getsid',
  125: 'capget', 127: 'rt_sigpending', 128: 'rt_sigtimedwait', 129: 'rt_sigqueueinfo', 130: 'rt_sigsuspend',
  131: 'sigaltstack', 137: 'statfs', 138: 'fstatfs', 140: 'getpriority', 141: 'setpriority', 143: 'sched_getparam',
  144: 'sched_setscheduler', 145: 'sched_getscheduler', 146: 'sched_get_priority_max', 147: 'sched_get_priority_min',
  157: 'prctl', 158: 'arch_prctl', 160: 'setrlimit', 186: 'gettid', 200: 'tkill', 201: 'time', 202: 'futex',
  203: 'sched_setaffinity', 204: 'sched_getaffinity', 213: 'epoll_create', 217: 'getdents64', 218: 'set_tid_address', 221: 'fadvise64',
  228: 'clock_gettime', 229: 'clock_getres', 230: 'clock_nanosleep', 231: 'exit_group', 232: 'epoll_wait', 233: 'epoll_ctl', 234: 'tgkill', 247: 'waitid',
  257: 'openat', 262: 'newfstatat', 267: 'readlinkat', 269: 'faccessat', 270: 'pselect6', 271: 'ppoll',
  273: 'set_robust_list', 277: 'sync_file_range', 281: 'epoll_pwait', 282: 'signalfd', 283: 'timerfd_create', 284: 'eventfd', 285: 'fallocate',
  286: 'timerfd_settime', 287: 'timerfd_gettime', 288: 'accept4', 289: 'signalfd4', 290: 'eventfd2', 291: 'epoll_create1', 292: 'dup3', 293: 'pipe2', 299: 'recvmmsg', 302: 'prlimit64', 307: 'sendmmsg', 309: 'getcpu', 318: 'getrandom', 319: 'memfd_create', 324: 'membarrier', 332: 'statx',
  334: 'rseq', 434: 'pidfd_open', 435: 'clone3', 436: 'close_range', 437: 'openat2', 439: 'faccessat2', 441: 'epoll_pwait2',
};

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
  }
}

/** The earlier of two deadlines, either of which may be undefined. */
const earliest = (a, b) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));

export class Kernel {
  /**
   * @param {object} opts
   * @param {object} opts.fs a Vfs, or a read-only filesystem (see memfs.js) to show under a writable one
   * @param {Uint8Array|Source} [opts.stdin] all of standard input, or a Source the host pushes to over time
   * @param {(fd: number, bytes: Uint8Array) => void} opts.output called for writes to the host's fd 1 and 2
   * @param {string} [opts.cwd]
   * @param {boolean} [opts.trace] record every system call
   * @param {() => number} [opts.now] wall clock in ms
   * @param {number} [opts.seed] for getrandom and AT_RANDOM
   * @param {(opts: {low?: boolean, exe?: string, whole?: boolean}) => Memory} [opts.createMemory]
   * @param {boolean|Translator} [opts.translate] run hot blocks as WebAssembly (with a WebAssembly memory back end)
   * @param {boolean} [opts.recordRoundTrip] pass every task's state through its CPU record in the runtime area around each slice (a check of x86/record.js)
   * @param {(name: string, type: 'A'|'AAAA') => string[]|null|Promise<string[]|null>} [opts.resolve] name resolution for the guest (dns.js);
   *   without it, only /etc/hosts and the lower filesystem's resolver configuration apply
   * @param {(address: {family: number, ip: string, port: number}, events: {data(b: Uint8Array): void, end(): void, close(): void}) =>
   *   Promise<{write(b: Uint8Array): void, end(): void, close(): void}>} [opts.connect] TCP connections that leave the guest
   *   (sockets.js, connectOut): resolves to the connection once it is made, or rejects with an errno; without it they fail with ENETUNREACH
   */
  constructor({ fs, stdin = new Uint8Array(0), output = () => {}, cwd = '/', trace = false, now = () => Date.now(), seed = 1, createMemory = () => new Memory(), recordRoundTrip = false, translate = false, resolve = null, connect = null }) {
    this.recordRoundTrip = recordRoundTrip;
    this.translator = translate === true ? new Translator() : translate || null;
    this.wallClock = now;
    this.skew = 0;
    // Every change to files stays in memory, over whatever filesystem the host gave.
    this.fs = fs instanceof Vfs ? fs : new Vfs(fs, { now: () => this.now() });
    this.fs.root.dir().set('proc', procRoot(this)); // over any /proc of the lower filesystem
    // shm_open and sem_open (POSIX shared memory and semaphores) make files in /dev/shm.
    for (const [path, mode] of [['/dev', 0o755], ['/dev/shm', 0o1777]]) if (!this.fs.walk(path, false).node) this.fs.mkdir(path, mode);
    this.cwd = cwd;
    this.rng = seed >>> 0 || 1;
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
  get mem() { return this.task.proc.mem; }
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
    const tty = new Tty(this, output, this.ttys.length);
    this.ttys.push(tty);
    return tty;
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
    // Point of no return: other threads end, the old memory goes.
    for (const t of proc.tasks) if (t !== task) this.endTask(t);
    this.dropMemory(proc.mem);
    proc.mem = mem;
    task.cpu = cpu;
    proc.brkStart = proc.brk = image.brk;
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
        if (this.deliverable(task)) this.deliverSignal(task);
        if (task.dead || task.proc.stopped) continue;
        if (task.blocked) {
          const b = task.blocked;
          if (b.events === this.events && !(b.deadline <= this.now())) continue;
          task.blocked = null;
        }
        ran = true;
        this.runSlice(task, slice);
        if (this.insns >= maxInstructions) return { timedOut: true, deadlock: false };
        if (yieldAt !== Infinity && performance.now() >= yieldAt) return { timedOut: false, deadlock: false, yielded: true };
      }
      if (!ran && this.events === events) {
        const next = this.nextDeadline();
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
      if (!(act.flags & S.SA_RESTART) || S.NEVER_RESTART.has(nr) || task.call?.savedMask !== undefined) {
        cpu.r[RAX] = BigInt.asUintN(64, BigInt(-E.EINTR));
        cpu.rip += SYSCALL_INSN;
        const rem = task.call?.rem;
        if (rem) { try { task.proc.mem.writeBytes(rem, this.timespec(Math.max(0, task.call.deadline - this.now()))); } catch { /* unwritable: ignore */ } }
      }
      task.call = null;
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
    const p = normalize(path.startsWith('/') ? path : `${base}/${path}`);
    // The one /proc entry programs rely on before /proc exists: BusyBox
    // re-executes itself through it to run applets.
    if (p === '/proc/self/exe' && this.task) return this.proc.exePath;
    return p;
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
    if (fd >= 1024) throw errno(E.EMFILE);
    this.installFd(this.proc, fd, desc, cloexec);
    return fd;
  }

  closeFd(proc, fd) {
    const slot = proc.fds.get(fd);
    if (!slot) return false;
    proc.fds.delete(fd);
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
      case 74: case 75: case 73: case 221: case 162: case 277: return 0; // fsync, fdatasync, flock, fadvise64, sync, sync_file_range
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
      case 97: return this.sysPrlimit(this.argInt(0), null, this.argPtr(1));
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
      case 140: return 20; // getpriority: nice 0, as the kernel encodes it
      case 141: case 144: case 160: case 203: return 0;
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
      case 318: { const n = this.argNum(1); this.copyOut(this.argPtr(0), this.randomBytes(n)); return n; }
      case 332: case 334: case 434: case 435: case 437: case 452: return -E.ENOSYS; // statx, rseq, pidfd_open, clone3, openat2, fchmodat2: callers fall back
    }
    this.unknown.set(nr, (this.unknown.get(nr) ?? 0) + 1);
    return -E.ENOSYS;
  }

  // ---- process calls ----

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

  // ---- files ----

  fd(n) {
    const slot = this.fds.get(n);
    if (!slot) throw errno(E.EBADF);
    return slot.d;
  }

  /** The inode at a path, after the kernel's own devices. */
  lookup(path, follow = true) {
    return this.fs.get(path, follow);
  }

  statPath(path, follow) {
    const p = this.resolve(path);
    const dev = devName(p);
    if (dev) return { mode: S_IFCHR | 0o666, size: 0, rdev: DEVICES[dev], ino: DEVICES[dev] };
    return this.lookup(p, follow).stat();
  }

  sysOpen(dirfd, pathPtr, flags, mode) {
    const path = this.resolve(this.str(pathPtr), dirfd);
    const cloexec = (flags & O_CLOEXEC) !== 0;
    const fl = flags & ~(O_CLOEXEC | O_CREAT | O_EXCL | O_TRUNC);
    const dev = devName(path);
    if (dev) return this.allocFd(new Device(dev, fl, this), 0, cloexec);
    const self = /^\/(?:proc\/(?:self|thread-self)\/fd|dev\/fd)\/(\d+)$/.exec(path.replace(`/proc/${this.proc.pid}/`, '/proc/self/'))
      ?? (path === '/dev/stdin' ? [0, '0'] : path === '/dev/stdout' ? [0, '1'] : path === '/dev/stderr' ? [0, '2'] : null);
    if (self) return this.allocFd(this.fd(Number(self[1])), 0, cloexec);
    if (path === '/dev/tty') {
      if (!this.proc.tty) throw errno(E.ENXIO);
      return this.allocFd(new TtyFile(this.proc.tty, fl), 0, cloexec);
    }
    const pts = /^\/dev\/pts\/(\d+)$/.exec(path);
    if (pts && this.ttys?.[Number(pts[1])]) {
      const tty = this.ttys[Number(pts[1])];
      // A session leader without a terminal acquires the one it opens.
      if (!(flags & 0o400 /* O_NOCTTY */) && this.proc.sid === this.proc.pid && !this.proc.tty && !tty.sid) { tty.sid = this.proc.sid; tty.fg = this.proc.pgid; this.proc.tty = tty; }
      return this.allocFd(new TtyFile(tty, fl), 0, cloexec);
    }
    const r = this.fs.walk(path, !(flags & O_EXCL && flags & O_CREAT) && !(flags & 0o400000 /* O_NOFOLLOW */));
    let node = r.node;
    if (node && flags & O_CREAT && flags & O_EXCL) throw errno(E.EEXIST);
    if (!node) {
      if (!(flags & O_CREAT)) throw errno(E.ENOENT);
      if (!r.parent) throw errno(E.ENOENT);
      node = this.fs.create(path, mode & ~this.proc.umask);
    } else if (node.isLink) throw errno(E.ELOOP);
    const acc = flags & O_ACCMODE;
    if (node.isDir) {
      if (acc !== 0 || flags & O_CREAT) throw errno(E.EISDIR);
      return this.allocFd(new Directory(path, node, fl), 0, cloexec);
    }
    if (flags & O_DIRECTORY) throw errno(E.ENOTDIR);
    if (!node.isFile) throw errno(E.ENXIO); // fifos and device nodes from the image: not yet
    if (flags & O_TRUNC && acc !== 0) node.truncate(0);
    return this.allocFd(new RegularFile(path, node, fl), 0, cloexec);
  }

  sysClose(fd) {
    if (!this.closeFd(this.proc, fd)) throw errno(E.EBADF);
    return 0;
  }

  /** close_range: close, or with CLOSE_RANGE_CLOEXEC mark close-on-exec, every descriptor in [first, last]; CLOSE_RANGE_UNSHARE first gives the process its own table. */
  sysCloseRange(first, last, flags) {
    const UNSHARE = 2, CLOEXEC = 4;
    if (flags & ~(UNSHARE | CLOEXEC) || first > last) throw errno(E.EINVAL);
    const proc = this.proc;
    if (flags & UNSHARE) {
      const fds = proc.fds;
      proc.fds = new Map();
      for (const [fd, slot] of fds) this.installFd(proc, fd, slot.d, slot.cloexec);
    }
    for (const [fd, slot] of [...proc.fds]) {
      if (fd < first || fd > last) continue;
      if (flags & CLOEXEC) slot.cloexec = true;
      else this.closeFd(proc, fd);
    }
    return 0;
  }

  sysRead(fd, buf, len) {
    const f = this.fd(fd);
    if (len < 0) throw errno(E.EINVAL);
    if (!f.readable) throw errno(E.EBADF);
    if (len && !this.mem.canAccess(buf, Math.min(len, PAGE_SIZE), PROT_WRITE)) throw errno(E.EFAULT);
    const data = f.read(this, len);
    if (data.length) this.copyOut(buf, data);
    return data.length;
  }

  sysPread(fd, buf, len, off) {
    const f = this.fd(fd);
    if (!(f instanceof RegularFile)) throw errno(f instanceof Directory ? E.EISDIR : E.ESPIPE);
    if (off < 0 || len < 0) throw errno(E.EINVAL);
    if (!f.readable) throw errno(E.EBADF);
    const data = f.pread(len, off);
    if (data.length) this.copyOut(buf, data);
    return data.length;
  }

  sysPwrite(fd, buf, len, off) {
    const f = this.fd(fd);
    if (!(f instanceof RegularFile)) throw errno(E.ESPIPE);
    if (off < 0 || len < 0) throw errno(E.EINVAL);
    if (!f.writable) throw errno(E.EBADF);
    return f.pwrite(this.copyIn(buf, len), off);
  }

  sysWrite(fd, buf, len) {
    const f = this.fd(fd);
    if (!f.writable) throw errno(E.EBADF);
    if (len < 0) throw errno(E.EINVAL);
    return f.write(this, this.copyIn(buf, len));
  }

  iovecs(iov, cnt) {
    if (cnt < 0 || cnt > 1024) throw errno(E.EINVAL);
    const out = [];
    for (let i = 0; i < cnt; i++) {
      const dv = new DataView(this.copyIn(iov + i * 16, 16).buffer);
      out.push([Number(dv.getBigUint64(0, true)), Number(dv.getBigUint64(8, true))]);
    }
    return out;
  }

  sysReadv(fd, iov, cnt) {
    const vecs = this.iovecs(iov, cnt);
    const f = this.fd(fd);
    if (!f.readable) throw errno(E.EBADF);
    const data = f.read(this, vecs.reduce((s, [, l]) => s + l, 0));
    let o = 0;
    for (const [base, len] of vecs) {
      if (o >= data.length) break;
      const n = Math.min(len, data.length - o);
      this.copyOut(base, data.subarray(o, o + n));
      o += n;
    }
    return data.length;
  }

  sysWritev(fd, iov, cnt) {
    const f = this.fd(fd);
    if (!f.writable) throw errno(E.EBADF);
    const parts = this.iovecs(iov, cnt).map(([b, l]) => (l ? this.copyIn(b, l) : new Uint8Array(0)));
    return f.write(this, concat(...parts));
  }

  sysSendfile(outFd, inFd, offPtr, count) {
    const out = this.fd(outFd), inp = this.fd(inFd);
    if (!out.writable || !inp.readable) throw errno(E.EBADF);
    let data;
    if (offPtr > 0) {
      if (!(inp instanceof RegularFile)) throw errno(E.ESPIPE);
      const off = Number(this.readU64(offPtr));
      data = inp.pread(Math.min(count, 1 << 20), off);
      this.copyOut(offPtr, u64le(BigInt(off + data.length)));
    } else data = inp.read(this, Math.min(count, 1 << 20));
    return data.length ? out.write(this, data) : 0;
  }

  sysLseek(fd, off, whence) {
    return this.fd(fd).seek(off, whence);
  }

  statBytes(st) {
    const b = new Uint8Array(144);
    const dv = new DataView(b.buffer);
    dv.setBigUint64(0, BigInt(st.dev ?? 1), true);
    dv.setBigUint64(8, BigInt(st.ino ?? 1), true);
    dv.setBigUint64(16, BigInt(st.nlink ?? 1), true);
    dv.setUint32(24, st.mode, true);
    dv.setUint32(28, st.uid ?? 0, true);
    dv.setUint32(32, st.gid ?? 0, true);
    dv.setBigUint64(40, BigInt(st.rdev ?? 0), true);
    dv.setBigInt64(48, BigInt(st.size ?? 0), true);
    dv.setBigInt64(56, 4096n, true);
    dv.setBigInt64(64, BigInt(Math.ceil((st.size ?? 0) / 512)), true);
    const t = (o, ms) => { dv.setBigInt64(o, BigInt(Math.floor((ms ?? 0) / 1000)), true); dv.setBigInt64(o + 8, BigInt(Math.floor(((ms ?? 0) % 1000) * 1e6)), true); };
    t(72, st.atimeMs); t(88, st.mtimeMs); t(104, st.ctimeMs);
    return b;
  }

  sysFstat(fd, buf) {
    this.copyOut(buf, this.statBytes(this.fd(fd).stat()));
    return 0;
  }

  sysStat(path, buf, follow) {
    this.copyOut(buf, this.statBytes(this.statPath(path, follow)));
    return 0;
  }

  sysFstatat(dirfd, pathPtr, buf, flags) {
    const path = this.str(pathPtr);
    if (path === '' && flags & AT_EMPTY_PATH) {
      if (dirfd === AT_FDCWD) return this.sysStat(this.proc.cwd, buf, true);
      return this.sysFstat(dirfd, buf);
    }
    return this.sysStat(this.resolve(path, dirfd), buf, !(flags & AT_SYMLINK_NOFOLLOW));
  }

  sysStatfs(buf) {
    const b = new Uint8Array(120);
    const dv = new DataView(b.buffer);
    dv.setBigUint64(0, 0xef53n, true);       // f_type: ext4
    dv.setBigUint64(8, 4096n, true);         // f_bsize
    dv.setBigUint64(16, 1n << 20n, true);    // f_blocks: 4 GB
    dv.setBigUint64(24, 1n << 19n, true);    // f_bfree
    dv.setBigUint64(32, 1n << 19n, true);    // f_bavail
    dv.setBigUint64(40, 1n << 18n, true);    // f_files
    dv.setBigUint64(48, 1n << 17n, true);    // f_ffree
    dv.setBigUint64(64, 255n, true);         // f_namelen
    dv.setBigUint64(72, 4096n, true);        // f_frsize
    this.copyOut(buf, b);
    return 0;
  }

  sysAccess(dirfd, pathPtr, mode) {
    const p = this.resolve(this.str(pathPtr), dirfd);
    if (devName(p)) return 0;
    const st = this.lookup(p).stat();
    // Everyone is root: only execute permission can be refused.
    if (mode & 1 && (st.mode & S_IFMT) !== S_IFDIR && !(st.mode & 0o111)) throw errno(E.EACCES);
    return 0;
  }

  sysReadlink(dirfd, pathPtr, buf, len) {
    const path = this.str(pathPtr);
    if (len <= 0) throw errno(E.EINVAL);
    let target;
    if (path === '/proc/self/exe') target = this.proc.exePath;
    else {
      const node = this.lookup(this.resolve(path, dirfd), false);
      if (!node.isLink) throw errno(E.EINVAL);
      target = node.target;
    }
    const bytes = encoder.encode(target).subarray(0, len);
    this.copyOut(buf, bytes);
    return bytes.length;
  }

  /** What /proc/<pid>/fd/<n> links to for open description `f`. */
  fdTarget(f) {
    if (f.anon) return `anon_inode:${f.anon}`;
    if (f instanceof Socket) return `socket:[${f.ino}]`;
    return f.path ?? (f instanceof PipeEnd ? `pipe:[${f.pipe.ino}]` : f instanceof Device ? `/dev/${f.name}` : '/dev/pts/0');
  }

  sysGetdents64(fd, buf, len) {
    const f = this.fd(fd);
    if (!(f instanceof Directory)) throw errno(E.ENOTDIR);
    if (!f.entries) f.entries = [{ name: '.', type: 4, ino: f.node.ino }, { name: '..', type: 4 }, ...this.fs.list(f.node)];
    const out = [];
    let used = 0;
    while (f.pos < f.entries.length) {
      const e = f.entries[f.pos];
      const name = encoder.encode(e.name);
      const reclen = (19 + name.length + 1 + 7) & ~7;
      if (used + reclen > len) { if (!used) throw errno(E.EINVAL); break; }
      const rec = new Uint8Array(reclen);
      const dv = new DataView(rec.buffer);
      dv.setBigUint64(0, BigInt(e.ino ?? f.pos + 1), true);
      dv.setBigInt64(8, BigInt(f.pos + 1), true);
      dv.setUint16(16, reclen, true);
      rec[18] = e.type ?? 0;
      rec.set(name, 19);
      out.push(rec);
      used += reclen;
      f.pos++;
    }
    if (used) this.copyOut(buf, concat(...out));
    return used;
  }

  /** The inode a path names, relative to a directory descriptor; an empty path names the descriptor itself with AT_EMPTY_PATH. */
  pathNode(dirfd, pathPtr, follow, flags = 0) {
    const path = pathPtr > 0 ? this.str(pathPtr) : '';
    if (path === '' && (flags & AT_EMPTY_PATH || pathPtr <= 0)) return dirfd === AT_FDCWD ? this.lookup(this.proc.cwd) : this.fdNode(dirfd);
    return this.lookup(this.resolve(path, dirfd), follow);
  }

  fdNode(fd) {
    const f = this.fd(fd);
    if (!f.node) throw errno(E.EINVAL);
    return f.node;
  }

  sysTruncate(node, len) {
    if (len < 0) throw errno(E.EINVAL);
    if (node.isDir) throw errno(E.EISDIR);
    if (!node.isFile) throw errno(E.EINVAL);
    node.truncate(len);
    return 0;
  }

  sysMkdir(dirfd, pathPtr, mode) {
    this.fs.mkdir(this.resolve(this.str(pathPtr), dirfd), mode & ~this.proc.umask & 0o7777);
    return 0;
  }

  sysMknod(dirfd, pathPtr, mode, dev) {
    const type = mode & S_IFMT;
    if (type && type !== S_IFREG && type !== 0o010000) throw errno(E.EPERM); // regular files and fifos only
    this.fs.mknod(this.resolve(this.str(pathPtr), dirfd), (type || S_IFREG) | (mode & ~this.proc.umask & 0o7777), 0);
    return 0;
  }

  sysUnlink(dirfd, pathPtr, flags) {
    const AT_REMOVEDIR = 0x200;
    const path = this.resolve(this.str(pathPtr), dirfd);
    if (flags & AT_REMOVEDIR) this.fs.rmdir(path);
    else this.fs.unlink(path);
    return 0;
  }

  sysRename(olddir, oldPtr, newdir, newPtr, flags) {
    const RENAME_NOREPLACE = 1, RENAME_EXCHANGE = 2;
    if (flags & ~RENAME_NOREPLACE) throw errno(flags & RENAME_EXCHANGE ? E.EINVAL : E.EINVAL);
    const from = this.resolve(this.str(oldPtr), olddir), to = this.resolve(this.str(newPtr), newdir);
    if (flags & RENAME_NOREPLACE && this.fs.walk(to, false).node) throw errno(E.EEXIST);
    this.fs.rename(from, to);
    return 0;
  }

  sysLink(olddir, oldPtr, newdir, newPtr, flags) {
    const AT_SYMLINK_FOLLOW = 0x400;
    const from = this.resolve(this.str(oldPtr), olddir);
    this.fs.link(flags & AT_SYMLINK_FOLLOW ? this.realpath(from) : from, this.resolve(this.str(newPtr), newdir));
    return 0;
  }

  sysSymlink(targetPtr, dirfd, pathPtr) {
    const target = this.str(targetPtr);
    if (!target) throw errno(E.ENOENT);
    this.fs.symlink(target, this.resolve(this.str(pathPtr), dirfd));
    return 0;
  }

  sysChmod(node, mode) {
    node.mode = (node.mode & S_IFMT) | (mode & 0o7777);
    node.ctimeMs = this.now();
    return 0;
  }

  sysChown(node, uid, gid) {
    if (uid !== -1) node.uid = uid >>> 0;
    if (gid !== -1) node.gid = gid >>> 0;
    node.ctimeMs = this.now();
    return 0;
  }

  sysUtimensat(dirfd, pathPtr, timesPtr, flags) {
    const UTIME_NOW = (1 << 30) - 1, UTIME_OMIT = (1 << 30) - 2;
    const node = this.pathNode(dirfd, pathPtr, !(flags & AT_SYMLINK_NOFOLLOW), pathPtr > 0 ? flags : AT_EMPTY_PATH);
    const now = this.now();
    let at = now, mt = now;
    if (timesPtr > 0) {
      const dv = new DataView(this.copyIn(timesPtr, 32).buffer);
      const t = (o) => { const ns = Number(dv.getBigInt64(o + 8, true)); return ns === UTIME_NOW ? now : ns === UTIME_OMIT ? null : Number(dv.getBigInt64(o, true)) * 1000 + ns / 1e6; };
      at = t(0); mt = t(16);
    }
    if (at !== null) node.atimeMs = at;
    if (mt !== null) node.mtimeMs = mt;
    node.ctimeMs = now;
    return 0;
  }

  sysUtimes(pathPtr, timesPtr, utime) {
    const node = this.pathNode(AT_FDCWD, pathPtr, true);
    const now = this.now();
    let at = now, mt = now;
    if (timesPtr > 0) {
      const dv = new DataView(this.copyIn(timesPtr, utime ? 16 : 32).buffer);
      if (utime) { at = Number(dv.getBigInt64(0, true)) * 1000; mt = Number(dv.getBigInt64(8, true)) * 1000; }
      else { at = Number(dv.getBigInt64(0, true)) * 1000 + Number(dv.getBigInt64(8, true)) / 1000; mt = Number(dv.getBigInt64(16, true)) * 1000 + Number(dv.getBigInt64(24, true)) / 1000; }
    }
    node.atimeMs = at; node.mtimeMs = mt; node.ctimeMs = now;
    return 0;
  }

  sysDup(fd) {
    return this.allocFd(this.fd(fd));
  }

  sysDup3(fd, to, flags, dup2) {
    const f = this.fd(fd);
    if (fd === to) { if (dup2) return to; throw errno(E.EINVAL); }
    if (to < 0 || to >= 1024 || flags & ~O_CLOEXEC) throw errno(E.EBADF);
    this.installFd(this.proc, to, f, (flags & O_CLOEXEC) !== 0);
    return to;
  }

  sysPipe(ptr, flags) {
    if (flags & ~(O_CLOEXEC | O_NONBLOCK | 0o40000)) throw errno(E.EINVAL);
    const pipe = new Pipe(this.nextIno++);
    const cloexec = (flags & O_CLOEXEC) !== 0;
    const r = this.allocFd(new PipeEnd(pipe, false, flags & O_NONBLOCK), 0, cloexec);
    const w = this.allocFd(new PipeEnd(pipe, true, flags & O_NONBLOCK), 0, cloexec);
    try {
      this.copyOut(ptr, concat(u32le(r), u32le(w)));
    } catch (e) {
      this.closeFd(this.proc, r); this.closeFd(this.proc, w);
      throw e;
    }
    return 0;
  }

  sysFcntl(fd, cmd, arg) {
    const f = this.fd(fd);
    const slot = this.fds.get(fd);
    switch (cmd) {
      case 0: case 1030: return this.allocFd(f, arg, cmd === 1030); // F_DUPFD, F_DUPFD_CLOEXEC
      case 1: return slot.cloexec ? 1 : 0;
      case 2: slot.cloexec = (arg & 1) !== 0; return 0;
      case 3: return f.flags;
      case 4: { const CHANGEABLE = O_APPEND | O_NONBLOCK; f.flags = (f.flags & ~CHANGEABLE) | (arg & CHANGEABLE); return 0; }
      case 5: case 6: case 7: return 0; // locks always succeed
      case 1031: return 65536; // F_GETPIPE_SZ
      default: throw errno(E.EINVAL);
    }
  }

  sysIoctl(fd, req, arg) {
    const f = this.fd(fd);
    const FIONREAD = 0x541b, FIONBIO = 0x5421, FIOCLEX = 0x5451, FIONCLEX = 0x5450;
    switch (req) {
      case FIONBIO: { const on = new DataView(this.copyIn(arg, 4).buffer).getInt32(0, true); f.flags = on ? f.flags | O_NONBLOCK : f.flags & ~O_NONBLOCK; return 0; }
      case FIOCLEX: case FIONCLEX: this.fds.get(fd).cloexec = req === FIOCLEX; return 0;
    }
    if (f.ioctl) return f.ioctl(this, req, arg);
    if (req === FIONREAD && (f instanceof PipeEnd || f instanceof RegularFile)) {
      this.copyOut(arg, u32le(f instanceof PipeEnd ? f.pipe.size : Math.max(0, f.node.size - f.pos)));
      return 0;
    }
    throw errno(E.ENOTTY);
  }

  // ---- event descriptors (events.js) ----

  sysEpollCtl(epfd, op, fd, evPtr) {
    const ep = this.fd(epfd);
    if (!(ep instanceof Epoll)) throw errno(E.EINVAL);
    const d = this.fd(fd);
    let events = 0, data = 0n;
    if (op !== 2 /* EPOLL_CTL_DEL */) {
      const dv = new DataView(this.copyIn(evPtr, 12).buffer);
      events = dv.getUint32(0, true);
      data = dv.getBigUint64(4, true);
    }
    ep.ctl(op, fd, d, events, data);
    this.changed();
    return 0;
  }

  /** epoll_wait, epoll_pwait and epoll_pwait2: `timeout` in ms, undefined to wait for ever. */
  sysEpollWait(epfd, evPtr, max, timeout, maskPtr = 0) {
    const ep = this.fd(epfd);
    if (!(ep instanceof Epoll) || max <= 0 || max > 1 << 20) throw errno(E.EINVAL);
    const ready = ep.collect(max, this.events);
    if (ready.length) {
      const b = new Uint8Array(12 * ready.length), dv = new DataView(b.buffer);
      ready.forEach(([events, data], i) => { dv.setUint32(12 * i, events, true); dv.setBigUint64(12 * i + 4, data, true); });
      this.copyOut(evPtr, b);
      return ready.length;
    }
    if (timeout === 0) return 0;
    this.tempMask(maskPtr);
    const until = timeout === undefined ? undefined : this.deadline(timeout);
    if (until !== undefined && this.now() >= until) return 0;
    return this.block(earliest(until, ep.wakeAt()));
  }

  sysEventfd(value, flags) {
    const EFD_SEMAPHORE = 1;
    if (flags & ~(EFD_SEMAPHORE | O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    return this.allocFd(new EventFd(value, flags & O_NONBLOCK, (flags & EFD_SEMAPHORE) !== 0), 0, (flags & O_CLOEXEC) !== 0);
  }

  sysTimerfdCreate(clock, flags) {
    if (![0, 1, 7, 8, 9].includes(clock)) throw errno(E.EINVAL);
    if (flags & ~(O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    return this.allocFd(new TimerFd(this, clock, flags & O_NONBLOCK), 0, (flags & O_CLOEXEC) !== 0);
  }

  /** timerfd_settime, or timerfd_gettime with no new setting. */
  sysTimerfdSettime(fd, flags, newPtr, oldPtr) {
    const t = this.fd(fd);
    if (!(t instanceof TimerFd)) throw errno(E.EINVAL);
    const old = newPtr > 0 ? t.set(this.readTimespec(newPtr + 16), this.readTimespec(newPtr), (flags & 1) !== 0) : t.get();
    if (oldPtr > 0) this.copyOut(oldPtr, concat(this.timespec(old[1]), this.timespec(old[0])));
    return 0;
  }

  sysSignalfd(fd, maskPtr, flags) {
    if (flags & ~(O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    const mask = this.readU64(maskPtr) & ~S.UNBLOCKABLE;
    if (fd !== -1) {
      const f = this.fd(fd);
      if (!(f instanceof SignalFd)) throw errno(E.EINVAL);
      f.mask = mask;
      return fd;
    }
    return this.allocFd(new SignalFd(this, mask, flags & O_NONBLOCK), 0, (flags & O_CLOEXEC) !== 0);
  }

  // ---- sockets (sockets.js) ----

  socket(fd) {
    const f = this.fd(fd);
    if (!(f instanceof Socket)) throw errno(E.ENOTSOCK);
    return f;
  }

  /** A new socket from socket(2)'s domain, type (with SOCK_NONBLOCK and SOCK_CLOEXEC) and protocol. */
  newSocket(domain, type, protocol = 0) {
    const kind = type & 0xf;
    if (type & ~(0xf | O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    if (domain === AF_UNIX) {
      if (![SOCK_STREAM, SOCK_DGRAM, SOCK_SEQPACKET].includes(kind)) throw errno(E.ESOCKTNOSUPPORT);
    } else if (domain === AF_INET || domain === AF_INET6) {
      if (kind !== SOCK_STREAM && kind !== SOCK_DGRAM) throw errno(E.ESOCKTNOSUPPORT);
      if (protocol && protocol !== (kind === SOCK_STREAM ? 6 /* TCP */ : 17 /* UDP */)) throw errno(E.EPROTONOSUPPORT);
    } else throw errno(E.EAFNOSUPPORT);
    return new Socket(this, kind, type & O_NONBLOCK, domain);
  }

  sysSocket(domain, type, protocol) {
    return this.allocFd(this.newSocket(domain, type, protocol), 0, (type & O_CLOEXEC) !== 0);
  }

  sysSocketpair(domain, type, sv) {
    if (domain !== AF_UNIX) throw errno(domain === AF_INET || domain === AF_INET6 ? E.EOPNOTSUPP : E.EAFNOSUPPORT);
    const a = this.newSocket(domain, type), b = this.newSocket(domain, type);
    connectPair(a, b);
    const fa = this.allocFd(a, 0, (type & O_CLOEXEC) !== 0), fb = this.allocFd(b, 0, (type & O_CLOEXEC) !== 0);
    this.copyOut(sv, concat(u32le(fa), u32le(fb)));
    return 0;
  }

  /** The address at addr for socket so. */
  address(so, addr, len) {
    return decodeAddress(so.family, this.copyIn(addr, Math.min(len, 128)));
  }

  /** The socket bound to address `name`, or throw ECONNREFUSED; for an internet datagram, NOWHERE. */
  boundSocket(so, name) {
    if (so.family !== AF_UNIX) {
      const to = this.ports.find(so.type, name);
      if (!to && so.type === SOCK_STREAM) throw errno(E.ECONNREFUSED);
      return to ?? NOWHERE;
    }
    if (name.startsWith('\0')) {
      const to = this.unixNames.get(name);
      if (!to) throw errno(E.ECONNREFUSED);
      return to;
    }
    const node = this.lookup(this.resolve(name));
    if (!isSocketNode(node)) throw errno(E.ECONNREFUSED);
    if (!node.socket || node.socket.dead) throw errno(E.ECONNREFUSED);
    return node.socket;
  }

  /** Bind an internet socket that has no name yet to a wildcard (or `local`) address and a free port. */
  autobind(so, local = null) {
    if (so.family === AF_UNIX || so.name) return;
    this.ports.bind(so, local ?? decodeAddress(so.family, encodeAddress(so.family, null)));
  }

  sysBind(fd, addr, len) {
    const so = this.socket(fd);
    if (so.name !== null) throw errno(E.EINVAL);
    const name = this.address(so, addr, len);
    if (so.family !== AF_UNIX) {
      if (!isLocal(name)) throw errno(E.EADDRNOTAVAIL);
      this.ports.bind(so, name);
      return 0;
    }
    if (name.startsWith('\0')) {
      if (this.unixNames.has(name)) throw errno(E.EADDRINUSE);
      this.unixNames.set(name, so);
    } else {
      const path = this.resolve(name);
      if (this.fs.walk(path, false).node) throw errno(E.EADDRINUSE);
      so.node = this.fs.add(path, new Inode(this.fs, S_IFSOCK | (0o777 & ~this.proc.umask)));
      so.node.socket = so;
    }
    so.name = name;
    return 0;
  }

  sysListen(fd) {
    const so = this.socket(fd);
    if (so.type === SOCK_DGRAM) throw errno(E.EOPNOTSUPP);
    if (so.peer) throw errno(E.EINVAL);
    this.autobind(so);
    so.backlog ??= [];
    return 0;
  }

  sysConnect(fd, addr, len) {
    const so = this.socket(fd);
    if (so.waiting) { // a blocking connect out, run again until it is made or fails
      if (so.connecting) return this.block();
      so.waiting = false;
      if (so.error) { const e = so.error; so.error = 0; throw errno(e); }
      return 0;
    }
    if (so.connecting) throw errno(E.EALREADY);
    const name = this.address(so, addr, len);
    if (so.peer && so.type !== SOCK_DGRAM) throw errno(E.EISCONN);
    if (so.family !== AF_UNIX && !isLocal(name)) {
      if (!this.connectOut || so.type !== SOCK_STREAM) throw errno(E.ENETUNREACH);
      this.autobind(so, { ...sourceFor(name), port: 0 });
      so.remote = name;
      connectOut(this, so, name, this.connectOut);
      if (so.flags & O_NONBLOCK) throw errno(E.EINPROGRESS);
      so.waiting = true;
      return this.block();
    }
    const target = this.boundSocket(so, name);
    if (target !== NOWHERE && target.type !== so.type) throw errno(E.EPROTOTYPE);
    this.autobind(so, so.family === AF_UNIX ? null : { ...sourceFor(name), port: 0 });
    so.remote = so.family === AF_UNIX ? null : name;
    if (so.type === SOCK_DGRAM) { so.peer = target; return 0; }
    if (!target.backlog) throw errno(E.ECONNREFUSED);
    const server = new Socket(this, so.type, 0, target.family); // the end accept returns
    server.name = so.family === AF_UNIX ? target.name : { ...sourceFor(name), port: target.name.port };
    server.remote = so.family === AF_UNIX ? null : so.name;
    server.pid = target.pid; // SO_PEERCRED names the listener
    connectPair(so, server);
    target.backlog.push(server);
    this.changed();
    // Connected at once; a non-blocking internet socket reports it as Linux does, through poll and SO_ERROR.
    if (so.family !== AF_UNIX && so.flags & O_NONBLOCK) throw errno(E.EINPROGRESS);
    return 0;
  }

  sysAccept(fd, addr, lenPtr, flags) {
    const so = this.socket(fd);
    if (!so.backlog) throw errno(E.EINVAL);
    if (flags & ~(O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    if (!so.backlog.length) {
      if (so.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      return this.block();
    }
    const conn = so.backlog.shift();
    conn.flags |= flags & O_NONBLOCK;
    const nfd = this.allocFd(conn, 0, (flags & O_CLOEXEC) !== 0);
    if (addr > 0) this.putAddress(conn, conn.remote ?? conn.peer.name, addr, lenPtr);
    return nfd;
  }

  /** Write socket so's sockaddr for `name` to addr, as much as *lenPtr allows, and its length to *lenPtr. */
  putAddress(so, name, addr, lenPtr) {
    if (addr <= 0) return 0;
    const b = encodeAddress(so.family, name);
    const room = new DataView(this.copyIn(lenPtr, 4).buffer).getUint32(0, true);
    this.copyOut(addr, b.subarray(0, Math.min(room, b.length)));
    this.copyOut(lenPtr, u32le(b.length));
    return 0;
  }

  /** Where a datagram socket's message goes: the address at addr, if given. */
  destination(so, addr, len) {
    if (addr <= 0 || so.type !== SOCK_DGRAM) return null;
    const name = this.address(so, addr, len);
    if (so.family !== AF_UNIX && !isLocal(name)) throw errno(E.ENETUNREACH);
    this.autobind(so);
    return this.boundSocket(so, name);
  }

  sysSendto(fd, buf, len, flags, addr, alen) {
    const so = this.socket(fd);
    return so.send(this.copyIn(buf, len), [], flags, this.destination(so, addr, alen));
  }

  sysRecvfrom(fd, buf, len, flags, addr, lenPtr) {
    const so = this.socket(fd);
    const m = so.recv(len, flags);
    this.copyOut(buf, m.data);
    if (addr > 0) this.putAddress(so, m.from, addr, lenPtr);
    for (const d of m.fds) if (--d.refs === 0) d.release(this); // no room for descriptors: they are closed
    return flags & 0x20 /* MSG_TRUNC */ && m.size !== undefined ? m.size : m.data.length;
  }

  sysSendmsg(fd, msgPtr, flags) {
    const so = this.socket(fd);
    const dv = new DataView(this.copyIn(msgPtr, 56).buffer);
    const name = Number(dv.getBigUint64(0, true)), namelen = dv.getUint32(8, true);
    const vecs = this.iovecs(Number(dv.getBigUint64(16, true)), Number(dv.getBigUint64(24, true)));
    const ctl = Number(dv.getBigUint64(32, true)), ctllen = Number(dv.getBigUint64(40, true));
    const fds = [];
    if (ctl > 0 && ctllen >= 16) {
      const c = this.copyIn(ctl, ctllen), cv = new DataView(c.buffer);
      for (let off = 0; off + 16 <= ctllen;) {
        const clen = Number(cv.getBigUint64(off, true));
        if (clen < 16 || off + clen > ctllen) throw errno(E.EINVAL);
        if (cv.getInt32(off + 8, true) === 1 && cv.getInt32(off + 12, true) === 1) // SOL_SOCKET, SCM_RIGHTS
          for (let i = off + 16; i + 4 <= off + clen; i += 4) fds.push(this.fd(cv.getInt32(i, true)));
        off += (clen + 7) & ~7;
      }
    }
    const to = this.destination(so, name, namelen);
    return so.send(concat(...vecs.map(([b, l]) => (l ? this.copyIn(b, l) : new Uint8Array(0)))), fds, flags, to);
  }

  sysRecvmsg(fd, msgPtr, flags) {
    const MSG_CTRUNC = 8, MSG_CMSG_CLOEXEC = 0x40000000;
    const so = this.socket(fd);
    const b = this.copyIn(msgPtr, 56), dv = new DataView(b.buffer);
    const vecs = this.iovecs(Number(dv.getBigUint64(16, true)), Number(dv.getBigUint64(24, true)));
    const m = so.recv(vecs.reduce((n, [, l]) => n + l, 0), flags);
    let o = 0;
    for (const [base, len] of vecs) {
      if (o >= m.data.length) break;
      const n = Math.min(len, m.data.length - o);
      this.copyOut(base, m.data.subarray(o, o + n));
      o += n;
    }
    let msgFlags = m.truncated ? 0x20 : 0;
    const name = Number(dv.getBigUint64(0, true));
    if (name > 0) {
      const a = encodeAddress(so.family, m.from);
      this.copyOut(name, a.subarray(0, Math.min(dv.getUint32(8, true), a.length)));
      dv.setUint32(8, a.length, true);
    }
    const ctl = Number(dv.getBigUint64(32, true)), room = Number(dv.getBigUint64(40, true));
    let used = 0;
    if (m.fds.length) {
      const fit = ctl > 0 && room >= 20 ? Math.min(m.fds.length, Math.floor((room - 16) / 4)) : 0;
      if (fit < m.fds.length) msgFlags |= MSG_CTRUNC;
      const nums = m.fds.slice(0, fit).map((d) => this.allocFd(d, 0, (flags & MSG_CMSG_CLOEXEC) !== 0));
      for (const d of m.fds) if (--d.refs === 0) d.release(this); // the reference in flight
      if (fit) {
        const c = new Uint8Array(16 + 4 * fit), cv = new DataView(c.buffer);
        cv.setBigUint64(0, BigInt(c.length), true);
        cv.setInt32(8, 1, true);
        cv.setInt32(12, 1, true);
        nums.forEach((n, i) => cv.setInt32(16 + 4 * i, n, true));
        this.copyOut(ctl, c);
        used = (c.length + 7) & ~7;
      }
    }
    dv.setBigUint64(40, BigInt(Math.min(used, room)), true);
    dv.setInt32(48, msgFlags, true);
    this.copyOut(msgPtr, b);
    return flags & 0x20 && m.size !== undefined ? m.size : m.data.length;
  }

  /**
   * sendmmsg and recvmmsg: `one` for each mmsghdr (a msghdr and its msg_len)
   * while it succeeds, waiting only for the first (as with MSG_WAITFORONE:
   * a wait after some went would run the call again from the start).
   * Returns how many went, or the first one's error.
   */
  mmsg(fd, vec, n, flags, one) {
    let done = 0;
    for (; done < Math.min(n, 1024); done++) {
      let len;
      try {
        len = one(fd, vec + 64 * done, done ? flags | 0x40 /* MSG_DONTWAIT */ : flags);
      } catch (e) {
        if (done && (e === BLOCK || e instanceof Errno)) break;
        throw e;
      }
      this.copyOut(vec + 64 * done + 56, u32le(len));
    }
    return done;
  }

  sysGetsockopt(fd, level, opt, val, lenPtr) {
    const so = this.socket(fd);
    const SO_TYPE = 3, SO_ERROR = 4, SO_SNDBUF = 7, SO_RCVBUF = 8, SO_PEERCRED = 17, SO_ACCEPTCONN = 30, SO_PROTOCOL = 38, SO_DOMAIN = 39;
    let out = u32le(0); // other options read as 0
    if (level === 1 /* SOL_SOCKET */) {
      switch (opt) {
        case SO_TYPE: out = u32le(so.type); break;
        case SO_SNDBUF: case SO_RCVBUF: out = u32le(QUEUE_BYTES); break;
        case SO_PEERCRED: if (!so.peer) throw errno(E.ENOTCONN); out = concat(u32le(so.peer.pid), u32le(0), u32le(0)); break;
        case SO_ACCEPTCONN: out = u32le(so.backlog ? 1 : 0); break;
        case SO_PROTOCOL: out = u32le(so.family === AF_UNIX ? 0 : so.type === SOCK_STREAM ? 6 : 17); break;
        case SO_DOMAIN: out = u32le(so.family); break;
        case SO_ERROR: out = u32le(so.error); so.error = 0; break;
      }
    } else if (so.family === AF_UNIX || ![0 /* IP */, 6 /* TCP */, 17 /* UDP */, 41 /* IPV6 */].includes(level)) {
      throw errno(E.ENOPROTOOPT);
    } else if (level === 41 && opt === 26 /* IPV6_V6ONLY */) out = u32le(so.v6only ? 1 : 0);
    const room = new DataView(this.copyIn(lenPtr, 4).buffer).getUint32(0, true);
    this.copyOut(val, out.subarray(0, Math.min(room, out.length)));
    this.copyOut(lenPtr, u32le(Math.min(room, out.length)));
    return 0;
  }

  /** Options are accepted without effect, but IPV6_V6ONLY. */
  sysSetsockopt(fd, level, opt, val, len) {
    const so = this.socket(fd);
    if (level === 41 && opt === 26 && so.family === AF_INET6) {
      if (so.name) throw errno(E.EINVAL);
      so.v6only = len >= 4 && new DataView(this.copyIn(val, 4).buffer).getInt32(0, true) !== 0;
    }
    return 0;
  }

  pollOne(fd, events) {
    const slot = this.fds.get(fd);
    if (!slot) return POLLNVAL;
    return slot.d.poll() & (events | POLLERR | POLLHUP);
  }

  sysPoll(fdsPtr, n, timeout) {
    return this.doPoll(fdsPtr, n, timeout < 0 ? undefined : timeout);
  }

  sysPpoll(fdsPtr, n, tsPtr, maskPtr) {
    return this.doPoll(fdsPtr, n, tsPtr > 0 ? this.readTimespec(tsPtr) : undefined, maskPtr);
  }

  doPoll(fdsPtr, n, timeout, maskPtr = 0) {
    if (n < 0 || n > 1024) throw errno(E.EINVAL);
    const b = this.copyIn(fdsPtr, n * 8);
    const dv = new DataView(b.buffer);
    let ready = 0;
    for (let i = 0; i < n; i++) {
      const fd = dv.getInt32(i * 8, true);
      const rev = fd < 0 ? 0 : this.pollOne(fd, dv.getInt16(i * 8 + 4, true));
      dv.setInt16(i * 8 + 6, rev, true);
      if (rev) ready++;
    }
    if (ready || timeout === 0) { this.copyOut(fdsPtr, b); return ready; }
    this.tempMask(maskPtr);
    const until = timeout === undefined ? undefined : this.deadline(timeout);
    if (until !== undefined && this.now() >= until) { this.copyOut(fdsPtr, b); return 0; }
    const fds = Array.from({ length: n }, (_, i) => this.fds.get(dv.getInt32(i * 8, true))?.d).filter(Boolean);
    return this.block(earliest(until, wakeAt(fds)));
  }

  /** ppoll and pselect6 run with a temporary signal mask, restored after any handler. */
  tempMask(maskPtr) {
    if (maskPtr <= 0) return;
    const t = this.task;
    const c = (t.call ??= {});
    if (c.savedMask === undefined) { c.savedMask = t.sigmask; t.sigmask = this.readU64(maskPtr) & ~S.UNBLOCKABLE; }
  }

  sysSelect(n, rPtr, wPtr, ePtr, tPtr, pselect, sigPtr = 0) {
    if (n < 0 || n > 1024) throw errno(E.EINVAL);
    const bytes = Math.ceil(n / 64) * 8;
    const sets = [rPtr, wPtr, ePtr].map((p) => (p > 0 ? this.copyIn(p, bytes) : null));
    const out = sets.map((s) => (s ? new Uint8Array(s.length) : null));
    let ready = 0;
    for (let fd = 0; fd < n; fd++) {
      const want = sets.map((s) => s && (s[fd >> 3] >> (fd & 7)) & 1);
      if (!want.some(Boolean)) continue;
      const rev = this.pollOne(fd, POLLIN | POLLOUT);
      if (rev & POLLNVAL) throw errno(E.EBADF);
      const got = [rev & (POLLIN | POLLHUP | POLLERR), rev & (POLLOUT | POLLERR), 0];
      for (let i = 0; i < 3; i++) if (want[i] && got[i]) { out[i][fd >> 3] |= 1 << (fd & 7); ready++; }
    }
    let timeout;
    if (tPtr > 0) {
      const dv = new DataView(this.copyIn(tPtr, 16).buffer);
      timeout = Number(dv.getBigInt64(0, true)) * 1000 + Number(dv.getBigInt64(8, true)) / (pselect ? 1e6 : 1e3);
    }
    const finish = () => { [rPtr, wPtr, ePtr].forEach((p, i) => { if (p > 0) this.copyOut(p, out[i]); }); return ready; };
    if (ready || timeout === 0) return finish();
    if (pselect && sigPtr > 0) {
      const dv = new DataView(this.copyIn(sigPtr, 16).buffer);
      this.tempMask(Number(dv.getBigUint64(0, true)));
    }
    const until = timeout === undefined ? undefined : this.deadline(timeout);
    if (until !== undefined && this.now() >= until) return finish();
    const fds = [];
    for (let fd = 0; fd < n; fd++) if (sets.some((s) => s && (s[fd >> 3] >> (fd & 7)) & 1)) fds.push(this.fds.get(fd)?.d);
    return this.block(earliest(until, wakeAt(fds.filter(Boolean))));
  }

  sysGetcwd(buf, len) {
    const b = encoder.encode(this.proc.cwd + '\0');
    if (b.length > len) throw errno(E.ERANGE);
    this.copyOut(buf, b);
    return b.length;
  }

  sysChdir(path) {
    const p = this.resolve(path);
    if (!this.lookup(p).isDir) throw errno(E.ENOTDIR);
    this.proc.cwd = this.realpath(p);
    return 0;
  }

  // ---- memory ----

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

  // ---- information ----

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
    if (resource < 0 || resource > 15) throw errno(E.EINVAL);
    if (oldp > 0) {
      const RLIMIT_STACK = 3, RLIMIT_NOFILE = 7;
      let cur = M64, max = M64;
      if (resource === RLIMIT_STACK) cur = 8n << 20n;
      if (resource === RLIMIT_NOFILE) { cur = 1024n; max = 4096n; }
      this.copyOut(oldp, concat(u64le(cur), u64le(max)));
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

/** The device a path names, if it is one of ours. */
function devName(path) {
  const m = /^\/dev\/(null|zero|full|random|urandom)$/.exec(path);
  return m ? m[1] : null;
}


function u64le(v) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(v)), true);
  return b;
}

function u32le(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function concat(...parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const decoder = new TextDecoder(), encoder = new TextEncoder();
function utf8(bytes) { return decoder.decode(bytes); }
