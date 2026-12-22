// SSE, SSE2 and SSE3 instructions for the reference interpreter (SSSE3 and
// SSE4 are in sse4.js).
//
// `execSSE(cpu, insn)` returns true when it handled the instruction. Lane-wise
// integer operations are table driven: one entry gives the lane width and a
// function on BigInt lanes. Floating-point operations follow x86 rules for
// NaN propagation (the first NaN operand, quieted; otherwise the default
// negative quiet NaN), because programs print the sign of a NaN.

import * as ieee from './ieee.js';

const M64 = 0xffffffffffffffffn;
const sat = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const s = (v, bits) => BigInt.asIntN(bits, v);
const u = (v, bits) => BigInt.asUintN(bits, v);

// 66 0F xx: [lane bytes, (a, b, bits) => result]
const PACKED_INT = {
  0x64: [1, (a, b) => (s(a, 8) > s(b, 8) ? 0xffn : 0n)],
  0x65: [2, (a, b) => (s(a, 16) > s(b, 16) ? 0xffffn : 0n)],
  0x66: [4, (a, b) => (s(a, 32) > s(b, 32) ? 0xffffffffn : 0n)],
  0x74: [1, (a, b) => (a === b ? 0xffn : 0n)],
  0x75: [2, (a, b) => (a === b ? 0xffffn : 0n)],
  0x76: [4, (a, b) => (a === b ? 0xffffffffn : 0n)],
  0xd4: [8, (a, b) => u(a + b, 64)],
  0xd5: [2, (a, b) => u(s(a, 16) * s(b, 16), 16)],
  0xd8: [1, (a, b) => sat(a - b, 0n, 0xffn)],
  0xd9: [2, (a, b) => sat(a - b, 0n, 0xffffn)],
  0xda: [1, (a, b) => (a < b ? a : b)],
  0xdc: [1, (a, b) => sat(a + b, 0n, 0xffn)],
  0xdd: [2, (a, b) => sat(a + b, 0n, 0xffffn)],
  0xde: [1, (a, b) => (a > b ? a : b)],
  0xe0: [1, (a, b) => (a + b + 1n) >> 1n],
  0xe3: [2, (a, b) => (a + b + 1n) >> 1n],
  0xe4: [2, (a, b) => (a * b) >> 16n],
  0xe5: [2, (a, b) => u((s(a, 16) * s(b, 16)) >> 16n, 16)],
  0xe8: [1, (a, b) => u(sat(s(a, 8) - s(b, 8), -128n, 127n), 8)],
  0xe9: [2, (a, b) => u(sat(s(a, 16) - s(b, 16), -32768n, 32767n), 16)],
  0xea: [2, (a, b) => (s(a, 16) < s(b, 16) ? a : b)],
  0xec: [1, (a, b) => u(sat(s(a, 8) + s(b, 8), -128n, 127n), 8)],
  0xed: [2, (a, b) => u(sat(s(a, 16) + s(b, 16), -32768n, 32767n), 16)],
  0xee: [2, (a, b) => (s(a, 16) > s(b, 16) ? a : b)],
  0xf8: [1, (a, b) => u(a - b, 8)],
  0xf9: [2, (a, b) => u(a - b, 16)],
  0xfa: [4, (a, b) => u(a - b, 32)],
  0xfb: [8, (a, b) => u(a - b, 64)],
  0xfc: [1, (a, b) => u(a + b, 8)],
  0xfd: [2, (a, b) => u(a + b, 16)],
  0xfe: [4, (a, b) => u(a + b, 32)],
  0xdb: [8, (a, b) => a & b],
  0xdf: [8, (a, b) => ~a & b & M64],
  0xeb: [8, (a, b) => a | b],
  0xef: [8, (a, b) => a ^ b],
};

export function lanes(bytes, w) {
  const out = [];
  for (let i = 0; i < 16; i += w) {
    let v = 0n;
    for (let j = w - 1; j >= 0; j--) v = (v << 8n) | BigInt(bytes[i + j]);
    out.push(v);
  }
  return out;
}

export function store(cpu, reg, vals, w) {
  const d = reg * 16;
  vals.forEach((v, k) => {
    for (let j = 0; j < w; j++) cpu.xmm[d + k * w + j] = Number((v >> BigInt(8 * j)) & 0xffn);
  });
}

function xmmBytes(cpu, n) { return cpu.xmm.slice(n * 16, n * 16 + 16); }

// ---- floating point helpers ----

