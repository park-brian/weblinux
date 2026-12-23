// node's `fs` binding (and fs_dir and what of `modules` reads files) on the
// kernel's system calls. The kernel's files are in memory, so an
// asynchronous operation is done at once and completes in a later turn of the
// loop, unless it may wait: a read of a pipe or terminal.

import { TextDecoder } from './browser.js';
import { sys, pathCall, putPath, putString, getString, getCString, u8, dv, DATA, BUF, BUF_SIZE, enc } from './sys.js';
import * as C from './channel.js';
import { complete, ref, unref, watch, POLLIN, POLLOUT } from './loop.js';
import { uvError, uvName } from './errors.js';

const AT_FDCWD = -100, O_CLOEXEC = 0o2000000, O_APPEND = 0o2000;
const EAGAIN = -11, ENOENT = -2, EXDEV = -18, EEXIST = -17, EISDIR = -21, ENOTDIR = -20, ENOTEMPTY = -39;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;

/** Thrown by an operation: an errno, and the call and paths for the message. */
class Failed { constructor(errno, syscall, path, dest) { this.errno = errno; this.syscall = syscall; this.path = path; this.dest = dest; } }
const text = (p) => (typeof p === 'string' ? p : p === undefined ? undefined : new TextDecoder().decode(p));
function check(r, syscall, path, dest) { if (r < 0) throw new Failed(r, syscall, path, dest); return r; }
const error = (f) => uvError(f.errno, f.syscall, undefined, text(f.path), text(f.dest));

