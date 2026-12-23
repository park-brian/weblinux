// Message digests, which programs want at once (crypto.subtle only promises
// them): MD5, SHA-1 and SHA-2.

const K256 = new Int32Array(64), H256 = new Int32Array(8), H224 = new Int32Array([0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4]);
const K512 = new Int32Array(160), H512 = new Int32Array(16);
const H384 = new Int32Array([0xcbbb9d5d, 0xc1059ed8, 0x629a292a, 0x367cd507, 0x9159015a, 0x3070dd17, 0x152fecd8, 0xf70e5939, 0x67332667, 0xffc00b31, 0x8eb44a87, 0x68581511, 0xdb0c2e0d, 0x64f98fa7, 0x47b5481d, 0xbefa4fa4]);
{
  // The constants are the fractions of the primes' square and cube roots.
  const root = (n, k, bits) => { // floor(n^(1/k) * 2^bits), as a BigInt
    const target = n << BigInt(bits * k);
    let lo = 0n, hi = 1n << BigInt(bits + 5);
    while (hi - lo > 1n) { const mid = (lo + hi) >> 1n; if (mid ** BigInt(k) <= target) lo = mid; else hi = mid; }
    return lo & ((1n << BigInt(bits)) - 1n);
  };
  let n = 0;
  for (let p = 2n; n < 80; p++) {
    let prime = true;
    for (let d = 2n; d * d <= p; d++) if (p % d === 0n) { prime = false; break; }
    if (!prime) continue;
    const c = root(p, 3, 64);
    K512[2 * n] = Number(c >> 32n); K512[2 * n + 1] = Number(c & 0xffffffffn);
    if (n < 64) K256[n] = K512[2 * n];
    if (n < 8) { const s = root(p, 2, 64); H512[2 * n] = Number(s >> 32n); H512[2 * n + 1] = Number(s & 0xffffffffn); H256[n] = H512[2 * n]; }
    n++;
  }
}
const W = new Int32Array(160);

function sha256(H, u, at, end) {
  for (; at < end; at += 64) {
    for (let i = 0; i < 16; i++) { const p = at + 4 * i; W[i] = (u[p] << 24) | (u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3]; }
    for (let i = 16; i < 64; i++) { const x = W[i - 15], y = W[i - 2]; W[i] = (W[i - 16] + W[i - 7] + (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) + (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10))) | 0; }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const t = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K256[i] + W[i]) | 0;
      const s = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t) | 0; d = c; c = b; b = a; a = (t + s) | 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
}

/** Words are pairs of halves, high first; `x + y` carries through a sum of low halves as numbers. */
function sha512(H, u, at, end) {
  for (; at < end; at += 128) {
    for (let i = 0; i < 32; i++) { const p = at + 4 * i; W[i] = (u[p] << 24) | (u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3]; }
    for (let i = 32; i < 160; i += 2) {
      const xh = W[i - 30], xl = W[i - 29], yh = W[i - 4], yl = W[i - 3];
      const ah = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7), al = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
      const bh = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6), bl = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
      const l = (W[i - 31] >>> 0) + (W[i - 13] >>> 0) + (al >>> 0) + (bl >>> 0);
      W[i + 1] = l;
      W[i] = W[i - 32] + W[i - 14] + ah + bh + ((l / 4294967296) | 0);
    }
    let ah = H[0], al = H[1], bh = H[2], bl = H[3], ch = H[4], cl = H[5], dh = H[6], dl = H[7], eh = H[8], el = H[9], fh = H[10], fl = H[11], gh = H[12], gl = H[13], hh = H[14], hl = H[15];
    for (let i = 0; i < 160; i += 2) {
      const sh = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23)), sl = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
      const l1 = (hl >>> 0) + (sl >>> 0) + (((el & fl) ^ (~el & gl)) >>> 0) + (K512[i + 1] >>> 0) + (W[i + 1] >>> 0);
      const tl = l1 | 0, th = (hh + sh + ((eh & fh) ^ (~eh & gh)) + K512[i] + W[i] + ((l1 / 4294967296) | 0)) | 0;
      const rh = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25)), rl = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
      const l2 = (rl >>> 0) + (((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0), mh = (rh + ((ah & bh) ^ (ah & ch) ^ (bh & ch)) + ((l2 / 4294967296) | 0)) | 0;
      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      const l3 = (dl >>> 0) + (tl >>> 0); el = l3 | 0; eh = (dh + th + ((l3 / 4294967296) | 0)) | 0;
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      const l4 = (tl >>> 0) + ((l2 | 0) >>> 0); al = l4 | 0; ah = (th + mh + ((l4 / 4294967296) | 0)) | 0;
    }
    const v = [ah, al, bh, bl, ch, cl, dh, dl, eh, el, fh, fl, gh, gl, hh, hl];
    for (let i = 0; i < 16; i += 2) { const l = (H[i + 1] >>> 0) + (v[i + 1] >>> 0); H[i + 1] = l; H[i] = H[i] + v[i] + ((l / 4294967296) | 0); }
  }
}

