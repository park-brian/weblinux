// V8's serialization of values (ValueSerializer, format version 15), which
// `v8.serialize` writes and messages between threads are in here.
//
// A delegate decides what is not data: `hostObject(value)` says whether a
// value is written by `writeHostObject`, and `external(value)` gives a number
// for memory that is shared rather than copied. The reader has the reverse.

const VERSION = 15;
const T = (c) => c.charCodeAt(0);
const VIEWS = { Int8Array: 'b', Uint8Array: 'B', Uint8ClampedArray: 'C', Int16Array: 'w', Uint16Array: 'W', Int32Array: 'd', Uint32Array: 'D', Float16Array: 'h', Float32Array: 'f', Float64Array: 'F', BigInt64Array: 'q', BigUint64Array: 'Q', DataView: '?' };
const VIEW_OF = Object.fromEntries(Object.entries(VIEWS).map(([k, v]) => [T(v), k]));
const ERRORS = { EvalError: 'E', RangeError: 'R', ReferenceError: 'F', SyntaxError: 'S', TypeError: 'T', URIError: 'U' };
const ERROR_OF = Object.fromEntries(Object.entries(ERRORS).map(([k, v]) => [T(v), k]));
const FLAGS = 'gimyusdv'; // by bit
const utf8 = new TextDecoder(), utf16 = new TextDecoder('utf-16le', { ignoreBOM: true });
const typedArrayName = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;
const { hasOwnProperty } = Object.prototype;

/** Whether `read` finds an internal slot in x, which only real objects of the kind have. */
const has = (read, x) => { try { read.call(x); return true; } catch { return false; } };
const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
const mapSize = getter(Map.prototype, 'size'), setSize = getter(Set.prototype, 'size'), bufferLength = getter(ArrayBuffer.prototype, 'byteLength'), sharedLength = getter(SharedArrayBuffer.prototype, 'byteLength');
const source = getter(RegExp.prototype, 'source'), time = Date.prototype.getTime;
const hostHas = { weak: WeakMap.prototype.has, weakSet: WeakSet.prototype.has, deref: WeakRef.prototype.deref };

export class Writer {
  /** @param {{hostObject?(x: object): boolean, writeHostObject?(x: object): void, external?(x: object): number | undefined, error?(message: string): Error, viewsAreHost?: boolean}} delegate */
  constructor(delegate = {}) {
    this.delegate = delegate;
    this.u8 = new Uint8Array(256);
    this.length = 0;
    this.ids = new Map();
    this.transferred = new Map(); // ArrayBuffer -> number
  }
  room(n) {
    if (this.length + n <= this.u8.length) return;
    const u = new Uint8Array(Math.max(this.u8.length * 2, this.length + n));
    u.set(this.u8.subarray(0, this.length));
    this.u8 = u;
  }
  bytes() { return this.u8.slice(0, this.length); }
  byte(b) { if (this.length === this.u8.length) this.room(1); this.u8[this.length++] = b; }
  tag(c) { this.byte(c.charCodeAt(0)); }
  varint(n) { while (n >= 128) { this.byte((n % 128) | 128); n = Math.floor(n / 128); } this.byte(n); }
  varint64(n) { while (n >= 128n) { this.byte(Number(n & 127n) | 128); n >>= 7n; } this.byte(Number(n)); }
  raw(u) { this.room(u.length); this.u8.set(u, this.length); this.length += u.length; }
  double(x) { this.room(8); new DataView(this.u8.buffer).setFloat64(this.length, x, true); this.length += 8; }
  header() { this.byte(0xff); this.byte(VERSION); }

  string(s) {
    const n = s.length;
    let wide = false;
    for (let i = 0; i < n; i++) if (s.charCodeAt(i) > 255) { wide = true; break; }
    if (!wide) {
      this.tag('"'); this.varint(n); this.room(n);
      for (let i = 0; i < n; i++) this.u8[this.length + i] = s.charCodeAt(i);
      this.length += n;
      return;
    }
    let size = 1;
    for (let k = 2 * n; k >= 128; k >>>= 7) size++;
    if ((this.length + 1 + size) & 1) this.byte(0); // so that the characters are aligned
    this.tag('c'); this.varint(2 * n); this.room(2 * n);
    for (let i = 0; i < n; i++) { const c = s.charCodeAt(i); this.u8[this.length++] = c & 255; this.u8[this.length++] = c >> 8; }
  }
  bigint(b) {
    const negative = b < 0n;
    let v = negative ? -b : b;
    const digits = [];
    while (v) { digits.push(Number(v & 255n)); v >>= 8n; }
    while (digits.length % 8) digits.push(0);
    this.varint((digits.length << 1) | (negative ? 1 : 0));
    this.raw(Uint8Array.from(digits));
  }

