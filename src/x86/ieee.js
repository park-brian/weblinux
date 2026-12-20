// Exact IEEE single and double arithmetic under any rounding mode.
//
// JavaScript computes in double precision, rounding to nearest. That covers
// SSE in its default state. When MXCSR selects another rounding mode, or
// flush-to-zero or denormals-are-zero, the interpreter uses these functions
// instead: operands become exact m * 2^e values, the operation is exact (with
// a sticky bit for division and square root), and one rounding gives the
// result. Only finite operands come here; NaN and infinity rules are the
// caller's.

const FMT = {
  8: { p: 53, emin: -1022, emax: 1023, bias: 1023n, ebits: 11n, sign: 1n << 63n },
  4: { p: 24, emin: -126, emax: 127, bias: 127n, ebits: 8n, sign: 1n << 31n },
};

export const RC_NEAREST = 0, RC_DOWN = 1, RC_UP = 2, RC_ZERO = 3;

/** Bits of a finite value as { neg, m, e } with value m * 2^e. `daz` reads denormals as zero. */
export function unpack(bits, w, daz = false) {
  const f = FMT[w];
  const fracBits = BigInt(f.p - 1);
  const neg = (bits & f.sign) !== 0n;
  const ex = Number((bits >> fracBits) & ((1n << f.ebits) - 1n));
  const frac = bits & ((1n << fracBits) - 1n);
  if (ex === 0) return { neg, m: daz ? 0n : frac, e: f.emin - f.p + 1 };
  return { neg, m: frac | (1n << fracBits), e: ex - Number(f.bias) - f.p + 1 };
}

export function isFinite(bits, w) {
  const f = FMT[w];
  return ((bits >> BigInt(f.p - 1)) & ((1n << f.ebits) - 1n)) !== (1n << f.ebits) - 1n;
}

const bitlen = (m) => (m === 0n ? 0 : m.toString(2).length);

/**
 * Round (m + sticky) * 2^e, m >= 0, to format w under rounding control rc.
 * `ftz` flushes results smaller than the smallest normal to zero.
 */
export function pack(neg, m, e, w, rc, ftz = false, sticky = false) {
  const f = FMT[w];
  const s = neg ? f.sign : 0n;
  if (m === 0n && !sticky) return s;
  const L = bitlen(m);
  const E = e + L - 1;
  if (ftz && E < f.emin) return s;
  const q = Math.max(E, f.emin) - f.p + 1; // exponent of the last kept bit
  let M, up = false;
  if (q <= e) M = m << BigInt(e - q);
  else {
    const sh = BigInt(q - e);
    M = m >> sh;
    const rem = m & ((1n << sh) - 1n), half = 1n << (sh - 1n);
    if (rc === RC_NEAREST) up = rem > half || (rem === half && (sticky || (M & 1n) === 1n));
    else sticky = sticky || rem !== 0n;
  }
  if (rc === RC_DOWN) up = neg && sticky;
  else if (rc === RC_UP) up = !neg && sticky;
  else if (rc === RC_ZERO) up = false;
  else if (q <= e) up = false;
  if (up) M++;
  let qq = q;
  if (M >> BigInt(f.p) !== 0n) { M >>= 1n; qq++; }
  const top = 1n << BigInt(f.p - 1);
  if (M >= top) {
    const exp = qq + f.p - 1;
    if (exp > f.emax) {
      const toInf = rc === RC_NEAREST || (rc === RC_UP && !neg) || (rc === RC_DOWN && neg);
      const expMask = (1n << f.ebits) - 1n;
      return s | (toInf ? expMask << BigInt(f.p - 1) : ((expMask - 1n) << BigInt(f.p - 1)) | (top - 1n));
    }
    return s | (BigInt(exp + Number(f.bias)) << BigInt(f.p - 1)) | (M - top);
  }
  if (ftz) return s;
  return s | M; // subnormal
}

/** a + b or a - b on bit patterns. */
export function add(a, b, w, rc, { ftz = false, daz = false, sub = false } = {}) {
  const x = unpack(a, w, daz), y = unpack(b, w, daz);
  if (sub) y.neg = !y.neg;
  if (x.m === 0n && y.m === 0n) return pack(rc === RC_DOWN ? x.neg || y.neg : x.neg && y.neg, 0n, 0, w, rc);
  const e = Math.min(x.e, y.e);
  const vx = (x.neg ? -x.m : x.m) << BigInt(x.e - e), vy = (y.neg ? -y.m : y.m) << BigInt(y.e - e);
  const v = vx + vy;
  if (v === 0n) return pack(rc === RC_DOWN, 0n, 0, w, rc);
  return pack(v < 0n, v < 0n ? -v : v, e, w, rc, ftz);
}

export function mul(a, b, w, rc, { ftz = false, daz = false } = {}) {
  const x = unpack(a, w, daz), y = unpack(b, w, daz);
  return pack(x.neg !== y.neg, x.m * y.m, x.e + y.e, w, rc, ftz);
}

/** a / b, b nonzero. */
export function div(a, b, w, rc, { ftz = false, daz = false } = {}) {
  const x = unpack(a, w, daz), y = unpack(b, w, daz);
  const neg = x.neg !== y.neg;
  if (y.m === 0n) return null; // division by zero: the caller's rule
  if (x.m === 0n) return pack(neg, 0n, 0, w, rc);
  const k = Math.max(0, FMT[w].p + 3 + bitlen(y.m) - bitlen(x.m));
  const n = x.m << BigInt(k);
  const qv = n / y.m;
  return pack(neg, qv, x.e - y.e - k, w, rc, ftz, qv * y.m !== n);
}

/** Square root of a non-negative value. */
export function sqrt(a, w, rc, { ftz = false, daz = false } = {}) {
  const x = unpack(a, w, daz);
  if (x.m === 0n) return pack(x.neg, 0n, 0, w, rc);
  let m = x.m, e = x.e;
  let k = Math.max(0, 2 * FMT[w].p + 6 - bitlen(m));
  if ((e - k) % 2) k++;
  m <<= BigInt(k);
  e -= k;
  const r = isqrt(m);
  return pack(false, r, e / 2, w, rc, ftz, r * r !== m);
}

function isqrt(n) {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(bitlen(n) / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** An integer (BigInt) to format w. */
export function fromInt(v, w, rc) {
  return pack(v < 0n, v < 0n ? -v : v, 0, w, rc);
}

/** A finite double's bits to single precision. */
export function narrow(bits, rc, { ftz = false, daz = false } = {}) {
  const x = unpack(bits, 8, daz);
  return pack(x.neg, x.m, x.e, 4, rc, ftz);
}
