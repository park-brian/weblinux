// Native addons: x86-64 libraries that call node through Node-API, for
// programs that run on the browser's own engine.
//
// The addon runs in the guest, in a program made for it (stub.js) that is a
// child of the hosted process. Every Node-API function there asks this side,
// by a system call that waits, and is answered: with a result, or with a
// function to call first. While the addon runs a call from here, this side
// waits for its questions; the rest of the time it waits in the guest, and its
// threads run on.
//
// The two have no memory in common. A value is a number that stands for it
// here, and an ArrayBuffer whose address the addon asks for has a copy in the
// guest, compared and brought up to date whenever control passes (`sync`).

import { u8, dv, sys, DATA, putString, withoutCommitting } from './sys.js';
import * as C from './channel.js';
import { complete, ref, unref } from './loop.js';
import { buildStub, librariesOf, FUNCTIONS, GUEST } from './stub.js';
import { program, unsupported, writeAll } from './core.js';

const OK = 0, INVALID_ARG = 1, OBJECT_EXPECTED = 2, STRING_EXPECTED = 3, FUNCTION_EXPECTED = 5, NUMBER_EXPECTED = 6, BOOLEAN_EXPECTED = 7, ARRAY_EXPECTED = 8, GENERIC_FAILURE = 9, PENDING = 10, CANCELLED = 11, BIGINT_EXPECTED = 17, DATE_EXPECTED = 18, ARRAYBUFFER_EXPECTED = 19;
const MESSAGES = [null, 'Invalid argument', 'An object was expected', 'A string was expected', 'A string or symbol was expected', 'A function was expected', 'A number was expected', 'A boolean was expected', 'An array was expected', 'Unknown failure', 'An exception is pending', 'The async work item was cancelled', 'napi_escape_handle already called on scope', 'Invalid handle scope usage', 'Invalid callback scope usage', 'Thread-safe function queue is full', 'Thread-safe function handle is closing', 'A bigint was expected', 'A date was expected', 'An arraybuffer was expected', 'A detachable arraybuffer was expected', 'Main thread would deadlock'];
const VIEWS = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Float16Array'];
const AUTO = 0xffffffffffffffffn;
const { DATA_SIZE } = C;
const enc = new TextEncoder(), utf8 = new TextDecoder(), utf16 = new TextDecoder('utf-16le', { ignoreBOM: true });
const big = (n) => BigInt.asUintN(64, typeof n === 'bigint' ? n : BigInt(n));
const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };
const isObject = (x) => (typeof x === 'object' && x !== null) || typeof x === 'function';
const double = (bits) => { const d = new DataView(new ArrayBuffer(8)); d.setBigUint64(0, bits); return d.getFloat64(0); };

/** The program with the addons in it, made when the first is loaded. */
export class Guest {
  constructor(bufferOf) {
    this.bufferOf = bufferOf;         // node's Buffer over some bytes
    this.writes = [];                 // [address, bytes] to go with the next answer
    this.asking = 0;                  // the thread whose question is open
    this.envs = [null];
    this.handles = [undefined];       // number -> value; 0 is none
    this.refs = [null];               // number -> {value, weak, count, env}
    this.free = [];
    this.callbacks = [null];          // functions the addon made: {env, cb, data}
    this.infos = [];                  // calls of them under way
    this.shadows = new Map();         // ArrayBuffer -> {at, size, last}
    this.wraps = new WeakMap();       // object -> {data, finalize, hint, env}
    this.externals = new WeakMap();
    this.tags = new WeakMap();
    this.works = new Map();
    this.nextId = 1;
    this.tsfns = new Map();
    this.deferred = [null];
    this.depth = 0;
    this.pending = null;              // {error}: an exception on its way
    this.later = [];                  // finalizers to run once the addon has returned
    this.registry = new FinalizationRegistry((f) => { ref(); complete(() => { unref(); this.finalize(f); }); });
    this.start();
  }

  // ---- the other side ----

  start() {
    const node = readHead(program.exe);
    const path = `/tmp/.node-addons-${sys(39)}-${sys(186)}`;
    const image = buildStub(librariesOf(node));
    u8.set(image, C.DATA + 4096);
    putString(DATA, path);
    let r = sys(C.HOST_WRITE_FILE, DATA, 0o1 | 0o100 | 0o1000, 0o700, C.DATA + 4096, image.length);
    if (r < 0) throw new Error(`cannot write ${path}`);
    const json = enc.encode(JSON.stringify({ file: path, args: ['node-addons'], env: program.env, fds: [0, 1, 2] }));
    u8.set(json, DATA);
    this.pid = withoutCommitting(() => sys(C.HOST_SPAWN, DATA, json.length));
    putString(DATA, path);
    sys(87, DATA); // unlink
    if (this.pid < 0) throw new Error('cannot start the program for native addons');
    const q = this.next();
    r = this.peek(Number(q.args[0]), 8 * Object.keys(GUEST).length);
    const table = new DataView(r.buffer, r.byteOffset);
    this.fn = Object.fromEntries(Object.entries(GUEST).map(([k, i]) => [k, table.getBigUint64(8 * i, true)]));
  }

