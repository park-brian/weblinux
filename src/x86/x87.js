// x87 floating point in software, with 80-bit extended precision.
//
// Registers hold raw 80-bit values (BigInt: sign, 15-bit exponent, 64-bit
// significand with an explicit integer bit). Arithmetic unpacks to an exact
// value m * 2^e, computes exactly with BigInt, and rounds once using the
// control word's precision and rounding fields, so results match hardware
// bit for bit. Transcendental instructions (fsin, fyl2x and the like) go
// through double precision: processors do not round those identically
// either, and the spec compares them within a tolerance.
//
// Exceptions are always treated as masked: invalid operations give the
// indefinite NaN, division by zero gives infinity, and the sticky flags in
// the status word are set. Unmasked exceptions do not trap (an accepted
// limitation).

const IE = 0x1, DE = 0x2, ZE = 0x4, OE = 0x8, UE = 0x10, PE = 0x20, SF_ = 0x40, C0 = 0x100, C1 = 0x200, C2 = 0x400, C3 = 0x4000;
const EFL_CF = 0x1, EFL_PF = 0x4, EFL_ZF = 0x40, EFL_SF = 0x80, EFL_OF = 0x800, EFL_AF = 0x10;

const BIAS = 16383;
const M64 = (1n << 64n) - 1n;
const INT_BIT = 1n << 63n;
const QUIET = 1n << 62n;
const INDEFINITE = (1n << 79n) | (0x7fffn << 64n) | INT_BIT | QUIET;

// Formats for rounding: significand bits, lowest quantum exponent, largest finite exponent.
const EXT = { prec: 64, qmin: 1 - BIAS - 63, emax: BIAS };
const DBL = { prec: 53, qmin: -1074, emax: 1023 };
const FLT = { prec: 24, qmin: -149, emax: 127 };

const bitlen = (m) => (m === 0n ? 0 : m.toString(2).length);

// ---- unpacked values ----
// { k: 'num', s, m, e } is (-1)^s * m * 2^e with m > 0
// { k: 'zero', s }, { k: 'inf', s }, { k: 'nan', s, m } (m: 64-bit significand)

export function unpack(raw) {
  const s = Number(raw >> 79n) & 1;
  const exp = Number((raw >> 64n) & 0x7fffn);
  const m = raw & M64;
  if (exp === 0x7fff) return (m & ~INT_BIT) === 0n ? { k: 'inf', s } : { k: 'nan', s, m };
  if (m === 0n) return { k: 'zero', s };
  return { k: 'num', s, m, e: (exp === 0 ? 1 : exp) - BIAS - 63 };
}

/** Pack an already rounded value (m fits in 64 bits at the format's exponent). */
function packRounded(v) {
  const sign = BigInt(v.s) << 79n;
  if (v.k === 'zero') return sign;
  if (v.k === 'inf') return sign | (0x7fffn << 64n) | INT_BIT;
  if (v.k === 'nan') return sign | (0x7fffn << 64n) | v.m;
  let { m, e } = v;
  const L = bitlen(m);
  // Normalise so the integer bit is bit 63, unless that would go below the minimum exponent.
  let shift = 64 - L;
  if (e - shift < EXT.qmin) shift = e - EXT.qmin;
  m <<= BigInt(shift);
  e -= shift;
  const exp = (m & INT_BIT) ? e + 63 + BIAS : 0;
  return sign | (BigInt(exp) << 64n) | m;
}

export class X87 {
  constructor(cpu) {
    this.cpu = cpu;
    this.init();
  }

  init() {
    this.cw = 0x37f;
    this.sw = 0;
    this.top = 0;
    this.regs = new Array(8).fill(0n);   // physical registers
    this.tags = new Array(8).fill(false); // true: holds a value
  }

  get rc() { return (this.cw >> 10) & 3; }

  /** The whole state, for setState() to put back. */
  state() { return { cw: this.cw, sw: this.sw, top: this.top, regs: this.regs.slice(), tags: this.tags.slice() }; }

  setState({ cw, sw, top, regs, tags }) {
    Object.assign(this, { cw, sw, top, regs: regs.slice(), tags: tags.slice() });
  }

  // ---- stack ----

  phys(i) { return (this.top + i) & 7; }

  st(i) {
    const p = this.phys(i);
    if (!this.tags[p]) { this.sw |= IE | SF_; this.sw &= ~C1; return INDEFINITE; } // stack underflow
    return this.regs[p];
  }

  setSt(i, raw) {
    const p = this.phys(i);
    this.regs[p] = raw;
    this.tags[p] = true;
  }

  push(raw) {
    const t = (this.top - 1) & 7;
    this.sw &= ~C1;
    if (this.tags[t]) { this.sw |= IE | SF_ | C1; raw = INDEFINITE; } // stack overflow
    this.top = t;
    this.regs[t] = raw;
    this.tags[t] = true;
  }

