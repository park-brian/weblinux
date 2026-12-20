// A minimal Linux system call layer for one process.
//
// Enough for statically and dynamically linked command-line programs that read
// files, write to stdout and stderr and exit. Files come from a host-provided
// filesystem object (see memfs.js for the interface), which is read-only for
// now. There is no fork, no signals delivery and no threads yet: those arrive
// with the multi-process kernel. Unknown system calls return ENOSYS and are
// counted, which tells the bulk run tool which call to implement next.

import { PROT_READ, PROT_WRITE, PROT_EXEC, PAGE_SIZE, Fault } from '../memory.js';
import * as E from './errno.js';
import { RAX, RDI, RSI, RDX } from '../x86/cpu.js';

const R10 = 10, R8 = 8, R9 = 9;
const M64 = 0xffffffffffffffffn;
const AT_FDCWD = -100;
const O_ACCMODE = 3, O_CREAT = 0o100, O_TRUNC = 0o1000, O_APPEND = 0o2000, O_DIRECTORY = 0o200000, O_CLOEXEC = 0o2000000;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFCHR = 0o020000, S_IFLNK = 0o120000, S_IFIFO = 0o010000;
const MAP_SHARED = 1, MAP_PRIVATE = 2, MAP_FIXED = 0x10, MAP_ANONYMOUS = 0x20, MAP_FIXED_NOREPLACE = 0x100000;
const MMAP_BASE = 0x7f0000000000;

export class Exit {
  constructor(status) { this.status = status; }
}

export const SYSCALL_NAMES = {
  0: 'read', 1: 'write', 2: 'open', 3: 'close', 4: 'stat', 5: 'fstat', 6: 'lstat', 7: 'poll', 8: 'lseek', 9: 'mmap',
  10: 'mprotect', 11: 'munmap', 12: 'brk', 13: 'rt_sigaction', 14: 'rt_sigprocmask', 15: 'rt_sigreturn', 16: 'ioctl',
  17: 'pread64', 18: 'pwrite64', 19: 'readv', 20: 'writev', 21: 'access', 22: 'pipe', 24: 'sched_yield', 28: 'madvise',
  32: 'dup', 33: 'dup2', 39: 'getpid', 56: 'clone', 57: 'fork', 58: 'vfork', 59: 'execve', 60: 'exit', 61: 'wait4', 62: 'kill', 63: 'uname', 157: 'prctl',
  72: 'fcntl', 79: 'getcwd', 80: 'chdir', 89: 'readlink', 95: 'umask', 96: 'gettimeofday', 97: 'getrlimit', 99: 'sysinfo',
  102: 'getuid', 104: 'getgid', 107: 'geteuid', 108: 'getegid', 109: 'setpgid', 110: 'getppid', 111: 'getpgrp', 112: 'setsid',
  115: 'getgroups', 131: 'sigaltstack', 137: 'statfs', 138: 'fstatfs', 158: 'arch_prctl', 186: 'gettid', 200: 'tkill', 201: 'time', 202: 'futex',
  204: 'sched_getaffinity', 217: 'getdents64', 218: 'set_tid_address', 228: 'clock_gettime', 229: 'clock_getres', 230: 'clock_nanosleep', 231: 'exit_group',
  234: 'tgkill', 257: 'openat', 262: 'newfstatat', 267: 'readlinkat', 269: 'faccessat', 273: 'set_robust_list',
  293: 'pipe2', 302: 'prlimit64', 318: 'getrandom', 332: 'statx', 334: 'rseq', 435: 'clone3', 439: 'faccessat2',
};

