#!/usr/bin/env node
// Generate per-instruction test vectors from the real processor.
//
//   node tools/gen-vectors.js [--cases N] [--seed S] [OUT_DIR]
//
// For every instruction form listed below, this writes an assembly function
// that loads the whole register state (general registers, rflags, MXCSR,
// xmm0-15, and a memory window that rsi, rdi and rsp point into), runs the
// one instruction, and stores the state again. A small C driver
// (tools/native/vectors-driver.c) runs each form on random and edge-case
// inputs. The results go to OUT_DIR (default test/vectors) as gzipped JSON, which
// test/vectors.test.js replays through the interpreter with no native
// machine needed.
//
// Needs gcc on x86-64 Linux. The vectors are committed; rerun this only to
// add forms or cases.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const args = process.argv.slice(2);
let perForm = 6, seed = 12345;
while (args[0]?.startsWith('--')) {
  const a = args.shift();
  if (a === '--cases') perForm = Number(args.shift());
  else if (a === '--seed') seed = Number(args.shift());
}
const outDir = args[0] ?? 'test/vectors';

// ---- random inputs ----

let rng = seed >>> 0;
const rand32 = () => { rng ^= rng << 13; rng >>>= 0; rng ^= rng >>> 17; rng ^= rng << 5; rng >>>= 0; return rng; };
const rand64 = () => (BigInt(rand32()) << 32n) | BigInt(rand32());
const pick = (a) => a[rand32() % a.length];
const EDGE = [0n, 1n, 2n, 0x7fn, 0x80n, 0xffn, 0x7fffn, 0x8000n, 0xffffn, 0x7fffffffn, 0x80000000n, 0xffffffffn,
  0x7fffffffffffffffn, 0x8000000000000000n, 0xffffffffffffffffn, 0xfffffffffffffffen, 0x100000000n];
const value = () => (rand32() % 3 === 0 ? pick(EDGE) : rand32() % 4 === 0 ? BigInt(rand32() % 64) : rand64());

const F64 = [0, -0, 1, -1, 0.5, 1.5, 2.5, -2.5, 3, 1e308, -1e308, 5e-324, 2.2250738585072014e-308, Infinity, -Infinity, NaN,
  2 ** 31, -(2 ** 31), 2 ** 63, -(2 ** 63), 2 ** 64, 1 / 3, 123456789.75, -0.75];
const F32 = [0, -0, 1, -1, 0.5, 1.5, 2.5, -2.5, 3.4e38, -3.4e38, 1.4e-45, 1.1754943508222875e-38, Infinity, -Infinity, NaN,
  2 ** 31, -(2 ** 31), 2 ** 63, 16777217, 1 / 3, -0.75, 8388608.5];
const xmmBytes = (kind) => {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  if (kind === 'd') for (let i = 0; i < 2; i++) {
    const r = rand32() % 6;
    if (r === 0) { dv.setUint32(i * 8, rand32(), true); dv.setUint32(i * 8 + 4, rand32(), true); }
    else if (r === 1) dv.setBigUint64(i * 8, 0x7ff0000000000001n + BigInt(rand32() % 1000), true); // signalling NaN
    else if (r === 2) dv.setBigUint64(i * 8, 0xfff8000000000000n | BigInt(rand32()), true); // quiet NaN with payload
    else dv.setFloat64(i * 8, rand32() % 2 ? pick(F64) : (rand32() / 2 ** 16 - 32768) * (rand32() % 2 ? 1 : 1e-3), true);
  } else if (kind === 's') for (let i = 0; i < 4; i++) {
    const r = rand32() % 6;
    if (r === 0) dv.setUint32(i * 4, rand32(), true);
    else if (r === 1) dv.setUint32(i * 4, 0x7f800001 + (rand32() % 1000), true);
    else if (r === 2) dv.setUint32(i * 4, 0xffc00000 | (rand32() & 0x3fffff), true);
    else dv.setFloat32(i * 4, rand32() % 2 ? pick(F32) : (rand32() / 2 ** 16 - 32768) * (rand32() % 2 ? 1 : 1e-3), true);
  } else for (let i = 0; i < 16; i++) b[i] = rand32() % 4 === 0 ? pick([0, 0x7f, 0x80, 0xff]) : rand32() & 0xff;
  return b;
};

// ---- instruction forms ----

