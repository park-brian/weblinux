// node's `buffer`, `string_decoder` and `encoding_binding` bindings.

import { TextEncoder, TextDecoder, URL } from './browser.js';

const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { ignoreBOM: true }), fatal = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
const fatalBom = new TextDecoder('utf-8', { fatal: true }), lossyBom = new TextDecoder('utf-8');
const utf16 = new TextDecoder('utf-16le', { ignoreBOM: true });
/** The bytes of a view or buffer, as a plain array of them: a Buffer's own `slice` and `indexOf` differ. */
const u8of = (x) => (ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x));
const plain = (x) => (x.buffer instanceof SharedArrayBuffer ? x.slice() : x); // TextDecoder takes no shared memory

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const UNHEX = new Int8Array(256).fill(-1);
for (let i = 0; i < 16; i++) { UNHEX['0123456789abcdef'.charCodeAt(i)] = i; UNHEX['0123456789ABCDEF'.charCodeAt(i)] = i; }
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', B64URL = `${B64.slice(0, 62)}-_`;
const UN64 = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i++) { UN64[B64.charCodeAt(i)] = i; UN64[B64URL.charCodeAt(i)] = i; }

function chars(u, from, to, mask = 0xff) {
  let s = '';
  for (let i = from; i < to; i += 8192) {
    const part = u.subarray(i, Math.min(to, i + 8192));
    s += String.fromCharCode.apply(null, mask === 0xff ? part : part.map((c) => c & mask));
  }
  return s;
}

export const toUtf8 = (u, from = 0, to = u.length) => {
  if (to - from < 24) {
    let s = '';
    for (let i = from; i < to; i++) { const c = u[i]; if (c > 127) return dec.decode(plain(u.subarray(from, to))); s += String.fromCharCode(c); }
    return s;
  }
  return dec.decode(plain(u.subarray(from, to)));
};
const toHex = (u, from, to) => { let s = ''; for (let i = from; i < to; i++) s += HEX[u[i]]; return s; };
function toBase64(u, from, to, url) {
  const T = url ? B64URL : B64;
  let s = '', i = from;
  const parts = [];
  for (; i + 2 < to; i += 3) {
    const v = (u[i] << 16) | (u[i + 1] << 8) | u[i + 2];
    s += T[v >> 18] + T[(v >> 12) & 63] + T[(v >> 6) & 63] + T[v & 63];
    if (s.length > 65536) { parts.push(s); s = ''; }
  }
  if (to - i === 1) { const v = u[i] << 16; s += T[v >> 18] + T[(v >> 12) & 63] + (url ? '' : '=='); }
  else if (to - i === 2) { const v = (u[i] << 16) | (u[i + 1] << 8); s += T[v >> 18] + T[(v >> 12) & 63] + T[(v >> 6) & 63] + (url ? '' : '='); }
  return parts.length ? parts.join('') + s : s;
}
function fromBase64(s, u, at, max) {
  let bits = 0, n = 0, o = at;
  const end = at + max;
  for (let i = 0; i < s.length && o < end; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) break;
    const v = c < 256 ? UN64[c] : -1;
    if (v < 0) continue;
    bits = (bits << 6) | v;
    n += 6;
    if (n >= 8) { n -= 8; u[o++] = bits >> n; bits &= (1 << n) - 1; }
  }
  return o - at;
}
const ucs2 = (u, from, to) => utf16lossless(u, from, to - ((to - from) & 1));
function utf16lossless(u, from, to) { // TextDecoder replaces lone surrogates; node keeps them
  if (to - from > 4096) { const s = utf16.decode(plain(u.subarray(from, to))); if (!s.includes('\ufffd')) return s; }
  let s = '';
  for (let i = from; i < to; i += 2) s += String.fromCharCode(u[i] | (u[i + 1] << 8));
  return s;
}

