// Open file descriptions: what a file descriptor refers to.
//
// A description is shared by every descriptor duplicated from it, in this
// process and in children created by fork, so it holds the file offset and
// status flags. `refs` counts those descriptors; the last close calls
// `release`. Reads and writes that must wait throw BLOCK, and the kernel
// retries the system call when something changes (see kernel.js).

import * as E from './errno.js';

export const BLOCK = Symbol('block');
/** Thrown by a filesystem whose contents are still on their way (imagefs.js): the system call waits for `promise`, then runs again. */
export class Pending {
  constructor(promise) { this.promise = promise; }
}

export class Errno extends Error {
  constructor(code) { super(`errno ${code}`); this.code = code; }
}
export const errno = (code) => new Errno(code);

export const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFCHR = 0o020000, S_IFLNK = 0o120000, S_IFIFO = 0o010000;
export const O_ACCMODE = 3, O_WRONLY = 1, O_RDWR = 2, O_NONBLOCK = 0o4000, O_APPEND = 0o2000;
export const POLLIN = 1, POLLOUT = 4, POLLERR = 8, POLLHUP = 16, POLLNVAL = 32;
const PIPE_BUF = 4096, PIPE_SIZE = 65536;

export class OpenFile {
  constructor(flags = 0) {
    this.flags = flags;
    this.refs = 0;
  }
  get readable() { return (this.flags & O_ACCMODE) !== O_WRONLY; }
  get writable() { return (this.flags & O_ACCMODE) !== 0; }
  read() { throw errno(E.EINVAL); }
  write() { throw errno(E.EINVAL); }
  seek() { throw errno(E.ESPIPE); }
  stat() { return { mode: S_IFCHR | 0o666, size: 0 }; }
  poll() { return POLLIN | POLLOUT; }
  release(k) {
    if (this.node?.flocks?.delete(this)) k.changed();
    if (this.node?.locks) k.dropLocks(this.node, this);
  }
}

/** A regular file: an inode of the filesystem (see vfs.js). */
export class RegularFile extends OpenFile {
  constructor(path, node, flags) {
    super(flags);
    this.path = path;
    this.node = node;
    this.pos = 0;
  }
  read(k, len) {
    const out = this.pread(len, this.pos);
    this.pos += out.length;
    return out;
  }
  pread(len, off) {
    const d = this.node.contents();
    return d.subarray(Math.min(off, d.length), Math.min(off + Math.max(0, len), d.length));
  }
  write(k, bytes) {
    if (this.flags & O_APPEND) this.pos = this.node.size;
    const n = this.pwrite(bytes, this.pos);
    this.pos += n;
    return n;
  }
  pwrite(bytes, off) {
    if (off + bytes.length > MAX_FILE) throw errno(E.EFBIG);
    return this.node.write(off, bytes);
  }
  seek(off, whence) {
    const size = this.node.contents().length;
    const base = whence === 0 ? 0 : whence === 1 ? this.pos : whence === 2 ? size : whence === 3 ? 0 : whence === 4 ? size : NaN;
    if (whence === 3 || whence === 4) { if (off >= size) throw errno(E.ENXIO); return whence === 3 ? off : size; }
    if (Number.isNaN(base) || base + off < 0) throw errno(E.EINVAL);
    return (this.pos = base + off);
  }
  stat() { return this.node.stat(); }
}
const MAX_FILE = 1 << 30;

export class Directory extends OpenFile {
  constructor(path, node, flags) {
    super(flags);
    this.path = path;
    this.node = node;
    this.entries = null;
    this.pos = 0;
  }
  read() { throw errno(E.EISDIR); }
  seek(off, whence) {
    if (whence !== 0 || off < 0) throw errno(E.EINVAL);
    if (off === 0) this.entries = null;
    this.pos = off;
    return off;
  }
  stat() { return this.node.stat(); }
}

/** /dev/null, /dev/zero, /dev/full, /dev/urandom. */
export class Device extends OpenFile {
  constructor(name, flags, k) {
    super(flags);
    this.name = name;
    this.k = k;
  }
  read(k, len) {
    len = Math.min(len, 1 << 20);
    if (this.name === 'null') return new Uint8Array(0);
    if (this.name === 'urandom' || this.name === 'random') return k.randomBytes(len);
    return new Uint8Array(len);
  }
  write(k, bytes) {
    if (this.name === 'full') throw errno(E.ENOSPC);
    return bytes.length;
  }
  seek() { return 0; }
  stat() { return { mode: S_IFCHR | 0o666, size: 0, rdev: DEVICES[this.name], ino: DEVICES[this.name] }; }
}
export const DEVICES = { null: 0x103, zero: 0x105, full: 0x107, random: 0x108, urandom: 0x109, tty: 0x500, ptmx: 0x502 };

