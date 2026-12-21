// SSSE3, SSE4.1 and SSE4.2 for the reference interpreter: with SSE3
// (sse.js), POPCNT and CMPXCHG16B, what x86-64-v2 adds to the baseline
// (step 6.7). Only the 66-prefixed xmm forms: the MMX forms of SSSE3 are
// not implemented, as nothing compiled for x86-64 uses MMX.
//
// `execSSE4(cpu, insn)` handles maps 0F 38 and 0F 3A and returns whether it
// did. Lanes are typed-array views of operand copies; the host is little
// endian, as the CPU's own xmm64 view already assumes.

import { lanes, store, fpMode, laneArith, roundLane } from './sse.js';
import { CF, PF, AF, ZF, SF, OF } from './cpu.js';
import { MAP_0F38 } from './decode.js';

const I8 = Int8Array, U8 = Uint8Array, I16 = Int16Array, U16 = Uint16Array, I32 = Int32Array, U32 = Uint32Array;
const view = (b, T) => new T(b.buffer, b.byteOffset, b.byteLength / T.BYTES_PER_ELEMENT);
const satS16 = (v) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

/** A copy of the xmm/m operand: `n` bytes, checked for 16-byte alignment when it is a whole m128 that must be aligned. */
function operand(cpu, insn, n = 16, aligned = true) {
  if (aligned && n === 16 && insn.mod !== 3) cpu.alignCheck(insn);
  return cpu.readXmmRM(insn, n).slice();
}
const xmm = (cpu, n) => cpu.xmm.slice(n * 16, n * 16 + 16);
const put = (cpu, n, bytes) => cpu.xmm.set(bytes, n * 16);

/** a op b lane by lane, in views of type T; returns the bytes. */
function zip(a, b, T, fn) {
  const x = view(a, T), y = view(b, T), out = new U8(16), o = view(out, T);
  for (let i = 0; i < x.length; i++) o[i] = fn(x[i], y[i]);
  return out;
}

/** Horizontal: pairs of a, then pairs of b. */
function pairs(a, b, T, fn) {
  const out = new U8(16), o = view(out, T);
  let k = 0;
  for (const v of [view(a, T), view(b, T)]) for (let i = 0; i < v.length; i += 2) o[k++] = fn(v[i], v[i + 1]);
  return out;
}

// 66 0F 38 xx with an xmm/m128 source and the same lane type in and out: [type, fn(a, b)].
const LANEWISE = {
  0x08: [I8, (a, b) => (b < 0 ? -a : b ? a : 0)],    // psignb
  0x09: [I16, (a, b) => (b < 0 ? -a : b ? a : 0)],   // psignw
  0x0a: [I32, (a, b) => (b < 0 ? -a : b ? a : 0)],   // psignd
  0x0b: [I16, (a, b) => ((a * b) >> 14) + 1 >> 1],   // pmulhrsw
  0x1c: [I8, (a, b) => Math.abs(b)],                 // pabsb (into an unsigned lane: -128 gives 128)
  0x1d: [I16, (a, b) => Math.abs(b)],                // pabsw
  0x1e: [I32, (a, b) => Math.abs(b)],                // pabsd
  0x38: [I8, Math.min], 0x39: [I32, Math.min], 0x3a: [U16, Math.min], 0x3b: [U32, Math.min], // pmins/pminu
  0x3c: [I8, Math.max], 0x3d: [I32, Math.max], 0x3e: [U16, Math.max], 0x3f: [U32, Math.max], // pmaxs/pmaxu
  0x40: [I32, (a, b) => Math.imul(a, b)],            // pmulld
};

// pmovsx/pmovzx: 66 0F 38 2x (sign) and 3x (zero) for x = 0..5: [from, to] lane types.
const EXTEND = [[1, 2], [1, 4], [1, 8], [2, 4], [2, 8], [4, 8]];

export function execSSE4(cpu, insn) {
  if (insn.mandatory === 0xf2 && insn.map === MAP_0F38 && (insn.opcode & 0xfe) === 0xf0) return crc32(cpu, insn);
  if (insn.mandatory !== 0x66) return false;
  return insn.map === MAP_0F38 ? map38(cpu, insn) : map3a(cpu, insn);
}