const range = (u, start, end) => [Math.min(start ?? 0, u.length), Math.min(end ?? u.length, u.length)];
const slice = (fn) => function (start, end) { const u = u8of(this); const [a, b] = range(u, start, end); return a >= b ? '' : fn(u, a, b); };
function writeRoom(u, at, len) { at ??= 0; if (at > u.length) throw Object.assign(new RangeError('"offset" is outside of buffer bounds'), { code: 'ERR_BUFFER_OUT_OF_BOUNDS' }); return [at, Math.min(len ?? Infinity, u.length - at)]; }
const latin = (s, u, at, n) => { n = Math.min(n, s.length); for (let i = 0; i < n; i++) u[at + i] = s.charCodeAt(i); return n; };
const wide = (s, u, at, n) => { n = Math.min(n >> 1, s.length); for (let i = 0; i < n; i++) { const c = s.charCodeAt(i); u[at + 2 * i] = c; u[at + 2 * i + 1] = c >> 8; } return 2 * n; };
const hex = (s, u, at, n) => {
  n = Math.min(n, s.length >> 1);
  for (let i = 0; i < n; i++) { const a = UNHEX[s.charCodeAt(2 * i) & 0xff], b = UNHEX[s.charCodeAt(2 * i + 1) & 0xff]; if (a < 0 || b < 0) return i; u[at + i] = (a << 4) | b; }
  return n;
};
const utf8Into = (s, u, at, n) => {
  if (u.buffer instanceof SharedArrayBuffer) { const b = enc.encode(s).subarray(0, n); u.set(b, at); return b.length; }
  return enc.encodeInto(s, u.subarray(at, at + n)).written;
};
const write = (fn) => function (s, offset, length) { const u = u8of(this); const [at, n] = writeRoom(u, offset, length); return fn(s, u, at, n); };
const writeStatic = (fn) => (buf, s, offset, length) => { const u = u8of(buf); const [at, n] = writeRoom(u, offset, length); return fn(s, u, at, n); };

/** Bytes of a string in one of node's encodings. */
export function encodeString(s, encoding) {
  switch (`${encoding ?? 'utf8'}`.toLowerCase()) {
    case 'utf8': case 'utf-8': return enc.encode(s);
    case 'latin1': case 'binary': case 'ascii': { const u = new Uint8Array(s.length); latin(s, u, 0, s.length); return u; }
    case 'ucs2': case 'ucs-2': case 'utf16le': case 'utf-16le': { const u = new Uint8Array(2 * s.length); wide(s, u, 0, u.length); return u; }
    case 'hex': { const u = new Uint8Array(s.length >> 1); return u.subarray(0, hex(s, u, 0, u.length)); }
    case 'base64': case 'base64url': { const u = new Uint8Array(Math.ceil(s.length * 3 / 4)); return u.subarray(0, fromBase64(s, u, 0, u.length)); }
    default: return enc.encode(s);
  }
}
export function decodeBytes(u, encoding) {
  switch (encoding) {
    case 'hex': return toHex(u, 0, u.length);
    case 'base64': return toBase64(u, 0, u.length, false);
    case 'base64url': return toBase64(u, 0, u.length, true);
    case 'latin1': case 'binary': return chars(u, 0, u.length);
    case 'ascii': return chars(u, 0, u.length, 0x7f);
    case 'ucs2': case 'ucs-2': case 'utf16le': case 'utf-16le': return ucs2(u, 0, u.length);
    default: return toUtf8(u);
  }
}

function indexOfBytes(u, needle, from, last, step = 1) {
  const n = needle.length, max = u.length - n;
  if (last) { for (let i = Math.min(from, max); i >= 0; i--) if (u[i] === needle[0] && (step === 1 || i % step === 0) && same(u, i, needle)) return i; return -1; }
  for (let i = u.indexOf(needle[0], from); i >= 0 && i <= max; i = u.indexOf(needle[0], i + 1)) if ((step === 1 || i % step === 0) && same(u, i, needle)) return i;
  return -1;
}
const same = (u, at, needle) => { for (let j = 1; j < needle.length; j++) if (u[at + j] !== needle[j]) return false; return true; };
/** A search's start within `len` bytes, or -1 if it finds nothing whatever is there. */
function searchFrom(len, offset, need, forward) {
  offset = Number.isNaN(offset) || offset === undefined ? (forward ? 0 : len) : Math.trunc(offset);
  if (offset < 0) { offset += len; if (offset < 0) { if (!forward) return -1; offset = 0; } }
  if (offset > len) { if (forward) return -1; offset = len; }
  if (forward && offset + need > len) return need ? -1 : offset;
  return offset;
}
function indexOf(buf, needle, offset, forward, step) {
  const u = u8of(buf), at = searchFrom(u.length, offset, needle.length, forward);
  if (!needle.length) return at;
  return at < 0 ? -1 : indexOfBytes(u, needle, at, !forward, step);
}
const compareBytes = (a, b) => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
};
const swap = (n) => (buf) => { const u = u8of(buf); for (let i = 0; i + n <= u.length; i += n) for (let j = 0; j < n / 2; j++) { const t = u[i + j]; u[i + j] = u[i + n - 1 - j]; u[i + n - 1 - j] = t; } return buf; };