export function fsBinding({ Buffer, facts }) {
  const kUsePromises = Symbol.for('node:fs_use_promises');
  const buf = () => Buffer();
  class FSReqCallback {
    constructor(bigint) { this.bigint = bigint; }
  }
  const b = { FSReqCallback, kUsePromises };
  const statValues = new Float64Array(36), bigintStatValues = new BigInt64Array(36);
  const statFsValues = new Float64Array(7), bigintStatFsValues = new BigInt64Array(7);

  /**
   * An operation of the binding: called with `n` arguments it runs at once,
   * with a request after them it completes through that. `fn(...args, extra)`
   * throws Failed.
   */
  const op = (name, n, fn) => {
    b[name] = function (...args) {
      const req = args[n];
      if (req === undefined) {
        try { return fn(...args); } catch (e) {
          if (!(e instanceof Failed)) throw e;
          if (args[n + 1] === SILENT || quiet(name, args, n, e)) return undefined;
          throw error(e);
        }
      }
      let result, failure = null;
      try { result = fn(...args.slice(0, n)); if (ArrayBuffer.isView(result) && (result === statValues || result === bigintStatValues || result === statFsValues || result === bigintStatFsValues)) result = result.slice(); } catch (e) {
        if (!(e instanceof Failed)) throw e;
        if (e.errno === EAGAIN && e.retry) return later(req, e.retry);
        failure = error(e);
      }
      return settle(req, failure, result);
    };
  };
  const SILENT = {};
  // stat(path, bigint, undefined, throwIfNoEntry), fstat(fd, bigint, undefined, shouldNotThrow)
  const quiet = (name, args, n, e) => ((name === 'stat' || name === 'lstat') && args[n + 1] === false && (e.errno === ENOENT || e.errno === ENOTDIR)) || (name === 'fstat' && args[n + 1] === true);
  const settle = (req, failure, result) => {
    if (req === kUsePromises) return failure ? rejectLater(failure) : new Promise((resolve) => { ref(); complete(() => { unref(); resolve(result); }); });
    ref();
    complete(() => { unref(); if (failure) req.oncomplete(failure); else if (result === undefined) req.oncomplete(null); else req.oncomplete(null, result); });
    return undefined;
  };
  const rejectLater = (e) => new Promise((_, reject) => { ref(); complete(() => { unref(); reject(e); }); });
  /** Wait for a descriptor to be ready, then do the operation again. */
  const later = (req, { fd, events, again }) => {
    let resolve, reject, promise;
    if (req === kUsePromises) promise = new Promise((a, c) => { resolve = a; reject = c; });
    else { resolve = (r) => req.oncomplete(null, r); reject = (e) => req.oncomplete(e); }
    ref();
    watch(fd, events, () => {
      let r;
      try { r = again(); } catch (e) {
        if (!(e instanceof Failed)) throw e;
        if (e.errno === EAGAIN) return;
        watch(fd, 0); unref(); reject(error(e)); return;
      }
      watch(fd, 0); unref(); resolve(r);
    });
    return promise;
  };

  // ---- descriptors ----

  const open = (path, flags, mode) => { putPath(DATA, path); return check(sys(257, AT_FDCWD, DATA, flags | O_CLOEXEC, mode), 'open', path); };
  const close = (fd) => check(sys(3, fd), 'close');
  op('access', 2, (path, mode) => { check(pathCall(21, path, mode), 'access', path); });
  b.existsSync = (path) => pathCall(21, path, 0) === 0;
  op('open', 3, open);
  op('close', 1, (fd) => { close(fd); });

  /** Read into `buffer`; `position` below 0 or null means the file's own. */
  const readInto = (fd, buffer, offset, length, position, wait) => {
    const at = position === null || position === undefined || position < 0 ? -1 : Number(position);
    const view = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let total = 0;
    do {
      const want = Math.min(BUF_SIZE, length - total);
      let n = at >= 0 ? sys(17, fd, BUF, want, at + total) : sys(wait ? 0 : C.HOST_READ, fd, BUF, want);
      if (n < 0) {
        if (total) break;
        const f = new Failed(n, 'read');
        if (n === EAGAIN) f.retry = { fd, events: POLLIN, again: () => readInto(fd, buffer, offset, length, position, false) };
        throw f;
      }
      if (n) view.set(u8.subarray(BUF, BUF + n), offset + total);
      total += n;
      if (n < want) break;
    } while (total < length);
    return total;
  };
  b.read = function (fd, buffer, offset, length, position, req) {
    try {
      const n = readInto(fd, buffer, offset, length, position, req === undefined);
      return req === undefined ? n : settle(req, null, n);
    } catch (e) {
      if (!(e instanceof Failed)) throw e;
      if (req === undefined) throw error(e);
      return e.retry ? later(req, e.retry) : settle(req, error(e));
    }
  };
  op('readBuffers', 3, (fd, buffers, position) => {
    let total = 0;
    for (const x of buffers) {
      const n = readInto(fd, x, 0, x.byteLength, typeof position === 'number' && position >= 0 ? position + total : null, true);
      total += n;
      if (n < x.byteLength) break;
    }
    return total;
  });
  const writeBytes = (fd, bytes, position) => {
    const at = position === null || position === undefined || position < 0 ? -1 : Number(position);
    let total = 0;
    do {
      const part = bytes.subarray(total, total + BUF_SIZE);
      u8.set(part, BUF);
      const n = at >= 0 ? sys(18, fd, BUF, part.length, at + total) : sys(1, fd, BUF, part.length);
      check(n, 'write');
      total += n;
    } while (total < bytes.length);
    return total;
  };
  const viewOf = (x, offset = 0, length = x.byteLength - offset) => new Uint8Array(x.buffer, x.byteOffset + offset, length);
  op('writeBuffer', 5, (fd, buffer, offset, length, position) => writeBytes(fd, viewOf(buffer, offset ?? 0, length ?? buffer.byteLength - (offset ?? 0)), position));
  op('writeBuffers', 3, (fd, buffers, position) => {
    let total = 0;
    for (const x of buffers) total += writeBytes(fd, viewOf(x), typeof position === 'number' && position >= 0 ? position + total : null);
    return total;
  });
  op('writeString', 4, (fd, s, position, encoding) => writeBytes(fd, encoding && encoding !== 'utf8' && encoding !== 'utf-8' ? buf().from(s, encoding) : enc.encode(s), position));

  /** A whole file's bytes, in the shared memory if they fit: [where, length], or null if the kernel must be asked piece by piece. */
  const readWhole = (path) => {
    putPath(DATA, path);
    const n = sys(C.HOST_READ_FILE, DATA, BUF, BUF_SIZE);
    if (n === EAGAIN || n > BUF_SIZE) return null;
    return check(n, 'open', path);
  };
  const readAll = (fd) => {
    const parts = [];
    for (;;) {
      const n = check(sys(0, fd, BUF, BUF_SIZE), 'read');
      if (!n) break;
      parts.push(u8.slice(BUF, BUF + n));
    }
    return buf().concat(parts);
  };
  b.readFileUtf8 = function (path, flags) {
    try {
      if (typeof path === 'number') return readAll(path).utf8Slice();
      if (!(flags & 0o1103)) {
        const n = readWhole(path);
        if (n !== null) return getString(BUF, n);
      }
      const fd = open(path, flags, 0o666);
      try { return readAll(fd).utf8Slice(); } finally { sys(3, fd); }
    } catch (e) {
      if (e instanceof Failed) throw error(e.errno === EISDIR ? new Failed(EISDIR, 'read') : e);
      throw e;
    }
  };
  b.writeFileUtf8 = function (path, data, flag, mode) {
    try {
      const bytes = enc.encode(data);
      if (typeof path === 'number') { writeBytes(path, bytes, null); return; }
      if (bytes.length <= BUF_SIZE) {
        putPath(DATA, path);
        u8.set(bytes, BUF);
        check(sys(C.HOST_WRITE_FILE, DATA, flag, mode, BUF, bytes.length), 'open', path);
        return;
      }
      const fd = open(path, flag, mode);
      try { writeBytes(fd, bytes, null); } finally { sys(3, fd); }
    } catch (e) { throw e instanceof Failed ? error(e) : e; }
  };
  op('fdatasync', 1, (fd) => { check(sys(75, fd), 'fdatasync'); });
  op('fsync', 1, (fd) => { check(sys(74, fd), 'fsync'); });
  op('ftruncate', 2, (fd, len) => { check(sys(77, fd, len), 'ftruncate'); });

  // ---- what files are ----

  /** struct stat at `at` as the fields of node's stat array, from `o`. */
  const putStat = (out, at, o = 0) => {
    const big = out instanceof BigInt64Array, n = big ? (x) => BigInt(x) : (x) => x;
    const q = (i) => (big ? dv.getBigInt64(at + i, true) : Number(dv.getBigInt64(at + i, true)));
    out[o] = q(0); out[o + 1] = n(dv.getUint32(at + 24, true)); out[o + 2] = q(16);
    out[o + 3] = n(dv.getUint32(at + 28, true)); out[o + 4] = n(dv.getUint32(at + 32, true)); out[o + 5] = q(40);
    out[o + 6] = q(56); out[o + 7] = q(8); out[o + 8] = q(48); out[o + 9] = q(64);
    for (let i = 0; i < 4; i++) { const t = at + (i === 3 ? 104 : 72 + 16 * i); out[o + 10 + 2 * i] = big ? dv.getBigInt64(t, true) : Number(dv.getBigInt64(t, true)); out[o + 11 + 2 * i] = big ? dv.getBigInt64(t + 8, true) : Number(dv.getBigInt64(t + 8, true)); }
    return out;
  };
  const values = (big) => (big ? bigintStatValues : statValues);
  const ST = DATA + 8192;
  op('stat', 2, (path, big) => { check(pathCall(4, path, ST), 'stat', path); return putStat(values(big), ST); });
  op('lstat', 2, (path, big) => { check(pathCall(6, path, ST), 'lstat', path); return putStat(values(big), ST); });
  op('fstat', 2, (fd, big) => { check(sys(5, fd, ST), 'fstat'); return putStat(values(big), ST); });
  op('statfs', 2, (path, big) => {
    check(pathCall(137, path, ST), 'statfs', path);
    const out = big ? bigintStatFsValues : statFsValues;
    [0, 8, 16, 24, 32, 40, 48].forEach((o, i) => { const v = dv.getBigInt64(ST + o, true); out[i] = big ? v : Number(v); });
    return out;
  });
  b.statValues = statValues; b.bigintStatValues = bigintStatValues; b.statFsValues = statFsValues; b.bigintStatFsValues = bigintStatFsValues;
  b.kFsStatsFieldsNumber = 18;
  b.internalModuleStat = (...a) => pathCall(C.HOST_STAT_KIND, a[a.length - 1]);

  const encode = (s, encoding) => (encoding === 'buffer' ? buf().from(s) : encoding && encoding !== 'utf8' && encoding !== 'utf-8' ? buf().from(s).toString(encoding) : s);
  op('readlink', 2, (path, encoding) => { const n = check(pathCall(89, path, BUF, 4096), 'readlink', path); return encode(getString(BUF, n), encoding); });
  const realpath = (path) => {
    let done = '', rest = text(path), links = 0;
    if (!rest.startsWith('/')) { const n = sys(79, BUF, 4096); rest = `${getString(BUF, n - 1)}/${rest}`; }
    const parts = rest.split('/').filter(Boolean);
    while (parts.length) {
      const p = parts.shift();
      if (p === '.') continue;
      if (p === '..') { done = done.slice(0, done.lastIndexOf('/')); continue; }
      const next = `${done}/${p}`;
      check(pathCall(6, next, ST), 'realpath', path);
      const kind = dv.getUint32(ST + 24, true) & S_IFMT;
      if (kind === S_IFLNK) {
        if (++links > 40) throw new Failed(-40, 'realpath', path);
        const target = getString(BUF, check(pathCall(89, next, BUF, 4096), 'realpath', path));
        if (target.startsWith('/')) done = '';
        parts.unshift(...target.split('/').filter(Boolean));
      } else { if (parts.length && kind !== S_IFDIR) throw new Failed(ENOTDIR, 'realpath', path); done = next; }
    }
    return done || '/';
  };
  op('realpath', 2, (path, encoding) => encode(realpath(path), encoding));

  /** A directory's entries: [names, types], types as uv_dirent_t's. */
  const DT = { 8: 1, 4: 2, 10: 3, 1: 4, 12: 5, 2: 6, 6: 7 };
  const list = (path) => {
    putPath(DATA, path);
    const fd = check(sys(257, AT_FDCWD, DATA, 0o200000 | O_CLOEXEC, 0), 'scandir', path);
    const names = [], types = [];
    try {
      for (;;) {
        const n = check(sys(217, fd, BUF, 65536), 'scandir', path);
        if (!n) break;
        for (let o = 0; o < n;) {
          const name = getCString(BUF + o + 19);
          if (name !== '.' && name !== '..') { names.push(name); types.push(DT[u8[BUF + o + 18]] ?? 0); }
          o += dv.getUint16(BUF + o + 16, true);
        }
      }
    } finally { sys(3, fd); }
    return [names, types];
  };
  op('readdir', 3, (path, encoding, withTypes) => {
    const [names, types] = list(path);
    const order = names.map((_, i) => i).sort((i, j) => (names[i] < names[j] ? -1 : 1));
    const out = order.map((i) => encode(names[i], encoding));
    return withTypes ? [out, order.map((i) => types[i])] : out;
  });
  const dir = (path, encoding) => {
    let [names, types] = list(path), at = 0, closed = false;
    return {
      read(enc2, count, req) {
        const out = [];
        for (; at < names.length && out.length < 2 * count; at++) out.push(encode(names[at], enc2), types[at]);
        const r = out.length ? out : null;
        return req === undefined ? r : settle(req, null, r);
      },
      close(req) { closed = true; return req === undefined ? undefined : settle(req, null); },
    };
  };
  const dirs = {};
  dirs.opendir = function (path, encoding, req) {
    let h = null, failure = null;
    try { h = dir(path, encoding); } catch (e) { if (!(e instanceof Failed)) throw e; e.syscall = 'opendir'; failure = error(e); }
    if (req === undefined) { if (failure) throw failure; return h; }
    return settle(req, failure, h);
  };
  dirs.opendirSync = (path) => dirs.opendir(path);

  // ---- changes ----

  op('rename', 2, (from, to) => { const p = putPath(DATA, from); putPath(p, to); check(sys(82, DATA, p), 'rename', from, to); });
  op('link', 2, (from, to) => { const p = putPath(DATA, from); putPath(p, to); check(sys(86, DATA, p), 'link', from, to); });
  op('symlink', 3, (target, path) => { const p = putPath(DATA, target); putPath(p, path); check(sys(88, DATA, p), 'symlink', target, path); });
  op('unlink', 1, (path) => { check(pathCall(87, path), 'unlink', path); });
  op('rmdir', 1, (path) => { check(pathCall(84, path), 'rmdir', path); });
  op('chmod', 2, (path, mode) => { check(pathCall(90, path, mode), 'chmod', path); });
  op('fchmod', 2, (fd, mode) => { check(sys(91, fd, mode), 'fchmod'); });
  op('chown', 3, (path, u, g) => { check(pathCall(92, path, u, g), 'chown', path); });
  op('fchown', 3, (fd, u, g) => { check(sys(93, fd, u, g), 'fchown'); });
  op('lchown', 3, (path, u, g) => { check(pathCall(94, path, u, g), 'lchown', path); });
  const times = (at, a, m) => [a, m].forEach((t, i) => {
    const s = Math.floor(t);
    dv.setBigInt64(at + 16 * i, BigInt(s), true); dv.setBigInt64(at + 16 * i + 8, BigInt(Math.floor((t - s) * 1e6) * 1000), true);
  });
  op('utimes', 3, (path, a, m) => { putPath(DATA, path); times(ST, a, m); check(sys(280, AT_FDCWD, DATA, ST, 0), 'utime', path); });
  op('lutimes', 3, (path, a, m) => { putPath(DATA, path); times(ST, a, m); check(sys(280, AT_FDCWD, DATA, ST, 0x100), 'lutime', path); });
  op('futimes', 3, (fd, a, m) => { times(ST, a, m); check(sys(280, fd, 0, ST, 0), 'futime'); });
  op('mkdir', 3, (path, mode, recursive) => {
    if (!recursive) { check(pathCall(83, path, mode), 'mkdir', path); return undefined; }
    let p = text(path).replace(/\/+$/, '') || '/', first;
    const make = (q) => {
      const r = pathCall(83, q, mode);
      if (r === 0) { first ??= q; if (q.length < first.length) first = q; return; }
      if (r === ENOENT) {
        const up = q.lastIndexOf('/') > 0 ? q.slice(0, q.lastIndexOf('/')) : null;
        if (up === null) throw new Failed(r, 'mkdir', path);
        make(up); make(q); return;
      }
      const kind = pathCall(C.HOST_STAT_KIND, q);
      if (kind !== 1) throw new Failed(r === EEXIST && q !== p ? ENOTDIR : r, 'mkdir', path);
    };
    make(p);
    return first;
  });
  op('mkdtemp', 2, (prefix, encoding) => {
    const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    for (;;) {
      const path = text(prefix) + Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => letters[x % 62]).join('');
      const r = pathCall(83, path, 0o700);
      if (r === EEXIST) continue;
      check(r, 'mkdtemp', `${text(prefix)}XXXXXX`);
      return encode(path, encoding);
    }
  });
  const copyFile = (src, dest, mode) => {
    const from = (() => { try { return open(src, 0, 0); } catch (e) { e.syscall = 'copyfile'; e.dest = dest; throw e; } })();
    try {
      check(sys(5, from, ST), 'copyfile', src, dest);
      const perm = dv.getUint32(ST + 24, true);
      if ((perm & S_IFMT) === S_IFDIR) throw new Failed(EISDIR, 'copyfile', src, dest);
      putPath(DATA, dest);
      const to = check(sys(257, AT_FDCWD, DATA, 0o101 | O_CLOEXEC | (mode & 1 ? 0o200 : 0o1000), perm & 0o7777), 'copyfile', src, dest);
      try { while (check(sys(40, to, from, 0, 1 << 20), 'copyfile', src, dest) > 0); } finally { sys(3, to); }
      check(sys(3, from), 'copyfile');
    } catch (e) { sys(3, from); throw e; }
  };
  op('copyFile', 3, copyFile);

  // fs.cpSync's pieces
  b.cpSyncCheckPaths = (src, dest, dereference, recursive) => {
    const st = (p) => { const r = pathCall(dereference ? 4 : 6, p, ST); return r < 0 ? null : dv.getUint32(ST + 24, true) & S_IFMT; };
    const s = st(src), d = st(dest);
    if (s === null) throw error(new Failed(ENOENT, 'cp', src, dest));
    const bad = (code, message) => Object.assign(new Error(message), { code });
    if (s === S_IFDIR && !recursive) throw bad('ERR_FS_EISDIR', `Recursive option not enabled, cannot copy a directory: ${src}`);
    if (d !== null && s === S_IFDIR && d !== S_IFDIR) throw bad('ERR_FS_CP_DIR_TO_NON_DIR', `Cannot overwrite non-directory ${dest} with directory ${src}`);
    if (d !== null && s !== S_IFDIR && d === S_IFDIR) throw bad('ERR_FS_CP_NON_DIR_TO_DIR', `Cannot overwrite directory ${dest} with non-directory ${src}`);
    if (s === S_IFDIR && `${dest}/`.startsWith(`${src}/`)) throw bad('ERR_FS_CP_EINVAL', `Cannot copy ${src} to a subdirectory of self ${dest}`);
    const up = dest.slice(0, dest.lastIndexOf('/'));
    if (up) b.mkdir(up, 0o777, true);
  };
  b.cpSyncOverrideFile = (src, dest, mode) => { pathCall(87, dest); b.copyFile(src, dest, mode); };
  b.cpSyncCopyDir = (src, dest, force, dereference, errorOnExist, verbatim, preserve) => {
    const walk = (s, d) => {
      b.mkdir(d, 0o777, true);
      const [names, types] = list(s);
      names.forEach((name, i) => {
        const x = `${s}/${name}`, y = `${d}/${name}`;
        if (types[i] === 2) walk(x, y);
        else if (types[i] === 3 && !dereference) { const t = b.readlink(x); pathCall(87, y); b.symlink(verbatim || t.startsWith('/') ? t : `${realpath(s)}/${t}`, y, 0); }
        else if (force || pathCall(21, y, 0) < 0) b.copyFile(x, y, 0);
        else if (errorOnExist) throw error(new Failed(EEXIST, 'cp', x, y));
      });
    };
    walk(src, dest);
  };

  // ---- file handles (fs.promises) ----

  const { close: closeOp } = b;
  class FileHandle {
    #fd;
    constructor(fd) { this.#fd = fd; }
    get fd() { return this.#fd; }
    getAsyncId() { return 0; }
    close() { const fd = this.#fd; this.#fd = -1; return closeOp(fd, kUsePromises); }
    releaseFD() { const fd = this.#fd; this.#fd = -1; return fd; }
    onread() {}
  }
  b.FileHandle = FileHandle;
  op('openFileHandle', 3, (path, flags, mode) => new FileHandle(open(path, flags, mode)));

  // ---- fs.watchFile, and fs.watch (which the kernel has no inotify for) by looking now and then ----

  const zero = () => new Float64Array(36);
  const look = (path, out, o) => { if (pathCall(4, path, ST) < 0) { for (let i = 0; i < 18; i++) out[o + i] = out instanceof BigInt64Array ? 0n : 0; return false; } putStat(out, ST, o); return true; };
  b.StatWatcher = class StatWatcher {
    #timer = 0; #refed = true;
    constructor(bigint) { this.bigint = bigint; }
    start(path, interval) {
      const out = this.bigint ? new BigInt64Array(36) : zero();
      look(path, out, 0);
      ref();
      this.#timer = hostSetInterval(() => {
        for (let i = 0; i < 18; i++) out[18 + i] = out[i];
        const there = look(path, out, 0);
        let same = true;
        for (let i = 0; i < 18; i++) if (i !== 10 && i !== 11 && out[i] !== out[18 + i]) same = false;
        if (!same) complete(() => this.onchange(there ? 0 : ENOENT, out.slice()));
      }, Math.max(100, interval));
      return 0;
    }
    close() { if (this.#timer) { hostClearInterval(this.#timer); this.#timer = 0; if (this.#refed) unref(); } }
    ref() { if (!this.#refed) { this.#refed = true; ref(); } }
    unref() { if (this.#refed) { this.#refed = false; unref(); } }
    getAsyncId() { return 0; }
  };
  class FSEvent {
    #timer = 0; #refed = true;
    get initialized() { return this.#timer !== 0; }
    getAsyncId() { return 0; }
    start(path, persistent, recursive) {
      const snap = () => {
        const m = new Map();
        const add = (p, rel, depth) => {
          if (pathCall(4, p, ST) < 0) return;
          const kind = dv.getUint32(ST + 24, true) & S_IFMT;
          m.set(rel, `${dv.getBigInt64(ST + 48, true)} ${dv.getBigInt64(ST + 88, true)}.${dv.getBigInt64(ST + 96, true)} ${dv.getBigInt64(ST + 8, true)}`);
          if (kind === S_IFDIR && (depth === 0 || recursive)) { let names; try { [names] = list(p); } catch { return; } for (const n of names) add(`${p}/${n}`, rel ? `${rel}/${n}` : n, depth + 1); }
        };
        add(path, '', 0);
        return m;
      };
      if (pathCall(4, path, ST) < 0) return ENOENT;
      const isDir = (dv.getUint32(ST + 24, true) & S_IFMT) === S_IFDIR, base = path.slice(path.lastIndexOf('/') + 1);
      let was = snap();
      if (persistent) ref(); else this.#refed = false;
      this.#timer = hostSetInterval(() => {
        const is = snap();
        const tell = (rel, type) => complete(() => this.#timer && this.onchange(0, type, isDir ? rel : base));
        for (const [k, v] of is) if ((k || !isDir) && was.get(k) !== v) tell(k, was.has(k) ? 'change' : 'rename');
        for (const k of was.keys()) if (!is.has(k)) tell(k, 'rename');
        was = is;
      }, 300);
      return 0;
    }
    close() { if (this.#timer) { hostClearInterval(this.#timer); this.#timer = 0; if (this.#refed) unref(); } }
    ref() { if (!this.#refed) { this.#refed = true; ref(); } }
    unref() { if (this.#refed) { this.#refed = false; unref(); } }
  }

  // ---- packages ----

  b.getFormatOfExtensionlessFile = (path) => {
    const n = readWhole(path);
    return n !== null && n >= 4 && dv.getUint32(BUF) === 0x0061736d ? facts.constants.internal.EXTENSIONLESS_FORMAT_WASM : facts.constants.internal.EXTENSIONLESS_FORMAT_JAVASCRIPT;
  };
  b.legacyMainResolve = (dirPath, main, base) => {
    const at = (p) => pathCall(C.HOST_STAT_KIND, p) === 0, d = dirPath.replace(/\/?$/, '/');
    if (main) { const tries = ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node']; const i = tries.findIndex((x) => at(`${d}${main}${x}`)); if (i >= 0) return i; }
    const j = ['index.js', 'index.json', 'index.node'].findIndex((x) => at(d + x));
    if (j >= 0) return 7 + j;
    throw Object.assign(new Error(`Cannot find package '${dirPath}'${base ? ` imported from ${base}` : ''}`), { code: 'ERR_MODULE_NOT_FOUND' });
  };

  const packages = new Map();
  /** package.json at `path` as [name, main, type, imports, exports, path], or undefined. */
  const readPackage = (path, isESM, base, specifier) => {
    let p = packages.get(path);
    if (p === undefined) {
      const n = (() => { try { return readWhole(path); } catch (e) { if (e instanceof Failed) return -1; throw e; } })();
      if (n === null || n < 0) return undefined; // not kept: it may be written yet
      let j;
      try { j = JSON.parse(getString(BUF, n)); } catch (e) {
        const from = base === undefined ? '' : `"${specifier}" from ${base}. `;
        throw Object.assign(new Error(`Invalid package config ${path}.${from ? ` While importing ${from}` : ''}`), { code: 'ERR_INVALID_PACKAGE_CONFIG' });
      }
      const str = (v) => (typeof v === 'string' ? v : undefined);
      const plain = (v) => (v === undefined || v === null ? undefined : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : undefined);
      p = [str(j?.name), str(j?.main), j?.type === 'module' || j?.type === 'commonjs' ? j.type : 'none', plain(j?.imports), plain(j?.exports), path];
      packages.set(path, p);
    }
    return p;
  };
  const nearest = (path) => {
    for (let d = path; d;) {
      d = d.slice(0, Math.max(0, d.lastIndexOf('/')));
      if (d.endsWith('/node_modules')) return undefined;
      const p = readPackage(`${d}/package.json`);
      if (p) return p;
    }
    return undefined;
  };
  const toPath = (u) => (typeof u === 'string' && u.startsWith('file://') ? decodeURIComponent(new hostURL(u).pathname) : `${u}`);
  const modules = {
    readPackageJSON: (path, isESM, base, specifier) => readPackage(path, isESM, base, specifier),
    getNearestParentPackageJSON: (path) => nearest(path),
    getNearestParentPackageJSONType: (path) => nearest(path)?.[2] ?? 'none',
    getPackageScopeConfig: (u) => {
      const p = nearest(toPath(u));
      return p ?? `${toPath(u).split('/').slice(0, -1).join('/') || ''}/package.json`;
    },
    getPackageType: (u) => { const t = nearest(toPath(u))?.[2]; return t === 'none' ? undefined : t; },
    enableCompileCache: () => [3],
    getCompileCacheDir: () => undefined,
    flushCompileCache() {},
    setLazyPathHelpers(meta, u) { const filename = toPath(u); meta.dirname = filename.slice(0, filename.lastIndexOf('/')) || '/'; meta.filename = filename; },
    getPackageJSONScripts: () => undefined,
    compileCacheStatus: ['FAILED', 'ENABLED', 'ALREADY_ENABLED', 'DISABLED'],
  };
  return { fs: b, fs_dir: dirs, fs_event_wrap: { FSEvent }, modules, realpath };
}
const hostURL = URL;
const hostSetInterval = self.setInterval.bind(self), hostClearInterval = self.clearInterval.bind(self);