const R = {
  q: ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'],
  l: ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'r8d', 'r9d', 'r10d', 'r11d', 'r12d', 'r13d', 'r14d', 'r15d'],
  w: ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di', 'r8w', 'r9w', 'r10w', 'r11w', 'r12w', 'r13w', 'r14w', 'r15w'],
  b: ['al', 'cl', 'dl', 'bl', 'spl', 'bpl', 'sil', 'dil', 'r8b', 'r9b', 'r10b', 'r11b', 'r12b', 'r13b', 'r14b', 'r15b'],
};
const reg = (sz, n) => `%${R[sz][n]}`;
const SIZES = ['b', 'w', 'l', 'q'];
const BITS = { b: 8, w: 16, l: 32, q: 64 };
const CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, OF = 2048, DF = 1024;
const ALL = CF | PF | AF | ZF | SF | OF;

/** groups: name -> [{ asm, undef(state) -> mask, kind, mem, prep(state) }] */
const groups = {};
const add = (group, asm, opts = {}) => (groups[group] ??= []).push({ asm, undef: () => 0, ...opts });

// Integer arithmetic and logic.
for (const op of ['add', 'adc', 'sub', 'sbb', 'and', 'or', 'xor', 'cmp']) {
  const undef = ['and', 'or', 'xor'].includes(op) ? () => AF : () => 0;
  for (const sz of SIZES) {
    add('alu', `${op}${sz} ${reg(sz, 3)}, ${reg(sz, 1)}`, { undef });
    add('alu', `${op}${sz} (%rsi), ${reg(sz, 2)}`, { undef, mem: true });
    add('alu', `${op}${sz} ${reg(sz, 2)}, 8(%rsi)`, { undef, mem: true });
    add('alu', `${op}${sz} $${sz === 'b' ? 0x81 : -3}, ${reg(sz, 9)}`, { undef });
  }
  add('alu', `${op}b ${reg('b', 4)}, ${reg('b', 13)}`, { undef }); // spl with REX
  add('alu', `${op}b %ah, %bl`, { undef });
}
for (const sz of SIZES) {
  add('alu', `test${sz} ${reg(sz, 0)}, ${reg(sz, 3)}`, { undef: () => AF });
  add('alu', `test${sz} $${sz === 'b' ? 0x41 : 0x1001}, ${reg(sz, 1)}`, { undef: () => AF });
  for (const op of ['neg', 'not', 'inc', 'dec']) add('alu', `${op}${sz} ${reg(sz, 10)}`);
  add('alu', `inc${sz} 4(%rsi)`, { mem: true });
  add('alu', `xchg${sz} ${reg(sz, 1)}, ${reg(sz, 2)}`);
  add('alu', `xadd${sz} ${reg(sz, 1)}, ${reg(sz, 2)}`);
  add('alu', `cmpxchg${sz} ${reg(sz, 3)}, ${reg(sz, 1)}`, { prep: (s) => { if (rand32() % 2) s.r[0] = s.r[1]; } });
  add('alu', `cmpxchg${sz} ${reg(sz, 3)}, 16(%rsi)`, { mem: true });
}
add('alu', 'cmpxchg8b 32(%rsi)', { mem: true });
add('alu', 'cmpxchg16b 32(%rsi)', { mem: true });
for (const m of ['movzbl %bl, %ecx', 'movzwl %bx, %ecx', 'movzbq %bl, %rcx', 'movzwq %bx, %rcx', 'movsbl %bl, %ecx', 'movswl %bx, %ecx', 'movsbq %bl, %rcx', 'movswq %bx, %rcx']) add('alu', m);
add('alu', 'movslq %ebx, %rcx');
add('alu', 'movsbw %bl, %cx');
for (const op of ['cbtw', 'cwtl', 'cltq', 'cwtd', 'cltd', 'cqto', 'lahf', 'sahf', 'cmc', 'clc', 'stc']) add('alu', op);
for (const sz of ['l', 'q', 'w']) add('alu', `bswap${sz === 'w' ? 'l' : sz} ${reg(sz === 'w' ? 'l' : sz, 10)}`);
for (const lea of ['leaq 8(%rbx,%rcx,4), %rdx', 'leal -1(%rbx,%rcx,8), %edx', 'leaw 3(%rbx), %dx', 'leaq (%rbx,%rbx,2), %r11']) add('alu', lea);