  value(x) {
    switch (typeof x) {
      case 'undefined': this.tag('_'); return;
      case 'boolean': this.tag(x ? 'T' : 'F'); return;
      case 'number':
        if ((x | 0) === x && !Object.is(x, -0)) { this.tag('I'); this.varint(((x << 1) ^ (x >> 31)) >>> 0); } else { this.tag('N'); this.double(x); }
        return;
      case 'bigint': this.tag('Z'); this.bigint(x); return;
      case 'string': this.string(x); return;
      case 'symbol': this.fail(x); return;
    }
    if (x === null) { this.tag('0'); return; }
    this.object(x);
  }
  fail(x) {
    let shown;
    try { shown = typeof x === 'symbol' ? String(x) : typeof x === 'function' ? Function.prototype.toString.call(x) : `#<${x.constructor?.name || 'Object'}>`; } catch { shown = '#<Object>'; }
    const message = `${shown} could not be cloned.`;
    throw this.delegate.error?.(message) ?? new Error(message);
  }

  object(x) {
    const { delegate, ids } = this;
    let id = ids.get(x);
    const isView = ArrayBuffer.isView(x);
    if (isView && id === undefined && !delegate.viewsAreHost) this.object(x.buffer); // its memory goes first
    if (id !== undefined) { this.tag('^'); this.varint(id); return; }
    id = ids.size;
    ids.set(x, id);
    if (delegate.hostObject?.(x)) { this.tag('\\'); delegate.writeHostObject(x); return; }
    if (typeof x === 'function') { this.fail(x); return; }
    if (isView) {
      if (delegate.viewsAreHost) { this.tag('\\'); delegate.writeHostObject(x); return; }
      this.tag('V'); this.tag(VIEWS[typedArrayName.call(x) ?? 'DataView']); this.varint(x.byteOffset); this.varint(x.byteLength); this.varint(0);
      return;
    }
    if (Array.isArray(x)) { this.array(x); return; }
    const proto = Object.getPrototypeOf(x);
    if (proto === Object.prototype || proto === null) {
      // Most objects; but a slot may hide under any prototype.
      if (Object.prototype.toString.call(x) === '[object Object]') { this.plain(x); return; }
    }
    if (has(mapSize, x)) {
      this.tag(';');
      const entries = [];
      Map.prototype.forEach.call(x, (v, k) => entries.push(k, v));
      for (const e of entries) this.value(e);
      this.tag(':'); this.varint(entries.length);
    } else if (has(setSize, x)) {
      this.tag('\'');
      const entries = [];
      Set.prototype.forEach.call(x, (v) => entries.push(v));
      for (const e of entries) this.value(e);
      this.tag(','); this.varint(entries.length);
    } else if (has(time, x)) { this.tag('D'); this.double(time.call(x)); } else if (x !== RegExp.prototype && has(RegExp.prototype[Symbol.match] && source, x)) {
      this.tag('R'); this.string(source.call(x));
      let flags = 0;
      for (const c of x.flags) flags |= 1 << FLAGS.indexOf(c);
      this.varint(flags);
    } else if (has(bufferLength, x)) this.arrayBuffer(x);
    else if (has(sharedLength, x) || (typeof WebAssembly === 'object' && x instanceof WebAssembly.Module)) {
      const n = delegate.external?.(x);
      if (n === undefined) this.fail(x);
      this.tag(has(sharedLength, x) ? 'u' : 'w'); this.varint(n);
    } else if (has(Boolean.prototype.valueOf, x)) this.tag(Boolean.prototype.valueOf.call(x) ? 'y' : 'x');
    else if (has(Number.prototype.valueOf, x)) { this.tag('n'); this.double(Number.prototype.valueOf.call(x)); } else if (has(String.prototype.valueOf, x) && Object.prototype.toString.call(x) === '[object String]') { this.tag('s'); this.string(String.prototype.valueOf.call(x)); } else if (has(BigInt.prototype.valueOf, x)) { this.tag('z'); this.bigint(BigInt.prototype.valueOf.call(x)); } else if (isError(x)) this.error(x);
    else if (has(Symbol.prototype.valueOf, x) || x instanceof Promise || isWeak(x)) this.fail(x);
    else this.plain(x);
  }
  key(k) { const n = +k; if (n >= 0 && n < 4294967295 && Math.floor(n) === n && String(n) === k) this.value(n); else this.string(k); }
  properties(x, keys) {
    let n = 0;
    for (const k of keys) {
      if (!hasOwnProperty.call(x, k)) continue; // gone since
      this.key(k);
      this.value(x[k]);
      n++;
    }
    return n;
  }
  plain(x) { this.tag('o'); const n = this.properties(x, Object.keys(x)); this.tag('{'); this.varint(n); }
  array(x) {
    const { length } = x, keys = Object.keys(x);
    // Sparse if there is a hole, as V8's arrays with one are not packed.
    let packed = keys.length >= length;
    if (packed && length) packed = keys[length - 1] === String(length - 1);
    if (packed) {
      this.tag('A'); this.varint(length);
      for (let i = 0; i < length; i++) { if (i >= x.length) this.tag('-'); else this.value(x[i]); }
      const n = this.properties(x, keys.slice(length));
      this.tag('$'); this.varint(n); this.varint(length);
    } else {
      this.tag('a'); this.varint(length);
      const n = this.properties(x, keys);
      this.tag('@'); this.varint(n); this.varint(length);
    }
  }
  arrayBuffer(x) {
    const id = this.transferred.get(x);
    if (id !== undefined) { this.tag('t'); this.varint(id); return; }
    if (x.detached) { const message = 'An ArrayBuffer is detached and could not be cloned.'; throw this.delegate.error?.(message) ?? new Error(message); }
    if (x.resizable) { this.tag('~'); this.varint(x.byteLength); this.varint(x.maxByteLength); } else { this.tag('B'); this.varint(x.byteLength); }
    this.raw(new Uint8Array(x));
  }
  error(x) {
    this.tag('r');
    const own = (k) => { const d = Object.getOwnPropertyDescriptor(x, k); return d && ('value' in d ? d.value : k === 'stack' ? x.stack : undefined); };
    const name = `${x.name}`, message = own('message'), stack = own('stack');
    if (ERRORS[name]) this.tag(ERRORS[name]);
    if (message !== undefined) { this.tag('m'); this.string(`${message}`); }
    if (hasOwnProperty.call(x, 'cause')) { this.tag('c'); this.value(x.cause); }
    if (typeof stack === 'string') { this.tag('s'); this.string(stack); }
    this.tag('.');
  }
}
const isError = (x) => (Error.isError ? Error.isError(x) : Object.prototype.toString.call(x) === '[object Error]');
const isWeak = (x) => { try { hostHas.weak.call(x, x); return true; } catch { /* not one */ } try { hostHas.weakSet.call(x, x); return true; } catch { /* not one */ } return has(hostHas.deref, x); };