  pop() {
    this.tags[this.top] = false;
    this.top = (this.top + 1) & 7;
  }

  /** Status word with TOP in bits 11-13. */
  status() { return (this.sw & ~0x3800) | (this.top << 11); }

  setStatus(v) { this.sw = v & ~0x3800; this.top = (v >> 11) & 7; }

  // ---- rounding ----

  /** Round an exact value to a format. Returns an unpacked value. */
  round(v, fmt, rc = this.rc) {
    if (v.k !== 'num') return v;
    let { s, m, e } = v;
    const L = bitlen(m);
    const q = Math.max(e + L - fmt.prec, fmt.qmin);
    let inexact = false;
    if (q > e) {
      const sh = BigInt(q - e);
      const rem = m & ((1n << sh) - 1n);
      m >>= sh;
      e = q;
      if (rem !== 0n) {
        inexact = true;
        const half = 1n << (sh - 1n);
        let up;
        switch (rc) {
          case 0: up = rem > half || (rem === half && (m & 1n) === 1n); break;
          case 1: up = s === 1; break; // toward -inf
          case 2: up = s === 0; break; // toward +inf
          default: up = false;         // toward zero
        }
        if (up) { m += 1n; this.sw |= C1; } // C1 reports rounding away from zero
        if (e === fmt.qmin && bitlen(m) < fmt.prec) this.sw |= UE; // tiny and inexact
      }
    }
    if (m === 0n) { if (inexact) this.sw |= PE; return { k: 'zero', s }; }
    if (bitlen(m) > fmt.prec) { m >>= 1n; e += 1; }
    if (inexact) this.sw |= PE;
    // Overflow: the value's top bit exponent exceeds the format's largest.
    if (e + bitlen(m) - 1 > fmt.emax) {
      this.sw |= OE | PE;
      const toInf = rc === 0 || (rc === 1 && s === 1) || (rc === 2 && s === 0);
      if (toInf) { this.sw |= C1; return { k: 'inf', s }; }
      this.sw &= ~C1;
      return { k: 'num', s, m: (1n << BigInt(fmt.prec)) - 1n, e: fmt.emax - fmt.prec + 1 };
    }
    return { k: 'num', s, m, e };
  }

  /** Round to extended precision as limited by the control word's precision field. */
  roundPC(v) {
    const pc = (this.cw >> 8) & 3;
    const prec = pc === 0 ? 24 : pc === 2 ? 53 : 64;
    if (prec === 64) return packRounded(this.round(v, EXT));
    return packRounded(this.round(v, { prec, qmin: EXT.qmin, emax: EXT.emax }));
  }

  // ---- NaN handling ----

  nanResult(a, b) {
    // The NaN with the larger significand wins; the result is quiet.
    const pick = !b || b.k !== 'nan' ? a : a.k !== 'nan' ? b : ((a.m & ~QUIET) >= (b.m & ~QUIET) ? a : b);
    if (!(pick.m & QUIET)) this.sw |= IE;
    return packRounded({ k: 'nan', s: pick.s, m: pick.m | QUIET });
  }

  invalid() { this.sw |= IE; return INDEFINITE; }

  // ---- arithmetic on raw values ----

  add(ra, rb, negB = false) {
    this.sw &= ~C1;
    const a = unpack(ra), b = unpack(rb);
    if (negB && b.k !== 'nan') b.s ^= 1;
    if (a.k === 'nan' || b.k === 'nan') return this.nanResult(a, b);
    if (a.k === 'inf' || b.k === 'inf') {
      if (a.k === 'inf' && b.k === 'inf' && a.s !== b.s) return this.invalid();
      return packRounded(a.k === 'inf' ? a : b);
    }
    if (a.k === 'zero' && b.k === 'zero') return packRounded({ k: 'zero', s: a.s === b.s ? a.s : (this.rc === 1 ? 1 : 0) });
    if (a.k === 'zero') return this.roundPC(b);
    if (b.k === 'zero') return this.roundPC(a);
    const e = Math.min(a.e, b.e);
    const ma = (a.s ? -a.m : a.m) << BigInt(a.e - e);
    const mb = (b.s ? -b.m : b.m) << BigInt(b.e - e);
    const sum = ma + mb;
    if (sum === 0n) return packRounded({ k: 'zero', s: this.rc === 1 ? 1 : 0 });
    return this.roundPC({ k: 'num', s: sum < 0n ? 1 : 0, m: sum < 0n ? -sum : sum, e });
  }

  mul(ra, rb) {
    this.sw &= ~C1;
    const a = unpack(ra), b = unpack(rb);
    if (a.k === 'nan' || b.k === 'nan') return this.nanResult(a, b);
    const s = a.s ^ b.s;
    if (a.k === 'inf' || b.k === 'inf') {
      if (a.k === 'zero' || b.k === 'zero') return this.invalid();
      return packRounded({ k: 'inf', s });
    }
    if (a.k === 'zero' || b.k === 'zero') return packRounded({ k: 'zero', s });
    return this.roundPC({ k: 'num', s, m: a.m * b.m, e: a.e + b.e });
  }