function map38(cpu, insn) {
  const op = insn.opcode, reg = insn.reg;
  const lw = LANEWISE[op];
  if (lw) {
    const b = operand(cpu, insn), a = xmm(cpu, reg);
    put(cpu, reg, zip(a, b, lw[0], lw[1]));
    return true;
  }
  if ((op & 0xe8) === 0x20 && (op & 7) < 6) { // pmovsx (2x), pmovzx (3x)
    const [from, to] = EXTEND[op & 7], n = 16 / to;
    const src = operand(cpu, insn, n * from, false);
    const signed = op < 0x30;
    const v = lanes(src, from).slice(0, n).map((x) => (signed ? BigInt.asUintN(to * 8, BigInt.asIntN(from * 8, x)) : x));
    store(cpu, reg, v, to);
    return true;
  }
  switch (op) {
    case 0x00: { // pshufb
      const b = operand(cpu, insn), a = xmm(cpu, reg);
      put(cpu, reg, b.map((i) => (i & 0x80 ? 0 : a[i & 15])));
      return true;
    }
    case 0x01: case 0x02: case 0x03: case 0x05: case 0x06: case 0x07: { // phaddw/d/sw, phsubw/d/sw
      const b = operand(cpu, insn), a = xmm(cpu, reg);
      const sub = op >= 5, k = op & 3;
      const fn = (x, y) => { const v = sub ? x - y : x + y; return k === 3 ? satS16(v) : v; };
      put(cpu, reg, pairs(a, b, k === 2 ? I32 : I16, fn));
      return true;
    }
    case 0x04: { // pmaddubsw: unsigned bytes of the destination times signed bytes of the source
      const b = view(operand(cpu, insn), I8), a = xmm(cpu, reg), out = new U8(16), o = view(out, I16);
      for (let i = 0; i < 8; i++) o[i] = satS16(a[2 * i] * b[2 * i] + a[2 * i + 1] * b[2 * i + 1]);
      put(cpu, reg, out);
      return true;
    }
    case 0x10: case 0x14: case 0x15: { // pblendvb, blendvps, blendvpd: by the sign bits of xmm0
      const w = op === 0x10 ? 1 : op === 0x14 ? 4 : 8;
      const b = operand(cpu, insn), a = xmm(cpu, reg), m = xmm(cpu, 0);
      for (let i = 0; i < 16; i += w) if (m[i + w - 1] & 0x80) a.set(b.subarray(i, i + w), i);
      put(cpu, reg, a);
      return true;
    }
    case 0x17: { // ptest
      const b = lanes(operand(cpu, insn), 8), a = lanes(xmm(cpu, reg), 8);
      const zf = (a[0] & b[0]) === 0n && (a[1] & b[1]) === 0n, cf = (~a[0] & b[0]) === 0n && (~a[1] & b[1]) === 0n;
      cpu.flags = (cpu.flags & ~(CF | PF | AF | ZF | SF | OF)) | (zf ? ZF : 0) | (cf ? CF : 0);
      return true;
    }
    case 0x28: { // pmuldq
      const b = lanes(operand(cpu, insn), 8), a = lanes(xmm(cpu, reg), 8);
      store(cpu, reg, a.map((x, i) => BigInt.asUintN(64, BigInt.asIntN(32, x) * BigInt.asIntN(32, b[i]))), 8);
      return true;
    }
    case 0x29: case 0x37: { // pcmpeqq, pcmpgtq
      const b = lanes(operand(cpu, insn), 8), a = lanes(xmm(cpu, reg), 8);
      const t = (x, y) => (op === 0x29 ? x === y : BigInt.asIntN(64, x) > BigInt.asIntN(64, y));
      store(cpu, reg, a.map((x, i) => (t(x, b[i]) ? 0xffffffffffffffffn : 0n)), 8);
      return true;
    }
    case 0x2a: { // movntdqa
      if (insn.mod === 3) return false;
      put(cpu, reg, operand(cpu, insn));
      return true;
    }
    case 0x2b: { // packusdw
      const b = operand(cpu, insn), a = xmm(cpu, reg), out = new U8(16), o = view(out, U16);
      [...view(a, I32), ...view(b, I32)].forEach((v, i) => { o[i] = v < 0 ? 0 : v > 0xffff ? 0xffff : v; });
      put(cpu, reg, out);
      return true;
    }
    case 0x41: { // phminposuw
      const v = view(operand(cpu, insn), U16);
      let k = 0;
      for (let i = 1; i < 8; i++) if (v[i] < v[k]) k = i;
      store(cpu, reg, [BigInt(v[k] | (k << 16)), 0n], 8);
      return true;
    }
  }
  return false;
}