// Shifts and rotates.
const shiftUndef = (op, sz, count) => (s) => {
  const mask = sz === 'q' ? 63 : 31;
  const c = Number((count === 'cl' ? s.r[1] : BigInt(count)) & BigInt(mask));
  if (c === 0) return 0;
  if (['rol', 'ror', 'rcl', 'rcr'].includes(op)) return c === 1 ? 0 : OF;
  if (op === 'shld' || op === 'shrd') return c > BITS[sz] ? ALL : AF | (c === 1 ? 0 : OF);
  return AF | (c === 1 ? 0 : OF);
};
for (const op of ['shl', 'shr', 'sar', 'rol', 'ror', 'rcl', 'rcr']) {
  for (const sz of SIZES) {
    add('shift', `${op}${sz} %cl, ${reg(sz, 3)}`, { undef: shiftUndef(op, sz, 'cl'), prep: (s) => { s.r[1] = BigInt(rand32() % 2 ? pick([0, 1, 32, 64, BITS[sz], BITS[sz] - 1]) : rand32() % 3 ? rand32() % 70 : rand32()); } });
    add('shift', `${op}${sz} ${reg(sz, 9)}`, { undef: shiftUndef(op, sz, 1) });
    const k = { b: 3, w: 9, l: 31, q: 37 }[sz];
    add('shift', `${op}${sz} $${k}, ${reg(sz, 2)}`, { undef: shiftUndef(op, sz, k) });
  }
}
for (const op of ['shld', 'shrd']) for (const sz of ['w', 'l', 'q']) {
  add('shift', `${op}${sz} %cl, ${reg(sz, 3)}, ${reg(sz, 2)}`, { undef: shiftUndef(op, sz, 'cl'), prep: (s) => { s.r[1] = BigInt(rand32() % (sz === 'w' ? 17 : 64)); } });
  add('shift', `${op}${sz} $5, ${reg(sz, 3)}, ${reg(sz, 2)}`, { undef: shiftUndef(op, sz, 5) });
}

// Multiply and divide.
for (const sz of SIZES) {
  add('muldiv', `mul${sz} ${reg(sz, 3)}`, { undef: () => SF | ZF | AF | PF });
  add('muldiv', `imul${sz} ${reg(sz, 3)}`, { undef: () => SF | ZF | AF | PF });
  if (sz !== 'b') {
    add('muldiv', `imul${sz} ${reg(sz, 3)}, ${reg(sz, 1)}`, { undef: () => SF | ZF | AF | PF });
    add('muldiv', `imul${sz} $${sz === 'w' ? 300 : -77777}, ${reg(sz, 3)}, ${reg(sz, 1)}`, { undef: () => SF | ZF | AF | PF });
  }
  const bits = BigInt(BITS[sz]), m = (1n << bits) - 1n;
  // Inputs chosen so the quotient fits: no #DE.
  add('muldiv', `div${sz} ${reg(sz, 3)}`, { undef: () => ALL, prep: (s) => {
    let d = s.r[3] & m; if (!d) d = 7n; s.r[3] = (s.r[3] & ~m) | d;
    const hi = (rand32() % 2 ? 0n : BigInt(rand32())) % d;
    if (sz === 'b') s.r[0] = (s.r[0] & ~0xffffn) | (hi << 8n) | (s.r[0] & 0xffn);
    else s.r[2] = (s.r[2] & ~m) | hi;
  } });
  add('muldiv', `idiv${sz} ${reg(sz, 3)}`, { undef: () => ALL, prep: (s) => {
    let d = BigInt.asIntN(BITS[sz], s.r[3] & m); if (d === 0n || d === -1n) d = -7n;
    s.r[3] = (s.r[3] & ~m) | (BigInt.asUintN(BITS[sz], d));
    const lo = BigInt.asIntN(BITS[sz], s.r[0] & m) / 4n; // small enough that the quotient fits
    if (sz === 'b') s.r[0] = (s.r[0] & ~0xffffn) | BigInt.asUintN(16, lo);
    else { s.r[0] = (s.r[0] & ~m) | BigInt.asUintN(BITS[sz], lo); s.r[2] = (s.r[2] & ~m) | (lo < 0n ? m : 0n); }
  } });
}