  div(ra, rb) {
    this.sw &= ~C1;
    const a = unpack(ra), b = unpack(rb);
    if (a.k === 'nan' || b.k === 'nan') return this.nanResult(a, b);
    const s = a.s ^ b.s;
    if (a.k === 'inf') return b.k === 'inf' ? this.invalid() : packRounded({ k: 'inf', s });
    if (b.k === 'inf') return packRounded({ k: 'zero', s });
    if (b.k === 'zero') {
      if (a.k === 'zero') return this.invalid();
      this.sw |= ZE;
      return packRounded({ k: 'inf', s });
    }
    if (a.k === 'zero') return packRounded({ k: 'zero', s });
    // Enough quotient bits for 64-bit rounding, plus a sticky bit for the remainder.
    const k = Math.max(0, 66 + bitlen(b.m) - bitlen(a.m));
    const n = a.m << BigInt(k);
    let q = n / b.m;
    const r = n % b.m;
    let e = a.e - b.e - k;
    if (r !== 0n) { q = (q << 1n) | 1n; e -= 1; }
    return this.roundPC({ k: 'num', s, m: q, e });
  }

  sqrt(ra) {
    this.sw &= ~C1;
    const a = unpack(ra);
    if (a.k === 'nan') return this.nanResult(a);
    if (a.k === 'zero') return ra;
    if (a.s) return this.invalid();
    if (a.k === 'inf') return ra;
    let { m, e } = a;
    // Make the exponent even and the integer large enough for 66 result bits.
    let sh = Math.max(0, 140 - bitlen(m));
    if ((e - sh) & 1) sh++;
    m <<= BigInt(sh);
    e -= sh;
    let r = isqrt(m);
    let re = e / 2;
    if (r * r !== m) { r = (r << 1n) | 1n; re -= 1; }
    return this.roundPC({ k: 'num', s: 0, m: r, e: re });
  }

  /** Round to an integer value in extended format (frndint). */
  roundInt(ra, rc = this.rc) {
    this.sw &= ~C1;
    const a = unpack(ra);
    if (a.k === 'nan') return this.nanResult(a);
    if (a.k !== 'num' || a.e >= 0) return ra;
    const r = this.round(a, { prec: 1 << 20, qmin: 0, emax: EXT.emax }, rc);
    return packRounded(r);
  }

  /** Convert to a signed integer of `bits`; null when out of range or not a number. */
  toInt(ra, bits, rc = this.rc) {
    this.sw &= ~C1;
    const a = unpack(ra);
    if (a.k === 'zero') return 0n;
    if (a.k !== 'num') return null;
    const r = this.round(a, { prec: 1 << 20, qmin: 0, emax: 1 << 20 }, rc);
    if (r.k === 'zero') return 0n;
    const v = (r.s ? -r.m : r.m) << BigInt(r.e);
    const lim = 1n << BigInt(bits - 1);
    return v < -lim || v >= lim ? null : v;
  }

  fromInt(v) {
    if (v === 0n) return 0n;
    return packRounded({ k: 'num', s: v < 0n ? 1 : 0, m: v < 0n ? -v : v, e: 0 });
  }

  // ---- memory formats ----

  fromDouble(bits) {
    const s = Number(bits >> 63n) & 1;
    const exp = Number((bits >> 52n) & 0x7ffn);
    const frac = bits & ((1n << 52n) - 1n);
    if (exp === 0x7ff) {
      if (frac === 0n) return packRounded({ k: 'inf', s });
      if (!(frac & (1n << 51n))) this.sw |= IE; // signaling NaN loads quiet
      return packRounded({ k: 'nan', s, m: INT_BIT | QUIET | (frac << 11n) });
    }
    if (exp === 0) {
      if (frac === 0n) return packRounded({ k: 'zero', s });
      this.sw |= DE;
      return packRounded({ k: 'num', s, m: frac, e: -1074 });
    }
    return packRounded({ k: 'num', s, m: frac | (1n << 52n), e: exp - 1023 - 52 });
  }

  fromFloat(bits) {
    const s = (bits >>> 31) & 1;
    const exp = (bits >>> 23) & 0xff;
    const frac = BigInt(bits & 0x7fffff);
    if (exp === 0xff) {
      if (frac === 0n) return packRounded({ k: 'inf', s });
      if (!(frac & (1n << 22n))) this.sw |= IE;
      return packRounded({ k: 'nan', s, m: INT_BIT | QUIET | (frac << 40n) });
    }
    if (exp === 0) {
      if (frac === 0n) return packRounded({ k: 'zero', s });
      this.sw |= DE;
      return packRounded({ k: 'num', s, m: frac, e: -149 });
    }
    return packRounded({ k: 'num', s, m: frac | (1n << 23n), e: exp - 127 - 23 });
  }