export class Kernel {
  /**
   * @param {object} opts
   * @param {import('../memory.js').Memory} opts.mem
   * @param {object} opts.fs filesystem, see memfs.js
   * @param {Uint8Array} [opts.stdin]
   * @param {(fd: number, bytes: Uint8Array) => void} opts.output called for writes to fd 1 and 2
   * @param {string} [opts.cwd]
   * @param {boolean} [opts.trace] record every system call
   * @param {() => number} [opts.now] wall clock in ms
   */
  constructor({ mem, fs, stdin = new Uint8Array(0), output, cwd = '/', trace = false, now = () => Date.now(), seed = 1 }) {
    this.mem = mem;
    this.fs = fs;
    this.output = output;
    this.cwd = cwd;
    this.now = now;
    this.rng = seed >>> 0 || 1;
    // Descriptor table: fd -> { d: open file description, cloexec }. Duplicated
    // descriptors share the description, and so its offset, as on Linux.
    this.fds = new Map([
      [0, { d: { kind: 'pipe-in', data: stdin, pos: 0, flags: 0 }, cloexec: false }],
      [1, { d: { kind: 'pipe-out', fd: 1, flags: 1 }, cloexec: false }],
      [2, { d: { kind: 'pipe-out', fd: 2, flags: 1 }, cloexec: false }],
    ]);
    this.brkStart = 0;
    this.brk = 0;
    this.mmapNext = MMAP_BASE;
    this.pid = 1000;
    this.sigactions = new Map();
    this.sigmask = 0n;
    this.exePath = '/';
    this.trace = trace ? [] : null;
    this.unknown = new Map(); // syscall number -> count
    this.cpu = null;
  }

  attach(cpu) {
    this.cpu = cpu;
    cpu.onSyscall = (c) => this.syscall(c);
  }

  // ---- helpers ----

  arg(i) {
    return this.cpu.r[[RDI, RSI, RDX, R10, R8, R9][i]];
  }

  argInt(i) { return Number(BigInt.asIntN(32, this.arg(i))); }
  argNum(i) { return Number(BigInt.asIntN(64, this.arg(i))); }
  argPtr(i) { const v = this.arg(i); return v >= 0x800000000000n ? -1 : Number(v); }

  str(ptr) {
    if (ptr <= 0) throw errno(E.EFAULT);
    return utf8(this.copyIn(ptr, null));
  }

