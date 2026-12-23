// zlib, for node's `zlib` binding: streams that take and give bytes a buffer
// at a time, and can stop anywhere.

import { enc } from './sys.js';
import { AsyncWrap } from './wrap.js';
import { complete, ref, unref } from './loop.js';

const DEFLATE = 1, INFLATE = 2, GZIP = 3, GUNZIP = 4, DEFLATERAW = 5, INFLATERAW = 6, UNZIP = 7;
const FINISH = 4, NO_FLUSH = 0;

let crcTable;
export function crc32(u, crc = 0) {
  if (!crcTable) {
    crcTable = new Int32Array(1024);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crcTable[i] = c; }
    for (let i = 0; i < 256; i++) for (let t = 1, c = crcTable[i]; t < 4; t++) { c = (c >>> 8) ^ crcTable[c & 255]; crcTable[256 * t + i] = c; }
  }
  const T = crcTable;
  let c = ~crc, i = 0;
  for (const n = u.length - 3; i < n; i += 4) { c ^= u[i] | (u[i + 1] << 8) | (u[i + 2] << 16) | (u[i + 3] << 24); c = T[768 + (c & 255)] ^ T[512 + ((c >>> 8) & 255)] ^ T[256 + ((c >>> 16) & 255)] ^ T[c >>> 24]; }
  for (; i < u.length; i++) c = (c >>> 8) ^ T[(c ^ u[i]) & 255];
  return ~c >>> 0;
}
function adler32(u, adler = 1) {
  let a = adler & 0xffff, b = adler >>> 16;
  for (let i = 0; i < u.length;) { const n = Math.min(u.length, i + 3800); for (; i < n; i++) { a += u[i]; b += a; } a %= 65521; b %= 65521; }
  return ((b << 16) | a) >>> 0;
}

class DataError extends Error { constructor(message, errno = -3, code = 'Z_DATA_ERROR') { super(message); this.errno = errno; this.code = code; } }

const LEN_BASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258, 0, 0]);
const LEN_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0, 0, 0]);
const DIST_BASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577, 0, 0]);
const DIST_EXTRA = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 0, 0]);
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A table indexed by 15 bits: symbol << 4 | length; 0 where there is no code. Sized by the longest code. */
function table(lengths, n, name) {
  const count = new Uint16Array(16);
  let max = 0;
  for (let i = 0; i < n; i++) { count[lengths[i]]++; if (lengths[i] > max) max = lengths[i]; }
  count[0] = 0;
  const next = new Uint16Array(16);
  let left = 1;
  for (let l = 1, code = 0; l < 16; l++) { left = (left << 1) - count[l]; if (left < 0) throw new DataError(`invalid ${name} set`); code = (code + count[l - 1]) << 1; next[l] = code; }
  const bits = Math.max(1, max), t = new Uint16Array(1 << bits);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (!l) continue;
    let c = next[l]++, r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    for (const step = 1 << l, end = 1 << bits; r < end; r += step) t[r] = (i << 4) | l;
  }
  return { t, mask: (1 << bits) - 1 };
}
let fixed;

const WINDOW = 32768, OUT = 1 << 18;
const HEADER = 0, STORED = 1, CODES = 2, DONE = 3;