  /** Round to double; returns the 64-bit pattern as a BigInt. */
  toDouble(ra) {
    this.sw &= ~C1;
    const a = unpack(ra);
    const sign = BigInt(a.s) << 63n;
    if (a.k === 'zero') return sign;
    if (a.k === 'inf') return sign | (0x7ffn << 52n);
    if (a.k === 'nan') { if (!(a.m & QUIET)) this.sw |= IE; return sign | (0x7ffn << 52n) | (1n << 51n) | ((a.m >> 11n) & ((1n << 52n) - 1n)); }
    const r = this.round(a, DBL);
    if (r.k === 'zero') return sign;
    if (r.k === 'inf') return sign | (0x7ffn << 52n);
    let { m, e } = r;
    const L = bitlen(m);
    const top = e + L - 1;
    if (top < -1022) return sign | (m << BigInt(e + 1074)); // subnormal: e is at least -1074
    m <<= BigInt(53 - L);
    e -= 53 - L;
    return sign | (BigInt(e + 52 + 1023) << 52n) | (m & ((1n << 52n) - 1n));
  }

  toFloat(ra) {
    this.sw &= ~C1;
    const a = unpack(ra);
    const sign = a.s << 31;
    if (a.k === 'zero') return sign >>> 0;
    if (a.k === 'inf') return (sign | 0x7f800000) >>> 0;
    if (a.k === 'nan') { if (!(a.m & QUIET)) this.sw |= IE; return (sign | 0x7fc00000 | Number((a.m >> 40n) & 0x3fffffn)) >>> 0; }
    const r = this.round(a, FLT);
    if (r.k === 'zero') return sign >>> 0;
    if (r.k === 'inf') return (sign | 0x7f800000) >>> 0;
    let { m, e } = r;
    const L = bitlen(m);
    if (e + L - 1 < -126) return (sign | Number(m << BigInt(e + 149))) >>> 0;
    m <<= BigInt(24 - L);
    e -= 24 - L;
    return (sign | ((e + 23 + 127) << 23) | Number(m & 0x7fffffn)) >>> 0;
  }

  toNumber(ra) { const b = this.toDoubleQuiet(ra); return new Float64Array(new BigUint64Array([b]).buffer)[0]; }

  toDoubleQuiet(ra) { const sw = this.sw; const cw = this.cw; this.cw &= ~0xc00; const b = this.toDouble(ra); this.sw = sw; this.cw = cw; return b; }

  fromNumber(x) { return this.fromDouble(new BigUint64Array(new Float64Array([x]).buffer)[0]); }

  // ---- compare ----

  /** Compare a with b: returns 'lt', 'eq', 'gt' or 'un'. */
  compare(ra, rb, quietOnly) {
    const a = unpack(ra), b = unpack(rb);
    if (a.k === 'nan' || b.k === 'nan') {
      if (!quietOnly || (a.k === 'nan' && !(a.m & QUIET)) || (b.k === 'nan' && !(b.m & QUIET))) this.sw |= IE;
      return 'un';
    }
    const val = (v) => (v.k === 'zero' ? [0, 0n, 0] : v.k === 'inf' ? [v.s ? -1 : 1, 0n, Infinity] : [v.s ? -1 : 1, v.m, v.e]);
    const [sa, ma, ea] = val(a), [sb, mb, eb] = val(b);
    if (sa !== sb) return sa < sb ? 'lt' : 'gt';
    if (sa === 0) return 'eq';
    let c;
    if (ea === Infinity || eb === Infinity) c = ea === eb ? 0 : ea === Infinity ? 1 : -1;
    else {
      const e = Math.min(ea, eb);
      const x = ma << BigInt(ea - e), y = mb << BigInt(eb - e);
      c = x === y ? 0 : x > y ? 1 : -1;
    }
    if (sa < 0) c = -c;
    return c === 0 ? 'eq' : c > 0 ? 'gt' : 'lt';
  }

  setCC(res) {
    this.sw &= ~(C0 | C1 | C2 | C3);
    if (res === 'lt') this.sw |= C0;
    else if (res === 'eq') this.sw |= C3;
    else if (res === 'un') this.sw |= C0 | C2 | C3;
  }

  setEflags(res) {
    const cpu = this.cpu;
    let f = cpu.flags & ~(EFL_CF | EFL_PF | EFL_ZF | EFL_SF | EFL_OF | EFL_AF);
    if (res === 'lt') f |= EFL_CF;
    else if (res === 'eq') f |= EFL_ZF;
    else if (res === 'un') f |= EFL_CF | EFL_PF | EFL_ZF;
    cpu.flags = f;
    // The manual says fcomi clears C1; processors leave it as it was (checked by lockstep).
  }

  // ---- arithmetic dispatch for the d8/dc/da/de groups ----