// Bit operations and conditions.
for (const sz of ['w', 'l', 'q']) {
  for (const op of ['bt', 'bts', 'btr', 'btc']) {
    add('bit', `${op}${sz} ${reg(sz, 1)}, ${reg(sz, 3)}`, { undef: () => OF | SF | AF | PF });
    add('bit', `${op}${sz} $${BITS[sz] - 3}, ${reg(sz, 3)}`, { undef: () => OF | SF | AF | PF });
    add('bit', `${op}${sz} ${reg(sz, 1)}, 64(%rsi)`, { mem: true, undef: () => OF | SF | AF | PF, prep: (s) => { s.r[1] = BigInt(rand32() % 400) - 200n; } });
  }
  add('bit', `bsf${sz} ${reg(sz, 3)}, ${reg(sz, 1)}`, { undef: () => CF | OF | SF | AF | PF });
  add('bit', `bsr${sz} ${reg(sz, 3)}, ${reg(sz, 1)}`, { undef: () => CF | OF | SF | AF | PF });
}
const CC = ['o', 'no', 'b', 'ae', 'e', 'ne', 'be', 'a', 's', 'ns', 'p', 'np', 'l', 'ge', 'le', 'g'];
for (const cc of CC) {
  add('bit', `set${cc} %al`);
  add('bit', `cmov${cc}q %rbx, %rcx`);
  add('bit', `cmov${cc}l %ebx, %ecx`);
}

// String instructions, forwards and backwards.
for (const sz of SIZES) {
  const strPrep = (s) => {
    s.r[1] = BigInt(rand32() % 9);
    if (s.flags & BigInt(DF)) { s.r[6] = s.base + 120n; s.r[7] = s.base + 248n; } else { s.r[6] = s.base + 8n; s.r[7] = s.base + 136n; }
  };
  for (const op of ['movs', 'stos', 'lods', 'scas', 'cmps']) {
    add('string', `${op}${sz}`, { mem: true, prep: strPrep, df: true });
    if (op === 'scas' || op === 'cmps') { add('string', `repe ${op}${sz}`, { mem: true, prep: strPrep, df: true }); add('string', `repne ${op}${sz}`, { mem: true, prep: strPrep, df: true }); }
    else add('string', `rep ${op}${sz}`, { mem: true, prep: strPrep, df: true });
  }
}
for (const p of ['pushq %rbx', 'popq %rcx', 'pushq $-1000', 'pushw %bx', 'popw %cx', 'pushfq', 'popfq']) {
  add('string', p, { mem: true, undef: p === 'popfq' ? () => 0 : () => 0, prep: p === 'popfq' ? (s) => { s.memWord(376, BigInt(rand32() & 0xcd5) | 0x202n); } : undefined });
}

// SSE2 floating point.
for (const [suf, kind] of [['sd', 'd'], ['ss', 's'], ['pd', 'd'], ['ps', 's']]) {
  for (const op of ['add', 'sub', 'mul', 'div', 'min', 'max', 'sqrt']) add('sse-fp', `${op}${suf} %xmm2, %xmm1`, { kind });
  for (let k = 0; k < 8; k++) add('sse-fp', `cmp${suf} $${k}, %xmm2, %xmm1`, { kind });
  for (const op of ['and', 'andn', 'or', 'xor', 'unpckl', 'unpckh'].filter(() => suf[0] === 'p')) add('sse-fp', `${op}${suf} %xmm2, %xmm1`, { kind });
  if (suf[0] === 'p') add('sse-fp', `shuf${suf} $0x1b, %xmm2, %xmm1`, { kind });
  if (suf[0] === 'p') add('sse-fp', `movmsk${suf} %xmm2, %ecx`, { kind });
  add('sse-fp', `${suf[0] === 's' ? 'add' : 'mul'}${suf} 16(%rsi), %xmm3`, { kind, mem: true });
}
for (const [op, kind] of [['comisd', 'd'], ['ucomisd', 'd'], ['comiss', 's'], ['ucomiss', 's']]) add('sse-fp', `${op} %xmm2, %xmm1`, { kind });
for (const c of ['cvtsi2sdl %ebx, %xmm1', 'cvtsi2sdq %rbx, %xmm1', 'cvtsi2ssl %ebx, %xmm1', 'cvtsi2ssq %rbx, %xmm1'])
  add('sse-fp', c, { kind: 'd' });
for (const [c, kind] of [['cvttsd2si %xmm2, %ecx', 'd'], ['cvttsd2si %xmm2, %rcx', 'd'], ['cvtsd2si %xmm2, %ecx', 'd'], ['cvtsd2si %xmm2, %rcx', 'd'],
  ['cvttss2si %xmm2, %ecx', 's'], ['cvttss2si %xmm2, %rcx', 's'], ['cvtss2si %xmm2, %ecx', 's'], ['cvtss2si %xmm2, %rcx', 's'],
  ['cvtsd2ss %xmm2, %xmm1', 'd'], ['cvtss2sd %xmm2, %xmm1', 's'], ['cvtdq2pd %xmm2, %xmm1', 'i'], ['cvtdq2ps %xmm2, %xmm1', 'i'],
  ['cvtps2dq %xmm2, %xmm1', 's'], ['cvttps2dq %xmm2, %xmm1', 's'], ['cvtpd2dq %xmm2, %xmm1', 'd'], ['cvttpd2dq %xmm2, %xmm1', 'd'],
  ['cvtpd2ps %xmm2, %xmm1', 'd'], ['cvtps2pd %xmm2, %xmm1', 's']]) add('sse-fp', c, { kind });