const f64 = new Float64Array(1), u64v = new BigUint64Array(f64.buffer);
const f32 = new Float32Array(1), u32v = new Uint32Array(f32.buffer);
const bitsToF64 = (b) => { u64v[0] = b; return f64[0]; };
const f64ToBits = (x) => { f64[0] = x; return u64v[0]; };
const bitsToF32 = (b) => { u32v[0] = Number(b); return f32[0]; };
const f32ToBits = (x) => { f32[0] = x; return BigInt(u32v[0]); };

const DEFAULT_NAN = { 4: 0xffc00000n, 8: 0xfff8000000000000n };
const QUIET = { 4: 0x00400000n, 8: 0x0008000000000000n };
const isNaNBits = (b, w) => (w === 8 ? (b & 0x7ff0000000000000n) === 0x7ff0000000000000n && (b & 0xfffffffffffffn) !== 0n
  : (b & 0x7f800000n) === 0x7f800000n && (b & 0x7fffffn) !== 0n);
const toF = (b, w) => (w === 8 ? bitsToF64(b) : bitsToF32(b));
const fromF = (x, w) => (w === 8 ? f64ToBits(x) : f32ToBits(x));

/** Apply a binary IEEE operation to lane bit patterns, with x86 NaN rules. */
function fpBinary(a, b, w, op) {
  if (isNaNBits(a, w)) return a | QUIET[w];
  if (isNaNBits(b, w)) return b | QUIET[w];
  const r = op(toF(a, w), toF(b, w));
  return Number.isNaN(r) ? DEFAULT_NAN[w] : fromF(r, w);
}

/**
 * rcpss (1/x) or rsqrtss (1/sqrt(x)) of a single's bits. Processors differ
 * in the bits of these estimates and promise a relative error of at most
 * 1.5 * 2^-12; this rounds the exact result to 12 significant bits, about
 * what they return. Denormals count as zero, both ways, whatever MXCSR says.
 */
function fpEstimate(b, sqrt) {
  if (isNaNBits(b, 4)) return b | QUIET[4];
  const sign = b & 0x80000000n;
  if ((b & 0x7f800000n) === 0n) return sign | 0x7f800000n;
  if (sqrt && sign) return DEFAULT_NAN[4];
  const x = bitsToF32(b), r = (f32ToBits(1 / (sqrt ? Math.sqrt(x) : x)) + 0x800n) & ~0xfffn;
  return (r & 0x7f800000n) === 0n ? sign : r;
}

const FP_OPS = {
  0x58: (x, y) => x + y,
  0x59: (x, y) => x * y,
  0x5c: (x, y) => x - y,
  0x5e: (x, y) => x / y,
};

/**
 * MXCSR's rounding control, flush-to-zero and denormals-are-zero, or null in
 * the default state, where JavaScript's own arithmetic is exact.
 */
export function fpMode(cpu) {
  const mx = cpu.mxcsr;
  if (!(mx & 0xe040)) return null;
  return { rc: (mx >> 13) & 3, ftz: (mx & 0x8000) !== 0, daz: (mx & 0x40) !== 0 };
}

/** With denormals-are-zero, a denormal input reads as zero of the same sign. */
function daz(b, w, mode) {
  if (!mode?.daz) return b;
  const expMask = w === 8 ? 0x7ff0000000000000n : 0x7f800000n;
  return (b & expMask) === 0n ? b & (w === 8 ? 0x8000000000000000n : 0x80000000n) : b;
}

const IEEE_OPS = {
  0x58: (a, b, w, m) => ieee.add(a, b, w, m.rc, m),
  0x5c: (a, b, w, m) => ieee.add(a, b, w, m.rc, { ...m, sub: true }),
  0x59: (a, b, w, m) => ieee.mul(a, b, w, m.rc, m),
  0x5e: (a, b, w, m) => ieee.div(a, b, w, m.rc, m),
  0x51: (a, b, w, m) => (b >> BigInt(w * 8 - 1) && ieee.unpack(b, w, m.daz).m ? null : ieee.sqrt(b, w, m.rc, m)),
};

/** An arithmetic lane result under a non-default MXCSR, or null to use the ordinary path. */
function fpExact(op, a, b, w, mode) {
  if (!mode || !ieee.isFinite(b, w) || (op !== 0x51 && !ieee.isFinite(a, w))) return null;
  return IEEE_OPS[op](a, b, w, mode);
}

/** add (0x58), sub (0x5c) or mul (0x59) of lane bit patterns, under MXCSR's `mode` (fpMode). */
export function laneArith(op, a, b, w, mode) {
  return fpExact(op, a, b, w, mode) ?? fpBinary(daz(a, w, mode), daz(b, w, mode), w, FP_OPS[op]);
}