  arith(op, a, b) {
    // op: 0 add, 1 mul, 4 sub (a-b), 5 subr (b-a), 6 div (a/b), 7 divr (b/a)
    switch (op) {
      case 0: return this.add(a, b);
      case 1: return this.mul(a, b);
      case 4: return this.add(a, b, true);
      case 5: return this.add(b, a, true);
      case 6: return this.div(a, b);
      case 7: return this.div(b, a);
    }
  }

  // ---- environment ----

  fullTag() {
    let t = 0;
    for (let p = 0; p < 8; p++) {
      let tag = 3;
      if (this.tags[p]) {
        const v = unpack(this.regs[p]);
        const exp = Number((this.regs[p] >> 64n) & 0x7fffn);
        tag = v.k === 'zero' ? 1 : (v.k === 'num' && exp !== 0 && (this.regs[p] & INT_BIT)) ? 0 : 2;
      }
      t |= tag << (2 * p);
    }
    return t;
  }

  storeEnv(addr) {
    const mem = this.cpu.mem;
    const words = [this.cw | 0xffff0000, this.status() | 0xffff0000, this.fullTag() | 0xffff0000, 0, 0, 0, 0xffff0000];
    words.forEach((w, i) => mem.write32(addr + 4 * i, w >>> 0));
  }

  loadEnv(addr) {
    const mem = this.cpu.mem;
    this.cw = mem.read32(addr) & 0xffff;
    this.setStatus(mem.read32(addr + 4) & 0xffff);
    const tag = mem.read32(addr + 8);
    for (let p = 0; p < 8; p++) this.tags[p] = ((tag >> (2 * p)) & 3) !== 3;
  }

  /** FXSAVE image: status, abridged tags, registers in stack order. */
  save(b) {
    const dv = new DataView(b.buffer, b.byteOffset);
    dv.setUint16(0, this.cw, true);
    dv.setUint16(2, this.status(), true);
    let abridged = 0;
    for (let p = 0; p < 8; p++) if (this.tags[p]) abridged |= 1 << p;
    b[4] = abridged;
    for (let i = 0; i < 8; i++) write80(b, 32 + 16 * i, this.regs[this.phys(i)]);
  }

  restore(b) {
    const dv = new DataView(b.buffer, b.byteOffset);
    this.cw = dv.getUint16(0, true);
    this.setStatus(dv.getUint16(2, true));
    for (let p = 0; p < 8; p++) this.tags[p] = ((b[4] >> p) & 1) === 1;
    for (let i = 0; i < 8; i++) this.regs[this.phys(i)] = read80(b, 32 + 16 * i);
  }

  // ---- instruction execution ----