/** Raw inflate. Input is given whole pieces at a time; what is out goes to `out`, from `read` to `write`. */
class Inflate {
  constructor(dictionary) { this.out = new Uint8Array(OUT); this.read = this.write = 0; this.state = HEADER; this.last = false; this.hold = 0; this.bits = 0; if (dictionary) this.prime(dictionary); }
  prime(d) { const x = d.subarray(Math.max(0, d.length - WINDOW)); this.out.set(x, this.write); this.write += x.length; this.read = this.write; }
  /**
   * Take input from `u` at `at`, until it is used up, or the output is full,
   * or the end. Returns where it stopped; bits taken but not used are in `hold`.
   */
  run(u, at) {
    if (this.read === this.write && this.write > OUT - 70000) { this.out.copyWithin(0, this.write - WINDOW, this.write); this.read = this.write = WINDOW; }
    const out = this.out, end = u.length;
    let { hold, bits, write } = this;
    const limit = OUT - 300;
    main: for (;;) {
      if (this.state === HEADER) {
        if (this.last) { this.state = DONE; break; }
        const h0 = hold, b0 = bits, a0 = at;
        const need = (n) => { while (bits < n) { if (at >= end) return false; hold |= u[at++] << bits; bits += 8; } return true; };
        const undo = () => { hold = h0; bits = b0; at = a0; };
        if (!need(3)) break;
        const last = hold & 1, type = (hold >> 1) & 3;
        hold >>>= 3; bits -= 3;
        if (type === 0) {
          hold >>>= bits & 7; bits &= ~7;
          // At most 4 whole bytes: taken one at a time, since `hold` has 32 bits.
          const b = [];
          for (let i = 0; i < 4; i++) { if (!need(8)) { undo(); break main; } b.push(hold & 255); hold >>>= 8; bits -= 8; }
          const len = b[0] | (b[1] << 8);
          if (len !== (~(b[2] | (b[3] << 8)) & 0xffff)) throw new DataError('invalid stored block lengths');
          this.left = len; this.state = STORED;
        } else if (type === 1) {
          if (!fixed) { const l = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280); fixed = [table(l, 288, 'literal/lengths'), table(new Uint8Array(32).fill(5), 32, 'distances')]; }
          [this.lit, this.dist] = fixed; this.state = CODES;
        } else if (type === 2) {
          if (!need(14)) { undo(); break; }
          const nlit = (hold & 31) + 257, ndist = ((hold >> 5) & 31) + 1, ncode = ((hold >> 10) & 15) + 4;
          hold >>>= 14; bits -= 14;
          if (nlit > 286 || ndist > 30) throw new DataError('too many length or distance symbols');
          const l = new Uint8Array(320);
          for (let i = 0; i < ncode; i++) { if (!need(3)) { undo(); break main; } l[ORDER[i]] = hold & 7; hold >>>= 3; bits -= 3; }
          const c = table(l, 19, 'code lengths');
          l.fill(0);
          for (let i = 0; i < nlit + ndist;) {
            let e;
            for (;;) { e = c.t[hold & c.mask]; if (e && (e & 15) <= bits) break; if (at >= end) { if (!e && bits >= 7) throw new DataError('invalid code lengths set'); undo(); break main; } if (!e && bits >= 7) throw new DataError('invalid code lengths set'); hold |= u[at++] << bits; bits += 8; }
            hold >>>= e & 15; bits -= e & 15;
            const s = e >> 4;
            if (s < 16) { l[i++] = s; continue; }
            const n = s === 16 ? 2 : s === 17 ? 3 : 7;
            if (!need(n)) { undo(); break main; }
            const rep = (hold & ((1 << n) - 1)) + (s === 18 ? 11 : 3);
            hold >>>= n; bits -= n;
            if ((s === 16 && !i) || i + rep > nlit + ndist) throw new DataError('invalid bit length repeat');
            l.fill(s === 16 ? l[i - 1] : 0, i, i + rep); i += rep;
          }
          if (!l[256]) throw new DataError('invalid code -- missing end-of-block');
          this.lit = table(l, nlit, 'literal/lengths'); this.dist = table(l.subarray(nlit, nlit + ndist), ndist, 'distances');
          this.state = CODES;
        } else throw new DataError('invalid block type');
        this.last = !!last;
      } else if (this.state === STORED) {
        while (bits && this.left && write < limit) { out[write++] = hold & 255; hold >>>= 8; bits -= 8; this.left--; }
        const n = Math.min(this.left, end - at, limit - write);
        if (n > 0) { out.set(u.subarray(at, at + n), write); write += n; at += n; this.left -= n; }
        if (this.left) break;
        this.state = HEADER;
      } else if (this.state === CODES) {
        const lit = this.lit.t, litMask = this.lit.mask, dist = this.dist.t, distMask = this.dist.mask;
        for (;;) {
          if (write >= limit) break main;
          if (end - at < 8) {
            // Near the end: a symbol may be cut off, and then is read again.
            const h0 = hold, b0 = bits, a0 = at;
            const step = this.slow(u, at, hold, bits, write);
            if (step === null) { hold = h0; bits = b0; at = a0; while (bits <= 24 && at < end) { hold |= u[at++] << bits; bits += 8; } if (at < end) { this.carry = u.slice(at); at = end; } break main; }
            at = this.at; hold = this.h; bits = this.b; write = this.w;
            if (step === 256) { this.state = HEADER; break; }
            continue;
          }
          // 15 bits for the symbol, and 32 cannot hold all of a match's.
          while (bits <= 24) { hold |= u[at++] << bits; bits += 8; }
          let e = lit[hold & litMask], n = e & 15;
          if (!n) throw new DataError('invalid literal/length code');
          hold >>>= n; bits -= n;
          let s = e >> 4;
          if (s < 256) {
            out[write++] = s;
            e = lit[hold & litMask]; n = e & 15; s = e >> 4;
            if (n && n <= bits && s < 256) { hold >>>= n; bits -= n; out[write++] = s; }
            continue;
          }
          if (s === 256) { this.state = HEADER; break; }
          s -= 257;
          let x = LEN_EXTRA[s];
          while (bits < x) { hold |= u[at++] << bits; bits += 8; }
          const len = LEN_BASE[s] + (hold & ((1 << x) - 1));
          hold >>>= x; bits -= x;
          while (bits <= 24) { hold |= u[at++] << bits; bits += 8; }
          e = dist[hold & distMask]; n = e & 15;
          if (!n) throw new DataError('invalid distance code');
          hold >>>= n; bits -= n;
          x = DIST_EXTRA[e >> 4];
          while (bits < x) { hold |= u[at++] << bits; bits += 8; }
          const d = DIST_BASE[e >> 4] + (hold & ((1 << x) - 1));
          hold >>>= x; bits -= x;
          if (d > write || !d) throw new DataError('invalid distance too far back');
          if (d >= len && len > 24) out.copyWithin(write, write - d, write - d + len); else for (let i = 0, from = write - d; i < len; i++) out[write + i] = out[from + i];
          write += len;
        }
      } else break;
    }
    this.hold = hold; this.bits = bits; this.write = write;
    return at;
  }
  /** One symbol, a bit at a time as they come: its number, or null if it is not all there. */
  slow(u, at, hold, bits, write) {
    // Bits beyond 32 are never needed at once: a code has 15, its extra 13.
    const get = (n) => { while (bits < n) { if (at >= u.length) return -1; hold |= u[at++] << bits; bits += 8; } const v = hold & ((1 << n) - 1); hold >>>= n; bits -= n; return v; };
    const code = ({ t, mask }, what) => { for (;;) { const e = t[hold & mask], n = e & 15; if (n && n <= bits) { hold >>>= n; bits -= n; return e >> 4; } if (bits >= 15) throw new DataError(what); if (at >= u.length) return -1; hold |= u[at++] << bits; bits += 8; } };
    const s = code(this.lit, 'invalid literal/length code');
    if (s < 0) return null;
    if (s < 256) this.out[write++] = s;
    else if (s > 256) {
      const x = get(LEN_EXTRA[s - 257]);
      if (x < 0) return null;
      const len = LEN_BASE[s - 257] + x, ds = code(this.dist, 'invalid distance code');
      if (ds < 0) return null;
      const y = get(DIST_EXTRA[ds]);
      if (y < 0) return null;
      const d = DIST_BASE[ds] + y;
      if (d > write || !d) throw new DataError('invalid distance too far back');
      for (let i = 0; i < len; i++, write++) this.out[write] = this.out[write - d];
    }
    this.at = at; this.h = hold; this.b = bits; this.w = write;
    return s;
  }
}