function sha1(H, u, at, end) {
  for (; at < end; at += 64) {
    for (let i = 0; i < 16; i++) { const p = at + 4 * i; W[i] = (u[p] << 24) | (u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3]; }
    for (let i = 16; i < 80; i++) { const x = W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16]; W[i] = (x << 1) | (x >>> 31); }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4];
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? ((b & c) | (~b & d)) + 0x5a827999 : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1 : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc : (b ^ c ^ d) + 0xca62c1d6;
      const t = (((a << 5) | (a >>> 27)) + f + e + W[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e;
  }
}

const K5 = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
const R5 = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
function md5(H, u, at, end) {
  for (; at < end; at += 64) {
    for (let i = 0; i < 16; i++) { const p = at + 4 * i; W[i] = u[p] | (u[p + 1] << 8) | (u[p + 2] << 16) | (u[p + 3] << 24); }
    let a = H[0], b = H[1], c = H[2], d = H[3];
    for (let i = 0; i < 64; i++) {
      const q = i >> 4;
      const f = q === 0 ? (b & c) | (~b & d) : q === 1 ? (d & b) | (~d & c) : q === 2 ? b ^ c ^ d : c ^ (b | ~d);
      const x = (a + f + K5[i] + W[q === 0 ? i : q === 1 ? (5 * i + 1) & 15 : q === 2 ? (3 * i + 5) & 15 : (7 * i) & 15]) | 0, r = R5[4 * q + (i & 3)];
      a = d; d = c; c = b; b = (b + ((x << r) | (x >>> (32 - r)))) | 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d;
  }
}

const H1 = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
/** name -> [first state, block size, digest size, compress, whether numbers are little-endian] */
const KINDS = {
  md5: [H1.subarray(0, 4), 64, 16, md5, true], sha1: [H1, 64, 20, sha1, false],
  sha224: [H224, 64, 28, sha256, false], sha256: [H256, 64, 32, sha256, false], sha384: [H384, 128, 48, sha512, false], sha512: [H512, 128, 64, sha512, false],
};
const plain = (name) => name.toLowerCase().replace(/^rsa-/, '').replace(/^sha-(\d)/, 'sha$1');
export const digestNames = Object.keys(KINDS);
export const isDigest = (name) => Object.hasOwn(KINDS, plain(name));

export class Digest {
  constructor(name) {
    const [H, block, size, compress, little] = KINDS[plain(name)];
    this.H = H.slice(); this.block = block; this.size = size; this.compress = compress; this.little = little;
    this.buffer = new Uint8Array(block); this.held = 0; this.total = 0;
  }
  copy() { const c = Object.create(Digest.prototype); Object.assign(c, this); c.H = this.H.slice(); c.buffer = this.buffer.slice(); return c; }
  update(u) {
    this.total += u.length;
    let at = 0;
    if (this.held) {
      at = Math.min(u.length, this.block - this.held);
      this.buffer.set(u.subarray(0, at), this.held);
      this.held += at;
      if (this.held < this.block) return this;
      this.compress(this.H, this.buffer, 0, this.block);
      this.held = 0;
    }
    const end = u.length - ((u.length - at) % this.block);
    if (end > at) this.compress(this.H, u, at, end);
    if (end < u.length) { this.buffer.set(u.subarray(end)); this.held = u.length - end; }
    return this;
  }
  digest() {
    const { block, held } = this, tail = new Uint8Array(held + 1 + block / 8 > block ? 2 * block : block), dv = new DataView(tail.buffer);
    tail.set(this.buffer.subarray(0, held));
    tail[held] = 0x80;
    const hi = Math.floor(this.total / 2 ** 29), lo = (this.total * 8) >>> 0, at = tail.length - 8;
    if (this.little) { dv.setUint32(at, lo, true); dv.setUint32(at + 4, hi, true); } else { dv.setUint32(at, hi); dv.setUint32(at + 4, lo); }
    this.compress(this.H, tail, 0, tail.length);
    const out = new Uint8Array(4 * this.H.length), o = new DataView(out.buffer);
    this.H.forEach((x, i) => o.setInt32(4 * i, x, this.little));
    return out.slice(0, this.size);
  }
}

export class Hmac {
  constructor(name, key) {
    const inner = new Digest(name);
    if (key.length > inner.block) key = new Digest(name).update(key).digest();
    const pad = new Uint8Array(inner.block);
    pad.set(key);
    this.outer = new Digest(name).update(pad.map((x) => x ^ 0x5c));
    this.inner = inner.update(pad.map((x) => x ^ 0x36));
  }
  copy() { const c = Object.create(Hmac.prototype); c.outer = this.outer.copy(); c.inner = this.inner.copy(); return c; }
  update(u) { this.inner.update(u); return this; }
  digest() { return this.outer.update(this.inner.digest()).digest(); }
}

export function pbkdf2(name, password, salt, rounds, length) {
  const base = new Hmac(name, password), size = new Digest(name).size, out = new Uint8Array(length);
  for (let i = 1, at = 0; at < length; i++, at += size) {
    let u = base.copy().update(salt).update(new Uint8Array([i >>> 24, i >> 16, i >> 8, i])).digest();
    const t = u.slice();
    for (let r = 1; r < rounds; r++) { u = base.copy().update(u).digest(); for (let k = 0; k < size; k++) t[k] ^= u[k]; }
    out.set(t.subarray(0, Math.min(size, length - at)), at);
  }
  return out;
}

export function hkdf(name, key, salt, info, length) {
  const size = new Digest(name).size, prk = new Hmac(name, salt.length ? salt : new Uint8Array(size)).update(key).digest(), out = new Uint8Array(length);
  for (let i = 1, at = 0, t = new Uint8Array(0); at < length; i++, at += size) { t = new Hmac(name, prk).update(t).update(info).update(new Uint8Array([i])).digest(); out.set(t.subarray(0, Math.min(size, length - at)), at); }
  return out;
}

export function scrypt(password, salt, N, r, p, length) {
  const B = pbkdf2('sha256', password, salt, 1, p * 128 * r), words = 32 * r, V = new Uint32Array(words * N), X = new Uint32Array(words), Y = new Uint32Array(words), T = new Uint32Array(16), S = new Uint32Array(16);
  const mix = () => {
    T.set(X.subarray(words - 16));
    for (let i = 0; i < 2 * r; i++) {
      for (let k = 0; k < 16; k++) S[k] = T[k] ^= X[16 * i + k];
      for (let n = 0; n < 4; n++) {
        const q = (a, b, c, d) => { let x = (S[a] + S[d]) | 0; S[b] ^= (x << 7) | (x >>> 25); x = (S[b] + S[a]) | 0; S[c] ^= (x << 9) | (x >>> 23); x = (S[c] + S[b]) | 0; S[d] ^= (x << 13) | (x >>> 19); x = (S[d] + S[c]) | 0; S[a] ^= (x << 18) | (x >>> 14); };
        q(0, 4, 8, 12); q(5, 9, 13, 1); q(10, 14, 2, 6); q(15, 3, 7, 11); q(0, 1, 2, 3); q(5, 6, 7, 4); q(10, 11, 8, 9); q(15, 12, 13, 14);
      }
      for (let k = 0; k < 16; k++) T[k] += S[k];
      Y.set(T, 16 * ((i >> 1) + (i & 1 ? r : 0)));
    }
    X.set(Y);
  };
  const dv = new DataView(B.buffer);
  for (let i = 0; i < p; i++) {
    const at = i * 128 * r;
    for (let k = 0; k < words; k++) X[k] = dv.getUint32(at + 4 * k, true);
    for (let n = 0; n < N; n++) { V.set(X, n * words); mix(); }
    for (let n = 0; n < N; n++) { const j = (X[words - 16] & (N - 1)) * words; for (let k = 0; k < words; k++) X[k] ^= V[j + k]; mix(); }
    for (let k = 0; k < words; k++) dv.setUint32(at + 4 * k, X[k], true);
  }
  return pbkdf2('sha256', password, B, 1, length);
}