/**
 * Lane `b` rounded to an integral value (roundps and the like): rounding
 * control `imm` & 3, or MXCSR's when `imm` & 4.
 */
export function roundLane(b, w, imm, mxcsr) {
  if (isNaNBits(b, w)) return b | QUIET[w];
  const mode = fpMode({ mxcsr });
  const x = toF(daz(b, w, mode), w);
  const rc = imm & 4 ? (mxcsr >> 13) & 3 : imm & 3;
  return fromF([roundEven, Math.floor, Math.ceil, Math.trunc][rc](x), w);
}

function fpMinMax(a, b, w, max) {
  // x86: if either is NaN, or both are zero, the second operand is returned.
  if (isNaNBits(a, w) || isNaNBits(b, w)) return b;
  const x = toF(a, w), y = toF(b, w);
  return (max ? x > y : x < y) ? a : b;
}

// A 64-bit integer to float32 with one rounding. Number() then fround() would
// round twice for values above 2^53, so keep 26 significant bits plus a sticky bit first.
function intToF32(v) {
  const neg = v < 0n;
  let m = neg ? -v : v;
  const bits = m.toString(2).length;
  if (bits > 53) {
    const sh = BigInt(bits - 26);
    m = ((m >> sh) | ((m & ((1n << sh) - 1n)) ? 1n : 0n)) << sh;
  }
  return Math.fround(neg ? -Number(m) : Number(m));
}

function roundEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** Convert a float to an integer of `bits`, x86 style: out of range or NaN gives the indefinite value. */
function fToInt(x, bits, truncate, mxcsr) {
  const indefinite = 1n << BigInt(bits - 1);
  if (Number.isNaN(x)) return indefinite;
  let r;
  if (truncate) r = Math.trunc(x);
  else switch ((mxcsr >> 13) & 3) {
    case 0: r = roundEven(x); break;
    case 1: r = Math.floor(x); break;
    case 2: r = Math.ceil(x); break;
    default: r = Math.trunc(x);
  }
  if (!Number.isFinite(r)) return indefinite;
  const v = BigInt(r);
  if (v < -indefinite || v >= indefinite) return indefinite;
  return u(v, bits);
}

function cmpPredicate(x, y, p) {
  const unord = Number.isNaN(x) || Number.isNaN(y);
  switch (p & 7) {
    case 0: return !unord && x === y;
    case 1: return !unord && x < y;
    case 2: return !unord && x <= y;
    case 3: return unord;
    case 4: return unord || x !== y;
    case 5: return unord || !(x < y);
    case 6: return unord || !(x <= y);
    case 7: return !unord;
  }
}

/**
 * @param {import('./cpu.js').CPU} cpu
 * @returns {boolean} whether the instruction was handled
 */