const reversed = (c, n) => { let r = 0; for (; n; n--) { r = (r << 1) | (c & 1); c >>= 1; } return r; };
/** Code lengths of at most `max` for symbols that occur `freq` times. */
function codeLengths(freq, max) {
  const lengths = new Uint8Array(freq.length);
  let syms = [];
  freq.forEach((f, s) => { if (f) syms.push({ f, s }); });
  if (!syms.length) return lengths;
  if (syms.length === 1) { lengths[syms[0].s] = 1; return lengths; }
  syms.sort((a, b) => a.f - b.f || a.s - b.s);
  // Package-merge.
  let level = syms.map((x) => ({ f: x.f, of: [x.s] }));
  const base = level;
  for (let i = 1; i < max; i++) {
    const pairs = [];
    for (let j = 0; j + 1 < level.length; j += 2) pairs.push({ f: level[j].f + level[j + 1].f, a: level[j], b: level[j + 1] });
    const merged = [];
    for (let a = 0, b = 0; a < base.length || b < pairs.length;) merged.push(b >= pairs.length || (a < base.length && base[a].f <= pairs[b].f) ? base[a++] : pairs[b++]);
    level = merged;
  }
  const count = (n) => { if (n.of) lengths[n.of[0]]++; else { count(n.a); count(n.b); } };
  for (let i = 0; i < 2 * syms.length - 2; i++) count(level[i]);
  return lengths;
}
function codes(lengths) {
  const count = new Uint16Array(17), next = new Uint16Array(17), out = new Uint16Array(lengths.length);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  for (let l = 1; l < 17; l++) next[l] = (next[l - 1] + count[l - 1]) << 1;
  lengths.forEach((l, i) => { if (l) out[i] = reversed(next[l]++, l); });
  return out;
}
const LEN_CODE = new Uint8Array(259), DIST_CODE = new Uint8Array(512);
for (let i = 0; i < 29; i++) for (let l = LEN_BASE[i]; l <= 258 && l < (i === 28 ? 259 : LEN_BASE[i + 1]); l++) LEN_CODE[l] = i;
for (let i = 0; i < 30; i++) for (let d = DIST_BASE[i]; d < (i === 29 ? 32769 : DIST_BASE[i + 1]); d++) DIST_CODE[d <= 256 ? d - 1 : 256 + ((d - 1) >> 7)] = i;