function map3a(cpu, insn) {
  const op = insn.opcode, reg = insn.reg, imm = Number(insn.imm & 0xffn);
  switch (op) {
    case 0x08: case 0x09: case 0x0a: case 0x0b: { // roundps, roundpd, roundss, roundsd
      const w = op & 1 ? 8 : 4, scalar = op >= 0x0a;
      const b = lanes(operand(cpu, insn, scalar ? w : 16), w);
      const a = scalar ? lanes(xmm(cpu, reg), w) : b;
      for (let i = 0; i < (scalar ? 1 : a.length); i++) a[i] = roundLane(b[i], w, imm, cpu.mxcsr);
      store(cpu, reg, a, w);
      return true;
    }
    case 0x0c: case 0x0d: case 0x0e: { // blendps, blendpd, pblendw
      const w = op === 0x0c ? 4 : op === 0x0d ? 8 : 2;
      const b = operand(cpu, insn), a = xmm(cpu, reg);
      for (let i = 0; i < 16 / w; i++) if (imm & (1 << i)) a.set(b.subarray(i * w, i * w + w), i * w);
      put(cpu, reg, a);
      return true;
    }
    case 0x0f: { // palignr: the destination above the source, shifted right by imm bytes
      const both = new U8(48);
      both.set(operand(cpu, insn));
      both.set(xmm(cpu, reg), 16);
      put(cpu, reg, both.subarray(Math.min(imm, 32), Math.min(imm, 32) + 16));
      return true;
    }
    case 0x14: case 0x15: case 0x16: case 0x17: { // pextrb, pextrw, pextrd/q, extractps
      const w = op === 0x14 ? 1 : op === 0x15 ? 2 : op === 0x16 && insn.rexW ? 8 : 4;
      const v = lanes(xmm(cpu, reg), w)[imm & (16 / w - 1)];
      if (insn.mod === 3) cpu.setReg(insn.rm, w === 8 ? 8 : 4, v, insn); // a register gets it zero-extended
      else cpu.mem.write(cpu.ea(insn), w, v);
      return true;
    }
    case 0x20: case 0x22: { // pinsrb, pinsrd/q
      const w = op === 0x20 ? 1 : insn.rexW ? 8 : 4;
      const v = insn.mod === 3 ? cpu.getReg(insn.rm, w === 8 ? 8 : 4, insn) : cpu.mem.read(cpu.ea(insn), w);
      const a = lanes(xmm(cpu, reg), w);
      a[imm & (16 / w - 1)] = BigInt.asUintN(w * 8, v);
      store(cpu, reg, a, w);
      return true;
    }
    case 0x21: { // insertps
      const v = insn.mod === 3 ? lanes(xmm(cpu, insn.rm), 4)[imm >> 6] : cpu.mem.read(cpu.ea(insn), 4);
      const a = lanes(xmm(cpu, reg), 4);
      a[(imm >> 4) & 3] = v;
      store(cpu, reg, a.map((x, i) => (imm & (1 << i) ? 0n : x)), 4);
      return true;
    }
    case 0x40: case 0x41: { // dpps, dppd: products of the lanes imm's high bits pick, summed in pairs, into the lanes its low bits pick
      const w = op === 0x40 ? 4 : 8, n = 16 / w, mode = fpMode(cpu);
      const b = lanes(operand(cpu, insn), w), a = lanes(xmm(cpu, reg), w);
      const p = a.map((x, i) => (imm & (16 << i) ? laneArith(0x59, x, b[i], w, mode) : 0n));
      const add = (x, y) => laneArith(0x58, x, y, w, mode);
      // Each lane sums in its own order, which shows only in which NaN it
      // gets: in dpps its own pair first, odd product first in even lanes;
      // in dppd its own product first.
      const pair = (k, j) => add(p[2 * k + ((j & 1) ^ 1)], p[2 * k + (j & 1)]);
      const sum = (j) => (n === 4 ? add(pair(j >> 1, j), pair((j >> 1) ^ 1, j)) : add(p[j], p[j ^ 1]));
      store(cpu, reg, p.map((_, j) => (imm & (1 << j) ? sum(j) : 0n)), w);
      return true;
    }
    case 0x42: { // mpsadbw
      const b = operand(cpu, insn), a = xmm(cpu, reg), out = new U8(16), o = view(out, U16);
      const da = imm & 4 ? 4 : 0, sb = (imm & 3) * 4;
      for (let i = 0; i < 8; i++) {
        let sum = 0;
        for (let j = 0; j < 4; j++) sum += Math.abs(a[da + i + j] - b[sb + j]);
        o[i] = sum;
      }
      put(cpu, reg, out);
      return true;
    }
    case 0x60: case 0x61: case 0x62: case 0x63: return pcmpstr(cpu, insn, imm);
  }
  return false;
}