  /** Run x87 instruction `insn`; `ea`, if given, is its memory operand's address (translated code computes it). */
  exec(insn, unimplemented, ea) {
    const op = insn.opcode, r = insn.reg & 7;
    const cpu = this.cpu, mem = cpu.mem;
    if (insn.mod !== 3) {
      const a = ea ?? cpu.ea(insn);
      const m32 = () => this.fromFloat(mem.read32(a));
      const m64 = () => this.fromDouble(mem.read64(a));
      const i16 = () => this.fromInt(BigInt.asIntN(16, BigInt(mem.read16(a))));
      const i32 = () => this.fromInt(BigInt.asIntN(32, BigInt(mem.read32(a))));
      const fist = (bits, rc, pop) => {
        const v = this.toInt(this.st(0), bits, rc);
        if (v === null) this.sw |= IE;
        mem.write(a, bits / 8, v === null ? 1n << BigInt(bits - 1) : BigInt.asUintN(bits, v));
        if (pop) this.pop();
      };
      switch (op) {
        case 0xd8: return this.memArith(r, m32);
        case 0xdc: return this.memArith(r, m64);
        case 0xda: return this.memArith(r, i32);
        case 0xde: return this.memArith(r, i16);
        case 0xd9:
          switch (r) {
            case 0: { const v = m32(); this.push(v); return; }
            case 2: mem.write32(a, this.toFloat(this.st(0))); return;
            case 3: mem.write32(a, this.toFloat(this.st(0))); this.pop(); return;
            case 4: this.loadEnv(a); return;
            case 5: this.cw = mem.read16(a); return;
            case 6: this.storeEnv(a); this.cw |= 0x3f; return;
            case 7: mem.write16(a, this.cw); return;
          }
          break;
        case 0xdb:
          switch (r) {
            case 0: { const v = i32(); this.push(v); return; }
            case 1: return fist(32, 3, true);
            case 2: return fist(32, this.rc, false);
            case 3: return fist(32, this.rc, true);
            case 5: { const v = read80(mem.readBytes(a, 10), 0); this.push(v); return; }
            case 7: { const b = new Uint8Array(10); write80(b, 0, this.st(0)); mem.page(a + 9, 2); mem.writeBytes(a, b); this.sw &= ~C1; this.pop(); return; }
          }
          break;
        case 0xdd:
          switch (r) {
            case 0: { const v = m64(); this.push(v); return; }
            case 1: return fist(64, 3, true);
            case 2: mem.write64(a, this.toDouble(this.st(0))); return;
            case 3: mem.write64(a, this.toDouble(this.st(0))); this.pop(); return;
            case 4: { // frstor
              this.loadEnv(a);
              for (let i = 0; i < 8; i++) this.regs[this.phys(i)] = read80(mem.readBytes(a + 28 + 10 * i, 10), 0);
              return;
            }
            case 6: { // fnsave
              this.storeEnv(a);
              const b = new Uint8Array(80);
              for (let i = 0; i < 8; i++) write80(b, 10 * i, this.regs[this.phys(i)]);
              mem.writeBytes(a + 28, b);
              this.init();
              return;
            }
            case 7: mem.write16(a, this.status()); return;
          }
          break;
        case 0xdf:
          switch (r) {
            case 0: { const v = i16(); this.push(v); return; }
            case 1: return fist(16, 3, true);
            case 2: return fist(16, this.rc, false);
            case 3: return fist(16, this.rc, true);
            case 5: { const v = this.fromInt(BigInt.asIntN(64, mem.read64(a))); this.push(v); return; }
            case 7: return fist(64, this.rc, true);
          }
          break;
      }
      return unimplemented();
    }

    const i = insn.rm & 7;
    switch (op) {
      case 0xd8: // st0 = st0 op st(i)
        if (r === 2 || r === 3) { this.setCC(this.compare(this.st(0), this.st(i), false)); if (r === 3) this.pop(); return; }
        this.setSt(0, this.arith(r, this.st(0), this.st(i)));
        return;
      case 0xdc: case 0xde: { // st(i) = st(i) op st0, with sub/subr and div/divr swapped
        if (op === 0xde && r === 3 && i === 1) { this.setCC(this.compare(this.st(0), this.st(1), false)); this.pop(); this.pop(); return; } // fcompp
        if (r === 2 || r === 3) { this.setCC(this.compare(this.st(0), this.st(i), false)); if (r === 3 || op === 0xde) this.pop(); return; }
        const swapped = r >= 4 ? r ^ 1 : r;
        this.setSt(i, this.arith(swapped, this.st(i), this.st(0)));
        if (op === 0xde) this.pop();
        return;
      }
      case 0xd9:
        if (r === 0) { const v = this.st(i); this.push(v); return; }
        if (r === 1) { const a = this.st(0), b = this.st(i); this.setSt(0, b); this.setSt(i, a); this.sw &= ~C1; return; }
        return this.d9(insn.rm & 7 | (r << 3), unimplemented);
      case 0xda:
        if (r <= 3) return this.fcmov(r, false, i);
        if (r === 5 && i === 1) { this.setCC(this.compare(this.st(0), this.st(1), true)); this.pop(); this.pop(); return; } // fucompp
        break;
      case 0xdb:
        if (r <= 3) return this.fcmov(r, true, i);
        if (r === 4 && i === 2) { this.sw &= ~0x80ff; return; } // fnclex
        if (r === 4 && i === 3) { this.init(); return; }       // fninit
        if (r === 5 || r === 6) { this.setEflags(this.compare(this.st(0), this.st(i), r === 5)); return; } // fucomi, fcomi
        break;
      case 0xdd:
        if (r === 0) { this.tags[this.phys(i)] = false; return; } // ffree
        if (r === 2 || r === 3) { this.setSt(i, this.st(0)); this.sw &= ~C1; if (r === 3) this.pop(); return; } // fst, fstp st(i)
        if (r === 4 || r === 5) { this.setCC(this.compare(this.st(0), this.st(i), true)); if (r === 5) this.pop(); return; } // fucom(p)
        if (r === 1) { const a = this.st(0), b = this.st(i); this.setSt(0, b); this.setSt(i, a); return; }
        break;
      case 0xdf:
        if (r === 4 && i === 0) { cpu.setReg(0, 2, BigInt(this.status()), insn); return; } // fnstsw ax
        if (r === 5 || r === 6) { this.setEflags(this.compare(this.st(0), this.st(i), r === 5)); this.pop(); return; } // fucomip, fcomip
        if (r === 0) { this.tags[this.phys(i)] = false; this.pop(); return; } // ffreep
        break;
    }
    return unimplemented();
  }

  memArith(r, load) {
    const v = load();
    if (r === 2 || r === 3) { this.setCC(this.compare(this.st(0), v, false)); if (r === 3) this.pop(); return; }
    this.setSt(0, this.arith(r, this.st(0), v));
  }

  fcmov(r, negate, i) {
    const f = this.cpu.flags;
    let c = r === 0 ? f & EFL_CF : r === 1 ? f & EFL_ZF : r === 2 ? f & (EFL_CF | EFL_ZF) : f & EFL_PF;
    if (negate) c = !c;
    if (c) this.setSt(0, this.st(i));
  }