/** Raw deflate, a block for every 64 KB of input or flush. */
class Deflate {
  constructor(level, dictionary) { this.level = level < 0 ? 6 : level; this.pending = []; this.size = 0; this.history = dictionary?.slice(-WINDOW) ?? new Uint8Array(0); this.out = new Uint8Array(1 << 17); this.write = this.read = 0; this.hold = 0; this.bits = 0; }
  put(v, n) { this.hold |= v << this.bits; this.bits += n; while (this.bits >= 8) { this.out[this.write++] = this.hold; this.hold >>>= 8; this.bits -= 8; } }
  align() { if (this.bits) { this.out[this.write++] = this.hold; this.hold = 0; this.bits = 0; } }
  room(n) { if (this.read === this.write) this.read = this.write = 0; if (this.write + n > this.out.length) { const o = new Uint8Array(Math.max(this.out.length * 2, this.write - this.read + n)); o.set(this.out.subarray(this.read, this.write)); this.write -= this.read; this.read = 0; this.out = o; } }
  add(u) { if (u.length) { this.pending.push(u.slice()); this.size += u.length; } if (this.size >= 65536) this.blocks(false); }
  /** Everything so far, as blocks; `last` marks the last. */
  blocks(last) {
    const u = new Uint8Array(this.history.length + this.size), from = this.history.length;
    u.set(this.history);
    let at = from;
    for (const p of this.pending) { u.set(p, at); at += p.length; }
    this.pending = []; this.size = 0;
    if (at === from) { if (last) { this.room(8); this.put(3, 3); this.put(0, 7); } return; }
    for (let a = from; a < at;) { const b = Math.min(at, a + 65535); this.block(u, a, b, last && b === at); a = b; }
    this.history = u.slice(-WINDOW);
  }
  flush() { this.blocks(false); this.room(16); this.put(0, 3); this.align(); this.out.set([0, 0, 255, 255], this.write); this.write += 4; }
  stored(u, a, b, last) { this.room(b - a + 16); this.put(last ? 1 : 0, 3); this.align(); const n = b - a; this.out.set([n & 255, n >> 8, ~n & 255, (~n >> 8) & 255], this.write); this.write += 4; this.out.set(u.subarray(a, b), this.write); this.write += n; }
  block(u, a, b, last) {
    if (!this.level) { this.stored(u, a, b, last); return; }
    const head = new Int32Array(32768).fill(-1), prev = new Int32Array(b), tokens = new Uint32Array(b - a + 1), lit = new Uint32Array(286), dist = new Uint32Array(30);
    const chain = [0, 4, 6, 10, 16, 24, 48, 96, 256, 1024][this.level], nice = this.level > 7 ? 258 : 64;
    const hash = (i) => (((u[i] | (u[i + 1] << 8) | (u[i + 2] << 16)) * 0x9e3779b1) >>> 17);
    const insert = (i) => { const h = hash(i); prev[i] = head[h]; head[h] = i; };
    for (let i = Math.max(0, a - WINDOW); i < a && i + 2 < b; i++) insert(i);
    const find = (i) => {
      if (i + 2 >= b) return 0;
      let best = 2, at = 0;
      const max = Math.min(258, b - i);
      for (let p = head[hash(i)], n = chain; p >= 0 && i - p <= WINDOW && n; p = prev[p], n--) {
        if (u[p + best] !== u[i + best]) continue;
        let l = 0;
        while (l < max && u[p + l] === u[i + l]) l++;
        if (l > best) { best = l; at = i - p; if (l >= nice || l === max) break; }
      }
      return best > 2 && !(best === 3 && at > 4096) ? (at << 9) | best : 0;
    };
    let n = 0;
    for (let i = a; i < b;) {
      let m = find(i);
      if (i + 2 < b) insert(i);
      if (m && this.level > 3 && (m & 511) < 32) { const next = find(i + 1); if ((next & 511) > (m & 511)) m = 0; }
      if (!m) { tokens[n++] = u[i]; lit[u[i]]++; i++; continue; }
      const len = m & 511, d = m >>> 9;
      tokens[n++] = ((m << 0) | 0x80000000) >>> 0;
      lit[257 + LEN_CODE[len]]++; dist[DIST_CODE[d <= 256 ? d - 1 : 256 + ((d - 1) >> 7)]]++;
      for (let j = i + 1; j < i + len && j + 2 < b; j++) insert(j);
      i += len;
    }
    lit[256] = 1;
    const ll = codeLengths(lit, 15), dl = codeLengths(dist, 15);
    if (!dl.some((x) => x)) dl[0] = 1;
    let nl = 286, nd = 30;
    while (nl > 257 && !ll[nl - 1]) nl--;
    while (nd > 1 && !dl[nd - 1]) nd--;
    const all = [...ll.subarray(0, nl), ...dl.subarray(0, nd)], runs = [], cf = new Uint32Array(19);
    for (let i = 0; i < all.length;) {
      let r = 1;
      while (i + r < all.length && all[i + r] === all[i]) r++;
      if (all[i] === 0 && r >= 3) { r = Math.min(r, 138); runs.push(r < 11 ? [17, r - 3, 3] : [18, r - 11, 7]); } else if (r >= 4) { runs.push([all[i], 0, 0]); r = Math.min(r - 1, 6); runs.push([16, r - 3, 2]); r++; } else { r = 1; runs.push([all[i], 0, 0]); }
      i += r;
    }
    for (const [s] of runs) cf[s]++;
    const cl = codeLengths(cf, 7), cc = codes(cl);
    let nc = 19;
    while (nc > 4 && !cl[ORDER[nc - 1]]) nc--;
    let size = 17 + 3 * nc;
    for (const [s, , x] of runs) size += cl[s] + x;
    ll.forEach((l, s) => { size += lit[s] * (l + (s > 256 ? LEN_EXTRA[s - 257] : 0)); });
    dl.forEach((l, s) => { size += dist[s] * (l + DIST_EXTRA[s]); });
    if (size / 8 > b - a + 4) { this.stored(u, a, b, last); return; }
    this.room((size >> 3) + 64);
    this.put(last ? 5 : 4, 3); this.put(nl - 257, 5); this.put(nd - 1, 5); this.put(nc - 4, 4);
    for (let i = 0; i < nc; i++) this.put(cl[ORDER[i]], 3);
    for (const [s, v, x] of runs) { this.put(cc[s], cl[s]); if (x) this.put(v, x); }
    const lc = codes(ll), dc = codes(dl);
    for (let i = 0; i < n; i++) {
      const t = tokens[i];
      if (t < 0x80000000) { this.put(lc[t], ll[t]); continue; }
      const len = t & 511, d = (t & 0x7fffffff) >>> 9, s = LEN_CODE[len], e = DIST_CODE[d <= 256 ? d - 1 : 256 + ((d - 1) >> 7)];
      this.put(lc[257 + s], ll[257 + s]); if (LEN_EXTRA[s]) this.put(len - LEN_BASE[s], LEN_EXTRA[s]);
      this.put(dc[e], dl[e]); if (DIST_EXTRA[e]) this.put(d - DIST_BASE[e], DIST_EXTRA[e]);
    }
    this.put(lc[256], ll[256]);
  }
}

