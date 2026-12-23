// System calls on files, directories, pipes, terminals and descriptors, and
// waiting for them.
// Methods of Kernel (kernel.js).

import { Socket } from '../sockets.js';
import { PROT_WRITE, PAGE_SIZE } from '../../memory.js';
import * as E from '../errno.js';
import { errno, RegularFile, Directory, Device, DEVICES, Pipe, PipeEnd, S_IFMT, S_IFDIR, S_IFREG, S_IFCHR, S_IFIFO, O_ACCMODE, O_NONBLOCK } from '../files.js';
import { TtyFile, PtyMaster } from '../tty.js';
import {
  AT_FDCWD, AT_SYMLINK_NOFOLLOW, AT_EMPTY_PATH, O_CREAT, O_EXCL, O_TRUNC, O_APPEND, O_DIRECTORY, O_CLOEXEC, u64le, u32le, concat, encoder,
} from '../abi.js';

/** The device a path names, if it is one of ours. */
function devName(path) {
  const m = /^\/dev\/(null|zero|full|random|urandom|tty|ptmx)$/.exec(path);
  return m ? m[1] : null;
}

export class FileCalls {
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
    const same = follow && this.ownFd(p);
    return same ? same.stat() : this.lookup(p, follow || path.endsWith('/')).stat();
  }

  /** The caller's open description that a path such as /dev/fd/3 or /dev/stdin names, or null. */
  ownFd(path) {
    const m = /^\/(?:proc\/(?:self|thread-self)\/fd|dev\/fd)\/(\d+)$/.exec(path.replace(`/proc/${this.proc.pid}/`, '/proc/self/'));
    const std = ['/dev/stdin', '/dev/stdout', '/dev/stderr'].indexOf(path);
    return m || std >= 0 ? this.fd(m ? Number(m[1]) : std) : null;
  }

  /** Open a named pipe: an end waits until the other has been opened. */
  openFifo(path, node, flags) {
    const pipe = (node.pipe ??= new Pipe(node.ino)), call = (this.task.call ??= {});
    const acc = flags & O_ACCMODE, peers = acc ? 'readers' : 'writers';
    if (acc === 1 && flags & O_NONBLOCK && !pipe.readers) throw errno(E.ENXIO);
    if (!call.end) {
      const seen = pipe.opened[peers];
      call.met = () => pipe[peers] > 0 || pipe.opened[peers] !== seen;
      call.end = new PipeEnd(pipe, flags, path, node); // the kernel's giveUp() closes it if the wait ends early
      this.changed();
    }
    if (acc < 2 && !(flags & O_NONBLOCK) && !call.met()) return this.block();
    const { end } = call;
    call.end = null;
    return end;
  }

  sysOpen(dirfd, pathPtr, flags, mode) {
    const path = this.resolve(this.str(pathPtr), dirfd);
    const cloexec = (flags & O_CLOEXEC) !== 0;
    const fl = flags & ~(O_CLOEXEC | O_CREAT | O_EXCL | O_TRUNC);
    const dev = devName(path);
    if (dev === 'ptmx') return this.allocFd(new PtyMaster(this, fl), 0, cloexec);
    if (dev === 'tty') {
      if (!this.proc.tty) throw errno(E.ENXIO);
      return this.allocFd(new TtyFile(this.proc.tty, fl), 0, cloexec);
    }
    if (dev) return this.allocFd(new Device(dev, fl, this), 0, cloexec);
    const same = this.ownFd(path);
    if (same && !(same instanceof RegularFile)) return this.allocFd(same, 0, cloexec);
    const pts = /^\/dev\/pts\/(\d+)$/.exec(path);
    if (pts && this.ttys?.[Number(pts[1])]) return this.allocFd(this.openTty(this.ttys[Number(pts[1])], fl), 0, cloexec);
    // A file is opened anew, with a position of its own.
    const r = same ? { node: same.node } : this.fs.walk(path, !(flags & O_EXCL && flags & O_CREAT) && !(flags & 0o400000 /* O_NOFOLLOW */));
    let node = r.node;
    if (node && flags & O_CREAT && flags & O_EXCL) throw errno(E.EEXIST);
    if (!node) {
      if (!(flags & O_CREAT)) throw errno(E.ENOENT);
      if (!r.parent) throw errno(E.ENOENT);
      node = this.fs.create(path, mode & ~this.proc.umask, r); // where a dangling link leads, too
    } else if (node.isLink) throw errno(E.ELOOP);
    const acc = flags & O_ACCMODE;
    if (node.isDir) {
      if (acc !== 0 || flags & O_CREAT) throw errno(E.EISDIR);
      return this.allocFd(new Directory(path, node, fl), 0, cloexec);
    }
    if (flags & O_DIRECTORY) throw errno(E.ENOTDIR);
    if ((node.mode & S_IFMT) === S_IFIFO) return this.allocFd(this.openFifo(path, node, fl), 0, cloexec);
    if (!node.isFile) throw errno(E.ENXIO); // sockets, and device nodes from the image
    if (flags & O_TRUNC && acc !== 0) node.truncate(0);
    return this.allocFd(new RegularFile(same ? same.path : path, node, fl), 0, cloexec);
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
    return f.write(this, (this.task.call ??= {}).data ??= this.copyIn(buf, len)); // copied once, however often it blocks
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
    if (!(inp instanceof RegularFile)) throw errno(offPtr > 0 ? E.ESPIPE : E.EINVAL); // programs then copy it themselves
    const off = offPtr > 0 ? Number(this.readU64(offPtr)) : inp.pos;
    const data = inp.pread(Math.min(count, 1 << 20), off);
    // The write may block, to be tried again, or take less: only what went is passed.
    const n = data.length ? out.write(this, data) : 0;
    if (offPtr > 0) this.copyOut(offPtr, u64le(BigInt(off + n))); else inp.pos = off + n;
    return n;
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
    return this.sysStat(this.resolve(path, dirfd), buf, !(flags & AT_SYMLINK_NOFOLLOW) || path.endsWith('/'));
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
    const st = (this.ownFd(p) ?? this.lookup(p)).stat();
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
    const name = this.str(pathPtr), path = this.resolve(name, dirfd);
    if (flags & AT_REMOVEDIR && /(^|\/)\.\/*$/.test(name)) throw errno(E.EINVAL);
    if (flags & AT_REMOVEDIR) this.fs.rmdir(path);
    else this.fs.unlink(path);
    return 0;
  }

  sysRename(olddir, oldPtr, newdir, newPtr, flags) {
    const RENAME_NOREPLACE = 1, RENAME_EXCHANGE = 2;
    if (flags & ~RENAME_NOREPLACE) throw errno(flags & RENAME_EXCHANGE ? E.EINVAL : E.EINVAL);
    // With no links on the way, so that a directory's move into itself shows.
    const real = (path) => this.realpath(path.replace(/\/[^/]*$/, '')).replace(/\/$/, '') + path.slice(path.lastIndexOf('/'));
    const from = real(this.resolve(this.str(oldPtr), olddir)), to = real(this.resolve(this.str(newPtr), newdir));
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
    if (to < 0 || to >= this.proc.maxFds[0] || flags & ~O_CLOEXEC) throw errno(E.EBADF);
    this.installFd(this.proc, to, f, (flags & O_CLOEXEC) !== 0);
    return to;
  }

  sysPipe(ptr, flags) {
    if (flags & ~(O_CLOEXEC | O_NONBLOCK | 0o40000)) throw errno(E.EINVAL);
    const pipe = new Pipe(this.nextIno++);
    const cloexec = (flags & O_CLOEXEC) !== 0;
    const r = this.allocFd(new PipeEnd(pipe, flags & O_NONBLOCK), 0, cloexec);
    const w = this.allocFd(new PipeEnd(pipe, 1 /* O_WRONLY */ | flags & O_NONBLOCK), 0, cloexec);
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
      case 0: case 1030: if (arg < 0 || arg >= this.proc.maxFds[0]) throw errno(E.EINVAL); return this.allocFd(f, arg, cmd === 1030); // F_DUPFD, F_DUPFD_CLOEXEC
      case 1: return slot.cloexec ? 1 : 0;
      case 2: slot.cloexec = (arg & 1) !== 0; return 0;
      case 3: return f.flags;
      case 4: { const CHANGEABLE = O_APPEND | O_NONBLOCK; f.flags = (f.flags & ~CHANGEABLE) | (arg & CHANGEABLE); return 0; }
      case 5: case 6: case 7: case 36: case 37: case 38: return this.recordLock(f, cmd, arg);
      case 1031: case 1032: if (!(f instanceof PipeEnd)) throw errno(E.EBADF); return 65536; // F_SETPIPE_SZ, F_GETPIPE_SZ
      default: throw errno(E.EINVAL);
    }
  }

  /** flock: a lock on a whole file, held by an open description. */
  sysFlock(fd, op) {
    const LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
    const f = this.fd(fd);
    if (!f.node) return 0;
    const held = (f.node.flocks ??= new Map()); // description -> whether it alone may hold it
    if (op & LOCK_UN) held.delete(f);
    else if ([...held].some(([d, alone]) => d !== f && (alone || op & LOCK_EX))) {
      if (op & LOCK_NB) throw errno(E.EAGAIN);
      return this.block();
    } else held.set(f, (op & LOCK_EX) !== 0);
    this.changed();
    return 0;
  }

  /** fcntl's locks on part of a file, held by a process or, for the F_OFD_ commands, by an open description. */
  recordLock(f, cmd, arg) {
    const F_WRLCK = 1, F_UNLCK = 2, ofd = cmd >= 36, what = ofd ? cmd - 31 : cmd; // 5 F_GETLK, 6 F_SETLK, 7 F_SETLKW
    const b = this.copyIn(arg, 32), dv = new DataView(b.buffer);
    const { node } = f, owner = ofd ? f : this.proc;
    if (!node) throw errno(E.EINVAL);
    const type = dv.getInt16(0, true), len = Number(dv.getBigInt64(16, true));
    const at = [0, f.pos, node.size][dv.getInt16(2, true)] + Number(dv.getBigInt64(8, true));
    const start = Math.min(at, at + len), end = len ? Math.max(at, at + len) : Infinity;
    if (!(start >= 0) || type < 0 || type > F_UNLCK) throw errno(E.EINVAL);
    const locks = (node.locks ??= []);
    const other = type !== F_UNLCK && locks.find((l) => l.owner !== owner && l.start < end && start < l.end && (type === F_WRLCK || l.type === F_WRLCK));
    if (what === 5) {
      if (other) {
        dv.setInt16(2, 0, true);
        dv.setBigInt64(8, BigInt(other.start), true);
        dv.setBigInt64(16, other.end === Infinity ? 0n : BigInt(other.end - other.start), true);
        dv.setInt32(24, other.owner.pid ?? -1, true);
      }
      dv.setInt16(0, other ? other.type : F_UNLCK, true);
      this.copyOut(arg, b);
      return 0;
    }
    if (other) {
      if (what === 6) throw errno(E.EAGAIN);
      return this.block();
    }
    // What the owner had is replaced where the two overlap.
    node.locks = locks.flatMap((l) => (l.owner !== owner ? [l] : [{ ...l, end: Math.min(l.end, start) }, { ...l, start: Math.max(l.start, end) }].filter((p) => p.start < p.end)));
    if (type !== F_UNLCK) node.locks.push({ owner, type, start, end });
    this.changed();
    return 0;
  }

  /** `owner` closed the file, which ends its locks on it. */
  dropLocks(node, owner) {
    const left = node.locks.filter((l) => l.owner !== owner);
    if (left.length !== node.locks.length) { node.locks = left; this.changed(); }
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
}