// SSE2 integer and moves.
const PI = ['paddb', 'paddw', 'paddd', 'paddq', 'psubb', 'psubw', 'psubd', 'psubq', 'paddsb', 'paddsw', 'paddusb', 'paddusw',
  'psubsb', 'psubsw', 'psubusb', 'psubusw', 'pmullw', 'pmulhw', 'pmulhuw', 'pmuludq', 'pmaddwd', 'pavgb', 'pavgw', 'pmaxsw',
  'pmaxub', 'pminsw', 'pminub', 'psadbw', 'pcmpeqb', 'pcmpeqw', 'pcmpeqd', 'pcmpgtb', 'pcmpgtw', 'pcmpgtd', 'packsswb',
  'packssdw', 'packuswb', 'punpcklbw', 'punpcklwd', 'punpckldq', 'punpcklqdq', 'punpckhbw', 'punpckhwd', 'punpckhdq',
  'punpckhqdq', 'pand', 'pandn', 'por', 'pxor', 'psllw', 'pslld', 'psllq', 'psrlw', 'psrld', 'psrlq', 'psraw', 'psrad'];
for (const op of PI) add('sse-int', `${op} %xmm2, %xmm1`, { kind: 'i', prep: op.match(/^ps[lr]/) ? (s) => { s.xmm[2].fill(0); s.xmm[2][0] = rand32() % 70; } : undefined });
for (const op of ['psllw', 'pslld', 'psllq', 'psrlw', 'psrld', 'psrlq', 'psraw', 'psrad']) add('sse-int', `${op} $${op.endsWith('q') ? 33 : 5}, %xmm1`, { kind: 'i' });
for (const c of ['pslldq $3, %xmm1', 'psrldq $5, %xmm1', 'pshufd $0x4e, %xmm2, %xmm1', 'pshuflw $0x1b, %xmm2, %xmm1', 'pshufhw $0xb1, %xmm2, %xmm1',
  'pmovmskb %xmm2, %ecx', 'movd %ebx, %xmm1', 'movq %rbx, %xmm1', 'movd %xmm2, %ecx', 'movq %xmm2, %rcx', 'movq %xmm2, %xmm1',
  'movss %xmm2, %xmm1', 'movsd %xmm2, %xmm1', 'movhlps %xmm2, %xmm1', 'movlhps %xmm2, %xmm1', 'pinsrw $5, %ebx, %xmm1', 'pextrw $3, %xmm2, %ecx',
  'movdqu 8(%rsi), %xmm1', 'movdqu %xmm2, 24(%rsi)', 'movdqa 32(%rsi), %xmm1', 'movups %xmm2, 40(%rsi)', 'movhpd 8(%rsi), %xmm1', 'movlpd %xmm2, 8(%rsi)',
  'movsd 8(%rsi), %xmm1', 'movss %xmm2, 12(%rsi)'])
  add('sse-int', c, { kind: 'i', mem: c.includes('(%rsi)') });

// x86-64-v2: SSE3, SSSE3, SSE4.1 and SSE4.2 (step 6.7).
const rxmm = (kind) => (st) => { st.xmm[0] = xmmBytes(kind); }; // forms that read xmm0 too
for (const [op, kind] of [['addsubpd', 'd'], ['addsubps', 's'], ['haddpd', 'd'], ['haddps', 's'], ['hsubpd', 'd'], ['hsubps', 's'],
  ['movddup', 'd'], ['movsldup', 's'], ['movshdup', 's']]) add('sse4', `${op} %xmm2, %xmm1`, { kind });
