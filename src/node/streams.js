// node's handles on descriptors: pipes, sockets, terminals, child processes
// and signals (libuv's streams).

import { performance } from './browser.js';
import { sys, u8, dv, DATA, BUF, putString, getCString, getString, enc, dec } from './sys.js';
import * as C from './channel.js';
import { watch, complete, ref, unref, POLLIN, POLLOUT, POLLERR, POLLHUP } from './loop.js';
import { AsyncWrap, HandleWrap } from './wrap.js';
import { encodeString } from './buffer.js';
import { lookup, nameOf, WebConnection } from './web.js';

const EAGAIN = -11, EINPROGRESS = -115, EINVAL = -22, EPIPE = -32, EBADF = -9, ENOTCONN = -107, ECANCELED = -125, UV_EOF = -4095, ECONNREFUSED = -111, ECONNRESET = -104;
const CLOEXEC = 0o2000000, NONBLOCK = 0o4000;
const READ = 0, OFFSET = 1, WRITTEN = 2, ASYNC = 3;
export const state = new Int32Array(5); // streamBaseState

class ReqWrap extends AsyncWrap { constructor() { super(); this.oncomplete = undefined; } }
export class WriteWrap extends ReqWrap { static provider = 'WRITEWRAP'; }
export class ShutdownWrap extends ReqWrap { static provider = 'SHUTDOWNWRAP'; }

const join = (l) => { if (l.length === 1) return l[0]; let n = 0; for (const b of l) n += b.length; const out = new Uint8Array(n); n = 0; for (const b of l) { out.set(b, n); n += b.length; } return out; };
const view = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