/** Fixed input bytes, as the host's standard input. */
export class Source extends OpenFile {
  /**
   * @param {Uint8Array} [data] what is there to read from the start
   * @param {object} [opts]
   * @param {boolean} [opts.open] more arrives later through push(), until end()
   */
  constructor(data = new Uint8Array(0), { open = false } = {}) {
    super(0);
    this.data = data;
    this.pos = 0;
    this.open = open;
    /** Set by the kernel: called when data arrives or the stream ends. */
    this.onChange = null;
  }
  push(bytes) {
    if (!this.open) throw new Error('push after end');
    const rest = this.data.subarray(this.pos);
    this.data = new Uint8Array(rest.length + bytes.length);
    this.data.set(rest);
    this.data.set(bytes, rest.length);
    this.pos = 0;
    this.onChange?.();
  }
  end() { this.open = false; this.onChange?.(); }
  read(k, len) {
    if (this.pos >= this.data.length && this.open && len > 0) {
      if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      throw BLOCK;
    }
    const out = this.data.subarray(this.pos, this.pos + Math.max(0, len));
    this.pos += out.length;
    return out;
  }
  stat() { return { mode: S_IFIFO | 0o600, size: 0, ino: 2 }; }
  poll() { return this.pos < this.data.length || !this.open ? POLLIN : 0; }
}

/** Output to the host, as standard output or standard error. */
export class Sink extends OpenFile {
  constructor(fd, output) {
    super(O_WRONLY);
    this.fd = fd;
    this.output = output;
  }
  write(k, bytes) {
    if (bytes.length) this.output(this.fd, bytes.slice());
    return bytes.length;
  }
  stat() { return { mode: S_IFIFO | 0o600, size: 0, ino: 2 + this.fd }; }
  poll() { return POLLOUT; }
}

export class Pipe {
  constructor(ino) {
    this.ino = ino;
    this.chunks = [];
    this.size = 0;
    this.readers = 0;
    this.writers = 0;
    this.opened = { readers: 0, writers: 0 }; // how often, for a named pipe's open to see an end come and go
  }
}

/** One end of a pipe, or with O_RDWR both ends of a named one, whose inode is `node`. */
export class PipeEnd extends OpenFile {
  constructor(pipe, flags, path, node = null) {
    super(flags);
    this.pipe = pipe;
    this.path = path;
    this.node = node;
    if (this.readable) { pipe.readers++; pipe.opened.readers++; }
    if (this.writable) { pipe.writers++; pipe.opened.writers++; }
  }
  read(k, len) {
    if (!this.readable) throw errno(E.EBADF);
    const p = this.pipe;
    if (!p.size) {
      if (!p.writers || len === 0) return new Uint8Array(0);
      if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      throw BLOCK;
    }
    const n = Math.min(len, p.size);
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = p.chunks[0];
      const take = Math.min(c.length, n - o);
      out.set(c.subarray(0, take), o);
      o += take;
      if (take === c.length) p.chunks.shift(); else p.chunks[0] = c.subarray(take);
    }
    p.size -= n;
    k.changed();
    return out;
  }
  write(k, bytes) {
    if (!this.writable) throw errno(E.EBADF);
    return k.transfer(bytes.length, (done) => this.put(k, bytes.subarray(done)));
  }
  put(k, bytes) {
    const p = this.pipe;
    if (!p.readers) { k.signalTask(k.task, 13); throw errno(E.EPIPE); }
    const space = PIPE_SIZE - p.size;
    // Writes of up to PIPE_BUF bytes are atomic.
    if (space < Math.min(bytes.length, PIPE_BUF) || (!space && bytes.length)) {
      if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      throw BLOCK;
    }
    const n = Math.min(space, bytes.length);
    if (n) { p.chunks.push(bytes.slice(0, n)); p.size += n; k.changed(); }
    return n;
  }
  stat() { return this.node?.stat() ?? { mode: S_IFIFO | 0o600, size: this.pipe.size, ino: this.pipe.ino, dev: 12 }; }
  poll() {
    const p = this.pipe;
    return (this.writable ? (p.readers ? 0 : POLLERR) | (PIPE_SIZE - p.size >= PIPE_BUF || !p.readers ? POLLOUT : 0) : 0) |
      (this.readable ? (p.size ? POLLIN : 0) | (p.writers ? 0 : POLLHUP) : 0);
  }
  release(k) {
    const p = this.pipe;
    if (this.readable) p.readers--;
    if (this.writable) p.writers--;
    if (!p.readers && !p.writers) { p.chunks = []; p.size = 0; } // a named pipe starts empty again
    k.changed();
  }
}