for (const c of ['movddup 8(%rsi), %xmm1', 'lddqu 8(%rsi), %xmm1', 'haddps 16(%rsi), %xmm1']) add('sse4', c, { kind: 's', mem: true });
for (const op of ['pshufb', 'phaddw', 'phaddd', 'phaddsw', 'phsubw', 'phsubd', 'phsubsw', 'pmaddubsw', 'pmulhrsw', 'psignb', 'psignw', 'psignd',
  'pabsb', 'pabsw', 'pabsd', 'pmuldq', 'pcmpeqq', 'pcmpgtq', 'packusdw', 'pminsb', 'pminsd', 'pminuw', 'pminud', 'pmaxsb', 'pmaxsd', 'pmaxuw',
  'pmaxud', 'pmulld', 'phminposuw', 'ptest'])
  add('sse4', `${op} %xmm2, %xmm1`, { kind: 'i', prep: op === 'pcmpeqq' || op === 'ptest' ? (st) => { if (rand32() % 2) st.xmm[2].set(st.xmm[1].subarray(0, 8)); if (op === 'ptest' && rand32() % 3 === 0) st.xmm[2].fill(0); } : undefined });
for (const k of ['bw', 'bd', 'bq', 'wd', 'wq', 'dq']) for (const x of ['sx', 'zx']) add('sse4', `pmov${x}${k} %xmm2, %xmm1`, { kind: 'i' });
for (const c of ['pmovzxbw 8(%rsi), %xmm1', 'pmovsxbq 9(%rsi), %xmm1', 'pshufb 16(%rsi), %xmm1', 'movntdqa 16(%rsi), %xmm1', 'pextrb $3, %xmm2, 8(%rsi)',
  'pextrw $5, %xmm2, 8(%rsi)', 'pextrd $1, %xmm2, 12(%rsi)', 'pinsrb $2, 7(%rsi), %xmm1', 'insertps $0x30, 8(%rsi), %xmm1', 'ptest 16(%rsi), %xmm1'])
  add('sse4', c, { kind: 'i', mem: true });
for (const n of [0, 5, 15, 16, 17, 31, 40]) add('sse4', `palignr $${n}, %xmm2, %xmm1`, { kind: 'i' });
for (const [op, kind] of [['pblendvb', 'i'], ['blendvps', 's'], ['blendvpd', 'd']]) add('sse4', `${op} %xmm0, %xmm2, %xmm1`, { kind, prep: rxmm('i') });
for (const c of ['blendps $5', 'blendpd $2', 'pblendw $0xa5', 'mpsadbw $0', 'mpsadbw $5', 'mpsadbw $7', 'insertps $0x5a', 'insertps $0x9c', 'insertps $0xe1'])
  add('sse4', `${c}, %xmm2, %xmm1`, { kind: c.startsWith('blendpd') ? 'd' : c.startsWith('mpsad') || c.startsWith('pblend') ? 'i' : 's' });
for (const c of ['pextrb $9, %xmm2, %ecx', 'pextrw $5, %xmm2, %ecx', 'pextrd $3, %xmm2, %ecx', 'pextrq $1, %xmm2, %rcx', 'extractps $2, %xmm2, %ecx',
  'pinsrb $7, %ebx, %xmm1', 'pinsrd $2, %ebx, %xmm1', 'pinsrq $1, %rbx, %xmm1'])
  add('sse4', c, { kind: 'i' });
for (const [suf, kind] of [['ps', 's'], ['pd', 'd'], ['ss', 's'], ['sd', 'd']]) for (const imm of [0, 1, 2, 3, 4, 9]) add('sse4', `round${suf} $${imm}, %xmm2, %xmm1`, { kind });
for (const imm of ['0xff', '0x71', '0xb3', '0x0f']) add('sse4', `dpps $${imm}, %xmm2, %xmm1`, { kind: 's' });
for (const imm of ['0x31', '0x13', '0x33']) add('sse4', `dppd $${imm}, %xmm2, %xmm1`, { kind: 'd' });
for (const c of ['crc32b %bl, %ecx', 'crc32w %bx, %ecx', 'crc32l %ebx, %ecx', 'crc32q %rbx, %rcx', 'crc32b %bl, %rcx', 'crc32l 8(%rsi), %ecx'])
  add('sse4', c, { mem: c.includes('(%rsi)') });
// Strings over a small alphabet, some with a zero in them, and lengths from -20 to 20.
const strPrep = (st) => {
  const alphabet = [0x61, 0x62, 0x63, 0x41, 0x7a, 0x80, 0xff, 0];
  for (const x of [1, 2]) for (let i = 0; i < 16; i++) st.xmm[x][i] = alphabet[rand32() % (rand32() % 3 ? 7 : 8)];
  if (rand32() % 3 === 0) st.xmm[2].set(st.xmm[1].subarray(0, 4), rand32() % 12); // the needle somewhere in the string
  st.r[0] = BigInt(rand32() % 41) - 20n; st.r[2] = BigInt(rand32() % 41) - 20n;
};
for (const op of ['pcmpestri', 'pcmpestrm', 'pcmpistri', 'pcmpistrm'])
  for (const imm of [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x08, 0x09, 0x0b, 0x0c, 0x0d, 0x0e, 0x10, 0x14, 0x18, 0x1a, 0x1c, 0x30, 0x34, 0x38, 0x3c, 0x40, 0x44, 0x48, 0x4c, 0x4d, 0x70, 0x7b])
    add('sse4', `${op} $${imm}, %xmm2, %xmm1`, { kind: 'i', prep: strPrep });