export const proto = { value: null };
/** A node Buffer over bytes. */
export function toBuffer(u) { const b = u8of(u); return Object.setPrototypeOf(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), proto.value); }


export function bufferBindings({ facts }) {
  const encOf = (e) => (typeof e === 'number' ? facts.encodingNames[e] : e);
  const buffer = {
    setBufferPrototype(p) { proto.value = p; },
    getZeroFillToggle() { return undefined; },
    createUnsafeArrayBuffer: (n) => new ArrayBuffer(n),
    kMaxLength: facts.b_buffer.kMaxLength, kStringMaxLength: facts.b_buffer.kStringMaxLength,
    byteLengthUtf8(s) {
      let n = s.length;
      for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 127) { n += c > 2047 ? 2 : 1; if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) { const d = s.charCodeAt(i + 1); if (d >= 0xdc00 && d < 0xe000) i++; } } }
      return n;
    },
    copy(source, target, targetStart, sourceStart, n) { u8of(target).set(u8of(source).subarray(sourceStart, sourceStart + n), targetStart); return n; },
    copyArrayBuffer(dest, destOffset, src, srcOffset, n) { new Uint8Array(dest, destOffset, n).set(new Uint8Array(src, srcOffset, n)); },
    compare: (a, b) => compareBytes(u8of(a), u8of(b)),
    compareOffset: (a, b, bStart, aStart, bLen, aLen) => {
      const x = u8of(a), y = u8of(b);
      if (aStart > x.length || bStart > y.length) throw Object.assign(new RangeError('The value of "sourceStart" is out of range.'), { code: 'ERR_OUT_OF_RANGE' });
      return compareBytes(x.subarray(aStart, aStart + aLen), y.subarray(bStart, bStart + bLen));
    },
    fill(buf, value, start, end, encoding) {
      const u = u8of(buf);
      if (start < 0 || end > u.length) return -2;
      if (start >= end) return undefined;
      if (typeof value === 'number' || typeof value === 'boolean') { u.fill(Number(value) & 255, start, end); return undefined; }
      const v = typeof value === 'string' ? encodeString(value, encoding) : u8of(value);
      if (!v.length) return -1;
      if (v.length === 1) { u.fill(v[0], start, end); return undefined; }
      for (let i = start; i < end; i += v.length) u.set(i + v.length <= end ? v : v.subarray(0, end - i), i);
      return undefined;
    },
    indexOfString: (buf, s, offset, encoding, forward) => { const e = encOf(encoding); return indexOf(buf, encodeString(s, e), offset, forward, /^(ucs|utf-?16)/i.test(e) ? 2 : 1); },
    indexOfBuffer: (buf, v, offset, encoding, forward) => indexOf(buf, u8of(v), offset, forward, 1),
    indexOfNumber: (buf, v, offset, forward) => { const u = u8of(buf), at = searchFrom(u.length, offset, 1, forward); return at < 0 || !u.length ? -1 : forward ? u.indexOf(v & 255, at) : u.lastIndexOf(v & 255, at); },
    swap16: swap(2), swap32: swap(4), swap64: swap(8),
    isUtf8: (x) => { try { fatal.decode(plain(u8of(x))); return true; } catch { return false; } },
    isAscii: (x) => u8of(x).every((c) => c < 128),
    asciiSlice: slice((u, a, b) => chars(u, a, b, 0x7f)), latin1Slice: slice((u, a, b) => chars(u, a, b)), utf8Slice: slice(toUtf8),
    hexSlice: slice(toHex), ucs2Slice: slice(ucs2), base64Slice: slice((u, a, b) => toBase64(u, a, b, false)), base64urlSlice: slice((u, a, b) => toBase64(u, a, b, true)),
    base64Write: write(fromBase64), base64urlWrite: write(fromBase64), hexWrite: write(hex), ucs2Write: write(wide),
    asciiWriteStatic: writeStatic(latin), latin1WriteStatic: writeStatic(latin), utf8WriteStatic: writeStatic(utf8Into),
    // -1: a character beyond Latin-1 (btoa), a character left over (atob); -2: not base64, as buffer.js turns into errors
    btoa(s) { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 255) return -1; u[i] = c; } return toBase64(u, 0, u.length, false); },
    atob(s) {
      s = s.replace(/[\t\n\f\r ]/g, '');
      if (s.length % 4 === 0) s = s.replace(/==?$/, '');
      if (/[^A-Za-z0-9+/]/.test(s)) return -2;
      if (s.length % 4 === 1) return -1;
      const u = new Uint8Array(Math.ceil(s.length * 3 / 4));
      return chars(u, 0, fromBase64(s, u, 0, u.length));
    },
  };

  // The decoder's state is a buffer: bytes held back, how many are missing
  // and held, and the encoding (string_decoder.js).
  const K = facts.b_string_decoder, MISSING = K.kMissingBytes, HELD = K.kBufferedBytes, FIELD = K.kEncodingField;
  const cut = (u, e) => { // how many bytes at the end belong to a character that goes on
    if (e === 'utf8') {
      for (let i = 1; i <= Math.min(3, u.length); i++) {
        const c = u[u.length - i];
        if ((c & 0xc0) === 0x80) continue;
        const need = c >= 0xf0 && c < 0xf5 ? 4 : c >= 0xe0 ? 3 : c >= 0xc2 && c < 0xe0 ? 2 : 1;
        if (c >= 0xf5) return [0, 0];
        return need > i ? [i, need - i] : [0, 0];
      }
      return [0, 0];
    }
    if (e === 'utf16le') {
      const odd = u.length % 2;
      if (odd) return [1, 1];
      if (u.length >= 2 && (u[u.length - 1] & 0xfc) === 0xd8) return [2, 2];
      return [0, 0];
    }
    if (e === 'base64' || e === 'base64url') { const r = u.length % 3; return r ? [r, 3 - r] : [0, 0]; }
    return [0, 0];
  };
  const string_decoder = {
    ...K,
    decode(state, x) {
      const e = facts.encodingNames[state[FIELD]];
      let u = u8of(x);
      if (state[HELD]) { const j = new Uint8Array(state[HELD] + u.length); j.set(state.subarray(0, state[HELD])); j.set(u, state[HELD]); u = j; }
      const [held, missing] = cut(u, e);
      for (let i = 0; i < held; i++) state[i] = u[u.length - held + i];
      state[HELD] = held;
      state[MISSING] = missing;
      return decodeBytes(held ? u.subarray(0, u.length - held) : u, e);
    },
    flush(state) {
      const e = facts.encodingNames[state[FIELD]];
      const n = e === 'utf16le' ? state[HELD] & ~1 : state[HELD];
      const s = e === 'utf8' ? (n ? '\ufffd' : '') : decodeBytes(state.slice(0, n), e);
      state[HELD] = state[MISSING] = 0;
      return s;
    },
  };

  const encodeIntoResults = new Uint32Array(2);
  const encoding_binding = {
    encodeIntoResults,
    encodeInto(s, dest) { const r = dest.buffer instanceof SharedArrayBuffer ? { read: s.length, written: utf8Into(s, dest, 0, dest.length) } : enc.encodeInto(s, dest); encodeIntoResults[0] = r.read; encodeIntoResults[1] = r.written; },
    encodeUtf8String: (s) => enc.encode(s),
    decodeUTF8(x, ignoreBOM, isFatal) {
      const u = plain(u8of(x));
      try { return (isFatal ? (ignoreBOM ? fatal : fatalBom) : ignoreBOM ? dec : lossyBom).decode(u); } catch {
        throw Object.assign(new TypeError('The encoded data was not valid for encoding utf-8'), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
      }
    },
    decodeWindows1252: (x) => new TextDecoder('windows-1252').decode(plain(u8of(x))),
    toASCII: (s) => { try { return new URL(`ws://${s}`).hostname; } catch { return ''; } },
    toUnicode: (s) => s,
  };
  return { buffer, string_decoder, encoding_binding };
}
export { u8of };
