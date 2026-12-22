// The lifter: a region of x86-64 basic blocks as one WebAssembly function.
//
// The function takes the byte offset of a CPU record (record.js) in the
// memory it imports, loads the general registers it uses and the flags into
// locals, and runs its blocks on them: the one it is entered at, which may be
// any (step 8.7), then while the budget allows any of its blocks that the last
// one went on to, so loops stay inside it (step 4.1). When control leaves it, it stores them back with the next rip.
// Then, if it ran to its end and the chain's budget allows, it tail-calls the
// next rip's region through the address space's table when the lookup cache
// in the runtime area has it (direct chaining, step 3.8), and otherwise
// returns (instructions completed by the chain << 2) | exit status. Its semantics are
// those of the interpreter (cpu.js), case by case, flags included: the region
// check (step 3.5) compares the two.
//
// A block ends after its first control transfer, or before the first
// instruction the lifter does not handle, which the interpreter then runs.
// Every memory access checks its address against the address space's range
// (and the end of the memory) before the instruction changes anything, and
// exits with EXIT.FAULT and that instruction's rip instead of trapping, so
// the interpreter runs it and raises the fault precisely. Then it checks the
// bytes of the pages it touches in the permission table (wasm-memory.js) and
// exits with EXIT.FALLBACK, for the interpreter to run it, before a load from
// a page that is not readable, or a store to a page that is not writable or
// holds decoded instructions (step 6.9). A block skips the checks of an
// access that earlier ones in it proved (Lifter.proven).

import { Module, Code, OP, funcBody } from '../wasm/encode.js';
import { MAP_1BYTE, MAP_0F, MAP_0F38, MAP_0F3A } from './decode.js';
import { R, EXIT } from './record.js';
import { BIAS, READABLE, WRITABLE } from '../wasm-memory.js';

const M64 = 0xffffffffffffffffn;
const MASK = [0n, 0xffn, 0xffffn, 0n, 0xffffffffn, 0n, 0n, 0n, M64];
const USER_LIMIT = 0x800000000000n;
const PAGE = 4096;
const CF = 0x1, PF = 0x4, AF = 0x10, ZF = 0x40, SF = 0x80, DF = 0x400, OF = 0x800;
const SZP = SF | ZF | PF;
const RAX = 0, RCX = 1, RDX = 2, RSP = 4, RBP = 5, RSI = 6, RDI = 7;

const LOW_DWORDS = [255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0];
/** Packed shifts by lane width and the reg field of 0F 71 to 73 (2 logical right, 4 arithmetic right, 6 left). */
const SHIFTS = {
  2: { 2: 'i16x8_shr_u', 4: 'i16x8_shr_s', 6: 'i16x8_shl' },
  4: { 2: 'i32x4_shr_u', 4: 'i32x4_shr_s', 6: 'i32x4_shl' },
  8: { 2: 'i64x2_shr_u', 6: 'i64x2_shl' },
};

/** The most instructions in one block, blocks in one region, and instructions in one region. */
export const MAX_BLOCK = 256, MAX_BLOCKS = 16, MAX_REGION = 512;

// Parameters: the record's offset, instructions done so far by the chain
// of regions this call belongs to, the chain's budget, and the number of
// the block to run next: at first the one control enters the region at.
const REC = 0, DONE = 1, BUDGET = 2, BLK = 3;
// Locals.
let used = 0;                     // registers the region being lifted uses, a bit each
const G0 = 4, G = (n) => { used |= 1 << n; return G0 + n; }; // rax..r15, i64
const F = 20;                     // flags, i32
const A = 21, B = 22, RES = 23, ADDR = 24, T = 25, RIP = 26; // i64
const RET = 27;                   // i32, this region's (instructions << 2) | status
const SPAN = 28;                  // i64, addresses [lo, lo + SPAN) are in range
const OVF = 29;                   // i32, imul's overflow; what m.x87 returned
const E1 = 30, E2 = 31;           // i64, more scratch (mul, div)
const H = 32;                     // i32, the next region's lookup cache entry
// Lazy flags (step 4.6): the last flag-writing add, sub, cmp or logic
// instruction's kind and size (FK, 0 when F is up to date) and its operands
// and result, from which flags() computes F when something needs it.
const FK = 33;                    // i32, FLAGS_ADD/SUB/LOGIC | size << 2
const FA = 34, FB = 35, FR = 36;  // i64
const S = 37;                     // i32, what check() found
const TAKEN = 38;                 // i32, whether the conditional branch ending a block is taken: 1 or 0
const LOCALS = [...Array(16).fill('i64'), 'i32', ...Array(6).fill('i64'), 'i32', 'i64', 'i32', 'i64', 'i64', 'i32', 'i32', 'i64', 'i64', 'i64', 'i32', 'i32'];
const FLAGS_ADD = 1, FLAGS_SUB = 2, FLAGS_LOGIC = 3;
/** What the lifter knows about F at a point in a block: up to date, pending from an instruction it lifted, or whatever FK says (a block's start). */
const SETTLED = 0, FROM_FK = -1;

/** The region lookup cache (RUNTIME.LOOKUP): entries of [rip, lookupTarget or 0], 8 bytes each, direct-mapped. */
export const LOOKUP_ENTRIES = 0x8000;
/** What an entry says of a rip: the table slot of a region, and which of its blocks starts there. */
export const lookupTarget = (slot, block) => ((slot + 1) * MAX_BLOCKS + block);
/** The byte offset of rip's entry in the lookup cache (rip below 4 GB). */
export const lookupEntry = (rip) => (((rip ^ (rip >>> 12)) & (LOOKUP_ENTRIES - 1)) << 3);
const M32 = 0xffffffffn;
const ZERO = new Array(16).fill(0);

/**
 * Whether an instruction transfers control, so the next one starts a block.
 * The interpreter uses this to count executions per block start (and also
 * starts one after an instruction a block stopped before, translate.js).
 */
export function endsBlock(insn) {
  const op = insn.opcode;
  if (insn.map === MAP_1BYTE) {
    return (op >= 0x70 && op <= 0x7f) || (op >= 0xe0 && op <= 0xe3) || (op >= 0xe8 && op <= 0xeb) ||
      op === 0xc2 || op === 0xc3 || op === 0xca || op === 0xcb || op === 0xcc || op === 0xcd || op === 0xcf || op === 0xf4 ||
      (op === 0xff && ((insn.reg & 7) >= 2 && (insn.reg & 7) <= 5));
  }
  if (insn.map === MAP_0F) return op === 0x05 || op === 0x0b || op === 0x34 || (op >= 0x80 && op <= 0x8f);
  return insn.map === -1;
}

// Thrown without a stack trace: lifting stops at an unhandled instruction often.
const UNSUPPORTED = Symbol('unsupported');
const unsupported = () => { throw UNSUPPORTED; };

/**
 * Lift the region at `entry`: its block, and the blocks its blocks branch to
 * directly or return to after a call that `seen` says have run,
 * transitively, up to MAX_BLOCKS blocks and MAX_REGION instructions.
 * @param {number} entry
 * @param {(rip: number) => object|null} fetch decoded instruction at an address, or null if it cannot be fetched
 * @param {(rip: number) => boolean} [seen] whether a block start has run (only the entry block is lifted without it)
 * @returns {{body?: Uint8Array, key?: string, blocks?: {rip: number, len: number, count: number, next: number[]}[], stops: {rip: number, insn: object}[]} | null}
 *   the function's body, for regionModule(), a cache key, the blocks (the entry first) with the region's blocks each may continue to, and the
 *   unhandled instructions blocks stopped before ({rip, insn}); only `stops` when the entry's first instruction is
 *   unhandled, and null when nothing can be fetched
 */
export function liftRegion(entry, fetch, seen = () => false) {
  used = 0;
  const blocks = [], stops = [], index = new Map(); // rip -> block number
  let total = 0;
  for (const queue = [entry]; queue.length && blocks.length < MAX_BLOCKS && total < MAX_REGION;) {
    const rip = queue.shift();
    if (index.has(rip)) continue;
    const b = cachedBlock(rip, fetch, Math.min(MAX_BLOCK, MAX_REGION - total));
    if (b?.stop) stops.push({ rip: b.stopAt, insn: b.stop });
    if (!b?.count) { if (!blocks.length) return b && { stops }; continue; }
    index.set(rip, blocks.length);
    blocks.push(b);
    total += b.count;
    for (const t of b.returnsTo === undefined ? b.targets : [...b.targets, b.returnsTo]) if (!index.has(t) && seen(t)) queue.push(t);
  }
  // The entry first, then by address, so most branches go forward.
  blocks.push(...blocks.splice(1).sort((a, b) => a.rip - b.rip));
  blocks.forEach((b, i) => index.set(b.rip, i));
  // A return may go to any block after a call in the region.
  const afterCalls = blocks.map((b) => b.returnsTo).filter((t) => index.has(t));
  const next = blocks.map((b) => (b.returns ? afterCalls : b.targets.filter((t) => index.has(t))));

  const c = new Code();
  // Entry: the registers the region uses and the flags from the record, and the span of valid addresses.
  const regs = [];
  for (let n = 0; n < 16; n++) if (used & (1 << n)) regs.push(n);
  for (const n of regs) c.localGet(REC).mem('i64_load', R.GPR + 8 * n).localSet(G(n));
  c.localGet(REC).mem('i32_load', R.FLAGS).localSet(F);
  // SPAN = min(hi, BIAS + memory bytes) - lo
  c.globalGet(1).memorySize().op(OP.i64_extend_i32_u).i64Const(16).op(OP.i64_shl).i64Const(BIAS).op(OP.i64_add).localTee(T)
    .globalGet(1).localGet(T).op(OP.i64_lt_u).op(OP.select).globalGet(0).op(OP.i64_sub).localSet(SPAN);
  // The code of block i follows the end of a WebAssembly block i, inside those
  // of the blocks after it: a branch out of one of these runs a later block,
  // and one to the loop around them all runs any, by BLK. After a block, DONE
  // counts its instructions, and one it goes on to in the region runs if the
  // budget allows; otherwise the region exits.
  const n = blocks.length;
  c.block().loop(); // $exit, $top
  for (let i = 0; i < n; i++) c.block();
  c.localGet(BLK).brTable(blocks.keys(), 0);
  blocks.forEach((b, i) => {
    c.end();
    const [to, fallThrough] = b.targets;
    // A block that goes on to itself is a loop of its own.
    const loop = next[i].includes(b.rip) ? 1 : 0;
    if (loop) c.loop();
    // Run the region's block at t next, from `depth` levels inside this one's code.
    const go = (t, depth) => {
      const j = index.get(t);
      if (j === i) c.br(depth);
      else if (j > i) c.br(depth + loop + j - i - 1);
      else c.i32Const(j).localSet(BLK).br(depth + loop + n - i - 1);
    };
    c.splice(b.code.at(n - i + loop));
    c.localGet(DONE).i32Const(b.count).op(OP.i32_add).localSet(DONE);
    if (next[i].length) {
      c.localGet(DONE).localGet(BUDGET).op(OP.i32_lt_u).if();
      for (const t of next[i]) {
        if (b.targets.length === 1) { go(t, 1); break; }
        if (b.returns) c.localGet(RIP).i64Const(t).op(OP.i64_eq);
        else c.localGet(TAKEN).i32Const(t === to ? 1 : 0).op(OP.i32_eq);
        c.if(); go(t, 2); c.end();
      }
      c.end();
    }
    if (b.targets.length) c.i64Const(to);
    if (b.targets.length === 2) c.i64Const(fallThrough).localGet(TAKEN).op(OP.select);
    if (b.targets.length) c.localSet(RIP);
    c.i32Const(EXIT.NEXT).localSet(RET).br(n - i + loop);
    if (loop) c.end();
  });
  c.end().end();
  // Exit: what the blocks set back to the record, the flags computed if they are pending.
  const written = blocks.reduce((m, b) => m | b.code.written, 0);
  for (const n of regs) if (written & (1 << n)) c.localGet(REC).localGet(G(n)).mem('i64_store', R.GPR + 8 * n);
  settle(c);
  c.localGet(REC).localGet(F).mem('i32_store', R.FLAGS);
  c.localGet(REC).localGet(RIP).mem('i64_store', R.RIP);
  c.localGet(REC).localGet(RET).i32Const(3).op(OP.i32_and).mem('i32_store', R.STATUS);
  // Chain: after a normal exit within the budget, tail-call the next rip's
  // region if the lookup cache has it, else return to JavaScript.
  c.localGet(DONE).localGet(RET).i32Const(2).op(OP.i32_shr_u).op(OP.i32_add).localSet(DONE);
  c.localGet(RET).i32Const(3).op(OP.i32_and).op(OP.i32_eqz)
    .localGet(DONE).localGet(BUDGET).op(OP.i32_lt_u).op(OP.i32_and)
    .localGet(RIP).i64Const(32).op(OP.i64_shr_u).op(OP.i64_eqz).op(OP.i32_and)
    .if();
  // H = lookup + lookupEntry(rip)
  c.localGet(RIP).op(OP.i32_wrap_i64).localGet(RIP).op(OP.i32_wrap_i64).i32Const(12).op(OP.i32_shr_u).op(OP.i32_xor)
    .i32Const(LOOKUP_ENTRIES - 1).op(OP.i32_and).i32Const(3).op(OP.i32_shl).globalGet(3).op(OP.i32_add).localSet(H);
  c.localGet(H).mem('i32_load').localGet(RIP).op(OP.i32_wrap_i64).op(OP.i32_eq)
    .localGet(H).mem('i32_load', 4).i32Const(0).op(OP.i32_ne).op(OP.i32_and).if();
  c.localGet(REC).localGet(DONE).localGet(BUDGET).localGet(H).mem('i32_load', 4).returnCall(CHAIN_FN);
  c.end().end();
  c.localGet(DONE).i32Const(2).op(OP.i32_shl).localGet(RET).i32Const(3).op(OP.i32_and).op(OP.i32_or);

  const key = blocks.map((b) => b.key).join(' ');
  return { body: funcBody(LOCALS, c), key, blocks: blocks.map(({ rip, len, count }, i) => ({ rip, len, count, next: next[i] })), stops };
}