/** What every stream has: writes in all the forms node makes them, and data for `onread`. */
class StreamBase extends HandleWrap {
  constructor() { super(); this.isStreamBase = true; Object.defineProperty(this, 'isStreamBase', { enumerable: false, value: true }); }
  #bytesRead = 0; #bytesWritten = 0; #user = null; #listener = null;
  get bytesRead() { return this.#bytesRead; } get bytesWritten() { return this.#bytesWritten; }
  get _externalStream() { return {}; } get fd() { return -1; }
  useUserBuffer(b) { this.#user = b; }
  /** Send what arrives to `fn(nread, bytes)` instead of `onread`. */
  listen_(fn) { this.#listener = fn; }
  /** Something arrived: bytes, or a negative code. Called in the loop. */
  deliver(n, bytes) {
    if (n > 0) this.#bytesRead += n;
    if (this.#listener) { this.#listener(n, bytes); return; }
    if (n > 0 && this.#user) {
      for (let at = 0; at < n;) {
        const part = Math.min(n - at, this.#user.byteLength);
        view(this.#user).set(bytes.subarray(at, at + part));
        at += part;
        state[READ] = part; state[OFFSET] = 0;
        const next = this.emit('onread', undefined);
        if (next) this.#user = next;
      }
      return;
    }
    state[READ] = n; state[OFFSET] = n > 0 ? bytes.byteOffset : 0;
    this.emit('onread', n > 0 ? bytes.buffer : undefined);
  }
  #write(req, bytes) {
    state[WRITTEN] = bytes.length; state[ASYNC] = 0;
    this.#bytesWritten += bytes.length;
    const r = this.send(bytes, (status) => { unref(); req.handle ??= this; req.emit('oncomplete', status, this, undefined); });
    if (r === 1) { state[ASYNC] = 1; ref(); return 0; }
    return r;
  }
  writeBuffer(req, b) { return this.#write(req, view(b)); }
  writeUtf8String(req, s) { return this.#write(req, enc.encode(s)); }
  writeAsciiString(req, s) { return this.#write(req, encodeString(s, 'latin1')); }
  writeLatin1String(req, s) { return this.#write(req, encodeString(s, 'latin1')); }
  writeUcs2String(req, s) { return this.#write(req, encodeString(s, 'utf16le')); }
  writev(req, chunks, allBuffers) {
    const l = [];
    if (allBuffers) for (const c of chunks) l.push(view(c));
    else for (let i = 0; i < chunks.length; i += 2) l.push(typeof chunks[i] === 'string' ? encodeString(chunks[i], chunks[i + 1]) : view(chunks[i]));
    return this.#write(req, l.length ? join(l) : new Uint8Array(0));
  }
  shutdown(req) { ref(); this.finish((status) => complete(() => { unref(); req.emit('oncomplete', status); })); return 0; }
}

/** A stream on a descriptor. */
class FdStream extends StreamBase {
  #fd = -1; #reading = false; #queue = []; #mask = 0; #blocking = false;
  get fd() { return this.#fd; }
  attach(fd) { this.#fd = fd; }
  setBlocking(on) { this.#blocking = on; return 0; }
  /** Watch for what is wanted now. */
  update(extra = 0) {
    const mask = (this.#reading ? POLLIN : 0) | (this.#queue.length || this.connecting ? POLLOUT : 0) | extra;
    if (mask === this.#mask || this.#fd < 0) return 0;
    this.#mask = mask;
    return watch(this.#fd, mask, (e) => this.ready(e));
  }
  ready(e) {
    if (this.connecting && e & (POLLOUT | POLLERR | POLLHUP)) { this.connected(); return; }
    if (this.#queue.length && e & (POLLOUT | POLLERR | POLLHUP)) this.#flush();
    if (this.#reading && e & (POLLIN | POLLHUP | POLLERR)) {
      const n = sys(C.HOST_READ, this.#fd, BUF, 65536);
      if (n === EAGAIN) return;
      if (n <= 0) { this.readStop(); this.deliver(n === 0 ? UV_EOF : n); } else this.deliver(n, u8.slice(BUF, BUF + n));
    }
  }
  readStart() {
    if (this.#fd < 0) return EBADF;
    if (this.#reading) return 0;
    this.#reading = true; this.setActive(true);
    const r = this.update();
    if (r === -1) { // a plain file: always ready
      const more = () => { if (!this.#reading) return; const n = sys(0, this.#fd, BUF, 65536); if (n <= 0) { this.readStop(); this.deliver(n === 0 ? UV_EOF : n); } else { this.deliver(n, u8.slice(BUF, BUF + n)); complete(more); } };
      complete(more);
      return 0;
    }
    return r;
  }
  readStop() { this.#reading = false; if (!this.listening) this.setActive(false); this.update(); return 0; }
  /** 0: written; 1: `done` will be called; or an error. */
  send(bytes, done) {
    if (this.#fd < 0) return EBADF;
    let at = 0;
    if (!this.#queue.length) {
      at = this.#put(bytes);
      if (at < 0) return at;
      if (at === bytes.length) return 0;
    }
    this.#queue.push({ bytes: bytes.slice(at), at: 0, done });
    this.update();
    return 1;
  }
  /** Write as much as goes; how much, or an error. */
  #put(bytes) {
    let at = 0;
    while (at < bytes.length) {
      const part = Math.min(65536, bytes.length - at);
      u8.set(bytes.subarray(at, at + part), BUF);
      const n = sys(this.#blocking ? 1 : C.HOST_WRITE, this.#fd, BUF, part);
      if (n === EAGAIN) break;
      if (n < 0) return n;
      at += n;
    }
    return at;
  }
  #flush() {
    while (this.#queue.length) {
      const q = this.#queue[0], n = this.#put(q.bytes.subarray(q.at));
      if (n >= 0) { q.at += n; if (q.at < q.bytes.length) return; }
      this.#queue.shift();
      if (!this.#queue.length) { this.update(); this.#ending?.(); }
      q.done(n < 0 ? n : 0);
    }
  }
  #ending = null;
  finish(cb) { const end = () => { this.#ending = null; const r = sys(48, this.#fd, 1); cb(r === ENOTCONN ? 0 : r); }; if (this.#queue.length) this.#ending = end; else end(); }
  onClose() {
    if (this.#fd < 0) return;
    this.#reading = false;
    if (this.#mask) watch(this.#fd, 0);
    sys(3, this.#fd);
    this.#fd = -1;
    for (const q of this.#queue.splice(0)) complete(() => q.done(ECANCELED));
  }
  get writeQueueSize() { let n = 0; for (const q of this.#queue) n += q.bytes.length - q.at; return n; }
  getAsyncIdOf() { return this.getAsyncId(); }
}

// ---- addresses ----

function putAddress(at, address, port) {
  if (address.includes(':')) {
    dv.setUint16(at, 10, true); dv.setUint16(at + 2, port); dv.setUint32(at + 4, 0); u8.set(ipv6Bytes(address) ?? new Uint8Array(16), at + 8); dv.setUint32(at + 24, 0, true);
    return 28;
  }
  dv.setUint16(at, 2, true); dv.setUint16(at + 2, port); u8.set(address.split('.').map(Number), at + 4); u8.fill(0, at + 8, at + 16);
  return 16;
}
export function ipv6Bytes(s) {
  s = s.split('%')[0];
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) s = `${v4[1]}${((+v4[2] << 8) | +v4[3]).toString(16)}:${((+v4[4] << 8) | +v4[5]).toString(16)}`;
  const [a, b] = s.split('::').map((x) => (x ? x.split(':') : []));
  const w = b === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  if (w.length !== 8 || w.some((x) => !/^[0-9a-f]{1,4}$/i.test(x))) return undefined;
  const out = new Uint8Array(16);
  w.forEach((x, i) => { const n = parseInt(x, 16); out[2 * i] = n >> 8; out[2 * i + 1] = n; });
  return out;
}
export function canonicalIP(s) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return s.split('.').every((x) => +x < 256) ? s.split('.').map(Number).join('.') : undefined;
  const b = ipv6Bytes(s);
  return b && ipv6Text(b);
}
function ipv6Text(b) {
  if (b.subarray(0, 10).every((x) => !x) && b[10] === 255 && b[11] === 255) return `::ffff:${b.subarray(12).join('.')}`;
  const w = Array.from({ length: 8 }, (_, i) => ((b[2 * i] << 8) | b[2 * i + 1]).toString(16));
  let best = [0, 0];
  for (let i = 0; i < 8; i++) { let n = 0; while (w[i + n] === '0') n++; if (n > best[1]) best = [i, n]; }
  return best[1] > 1 ? `${w.slice(0, best[0]).join(':')}::${w.slice(best[0] + best[1]).join(':')}` : w.join(':');
}
function getAddress(at, out) {
  if (dv.getUint16(at, true) === 10) { out.address = ipv6Text(u8.slice(at + 8, at + 24)); out.family = 'IPv6'; } else { out.address = u8.slice(at + 4, at + 8).join('.'); out.family = 'IPv4'; }
  out.port = dv.getUint16(at + 2);
  return out;
}

export function streamBindings({ facts, hooksLater }) {
  void hooksLater;
  const T = facts.b_tcp_wrap.constants, P = facts.b_pipe_wrap.constants;
  class Socket extends FdStream {
    #backlog = false;
    get listening() { return this.#backlog; }
    open(fd) { this.attach(fd); return 0; }
    /** Wait for clients: each becomes a handle for `onconnection`. */
    startListening(backlog) {
      const r = sys(50, this.fd, backlog || 511);
      if (r < 0) return r;
      this.#backlog = true;
      this.setActive(true);
      return this.update(POLLIN);
    }
    update(extra = 0) { return super.update(extra | (this.#backlog ? POLLIN : 0)); }
    ready(e) {
      if (!this.#backlog) { super.ready(e); return; }
      const fd = sys(288, this.fd, 0, 0, CLOEXEC | NONBLOCK);
      if (fd === EAGAIN) return;
      if (fd < 0) { this.emit('onconnection', fd); return; }
      const c = new this.constructor(T.SOCKET);
      c.attach(fd);
      this.emit('onconnection', 0, c);
    }
    startConnecting(req, r) {
      if (r < 0 && r !== EINPROGRESS && r !== EAGAIN) { if (r === EINVAL || r === EBADF) return r; this.pending = req; ref(); complete(() => { unref(); this.pending = null; req.emit('oncomplete', r, this, req, false, false); }); return 0; }
      this.connecting = req; ref();
      if (r === 0) complete(() => this.connected(0)); else this.update();
      return 0;
    }
    connected(known) {
      const req = this.connecting;
      if (!req) return;
      let status = known;
      if (status === undefined) { dv.setUint32(BUF + 4, 4, true); sys(55, this.fd, 1, 4, BUF, BUF + 4); status = -dv.getInt32(BUF, true); }
      this.connecting = null; unref();
      this.update();
      req.emit('oncomplete', status, this, req, status === 0, status === 0);
    }
    onClose() { const req = this.connecting; if (req) { this.connecting = null; complete(() => { unref(); req.emit('oncomplete', ECANCELED, this, req, false, false); }); } super.onClose(); }
  }
  Object.defineProperty(Socket.prototype, 'connecting', { get() { return null; }, set(v) { Object.defineProperty(this, 'connecting', { value: v, writable: true, enumerable: false, configurable: true }); }, configurable: true });

  class TCP extends Socket {
    static provider = 'TCPWRAP';
    #web = null; #held = []; #webReading = false;
    #socket(address) {
      if (this.fd >= 0) return 0;
      const fd = sys(41, address.includes(':') ? 10 : 2, 1 | CLOEXEC | NONBLOCK, 0);
      if (fd >= 0) this.attach(fd);
      return fd;
    }
    bind(address, port) { const r = this.#socket(address); if (r < 0) return r; dv.setInt32(DATA, 1, true); sys(54, this.fd, 1, 2, DATA, 4); return sys(49, this.fd, DATA, putAddress(DATA, address, port)); }
    bind6(address, port) { return this.bind(address, port); }
    listen(backlog) { if (this.fd < 0) { const r = this.#socket('0.0.0.0'); if (r < 0) return r; } return this.startListening(backlog); }
    connect(req, address, port) {
      const name = nameOf(address);
      if (name) {
        const w = this.#web = new WebConnection(name, port);
        this.peer = [address, port];
        w.onData = (b) => this.#arrived(b.length, b);
        w.onEnd = () => this.#arrived(UV_EOF);
        w.onError = () => this.#arrived(ECONNRESET);
        ref();
        complete(() => { unref(); req.emit('oncomplete', 0, this, req, true, true); });
        return 0;
      }
      const r = this.#socket(address);
      if (r < 0) return r;
      return this.startConnecting(req, sys(42, this.fd, DATA, putAddress(DATA, address, port)));
    }
    connect6(req, address, port) { return this.connect(req, address, port); }
    get web() { return this.#web; }
    #arrived(n, b) { if (this.#webReading && !this.#held.length) this.deliver(n, b); else this.#held.push([n, b]); }
    readStart() {
      if (!this.#web) return super.readStart();
      this.#webReading = true; this.setActive(true);
      if (this.#held.length) complete(() => { while (this.#webReading && this.#held.length) this.deliver(...this.#held.shift()); });
      return 0;
    }
    readStop() { if (!this.#web) return super.readStop(); this.#webReading = false; this.setActive(false); return 0; }
    send(bytes, done) { if (!this.#web) return super.send(bytes, done); this.#web.write(bytes); return 0; }
    finish(cb) { if (this.#web) { this.#web.queue.then(() => this.#web?.end()); cb(0); } else super.finish(cb); }
    onClose() { this.#web?.close(); super.onClose(); }
    #name(nr, out) { dv.setUint32(BUF, 28, true); const r = sys(nr, this.fd, DATA, BUF); if (r === 0) getAddress(DATA, out); return r; }
    getsockname(out) { if (this.#web) { Object.assign(out, { address: '10.0.2.15', port: 40000, family: 'IPv4' }); return 0; } return this.fd < 0 ? EBADF : this.#name(51, out); }
    getpeername(out) { if (this.#web) { Object.assign(out, { address: this.peer[0], port: this.peer[1], family: 'IPv4' }); return 0; } return this.fd < 0 ? EBADF : this.#name(52, out); }
    setNoDelay() { return 0; } setKeepAlive() { return 0; } setSimultaneousAccepts() { return 0; }
    reset(cb) { this.close(cb); return 0; }
  }
  Object.defineProperty(TCP.prototype, 'peer', { set(v) { Object.defineProperty(this, 'peer', { value: v, enumerable: false }); }, configurable: true });

  class Pipe extends Socket {
    static provider = 'PIPEWRAP';
    constructor(type) { super(); Object.defineProperty(this, 'ipc', { value: type === P.IPC, enumerable: false }); }
    #address(path) { const b = enc.encode(path); dv.setUint16(DATA, 1, true); u8.set(b, DATA + 2); u8[DATA + 2 + b.length] = 0; return b[0] === 0 ? 2 + b.length : 3 + b.length; }
    #socket() { if (this.fd < 0) { const fd = sys(41, 1, 1 | CLOEXEC | NONBLOCK, 0); if (fd < 0) return fd; this.attach(fd); } return 0; }
    bind(path) { const r = this.#socket(); this.bound = path; return r < 0 ? r : sys(49, this.fd, DATA, this.#address(path)); }
    listen(backlog) { return this.startListening(backlog); }
    connect(req, path) { const r = this.#socket(); if (r < 0) return r; return this.startConnecting(req, sys(42, this.fd, DATA, this.#address(path))); }
    fchmod() { return 0; }
    onClose() { super.onClose(); if (this.bound && this.bound[0] !== '\0') { putString(DATA, this.bound); sys(87, DATA); } }
  }
  Object.defineProperty(Pipe.prototype, 'bound', { set(v) { Object.defineProperty(this, 'bound', { value: v, enumerable: false }); }, configurable: true });

  class TTY extends FdStream {
    static provider = 'TTYWRAP';
    constructor(fd, ctx) { super(); if (sys(16, fd, 0x5401, DATA) < 0) { ctx.code = 'EINVAL'; ctx.errno = EINVAL; ctx.message = 'invalid argument'; ctx.syscall = 'uv_tty_init'; return; } this.attach(fd); }
    getWindowSize(a) { const r = sys(16, this.fd, 0x5413, DATA); if (r < 0) return r; a[1] = dv.getUint16(DATA, true); a[0] = dv.getUint16(DATA + 2, true); return 0; }
    setRawMode(on) {
      const r = sys(16, this.fd, 0x5401, DATA);
      if (r < 0) return r;
      if (on) {
        cooked ??= { fd: this.fd, termios: u8.slice(DATA, DATA + 36) };
        const flags = (i, f) => dv.setUint32(DATA + 4 * i, f(dv.getUint32(DATA + 4 * i, true)), true);
        flags(0, (x) => x & ~(2 | 0o400 | 0o20 | 0o40 | 0o2000)); flags(1, (x) => x | 4); flags(2, (x) => x | 0o60); flags(3, (x) => x & ~(8 | 2 | 0o100000 | 1));
        u8[DATA + 17 + 6] = 1; u8[DATA + 17 + 5] = 0;
      } else if (cooked) { u8.set(cooked.termios, DATA); cooked = null; }
      return sys(16, this.fd, 0x5403, DATA);
    }
  }
  let cooked = null;
  /** Leave the terminal as it was found. */
  const restoreTerminal = () => { if (cooked) { u8.set(cooked.termios, DATA); sys(16, cooked.fd, 0x5403, DATA); cooked = null; } };

  class UDP extends HandleWrap {
    static provider = 'UDPWRAP';
    #fd = -1; #peer = false;
    get fd() { return this.#fd; }
    open(fd) { this.#fd = fd; return 0; }
    #socket(a) { if (this.#fd >= 0) return 0; const fd = sys(41, a.includes(':') ? 10 : 2, 2 | CLOEXEC | NONBLOCK, 0); if (fd < 0) return fd; this.#fd = fd; return 0; }
    bind(address, port) { const r = this.#socket(address); return r < 0 ? r : sys(49, this.#fd, DATA, putAddress(DATA, address, port)); } bind6(a, p) { return this.bind(a, p); }
    connect(address, port) { const r = this.#socket(address); if (r < 0) return r; this.#peer = true; return sys(42, this.#fd, DATA, putAddress(DATA, address, port)); } connect6(a, p) { return this.connect(a, p); }
    disconnect() { this.#peer = false; dv.setUint32(DATA, 0, true); return sys(42, this.#fd, DATA, 16); }
    send(req, list, count, port, address, callback) {
      if (typeof port === 'boolean') { callback = port; port = undefined; }
      const bytes = join(list.map((b) => (typeof b === 'string' ? enc.encode(b) : view(b)))), r = this.#socket(address ?? '0.0.0.0');
      if (r < 0) return r;
      u8.set(bytes, BUF);
      const n = port === undefined ? sys(44, this.#fd, BUF, bytes.length, 0, 0, 0) : sys(44, this.#fd, BUF, bytes.length, 0, DATA, putAddress(DATA, address, port));
      if (n < 0) return n;
      if (callback) { ref(); complete(() => { unref(); req.emit('oncomplete', 0, n); }); }
      return callback ? 0 : n + 1;
    }
    send6(...a) { return this.send(...a); }
    recvStart() {
      if (this.#fd < 0) return EBADF;
      this.setActive(true);
      return watch(this.#fd, POLLIN, () => {
        dv.setUint32(DATA + 64, 28, true);
        const n = sys(45, this.#fd, BUF, 65536, 0x40, DATA, DATA + 64);
        if (n === EAGAIN) return;
        this.emit('onmessage', n, this, n >= 0 ? bufferOf(u8.slice(BUF, BUF + n)) : undefined, n >= 0 ? { ...getAddress(DATA, {}), size: n } : undefined);
      });
    }
    recvStop() { this.setActive(false); if (this.#fd >= 0) watch(this.#fd, 0); return 0; }
    #name(nr, out) { dv.setUint32(BUF, 28, true); const r = sys(nr, this.#fd, DATA, BUF); if (r === 0) getAddress(DATA, out); return r; }
    getsockname(o) { return this.#name(51, o); } getpeername(o) { return this.#name(52, o); }
    bufferSize(size) { return size || 212992; } getSendQueueSize() { return 0; } getSendQueueCount() { return 0; }
    onClose() { if (this.#fd >= 0) { watch(this.#fd, 0); sys(3, this.#fd); this.#fd = -1; } }
  }
  for (const k of ['addMembership', 'dropMembership', 'addSourceSpecificMembership', 'dropSourceSpecificMembership', 'setMulticastInterface', 'setMulticastTTL', 'setMulticastLoopback', 'setBroadcast', 'setTTL']) UDP.prototype[k] = () => 0;
  let bufferOf = (b) => b;

  // ---- signals and children ----

  const signalNames = new Map(Object.entries(facts.constants.os.signals).map(([k, v]) => [v, k]).reverse());
  const listeners = new Map(), children = new Map();
  const action = (signal, handled) => { u8.fill(0, DATA, DATA + 32); dv.setBigUint64(DATA, handled ? 2n : 0n, true); dv.setBigUint64(DATA + 8, 0x10000000n, true); return sys(13, signal, DATA, 0, 8); };
  const SIGCHLD = 17;
  class Signal extends HandleWrap {
    static provider = 'SIGNALWRAP';
    #n = 0;
    start(n) { const l = listeners.get(n) ?? new Set(); if (!l.size && n !== SIGCHLD) { const r = action(n, true); if (r < 0) return r; } l.add(this); listeners.set(n, l); this.#n = n; this.setActive(true); return 0; }
    stop() { const l = listeners.get(this.#n); if (l?.delete(this) && !l.size && this.#n !== SIGCHLD) action(this.#n, false); this.setActive(false); return 0; }
    onClose() { this.stop(); }
  }
  const onSignal = (n) => {
    if (n === SIGCHLD) reapAll();
    for (const s of listeners.get(n) ?? []) complete(() => s.emit('onsignal', n));
  };
  const reapAll = () => {
    for (const [pid, p] of children) {
      if (sys(61, pid, DATA, 1, 0) !== pid) continue;
      const status = dv.getInt32(DATA, true), signal = status & 127;
      children.delete(pid);
      complete(() => { p.setActive(false); p.emit('onexit', signal ? 0 : (status >> 8) & 255, signal ? signalNames.get(signal) ?? '' : ''); });
    }
  };
  const pair = () => { const r = sys(53, 1, 1 | CLOEXEC, 0, DATA); return r < 0 ? r : [dv.getInt32(DATA, true), dv.getInt32(DATA + 4, true)]; };
  /** Start a program. `ends` collects the parent's descriptors of the pipes. Returns its pid or an error. */
  const start = (o, ends) => {
    const theirs = [], fds = [];
    for (const s of o.stdio ?? []) {
      if (s.type === 'ignore') { if (fds.length < 3) { putString(DATA, '/dev/null'); const fd = sys(257, -100, DATA, 2 | CLOEXEC, 0); theirs.push(fd); fds.push(fd); } else fds.push(-1); ends.push(-1); } else if (s.type === 'pipe' || s.type === 'overlapped') {
        const p = pair();
        if (typeof p === 'number') { for (const fd of [...theirs, ...ends]) if (fd >= 0) sys(3, fd); ends.length = 0; return p; }
        ends.push(p[0]); theirs.push(p[1]); fds.push(p[1]);
      } else { fds.push(s.type === 'wrap' ? s.handle.fd : s.type === 'inherit' ? s.fd ?? fds.length : s.fd); ends.push(-1); }
    }
    const json = enc.encode(JSON.stringify({ file: o.file, args: o.args ?? [o.file], env: o.envPairs ?? [], cwd: o.cwd || undefined, fds, detached: !!o.detached, uid: o.uid, gid: o.gid }));
    let pid = json.length > (1 << 20) ? -7 : (u8.set(json, BUF), sys(C.HOST_SPAWN, BUF, json.length));
    for (const fd of theirs) sys(3, fd);
    return pid;
  };
  class Process extends HandleWrap {
    static provider = 'PROCESSWRAP';
    spawn(o) {
      if (!children.size) action(SIGCHLD, true);
      const ends = [], pid = start(o, ends);
      // Even if the program did not start: node reads the end of its output.
      ends.forEach((fd, i) => { if (fd >= 0) o.stdio[i].handle.attach(fd); });
      if (pid < 0) return pid;
      this.pid = pid;
      children.set(pid, this);
      this.setActive(true);
      return 0;
    }
    kill(signal) { return this.pid ? sys(62, this.pid, signal) : -3; }
  }
  const spawnSync = (o) => {
    const ends = [], pid = start(o, ends), t0 = performance.now();
    if (pid < 0) { for (const fd of ends) if (fd >= 0) sys(3, fd); return { error: pid, status: null, signal: null, output: null, pid: 0 }; }
    const input = [], output = ends.map(() => []);
    let open = 0, error = 0, killed = false, total = 0;
    ends.forEach((fd, i) => { if (fd < 0) return; const b = o.stdio[i].input; if (o.stdio[i].readable) input.push({ fd, i, bytes: b ? view(b) : new Uint8Array(0), at: 0 }); if (o.stdio[i].writable || i > 0) open++; else ends[i] = -1; });
    const kill = (why) => { if (killed) return; killed = true; error = why; sys(62, pid, o.killSignal || 15); };
    for (;;) {
      for (let k = input.length; k-- > 0;) {
        const p = input[k];
        while (p.at < p.bytes.length) { const part = Math.min(65536, p.bytes.length - p.at); u8.set(p.bytes.subarray(p.at, p.at + part), BUF); const n = sys(C.HOST_WRITE, p.fd, BUF, part); if (n === EAGAIN) break; if (n < 0) { p.at = p.bytes.length; break; } p.at += n; }
        if (p.at >= p.bytes.length) { input.splice(k, 1); if (ends[p.i] < 0) sys(3, p.fd); else sys(48, p.fd, 1); }
      }
      const polled = [];
      ends.forEach((fd, i) => { if (fd >= 0) polled.push([fd, 1, i]); });
      for (const p of input) polled.push([p.fd, 4, -1]);
      if (!polled.length) break;
      polled.forEach(([fd, ev], j) => { dv.setInt32(DATA + 8 * j, fd, true); dv.setInt16(DATA + 8 * j + 4, ev, true); dv.setInt16(DATA + 8 * j + 6, 0, true); });
      const left = o.timeout > 0 && !killed ? Math.max(0, Math.ceil(t0 + o.timeout - performance.now())) : -1;
      const r = sys(7, DATA, polled.length, left);
      if (r === 0) { kill(-110); continue; }
      const events = polled.map((_, j) => dv.getInt16(DATA + 8 * j + 6, true));
      polled.forEach(([fd, , i], j) => {
        if (i < 0 || !events[j]) return;
        const n = sys(C.HOST_READ, fd, BUF, 65536);
        if (n === EAGAIN) return;
        if (n <= 0) { if (!input.some((p) => p.i === i)) sys(3, fd); ends[i] = -1; open--; return; }
        output[i].push(u8.slice(BUF, BUF + n)); total += n;
        if (o.maxBuffer > 0 && o.maxBuffer !== Infinity && output[i].reduce((a, b) => a + b.length, 0) > o.maxBuffer) kill(-105);
      });
    }
    let status;
    for (;;) {
      const left = o.timeout > 0 && !killed ? t0 + o.timeout - performance.now() : Infinity;
      const r = sys(61, pid, DATA, left === Infinity ? 0 : 1, 0);
      if (r === pid) { status = dv.getInt32(DATA, true); break; }
      if (r < 0 && r !== -4) { status = 0; break; }
      if (left <= 0) kill(-110); else if (left !== Infinity) { dv.setBigInt64(BUF, 0n, true); dv.setBigInt64(BUF + 8, 2000000n, true); sys(35, BUF, 0); }
    }
    const signal = status & 127;
    const res = { pid, status: signal ? null : (status >> 8) & 255, signal: signal ? signalNames.get(signal) ?? null : null, output: ends.map((_, i) => (o.stdio[i].type === 'pipe' && (o.stdio[i].writable || i > 0) ? bufferOf(output[i].length ? join(output[i]) : new Uint8Array(0)) : null)) };
    if (error) res.error = error;
    return res;
  };

  // ---- TLS: the browser's, for connections outside (web.js) ----

  class TLSWrap extends StreamBase {
    static provider = 'TLSWRAP';
    #to; #server; #name = '';
    constructor(to, server) { super(); this.#to = to; this.#server = server; to.listen_((n, b) => this.deliver(n, b)); }
    get fd() { return this.#to.fd; }
    readStart() { this.reading = true; if (this.#server && !this.done) this.start(); return this.#to.readStart(); } readStop() { this.reading = false; return this.#to.readStop(); }
    send(b, done) { return this.#to.send(b, done); } finish(cb) { this.#to.finish(cb); }
    ref() { this.#to.ref(); } unref() { this.#to.unref(); } hasRef() { return this.#to.hasRef(); }
    start() {
      if (this.done) return;
      this.done = true;
      if (this.#to.web) this.#to.web.secure = true;
      ref();
      complete(() => { unref(); this.emit('onhandshakestart', performance.now()); this.emit('onhandshakedone'); });
    }
    onClose() { this.#to.close(); }
    receive(b) { const c = view(b).slice(); this.deliver(c.length, c); }
    verifyError() { return null; } getServername() { return this.#name || false; } setServername(n) { this.#name = n; }
    getPeerCertificate() { const n = this.#name || this.#to.web?.name || 'localhost'; const l = { C: 'US', O: 'browser', CN: n }; return { subject: l, issuer: l, subjectaltname: `DNS:${n}`, valid_from: 'Jan  1 00:00:00 2020 GMT', valid_to: 'Jan  1 00:00:00 2100 GMT', fingerprint: '', fingerprint256: '', serialNumber: '01', raw: new Uint8Array(0) }; }
    getCipher() { return { name: 'TLS_AES_128_GCM_SHA256', standardName: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1.3' }; }
    getProtocol() { return 'TLSv1.3'; } getEphemeralKeyInfo() { return {}; } getALPNNegotiatedProtocol() { return false; } isSessionReused() { return false; } getCertificate() { return {}; }
    get writeQueueSize() { return this.#to.writeQueueSize ?? 0; } get _parentHandle() { return this.#to; }
  }
  for (const k of ['certCbDone', 'destroySSL', 'enableCertCb', 'enableALPNCb', 'endParser', 'enableKeylogCallback', 'enableSessionCallbacks', 'enableTrace', 'loadSession', 'newSessionDone', 'renegotiate', 'requestOCSP', 'setALPNProtocols', 'setKeyCert', 'setOCSPResponse', 'setSession', 'setVerifyMode', 'writesIssuedByPrevListenerDone', 'exportKeyingMaterial', 'getX509Certificate', 'getFinished', 'getPeerX509Certificate', 'getPeerFinished', 'getSession', 'getSharedSigalgs', 'getTLSTicket', 'setMaxSendFragment', 'enablePskCallback', 'setPskIdentityHint']) TLSWrap.prototype[k] ??= function () { return undefined; };

  class JSStream extends StreamBase {
    static provider = 'JSSTREAM';
    readStart() { return this.onreadstart?.() ?? 0; } readStop() { return this.onreadstop?.() ?? 0; }
    send(b, done) { const req = new WriteWrap(); this.writes = (this.writes ?? new Map()).set(req, done); const r = this.onwrite(req, [bufferOf(b)]); return r < 0 ? r : 1; }
    finish(cb) { const req = new ShutdownWrap(); this.ends = (this.ends ?? new Map()).set(req, cb); this.onshutdown(req); }
    finishWrite(req, status) { const f = this.writes.get(req); this.writes.delete(req); f?.(status); } finishShutdown(req, status) { const f = this.ends.get(req); this.ends.delete(req); f?.(status); }
    readBuffer(b) { const c = view(b).slice(); this.deliver(c.length, c); } emitEOF() { this.deliver(UV_EOF); }
  }

  // ---- names ----

  class GetAddrInfoReqWrap extends ReqWrap { static provider = 'GETADDRINFOREQWRAP'; } class GetNameInfoReqWrap extends ReqWrap { static provider = 'GETNAMEINFOREQWRAP'; } class QueryReqWrap extends ReqWrap { static provider = 'QUERYWRAP'; }
  const answer = (req, ...args) => { ref(); complete(() => { unref(); req.emit('oncomplete', ...args); }); return 0; };
  class ChannelWrap extends AsyncWrap {
    static provider = 'DNSCHANNEL';
    queryA(req, name) { const l = lookup(name).filter((a) => !a.includes(':')); return l.length ? answer(req, null, l, l.map(() => 60)) : answer(req, 'ENOTFOUND'); }
    queryAaaa(req, name) { const l = lookup(name).filter((a) => a.includes(':')); return l.length ? answer(req, null, l, l.map(() => 60)) : answer(req, 'ENODATA'); }
    getServers() { return [['127.0.0.1', 53]]; } setServers() { return 0; } setLocalAddress() {} cancel() {}
  }
  for (const k of ['getHostByAddr', 'queryAny', 'queryCaa', 'queryCname', 'queryMx', 'queryNaptr', 'queryNs', 'queryPtr', 'querySrv', 'querySoa', 'queryTlsa', 'queryTxt']) ChannelWrap.prototype[k] = (req) => answer(req, 'ENODATA');
  const N = Object.fromEntries(Object.entries(facts.b_cares_wrap).filter(([, v]) => typeof v === 'number'));
  const cares_wrap = {
    ...N, GetAddrInfoReqWrap, GetNameInfoReqWrap, QueryReqWrap, ChannelWrap,
    getaddrinfo(req, name, family, hints, order) {
      let l = lookup(name);
      if (family === 4) l = l.filter((a) => !a.includes(':')); else if (family === 6) l = l.filter((a) => a.includes(':'));
      if (order === N.DNS_ORDER_IPV4_FIRST) l = [...l.filter((a) => !a.includes(':')), ...l.filter((a) => a.includes(':'))];
      return l.length ? answer(req, null, l) : answer(req, -3008);
    },
    getnameinfo: (req, address, port) => answer(req, null, address === '127.0.0.1' || address === '::1' ? 'localhost' : nameOf(address) ?? address, { 80: 'http', 443: 'https', 22: 'ssh' }[port] ?? String(port)),
    canonicalizeIP: canonicalIP, convertIpv6StringToBuffer: (s) => { const b = ipv6Bytes(s); return b && bufferOf(b); },
    strerror: (c) => ({ ENOTFOUND: 'Domain name not found', ENODATA: 'DNS server returned answer with no data' })[c] ?? String(c),
  };
  void getCString; void getString; void dec; void EPIPE; void ECONNREFUSED;

  return {
    setBuffer(fn) { bufferOf = fn; }, onSignal, restoreTerminal,
    stream_wrap: { ShutdownWrap, WriteWrap, LibuvStreamWrap: FdStream, streamBaseState: state, kReadBytesOrError: READ, kArrayBufferOffset: OFFSET, kBytesWritten: WRITTEN, kLastWriteWasAsync: ASYNC },
    tcp_wrap: { TCP, TCPConnectWrap: class TCPConnectWrap extends ReqWrap { static provider = 'TCPCONNECTWRAP'; }, constants: T },
    pipe_wrap: { Pipe, PipeConnectWrap: class PipeConnectWrap extends ReqWrap { static provider = 'PIPECONNECTWRAP'; }, constants: P },
    tty_wrap: { TTY, isTTY: (fd) => sys(16, fd, 0x5401, DATA) === 0 },
    udp_wrap: { UDP, SendWrap: class SendWrap extends ReqWrap { static provider = 'UDPSENDWRAP'; }, constants: facts.b_udp_wrap.constants },
    process_wrap: { Process }, signal_wrap: { Signal }, spawn_sync: { spawn: spawnSync },
    tls_wrap: { TLSWrap, wrap: (handle, context, server) => new TLSWrap(handle, server), HAVE_SSL_TRACE: 1 }, js_stream: { JSStream }, cares_wrap,
  };
}