/** A zlib stream: `step(input, flush, out)` gives how much is left of both. */
class Stream {
  constructor(mode, level, dictionary) { this.mode = mode; this.level = level; this.dictionary = dictionary; this.reset(); }
  reset() {
    this.held = new Uint8Array(0); this.check = 0; this.total = 0; this.ended = false; this.headed = false; this.started = false; this.trail = null;
    if (this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW) {
      this.deflate = new Deflate(this.level, this.dictionary);
      const d = this.deflate;
      if (this.mode === GZIP) { d.out.set([31, 139, 8, 0, 0, 0, 0, 0, this.level === 9 ? 2 : this.level === 1 ? 4 : 0, 3]); d.write = 10; } else if (this.mode === DEFLATE) { this.check = 1; const l = this.level; const f = l === 1 || l === 0 ? 0 : l < 6 && l > 0 ? 1 : l > 6 ? 3 : 2; const h = 0x7800 | (f << 6) | (this.dictionary ? 32 : 0); const v = h + 31 - (h % 31); d.out.set([v >> 8, v & 255]); d.write = 2; if (this.dictionary) { const a = adler32(this.dictionary); d.out.set([a >>> 24, a >> 16, a >> 8, a], 2); d.write = 6; } }
    } else { this.kind = this.mode; this.inflate = null; }
  }
  compress(input, flush, out) {
    const d = this.deflate;
    if (input.length) { this.check = this.mode === GZIP ? crc32(input, this.check) : this.mode === DEFLATE ? adler32(input, this.check) : 0; this.total += input.length; d.add(input); this.flushed = false; }
    if (flush === FINISH && !this.ended) {
      d.blocks(true); d.align(); d.room(8);
      const c = this.check, t = this.total;
      if (this.mode === GZIP) { d.out.set([c, c >> 8, c >> 16, c >> 24, t, t >> 8, t >> 16, t >> 24], d.write); d.write += 8; } else if (this.mode === DEFLATE) { d.out.set([c >> 24, c >> 16, c >> 8, c], d.write); d.write += 4; }
      this.ended = true;
    } else if (flush !== NO_FLUSH && flush !== FINISH && !this.flushed) { d.flush(); this.flushed = true; }
    const n = Math.min(out.length, d.write - d.read);
    out.set(d.out.subarray(d.read, d.read + n));
    d.read += n;
    return [out.length - n, 0];
  }
  /** The length of the header at the start of `u`, or -1 if more is needed. */
  header(u) {
    if (this.kind === INFLATERAW) return 0;
    if (u.length < 2) return -1;
    if (this.kind === UNZIP) this.kind = u[0] === 31 && u[1] === 139 ? GUNZIP : INFLATE;
    if (this.kind === INFLATE) {
      if ((u[0] * 256 + u[1]) % 31 || (u[0] & 15) !== 8 || u[0] >> 4 > 7) throw new DataError((u[0] & 15) !== 8 && (u[0] * 256 + u[1]) % 31 === 0 ? 'unknown compression method' : 'incorrect header check');
      this.check = 1;
      if (u[1] & 32) {
        if (u.length < 6) return -1;
        if (!this.dictionary) throw new DataError('Missing dictionary', 2, 'Z_NEED_DICT');
        if (((u[2] << 24) | (u[3] << 16) | (u[4] << 8) | u[5]) >>> 0 !== adler32(this.dictionary)) throw new DataError('Bad dictionary');
        return 6;
      }
      return 2;
    }
    if (u[0] !== 31 || u[1] !== 139) throw new DataError('incorrect header check');
    if (u.length < 10) return -1;
    if (u[2] !== 8) throw new DataError('unknown compression method');
    let at = 10;
    if (u[3] & 4) { if (u.length < at + 2) return -1; at += 2 + u[at] + (u[at + 1] << 8); }
    for (const f of [8, 16]) if (u[3] & f) { const e = u.indexOf(0, at); if (e < 0) return -1; at = e + 1; }
    if (u[3] & 2) at += 2;
    this.check = 0;
    return u.length < at ? -1 : at;
  }
  decompress(input, flush, out) {
    let u = input, at = 0, wrote = 0;
    if (this.held.length) { u = new Uint8Array(this.held.length + input.length); u.set(this.held); u.set(input, this.held.length); this.held = new Uint8Array(0); }
    const give = () => {
      const f = this.inflate, n = Math.min(out.length - wrote, f.write - f.read), part = f.out.subarray(f.read, f.read + n);
      if (!n) return;
      out.set(part, wrote);
      if (this.kind === GUNZIP) this.check = crc32(part, this.check); else if (this.kind === INFLATE) this.check = adler32(part, this.check);
      this.total += n; wrote += n; f.read += n;
    };
    for (;;) {
      if (!this.headed) {
        if (this.members && this.kind === GUNZIP) { // after a member: another, or padding that ends the stream
          if (at < u.length && u[at] === 0) { this.ended = true; break; }
          if (at >= u.length) break;
        }
        const h = this.header(u.subarray(at));
        if (h < 0) { this.held = u.slice(at); at = u.length; break; }
        at += h; this.headed = true; this.total = 0;
        this.inflate = new Inflate(this.dictionary);
      }
      const f = this.inflate;
      give();
      if (f.read !== f.write) break;
      if (f.state !== DONE) {
        const before = f.write, from = at;
        at = f.run(u, at);
        if (f.carry) { this.held = f.carry; f.carry = null; }
        give();
        if (f.state !== DONE && (wrote === out.length || (at === from && f.write === before) || at >= u.length)) { if (f.read === f.write && wrote < out.length && at < u.length && f.state !== DONE) { this.held = u.slice(at); at = u.length; } if (at >= u.length || wrote === out.length) break; }
        if (f.state !== DONE) continue;
        // Whole bytes it took ahead are not its.
        at -= f.bits >> 3; f.bits = 0;
        if (f.read !== f.write) break;
      }
      const need = this.kind === GUNZIP ? 8 : this.kind === INFLATE ? 4 : 0;
      if (u.length - at < need) { this.held = u.slice(at); at = u.length; break; }
      if (need) {
        const word = this.kind === GUNZIP ? (u[at] | (u[at + 1] << 8) | (u[at + 2] << 16) | (u[at + 3] << 24)) >>> 0 : ((u[at] << 24) | (u[at + 1] << 16) | (u[at + 2] << 8) | u[at + 3]) >>> 0;
        if (word !== this.check) throw new DataError('incorrect data check');
        if (need === 8 && ((u[at + 4] | (u[at + 5] << 8) | (u[at + 6] << 16) | (u[at + 7] << 24)) >>> 0) !== this.total % 2 ** 32) throw new DataError('incorrect length check');
        at += need;
      }
      if (this.kind === GUNZIP) { this.headed = false; this.members = true; this.finishedOne = true; if (at < u.length && u[at] === 31 && (at + 1 >= u.length || u[at + 1] === 139)) continue; }
      this.ended = true;
      break;
    }
    void flush;
    return [out.length - wrote, u.length - at];
  }
  step(input, flush, out) {
    if (this.deflate) return this.compress(input, flush, out);
    if (this.ended) { if (this.kind === GUNZIP && input[0] === 31) { this.ended = false; } else return [out.length, input.length]; }
    const r = this.decompress(input, flush, out);
    if (flush === FINISH && r[0] !== 0 && !this.ended) throw new DataError('unexpected end of file', -5, 'Z_BUF_ERROR');
    return r;
  }
}