/**
 * liftBlock, once for each block: a block's code does not depend on the
 * region it is in, and a block may be in several. A block is taken again
 * only where fetching gives the same instructions (the decoder's objects,
 * which it keeps by address and bytes), so code that changed, or other code
 * at the same address, is lifted again.
 */
const blockCache = new Map(); // rip -> [{ max, at, insns (fetched there, null where none), b, used }], the last few
const BLOCK_CACHE = 1 << 15;  // addresses; past this it starts over

function cachedBlock(rip, fetch, max) {
  const list = blockCache.get(rip);
  const hit = list?.find((e) => e.max === max && e.insns.every((insn, i) => fetch(e.at[i]) === insn));
  if (hit) { used |= hit.used; return hit.b; }
  const insns = [], at = [];
  const outer = used;
  used = 0;
  const b = liftBlock(rip, (a) => { const insn = fetch(a); insns.push(insn); at.push(a); return insn; }, max);
  const e = { max, insns, at, b, used };
  used |= outer;
  if (!list && blockCache.size >= BLOCK_CACHE) blockCache.clear();
  blockCache.set(rip, [...(list ?? []).slice(-3), e]);
  return b;
}

/**
 * Lift the block at `rip` (at most `max` instructions) as code that exits
 * early with RIP and RET set, or runs to its end: then control goes on to its
 * one target, to the first or the second of two as TAKEN says, or where it has
 * none known when lifting, to RIP. Also gives its instruction count, length,
 * cache key, and the unhandled instruction it stopped before, if any.
 */
function liftBlock(rip, fetch, max) {
  const lifter = new Lifter();
  const c = lifter.c;
  let at = rip, count = 0, stop = null, last = null;
  let key = rip.toString(16) + ':'; // then the block's bytes, one character each
  while (count < max) {
    const insn = fetch(at);
    if (!insn) break;
    const mark = c.mark();
    lifter.k = count;
    lifter.rip = at;
    lifter.next = at + insn.len;
    const pending = lifter.pending, proven = new Map(lifter.proven);
    try {
      lifter.touched = false;
      lifter.insn(insn);
      // An instruction that reads or merges into F needs it up to date: lift it again after computing it.
      if (lifter.touched && pending !== SETTLED) {
        c.reset(mark);
        lifter.proven = proven;
        settle(c);
        lifter.pending = SETTLED;
        lifter.insn(insn);
      }
    } catch (e) {
      if (e !== UNSUPPORTED) throw e;
      c.reset(mark);
      lifter.pending = pending;
      lifter.proven = proven;
      stop = insn;
      break;
    }
    key += insn.bytes;
    count++;
    at += insn.len;
    if (endsBlock(insn)) { last = insn; break; }
  }
  if (!count) return stop && { count, stop, stopAt: at };
  if (stop) c.i64Const(at).localSet(RIP);
  return { rip, len: at - rip, count, code: c, key, stop, stopAt: at, targets: last ? targets(last, at) : stop ? [] : [at],
    returns: !!last && isReturn(last), returnsTo: last && isCall(last) ? at : undefined };
}

/** The cache key liftRegion gives a region, from its blocks and each block's bytes. */
export function regionKey(blocks, code) {
  return blocks.map((b, i) => b.rip.toString(16) + ':' + String.fromCharCode(...code[i])).join(' ');
}

/**
 * An x87 memory operand's size by opcode and reg field, negative for a
 * store, as x87.js reads and writes it (0: not implemented there). ENV is
 * the environment (28 bytes, 14 with an operand-size prefix), SAVE
 * fnsave's image (the environment and the 8 registers).
 */
const ENV = 100, SAVE = 200;
const X87_MEM = {
  0xd8: [4, 4, 4, 4, 4, 4, 4, 4],
  0xd9: [4, 0, -4, -4, ENV, 2, -ENV, -2],
  0xda: [4, 4, 4, 4, 4, 4, 4, 4],
  0xdb: [4, -4, -4, -4, 0, 10, 0, -10],
  0xdc: [8, 8, 8, 8, 8, 8, 8, 8],
  0xdd: [8, -8, -8, -8, SAVE, 0, -SAVE, -2],
  0xde: [2, 2, 2, 2, 2, 2, 2, 2],
  0xdf: [2, -2, -2, -2, 0, 8, 0, -8],
};

/** [size, whether it is a store] of an x87 instruction's memory operand. */
function x87Operand(insn) {
  const e = X87_MEM[insn.opcode][insn.reg & 7];
  if (!e) unsupported();
  const env = insn.opsize ? 14 : 28, n = Math.abs(e);
  return [n === ENV ? env : n === SAVE ? env + 80 : n, e < 0];
}

const isReturn = (insn) => insn.map === MAP_1BYTE && (insn.opcode === 0xc2 || insn.opcode === 0xc3);
/** Whether an instruction is a call, which a return comes back after. */
const isCall = (insn) => insn.map === MAP_1BYTE && (insn.opcode === 0xe8 || (insn.opcode === 0xff && (insn.reg & 7) === 2));

/** Where a control transfer ending at `next` may go, when that is known when lifting. */
function targets(insn, next) {
  const op = insn.opcode;
  const rel = () => next + Number(insn.imm);
  if (insn.map === MAP_1BYTE) {
    if ((op >= 0x70 && op <= 0x7f)) return [rel(), next];
    if (op === 0xe8 || op === 0xe9 || op === 0xeb) return [rel()];
  }
  if (insn.map === MAP_0F && op >= 0x80 && op <= 0x8f) return [rel(), next];
  return [];
}

/**
 * pcmpistri(a, b, imm) for bytes, as pcmpstr in sse4.js (step 8.8): the
 * flags it leaves, and the index it finds << 16. One instance serves every
 * region. It has no memory, and not every aggregation: `ranges` is the
 * interpreter's.
 */
export const pcmpistri = (() => {
  const m = new Module();
  const [A, B, IMM, VA, VB, RES, EQ, I] = [0, 1, 2, 3, 4, 5, 6, 7];
  m.export('pcmpistri', 'func', m.func(m.type(['v128', 'v128', 'i32'], ['i32']), ['i32', 'i32', 'i32', 'i32', 'i32'], (c) => {
    // VA and VB: a bit for each byte before the first zero.
    for (const [v, bits] of [[A, VA], [B, VB]]) {
      c.localGet(v).simd('v128_const', ZERO).simd('i8x16_eq').simd('i8x16_bitmask').localTee(bits)
        .i32Const(0).localGet(bits).op(OP.i32_sub).op(OP.i32_and).i32Const(1).op(OP.i32_sub).i32Const(0xffff).op(OP.i32_and).localSet(bits);
    }
    const agg = (n) => c.localGet(IMM).i32Const(0xc).op(OP.i32_and).i32Const(n).op(OP.i32_eq);
    agg(8);
    c.if(); // equal each: equal bytes, or both past the end
    c.localGet(A).localGet(B).simd('i8x16_eq').simd('i8x16_bitmask').localGet(VA).op(OP.i32_and).localGet(VB).op(OP.i32_and)
      .localGet(VA).localGet(VB).op(OP.i32_or).i32Const(0xffff).op(OP.i32_xor).op(OP.i32_or).localSet(RES);
    c.else(); // for each byte I of a, where it is in b: anywhere (equal any), or I after where a starts (equal ordered)
    agg(0xc);
    c.i32Const(0xffff).op(OP.i32_mul).localSet(RES);
    c.block().loop();
    c.localGet(VA).localGet(I).op(OP.i32_shr_u).op(OP.i32_eqz).brIf(1);
    c.localGet(B).localGet(A).localGet(I).simd('i8x16_splat').simd('i8x16_swizzle').simd('i8x16_eq').simd('i8x16_bitmask').localGet(VB).op(OP.i32_and).localSet(EQ);
    agg(0xc);
    c.if();
    c.localGet(EQ).i32Const(0xffff0000 | 0).op(OP.i32_or).localGet(I).op(OP.i32_shr_u).localGet(RES).op(OP.i32_and).localSet(RES); // past b's 16 bytes counts as found
    c.else().localGet(RES).localGet(EQ).op(OP.i32_or).localSet(RES).end();
    c.localGet(I).i32Const(1).op(OP.i32_add).localSet(I).br(0);
    c.end().end().end();
    // Polarity: all negated, or only where b has bytes.
    c.localGet(RES).localGet(VB).i32Const(0xffff).localGet(IMM).i32Const(0x20).op(OP.i32_and).op(OP.select)
      .i32Const(0).localGet(IMM).i32Const(0x10).op(OP.i32_and).op(OP.select).op(OP.i32_xor).localSet(RES);
    // CF: found; ZF, SF: b, a ends here; OF: at the first byte.
    c.localGet(RES).i32Const(0).op(OP.i32_ne);
    for (const [bits, flag] of [[VB, ZF], [VA, SF]]) c.localGet(bits).i32Const(0xffff).op(OP.i32_ne).i32Const(flag).op(OP.i32_mul).op(OP.i32_or);
    c.localGet(RES).i32Const(1).op(OP.i32_and).i32Const(OF).op(OP.i32_mul).op(OP.i32_or);
    // The last or the first, or 16.
    c.i32Const(31).localGet(RES).op(OP.i32_clz).op(OP.i32_sub).i32Const(16).localGet(RES).op(OP.select)
      .localGet(RES).i32Const(0x10000).op(OP.i32_or).op(OP.i32_ctz)
      .localGet(IMM).i32Const(0x40).op(OP.i32_and).op(OP.select).i32Const(16).op(OP.i32_shl).op(OP.i32_or);
  }));
  return new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(m.bytes()))).exports.pcmpistri;
})();
// Every module of regions starts with these functions, so a region's body is
// the same bytes in any.
const X87_FN = 0, PCMPISTRI_FN = 1, CHAIN_FN = 2, CHECK_FN = 3, FLAGS_FN = 4;
const RUN = [['i32', 'i32', 'i32', 'i32'], ['i32']];

/**
 * A module without its regions yet. A region tail-calls the next one through
 * chain(rec, done, budget, target), which calls the region a lookupTarget
 * names, at its block, from the table of regions. A module of many regions
 * (`shared`) has the table and chain itself. One with a single region imports
 * chain from such a module: every instance with the table holds its own copy
 * of it (V8's dispatch table), resized as the table grows, so with thousands
 * of them memory would grow with regions times table size.
 */
function emptyModule(shared) {
  const m = new Module(), run = m.type(...RUN);
  m.importFunc('m', 'x87', m.type(['f64', 'f64', 'i32'], ['i32']));
  m.importFunc('m', 'pcmpistri', m.type(['v128', 'v128', 'i32'], ['i32']));
  m.importMemory('m', 'mem', { min: 1, max: 65535 });
  m.importGlobal('m', 'lo', 'i64');
  m.importGlobal('m', 'hi', 'i64');
  m.importGlobal('m', 'marks', 'i32');
  m.importGlobal('m', 'lookup', 'i32');
  if (shared) {
    m.importTable('m', 'tab', { elem: 'funcref', min: 1 });
    m.func(run, [], (c) => c.localGet(0).localGet(1).localGet(2).localGet(3).i32Const(MAX_BLOCKS - 1).op(OP.i32_and)
      .localGet(3).i32Const(MAX_BLOCKS).op(OP.i32_div_u).i32Const(1).op(OP.i32_sub).returnCallIndirect(run));
  } else m.importFunc('m', 'chain', run);
  // check(addr, span, size, need) for Lifter.check: 0 if [addr, addr + size)
  // is in range and its pages allow the access `need` (READABLE or WRITABLE),
  // else the exit status, FAULT or FALLBACK.
  m.func(m.type(['i64', 'i64', 'i64', 'i32'], ['i32']), [], (c) => {
    const [ADDR, SPAN, SIZE, NEED] = [0, 1, 2, 3];
    c.localGet(ADDR).globalGet(0).op(OP.i64_sub).localGet(SPAN).localGet(SIZE).op(OP.i64_sub).op(OP.i64_gt_u)
      .if().i32Const(EXIT.FAULT).return().end();
    const bits = (end) => {
      c.localGet(ADDR);
      if (end) c.localGet(SIZE).op(OP.i64_add).i64Const(1).op(OP.i64_sub);
      c.globalGet(0).op(OP.i64_sub).i64Const(12).op(OP.i64_shr_u).op(OP.i32_wrap_i64).globalGet(2).op(OP.i32_add).mem('i32_load8_u');
    };
    bits(false); bits(true);
    c.op(OP.i32_and).localGet(NEED).op(OP.i32_and).op(OP.i32_eqz).i32Const(EXIT.FALLBACK).op(OP.i32_mul);
  });
  m.func(m.type(['i32', 'i64', 'i64', 'i64', 'i32'], ['i32']), ['i64', 'i32'], flagsBody());
  return m;
}
// Built once, and given each module's regions in turn.
const SHARED = emptyModule(true), ALONE = emptyModule(false);

/**
 * The module of the regions with these bodies (liftRegion), the i-th
 * exported as `i`: run(rec, done, budget, block). It imports functions
 * `m.x87` (x87Helper in translate.js) and `m.pcmpistri`, memory `m.mem`, i64
 * globals `m.lo` and `m.hi` (the address range), and i32 globals `m.marks`
 * (the byte offset of lo's page in the permission table) and `m.lookup` (the
 * lookup cache's byte offset); with one region `m.chain`, else table `m.tab`,
 * and then it exports `chain`.
 */