add('sse4', 'pcmpestri $0x0c, %xmm2, %xmm1', { kind: 'i', prep: (st) => { strPrep(st); st.r[0] = BigInt(rand32() % 41) - 20n << 32n; } }); // only eax counts
add('sse4', 'pcmpestriq $0x0c, %xmm2, %xmm1', { kind: 'i', prep: strPrep });
add('sse4', 'pcmpistri $0x0c, 16(%rsi), %xmm1', { kind: 'i', mem: true, prep: strPrep });

// ---- build and run ----

const forms = Object.entries(groups).flatMap(([g, list]) => list.map((f) => ({ ...f, group: g })));
const S = { r: 0, flags: 128, mxcsr: 136, xmm: 144, mem: 400, size: 912 };
const lines = ['.text'];
forms.forEach((f, i) => {
  lines.push(`.globl t_${i}`, `t_${i}:`,
    'push %rbx', 'push %rbp', 'push %r12', 'push %r13', 'push %r14', 'push %r15',
    'mov %rsp, g_saved_rsp(%rip)',
    `ldmxcsr g_in+${S.mxcsr}(%rip)`,
    ...Array.from({ length: 16 }, (_, x) => `movdqu g_in+${S.xmm + 16 * x}(%rip), %xmm${x}`),
    `push g_in+${S.flags}(%rip)`, 'popfq',
    ...R.q.map((r, n) => `mov g_in+${8 * n}(%rip), %${r}`),
    `.globl s_${i}`, `s_${i}:`, f.asm, `.globl e_${i}`, `e_${i}:`,
    ...R.q.map((r, n) => `mov %${r}, g_out+${8 * n}(%rip)`),
    'mov g_saved_rsp(%rip), %rsp',
    `pushfq`, `pop g_out+${S.flags}(%rip)`,
    `stmxcsr g_out+${S.mxcsr}(%rip)`,
    ...Array.from({ length: 16 }, (_, x) => `movdqu %xmm${x}, g_out+${S.xmm + 16 * x}(%rip)`),
    'cld',
    'pop %r15', 'pop %r14', 'pop %r13', 'pop %r12', 'pop %rbp', 'pop %rbx', 'ret');
});
lines.push('.section .note.GNU-stack,"",@progbits', '.section .rodata', '.globl g_tests', '.p2align 3', 'g_tests:', ...forms.map((_, i) => `.quad t_${i}`),
  '.globl g_ntests', 'g_ntests:', `.long ${forms.length}`,
  '.globl g_bounds', 'g_bounds:', ...forms.map((_, i) => `.quad s_${i}, e_${i}`));
mkdirSync('build', { recursive: true });
writeFileSync('build/vectors.S', lines.join('\n') + '\n');
execFileSync('gcc', ['-O1', '-static', '-no-pie', '-o', 'build/vectors-driver', 'tools/native/vectors-driver.c', 'build/vectors.S']);
const memBase = BigInt(execFileSync('build/vectors-driver', ['addr'], { encoding: 'utf8' }).trim());

// Instruction bytes, as assembled.
execFileSync('build/vectors-driver', ['bytes'], { encoding: 'utf8' }).trim().split('\n').forEach((h, i) => { forms[i].bytes = Buffer.from(h, 'hex'); });