export function execSSE(cpu, insn) {
  const op = insn.opcode;
  const pfx = insn.mandatory;
  const reg = insn.reg;

  if (pfx === 0x66 && PACKED_INT[op]) {
    const [w, fn] = PACKED_INT[op];
    const b = lanes(cpu.readXmmRM(insn), w);
    if (insn.mod !== 3) cpu.alignCheck(insn);
    const a = lanes(xmmBytes(cpu, reg), w);
    store(cpu, reg, a.map((x, i) => fn(x, b[i])), w);
    return true;
  }

  switch (op) {
    case 0x54: case 0x55: case 0x56: case 0x57: { // andps/pd, andnps/pd, orps/pd, xorps/pd
      if (pfx !== 0 && pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const fn = PACKED_INT[{ 0x54: 0xdb, 0x55: 0xdf, 0x56: 0xeb, 0x57: 0xef }[op]][1];
      const b = lanes(cpu.readXmmRM(insn), 8), a = lanes(xmmBytes(cpu, reg), 8);
      store(cpu, reg, a.map((x, i) => fn(x, b[i])), 8);
      return true;
    }
      case 0x10: case 0x11: { // movups/movupd/movss/movsd
        if (pfx === 0xf3 || pfx === 0xf2) {
          const n = pfx === 0xf3 ? 4 : 8;
          if (op === 0x10) {
            const src = cpu.readXmmRM(insn, n);
            const d = insn.reg * 16;
            if (insn.mod === 3) cpu.xmm.set(src.subarray(0, n), d);
            else { cpu.xmm.fill(0, d, d + 16); cpu.xmm.set(src.subarray(0, n), d); }
          } else {
            const s = cpu.xmm.slice(insn.reg * 16, insn.reg * 16 + 16);
            if (insn.mod === 3) cpu.xmm.set(s.subarray(0, n), insn.rm * 16);
            else cpu.writeXmmM(insn, s, n);
          }
          return true;
        }
        if (op === 0x10) cpu.xmm.set(cpu.readXmmRM(insn), insn.reg * 16);
        else cpu.writeXmmM(insn, cpu.xmm.slice(insn.reg * 16, insn.reg * 16 + 16));
        return true;
      }
      case 0x12: case 0x13: case 0x16: case 0x17: { // movlps/movlpd/movhps/movhpd (memory forms)
        if (pfx === 0xf2 && op === 0x12) { // movddup (SSE3)
          const v = lanes(cpu.readXmmRM(insn, 8), 8)[0];
          store(cpu, reg, [v, v], 8);
          return true;
        }
        if (pfx === 0xf3 && (op === 0x12 || op === 0x16)) { // movsldup, movshdup (SSE3)
          if (insn.mod !== 3) cpu.alignCheck(insn);
          const v = lanes(cpu.readXmmRM(insn), 4), k = op === 0x16 ? 1 : 0;
          store(cpu, reg, [v[k], v[k], v[2 + k], v[2 + k]], 4);
          return true;
        }
        if (pfx === 0xf2 || pfx === 0xf3 || (insn.mod === 3 && (op & 1))) return false;
        const hi = op >= 0x16 ? 8 : 0;
        if (op & 1) { // store 8 bytes
          const s = cpu.xmm.slice(insn.reg * 16 + hi, insn.reg * 16 + hi + 8);
          cpu.writeXmmM(insn, s, 8);
        } else if (insn.mod === 3) { // movhlps / movlhps
          const s = cpu.xmm.slice(insn.rm * 16, insn.rm * 16 + 16);
          if (op === 0x12) cpu.xmm.set(s.subarray(8, 16), insn.reg * 16);
          else cpu.xmm.set(s.subarray(0, 8), insn.reg * 16 + 8);
        } else {
          const s = cpu.readXmmRM(insn, 8);
          cpu.xmm.set(s.subarray(0, 8), insn.reg * 16 + hi);
        }
        return true;
      }
      case 0x28: case 0x29: { // movaps/movapd
        if (pfx === 0xf2 || pfx === 0xf3) return false;
        cpu.alignCheck(insn);
        if (op === 0x28) cpu.xmm.set(cpu.readXmmRM(insn), insn.reg * 16);
        else cpu.writeXmmM(insn, cpu.xmm.slice(insn.reg * 16, insn.reg * 16 + 16));
        return true;
      }
      case 0x6e: { // movd/movq xmm, r/m
        if (pfx !== 0x66) return false;
        const v = cpu.readRM(insn, insn.rexW ? 8 : 4);
        const d = insn.reg * 2;
        cpu.xmm64[d] = v; cpu.xmm64[d + 1] = 0n;
        return true;
      }
      case 0x7e: {
        if (pfx === 0x66) { // movd/movq r/m, xmm
          const v = cpu.xmm64[insn.reg * 2];
          cpu.writeRM(insn, insn.rexW ? 8 : 4, insn.rexW ? v : v & 0xffffffffn);
          return true;
        }
        if (pfx === 0xf3) { // movq xmm, xmm/m64
          const s = cpu.readXmmRM(insn, 8);
          const d = insn.reg * 16;
          cpu.xmm.set(s.subarray(0, 8), d); cpu.xmm.fill(0, d + 8, d + 16);
          return true;
        }
        return false;
      }
      case 0xd6: { // movq xmm/m64, xmm
        if (pfx !== 0x66) return false;
        const s = cpu.xmm.slice(insn.reg * 16, insn.reg * 16 + 16);
        if (insn.mod === 3) { cpu.xmm.set(s.subarray(0, 8), insn.rm * 16); cpu.xmm.fill(0, insn.rm * 16 + 8, insn.rm * 16 + 16); }
        else cpu.writeXmmM(insn, s, 8);
        return true;
      }
      case 0x6f: case 0x7f: { // movdqa / movdqu
        if (pfx !== 0x66 && pfx !== 0xf3) return false;
        if (pfx === 0x66) cpu.alignCheck(insn);
        if (op === 0x6f) cpu.xmm.set(cpu.readXmmRM(insn), insn.reg * 16);
        else cpu.writeXmmM(insn, cpu.xmm.slice(insn.reg * 16, insn.reg * 16 + 16));
        return true;
      }
      case 0x60: case 0x61: case 0x62: case 0x6c: case 0x68: case 0x69: case 0x6a: case 0x6d: { // punpckl/h
        if (pfx !== 0x66) return false;
        if (insn.mod !== 3) cpu.alignCheck(insn);
        const s = cpu.readXmmRM(insn).slice();
        const d = cpu.xmm.slice(insn.reg * 16, insn.reg * 16 + 16);
        const w = { 0x60: 1, 0x61: 2, 0x62: 4, 0x6c: 8, 0x68: 1, 0x69: 2, 0x6a: 4, 0x6d: 8 }[op];
        const base = op >= 0x68 && op !== 0x6c ? 8 : 0;
        const out = new Uint8Array(16);
        for (let i = 0, o = 0; o < 16; i += w) {
          out.set(d.subarray(base + i, base + i + w), o); o += w;
          out.set(s.subarray(base + i, base + i + w), o); o += w;
        }
        cpu.xmm.set(out, insn.reg * 16);
        return true;
      }
      case 0x73: { // psrlq/psrldq/psllq/pslldq imm
        if (pfx !== 0x66 || insn.mod !== 3) return false;
        const n = Number(insn.imm & 0xffn);
        const d = insn.rm * 16;
        const r = insn.reg & 7;
        if (r === 3 || r === 7) {
          const v = cpu.xmm.slice(d, d + 16);
          cpu.xmm.fill(0, d, d + 16);
          if (n < 16) {
            if (r === 3) cpu.xmm.set(v.subarray(n), d);
            else cpu.xmm.set(v.subarray(0, 16 - n), d + n);
          }
          return true;
        }
        if (r === 2 || r === 6) {
          for (let i = 0; i < 2; i++) {
            const v = cpu.xmm64[insn.rm * 2 + i];
            cpu.xmm64[insn.rm * 2 + i] = n > 63 ? 0n : r === 2 ? v >> BigInt(n) : (v << BigInt(n)) & M64;
          }
          return true;
        }
        return false;
      }
      case 0xd7: { // pmovmskb
        if (pfx !== 0x66 || insn.mod !== 3) return false;
        let m = 0;
        for (let i = 0; i < 16; i++) if (cpu.xmm[insn.rm * 16 + i] & 0x80) m |= 1 << i;
        cpu.setReg(insn.reg, 4, BigInt(m), insn);
        return true;
      }
    case 0xd0: case 0x7c: case 0x7d: { // addsubpd/ps, haddpd/ps, hsubpd/ps (SSE3)
      if (pfx !== 0x66 && pfx !== 0xf2) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const w = pfx === 0x66 ? 8 : 4, mode = fpMode(cpu);
      const b = lanes(cpu.readXmmRM(insn), w), a = lanes(xmmBytes(cpu, reg), w);
      const sub = (x, y) => laneArith(0x5c, x, y, w, mode), add = (x, y) => laneArith(0x58, x, y, w, mode);
      if (op === 0xd0) store(cpu, reg, a.map((x, i) => (i & 1 ? add : sub)(x, b[i])), w);
      else {
        const f = op === 0x7c ? add : sub, out = [];
        for (const v of [a, b]) for (let i = 0; i < v.length; i += 2) out.push(f(v[i], v[i + 1]));
        store(cpu, reg, out, w);
      }
      return true;
    }
    case 0xf0: { // lddqu (SSE3): an unaligned load
      if (pfx !== 0xf2 || insn.mod === 3) return false;
      cpu.xmm.set(cpu.readXmmRM(insn), reg * 16);
      return true;
    }
    case 0x14: case 0x15: { // unpcklps/pd, unpckhps/pd
      if (pfx !== 0 && pfx !== 0x66) return false;
      const w = pfx === 0x66 ? 8 : 4;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const b = lanes(cpu.readXmmRM(insn), w), a = lanes(xmmBytes(cpu, reg), w);
      const half = op === 0x15 ? a.length / 2 : 0;
      const out = [];
      for (let i = 0; i < a.length / 2; i++) out.push(a[half + i], b[half + i]);
      store(cpu, reg, out, w);
      return true;
    }
    case 0x2a: { // cvtsi2ss / cvtsi2sd
      if (pfx !== 0xf2 && pfx !== 0xf3) return false;
      const v = s(cpu.readRM(insn, insn.rexW ? 8 : 4), insn.rexW ? 64 : 32);
      const w = pfx === 0xf2 ? 8 : 4;
      const mode = fpMode(cpu);
      // Number(v) rounds to nearest-even, as cvtsi2sd does by default.
      const bits = mode ? ieee.fromInt(v, w, mode.rc) : fromF(w === 8 ? Number(v) : intToF32(v), w);
      store(cpu, reg, [bits, ...lanes(xmmBytes(cpu, reg), w).slice(1)], w);
      return true;
    }
    case 0x2c: case 0x2d: { // cvtt / cvt ss|sd -> si
      if (pfx !== 0xf2 && pfx !== 0xf3) return false;
      const w = pfx === 0xf2 ? 8 : 4;
      const src = lanes(cpu.readXmmRM(insn, w), w)[0];
      const bits = insn.rexW ? 64 : 32;
      cpu.setReg(reg, bits / 8, fToInt(toF(src, w), bits, op === 0x2c, cpu.mxcsr), insn);
      return true;
    }
    case 0x2e: case 0x2f: { // ucomis / comis
      if (pfx !== 0 && pfx !== 0x66) return false;
      const w = pfx === 0x66 ? 8 : 4;
      const x = toF(lanes(xmmBytes(cpu, reg), w)[0], w);
      const y = toF(lanes(cpu.readXmmRM(insn, w), w)[0], w);
      let f = cpu.flags & ~(0x1 | 0x4 | 0x10 | 0x40 | 0x80 | 0x800);
      if (Number.isNaN(x) || Number.isNaN(y)) f |= 0x1 | 0x4 | 0x40;
      else if (x < y) f |= 0x1;
      else if (x === y) f |= 0x40;
      cpu.flags = f;
      return true;
    }
    case 0x50: { // movmskps / movmskpd
      if ((pfx !== 0 && pfx !== 0x66) || insn.mod !== 3) return false;
      const w = pfx === 0x66 ? 8 : 4;
      const v = lanes(xmmBytes(cpu, insn.rm), w);
      let m = 0;
      v.forEach((x, i) => { if (x >> BigInt(w * 8 - 1)) m |= 1 << i; });
      cpu.setReg(reg, 4, BigInt(m), insn);
      return true;
    }
    case 0x52: case 0x53: { // rsqrtps, rsqrtss, rcpps, rcpss
      const b = lanes(cpu.readXmmRM(insn, pfx === 0xf3 ? 4 : 16), 4);
      if (pfx !== 0xf3 && insn.mod !== 3) cpu.alignCheck(insn);
      const a = lanes(xmmBytes(cpu, reg), 4);
      for (let i = 0; i < (pfx === 0xf3 ? 1 : 4); i++) a[i] = fpEstimate(b[i], op === 0x52);
      store(cpu, reg, a, 4);
      return true;
    }
    case 0x51: case 0x58: case 0x59: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
      const scalar = pfx === 0xf2 || pfx === 0xf3;
      const w = pfx === 0xf2 || pfx === 0x66 ? 8 : 4;
      const b = lanes(cpu.readXmmRM(insn, scalar ? w : 16), w);
      if (!scalar && insn.mod !== 3) cpu.alignCheck(insn);
      const a = lanes(xmmBytes(cpu, reg), w);
      const n = scalar ? 1 : a.length;
      const mode = fpMode(cpu);
      for (let i = 0; i < n; i++) {
        const exact = op === 0x5d || op === 0x5f ? null : fpExact(op, a[i], b[i], w, mode);
        if (exact !== null) { a[i] = exact; continue; }
        if (mode?.daz) { a[i] = daz(a[i], w, mode); b[i] = daz(b[i], w, mode); }
        if (op === 0x51) {
          const x = toF(b[i], w);
          a[i] = isNaNBits(b[i], w) ? b[i] | QUIET[w] : x < 0 ? DEFAULT_NAN[w] : fromF(Math.sqrt(x), w);
        } else if (op === 0x5d || op === 0x5f) a[i] = fpMinMax(a[i], b[i], w, op === 0x5f);
        else a[i] = fpBinary(a[i], b[i], w, FP_OPS[op]);
      }
      store(cpu, reg, a, w);
      return true;
    }
    case 0x5a: { // cvtps2pd, cvtpd2ps, cvtss2sd, cvtsd2ss
      if (pfx === 0xf3 || pfx === 0xf2) {
        const from = pfx === 0xf3 ? 4 : 8, to = pfx === 0xf3 ? 8 : 4;
        const b = lanes(cpu.readXmmRM(insn, from), from)[0];
        const mode = fpMode(cpu);
        const r = isNaNBits(b, from) ? (from === 4 ? ((b & 0x80000000n) << 32n) | 0x7ff8000000000000n | ((b & 0x3fffffn) << 29n) : ((b >> 32n) & 0x80000000n) | 0x7fc00000n | ((b >> 29n) & 0x3fffffn))
          : mode && from === 8 && ieee.isFinite(b, 8) ? ieee.narrow(b, mode.rc, mode)
          : fromF(toF(daz(b, from, mode), from), to);
        const a = lanes(xmmBytes(cpu, reg), to);
        a[0] = r;
        store(cpu, reg, a, to);
        return true;
      }
      const b = cpu.readXmmRM(insn, pfx === 0x66 ? 16 : 8);
      if (pfx === 0x66) { // pd -> ps, upper half zeroed
        const mode = fpMode(cpu);
        const v = lanes(b, 8).map((x) => (mode && ieee.isFinite(x, 8) ? ieee.narrow(x, mode.rc, mode) : fromF(toF(x, 8), 4)));
        store(cpu, reg, [v[0], v[1], 0n, 0n], 4);
      } else {
        const v = lanes(b, 4).slice(0, 2).map((x) => fromF(toF(x, 4), 8));
        store(cpu, reg, v, 8);
      }
      return true;
    }
    case 0x5b: { // cvtdq2ps (none), cvtps2dq (66), cvttps2dq (F3)
      if (pfx === 0xf2) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const b = lanes(cpu.readXmmRM(insn), 4);
      const mode = fpMode(cpu);
      store(cpu, reg, b.map((x) => (pfx === 0 ? (mode ? ieee.fromInt(s(x, 32), 4, mode.rc) : fromF(Math.fround(Number(s(x, 32))), 4)) : fToInt(toF(daz(x, 4, mode), 4), 32, pfx === 0xf3, cpu.mxcsr))), 4);
      return true;
    }
    case 0xe6: { // cvttpd2dq (66), cvtdq2pd (F3), cvtpd2dq (F2)
      if (pfx === 0xf3) {
        const b = lanes(cpu.readXmmRM(insn, 8), 4).slice(0, 2);
        store(cpu, reg, b.map((x) => fromF(Number(s(x, 32)), 8)), 8);
        return true;
      }
      if (pfx !== 0x66 && pfx !== 0xf2) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const b = lanes(cpu.readXmmRM(insn), 8);
      store(cpu, reg, [...b.map((x) => fToInt(toF(x, 8), 32, pfx === 0x66, cpu.mxcsr)), 0n, 0n], 4);
      return true;
    }
    case 0xc2: { // cmpps/pd/ss/sd
      const scalar = pfx === 0xf2 || pfx === 0xf3;
      const w = pfx === 0xf2 || pfx === 0x66 ? 8 : 4;
      const b = lanes(cpu.readXmmRM(insn, scalar ? w : 16), w);
      if (!scalar && insn.mod !== 3) cpu.alignCheck(insn);
      const a = lanes(xmmBytes(cpu, reg), w);
      const ones = w === 8 ? M64 : 0xffffffffn;
      const p = Number(insn.imm & 7n);
      for (let i = 0; i < (scalar ? 1 : a.length); i++) a[i] = cmpPredicate(toF(a[i], w), toF(b[i], w), p) ? ones : 0n;
      store(cpu, reg, a, w);
      return true;
    }
    case 0xc6: { // shufps / shufpd
      if (pfx !== 0 && pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const imm = Number(insn.imm & 0xffn);
      const w = pfx === 0x66 ? 8 : 4;
      const b = lanes(cpu.readXmmRM(insn), w), a = lanes(xmmBytes(cpu, reg), w);
      if (w === 8) store(cpu, reg, [a[imm & 1], b[(imm >> 1) & 1]], 8);
      else store(cpu, reg, [a[imm & 3], a[(imm >> 2) & 3], b[(imm >> 4) & 3], b[(imm >> 6) & 3]], 4);
      return true;
    }
    case 0x70: { // pshufd (66), pshufhw (F3), pshuflw (F2)
      if (pfx === 0) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const imm = Number(insn.imm & 0xffn);
      if (pfx === 0x66) {
        const b = lanes(cpu.readXmmRM(insn), 4);
        store(cpu, reg, [0, 1, 2, 3].map((i) => b[(imm >> (2 * i)) & 3]), 4);
      } else {
        const b = lanes(cpu.readXmmRM(insn), 2);
        const base = pfx === 0xf3 ? 4 : 0;
        const out = b.slice();
        for (let i = 0; i < 4; i++) out[base + i] = b[base + ((imm >> (2 * i)) & 3)];
        store(cpu, reg, out, 2);
      }
      return true;
    }
    case 0x71: case 0x72: { // psrlw/psraw/psllw, psrld/psrad/pslld by imm
      if (pfx !== 0x66 || insn.mod !== 3) return false;
      return shiftLanes(cpu, insn.rm, op === 0x71 ? 2 : 4, insn.reg & 7, Number(insn.imm & 0xffn));
    }
    case 0xd1: case 0xd2: case 0xd3: case 0xe1: case 0xe2: case 0xf1: case 0xf2: case 0xf3: { // shifts by xmm
      if (pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const cnt = lanes(cpu.readXmmRM(insn), 8)[0];
      const w = [2, 4, 8][(op & 0xf) - 1];
      const kind = op < 0xe0 ? 2 : op < 0xf0 ? 4 : 6;
      return shiftLanes(cpu, reg, w, kind, cnt > 255n ? 255 : Number(cnt));
    }
    case 0x63: case 0x67: case 0x6b: { // packsswb, packuswb, packssdw
      if (pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const w = op === 0x6b ? 4 : 2;
      const src = [...lanes(xmmBytes(cpu, reg), w), ...lanes(cpu.readXmmRM(insn), w)].map((x) => s(x, w * 8));
      const lo = op === 0x67 ? 0n : w === 2 ? -128n : -32768n;
      const hi = op === 0x67 ? 255n : w === 2 ? 127n : 32767n;
      store(cpu, reg, src.map((x) => u(sat(x, lo, hi), w * 4)), w / 2);
      return true;
    }
    case 0xf4: { // pmuludq
      if (pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const b = lanes(cpu.readXmmRM(insn), 8), a = lanes(xmmBytes(cpu, reg), 8);
      store(cpu, reg, a.map((x, i) => (x & 0xffffffffn) * (b[i] & 0xffffffffn)), 8);
      return true;
    }
    case 0xf5: { // pmaddwd
      if (pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const b = lanes(cpu.readXmmRM(insn), 2).map((x) => s(x, 16)), a = lanes(xmmBytes(cpu, reg), 2).map((x) => s(x, 16));
      const out = [];
      for (let i = 0; i < 8; i += 2) out.push(u(a[i] * b[i] + a[i + 1] * b[i + 1], 32));
      store(cpu, reg, out, 4);
      return true;
    }
    case 0xf6: { // psadbw
      if (pfx !== 0x66) return false;
      if (insn.mod !== 3) cpu.alignCheck(insn);
      const b = cpu.readXmmRM(insn).slice(), a = xmmBytes(cpu, reg);
      const out = [0n, 0n];
      for (let i = 0; i < 16; i++) out[i >> 3] += BigInt(Math.abs(a[i] - b[i]));
      store(cpu, reg, out, 8);
      return true;
    }
    case 0xc4: { // pinsrw
      if (pfx !== 0x66) return false;
      const v = insn.mod === 3 ? cpu.getReg(insn.rm, 2, insn) : cpu.mem.read(cpu.ea(insn), 2);
      const a = lanes(xmmBytes(cpu, reg), 2);
      a[Number(insn.imm & 7n)] = v & 0xffffn;
      store(cpu, reg, a, 2);
      return true;
    }
    case 0xc5: { // pextrw
      if (pfx !== 0x66 || insn.mod !== 3) return false;
      cpu.setReg(reg, 4, lanes(xmmBytes(cpu, insn.rm), 2)[Number(insn.imm & 7n)], insn);
      return true;
    }
    case 0x2b: case 0xe7: { // movntps/pd, movntdq
      if (insn.mod === 3 || (op === 0xe7 && pfx !== 0x66) || (op === 0x2b && pfx !== 0 && pfx !== 0x66)) return false;
      cpu.alignCheck(insn);
      cpu.writeXmmM(insn, xmmBytes(cpu, reg));
      return true;
    }
    case 0xc3: { // movnti
      if (insn.mod === 3 || pfx) return false;
      cpu.writeRM(insn, insn.opsz, cpu.getReg(reg, insn.opsz, insn));
      return true;
    }
  }
  return false;
}

function shiftLanes(cpu, reg, w, kind, n) {
  // kind: 2 logical right, 4 arithmetic right, 6 left
  const bits = w * 8;
  const a = lanes(xmmBytes(cpu, reg), w);
  const out = a.map((x) => {
    if (kind === 4) return u(s(x, bits) >> BigInt(Math.min(n, bits - 1)), bits);
    if (n >= bits) return 0n;
    return kind === 2 ? x >> BigInt(n) : u(x << BigInt(n), bits);
  });
  store(cpu, reg, out, w);
  return true;
}