export function regionModule(bodies) {
  const shared = bodies.length !== 1, m = shared ? SHARED : ALONE;
  m.funcs.length = FLAGS_FN + 1 - (shared ? CHAIN_FN : CHECK_FN); // those not imported
  m.counts.func = FLAGS_FN + 1;
  m.exports = [];
  if (shared) m.export('chain', 'func', CHAIN_FN);
  bodies.forEach((b, i) => m.export(`${i}`, 'func', m.define(m.type(...RUN), b)));
  return new WebAssembly.Module(m.bytes());
}

/** F computed from pending flags: settle the lazy flags (FK = 0 after). */
function settle(c) {
  c.localGet(FK).localGet(FA).localGet(FB).localGet(FR).localGet(F).call(FLAGS_FN).localSet(F).i32Const(0).localSet(FK);
}

/**
 * flags(fk, a, b, r, f): f with CF, PF, AF, ZF, SF and OF as the add, sub
 * or logic instruction fk describes (FK) leaves them, from its operands and
 * result (zero-extended at its size); f itself when fk is 0. As alu() in cpu.js.
 */
function flagsBody() {
  const c = new Code();
  const [K, A, B, R, F0, SH, X] = [0, 1, 2, 3, 4, 5, 6];
  c.localGet(K).op(OP.i32_eqz).if().localGet(F0).return().end();
  c.localGet(K).i32Const(2).op(OP.i32_shr_u).i32Const(3).op(OP.i32_shl).i32Const(1).op(OP.i32_sub).op(OP.i64_extend_i32_u).localSet(SH);
  const bit = (n) => c.localGet(SH).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and).i32Const(n).op(OP.i32_shl);
  // SF, ZF, PF, and the flags the instruction leaves alone.
  c.localGet(R).op(OP.i64_eqz).i32Const(6).op(OP.i32_shl);
  c.localGet(R); bit(7); c.op(OP.i32_or);
  c.localGet(R).op(OP.i32_wrap_i64).i32Const(0xff).op(OP.i32_and).op(OP.i32_popcnt).i32Const(1).op(OP.i32_and)
    .i32Const(1).op(OP.i32_xor).i32Const(2).op(OP.i32_shl).op(OP.i32_or);
  c.localGet(F0).i32Const(~(CF | OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(X);
  // Logic leaves CF, OF and AF clear.
  c.localGet(K).i32Const(3).op(OP.i32_and).i32Const(FLAGS_LOGIC).op(OP.i32_eq).if().localGet(X).return().end();
  const add = () => c.localGet(K).i32Const(3).op(OP.i32_and).i32Const(FLAGS_ADD).op(OP.i32_eq);
  c.localGet(X);
  // CF: add r < a; sub a < b.
  c.localGet(R).localGet(A).op(OP.i64_lt_u).localGet(A).localGet(B).op(OP.i64_lt_u); add(); c.op(OP.select).op(OP.i32_or);
  // OF: add (a ^ r) & (b ^ r); sub (a ^ b) & (a ^ r); at the sign bit.
  c.localGet(A).localGet(R).op(OP.i64_xor).localGet(B).localGet(R).op(OP.i64_xor).op(OP.i64_and)
    .localGet(A).localGet(B).op(OP.i64_xor).localGet(A).localGet(R).op(OP.i64_xor).op(OP.i64_and);
  add(); c.op(OP.select); bit(11); c.op(OP.i32_or);
  // AF
  c.localGet(A).localGet(B).op(OP.i64_xor).localGet(R).op(OP.i64_xor).op(OP.i32_wrap_i64).i32Const(AF).op(OP.i32_and).op(OP.i32_or);
  return c;
}

/**
 * One block's code. It tells its lifter when it sets a local, so the lifter
 * forgets what it knew of a register, and keeps which registers it sets and
 * where its branches to the region's exit are, for a region to point there
 * from however deep it puts the block.
 */
class BlockCode extends Code {
  constructor(lifter) { super(); this.lifter = lifter; this.written = 0; this.toExit = []; }
  localSet(i) { this.sets(i); return super.localSet(i); }
  localTee(i) { this.sets(i); return super.localTee(i); }
  sets(i) { this.lifter.forget(i); if (i >= G0 && i < G0 + 16) this.written |= 1 << (i - G0); }

  /** Branch to the exit, from `depth` blocks open in this code. */
  exit(depth) { this.br(depth); this.toExit.push(this.b.length - 1); return this; }

  /** Where the code ends now, for reset() to drop what comes after. */
  mark() { return [this.b.length, this.toExit.length]; }
  reset([length, exits]) { this.b.length = length; this.toExit.length = exits; }

  /** The code's bytes, for a place `depth` blocks inside the region's exit (each branch's depth stays one byte). */
  at(depth) {
    const bytes = Uint8Array.from(this.b);
    for (const i of this.toExit) bytes[i] += depth;
    return bytes;
  }
}

/** The bytes i8x16_shuffle takes to pick these lanes of `w` bytes, counted through both its operands. */
const shuffle = (w, lanes) => lanes.flatMap((k) => Array.from({ length: w }, (_, j) => k * w + j));

/** Emits one instruction at a time into a Code, inside the function's exit block. */
class Lifter {
  constructor() {
    this.c = new BlockCode(this);
    // Accesses this block has checked, unconditionally and with no change
    // to their registers since, by the form of their address without the
    // displacement (base, index and scale; '' for a constant) ->
    // {regs, read, write}: the locals of its registers, and for each kind
    // of access null or the displacements [lo, hi) of those checked, where
    // hi - lo <= 4096. The pages of lo and hi - 1 then allow the access, and
    // so does every byte between, which is on one of them.
    this.proven = new Map();
    this.depth = 0;  // blocks open in this block's code
    this.k = 0;      // instructions completed before this one
    this.rip = 0;
    this.next = 0;
    this.pending = FROM_FK; // the flags: SETTLED, FROM_FK, or FK's value for an instruction lifted in this block
    this.touched = false;   // whether the instruction being lifted used F
  }

  /** Forget the accesses proven through local i, which is being set. */
  forget(i) {
    for (const [k, p] of this.proven) if (p.regs.includes(i)) this.proven.delete(k);
  }

  /** The flags local, for code that reads or merges into it (which then needs it settled: liftBlock). */
  get F() { this.touched = true; return F; }

  // ---- values: each pushes an i64 zero-extended from its size ----

  /** Push register n read at `size` bytes. */
  getReg(n, size, insn) {
    const c = this.c;
    if (size === 1 && n >= 4 && n < 8 && !insn.rex) {
      c.localGet(G(n - 4)).i64Const(8).op(OP.i64_shr_u).i64Const(0xff).op(OP.i64_and);
      return;
    }
    c.localGet(G(n));
    if (size < 8) c.i64Const(MASK[size]).op(OP.i64_and);
  }

  /** Write register n at `size` bytes with the value `value()` pushes (any high bits are ignored). */
  setReg(n, size, insn, value) {
    const c = this.c;
    if (size === 8) { value(); c.localSet(G(n)); return; }
    if (size === 4) { value(); c.i64Const(0xffffffff).op(OP.i64_and).localSet(G(n)); return; }
    let shift = 0;
    if (size === 1 && n >= 4 && n < 8 && !insn.rex) { n -= 4; shift = 8; }
    const m = MASK[size] << BigInt(shift);
    c.localGet(G(n)).i64Const(~m).op(OP.i64_and);
    value();
    if (shift) c.i64Const(shift).op(OP.i64_shl);
    c.i64Const(m).op(OP.i64_and).op(OP.i64_or).localSet(G(n));
  }

  /** Leave the region: set RIP and RET, and branch to the exit. */
  exit(rip, done, status) {
    this.c.i64Const(rip).localSet(RIP).i32Const((done << 2) | status).localSet(RET).exit(this.depth);
  }

  /** Exit before this instruction, with `status`, if the i32 on the stack is true. */
  exitIf(status) {
    this.c.if();
    this.depth++;
    this.exit(this.rip, this.k, status);
    this.depth--;
    this.c.end();
  }

  /**
   * Exit, before this instruction, with FAULT if [ADDR, ADDR + size) is out
   * of range, and with FALLBACK if its pages do not allow the access.
   */
  check(size, write = false) {
    // In CHECK_FN, out of line: inline, a check was most of a load's code.
    const c = this.c;
    c.localGet(ADDR).localGet(SPAN).i64Const(size).i32Const(write ? WRITABLE : READABLE).call(CHECK_FN).localTee(S).if();
    c.i64Const(this.rip).localSet(RIP).localGet(S).i32Const(this.k << 2).op(OP.i32_or).localSet(RET).exit(this.depth + 1);
    c.end();
  }

  /** Push the memory operand's offset (without a segment base), as lea computes it: 32 bits wide with an address-size prefix. */
  offset(insn) {
    const c = this.c;
    if (insn.ripRel) { c.i64Const((BigInt(this.next) + BigInt(insn.disp)) & (insn.adsize ? M32 : M64)); return; }
    c.i64Const(insn.disp);
    if (insn.base >= 0) c.localGet(G(insn.base)).op(OP.i64_add);
    if (insn.index >= 0) {
      c.localGet(G(insn.index));
      if (insn.scale) c.i64Const(insn.scale).op(OP.i64_shl);
      c.op(OP.i64_add);
    }
    if (insn.adsize) c.i64Const(M32).op(OP.i64_and);
  }

  /** Add the segment's base, if the instruction names fs or gs, to the i64 on the stack. */
  segment(insn) {
    if (insn.seg === 'fs' || insn.seg === 'gs') this.c.localGet(REC).mem('i64_load', insn.seg === 'fs' ? R.FS_BASE : R.GS_BASE).op(OP.i64_add);
  }

  /** Compute the memory operand's address into ADDR and check it for `size` bytes. */
  ea(insn, size, write = false) {
    const c = this.c;
    this.offset(insn);
    this.segment(insn);
    c.localSet(ADDR);
    if (insn.seg || insn.adsize) { this.check(size, write); return; } // proofs below assume no wrapping at 32 bits
    const regs = insn.ripRel ? [] : [insn.base, insn.index].filter((n) => n >= 0).map(G);
    const key = insn.ripRel ? '' : `${insn.base},${insn.index},${insn.scale}`;
    const d = insn.ripRel ? this.next + Number(insn.disp) : Number(insn.disp), e = d + size;
    const p = this.proven.get(key) ?? { regs, read: null, write: null };
    const covers = (iv) => iv && iv[0] <= d && e <= iv[1];
    if (covers(p.write) || (!write && covers(p.read))) return;
    this.check(size, write);
    if (this.depth) return; // inside an if: not run every time
    const grow = (iv) => (iv && Math.max(iv[1], e) - Math.min(iv[0], d) <= PAGE ? [Math.min(iv[0], d), Math.max(iv[1], e)] : [d, e]);
    // A store's check proves reads too: a writable page is readable.
    this.proven.set(key, { regs, read: grow(p.read), write: write ? grow(p.write) : p.write });
  }

  /** Push the i32 memory index of ADDR. */
  host() { this.c.localGet(ADDR).op(OP.i32_wrap_i64).i32Const(BIAS).op(OP.i32_sub); }

  load(size) {
    this.host();
    this.c.mem(['', 'i64_load8_u', 'i64_load16_u', '', 'i64_load32_u', '', '', '', 'i64_load'][size]);
  }

  /** Store the value `value()` pushes at ADDR. */
  store(size, value) {
    this.host();
    value();
    this.c.mem(['', 'i64_store8', 'i64_store16', '', 'i64_store32', '', '', '', 'i64_store'][size]);
  }

  /**
   * An r/m operand: `prepare` computes and checks its address (memory) and
   * must run before the instruction changes any state; then `read` pushes
   * its value and `write` stores one. `write` says whether the instruction
   * writes the operand, which a memory operand checks for code pages.
   */
  rm(insn, size, write = false) {
    if (insn.mod === 3) {
      return { prepare() {}, read: () => this.getReg(insn.rm, size, insn), write: (v) => this.setReg(insn.rm, size, insn, v) };
    }
    const prepare = () => this.ea(insn, size, write);
    return { prepare, read: () => this.load(size), write: (v) => this.store(size, v) };
  }

  mask(size) { if (size < 8) this.c.i64Const(MASK[size]).op(OP.i64_and); }

  // ---- flags ----

  /** Push SF, ZF and PF of RES (zero-extended at `size`) as an i32. */
  szp(size) {
    const c = this.c;
    c.localGet(RES).op(OP.i64_eqz).i32Const(6).op(OP.i32_shl);
    c.localGet(RES).i64Const(size * 8 - 8).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(SF).op(OP.i32_and).op(OP.i32_or);
    c.localGet(RES).op(OP.i32_wrap_i64).i32Const(0xff).op(OP.i32_and).op(OP.i32_popcnt).i32Const(1).op(OP.i32_and)
      .i32Const(1).op(OP.i32_xor).i32Const(2).op(OP.i32_shl).op(OP.i32_or);
  }

  /** Push bit (size*8 - 1) of the i64 on the stack, as an i32 at bit position `to`. */
  signBit(size, to) {
    this.c.i64Const(size * 8 - 1).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and);
    if (to) this.c.i32Const(to).op(OP.i32_shl);
  }

  /** AF of A, B and RES. */
  af() {
    this.c.localGet(A).localGet(B).op(OP.i64_xor).localGet(RES).op(OP.i64_xor).op(OP.i32_wrap_i64).i32Const(AF).op(OP.i32_and);
  }

  /** Push the i32 truth of condition code cc (0..15), from F. */
  cond(cc) {
    const c = this.c;
    if (this.pending > 0 && this.fused(this.pending & 3, this.pending >> 2, cc >> 1)) {
      if (cc & 1) c.i32Const(1).op(OP.i32_xor);
      return;
    }
    const bit = (n) => { c.localGet(this.F).i32Const(n).op(OP.i32_shr_u).i32Const(1).op(OP.i32_and); };
    switch (cc >> 1) {
      case 0: bit(11); break;
      case 1: c.localGet(this.F).i32Const(1).op(OP.i32_and); break;
      case 2: bit(6); break;
      case 3: c.localGet(this.F).i32Const(CF | ZF).op(OP.i32_and).i32Const(0).op(OP.i32_ne); break;
      case 4: bit(7); break;
      case 5: bit(2); break;
      case 6: bit(7); bit(11); c.op(OP.i32_xor); break;
      case 7: bit(7); bit(11); c.op(OP.i32_xor); bit(6); c.op(OP.i32_or); break;
    }
    if (cc & 1) c.i32Const(1).op(OP.i32_xor);
  }

  /**
   * Push the truth of condition pair `cond` (cc >> 1) straight from the
   * pending flags' operands, if it has a short form; else push nothing and
   * return false.
   */
  fused(kind, size, cond) {
    const c = this.c;
    const sign = () => c.localGet(FR).i64Const(size * 8 - 1).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and);
    const signed = (op) => { c.localGet(FA); this.sext(size); c.localGet(FB); this.sext(size); c.op(op); };
    if (cond === 2) { c.localGet(FR).op(OP.i64_eqz); return true; }      // e
    if (cond === 4) { sign(); return true; }                            // s
    if (kind === FLAGS_SUB) {
      switch (cond) {
        case 1: c.localGet(FA).localGet(FB).op(OP.i64_lt_u); return true; // b
        case 3: c.localGet(FA).localGet(FB).op(OP.i64_le_u); return true; // be
        case 6: signed(OP.i64_lt_s); return true;                         // l
        case 7: signed(OP.i64_le_s); return true;                         // le
      }
    } else if (kind === FLAGS_LOGIC) {
      switch (cond) {
        case 0: case 1: c.i32Const(0); return true;                       // o, b: OF and CF are clear
        case 3: c.localGet(FR).op(OP.i64_eqz); return true;               // be
        case 6: sign(); return true;                                      // l
        case 7: sign(); c.localGet(FR).op(OP.i64_eqz).op(OP.i32_or); return true; // le
      }
    } else if (cond === 1) { c.localGet(FR).localGet(FA).op(OP.i64_lt_u); return true; } // add's b
    return false;
  }

  /**
   * ALU op 0..7 (add, or, adc, sbb, and, sub, xor, cmp) on A and B at `size`:
   * RES and F as alu() in cpu.js leaves them. Add, sub, cmp and the logic ops
   * leave their flags pending (FK), for flags() or a fused condition.
   */
  alu(op, size) {
    const c = this.c;
    const carry = () => c.localGet(this.F).i32Const(1).op(OP.i32_and).op(OP.i64_extend_i32_u);
    switch (op) {
      case 0: c.localGet(A).localGet(B).op(OP.i64_add); break;
      case 2: c.localGet(A).localGet(B).op(OP.i64_add); carry(); c.op(OP.i64_add); break;
      case 3: c.localGet(A).localGet(B).op(OP.i64_sub); carry(); c.op(OP.i64_sub); break;
      case 5: case 7: c.localGet(A).localGet(B).op(OP.i64_sub); break;
      case 1: c.localGet(A).localGet(B).op(OP.i64_or); break;
      case 4: c.localGet(A).localGet(B).op(OP.i64_and); break;
      case 6: c.localGet(A).localGet(B).op(OP.i64_xor); break;
    }
    this.mask(size);
    c.localSet(RES);
    if (op !== 2 && op !== 3) {
      const logic = op === 1 || op === 4 || op === 6;
      const fk = (logic ? FLAGS_LOGIC : op ? FLAGS_SUB : FLAGS_ADD) | (size << 2);
      if (!logic) c.localGet(A).localSet(FA).localGet(B).localSet(FB);
      c.localGet(RES).localSet(FR).i32Const(fk).localSet(FK);
      this.pending = fk;
      return;
    }
    // adc and sbb: CF, from the old carry, then OF and AF, at once.
    c.localGet(op === 2 ? RES : A).localGet(op === 2 ? A : B).op(OP.i64_le_u)
      .localGet(op === 2 ? RES : A).localGet(op === 2 ? A : B).op(OP.i64_lt_u)
      .localGet(this.F).i32Const(1).op(OP.i32_and).op(OP.select);
    if (op === 2) c.localGet(A).localGet(RES).op(OP.i64_xor).localGet(B).localGet(RES).op(OP.i64_xor).op(OP.i64_and);
    else c.localGet(A).localGet(B).op(OP.i64_xor).localGet(A).localGet(RES).op(OP.i64_xor).op(OP.i64_and);
    this.signBit(size, 11);
    c.op(OP.i32_or);
    this.af();
    c.op(OP.i32_or);
    this.szp(size);
    c.op(OP.i32_or).localGet(this.F).i32Const(~(CF | OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
  }

  /** F's SZP from RES, CF from the i32 `cf()` pushes, OF from `of()`, AF cleared: shifts and imul. */
  shiftFlags(size, cf, of) {
    const c = this.c;
    cf();
    of();
    c.i32Const(11).op(OP.i32_shl).op(OP.i32_or);
    this.szp(size);
    c.op(OP.i32_or).localGet(this.F).i32Const(~(CF | OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
  }

  /** CF and OF of a rotate (op 0 rol, 1 ror) from RES; nothing else changes. */
  rotateFlags(op, bits) {
    const c = this.c;
    const bit = (b) => { c.localGet(RES).i64Const(b).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and); };
    if (op === 0) { bit(0); bit(0); bit(bits - 1); }                  // CF = bit 0; OF = msb ^ CF
    else { bit(bits - 1); bit(bits - 1); bit(bits - 2); }             // CF = msb; OF = msb ^ the next
    c.op(OP.i32_xor).i32Const(11).op(OP.i32_shl).op(OP.i32_or);
    c.localGet(this.F).i32Const(~(CF | OF)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
  }

  /** Sign-extend the i64 on the stack from `size` bytes. */
  sext(size) {
    if (size === 1) this.c.op(OP.i64_extend8_s);
    else if (size === 2) this.c.op(OP.i64_extend16_s);
    else if (size === 4) this.c.op(OP.i64_extend32_s);
  }

  /** RES = A * B (both sign-extended) at `size`, into register dst, with imul's flags. */
  imul(size, dst, insn) {
    const c = this.c;
    c.localGet(A).localGet(B).op(OP.i64_mul).localSet(T); // the full product for sizes below 8
    c.localGet(T);
    this.mask(size);
    c.localSet(RES);
    const overflow = () => {
      if (size < 8) {
        c.localGet(RES);
        this.sext(size);
        c.localGet(T).op(OP.i64_ne);
        return;
      }
      // 64-bit: the product overflowed if RES / A is not B. A = 0 cannot overflow; A = -1
      // overflows only for B = MIN (and RES / -1 would trap there).
      // select(x, y, c) is c ? x : y.
      c.localGet(RES).localGet(A).i64Const(1).localGet(A).i64Const(1).op(OP.i64_add).i64Const(1).op(OP.i64_gt_u).op(OP.select)
        .op(OP.i64_div_s).localGet(B).op(OP.i64_ne);
      c.localGet(B).i64Const(-0x8000000000000000n).op(OP.i64_eq);
      c.localGet(A).i64Const(-1).op(OP.i64_ne).op(OP.select);
      c.i32Const(0).localGet(A).i64Const(0).op(OP.i64_ne).op(OP.select);
    };
    this.setReg(dst, size, insn, () => c.localGet(RES));
    overflow();
    c.localSet(OVF);
    this.shiftFlags(size, () => c.localGet(OVF), () => c.localGet(OVF));
  }

  /** Push `v` to the stack (the address checked first, then RSP changes). */
  push(value) {
    const c = this.c;
    c.localGet(G(RSP)).i64Const(8).op(OP.i64_sub).localSet(ADDR);
    this.check(8, true);
    this.store(8, value);
    c.localGet(ADDR).localSet(G(RSP));
  }

  /** A control transfer to the i64 `target()` pushes: exits with FALLBACK at this instruction if it is not a user address. */
  jumpTo(target) {
    target();
    this.c.localTee(RIP).i64Const(USER_LIMIT).op(OP.i64_ge_u);
    this.exitIf(EXIT.FALLBACK);
  }

  /** Check a relative jump's target (targets()), known when lifting. */
  rel(insn) {
    const t = BigInt(this.next) + insn.imm;
    if (t < 0n || t >= USER_LIMIT) unsupported();
  }

  /** A conditional branch: whether it is taken, for the region to follow. */
  jcc(insn, cc) {
    this.rel(insn);
    this.cond(cc);
    this.c.localSet(TAKEN);
  }

  // ---- instructions ----

  insn(insn) {
    if (insn.vex || insn.map === -1) unsupported();
    if (insn.map === MAP_1BYTE) return this.op1(insn);
    if (insn.map === MAP_0F) return this.op0F(insn);
    if (this.sse4(insn)) return;
    unsupported();
  }

  op1(insn) {
    const c = this.c;
    const op = insn.opcode, sz = insn.opsz;
    if (op < 0x40 && (op & 7) < 6) {
      const aop = op >> 3;
      const size = op & 1 ? sz : 1;
      switch (op & 7) {
        case 0: case 1: {
          const d = this.rm(insn, size, aop !== 7);
          d.prepare(); d.read(); c.localSet(A); this.getReg(insn.reg, size, insn); c.localSet(B);
          this.alu(aop, size);
          if (aop !== 7) d.write(() => c.localGet(RES));
          return;
        }
        case 2: case 3: {
          const s = this.rm(insn, size);
          s.prepare(); this.getReg(insn.reg, size, insn); c.localSet(A); s.read(); c.localSet(B);
          this.alu(aop, size);
          if (aop !== 7) this.setReg(insn.reg, size, insn, () => c.localGet(RES));
          return;
        }
        default:
          this.getReg(RAX, size, insn); c.localSet(A); c.i64Const(insn.imm & MASK[size]).localSet(B);
          this.alu(aop, size);
          if (aop !== 7) this.setReg(RAX, size, insn, () => c.localGet(RES));
          return;
      }
    }
    switch (op) {
      case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57: {
        if (insn.opsize) unsupported();
        const n = (op & 7) | (insn.rexB << 3);
        this.push(() => c.localGet(G(n)));
        return;
      }
      case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        if (insn.opsize) unsupported();
        const n = (op & 7) | (insn.rexB << 3);
        c.localGet(G(RSP)).localSet(ADDR);
        this.check(8);
        this.load(8); c.localSet(T);
        c.localGet(G(RSP)).i64Const(8).op(OP.i64_add).localSet(G(RSP));
        c.localGet(T).localSet(G(n));
        return;
      }
      case 0x63: { // movsxd
        const s = this.rm(insn, 4);
        s.prepare();
        this.setReg(insn.reg, sz, insn, () => { s.read(); this.sext(4); });
        return;
      }
      case 0x68: case 0x6a:
        this.push(() => c.i64Const(insn.imm & M64));
        return;
      case 0x69: case 0x6b: {
        const s = this.rm(insn, sz);
        s.prepare(); s.read(); this.sext(sz); c.localSet(A); c.i64Const(insn.imm).localSet(B);
        this.imul(sz, insn.reg, insn);
        return;
      }
      case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76: case 0x77:
      case 0x78: case 0x79: case 0x7a: case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f:
        return this.jcc(insn, op & 15);
      case 0x80: case 0x81: case 0x83: {
        const size = op === 0x80 ? 1 : sz;
        const aop = insn.reg & 7;
        const d = this.rm(insn, size, aop !== 7);
        d.prepare(); d.read(); c.localSet(A); c.i64Const(insn.imm & MASK[size]).localSet(B);
        this.alu(aop, size);
        if (aop !== 7) d.write(() => c.localGet(RES));
        return;
      }
      case 0x84: case 0x85: {
        const size = op === 0x84 ? 1 : sz;
        const d = this.rm(insn, size);
        d.prepare(); d.read(); c.localSet(A); this.getReg(insn.reg, size, insn); c.localSet(B);
        this.alu(4, size);
        return;
      }
      case 0x86: case 0x87: { // xchg r/m, r
        const size = op === 0x86 ? 1 : sz;
        const d = this.rm(insn, size, true);
        d.prepare(); d.read(); c.localSet(T);
        d.write(() => this.getReg(insn.reg, size, insn));
        this.setReg(insn.reg, size, insn, () => c.localGet(T));
        return;
      }
      case 0x90: case 0x91: case 0x92: case 0x93: case 0x94: case 0x95: case 0x96: case 0x97: { // xchg r, rax
        const n = (op & 7) | (insn.rexB << 3);
        if (n === RAX) return; // nop, pause
        this.getReg(n, sz, insn); c.localSet(T);
        this.setReg(n, sz, insn, () => this.getReg(RAX, sz, insn));
        this.setReg(RAX, sz, insn, () => c.localGet(T));
        return;
      }
      case 0x88: case 0x89: {
        const size = op === 0x88 ? 1 : sz;
        const d = this.rm(insn, size, true);
        d.prepare();
        d.write(() => this.getReg(insn.reg, size, insn));
        return;
      }
      case 0x8a: case 0x8b: {
        const size = op === 0x8a ? 1 : sz;
        const s = this.rm(insn, size);
        s.prepare();
        this.setReg(insn.reg, size, insn, () => s.read());
        return;
      }
      case 0x8d: { // lea
        if (insn.mod === 3) unsupported();
        this.setReg(insn.reg, sz, insn, () => this.offset(insn));
        return;
      }
      case 0x9b: return; // fwait: x87 exceptions never trap
      case 0xd8: case 0xd9: case 0xda: case 0xdb: case 0xdc: case 0xdd: case 0xde: case 0xdf:
        return this.x87(insn);
      case 0x98: // cbw / cwde / cdqe
        this.setReg(RAX, sz, insn, () => { this.getReg(RAX, sz / 2, insn); this.sext(sz / 2); });
        return;
      case 0x99: // cwd / cdq / cqo
        this.setReg(RDX, sz, insn, () => { c.i64Const(0); this.getReg(RAX, sz, insn); this.signBit(sz, 0); c.op(OP.i64_extend_i32_u).op(OP.i64_sub); });
        return;
      case 0xa0: case 0xa1: case 0xa2: case 0xa3: { // mov al/rax to or from an absolute address
        const size = op & 1 ? sz : 1;
        c.i64Const(insn.imm);
        this.segment(insn);
        c.localSet(ADDR);
        this.check(size, op >= 0xa2);
        if (op < 0xa2) this.setReg(RAX, size, insn, () => this.load(size));
        else this.store(size, () => this.getReg(RAX, size, insn));
        return;
      }
      case 0xa4: case 0xa5: case 0xaa: case 0xab:
        return this.string(insn);
      case 0xa8: case 0xa9: {
        const size = op === 0xa8 ? 1 : sz;
        this.getReg(RAX, size, insn); c.localSet(A); c.i64Const(insn.imm & MASK[size]).localSet(B);
        this.alu(4, size);
        return;
      }
      case 0xb0: case 0xb1: case 0xb2: case 0xb3: case 0xb4: case 0xb5: case 0xb6: case 0xb7:
        this.setReg((op & 7) | (insn.rexB << 3), 1, insn, () => c.i64Const(insn.imm & 0xffn));
        return;
      case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc: case 0xbd: case 0xbe: case 0xbf:
        this.setReg((op & 7) | (insn.rexB << 3), sz, insn, () => c.i64Const(insn.imm & MASK[sz]));
        return;
      case 0xd2: case 0xd3:
        return this.shiftCl(insn, op & 1 ? sz : 1);
      case 0xc0: case 0xc1: case 0xd0: case 0xd1:
        return this.shift(insn, op & 1 ? sz : 1, op <= 0xc1 ? Number(insn.imm & 0xffn) : 1);
      case 0xc2: case 0xc3: // ret, ret imm16
        c.localGet(G(RSP)).localSet(ADDR);
        this.check(8);
        this.jumpTo(() => this.load(8));
        c.localGet(G(RSP)).i64Const(op === 0xc2 ? 8n + (insn.imm & 0xffffn) : 8).op(OP.i64_add).localSet(G(RSP));
        return;
      case 0xc6: case 0xc7: {
        if ((insn.reg & 7) !== 0) unsupported();
        const size = op === 0xc6 ? 1 : sz;
        const d = this.rm(insn, size, true);
        d.prepare();
        d.write(() => c.i64Const(insn.imm & MASK[size]));
        return;
      }
      case 0xc9: // leave
        c.localGet(G(RBP)).localSet(ADDR);
        this.check(8);
        this.load(8); c.localSet(T);
        c.localGet(G(RBP)).i64Const(8).op(OP.i64_add).localSet(G(RSP));
        c.localGet(T).localSet(G(RBP));
        return;
      case 0xe8: { // call
        this.rel(insn);
        this.push(() => c.i64Const(this.next));
        return;
      }
      case 0xe9: case 0xeb:
        this.rel(insn);
        return;
      case 0xfc: case 0xfd: // cld, std: DF is in F whatever flags are pending
        c.localGet(F).i32Const(~DF).op(OP.i32_and);
        if (op === 0xfd) c.i32Const(DF).op(OP.i32_or);
        c.localSet(F);
        return;
      case 0xf6: case 0xf7: {
        const size = op === 0xf6 ? 1 : sz;
        const d = this.rm(insn, size, (insn.reg & 6) === 2);
        switch (insn.reg & 7) {
          case 0: case 1:
            d.prepare(); d.read(); c.localSet(A); c.i64Const(insn.imm & MASK[size]).localSet(B);
            this.alu(4, size);
            return;
          case 2:
            d.prepare(); d.write(() => { d.read(); c.i64Const(-1).op(OP.i64_xor); this.mask(size); });
            return;
          case 3: // neg: sub from 0, whose CF (0 < a) is neg's (a != 0)
            d.prepare(); c.i64Const(0).localSet(A); d.read(); c.localSet(B);
            this.alu(5, size);
            d.write(() => c.localGet(RES));
            return;
        }
        return (insn.reg & 7) < 6 ? this.mul(insn, size, d) : this.div(insn, size, d);
      }
      case 0xfe: case 0xff: {
        const r = insn.reg & 7;
        const size = op === 0xfe ? 1 : sz;
        if (r === 0 || r === 1) {
          const d = this.rm(insn, size, true);
          d.prepare(); d.read(); c.localSet(A); c.i64Const(1).localSet(B);
          c.localGet(A).i64Const(1).op(r ? OP.i64_sub : OP.i64_add);
          this.mask(size);
          c.localSet(RES);
          // OF: inc gives the sign bit alone, dec gives one below it.
          const s = 1n << BigInt(size * 8 - 1);
          c.localGet(RES).i64Const(r ? s - 1n : s).op(OP.i64_eq).i32Const(11).op(OP.i32_shl);
          this.af();
          c.op(OP.i32_or);
          this.szp(size);
          c.op(OP.i32_or).localGet(this.F).i32Const(~(OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
          d.write(() => c.localGet(RES));
          return;
        }
        if (op === 0xfe) unsupported();
        if (r === 2 || r === 4) { // call / jmp r/m64
          const s = this.rm(insn, 8);
          s.prepare(); s.read(); c.localSet(T);
          if (r === 2) { c.localGet(G(RSP)).i64Const(8).op(OP.i64_sub).localSet(ADDR); this.check(8, true); }
          this.jumpTo(() => c.localGet(T));
          if (r === 2) { this.store(8, () => c.i64Const(this.next)); c.localGet(ADDR).localSet(G(RSP)); }
          return;
        }
        if (r === 6) { // push r/m64
          const s = this.rm(insn, 8);
          s.prepare(); s.read(); c.localSet(T);
          this.push(() => c.localGet(T));
          return;
        }
        return unsupported();
      }
    }
    unsupported();
  }

  /**
   * An x87 instruction, as a call to m.x87 (step 4.8), which runs it with the
   * interpreter's exact 80-bit code on the CPU's x87 state; translated code
   * never holds that state. The region checks the memory operand's range
   * and, for a store, its pages' code marks, and passes its address, and
   * the flags where the instruction reads or writes them (fcmov, fcomi).
   * The call returns the flags as the instruction leaves them, or the
   * status word for fnstsw ax, or -1 (nothing changed) for the interpreter
   * to run it: on a page fault, or where it is not implemented.
   */
  x87(insn) {
    const c = this.c;
    const op = insn.opcode, r = insn.reg & 7;
    const mem = insn.mod !== 3;
    if (mem) {
      const [size, writes] = x87Operand(insn);
      this.ea(insn, size, writes);
    }
    const flags = !mem && ((op === 0xda && r <= 3) || (op === 0xdb && (r <= 3 || r === 5 || r === 6)) || (op === 0xdf && (r === 5 || r === 6)));
    const fnstswAx = !mem && op === 0xdf && r === 4 && (insn.rm & 7) === 0;
    c.f64Const(this.rip);
    if (mem) c.localGet(ADDR).op(OP.f64_convert_i64_s); else c.f64Const(0);
    if (flags) c.localGet(this.F); else c.i32Const(0);
    c.call(X87_FN).localTee(OVF).i32Const(0).op(OP.i32_lt_s);
    this.exitIf(EXIT.FALLBACK);
    if (flags) c.localGet(OVF).localSet(F);
    if (fnstswAx) this.setReg(RAX, 2, insn, () => c.localGet(OVF).op(OP.i64_extend_i32_u));
  }

  /**
   * movs and stos, once or with a rep prefix, as one memory.copy or
   * memory.fill (or a loop of stores, for stos wider than a byte). Exits
   * with FALLBACK, for the interpreter to run it, when DF is set, a range is
   * out of the address space or wraps, the destination touches a page with
   * code marks, or a copy's destination overlaps its source from above
   * (which repeats bytes, where memory.copy would move them).
   */
  string(insn) {
    const c = this.c;
    if (insn.adsize) unsupported();
    const copy = insn.opcode < 0xaa;
    const size = insn.opcode & 1 ? insn.opsz : 1;
    const LEN = A, SRC = B, END = T;
    c.localGet(F).i32Const(DF).op(OP.i32_and);
    this.exitIf(EXIT.FALLBACK);
    // LEN = count * size; a count past 2^40 cannot be in range.
    if (insn.rep) {
      c.localGet(G(RCX)).i64Const(2n ** 40n).op(OP.i64_ge_u);
      this.exitIf(EXIT.FALLBACK);
      c.localGet(G(RCX)).i64Const(Math.log2(size)).op(OP.i64_shl).localSet(LEN);
    } else c.i64Const(size).localSet(LEN);
    // [address, address + LEN) in range, as check() for a length known only when running
    // (the start first, so that adding LEN, below 2^43, cannot wrap).
    const inRange = (address) => {
      c.localGet(address).globalGet(0).op(OP.i64_sub).localTee(END).localGet(SPAN).op(OP.i64_gt_u)
        .localGet(END).localGet(LEN).op(OP.i64_add).localGet(SPAN).op(OP.i64_gt_u).op(OP.i32_or);
      this.exitIf(EXIT.FALLBACK);
    };
    if (copy) {
      c.localGet(G(RSI));
      if (insn.seg === 'fs' || insn.seg === 'gs') c.localGet(REC).mem('i64_load', insn.seg === 'fs' ? R.FS_BASE : R.GS_BASE).op(OP.i64_add);
      c.localSet(SRC);
      inRange(SRC);
      // dst in (src, src + LEN): the copy would repeat bytes.
      c.localGet(G(RDI)).localGet(SRC).op(OP.i64_sub).i64Const(1).op(OP.i64_sub).localGet(LEN).i64Const(1).op(OP.i64_sub).op(OP.i64_lt_u);
      this.exitIf(EXIT.FALLBACK);
    }
    c.localGet(G(RDI)).localSet(ADDR);
    inRange(ADDR);
    // While LEN > 0: the pages from address to address + LEN - 1 allow the
    // access (CHECK_FN's test, for a length known only when running).
    c.localGet(LEN).op(OP.i64_eqz).op(OP.i32_eqz).if();
    this.depth++;
    const allowed = (address, bit) => {
      c.localGet(address).localGet(LEN).op(OP.i64_add).i64Const(1).op(OP.i64_sub).globalGet(0).op(OP.i64_sub).i64Const(12).op(OP.i64_shr_u).localSet(END);
      c.localGet(address).globalGet(0).op(OP.i64_sub).i64Const(12).op(OP.i64_shr_u).localSet(RES);
      c.loop();
      this.depth++;
      c.localGet(RES).op(OP.i32_wrap_i64).globalGet(2).op(OP.i32_add).mem('i32_load8_u').i32Const(bit).op(OP.i32_and).op(OP.i32_eqz);
      this.exitIf(EXIT.FALLBACK);
      c.localGet(RES).i64Const(1).op(OP.i64_add).localTee(RES).localGet(END).op(OP.i64_le_u).brIf(0);
      c.end();
      this.depth--;
    };
    if (copy) allowed(SRC, READABLE);
    allowed(ADDR, WRITABLE);
    if (copy) { this.host(); c.localGet(SRC).op(OP.i32_wrap_i64).i32Const(BIAS).op(OP.i32_sub).localGet(LEN).op(OP.i32_wrap_i64).memoryCopy(); }
    else if (size === 1) { this.host(); c.localGet(G(RAX)).op(OP.i32_wrap_i64).localGet(LEN).op(OP.i32_wrap_i64).memoryFill(); }
    else {
      // ADDR steps to the end, storing rax at each element.
      c.localGet(ADDR).localGet(LEN).op(OP.i64_add).localSet(END);
      c.loop();
      this.store(size, () => c.localGet(G(RAX)));
      c.localGet(ADDR).i64Const(size).op(OP.i64_add).localTee(ADDR).localGet(END).op(OP.i64_lt_u).brIf(0);
      c.end();
    }
    c.end();
    this.depth--;
    // The registers, as after the last iteration.
    c.localGet(G(RDI)).localGet(LEN).op(OP.i64_add).localSet(G(RDI));
    if (copy) c.localGet(G(RSI)).localGet(LEN).op(OP.i64_add).localSet(G(RSI));
    if (insn.rep) c.i64Const(0).localSet(G(RCX));
  }

  /** rol, ror, shl, shr, sal, sar by a constant count. */
  shift(insn, size, count) {
    const c = this.c;
    const op = insn.reg & 7;
    if (op === 2 || op === 3) unsupported(); // rcl, rcr
    const d = this.rm(insn, size, true);
    d.prepare();
    count &= size === 8 ? 63 : 31;
    if (count === 0) { d.write(() => d.read()); return; } // no flags; a 32-bit register is still zero-extended
    const bits = size * 8;
    d.read(); c.localSet(A);
    const bitOfA = (n) => { c.localGet(A).i64Const(n).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and); };
    if (op < 2) {
      // Rotates change only CF and OF. A count that is a multiple of the width still sets them.
      const n = count % bits;
      if (size === 8) c.localGet(A).i64Const(n).op(op ? OP.i64_rotr : OP.i64_rotl);
      else if (size === 4) c.localGet(A).op(OP.i32_wrap_i64).i32Const(n).op(op ? OP.i32_rotr : OP.i32_rotl).op(OP.i64_extend_i32_u);
      else {
        const l = op ? (bits - n) % bits : n;
        c.localGet(A).i64Const(l).op(OP.i64_shl).localGet(A).i64Const((bits - l) % bits).op(OP.i64_shr_u).op(OP.i64_or);
        this.mask(size);
      }
      c.localSet(RES);
      this.rotateFlags(op, bits);
      d.write(() => c.localGet(RES));
      return;
    }
    if (op === 4 || op === 6) {
      c.localGet(A).i64Const(count).op(OP.i64_shl); this.mask(size); c.localSet(RES);
      const cf = () => { if (count <= bits) bitOfA(bits - count); else c.i32Const(0); };
      this.shiftFlags(size, cf, () => { c.localGet(RES); this.signBit(size, 0); cf(); c.op(OP.i32_xor); });
    } else if (op === 5) {
      c.localGet(A).i64Const(count).op(OP.i64_shr_u).localSet(RES);
      this.shiftFlags(size, () => bitOfA(count - 1), () => { c.localGet(A); this.signBit(size, 0); });
    } else {
      c.localGet(A); this.sext(size); c.localSet(T);
      c.localGet(T).i64Const(count).op(OP.i64_shr_s); this.mask(size); c.localSet(RES);
      this.shiftFlags(size, () => { c.localGet(T).i64Const(count - 1).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and); }, () => c.i32Const(0));
    }
    d.write(() => c.localGet(RES));
  }

  op0F(insn) {
    const c = this.c;
    const op = insn.opcode, sz = insn.opsz;
    if (op === 0x0d || (op >= 0x18 && op <= 0x1f)) return; // prefetch, hint nops, endbr64
    if (this.sse(insn)) return;
    if (op === 0xbc || op === 0xbd) return this.bitScan(insn);
    if (op === 0xa3 || op === 0xab || op === 0xb3 || op === 0xbb || op === 0xba) return this.bitTest(insn);
    if (op >= 0x40 && op <= 0x4f) { // cmovcc: the source is read (and may fault) whatever the condition
      const s = this.rm(insn, sz);
      s.prepare();
      this.setReg(insn.reg, sz, insn, () => { s.read(); this.getReg(insn.reg, sz, insn); this.cond(op & 15); c.op(OP.select); });
      return;
    }
    if (op >= 0x80 && op <= 0x8f) return this.jcc(insn, op & 15);
    if (op >= 0x90 && op <= 0x9f) {
      const d = this.rm(insn, 1, true);
      d.prepare();
      d.write(() => { this.cond(op & 15); c.op(OP.i64_extend_i32_u); });
      return;
    }
    if (op >= 0xc8 && op <= 0xcf) { // bswap
      const n = (op & 7) | (insn.rexB << 3);
      this.setReg(n, sz, insn, () => {
        for (let i = 0; i < sz; i++) {
          c.localGet(G(n));
          if (i) c.i64Const(8 * i).op(OP.i64_shr_u);
          c.i64Const(0xff).op(OP.i64_and);
          if (sz - 1 - i) c.i64Const(8 * (sz - 1 - i)).op(OP.i64_shl);
          if (i) c.op(OP.i64_or);
        }
      });
      return;
    }
    switch (op) {
      case 0xaf: {
        const s = this.rm(insn, sz);
        s.prepare();
        this.getReg(insn.reg, sz, insn); this.sext(sz); c.localSet(A);
        s.read(); this.sext(sz); c.localSet(B);
        this.imul(sz, insn.reg, insn);
        return;
      }
      case 0xb6: case 0xb7: case 0xbe: case 0xbf: {
        const from = op & 1 ? 2 : 1;
        const s = this.rm(insn, from);
        s.prepare();
        this.setReg(insn.reg, sz, insn, () => { s.read(); if (op >= 0xbe) this.sext(from); });
        return;
      }
      case 0xb0: case 0xb1: { // cmpxchg: rm = rax == rm ? reg : rm, and rax = rm where they differ
        const size = op & 1 ? sz : 1;
        const d = this.rm(insn, size, true);
        d.prepare(); this.getReg(RAX, size, insn); c.localSet(A); d.read(); c.localSet(B);
        this.alu(7, size);
        c.localGet(RES).op(OP.i64_eqz).if();
        d.write(() => this.getReg(insn.reg, size, insn));
        c.else();
        this.setReg(RAX, size, insn, () => c.localGet(B));
        c.end();
        return;
      }
      case 0xc0: case 0xc1: { // xadd
        const size = op & 1 ? sz : 1;
        const d = this.rm(insn, size, true);
        d.prepare(); d.read(); c.localSet(A); this.getReg(insn.reg, size, insn); c.localSet(B);
        this.alu(0, size);
        this.setReg(insn.reg, size, insn, () => c.localGet(A));
        d.write(() => c.localGet(RES));
        return;
      }
    }
    unsupported();
  }
  // ---- more integer instructions (3.7) ----

  /** Shifts and rotates by cl: as shift() with the count known only at run time. A count of 0 changes no flags. */
  shiftCl(insn, size) {
    const c = this.c;
    const op = insn.reg & 7;
    if (op === 2 || op === 3) unsupported(); // rcl, rcr
    const bits = size * 8;
    const d = this.rm(insn, size, true);
    d.prepare();
    d.read(); c.localSet(A);
    c.localGet(G(1)).i64Const(size === 8 ? 63 : 31).op(OP.i64_and).localSet(B); // the count
    c.localGet(B).op(OP.i64_eqz).if();
    d.write(() => c.localGet(A)); // a 32-bit register is still zero-extended
    c.else();
    const bitOf = (local, n) => { c.localGet(local); n(); c.op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and); };
    const countMinus1 = () => c.localGet(B).i64Const(1).op(OP.i64_sub);
    if (op < 2) {
      // n = count % bits; the result's flags as in shift().
      if (size >= 4) {
        if (size === 8) c.localGet(A).localGet(B).op(op ? OP.i64_rotr : OP.i64_rotl);
        else c.localGet(A).op(OP.i32_wrap_i64).localGet(B).op(OP.i32_wrap_i64).op(op ? OP.i32_rotr : OP.i32_rotl).op(OP.i64_extend_i32_u);
      } else {
        c.localGet(B).i64Const(bits).op(OP.i64_rem_u).localSet(T);
        if (op) c.i64Const(bits).localGet(T).op(OP.i64_sub).i64Const(bits).op(OP.i64_rem_u).localSet(T); // ror = rol by bits - n
        c.localGet(A).localGet(T).op(OP.i64_shl).localGet(A).i64Const(bits).localGet(T).op(OP.i64_sub).i64Const(bits).op(OP.i64_rem_u).op(OP.i64_shr_u).op(OP.i64_or);
        this.mask(size);
      }
      c.localSet(RES);
      this.rotateFlags(op, bits);
    } else if (op === 4 || op === 6) {
      c.localGet(A).localGet(B).op(OP.i64_shl); this.mask(size); c.localSet(RES);
      // CF: the last bit shifted out, none once the count passes the width (sizes 1 and 2).
      const cf = () => { bitOf(A, () => c.i64Const(bits).localGet(B).op(OP.i64_sub)); c.i32Const(0).localGet(B).i64Const(bits).op(OP.i64_le_u).op(OP.select); };
      this.shiftFlags(size, cf, () => { c.localGet(RES); this.signBit(size, 0); cf(); c.op(OP.i32_xor); });
    } else if (op === 5) {
      c.localGet(A).localGet(B).op(OP.i64_shr_u).localSet(RES);
      this.shiftFlags(size, () => bitOf(A, countMinus1), () => { c.localGet(A); this.signBit(size, 0); });
    } else {
      c.localGet(A); this.sext(size); c.localSet(T);
      c.localGet(T).localGet(B).op(OP.i64_shr_s); this.mask(size); c.localSet(RES);
      this.shiftFlags(size, () => bitOf(T, countMinus1), () => c.i32Const(0));
    }
    d.write(() => c.localGet(RES));
    c.end();
  }

  /** One-operand mul and imul: rdx:rax (ax for bytes) = rax * r/m. */
  mul(insn, size, d) {
    const c = this.c;
    const signed = (insn.reg & 7) === 5;
    const bits = size * 8;
    d.prepare();
    d.read(); if (signed) this.sext(size); c.localSet(A);
    this.getReg(RAX, size, insn); if (signed) this.sext(size); c.localSet(B);
    if (size < 8) {
      c.localGet(A).localGet(B).op(OP.i64_mul).localSet(T); // exact
      c.localGet(T); this.mask(size); c.localSet(RES);       // low half
      if (size === 1) this.setReg(RAX, 2, insn, () => c.localGet(T));
      else {
        this.setReg(RAX, size, insn, () => c.localGet(RES));
        this.setReg(RDX, size, insn, () => c.localGet(T).i64Const(bits).op(OP.i64_shr_u));
      }
      // Overflow: the product is not its low half (sign-extended, for imul).
      c.localGet(RES);
      if (signed) this.sext(size);
      c.localGet(T).op(OP.i64_ne);
    } else {
      // 128-bit product from 32-bit halves: lo in RES, the unsigned high half in T.
      const half = (x, hi) => { c.localGet(x); if (hi) c.i64Const(32).op(OP.i64_shr_u); else c.i64Const(M32).op(OP.i64_and); };
      const prod = (x, hx, y, hy) => { half(x, hx); half(y, hy); c.op(OP.i64_mul); };
      prod(A, 0, B, 0); c.localSet(E1);                                     // p00
      c.localGet(E1).i64Const(32).op(OP.i64_shr_u);
      prod(A, 0, B, 1); c.i64Const(M32).op(OP.i64_and).op(OP.i64_add);
      prod(A, 1, B, 0); c.i64Const(M32).op(OP.i64_and).op(OP.i64_add).localSet(E2); // mid
      c.localGet(E2).i64Const(32).op(OP.i64_shl).localGet(E1).i64Const(M32).op(OP.i64_and).op(OP.i64_or).localSet(RES);
      prod(A, 1, B, 1);
      prod(A, 0, B, 1); c.i64Const(32).op(OP.i64_shr_u).op(OP.i64_add);
      prod(A, 1, B, 0); c.i64Const(32).op(OP.i64_shr_u).op(OP.i64_add);
      c.localGet(E2).i64Const(32).op(OP.i64_shr_u).op(OP.i64_add).localSet(T);
      if (signed) { // high half, signed: subtract b where a < 0 and a where b < 0
        c.localGet(T).localGet(B).i64Const(0).localGet(A).i64Const(0).op(OP.i64_lt_s).op(OP.select).op(OP.i64_sub)
          .localGet(A).i64Const(0).localGet(B).i64Const(0).op(OP.i64_lt_s).op(OP.select).op(OP.i64_sub).localSet(T);
      }
      this.setReg(RAX, 8, insn, () => c.localGet(RES));
      this.setReg(RDX, 8, insn, () => c.localGet(T));
      c.localGet(T);
      if (signed) c.localGet(RES).i64Const(63).op(OP.i64_shr_s); else c.i64Const(0);
      c.op(OP.i64_ne);
    }
    c.localSet(OVF);
    this.shiftFlags(size, () => c.localGet(OVF), () => c.localGet(OVF));
  }

  /**
   * div and idiv. A zero divisor or a quotient too large exits with FAULT
   * before the instruction, so the interpreter raises SIGFPE. A 64-bit
   * division whose dividend needs rdx (128 bits) falls back to the interpreter.
   */
  div(insn, size, d) {
    const c = this.c;
    const signed = (insn.reg & 7) === 7;
    const bits = size * 8;
    const MIN = -0x8000000000000000n;
    d.prepare();
    d.read(); if (signed) this.sext(size); c.localSet(B); // divisor
    // The dividend into A.
    if (size === 1) { this.getReg(RAX, 2, insn); if (signed) this.sext(2); }
    else if (size === 8) c.localGet(G(RAX));
    else {
      this.getReg(RDX, size, insn); c.i64Const(bits).op(OP.i64_shl); this.getReg(RAX, size, insn); c.op(OP.i64_or);
      if (signed && size === 2) this.sext(4); // for 4, the 64 bits are the signed dividend already
    }
    c.localSet(A);
    if (size === 8) { // rdx must be the dividend's extension
      c.localGet(G(RDX));
      if (signed) c.localGet(A).i64Const(63).op(OP.i64_shr_s); else c.i64Const(0);
      c.op(OP.i64_ne);
      this.exitIf(EXIT.FALLBACK);
    }
    c.localGet(B).op(OP.i64_eqz);
    if (signed) c.localGet(B).i64Const(-1).op(OP.i64_eq).localGet(A).i64Const(MIN).op(OP.i64_eq).op(OP.i32_and).op(OP.i32_or);
    this.exitIf(EXIT.FAULT);
    c.localGet(A).localGet(B).op(signed ? OP.i64_div_s : OP.i64_div_u).localSet(RES);
    if (size < 8) { // the quotient must fit
      if (signed) { c.localGet(RES); c.localGet(RES); this.mask(size); this.sext(size); c.op(OP.i64_ne); }
      else c.localGet(RES).i64Const(MASK[size]).op(OP.i64_gt_u);
      this.exitIf(EXIT.FAULT);
    }
    c.localGet(A).localGet(B).op(signed ? OP.i64_rem_s : OP.i64_rem_u).localSet(T);
    if (size === 1) this.setReg(RAX, 2, insn, () => { c.localGet(T).i64Const(0xff).op(OP.i64_and).i64Const(8).op(OP.i64_shl).localGet(RES).i64Const(0xff).op(OP.i64_and).op(OP.i64_or); });
    else { this.setReg(RAX, size, insn, () => c.localGet(RES)); this.setReg(RDX, size, insn, () => c.localGet(T)); }
  }

  /** bsf, bsr, and with F3 tzcnt, lzcnt. */
  bitScan(insn) {
    const c = this.c;
    const sz = insn.opsz, bits = sz * 8;
    const fwd = insn.opcode === 0xbc;
    const s = this.rm(insn, sz);
    s.prepare(); s.read(); c.localSet(A);
    if (insn.mandatory === 0xf3) { // the count (bits for zero); CF if the source is zero, ZF if the count is
      c.localGet(A);
      if (fwd) { if (sz < 8) c.i64Const(1n << BigInt(bits)).op(OP.i64_or); c.op(OP.i64_ctz); }
      else { c.op(OP.i64_clz); if (sz < 8) c.i64Const(64 - bits).op(OP.i64_sub); }
      c.localSet(RES);
      this.setReg(insn.reg, sz, insn, () => c.localGet(RES));
      c.localGet(A).op(OP.i64_eqz).localGet(RES).op(OP.i64_eqz).i32Const(6).op(OP.i32_shl).op(OP.i32_or)
        .localGet(this.F).i32Const(~(CF | ZF)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
      return;
    }
    // A zero source sets ZF and leaves the destination as it was (even a 32-bit one's top half).
    c.localGet(A).op(OP.i64_eqz).if();
    c.localGet(this.F).i32Const(ZF).op(OP.i32_or).localSet(this.F);
    c.else();
    this.setReg(insn.reg, sz, insn, () => { if (fwd) c.localGet(A).op(OP.i64_ctz); else c.i64Const(63).localGet(A).op(OP.i64_clz).op(OP.i64_sub); });
    c.localGet(this.F).i32Const(~ZF).op(OP.i32_and).localSet(this.F);
    c.end();
  }

  /** bt, bts, btr, btc: by register on a register, or by an immediate. CF is the bit; nothing else changes. */
  bitTest(insn) {
    const c = this.c;
    const sz = insn.opsz, bits = sz * 8;
    let kind;
    if (insn.opcode === 0xba) {
      if ((insn.reg & 7) < 4) unsupported();
      kind = (insn.reg & 7) - 4;
    } else {
      if (insn.mod !== 3) unsupported(); // a register bit offset can reach outside a memory operand
      kind = { 0xa3: 0, 0xab: 1, 0xb3: 2, 0xbb: 3 }[insn.opcode];
    }
    const d = this.rm(insn, sz, kind !== 0);
    d.prepare(); d.read(); c.localSet(A);
    if (insn.opcode === 0xba) c.i64Const(Number(insn.imm & 0xffn) % bits);
    else { this.getReg(insn.reg, sz, insn); c.i64Const(bits - 1).op(OP.i64_and); }
    c.localSet(B);
    c.localGet(A).localGet(B).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and)
      .localGet(this.F).i32Const(~CF).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
    if (kind === 0) return;
    d.write(() => {
      c.localGet(A).i64Const(1).localGet(B).op(OP.i64_shl);
      if (kind === 1) c.op(OP.i64_or);
      else if (kind === 2) c.i64Const(-1).op(OP.i64_xor).op(OP.i64_and);
      else c.op(OP.i64_xor);
    });
  }

  // ---- SSE2 integer forms (3.7): XMM registers live in the record ----

  xget(n) { this.c.localGet(REC).simd('v128_load', R.XMM + 16 * n); }
  xset(n, value) { this.c.localGet(REC); value(); this.c.simd('v128_store', R.XMM + 16 * n); }

  /** Compute and check a 16-byte memory operand's address; `aligned` exits with FAULT where it is not 16-byte aligned. */
  ea16(insn, aligned, write = false, size = 16) {
    this.ea(insn, size, write);
    if (aligned) { this.c.localGet(ADDR).op(OP.i32_wrap_i64).i32Const(15).op(OP.i32_and); this.exitIf(EXIT.FAULT); }
  }

  /** Push the xmm/m128 source operand (its address prepared already for memory). */
  xsrc(insn) {
    if (insn.mod === 3) this.xget(insn.rm);
    else { this.host(); this.c.simd('v128_load', 0, 0); }
  }

  /** Push a vector with i64 lane 0 from `lo()` and lane 1 zero. */
  lowOnly(lo) { this.c.simd('v128_const', ZERO); lo(); this.c.simd('i64x2_replace_lane', 0); }

  /**
   * The SSSE3 and SSE4 forms (maps 0F 38 and 0F 3A, step 6.7) that real
   * programs run often and WebAssembly has: palignr, pshufb and pcmpistri
   * (glibc's memcpy and string functions), and lanewise min, max, abs, compares,
   * multiply and widening moves. False for the rest, which the interpreter runs.
   */
  sse4(insn) {
    const c = this.c, op = insn.opcode, reg = insn.reg;
    if (insn.mandatory !== 0x66 || (insn.map !== MAP_0F38 && insn.map !== MAP_0F3A)) return false;
    if (insn.map === MAP_0F3A) {
      if (op === 0x63 && !(insn.imm & 1n) && (insn.imm & 0xcn) !== 4n) { // pcmpistri of bytes, but not in ranges
        if (insn.mod !== 3) this.ea16(insn, false);
        this.xget(reg); this.xsrc(insn);
        c.i32Const(Number(insn.imm & 0xffn)).call(PCMPISTRI_FN).localTee(OVF);
        c.i32Const(0xffff).op(OP.i32_and).localGet(this.F).i32Const(~(CF | OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
        c.localGet(OVF).i32Const(16).op(OP.i32_shr_u).op(OP.i64_extend_i32_u).localSet(G(RCX));
        return true;
      }
      if (op !== 0x0f) return false;
      // palignr: bytes n.. of the source, then the destination, then zeros.
      const n = Number(insn.imm & 0xffn);
      if (insn.mod !== 3) this.ea16(insn, true);
      if (n >= 32) this.xset(reg, () => c.simd('v128_const', ZERO));
      else if (n <= 16) this.xset(reg, () => { this.xsrc(insn); this.xget(reg); c.simd('i8x16_shuffle', Array.from({ length: 16 }, (_, i) => i + n)); });
      else this.xset(reg, () => { this.xget(reg); c.simd('v128_const', ZERO).simd('i8x16_shuffle', Array.from({ length: 16 }, (_, i) => Math.min(i + n - 16, 16))); });
      return true;
    }
    const BINARY = {
      0x38: 'i8x16_min_s', 0x39: 'i32x4_min_s', 0x3a: 'i16x8_min_u', 0x3b: 'i32x4_min_u',
      0x3c: 'i8x16_max_s', 0x3d: 'i32x4_max_s', 0x3e: 'i16x8_max_u', 0x3f: 'i32x4_max_u',
      0x40: 'i32x4_mul', 0x29: 'i64x2_eq', 0x37: 'i64x2_gt_s',
    };
    const UNARY = { 0x1c: ['i8x16_abs'], 0x1d: ['i16x8_abs'], 0x1e: ['i32x4_abs'] };
    const EXTEND = [[8, 'i16x8_extend_low_i8x16'], [4, 'i16x8_extend_low_i8x16', 'i32x4_extend_low_i16x8'],
      [2, 'i16x8_extend_low_i8x16', 'i32x4_extend_low_i16x8', 'i64x2_extend_low_i32x4'], [8, 'i32x4_extend_low_i16x8'],
      [4, 'i32x4_extend_low_i16x8', 'i64x2_extend_low_i32x4'], [8, 'i64x2_extend_low_i32x4']];
    if (BINARY[op] || op === 0x00) { // ..., pshufb: indexes with bit 7 set read as 16 or more, which give zero
      if (insn.mod !== 3) this.ea16(insn, true);
      this.xset(reg, () => {
        this.xget(reg); this.xsrc(insn);
        if (op === 0x00) c.simd('v128_const', new Array(16).fill(0x8f)).simd('v128_and').simd('i8x16_swizzle');
        else c.simd(BINARY[op]);
      });
      return true;
    }
    if (UNARY[op]) {
      if (insn.mod !== 3) this.ea16(insn, true);
      this.xset(reg, () => { this.xsrc(insn); c.simd(UNARY[op][0]); });
      return true;
    }
    if ((op & 0xe8) === 0x20 && (op & 7) < 6) { // pmovsx (2x), pmovzx (3x)
      const [size, ...steps] = EXTEND[op & 7], sign = op < 0x30 ? '_s' : '_u';
      if (insn.mod !== 3 && size === 2) return false;
      if (insn.mod !== 3) this.ea16(insn, false, false, size);
      this.xset(reg, () => {
        if (insn.mod === 3) this.xget(insn.rm);
        else { this.host(); c.simd(size === 8 ? 'v128_load64_zero' : 'v128_load32_zero', 0, 0); }
        for (const s of steps) c.simd(s + sign);
      });
      return true;
    }
    return false;
  }

  /** SSE2 integer and move forms; false if the instruction is not one. */
  sse(insn) {
    const c = this.c;
    const op = insn.opcode, pfx = insn.mandatory, reg = insn.reg;
    const PACKED = {
      0x74: 'i8x16_eq', 0x75: 'i16x8_eq', 0x76: 'i32x4_eq', 0x64: 'i8x16_gt_s', 0x65: 'i16x8_gt_s', 0x66: 'i32x4_gt_s',
      0xda: 'i8x16_min_u', 0xde: 'i8x16_max_u', 0xfc: 'i8x16_add', 0xfd: 'i16x8_add', 0xfe: 'i32x4_add', 0xd4: 'i64x2_add',
      0xf8: 'i8x16_sub', 0xf9: 'i16x8_sub', 0xfa: 'i32x4_sub', 0xfb: 'i64x2_sub',
      0xdb: 'v128_and', 0xeb: 'v128_or', 0xef: 'v128_xor', 0xdf: 'v128_andnot',
    };
    const LOGIC = { 0x54: 0xdb, 0x55: 0xdf, 0x56: 0xeb, 0x57: 0xef }; // andps/pd, andnps/pd, orps/pd, xorps/pd
    let name = pfx === 0x66 ? PACKED[op] : undefined;
    if (!name && LOGIC[op] && (pfx === 0 || pfx === 0x66)) name = PACKED[LOGIC[op]];
    if (name) {
      if (insn.mod !== 3) this.ea16(insn, true);
      this.xset(reg, () => {
        if (name === 'v128_andnot') { this.xsrc(insn); this.xget(reg); } // ~dst & src
        else { this.xget(reg); this.xsrc(insn); }
        c.simd(name);
      });
      return true;
    }
    const movFull = (aligned) => { // load (opcode bit 4 clear in 10/28/6f) or store
      const load = op === 0x10 || op === 0x28 || op === 0x6f;
      if (insn.mod === 3) { if (load) this.xset(reg, () => this.xget(insn.rm)); else this.xset(insn.rm, () => this.xget(reg)); return true; }
      this.ea16(insn, aligned, !load);
      if (load) this.xset(reg, () => this.xsrc(insn));
      else { this.host(); this.xget(reg); c.simd('v128_store', 0, 0); }
      return true;
    };
    switch (op) {
      case 0x10: case 0x11:
        if (pfx === 0 || pfx === 0x66) return movFull(false);
        if (pfx === 0xf3 || pfx === 0xf2) { // movss, movsd
          const n = pfx === 0xf3 ? 4 : 8;
          const lane = n === 4 ? ['i32x4_extract_lane', 'i32x4_replace_lane'] : ['i64x2_extract_lane', 'i64x2_replace_lane'];
          const merge = (dst, src) => this.xset(dst, () => { this.xget(dst); this.xget(src); c.simd(lane[0], 0).simd(lane[1], 0); });
          if (insn.mod === 3) { if (op === 0x10) merge(reg, insn.rm); else merge(insn.rm, reg); return true; }
          this.ea16(insn, false, op === 0x11, n);
          if (op === 0x10) this.xset(reg, () => { this.host(); c.simd(n === 4 ? 'v128_load32_zero' : 'v128_load64_zero', 0, 0); });
          else { this.host(); this.xget(reg); c.simd(lane[0], 0).mem(n === 4 ? 'i32_store' : 'i64_store', 0, 0, 0); }
          return true;
        }
        return false;
      case 0x28: case 0x29:
        return (pfx === 0 || pfx === 0x66) && movFull(true);
      case 0x6f: case 0x7f:
        return (pfx === 0x66 || pfx === 0xf3) && movFull(pfx === 0x66);
      case 0x6e: { // movd/movq xmm, r/m
        if (pfx !== 0x66) return false;
        const s = this.rm(insn, insn.rexW ? 8 : 4);
        s.prepare();
        this.xset(reg, () => this.lowOnly(() => s.read()));
        return true;
      }
      case 0x7e:
        if (pfx === 0x66) { // movd/movq r/m, xmm
          const d = this.rm(insn, insn.rexW ? 8 : 4, true);
          d.prepare();
          d.write(() => { this.xget(reg); c.simd('i64x2_extract_lane', 0); });
          return true;
        }
        if (pfx === 0xf3) { // movq xmm, xmm/m64
          const s = this.rm(insn, 8);
          if (insn.mod === 3) this.xset(reg, () => this.lowOnly(() => { this.xget(insn.rm); c.simd('i64x2_extract_lane', 0); }));
          else { s.prepare(); this.xset(reg, () => this.lowOnly(() => s.read())); }
          return true;
        }
        return false;
      case 0x12: case 0x13: case 0x16: case 0x17: { // movlps/movlpd, movhps/movhpd, movhlps, movlhps
        if (pfx !== 0 && pfx !== 0x66) return false;
        const lane = op >= 0x16 ? 1 : 0;
        if (op & 1) { // store a half
          if (insn.mod === 3) return false;
          this.ea(insn, 8, true);
          this.store(8, () => { this.xget(reg); c.simd('i64x2_extract_lane', lane); });
          return true;
        }
        if (insn.mod === 3) { // movhlps: the low half from the source's high one; movlhps: the high half from its low one
          if (pfx) return false;
          this.xset(reg, () => { this.xget(reg); this.xget(insn.rm); c.simd('i64x2_extract_lane', 1 - lane).simd('i64x2_replace_lane', lane); });
          return true;
        }
        this.ea(insn, 8);
        this.xset(reg, () => { this.xget(reg); this.load(8); c.simd('i64x2_replace_lane', lane); });
        return true;
      }
      case 0xf4: { // pmuludq: the low dwords of each qword, multiplied unsigned
        if (pfx !== 0x66) return false;
        if (insn.mod !== 3) this.ea16(insn, true);
        const low = () => c.simd('v128_const', LOW_DWORDS).simd('v128_and');
        this.xset(reg, () => { this.xget(reg); low(); this.xsrc(insn); low(); c.simd('i64x2_mul'); });
        return true;
      }
      case 0xd6: { // movq xmm/m64, xmm
        if (pfx !== 0x66) return false;
        const low = () => { this.xget(reg); c.simd('i64x2_extract_lane', 0); };
        if (insn.mod === 3) { this.xset(insn.rm, () => this.lowOnly(low)); return true; }
        this.ea(insn, 8, true);
        this.store(8, low);
        return true;
      }
      case 0xd7: // pmovmskb
        if (pfx !== 0x66 || insn.mod !== 3) return false;
        this.setReg(reg, 4, insn, () => { this.xget(insn.rm); c.simd('i8x16_bitmask').op(OP.i64_extend_i32_u); });
        return true;
      case 0x70: { // pshufd (66), pshufhw (F3), pshuflw (F2)
        if (pfx === 0) return false;
        const imm = Number(insn.imm & 0xffn);
        const pick = [0, 1, 2, 3].map((i) => (imm >> (2 * i)) & 3);
        const lanes = pfx === 0x66 ? shuffle(4, pick)
          : shuffle(2, pfx === 0xf3 ? [0, 1, 2, 3, ...pick.map((k) => 4 + k)] : [...pick, 4, 5, 6, 7]);
        if (insn.mod !== 3) this.ea16(insn, true);
        this.xset(reg, () => { this.xsrc(insn); this.xsrc(insn); c.simd('i8x16_shuffle', lanes); });
        return true;
      }
      case 0xc6: { // shufps, shufpd: the low half from the destination, the high from the source
        if (pfx !== 0 && pfx !== 0x66) return false;
        const imm = Number(insn.imm & 0xffn);
        const lanes = pfx ? shuffle(8, [imm & 1, 2 + ((imm >> 1) & 1)])
          : shuffle(4, [imm & 3, (imm >> 2) & 3, 4 + ((imm >> 4) & 3), 4 + (imm >> 6)]);
        if (insn.mod !== 3) this.ea16(insn, true);
        this.xset(reg, () => { this.xget(reg); this.xsrc(insn); c.simd('i8x16_shuffle', lanes); });
        return true;
      }
      case 0x14: case 0x15: // unpckl/h ps/pd
      case 0x60: case 0x61: case 0x62: case 0x6c: case 0x68: case 0x69: case 0x6a: case 0x6d: { // punpckl/h
        const ps = op < 0x60;
        if (pfx !== 0x66 && !(ps && pfx === 0)) return false;
        const w = ps ? (pfx ? 8 : 4) : { 0x60: 1, 0x61: 2, 0x62: 4, 0x6c: 8, 0x68: 1, 0x69: 2, 0x6a: 4, 0x6d: 8 }[op];
        const base = op === 0x15 || (op >= 0x68 && op !== 0x6c) ? 8 : 0;
        const lanes = [];
        for (let i = 0; lanes.length < 16; i += w) {
          for (let j = 0; j < w; j++) lanes.push(base + i + j);      // destination
          for (let j = 0; j < w; j++) lanes.push(16 + base + i + j); // source
        }
        if (insn.mod !== 3) this.ea16(insn, true);
        this.xset(reg, () => { this.xget(reg); this.xsrc(insn); c.simd('i8x16_shuffle', lanes); });
        return true;
      }
      case 0x71: case 0x72: { // psrlw/psraw/psllw, psrld/psrad/pslld by an immediate
        const r = insn.reg & 7;
        if (pfx !== 0x66 || insn.mod !== 3 || (r !== 2 && r !== 4 && r !== 6)) return false;
        const w = op === 0x71 ? 2 : 4, n = Number(insn.imm & 0xffn);
        if (r !== 4 && n >= 8 * w) this.xset(insn.rm, () => c.simd('v128_const', ZERO));
        else this.xset(insn.rm, () => { this.xget(insn.rm); c.i32Const(Math.min(n, 8 * w - 1)).simd(SHIFTS[w][r]); });
        return true;
      }
      case 0xd1: case 0xd2: case 0xd3: case 0xe1: case 0xe2: case 0xf1: case 0xf2: case 0xf3: { // the same shifts, and psrlq and psllq, by xmm/m128
        if (pfx !== 0x66) return false;
        const w = 1 << (op & 3), r = op >> 4 === 0xd ? 2 : op >> 4 === 0xe ? 4 : 6, bits = 8 * w;
        if (insn.mod !== 3) this.ea16(insn, true);
        this.xsrc(insn); c.simd('i64x2_extract_lane', 0).localSet(T); // the count; past the width, every bit goes (or the sign fills an arithmetic shift)
        const fits = () => c.localGet(T).i64Const(bits).op(OP.i64_lt_u);
        this.xset(reg, () => {
          this.xget(reg);
          if (r === 4) { c.localGet(T).i64Const(bits - 1); fits(); c.op(OP.select).op(OP.i32_wrap_i64).simd(SHIFTS[w][r]); }
          else { c.localGet(T).op(OP.i32_wrap_i64).simd(SHIFTS[w][r]).simd('v128_const', ZERO); fits(); c.op(OP.select); }
        });
        return true;
      }
      case 0x73: { // psrlq, psrldq, psllq, pslldq by an immediate
        if (pfx !== 0x66 || insn.mod !== 3) return false;
        const n = Number(insn.imm & 0xffn), r = insn.reg & 7, x = insn.rm;
        if (r === 3 || r === 7) {
          const lanes = Array.from({ length: 16 }, (_, i) => {
            const from = r === 3 ? i + n : i - n;
            return from >= 0 && from < 16 ? from : 16; // 16 is a byte of the zero vector
          });
          this.xset(x, () => { this.xget(x); c.simd('v128_const', ZERO).simd('i8x16_shuffle', lanes); });
          return true;
        }
        if (r === 2 || r === 6) {
          if (n > 63) this.xset(x, () => c.simd('v128_const', ZERO));
          else this.xset(x, () => { this.xget(x); c.i32Const(n).simd(r === 2 ? 'i64x2_shr_u' : 'i64x2_shl'); });
          return true;
        }
        return false;
      }
    }
    return this.float(insn);
  }

  // ---- SSE floating point (4.7): scalar forms, as sse.js computes them ----

  /** Exit with FALLBACK unless MXCSR rounds to nearest and neither flushes nor reads denormals as zero. */
  defaultMxcsr() {
    this.c.localGet(REC).mem('i32_load', R.FX + 24).i32Const(0xe040).op(OP.i32_and);
    this.exitIf(EXIT.FALLBACK);
  }

  /** The i64 on the stack (a vector's lane 0 when `extract`) as a float of w bytes, or back. */
  lane0(w) { if (w === 8) this.c.simd('i64x2_extract_lane', 0); else this.c.simd('i32x4_extract_lane', 0).op(OP.i64_extend_i32_u); }
  toF(w) { if (w === 8) this.c.op(OP.f64_reinterpret_i64); else this.c.op(OP.i32_wrap_i64).op(OP.f32_reinterpret_i32); }
  fromF(w) { if (w === 8) this.c.op(OP.i64_reinterpret_f64); else this.c.op(OP.i32_reinterpret_f32).op(OP.i64_extend_i32_u); }
  /** Push whether local `l` holds the bits of a NaN of w bytes. */
  isNaN(l, w) {
    this.c.localGet(l).i64Const(w === 8 ? 0x7fffffffffffffffn : 0x7fffffff).op(OP.i64_and)
      .i64Const(w === 8 ? 0x7ff0000000000000n : 0x7f800000).op(OP.i64_gt_u);
  }
  /** Push lane 0 of the xmm/m32/m64 source as an i64 (its address computed and checked already). */
  fsrc(insn, w) { if (insn.mod === 3) { this.xget(insn.rm); this.lane0(w); } else this.load(w); }
  /** Replace lane 0 of xmm `reg` with the i64 `value()` pushes. */
  setLane0(reg, w, value) {
    this.xset(reg, () => {
      this.xget(reg); value();
      if (w === 8) this.c.simd('i64x2_replace_lane', 0); else this.c.op(OP.i32_wrap_i64).simd('i32x4_replace_lane', 0);
    });
  }

  /** Scalar SSE arithmetic, comparisons and conversions; false if the instruction is not one. */
  float(insn) {
    const c = this.c;
    const op = insn.opcode, pfx = insn.mandatory, reg = insn.reg;
    const scalar = pfx === 0xf2 || pfx === 0xf3, w = pfx === 0xf2 || pfx === 0x66 ? 8 : 4;
    const F64 = { 0x58: OP.f64_add, 0x59: OP.f64_mul, 0x5c: OP.f64_sub, 0x5e: OP.f64_div, 0x51: OP.f64_sqrt, 0x5d: OP.f64_lt, 0x5f: OP.f64_gt };
    const F32 = { 0x58: OP.f32_add, 0x59: OP.f32_mul, 0x5c: OP.f32_sub, 0x5e: OP.f32_div, 0x51: OP.f32_sqrt, 0x5d: OP.f32_lt, 0x5f: OP.f32_gt };
    if (scalar && F64[op]) { // addsd, subsd, mulsd, divsd, sqrtsd, minsd, maxsd and their ss forms
      if (insn.mod !== 3) this.ea(insn, w);
      this.defaultMxcsr();
      this.xget(reg); this.lane0(w); c.localSet(A);
      this.fsrc(insn, w); c.localSet(B);
      const fop = (w === 8 ? F64 : F32)[op];
      if (op === 0x5d || op === 0x5f) { // the first operand if it is less (greater), else the second, NaN or not
        c.localGet(A).localGet(B).localGet(A); this.toF(w); c.localGet(B); this.toF(w); c.op(fop).op(OP.select).localSet(RES);
      } else {
        if (op !== 0x51) { c.localGet(A); this.toF(w); }
        c.localGet(B); this.toF(w); c.op(fop); this.fromF(w); c.localSet(RES);
        // NaNs: the first operand's, else the second's, made quiet; else the default NaN for an invalid operation.
        const quiet = (l) => c.localGet(l).i64Const(w === 8 ? 0x0008000000000000n : 0x00400000).op(OP.i64_or);
        c.i64Const(w === 8 ? 0xfff8000000000000n : 0xffc00000).localGet(RES); this.isNaN(RES, w); c.op(OP.select).localSet(RES);
        quiet(B); c.localGet(RES); this.isNaN(B, w); c.op(OP.select).localSet(RES);
        if (op !== 0x51) { quiet(A); c.localGet(RES); this.isNaN(A, w); c.op(OP.select).localSet(RES); }
      }
      this.setLane0(reg, w, () => c.localGet(RES));
      return true;
    }
    if ((op === 0x2e || op === 0x2f) && !scalar) { // ucomis, comis: ZF, PF and CF; OF, AF and SF clear
      if (insn.mod !== 3) this.ea(insn, w);
      this.xget(reg); this.lane0(w); c.localSet(A);
      this.fsrc(insn, w); c.localSet(B);
      const cmp = (f) => { c.localGet(A); this.toF(w); c.localGet(B); this.toF(w); c.op(f); };
      this.isNaN(A, w); this.isNaN(B, w); c.op(OP.i32_or).localSet(OVF); // unordered
      c.localGet(OVF); cmp(w === 8 ? OP.f64_lt : OP.f32_lt); c.op(OP.i32_or);                                       // CF
      c.localGet(OVF); cmp(w === 8 ? OP.f64_eq : OP.f32_eq); c.op(OP.i32_or).i32Const(6).op(OP.i32_shl).op(OP.i32_or); // ZF
      c.localGet(OVF).i32Const(2).op(OP.i32_shl).op(OP.i32_or);                                                      // PF
      c.localGet(this.F).i32Const(~(CF | PF | AF | ZF | SF | OF)).op(OP.i32_and).op(OP.i32_or).localSet(this.F);
      return true;
    }
    if (op === 0x2a && scalar) { // cvtsi2sd, cvtsi2ss
      const size = insn.rexW ? 8 : 4;
      const s = this.rm(insn, size);
      s.prepare();
      this.defaultMxcsr();
      this.setLane0(reg, w, () => {
        s.read();
        if (size === 4) c.op(OP.i32_wrap_i64);
        c.op(w === 8 ? (size === 8 ? OP.f64_convert_i64_s : OP.f64_convert_i32_s) : (size === 8 ? OP.f32_convert_i64_s : OP.f32_convert_i32_s));
        this.fromF(w);
      });
      return true;
    }
    if ((op === 0x2c || op === 0x2d) && scalar) { // cvttsd2si, cvtsd2si and their ss forms: out of range or NaN gives the indefinite integer
      const bits = insn.rexW ? 64 : 32;
      if (insn.mod !== 3) this.ea(insn, w);
      if (op === 0x2d) this.defaultMxcsr();
      this.fsrc(insn, w); this.toF(w);
      if (w === 4) c.op(OP.f64_promote_f32);
      if (op === 0x2d) c.op(OP.f64_nearest);
      c.op(OP.i64_reinterpret_f64).localSet(T);
      const x = () => c.localGet(T).op(OP.f64_reinterpret_i64);
      this.setReg(reg, bits / 8, insn, () => {
        // In range when it truncates into [-2^(bits-1), 2^(bits-1)): above -2^31 - 1 (32 bits) or the
        // double below -2^63 (64 bits), and below 2^(bits-1).
        x(); c.f64Const(bits === 64 ? -9223372036854777856 : -2147483649).op(OP.f64_gt);
        x(); c.f64Const(2 ** (bits - 1)).op(OP.f64_lt).op(OP.i32_and);
        c.if('i64'); x(); c.op(bits === 64 ? OP.i64_trunc_f64_s : OP.i32_trunc_f64_s); if (bits === 32) c.op(OP.i64_extend_i32_u);
        c.else().i64Const(bits === 64 ? -0x8000000000000000n : 0x80000000).end();
      });
      return true;
    }
    return false;
  }
}