  copyIn(ptr, len) {
    try {
      if (len === null) return this.mem.readCString(ptr, 4096);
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

  resolve(path, dirfd = AT_FDCWD) {
    if (path === '') throw errno(E.ENOENT);
    let base = this.cwd;
    if (!path.startsWith('/') && dirfd !== AT_FDCWD) {
      const d = this.fd(dirfd);
      if (d.kind !== 'dir') throw errno(E.ENOTDIR);
      base = d.path;
    }
    return normalize(path.startsWith('/') ? path : `${base}/${path}`);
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

  allocFd(desc, min = 0, cloexec = false) {
    let fd = min;
    while (this.fds.has(fd)) fd++;
    this.fds.set(fd, { d: desc, cloexec });
    return fd;
  }

  random32() {
    // xorshift32: deterministic, so runs are repeatable.
    let x = this.rng;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    this.rng = x;
    return x;
  }

  // ---- dispatch ----

  syscall(cpu) {
    const nr = Number(cpu.r[RAX]);
    let ret;
    try {
      ret = this.dispatch(nr);
    } catch (e) {
      if (e instanceof Errno) ret = -e.code;
      else throw e;
    }
    if (this.trace) this.trace.push({ nr, name: SYSCALL_NAMES[nr] ?? `syscall_${nr}`, args: [0, 1, 2, 3, 4, 5].map((i) => this.arg(i)), ret });
    cpu.r[RAX] = BigInt.asUintN(64, BigInt(ret));
  }

  dispatch(nr) {
    switch (nr) {
      case 0: return this.sysRead(this.argInt(0), this.argPtr(1), this.argNum(2));
      case 1: return this.sysWrite(this.argInt(0), this.argPtr(1), this.argNum(2));
      case 2: return this.sysOpen(AT_FDCWD, this.argPtr(0), this.argInt(1));
      case 3: return this.sysClose(this.argInt(0));
      case 4: return this.sysStat(this.str(this.argPtr(0)), this.argPtr(1), true);
      case 5: return this.sysFstat(this.argInt(0), this.argPtr(1));
      case 6: return this.sysStat(this.str(this.argPtr(0)), this.argPtr(1), false);
      case 8: return this.sysLseek(this.argInt(0), this.argNum(1), this.argInt(2));
      case 9: return this.sysMmap(this.argNum(0), this.argNum(1), this.argInt(2), this.argInt(3), this.argInt(4), this.argNum(5));
      case 10: return this.sysMprotect(this.argNum(0), this.argNum(1), this.argInt(2));
      case 11: return this.sysMunmap(this.argNum(0), this.argNum(1));
      case 12: return this.sysBrk(this.argNum(0));
      case 13: return this.sysSigaction(this.argInt(0), this.argPtr(1), this.argPtr(2));
      case 14: return this.sysSigprocmask(this.argInt(0), this.argPtr(1), this.argPtr(2));
      case 16: return this.sysIoctl(this.argInt(0), this.argNum(1) >>> 0, this.argPtr(2));
      case 17: return this.sysPread(this.argInt(0), this.argPtr(1), this.argNum(2), this.argNum(3));
      case 19: return this.sysReadv(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 20: return this.sysWritev(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 21: return this.sysAccess(AT_FDCWD, this.argPtr(0), this.argInt(1));
      case 24: return 0;
      case 28: return this.sysMadvise(this.argNum(0), this.argNum(1), this.argInt(2));
      case 32: return this.sysDup(this.argInt(0));
      case 33: return this.sysDup2(this.argInt(0), this.argInt(1));
      case 39: return this.pid;
      case 60: case 231: throw new Exit(this.argInt(0) & 0xff);
      case 62: case 200: case 234: return this.sysKill(nr === 234 ? this.argInt(2) : this.argInt(1));
      case 63: return this.sysUname(this.argPtr(0));
      case 72: return this.sysFcntl(this.argInt(0), this.argInt(1), this.argNum(2));
      case 79: return this.sysGetcwd(this.argPtr(0), this.argNum(1));
      case 80: return this.sysChdir(this.str(this.argPtr(0)));
      case 89: return this.sysReadlink(AT_FDCWD, this.argPtr(0), this.argPtr(1), this.argNum(2));
      case 95: return 0o022;
      case 96: return this.sysGettimeofday(this.argPtr(0));
      case 97: return this.sysPrlimit(this.argInt(0), null, this.argPtr(1));
      case 102: case 104: case 107: case 108: return 0;
      case 110: return 1;
      case 111: return this.pid;
      case 131: return 0;
      case 158: return this.sysArchPrctl(this.argInt(0), this.arg(1));
      case 186: return this.pid;
      case 201: { const t = Math.floor(this.now() / 1000); const p = this.argPtr(0); if (p > 0) this.copyOut(p, u64le(BigInt(t))); return t; }
      case 202: return this.sysFutex();
      case 217: return this.sysGetdents64(this.argInt(0), this.argPtr(1), this.argNum(2));
      case 218: return this.pid;
      case 228: return this.sysClockGettime(this.argInt(0), this.argPtr(1));
      case 229: { const p = this.argPtr(1); if (p > 0) this.copyOut(p, concat(u64le(0n), u64le(1n))); return 0; }
      case 257: return this.sysOpen(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 262: return this.sysFstatat(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argInt(3));
      case 267: return this.sysReadlink(this.argInt(0), this.argPtr(1), this.argPtr(2), this.argNum(3));
      case 269: case 439: return this.sysAccess(this.argInt(0), this.argPtr(1), this.argInt(2));
      case 273: return 0;
      case 302: return this.sysPrlimit(this.argInt(1), this.argPtr(2), this.argPtr(3));
      case 318: return this.sysGetrandom(this.argPtr(0), this.argNum(1));
      case 99: return this.sysSysinfo(this.argPtr(0));
      case 204: { // sched_getaffinity: one CPU
        const len = this.argNum(1), p = this.argPtr(2);
        if (len < 8) throw errno(E.EINVAL);
        this.copyOut(p, u64le(1n));
        return 8;
      }
      case 157: return this.sysPrctl(this.argInt(0), this.argPtr(1));
      case 332: case 334: return -E.ENOSYS; // statx, rseq: callers fall back
    }
    this.unknown.set(nr, (this.unknown.get(nr) ?? 0) + 1);
    return -E.ENOSYS;
  }

  // ---- files ----

  sysOpen(dirfd, pathPtr, flags) {
    const path = this.resolve(this.str(pathPtr), dirfd);
    if (path === '/dev/null') return this.allocFd({ kind: 'null', flags }, 0, (flags & O_CLOEXEC) !== 0);
    if (path === '/dev/stdin' || path === '/proc/self/fd/0') return this.sysDup(0);
    if (path === '/dev/stdout' || path === '/proc/self/fd/1') return this.sysDup(1);
    if (path === '/dev/stderr' || path === '/proc/self/fd/2') return this.sysDup(2);
    const st = this.fs.stat(path, true);
    if ((flags & O_ACCMODE) !== 0 || flags & (O_CREAT | O_TRUNC | O_APPEND)) {
      if (!st && !(flags & O_CREAT)) throw errno(E.ENOENT);
      if (st && (st.mode & S_IFMT) === S_IFDIR) throw errno(E.EISDIR);
      throw errno(E.EROFS);
    }
    if (!st) throw errno(E.ENOENT);
    if ((st.mode & S_IFMT) === S_IFDIR) return this.allocFd({ kind: 'dir', path, entries: null, pos: 0, flags }, 0, (flags & O_CLOEXEC) !== 0);
    if (flags & O_DIRECTORY) throw errno(E.ENOTDIR);
    return this.allocFd({ kind: 'file', path, data: this.fs.readFile(path), pos: 0, flags, st }, 0, (flags & O_CLOEXEC) !== 0);
  }

  sysClose(fd) {
    if (!this.fds.delete(fd)) throw errno(E.EBADF);
    return 0;
  }

  fd(n) {
    const slot = this.fds.get(n);
    if (!slot) throw errno(E.EBADF);
    return slot.d;
  }

  sysRead(fd, buf, len) {
    const f = this.fd(fd);
    if (len < 0) throw errno(E.EINVAL);
    if (f.kind === 'null') return 0;
    if (f.kind === 'pipe-out') throw errno(E.EBADF);
    if (f.kind === 'dir') throw errno(E.EISDIR);
    const n = Math.max(0, Math.min(len, f.data.length - f.pos));
    if (n) this.copyOut(buf, f.data.subarray(f.pos, f.pos + n));
    f.pos += n;
    return n;
  }

  sysPread(fd, buf, len, off) {
    const f = this.fd(fd);
    if (f.kind !== 'file') throw errno(E.ESPIPE);
    const n = Math.max(0, Math.min(len, f.data.length - off));
    if (n) this.copyOut(buf, f.data.subarray(off, off + n));
    return n;
  }

  sysWrite(fd, buf, len) {
    const f = this.fd(fd);
    if (f.kind === 'null') return len;
    if (f.kind !== 'pipe-out') throw errno(E.EBADF);
    const bytes = this.copyIn(buf, len);
    this.output(f.fd, bytes);
    return len;
  }

  iovecs(iov, cnt) {
    if (cnt < 0 || cnt > 1024) throw errno(E.EINVAL);
    const out = [];
    for (let i = 0; i < cnt; i++) {
      const b = this.copyIn(iov + i * 16, 16);
      const dv = new DataView(b.buffer);
      out.push([Number(dv.getBigUint64(0, true)), Number(dv.getBigUint64(8, true))]);
    }
    return out;
  }

  sysReadv(fd, iov, cnt) {
    let total = 0;
    for (const [base, len] of this.iovecs(iov, cnt)) {
      const n = this.sysRead(fd, base, len);
      total += n;
      if (n < len) break;
    }
    return total;
  }

  sysWritev(fd, iov, cnt) {
    const f = this.fd(fd);
    if (f.kind === 'null') return this.iovecs(iov, cnt).reduce((s, [, l]) => s + l, 0);
    if (f.kind !== 'pipe-out') throw errno(E.EBADF);
    const parts = this.iovecs(iov, cnt).map(([b, l]) => (l ? this.copyIn(b, l) : new Uint8Array(0)));
    const bytes = concat(...parts);
    if (bytes.length) this.output(f.fd, bytes);
    return bytes.length;
  }

  sysLseek(fd, off, whence) {
    const f = this.fd(fd);
    if (f.kind === 'pipe-in' || f.kind === 'pipe-out') throw errno(E.ESPIPE);
    if (f.kind === 'null') return 0;
    if (f.kind === 'dir') { if (off === 0 && whence === 0) { f.pos = 0; return 0; } throw errno(E.EINVAL); }
    const base = whence === 0 ? 0 : whence === 1 ? f.pos : whence === 2 ? f.data.length : NaN;
    if (Number.isNaN(base) || base + off < 0) throw errno(E.EINVAL);
    f.pos = base + off;
    return f.pos;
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

  fdStat(f) {
    switch (f.kind) {
      case 'pipe-in': case 'pipe-out': return { mode: S_IFIFO | 0o600, size: 0, ino: 10 + (f.fd ?? 0) };
      case 'null': return { mode: S_IFCHR | 0o666, size: 0, rdev: 0x103 };
      case 'dir': return this.fs.stat(f.path, true);
      default: return f.st;
    }
  }

  sysFstat(fd, buf) {
    this.copyOut(buf, this.statBytes(this.fdStat(this.fd(fd))));
    return 0;
  }

  sysStat(path, buf, follow) {
    if (path === '') throw errno(E.ENOENT);
    const p = this.resolve(path);
    const st = p === '/dev/null' ? { mode: S_IFCHR | 0o666, size: 0, rdev: 0x103 } : this.fs.stat(p, follow);
    if (!st) throw errno(E.ENOENT);
    this.copyOut(buf, this.statBytes(st));
    return 0;
  }

  sysFstatat(dirfd, pathPtr, buf, flags) {
    const AT_SYMLINK_NOFOLLOW = 0x100, AT_EMPTY_PATH = 0x1000;
    const path = this.str(pathPtr);
    if (path === '' && flags & AT_EMPTY_PATH) {
      if (dirfd === AT_FDCWD) return this.sysStat(this.cwd, buf, true);
      return this.sysFstat(dirfd, buf);
    }
    const p = this.resolve(path, dirfd);
    return this.sysStat(p, buf, !(flags & AT_SYMLINK_NOFOLLOW));
  }

  sysAccess(dirfd, pathPtr, mode) {
    const p = this.resolve(this.str(pathPtr), dirfd);
    const st = this.fs.stat(p, true);
    if (!st) throw errno(E.ENOENT);
    if (mode & 2) throw errno(E.EROFS);
    if (mode & 1 && !(st.mode & 0o111)) throw errno(E.EACCES);
    return 0;
  }

  sysReadlink(dirfd, pathPtr, buf, len) {
    const path = this.str(pathPtr);
    let target;
    if (path === '/proc/self/exe') target = this.exePath;
    else {
      const p = this.resolve(path, dirfd);
      const st = this.fs.stat(p, false);
      if (!st) throw errno(E.ENOENT);
      if ((st.mode & S_IFMT) !== S_IFLNK) throw errno(E.EINVAL);
      target = this.fs.readlink(p);
    }
    const bytes = new TextEncoder().encode(target).subarray(0, len);
    this.copyOut(buf, bytes);
    return bytes.length;
  }

  sysGetdents64(fd, buf, len) {
    const f = this.fd(fd);
    if (f.kind !== 'dir') throw errno(E.ENOTDIR);
    if (!f.entries) f.entries = [{ name: '.', type: 4 }, { name: '..', type: 4 }, ...this.fs.readdir(f.path)];
    const out = [];
    let used = 0;
    while (f.pos < f.entries.length) {
      const e = f.entries[f.pos];
      const name = new TextEncoder().encode(e.name);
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

  sysDup(fd) {
    return this.allocFd(this.fd(fd));
  }

  sysDup2(fd, to) {
    const f = this.fd(fd);
    if (fd !== to) this.fds.set(to, { d: f, cloexec: false });
    return to;
  }

  sysFcntl(fd, cmd, arg) {
    const f = this.fd(fd);
    const slot = this.fds.get(fd);
    switch (cmd) {
      case 0: case 1030: return this.allocFd(f, arg, cmd === 1030); // F_DUPFD, F_DUPFD_CLOEXEC
      case 1: return slot.cloexec ? 1 : 0;
      case 2: slot.cloexec = (arg & 1) !== 0; return 0;
      case 3: return f.flags & ~O_CLOEXEC;
      case 4: return 0;
      default: throw errno(E.EINVAL);
    }
  }

  sysIoctl(fd, req) {
    this.fd(fd);
    // No terminal yet: every descriptor is a pipe, file or /dev/null.
    return -E.ENOTTY;
  }

  sysGetcwd(buf, len) {
    const b = new TextEncoder().encode(this.cwd + '\0');
    if (b.length > len) throw errno(E.ERANGE);
    this.copyOut(buf, b);
    return b.length;
  }

  sysChdir(path) {
    const p = this.resolve(path);
    const st = this.fs.stat(p, true);
    if (!st) throw errno(E.ENOENT);
    if ((st.mode & S_IFMT) !== S_IFDIR) throw errno(E.ENOTDIR);
    this.cwd = p;
    return 0;
  }

  // ---- memory ----

  sysBrk(addr) {
    if (addr <= this.brkStart) return this.brk;
    const oldTop = Math.ceil(this.brk / PAGE_SIZE) * PAGE_SIZE;
    const newTop = Math.ceil(addr / PAGE_SIZE) * PAGE_SIZE;
    if (newTop > oldTop) {
      for (let a = oldTop; a < newTop; a += PAGE_SIZE) if (this.mem.isMapped(a)) return this.brk;
      this.mem.map(oldTop, newTop - oldTop, PROT_READ | PROT_WRITE);
    } else if (newTop < oldTop) {
      this.mem.unmap(newTop, oldTop - newTop);
    }
    this.brk = addr;
    return this.brk;
  }

  sysMmap(addr, len, prot, flags, fd, off) {
    if (len <= 0 || off % PAGE_SIZE) throw errno(E.EINVAL);
    const size = Math.ceil(len / PAGE_SIZE) * PAGE_SIZE;
    let file = null;
    if (!(flags & MAP_ANONYMOUS)) {
      const f = this.fd(fd);
      if (f.kind !== 'file') throw errno(E.EACCES);
      if ((flags & 3) === MAP_SHARED && prot & PROT_WRITE) throw errno(E.EACCES); // read-only filesystem
      file = f.data;
    }
    let at;
    if (flags & (MAP_FIXED | MAP_FIXED_NOREPLACE)) {
      if (addr % PAGE_SIZE) throw errno(E.EINVAL);
      if (flags & MAP_FIXED_NOREPLACE && this.mem.overlaps(addr, size)) throw errno(E.EEXIST);
      at = addr;
    } else {
      at = this.mem.findFree(size, addr && addr % PAGE_SIZE === 0 && !this.mem.overlaps(addr, size) ? addr : this.mmapNext);
      if (at < 0) throw errno(E.ENOMEM);
      if (at >= this.mmapNext) this.mmapNext = at + size;
    }
    // File pages are copied on first touch, so mapping a large library costs
    // only the pages the program uses.
    this.mem.map(at, size, prot, file, off);
    this.cpu?.flushCache();
    return at;
  }

  sysMunmap(addr, len) {
    if (addr % PAGE_SIZE || len <= 0) throw errno(E.EINVAL);
    this.mem.unmap(addr, len);
    this.cpu?.flushCache();
    return 0;
  }

  sysMprotect(addr, len, prot) {
    if (addr % PAGE_SIZE) throw errno(E.EINVAL);
    if (!this.mem.protect(addr, Math.ceil(len / PAGE_SIZE) * PAGE_SIZE, prot)) throw errno(E.ENOMEM);
    this.cpu?.flushCache();
    return 0;
  }

  sysMadvise(addr, len, advice) {
    const MADV_DONTNEED = 4;
    if (advice === MADV_DONTNEED) this.mem.zero(addr, len);
    return 0;
  }

  // ---- process ----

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

  sysSigaction(sig, act, oldact) {
    if (sig < 1 || sig > 64 || sig === 9 || sig === 19) throw errno(E.EINVAL);
    if (oldact > 0) this.copyOut(oldact, this.sigactions.get(sig) ?? new Uint8Array(32));
    if (act > 0) this.sigactions.set(sig, this.copyIn(act, 32));
    return 0;
  }

  sysSigprocmask(how, set, oldset) {
    if (oldset > 0) this.copyOut(oldset, u64le(this.sigmask));
    if (set > 0) {
      const v = new DataView(this.copyIn(set, 8).buffer).getBigUint64(0, true);
      if (how === 0) this.sigmask |= v;
      else if (how === 1) this.sigmask &= ~v;
      else if (how === 2) this.sigmask = v;
      else throw errno(E.EINVAL);
    }
    return 0;
  }

  sysKill(sig) {
    if (sig === 0) return 0;
    // No handlers run yet: a signal sent to ourselves terminates with it.
    throw new Fault(SIGNAL_NAMES[sig] ?? `SIG${sig}`, null, `killed by signal ${sig}`);
  }

  sysFutex() {
    // Single-threaded: a wait would never be woken, a wake has no waiters.
    const op = this.argInt(1) & 0x7f;
    if (op === 1) return 0; // FUTEX_WAKE
    return -E.EAGAIN;
  }

  sysPrctl(option, arg) {
    const PR_SET_NAME = 15, PR_GET_NAME = 16;
    if (option === PR_SET_NAME) { this.comm = this.copyIn(arg, null).subarray(0, 15); return 0; }
    if (option === PR_GET_NAME) { const b = new Uint8Array(16); b.set(this.comm ?? new TextEncoder().encode('weblinux')); this.copyOut(arg, b); return 0; }
    throw errno(E.EINVAL);
  }

  sysUname(buf) {
    const fields = ['Linux', 'weblinux', '6.1.0', '#1 SMP weblinux', 'x86_64', '(none)'];
    const b = new Uint8Array(65 * 6);
    fields.forEach((s, i) => b.set(new TextEncoder().encode(s), i * 65));
    this.copyOut(buf, b);
    return 0;
  }

  sysPrlimit(resource, newp, oldp) {
    if (oldp > 0) {
      const RLIMIT_STACK = 3, RLIMIT_NOFILE = 7;
      let cur = M64, max = M64;
      if (resource === RLIMIT_STACK) cur = 8n << 20n;
      if (resource === RLIMIT_NOFILE) { cur = 1024n; max = 4096n; }
      this.copyOut(oldp, concat(u64le(cur), u64le(max)));
    }
    return 0;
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
    const ms = this.now();
    this.copyOut(tp, concat(u64le(BigInt(Math.floor(ms / 1000))), u64le(BigInt(Math.floor((ms % 1000) * 1e6)))));
    return 0;
  }

  sysGetrandom(buf, len) {
    const b = new Uint8Array(len);
    for (let i = 0; i < len; i++) b[i] = this.random32() & 0xff;
    this.copyOut(buf, b);
    return len;
  }

  sysSysinfo(buf) {
    const b = new Uint8Array(112);
    const dv = new DataView(b.buffer);
    dv.setBigUint64(0, 1000n, true);            // uptime
    dv.setBigUint64(32, 2n << 30n, true);       // totalram
    dv.setBigUint64(40, 1n << 30n, true);       // freeram
    dv.setUint16(80, 1, true);                  // procs
    dv.setUint32(104, 1, true);                 // mem_unit
    this.copyOut(buf, b);
    return 0;
  }
}

export const SIGNAL_NAMES = { 1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 4: 'SIGILL', 5: 'SIGTRAP', 6: 'SIGABRT', 7: 'SIGBUS', 8: 'SIGFPE', 9: 'SIGKILL', 11: 'SIGSEGV', 13: 'SIGPIPE', 14: 'SIGALRM', 15: 'SIGTERM' };

class Errno extends Error {
  constructor(code) { super(`errno ${code}`); this.code = code; }
}
function errno(code) { return new Errno(code); }

export function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

function u64le(v) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
  return b;
}

function concat(...parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const decoder = new TextDecoder();
function utf8(bytes) { return decoder.decode(bytes); }