  /** Answer the open question: a result (status 0), or a function to call and its arguments. */
  answer(status, words) {
    const size = 32 + 8 * words.length;
    // What does not fit goes ahead of the answer.
    let total = size;
    for (const [, b] of this.writes) total += 16 + b.length;
    const writes = this.writes.splice(0);
    if (total > DATA_SIZE) { for (const [at, b] of writes) this.poke(at, b); writes.length = 0; }
    dv.setInt32(DATA, this.asking, true); dv.setInt32(DATA + 4, status, true); dv.setInt32(DATA + 8, words.length, true); dv.setInt32(DATA + 12, writes.length, true);
    words.forEach((w, i) => dv.setBigUint64(DATA + 16 + 8 * i, big(w), true));
    let p = DATA + 16 + 8 * words.length;
    for (const [at, b] of writes) { dv.setFloat64(p, at, true); dv.setInt32(p + 8, b.length, true); u8.set(b, p + 12); p += 12 + b.length; }
    this.asking = 0;
    return p - DATA;
  }
  /** Wait for the next question, having given the answer of `length` bytes in DATA. */
  next(length = 0) {
    const r = sys(C.HOST_ADDON_RUN, this.pid, DATA, length);
    if (r < 0) throw Object.assign(new Error('The native addon crashed'), { code: 'ERR_ADDON_CRASHED' });
    this.asking = dv.getInt32(DATA, true);
    return { index: dv.getInt32(DATA + 4, true), args: Array.from({ length: 16 }, (_, i) => dv.getBigUint64(DATA + 8 + 8 * i, true)) };
  }
  peek(at, size) {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += DATA_SIZE) {
      const n = Math.min(DATA_SIZE, size - i);
      if (sys(C.HOST_ADDON_PEEK, this.pid, at + i, DATA, n) < 0) throw new Error('a native addon gave an address it does not have');
      out.set(u8.subarray(DATA, DATA + n), i);
    }
    return out;
  }
  poke(at, bytes) {
    for (let i = 0; i < bytes.length; i += DATA_SIZE) { const part = bytes.subarray(i, i + DATA_SIZE); u8.set(part, DATA); sys(C.HOST_ADDON_POKE, this.pid, at + i, DATA, part.length); }
  }
  /** Bytes up to a NUL, which come with the address of one. */
  cString(at) {
    const parts = [];
    for (;;) {
      const n = Math.min(4096 - (at % 4096), 1024), b = this.peek(at, n), end = b.indexOf(0);
      parts.push(end < 0 ? b : b.subarray(0, end));
      if (end >= 0) return this.join(parts);
      at += n;
    }
  }
  join(parts) { if (parts.length === 1) return parts[0]; const all = new Uint8Array(parts.reduce((n, b) => n + b.length, 0)); let at = 0; for (const b of parts) { all.set(b, at); at += b.length; } return all; }
  text(at, length) { return !at ? '' : utf8.decode(length === undefined || length === AUTO ? this.cString(Number(at)) : this.peek(Number(at), Number(length))); }
  words(at, n) { const b = this.peek(at, 8 * n), d = new DataView(b.buffer); return Array.from({ length: n }, (_, i) => d.getBigUint64(8 * i, true)); }
  write(at, bytes) { if (at) this.writes.push([Number(at), bytes]); }
  write64(at, v) { if (!at) return; const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, big(v), true); this.write(at, b); }
  write32(at, v) { if (!at) return; const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); this.write(at, b); }
  write8(at, v) { this.write(at, Uint8Array.of(v ? 1 : 0)); }

  /** Call a function of the guest's, whose questions are answered on the way. Returns its result. */
  call(fn, ...args) {
    const asking = this.asking;
    let q = this.next(this.answer(1, [fn, ...args, 0, 0, 0, 0, 0, 0].slice(0, 7)));
    while (q.index !== -2) {
      const status = this.serve(q);
      q = this.next(this.answer(0, [status]));
    }
    this.asking = asking;
    return q.args[0];
  }
  serve({ index, args }) {
    const name = FUNCTIONS[index], env = this.envs[Number(args[0] & 0xffffn)] ?? this.envs.at(-1), f = API[name];
    if (!f) { env.last = GENERIC_FAILURE; return GENERIC_FAILURE; }
    let status;
    const rest = [...args.slice(1, 6), ...args.slice(8)]; // past the sixth they are on the stack
    this.xmm0 = args[6];
    try { status = (name === 'napi_module_register' ? f(this, env, args[0]) : name === 'napi_fatal_error' ? f(this, env, ...args) : f(this, env, ...rest)) ?? OK; } catch (e) {
      if (typeof e === 'number') status = e; // a status thrown
      else { this.pending ??= { error: e }; status = PENDING; }
    }
    if (name !== 'napi_get_last_error_info') env.last = status;
    return status;
  }

  /** A call from the program into the addon: a scope of values, and memory in step on both sides. */
  enter(run) {
    const base = this.handles.length, outer = this.pending;
    this.pending = null;
    this.depth++;
    this.sync();
    try {
      const r = run();
      const value = typeof r === 'bigint' ? this.handles[Number(r)] : r;
      this.sync();
      if (this.pending) { const { error } = this.pending; this.pending = null; throw error; }
      return value;
    } finally {
      this.handles.length = base;
      this.pending = outer;
      if (--this.depth === 0) this.settle();
    }
  }
  settle() {
    // The addon may go on using what it has a reference to, on its threads too.
    const kept = new Set(this.refs.map((r) => { const v = r?.value ?? r?.weak?.deref(); return ArrayBuffer.isView(v) ? v.buffer : v; }));
    for (const [b, s] of this.shadows) if (!kept.has(b)) { this.shadows.delete(b); this.call(this.fn.free, s.at); }
    for (const f of this.later.splice(0)) this.finalize(f);
  }
  finalize({ env, finalize, data, hint }) {
    if (!finalize) return;
    try { this.enter(() => { this.call(finalize, env.id, data, hint); }); } catch (e) { queueMicrotask(() => { throw e; }); }
  }

  // ---- memory ----

  /** The guest's address of an ArrayBuffer. */
  shadow(buffer) {
    let s = this.shadows.get(buffer);
    if (!s) {
      const size = buffer.byteLength;
      s = { at: Number(this.call(this.fn.malloc, size + 16)), size, last: new Uint8Array(buffer).slice() };
      if (size) this.poke(s.at, s.last);
      this.shadows.set(buffer, s);
    }
    return s;
  }
  /** Whichever side has changed since the last time is right. */
  sync() {
    for (const [buffer, s] of this.shadows) {
      if (!s.size || buffer.byteLength !== s.size) continue;
      const mine = new Uint8Array(buffer), theirs = this.peek(s.at, s.size);
      if (!same(theirs, s.last)) { mine.set(theirs); s.last = theirs; } else if (!same(mine, s.last)) { s.last = mine.slice(); this.poke(s.at, s.last); }
    }
  }

  // ---- values ----

  handle(v) { return this.handles.push(v) - 1; }
  value(h) { const n = Number(h); if (!n || n >= this.handles.length) throw INVALID_ARG; return this.handles[n]; }
  object(h) { const v = this.value(h); if (!isObject(v)) throw OBJECT_EXPECTED; return v; }
  give(at, v) { if (!at) throw INVALID_ARG; this.write64(at, this.handle(v)); }

  /** A function of the program's that calls `cb` in the guest. */
  makeFunction(env, name, cb, data) {
    const guest = this;
    const f = function (...args) { // eslint-disable-line func-names
      return guest.enter(() => {
        const info = guest.infos.push({ self: this, args, target: new.target, data }) - 1;
        try { const r = guest.call(cb, env.id, info + 1); return Number(r) ? r : undefined; } finally { guest.infos.length = info; }
      });
    };
    Object.defineProperty(f, 'name', { value: name, configurable: true });
    Object.defineProperty(f, 'length', { value: 0, configurable: true });
    return f;
  }
  /** napi_property_descriptor, 64 bytes each. */
  define(env, target, list, count, pick) {
    const n = Number(count);
    if (!n) return;
    const words = this.words(Number(list), 8 * n);
    for (let i = 0; i < n; i++) {
      const [utf8Name, name, method, getter, setter, value, attributes, data] = words.slice(8 * i, 8 * i + 8);
      const key = utf8Name ? this.text(utf8Name) : this.value(name), a = Number(attributes & 0xffffffffn);
      const d = { enumerable: !!(a & 2), configurable: !!(a & 4) };
      const named = !pick ? '' : String(typeof key === 'symbol' ? key.description ?? '' : key); // only a class's functions have names
      if (getter || setter) { if (getter) d.get = this.makeFunction(env, named, getter, data); if (setter) d.set = this.makeFunction(env, named, setter, data); } else { d.writable = !!(a & 1); d.value = method ? this.makeFunction(env, named, method, data) : this.value(value); }
      Object.defineProperty(pick ? pick(a) : target, key, d);
    }
  }
  /** Keep native data with an object, and run its finalizer some time after the object is gone. */
  attach(map, env, object, data, finalize, hint) {
    const f = { env, data, finalize, hint };
    map.set(object, f);
    if (finalize) this.registry.register(object, f, f);
    return f;
  }
  reference(env, value, count) {
    const n = this.free.pop() ?? this.refs.length;
    const strong = Number(count) > 0 || !isObject(value);
    this.refs[n] = { value: strong ? value : null, weak: isObject(value) ? new WeakRef(value) : null, count: Number(count), env };
    return n;
  }
  bytesFrom(at, length) { const n = Number(length); return n ? this.peek(Number(at), n) : new Uint8Array(0); }

  // ---- loading ----

  load(module, filename, flags) {
    const env = { id: 0, filename, last: 0, data: 0n, cleanup: [], info: 0 };
    env.id = this.envs.push(env) - 1;
    const path = this.guestString(filename);
    this.registering = null;
    const handle = this.call(this.fn.dlopen, path, flags || 1);
    if (!handle) {
      const message = this.text(this.call(this.fn.dlerror));
      this.call(this.fn.free, path);
      // Made for V8 itself, or another library that is part of node.
      if (/symbol/.test(message) && /_ZN?K?\d|uv_|v8/.test(message)) unsupported(`The native addon ${filename}`);
      throw Object.assign(new Error(message), { code: 'ERR_DLOPEN_FAILED' });
    }
    const symbol = this.guestString('napi_register_module_v1');
    const init = this.call(this.fn.dlsym, handle, symbol) || this.registering;
    this.call(this.fn.free, path); this.call(this.fn.free, symbol);
    if (!init) unsupported(`The native addon ${filename}, which has no Node-API entry`);
    const { exports } = module;
    const result = this.enter(() => { const r = this.call(init, env.id, this.handle(exports)); return Number(r) ? r : undefined; });
    if (result !== undefined && result !== exports) module.exports = result;
  }
  guestString(s) { const b = enc.encode(`${s}\0`), at = this.call(this.fn.malloc, b.length); this.poke(Number(at), b); return at; }

  // ---- calls from the addon's threads ----

  onEvents() {
    const n = sys(C.HOST_ADDON_EVENTS, this.pid, DATA, DATA_SIZE);
    const words = Array.from({ length: Math.max(0, n) * 2 }, (_, i) => dv.getBigUint64(DATA + 8 * i, true));
    for (let i = 0; i < words.length; i += 2) {
      const id = Number(words[i] & 0xffffffffn), closed = words[i] >> 32n, data = words[i + 1], t = this.tsfns.get(id);
      if (!t) continue;
      ref();
      complete(() => {
        unref();
        if (closed) { this.tsfns.delete(id); t.hold(false); this.finalize({ env: t.env, finalize: t.finalize, data: t.finalizeData, hint: t.context }); return; }
        if (t.callJs) this.enter(() => { this.call(t.callJs, t.env.id, t.func ? this.handle(t.func) : 0, t.context, data); });
        else if (t.func) t.func.call(undefined);
      });
    }
    if (n * 16 >= DATA_SIZE - 16) this.onEvents();
  }
}
const same = (a, b) => {
  const n = a.length, words = n >> 3;
  if (!(a.byteOffset % 8) && !(b.byteOffset % 8)) {
    const x = new Float64Array(a.buffer, a.byteOffset, words), y = new Float64Array(b.buffer, b.byteOffset, words);
    let i = 0;
    for (; i < words; i++) if (x[i] !== y[i]) break; // NaNs differ from themselves: compared below
    for (i *= 8; i < n; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};
/** The start of node's binary, with its headers and tables. */
function readHead(path) {
  putString(DATA, path);
  const fd = sys(257, -100, DATA, 0o2000000, 0), size = 64 << 10;
  const parts = [], read = (at, n) => { const r = sys(17, fd, DATA, n, at); return u8.slice(DATA, DATA + Math.max(0, r)); };
  // The dynamic section may be anywhere: a sparse copy of what librariesOf looks at.
  const head = read(0, size), d = new DataView(head.buffer), num = (p) => Number(d.getBigUint64(p, true));
  let end = head.length;
  for (let i = 0, p = num(32); i < d.getUint16(56, true); i++, p += 56) if (d.getUint32(p, true) === 2) { const at = num(p + 8), b = read(at, num(p + 32)); parts.push([at, b]); end = Math.max(end, at + b.length); }
  const load = (v) => { for (let i = 0, p = num(32); i < d.getUint16(56, true); i++, p += 56) if (d.getUint32(p, true) === 1 && v >= num(p + 16) && v < num(p + 16) + num(p + 32)) return v - num(p + 16) + num(p + 8); return 0; };
  const [, dynamic] = parts[0], t = new DataView(dynamic.buffer);
  for (let p = 0; p + 16 <= dynamic.length; p += 16) if (Number(t.getBigUint64(p, true)) === 5) { const at = load(Number(t.getBigUint64(p + 8, true))); for (let i = 0; i < 4 * size * 16; i += size * 16) { const b = read(at + i, size * 16); if (!b.length) break; parts.push([at + i, b]); end = Math.max(end, at + i + b.length); } }
  sys(3, fd);
  const all = new Uint8Array(end);
  all.set(head);
  for (const [at, b] of parts) all.set(b, at);
  return all;
}

// ---- Node-API ----

const number = (g, h) => { const v = g.value(h); if (typeof v !== 'number') throw NUMBER_EXPECTED; return v; };
const bigint = (g, h) => { const v = g.value(h); if (typeof v !== 'bigint') throw BIGINT_EXPECTED; return v; };
const arrayBuffer = (g, h) => { const v = g.value(h); if (!(v instanceof ArrayBuffer) && !(v instanceof SharedArrayBuffer)) throw ARRAYBUFFER_EXPECTED; return v; };
const signed32 = (x) => Number(BigInt.asIntN(32, x));
const throwing = (C2) => (g, env, code, message) => { const e = new C2(g.text(message)); if (code) e.code = g.text(code); g.pending = { error: e }; };
const making = (C2) => (g, env, code, message, result) => { const m = g.value(message); if (typeof m !== 'string') throw STRING_EXPECTED; const e = new C2(m); if (Number(code)) e.code = g.value(code); g.give(result, e); };
const test = (is) => (g, env, h, result) => g.write8(result, is(g.value(h)));
const constant = (get) => (g, env, result) => g.give(result, get());
const viewInfo = (g, v) => { const s = g.shadow(v.buffer); return s.at + v.byteOffset; };
/** Text into the guest's buffer: as much as fits, ended by a zero; or its length alone. */
const string = (encode, unit) => (g, env, h, at, size, result) => {
  const v = g.value(h);
  if (typeof v !== 'string') throw STRING_EXPECTED;
  const b = encode(v);
  if (!at) { g.write64(result, b.length / unit); return; }
  if (!size) { g.write64(result, 0); return; }
  let n = Math.min(b.length, (Number(size) - 1) * unit);
  if (unit === 1 && n < b.length && encode !== toLatin1) while (n > 0 && (b[n] & 0xc0) === 0x80) n--; // not in the middle of a character
  const out = new Uint8Array(n + unit);
  out.set(b.subarray(0, n));
  g.write(at, out);
  g.write64(result, n / unit);
};
const toLatin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const toUtf16 = (s) => { const u = new Uint16Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new Uint8Array(u.buffer); };
const fromLatin1 = (g, env, at, length, result) => g.give(result, latin1(length === AUTO ? g.cString(Number(at)) : g.bytesFrom(at, length)));
const fromUtf8 = (g, env, at, length, result) => g.give(result, g.text(at, length));
const fromUtf16 = (g, env, at, length, result) => {
  let n = Number(length);
  if (length === AUTO) { n = 0; for (;; n += 128) { const w = new Uint16Array(g.peek(Number(at) + 2 * n, 256).buffer), i = w.indexOf(0); if (i >= 0) { n += i; break; } } }
  g.give(result, utf16.decode(g.bytesFrom(at, 2 * n)));
};
const external = (make) => (g, env, at, length, finalize, hint, result, copied) => { g.give(result, make(g, at, length)); g.write8(copied, 1); g.later.push({ env, finalize, data: at, hint }); };
const invoke = (g, self, f, argc, argv) => {
  const args = Number(argc) ? g.words(Number(argv), Number(argc)).map((h) => g.value(h)) : [], fn = g.value(f), t = g.value(self);
  if (typeof fn !== 'function') throw FUNCTION_EXPECTED;
  return leave(g, () => Reflect.apply(fn, t, args));
};
/** Run the program's code in the middle of the addon's. */
function leave(g, run) {
  if (g.pending) throw PENDING;
  g.sync();
  try { return run(); } finally { g.sync(); }
}
const keysOf = (g, o, prototypes, filter, conversion) => {
  const out = [];
  for (let x = o; x; x = prototypes ? Object.getPrototypeOf(x) : null) for (const k of Reflect.ownKeys(x)) {
    if ((filter & 16 && typeof k === 'symbol') || (filter & 8 && typeof k === 'string') || out.includes(k)) continue;
    const d = Reflect.getOwnPropertyDescriptor(x, k);
    if (!d || (filter & 1 && !(d.writable || d.set)) || (filter & 2 && !d.enumerable) || (filter & 4 && !d.configurable)) continue;
    out.push(k);
  }
  return conversion ? out : out.map((k) => (typeof k === 'string' && /^(0|[1-9]\d{0,8})$/.test(k) ? +k : k));
};

const API = {
  napi_module_register(g, env, mod) { g.registering = g.words(Number(mod) + 16, 1)[0]; },
  napi_get_last_error_info(g, env, result) {
    if (!env.info) env.info = Number(g.call(g.fn.malloc, 24));
    const m = MESSAGES[env.last];
    env.messages ??= new Map();
    if (m && !env.messages.has(m)) env.messages.set(m, g.guestString(m));
    g.write64(env.info, m ? env.messages.get(m) : 0); g.write64(env.info + 8, 0); g.write32(env.info + 16, 0); g.write32(env.info + 20, env.last);
    g.write64(result, env.info);
  },
  napi_get_undefined: constant(() => undefined), napi_get_null: constant(() => null), napi_get_global: constant(() => globalThis),
  napi_get_boolean(g, env, v, result) { g.give(result, (v & 0xffn) !== 0n); },

  napi_create_object: constant(() => ({})), napi_create_array: constant(() => []),
  napi_create_array_with_length(g, env, n, result) { g.give(result, new Array(Number(n))); },
  napi_create_double(g, env, result) { g.give(result, double(g.xmm0)); },
  napi_create_int32(g, env, v, result) { g.give(result, signed32(v)); },
  napi_create_uint32(g, env, v, result) { g.give(result, Number(v & 0xffffffffn)); },
  napi_create_int64(g, env, v, result) { g.give(result, Number(BigInt.asIntN(64, v))); },
  napi_create_bigint_int64(g, env, v, result) { g.give(result, BigInt.asIntN(64, v)); },
  napi_create_bigint_uint64(g, env, v, result) { g.give(result, v); },
  napi_create_bigint_words(g, env, sign, count, words, result) { let v = 0n; for (const w of g.words(Number(words), Number(count)).reverse()) v = (v << 64n) | w; g.give(result, signed32(sign) ? -v : v); },
  napi_create_string_latin1: fromLatin1, napi_create_string_utf8: fromUtf8, napi_create_string_utf16: fromUtf16,
  node_api_create_property_key_latin1: fromLatin1, node_api_create_property_key_utf8: fromUtf8, node_api_create_property_key_utf16: fromUtf16,
  node_api_create_external_string_latin1: external((g, at, n) => latin1(n === AUTO ? g.cString(Number(at)) : g.bytesFrom(at, n))),
  node_api_create_external_string_utf16: external((g, at, n) => utf16.decode(g.bytesFrom(at, 2n * n))),
  napi_create_symbol(g, env, description, result) { g.give(result, Symbol(Number(description) ? g.value(description) : undefined)); },
  node_api_symbol_for(g, env, at, length, result) { g.give(result, Symbol.for(g.text(at, length))); },
  napi_create_date(g, env, result) { g.give(result, new Date(double(g.xmm0))); },
  napi_create_function(g, env, name, length, cb, data, result) { g.give(result, g.makeFunction(env, g.text(name, length), cb, data)); },
  napi_create_external(g, env, data, finalize, hint, result) { const x = Object.create(null); g.attach(g.externals, env, x, data, finalize, hint); g.give(result, x); },
  napi_create_error: making(Error), napi_create_type_error: making(TypeError), napi_create_range_error: making(RangeError), node_api_create_syntax_error: making(SyntaxError),
  napi_create_promise(g, env, deferred, result) { const { promise, resolve, reject } = Promise.withResolvers(); g.write64(deferred, g.deferred.push({ resolve, reject }) - 1); g.give(result, promise); },
  napi_resolve_deferred(g, env, d, v) { g.deferred[Number(d)].resolve(g.value(v)); g.deferred[Number(d)] = null; },
  napi_reject_deferred(g, env, d, v) { g.deferred[Number(d)].reject(g.value(v)); g.deferred[Number(d)] = null; },

  napi_create_arraybuffer(g, env, n, data, result) { const b = new ArrayBuffer(Number(n)); if (data) g.write64(data, g.shadow(b).at); g.give(result, b); },
  node_api_create_sharedarraybuffer(g, env, n, data, result) { const b = new SharedArrayBuffer(Number(n)); if (data) g.write64(data, g.shadow(b).at); g.give(result, b); },
  napi_create_external_arraybuffer(g, env, at, n, finalize, hint, result) { g.give(result, g.bytesFrom(at, n).buffer); g.later.push({ env, finalize, data: at, hint }); },
  napi_create_buffer(g, env, n, data, result) { const b = new Uint8Array(Number(n)); if (data) g.write64(data, g.shadow(b.buffer).at); g.give(result, g.bufferOf(b)); },
  napi_create_buffer_copy(g, env, n, from, data, result) { const b = g.bytesFrom(from, n); if (data) g.write64(data, g.shadow(b.buffer).at); g.give(result, g.bufferOf(b)); },
  napi_create_external_buffer(g, env, n, at, finalize, hint, result) { g.give(result, g.bufferOf(g.bytesFrom(at, n))); g.later.push({ env, finalize, data: at, hint }); },
  node_api_create_buffer_from_arraybuffer(g, env, buffer, offset, length, result) { g.give(result, g.bufferOf(new Uint8Array(arrayBuffer(g, buffer), Number(offset), Number(length)))); },
  napi_create_typedarray(g, env, type, length, buffer, offset, result) { g.give(result, new globalThis[VIEWS[signed32(type)]](arrayBuffer(g, buffer), Number(offset), Number(length))); },
  napi_create_dataview(g, env, length, buffer, offset, result) { g.give(result, new DataView(arrayBuffer(g, buffer), Number(offset), Number(length))); },
  napi_get_arraybuffer_info(g, env, h, data, length) { const b = arrayBuffer(g, h); if (data) g.write64(data, g.shadow(b).at); g.write64(length, b.byteLength); },
  napi_get_buffer_info(g, env, h, data, length) { const v = g.value(h); if (!ArrayBuffer.isView(v)) throw INVALID_ARG; if (data) g.write64(data, viewInfo(g, v)); g.write64(length, v.byteLength); },
  napi_get_typedarray_info(g, env, h, type, length, data, buffer, offset) {
    const v = g.value(h);
    if (!ArrayBuffer.isView(v)) throw INVALID_ARG;
    g.write32(type, VIEWS.findIndex((n) => v instanceof globalThis[n])); g.write64(length, v.length);
    if (data) g.write64(data, viewInfo(g, v));
    if (buffer) g.give(buffer, v.buffer);
    g.write64(offset, v.byteOffset);
  },
  napi_get_dataview_info(g, env, h, length, data, buffer, offset) { const v = g.value(h); g.write64(length, v.byteLength); if (data) g.write64(data, viewInfo(g, v)); if (buffer) g.give(buffer, v.buffer); g.write64(offset, v.byteOffset); },
  napi_detach_arraybuffer(g, env, h) { const b = arrayBuffer(g, h); g.sync(); g.shadows.delete(b); b.transfer(); },

  napi_typeof(g, env, h, result) { const v = g.value(h); g.write32(result, isObject(v) && g.externals.has(v) ? 8 : v === null ? 1 : { undefined: 0, boolean: 2, number: 3, string: 4, symbol: 5, object: 6, function: 7, bigint: 9 }[typeof v]); },
  napi_get_value_double(g, env, h, result) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, number(g, h), true); g.write(result, b); },
  napi_get_value_int32(g, env, h, result) { g.write32(result, number(g, h) | 0); },
  napi_get_value_uint32(g, env, h, result) { g.write32(result, number(g, h) | 0); },
  napi_get_value_int64(g, env, h, result) { const n = number(g, h); g.write64(result, !Number.isFinite(n) ? 0 : n >= 2 ** 63 ? 2n ** 63n - 1n : n <= -(2 ** 63) ? -(2n ** 63n) : BigInt(Math.trunc(n))); },
  napi_get_value_bool(g, env, h, result) { const v = g.value(h); if (typeof v !== 'boolean') throw BOOLEAN_EXPECTED; g.write8(result, v); },
  napi_get_value_bigint_int64(g, env, h, result, lossless) { const v = bigint(g, h); g.write64(result, v); g.write8(lossless, BigInt.asIntN(64, v) === v); },
  napi_get_value_bigint_uint64(g, env, h, result, lossless) { const v = bigint(g, h); g.write64(result, v); g.write8(lossless, BigInt.asUintN(64, v) === v); },
  napi_get_value_bigint_words(g, env, h, sign, count, words) {
    const v = bigint(g, h), out = [], room = Number(g.words(Number(count), 1)[0]);
    for (let a = v < 0n ? -v : v; a; a >>= 64n) out.push(a & AUTO);
    g.write32(sign, v < 0n ? 1 : 0); g.write64(count, out.length);
    if (words) out.slice(0, room).forEach((w, i) => g.write64(Number(words) + 8 * i, w));
  },
  napi_get_value_string_utf8: string((s) => enc.encode(s), 1), napi_get_value_string_latin1: string(toLatin1, 1), napi_get_value_string_utf16: string(toUtf16, 2),
  napi_get_value_external(g, env, h, result) { const x = g.externals.get(g.value(h)); if (!x) throw INVALID_ARG; g.write64(result, x.data); },
  napi_get_date_value(g, env, h, result) { const v = g.value(h); if (!(v instanceof Date)) throw DATE_EXPECTED; const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v.getTime(), true); g.write(result, b); },
  napi_coerce_to_bool(g, env, h, result) { g.give(result, !!g.value(h)); }, napi_coerce_to_number(g, env, h, result) { g.give(result, Number(g.value(h))); },
  napi_coerce_to_string(g, env, h, result) { g.give(result, String(g.value(h))); }, napi_coerce_to_object(g, env, h, result) { g.give(result, Object(g.value(h))); },

  napi_is_array: test(Array.isArray), napi_is_arraybuffer: test((v) => v instanceof ArrayBuffer), node_api_is_sharedarraybuffer: test((v) => v instanceof SharedArrayBuffer), napi_is_buffer: test(ArrayBuffer.isView),
  napi_is_typedarray: test((v) => ArrayBuffer.isView(v) && !(v instanceof DataView)), napi_is_dataview: test((v) => v instanceof DataView), napi_is_date: test((v) => v instanceof Date),
  napi_is_promise: test((v) => v instanceof Promise), napi_is_error: test((v) => v instanceof Error || Object.prototype.toString.call(v) === '[object Error]'), napi_is_detached_arraybuffer: test((v) => v instanceof ArrayBuffer && !!v.detached),
  napi_strict_equals(g, env, a, b, result) { g.write8(result, g.value(a) === g.value(b)); },
  napi_instanceof(g, env, o, c, result) { const f = g.value(c); if (typeof f !== 'function') throw Object.assign(new TypeError('Constructor must be a function'), { code: 'ERR_NAPI_CONS_FUNCTION' }); g.write8(result, g.value(o) instanceof f); },

  napi_get_array_length(g, env, h, result) { const v = g.value(h); if (!Array.isArray(v)) throw ARRAY_EXPECTED; g.write32(result, v.length); },
  napi_get_prototype(g, env, h, result) { g.give(result, Object.getPrototypeOf(g.object(h))); },
  napi_get_property_names(g, env, h, result) { g.give(result, keysOf(g, g.object(h), true, 2 | 16, 1)); },
  napi_get_all_property_names(g, env, h, mode, filter, conversion, result) { g.give(result, keysOf(g, g.object(h), !signed32(mode), signed32(filter), signed32(conversion))); },
  napi_set_property(g, env, o, k, v) { const x = g.object(o), key = g.value(k), y = g.value(v); leave(g, () => { x[key] = y; }); },
  napi_get_property(g, env, o, k, result) { const x = Object(g.value(o)), key = g.value(k); g.give(result, leave(g, () => x[key])); },
  napi_has_property(g, env, o, k, result) { g.write8(result, g.value(k) in g.object(o)); },
  napi_has_own_property(g, env, o, k, result) { const key = g.value(k); if (typeof key !== 'string' && typeof key !== 'symbol') throw 4; g.write8(result, Object.hasOwn(g.object(o), key)); }, // eslint-disable-line no-throw-literal
  napi_delete_property(g, env, o, k, result) { g.write8(result, Reflect.deleteProperty(g.object(o), g.value(k))); },
  napi_set_named_property(g, env, o, name, v) { const x = g.object(o), key = g.text(name), y = g.value(v); leave(g, () => { x[key] = y; }); },
  napi_get_named_property(g, env, o, name, result) { const x = Object(g.value(o)), key = g.text(name); g.give(result, leave(g, () => x[key])); },
  napi_has_named_property(g, env, o, name, result) { g.write8(result, g.text(name) in g.object(o)); },
  napi_set_element(g, env, o, i, v) { g.object(o)[Number(i & 0xffffffffn)] = g.value(v); },
  napi_get_element(g, env, o, i, result) { g.give(result, g.object(o)[Number(i & 0xffffffffn)]); },
  napi_has_element(g, env, o, i, result) { g.write8(result, Number(i & 0xffffffffn) in g.object(o)); },
  napi_delete_element(g, env, o, i, result) { g.write8(result, Reflect.deleteProperty(g.object(o), Number(i & 0xffffffffn))); },
  napi_define_properties(g, env, o, count, list) { g.define(env, g.object(o), list, count); },
  napi_object_freeze(g, env, o) { Object.freeze(g.object(o)); }, napi_object_seal(g, env, o) { Object.seal(g.object(o)); },
  napi_type_tag_object(g, env, o, tag) { const x = g.object(o); if (g.tags.has(x)) throw INVALID_ARG; g.tags.set(x, g.words(Number(tag), 2).join()); },
  napi_check_object_type_tag(g, env, o, tag, result) { g.write8(result, g.tags.get(g.object(o)) === g.words(Number(tag), 2).join()); },

  napi_call_function(g, env, self, f, argc, argv, result) { const r = invoke(g, Number(self) ? self : g.handle(undefined), f, argc, argv); if (result) g.give(result, r); },
  napi_make_callback(g, env, context, self, f, argc, argv, result) { const r = invoke(g, self, f, argc, argv); if (result) g.give(result, r); },
  napi_new_instance(g, env, c, argc, argv, result) { const args = Number(argc) ? g.words(Number(argv), Number(argc)).map((h) => g.value(h)) : [], f = g.value(c); if (typeof f !== 'function') throw FUNCTION_EXPECTED; g.give(result, leave(g, () => Reflect.construct(f, args))); },
  napi_get_cb_info(g, env, info, argc, argv, self, data) {
    const i = g.infos[Number(info) - 1];
    if (argc) {
      if (argv) { const room = Number(g.words(Number(argc), 1)[0]), b = new Uint8Array(8 * room), d = new DataView(b.buffer); let none = 0; for (let k = 0; k < room; k++) d.setBigUint64(8 * k, BigInt(k < i.args.length ? g.handle(i.args[k]) : none ||= g.handle(undefined)), true); if (room) g.write(argv, b); }
      g.write64(argc, i.args.length);
    }
    if (self) g.give(self, i.self);
    g.write64(data, i.data);
  },
  napi_get_new_target(g, env, info, result) { const { target } = g.infos[Number(info) - 1]; if (target) g.give(result, target); else g.write64(result, 0); },
  napi_define_class(g, env, name, length, constructor, data, count, list, result) {
    const f = g.makeFunction(env, g.text(name, length), constructor, data);
    g.define(env, f, list, count, (attributes) => (attributes & 1024 ? f : f.prototype));
    g.give(result, f);
  },

  napi_wrap(g, env, o, data, finalize, hint, result) { const x = g.object(o); if (g.wraps.has(x)) throw INVALID_ARG; g.attach(g.wraps, env, x, data, finalize, hint); if (result) g.write64(result, g.reference(env, x, 0)); },
  napi_unwrap(g, env, o, result) { const w = g.wraps.get(g.object(o)); if (!w) throw INVALID_ARG; g.write64(result, w.data); },
  napi_remove_wrap(g, env, o, result) { const x = g.object(o), w = g.wraps.get(x); if (!w) throw INVALID_ARG; g.wraps.delete(x); g.registry.unregister(w); g.write64(result, w.data); },
  napi_add_finalizer(g, env, o, data, finalize, hint, result) { const x = g.object(o), f = { env, data, finalize, hint }; g.registry.register(x, f, f); if (result) g.write64(result, g.reference(env, x, 0)); },
  node_api_post_finalizer(g, env, finalize, data, hint) { g.later.push({ env, finalize, data, hint }); },
  napi_create_reference(g, env, h, count, result) { g.write64(result, g.reference(env, g.value(h), count & 0xffffffffn)); },
  napi_delete_reference(g, env, r) { const x = g.refs[Number(r)]; if (!x) throw INVALID_ARG; g.refs[Number(r)] = null; g.free.push(Number(r)); },
  napi_reference_ref(g, env, r, result) { const x = g.refs[Number(r)]; if (++x.count === 1 && x.weak) x.value = x.weak.deref() ?? null; g.write32(result, x.count); },
  napi_reference_unref(g, env, r, result) { const x = g.refs[Number(r)]; if (!x.count) throw GENERIC_FAILURE; if (--x.count === 0 && x.weak) x.value = null; g.write32(result, x.count); },
  napi_get_reference_value(g, env, r, result) { const x = g.refs[Number(r)]; if (!x) throw INVALID_ARG; const v = x.count || !x.weak ? x.value : x.weak.deref(); if (v === undefined && x.weak) g.write64(result, 0); else g.give(result, v); },

  // Values live until the call from the program ends: scopes within it only need to nest.
  napi_open_handle_scope(g, env, result) { g.write64(result, 1); }, napi_close_handle_scope() {},
  napi_open_escapable_handle_scope(g, env, result) { g.write64(result, 1); }, napi_close_escapable_handle_scope() {},
  napi_escape_handle(g, env, scope, h, result) { g.write64(result, h); },
  napi_open_callback_scope(g, env, resource, context, result) { g.write64(result, 1); }, napi_close_callback_scope() {},
  napi_async_init(g, env, resource, name, result) { g.write64(result, 1); }, napi_async_destroy() {},

  napi_throw(g, env, h) { g.pending = { error: g.value(h) }; },
  napi_throw_error: throwing(Error), napi_throw_type_error: throwing(TypeError), napi_throw_range_error: throwing(RangeError), node_api_throw_syntax_error: throwing(SyntaxError),
  napi_is_exception_pending(g, env, result) { g.write8(result, !!g.pending); },
  napi_get_and_clear_last_exception(g, env, result) { const p = g.pending; g.pending = null; g.give(result, p ? p.error : undefined); },
  napi_fatal_exception(g, env, h) { const e = g.value(h); queueMicrotask(() => { throw e; }); },
  napi_fatal_error(g, env, where, whereLength, message, messageLength) { const m = g.text(message, messageLength); writeAll(2, `FATAL ERROR: ${g.text(where, whereLength)} ${m}\n`); globalThis['process'].abort(); },

  napi_create_async_work(g, env, resource, name, execute, finish, data, result) { const id = g.nextId++; g.works.set(id, { env, execute, finish, data, queued: false }); g.write64(result, id); },
  napi_queue_async_work(g, env, id) {
    const w = g.works.get(Number(id));
    w.queued = true;
    ref();
    // On this side's time, as the addon's own thread is the one that would wait for it.
    complete(() => { unref(); if (!w.queued) return; w.queued = false; g.enter(() => { g.call(w.execute, w.env.id, w.data); }); if (w.finish) g.enter(() => { g.call(w.finish, w.env.id, OK, w.data); }); });
  },
  napi_cancel_async_work(g, env, id) { const w = g.works.get(Number(id)); if (!w.queued) throw GENERIC_FAILURE; w.queued = false; ref(); complete(() => { unref(); if (w.finish) g.enter(() => { g.call(w.finish, w.env.id, CANCELLED, w.data); }); }); },
  napi_delete_async_work(g, env, id) { g.works.delete(Number(id)); },

  napi_create_threadsafe_function(g, env, func, resource, name, most, threads, finalizeData, finalize, context, callJs, result) {
    const id = g.nextId++;
    let held = false;
    const hold = (on) => { if (on !== held) { held = on; if (on) ref(); else unref(); } };
    hold(true);
    g.tsfns.set(id, { env, func: Number(func) ? g.value(func) : null, finalizeData, finalize, context, callJs, hold });
    sys(C.HOST_ADDON_TSFN, g.pid, id, Number(context), Number(threads));
    g.write64(result, id);
  },
  napi_ref_threadsafe_function(g, env, f) { g.tsfns.get(Number(f))?.hold(true); },
  napi_unref_threadsafe_function(g, env, f) { g.tsfns.get(Number(f))?.hold(false); },

  napi_set_instance_data(g, env, data) { env.data = data; }, napi_get_instance_data(g, env, result) { g.write64(result, env.data); },
  napi_add_env_cleanup_hook() {}, napi_remove_env_cleanup_hook() {}, napi_add_async_cleanup_hook(g, env, hook, arg, handle) { g.write64(handle, 1); }, napi_remove_async_cleanup_hook() {},
  napi_adjust_external_memory(g, env, change, result) { g.write64(result, 0); },
  napi_get_version(g, env, result) { g.write32(result, 10); },
  napi_get_node_version(g, env, result) {
    if (!env.version) { env.version = Number(g.call(g.fn.malloc, 24)); const [a, b, c] = globalThis['process'].versions.node.split('.').map(Number); g.write32(env.version, a); g.write32(env.version + 4, b); g.write32(env.version + 8, c); g.write64(env.version + 16, g.guestString('node')); }
    g.write64(result, env.version);
  },
  node_api_get_module_file_name(g, env, result) { env.url ??= g.guestString(`file://${encodeURI(env.filename)}`); g.write64(result, env.url); },
  napi_run_script(g, env, h, result) { const s = g.value(h); if (typeof s !== 'string') throw STRING_EXPECTED; g.give(result, leave(g, () => (0, eval)(s))); },
};