  d9(code, unimplemented) {
    const C = CONSTANTS;
    switch (code) {
      case 0x10: return; // fnop
      case 0x20: { const v = this.st(0); this.setSt(0, v ^ (1n << 79n)); this.sw &= ~C1; return; } // fchs
      case 0x21: { const v = this.st(0); this.setSt(0, v & ~(1n << 79n)); this.sw &= ~C1; return; } // fabs
      case 0x24: this.setCC(this.compare(this.st(0), 0n, false)); return; // ftst
      case 0x25: return this.fxam();
      case 0x28: return this.push(this.fromInt(1n));
      case 0x29: return this.push(this.constant(C.l2t));
      case 0x2a: return this.push(this.constant(C.l2e));
      case 0x2b: return this.push(this.constant(C.pi));
      case 0x2c: return this.push(this.constant(C.lg2));
      case 0x2d: return this.push(this.constant(C.ln2));
      case 0x2e: return this.push(0n);
      case 0x30: return this.unaryDouble((x) => Math.expm1(x * Math.LN2)); // f2xm1
      case 0x31: { const y = this.toNumber(this.st(1)), x = this.toNumber(this.st(0)); this.pop(); this.setSt(0, this.fromNumber(y * Math.log2(x))); return; } // fyl2x
      case 0x32: { // fptan
        const x = this.toNumber(this.st(0));
        if (Math.abs(x) >= 2 ** 63) { this.sw |= C2; return; }
        this.sw &= ~C2;
        this.setSt(0, this.fromNumber(Math.tan(x)));
        this.push(this.fromInt(1n));
        return;
      }
      case 0x33: { const y = this.toNumber(this.st(1)), x = this.toNumber(this.st(0)); this.pop(); this.setSt(0, this.fromNumber(Math.atan2(y, x))); return; } // fpatan
      case 0x34: return this.fxtract();
      case 0x35: return this.fprem(true);
      case 0x36: this.top = (this.top - 1) & 7; this.sw &= ~C1; return; // fdecstp
      case 0x37: this.top = (this.top + 1) & 7; this.sw &= ~C1; return; // fincstp
      case 0x38: return this.fprem(false);
      case 0x39: { const y = this.toNumber(this.st(1)), x = this.toNumber(this.st(0)); this.pop(); this.setSt(0, this.fromNumber(y * Math.log1p(x) / Math.LN2)); return; } // fyl2xp1
      case 0x3a: this.setSt(0, this.sqrt(this.st(0))); return;
      case 0x3b: { // fsincos
        const x = this.toNumber(this.st(0));
        if (Math.abs(x) >= 2 ** 63) { this.sw |= C2; return; }
        this.sw &= ~C2;
        this.setSt(0, this.fromNumber(Math.sin(x)));
        this.push(this.fromNumber(Math.cos(x)));
        return;
      }
      case 0x3c: this.setSt(0, this.roundInt(this.st(0))); return; // frndint
      case 0x3d: return this.fscale();
      case 0x3e: case 0x3f: { // fsin, fcos
        const x = this.toNumber(this.st(0));
        if (Math.abs(x) >= 2 ** 63) { this.sw |= C2; return; }
        this.sw &= ~C2;
        this.setSt(0, this.fromNumber(code === 0x3e ? Math.sin(x) : Math.cos(x)));
        return;
      }
    }
    return unimplemented();
  }

  unaryDouble(fn) { this.setSt(0, this.fromNumber(fn(this.toNumber(this.st(0))))); }

  constant(v) { return packRounded(this.round(v, EXT)); }

  fxam() {
    const p = this.phys(0);
    this.sw &= ~(C0 | C1 | C2 | C3);
    if (!this.tags[p]) { this.sw |= C3 | C0 | (Number(this.regs[p] >> 79n) ? C1 : 0); return; }
    const raw = this.regs[p];
    const v = unpack(raw);
    if (v.s) this.sw |= C1;
    const exp = Number((raw >> 64n) & 0x7fffn);
    if (v.k === 'nan') this.sw |= C0;
    else if (v.k === 'inf') this.sw |= C2 | C0;
    else if (v.k === 'zero') this.sw |= C3;
    else if (exp === 0) this.sw |= C3 | C2;      // denormal
    else if (raw & INT_BIT) this.sw |= C2;       // normal
    // otherwise: unsupported encoding, all zero
  }