export class Reader {
  /** @param {{readHostObject?(): object, external?(n: number): object}} delegate */
  constructor(bytes, delegate = {}) {
    this.u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength); // not a Buffer, whose slices are not copies
    this.at = 0;
    this.delegate = delegate;
    this.objects = [];
    this.transferred = new Map(); // number -> ArrayBuffer
    this.version = 0;
  }
  bad() { throw this.delegate.error?.('Unable to deserialize cloned data.') ?? new Error('Unable to deserialize cloned data.'); }
  byte() { if (this.at >= this.u8.length) this.bad(); return this.u8[this.at++]; }
  varint() { let n = 0, f = 1, b; do { b = this.byte(); n += (b & 127) * f; f *= 128; } while (b & 128); return n; }
  varint64() { let n = 0n, s = 0n, b; do { b = this.byte(); n |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return BigInt.asUintN(64, n); }
  raw(n) { if (n > this.u8.length - this.at) this.bad(); this.at += n; return this.u8.subarray(this.at - n, this.at); }
  double() { const u = this.raw(8); return new DataView(u.buffer, u.byteOffset, 8).getFloat64(0, true); }
  header() { if (this.u8[this.at] === 0xff) { this.at++; this.version = this.varint(); if (this.version > VERSION) this.bad(); } }
  tag() { let t; do { t = this.byte(); } while (t === 0); return t; }
  peek() { let i = this.at; while (this.u8[i] === 0) i++; return this.u8[i]; }
  next(c) { if (this.peek() !== T(c)) return false; this.tag(); return true; }
  string(t = this.tag()) {
    if (t === T('"')) { const u = this.raw(this.varint()); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return s; }
    if (t === T('c')) return utf16.decode(this.raw(this.varint()));
    if (t === T('S')) return utf8.decode(this.raw(this.varint()));
    return this.bad();
  }
  bigint() {
    const field = this.varint(), u = this.raw(field >> 1);
    let v = 0n;
    for (let i = u.length; i-- > 0;) v = (v << 8n) | BigInt(u[i]);
    return field & 1 ? -v : v;
  }
  /** Remember an object by the number that references to it use. */
  keep(x) { this.objects.push(x); return x; }

  value() {
    const t = this.tag();
    switch (String.fromCharCode(t)) {
      case '_': return undefined;
      case '-': return HOLE;
      case '0': return null;
      case 'T': return true;
      case 'F': return false;
      case 'I': { const n = this.varint(); return (n >>> 1) ^ -(n & 1); }
      case 'U': return this.varint();
      case 'N': return this.double();
      case 'Z': return this.bigint();
      case '"': case 'c': case 'S': return this.string(t);
      case '^': { const x = this.objects[this.varint()]; if (x === undefined) this.bad(); return this.view(x); }
      case 'o': { const o = this.keep({}); const n = this.properties(o, '{'); if (this.varint() !== n) this.bad(); return o; }
      case 'A': {
        const length = this.varint();
        if (length > this.u8.length - this.at) this.bad();
        const a = this.keep(new Array(length));
        for (let i = 0; i < length; i++) { const v = this.value(); if (v !== HOLE) a[i] = v; }
        this.properties(a, '$'); this.varint(); this.varint();
        return a;
      }
      case 'a': { const a = this.keep([]); a.length = this.varint(); this.properties(a, '@'); this.varint(); this.varint(); return a; }
      case 'D': return this.keep(new Date(this.double()));
      case 'y': return this.keep(Object(true));
      case 'x': return this.keep(Object(false));
      case 'n': return this.keep(Object(this.double()));
      case 'z': return this.keep(Object(this.bigint()));
      case 's': return this.keep(Object(this.string()));
      case 'R': { const s = this.string(), f = this.varint(); return this.keep(new RegExp(s, [...FLAGS].filter((_, i) => f & (1 << i)).join(''))); }
      case ';': { const m = this.keep(new Map()); while (!this.next(':')) { const k = this.value(); m.set(k, this.value()); } this.varint(); return m; }
      case '\'': { const s = this.keep(new Set()); while (!this.next(',')) s.add(this.value()); this.varint(); return s; }
      case 'B': { const n = this.varint(); return this.view(this.keep(this.raw(n).slice().buffer)); }
      case '~': { const n = this.varint(), b = new ArrayBuffer(n, { maxByteLength: this.varint() }); new Uint8Array(b).set(this.raw(n)); return this.view(this.keep(b)); }
      case 't': { const b = this.transferred.get(this.varint()); if (!b) this.bad(); return this.view(this.keep(b)); }
      case 'u': case 'w': { const x = this.delegate.external?.(this.varint()); if (!x) this.bad(); return this.view(this.keep(x)); }
      case 'r': return this.error();
      case '\\': { const i = this.objects.push(undefined) - 1; return (this.objects[i] = this.delegate.readHostObject?.() ?? this.bad()); }
    }
    return this.bad();
  }
  properties(o, end) {
    let n = 0;
    while (!this.next(end)) {
      const k = this.value(), v = this.value();
      if (typeof k !== 'string' && typeof k !== 'number') this.bad();
      if (k === '__proto__') Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); else o[k] = v;
      n++;
    }
    return n;
  }
  /** Memory may be followed by the view of it that is meant. */
  view(x) {
    if (!(x instanceof ArrayBuffer || x instanceof SharedArrayBuffer) || !this.next('V')) return x;
    const name = VIEW_OF[this.byte()], offset = this.varint(), length = this.varint();
    if (this.version >= 14 || !this.version) this.varint();
    const C = globalThis[name];
    if (!C) this.bad();
    return this.keep(new C(x, offset, length / (C.BYTES_PER_ELEMENT ?? 1)));
  }
  error() {
    const i = this.objects.push(undefined) - 1;
    let C = Error, message, cause = HOLE, stack;
    for (;;) {
      const t = this.byte();
      if (ERROR_OF[t]) C = globalThis[ERROR_OF[t]];
      else if (t === T('m')) message = this.string();
      else if (t === T('c')) cause = this.value();
      else if (t === T('s')) stack = this.string();
      else if (t === T('.')) break;
      else this.bad();
    }
    const e = new C(message);
    Object.defineProperty(e, 'stack', { value: stack, writable: true, configurable: true, enumerable: false });
    if (cause !== HOLE) Object.defineProperty(e, 'cause', { value: cause, writable: true, configurable: true, enumerable: false });
    return (this.objects[i] = e);
  }
}
const HOLE = Symbol('hole');