/**
 * pcmpestrm (60), pcmpestri (61), pcmpistrm (62), pcmpistri (63): compare
 * the elements of xmm `reg` (the set, or ranges, or needle) with those of
 * the source string, as imm's format, aggregation, polarity and output say.
 */
function pcmpstr(cpu, insn, imm) {
  const words = (imm & 1) !== 0, signed = (imm & 2) !== 0, n = words ? 8 : 16;
  const T = words ? (signed ? I16 : U16) : signed ? I8 : U8;
  const a = view(xmm(cpu, insn.reg), T), b = view(operand(cpu, insn, 16, false), T);
  const explicit = insn.opcode < 0x62;
  const length = (v, r) => {
    if (!explicit) { const z = v.indexOf(0); return z < 0 ? n : z; }
    const x = insn.rexW ? BigInt.asIntN(64, cpu.r[r]) : BigInt.asIntN(32, cpu.r[r] & 0xffffffffn);
    const abs = x < 0n ? -x : x;
    return abs > BigInt(n) ? n : Number(abs);
  };
  const la = length(a, 0), lb = length(b, 2); // rax and rdx give explicit lengths
  const agg = (imm >> 2) & 3;
  let res = 0;
  for (let j = 0; j < n; j++) {
    let bit = false;
    if (agg === 0) { // equal any
      for (let i = 0; i < la && !bit; i++) bit = j < lb && a[i] === b[j];
    } else if (agg === 1) { // ranges: pairs of a are inclusive bounds
      for (let i = 0; i + 1 < la && !bit; i += 2) bit = j < lb && a[i] <= b[j] && b[j] <= a[i + 1];
    } else if (agg === 2) { // equal each
      bit = j >= la && j >= lb ? true : j < la && j < lb && a[j] === b[j];
    } else { // equal ordered: a starts at b[j]
      bit = true;
      for (let i = 0; i < la && j + i < n && bit; i++) bit = j + i < lb && a[i] === b[j + i];
    }
    if (bit) res |= 1 << j;
  }
  const all = (1 << n) - 1;
  const pol = (imm >> 4) & 3;
  if (pol === 1) res ^= all;
  else if (pol === 3) res ^= (1 << lb) - 1; // negated where the string has elements
  if (insn.opcode & 1) { // index into ecx
    const idx = !res ? n : imm & 0x40 ? 31 - Math.clz32(res) : 31 - Math.clz32(res & -res);
    cpu.r[1] = BigInt(idx);
  } else { // mask into xmm0
    if (imm & 0x40) {
      const out = new U8(16), o = view(out, words ? U16 : U8);
      for (let j = 0; j < n; j++) o[j] = res & (1 << j) ? -1 : 0;
      put(cpu, 0, out);
    } else store(cpu, 0, [BigInt(res), 0n], 8);
  }
  cpu.flags = (cpu.flags & ~(CF | PF | AF | ZF | SF | OF)) | (res ? CF : 0) | (lb < n ? ZF : 0) | (la < n ? SF : 0) | (res & 1 ? OF : 0);
  return true;
}

// CRC-32C (Castagnoli), bit-reflected, as crc32 computes it.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c;
});

/** crc32 (F2 0F 38 F0 and F1): the destination register's CRC continued over the source's bytes. */
function crc32(cpu, insn) {
  const size = insn.opcode === 0xf0 ? 1 : insn.rexW ? 8 : insn.opsize ? 2 : 4;
  const v = cpu.readRM(insn, size);
  let c = Number(cpu.r[insn.reg] & 0xffffffffn);
  for (let i = 0; i < size; i++) c = CRC_TABLE[(c ^ Number((v >> BigInt(8 * i)) & 0xffn)) & 0xff] ^ (c >>> 8);
  cpu.r[insn.reg] = BigInt(c >>> 0); // the 64-bit form too writes 32 bits, zero-extended
  return true;
}