  fxtract() {
    const raw = this.st(0);
    const v = unpack(raw);
    if (v.k === 'nan') { const n = this.nanResult(v); this.setSt(0, n); this.push(n); return; }
    if (v.k === 'inf') { this.setSt(0, packRounded({ k: 'inf', s: 0 })); this.push(raw); return; }
    if (v.k === 'zero') { this.sw |= ZE; this.setSt(0, packRounded({ k: 'inf', s: 1 })); this.push(raw); return; }
    const exp = v.e + bitlen(v.m) - 1;
    this.setSt(0, this.fromInt(BigInt(exp)));
    this.push(packRounded({ k: 'num', s: v.s, m: v.m, e: -(bitlen(v.m) - 1) }));
  }

  fscale() {
    const a = unpack(this.st(0)), b = unpack(this.st(1));
    if (a.k === 'nan' || b.k === 'nan') { this.setSt(0, this.nanResult(a, b)); return; }
    if (b.k === 'inf') {
      if (b.s ? a.k === 'inf' : a.k === 'zero') { this.setSt(0, this.invalid()); return; }
      if (a.k === 'num') this.setSt(0, packRounded({ k: b.s ? 'zero' : 'inf', s: a.s }));
      return;
    }
    if (a.k !== 'num') return;
    const n = this.toInt(this.st(1), 64, 3);
    const k = n === null ? (b.s ? -100000n : 100000n) : n;
    const sh = Number(k < -100000n ? -100000n : k > 100000n ? 100000n : k);
    this.setSt(0, packRounded(this.round({ k: 'num', s: a.s, m: a.m, e: a.e + sh }, EXT)));
  }

  fprem(ieee) {
    const a = unpack(this.st(0)), b = unpack(this.st(1));
    this.sw &= ~(C0 | C1 | C2 | C3);
    if (a.k === 'nan' || b.k === 'nan') { this.setSt(0, this.nanResult(a, b)); return; }
    if (a.k === 'inf' || b.k === 'zero') { this.setSt(0, this.invalid()); return; }
    if (a.k === 'zero' || b.k === 'inf') return;
    const ea = a.e + bitlen(a.m), eb = b.e + bitlen(b.m);
    const diff = ea - eb;
    if (diff >= 64) {
      // Partial remainder, reported with C2. Hardware reduces by b * 2^(diff - k) for an
      // implementation-defined k in [32, 63]; k = 32 + diff mod 32 matches the processors tested.
      const n = diff - ((diff & 31) | 32);
      const e = Math.min(a.e, b.e + n);
      const x = a.m << BigInt(a.e - e), y = b.m << BigInt(b.e + n - e);
      const r = x % y;
      this.sw |= C2;
      this.setSt(0, r === 0n ? packRounded({ k: 'zero', s: a.s }) : packRounded(this.round({ k: 'num', s: a.s, m: r, e }, EXT)));
      return;
    }
    const e = Math.min(a.e, b.e);
    const x = a.m << BigInt(a.e - e), y = b.m << BigInt(b.e - e);
    let q = x / y, r = x % y;
    let s = a.s;
    if (ieee && r !== 0n) {
      const twice = r * 2n;
      if (twice > y || (twice === y && (q & 1n))) { r = y - r; q += 1n; s ^= 1; }
    }
    if (q & 1n) this.sw |= C1;
    if (q & 2n) this.sw |= C3;
    if (q & 4n) this.sw |= C0;
    this.setSt(0, r === 0n ? packRounded({ k: 'zero', s: a.s }) : packRounded(this.round({ k: 'num', s, m: r, e }, EXT)));
  }
}

function isqrt(n) {
  if (n < 2n) return n;
  let x = 1n << BigInt((bitlen(n) >> 1) + 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

function read80(b, off) {
  let v = 0n;
  for (let i = 9; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]);
  return v;
}

function write80(b, off, v) {
  for (let i = 0; i < 10; i++) { b[off + i] = Number(v & 0xffn); v >>= 8n; }
}

// Constants to 128 bits, rounded per the rounding control when loaded.
const CONSTANTS = (() => {
  const P = 160n;
  const one = 1n << P;
  const atanInv = (x) => { // atan(1/x) in fixed point
    let sum = 0n, term = one / x, k = 1n, sign = 1n;
    const x2 = x * x;
    while (term) { sum += sign * term / k; term /= x2; k += 2n; sign = -sign; }
    return sum;
  };
  const pi = 4n * (4n * atanInv(5n) - atanInv(239n));
  const atanh = (x) => { let sum = 0n, term = one / x, k = 1n; const x2 = x * x; while (term) { sum += term / k; term /= x2; k += 2n; } return sum; };
  const ln2 = 2n * atanh(3n);               // ln 2 = 2 atanh(1/3)
  const ln10 = 3n * ln2 + 2n * atanh(9n);   // ln 10 = 3 ln 2 + ln 1.25
  const fixed = (v) => ({ k: 'num', s: 0, m: v, e: -Number(P) });
  return {
    pi: fixed(pi),
    ln2: fixed(ln2),
    l2e: fixed((one * one) / ln2),
    l2t: fixed((ln10 * one) / ln2),
    lg2: fixed((ln2 * one) / ln10),
  };
})();