export function zlibBinding({ facts }) {
  class ZlibBase extends AsyncWrap {
    static provider = 'ZLIB';
    #s = null; #state = null; #cb = null; #closed = false;
    setup(stream, state, cb) { this.#s = stream; this.#state = state; this.#cb = cb; }
    #run(flush, input, inOff, inLen, out, outOff, outLen) {
      const u = input ? new Uint8Array(input.buffer, input.byteOffset + inOff, inLen) : new Uint8Array(0);
      const [a, b] = this.#s.step(u, flush, new Uint8Array(out.buffer, out.byteOffset + outOff, outLen));
      this.#state[0] = a; this.#state[1] = b;
    }
    #fail(e) { if (!(e instanceof DataError)) throw e; this.onerror(e.message, e.errno, e.code); }
    writeSync(...a) { try { this.#run(...a); } catch (e) { this.#fail(e); } }
    write(...a) {
      let error = null;
      try { this.#run(...a); } catch (e) { error = e; }
      ref();
      complete(() => { unref(); if (this.#closed) return; if (error) this.#fail(error); else this.emit(this.#cb); });
    }
    params(level) { if (this.#s.deflate) { this.#s.deflate.flush(); this.#s.deflate.level = level < 0 ? 6 : level; } }
    reset() { this.#s.reset(); } close() { this.#closed = true; } getAsyncIdOf() { return this.getAsyncId(); }
  }
  class Zlib extends ZlibBase { constructor(mode) { super(); this.setup_ = mode; Object.defineProperty(this, 'setup_', { enumerable: false }); } init(windowBits, level, memLevel, strategy, state, cb, dictionary) { this.setup(new Stream(this.setup_, level, dictionary && new Uint8Array(dictionary.buffer, dictionary.byteOffset, dictionary.byteLength)), state, cb); } }
  const none = (what) => class extends ZlibBase { constructor() { super(); throw Object.assign(new Error(`${what} is not supported yet by this node`), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }); } };
  return { Zlib, BrotliEncoder: none('Brotli'), BrotliDecoder: none('Brotli'), ZstdCompress: none('Zstandard'), ZstdDecompress: none('Zstandard'), crc32: (d, v) => crc32(typeof d === 'string' ? enc.encode(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength), v), ZLIB_VERSION: facts.b_zlib.ZLIB_VERSION };
}
export { Stream, DEFLATE, INFLATE, GZIP, GUNZIP, DEFLATERAW, INFLATERAW, UNZIP };