// Inputs.
const MEMWIN = 384; // bytes of the memory window given random contents
function makeState(f) {
  const s = { r: Array.from({ length: 16 }, value), flags: BigInt(0x202 | (rand32() & ALL)), mxcsr: 0x1f80, xmm: [], mem: new Uint8Array(512), base: memBase };
  if (f.df && rand32() % 3 === 0) s.flags |= BigInt(DF);
  if (rand32() % 4 === 0) s.mxcsr |= (rand32() % 4) << 13;          // rounding mode
  if (rand32() % 8 === 0) s.mxcsr |= 0x8040;                        // flush to zero, denormals are zero
  // Forms use xmm1 to xmm3; the rest start at zero, so a stray write still shows.
  for (let x = 0; x < 16; x++) s.xmm.push(f.kind && x >= 1 && x <= 3 ? xmmBytes(f.kind) : new Uint8Array(16));
  for (let i = 0; i < MEMWIN; i++) s.mem[i] = rand32() & 0xff;
  s.r[6] = memBase + 64n; s.r[7] = memBase + 192n; s.r[4] = memBase + 376n; // rsi, rdi, rsp
  s.memWord = (off, v) => new DataView(s.mem.buffer).setBigUint64(off, v, true);
  f.prep?.(s);
  return s;
}
function pack(t, s) {
  const b = new Uint8Array(4 + S.size);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, t, true);
  s.r.forEach((v, n) => dv.setBigUint64(4 + 8 * n, BigInt.asUintN(64, v), true));
  dv.setBigUint64(4 + S.flags, s.flags, true);
  dv.setBigUint64(4 + S.mxcsr, BigInt(s.mxcsr), true);
  s.xmm.forEach((x, n) => b.set(x, 4 + S.xmm + 16 * n));
  b.set(s.mem, 4 + S.mem);
  return b;
}
function unpack(b) {
  const dv = new DataView(b.buffer, b.byteOffset, S.size);
  return {
    r: Array.from({ length: 16 }, (_, n) => dv.getBigUint64(8 * n, true)),
    flags: dv.getBigUint64(S.flags, true),
    mxcsr: Number(dv.getBigUint64(S.mxcsr, true)),
    xmm: Array.from({ length: 16 }, (_, n) => b.slice(S.xmm + 16 * n, S.xmm + 16 * n + 16)),
    mem: b.slice(S.mem, S.mem + 512),
  };
}

const cases = [];
forms.forEach((f, i) => { for (let c = 0; c < perForm; c++) cases.push([i, makeState(f)]); });
const input = Buffer.concat(cases.map(([i, s]) => pack(i, s)));
const run = spawnSync('build/vectors-driver', { input, maxBuffer: 1 << 30 });
if (run.status !== 0) throw new Error(`driver failed: status ${run.status} signal ${run.signal}`);
if (run.stdout.length !== cases.length * S.size) throw new Error('driver output is short');

const hex = (b) => Buffer.from(b).toString('hex');
const h64 = (v) => BigInt.asUintN(64, v).toString(16);
const out = {};
cases.forEach(([i, s], n) => {
  const f = forms[i];
  const o = unpack(run.stdout.subarray(n * S.size, (n + 1) * S.size));
  const test = ((out[f.group] ??= {})[i] ??= { asm: f.asm, bytes: hex(f.bytes), cases: [] });
  const v = { r: s.r.map(h64), f: h64(s.flags) };
  s.xmm.forEach((x, k) => { if (x.some(Boolean)) (v.x ??= {})[k] = hex(x); });
  if (s.mxcsr !== 0x1f80) v.m = s.mxcsr.toString(16);
  const win = f.win ?? (f.group === 'string' ? 384 : f.group === 'bit' ? 160 : 128);
  if (f.mem) v.mem = hex(s.mem.subarray(0, win));
  // Outputs as changes from the inputs.
  const res = {};
  o.r.forEach((x, k) => { if (x !== BigInt.asUintN(64, s.r[k])) (res.r ??= {})[k] = h64(x); });
  if (o.flags !== s.flags) res.f = h64(o.flags);
  if ((o.mxcsr & ~0x3f) !== (s.mxcsr & ~0x3f)) res.m = o.mxcsr.toString(16);
  o.xmm.forEach((x, k) => { if (hex(x) !== hex(s.xmm[k])) (res.x ??= {})[k] = hex(x); });
  if (f.mem) for (let a = 0; a < win; a += 8) {
    const was = hex(s.mem.subarray(a, a + 8)), now = hex(o.mem.subarray(a, a + 8));
    if (was !== now) (res.mem ??= {})[a] = now;
  }
  v.out = res;
  const u = f.undef(s);
  if (u) v.u = u;
  test.cases.push(v);
});

mkdirSync(outDir, { recursive: true });
let total = 0;
for (const [g, tests] of Object.entries(out)) {
  const list = Object.values(tests);
  total += list.reduce((a, t) => a + t.cases.length, 0);
  const body = { memBase: memBase.toString(16), tests: list };
  writeFileSync(`${outDir}/${g}.json.gz`, gzipSync(JSON.stringify(body).replace(/\{"asm"/g, '\n{"asm"') + '\n', { level: 9 }));
}
console.log(`${forms.length} forms, ${total} cases, written to ${outDir}/`);
