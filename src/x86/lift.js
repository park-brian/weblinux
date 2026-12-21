// The block lifter: one basic block of x86-64 as one WebAssembly function.
//
// The function takes the byte offset of a CPU record (record.js) in the
// memory it imports, loads the general registers and flags into locals, runs
// the block's instructions on them, stores them back with the next rip, and
// returns (instructions completed << 2) | exit status. Its semantics are
// those of the interpreter (cpu.js), case by case, flags included: the region
// check (step 3.5) compares the two.
//
// A block ends after its first control transfer, or before the first
// instruction the lifter does not handle, which the interpreter then runs.
// Every memory access checks its address against the address space's range
// (and the end of the memory) before the instruction changes anything, and
// exits with EXIT.FAULT and that instruction's rip instead of trapping, so
// the interpreter runs it and raises the fault precisely. Translated code does
// not check page permissions: an unmapped page inside the range reads as zero
// and a read-only page can be written (checked code, milestone 6).

import { Module, Code, OP } from '../wasm/encode.js';
import { MAP_1BYTE, MAP_0F } from './decode.js';
import { R, EXIT } from './record.js';
import { BIAS } from '../wasm-memory.js';

const M64 = 0xffffffffffffffffn;
const MASK = [0n, 0xffn, 0xffffn, 0n, 0xffffffffn, 0n, 0n, 0n, M64];
const USER_LIMIT = 0x800000000000n;
const CF = 0x1, PF = 0x4, AF = 0x10, ZF = 0x40, SF = 0x80, OF = 0x800;
const SZP = SF | ZF | PF;
const RSP = 4, RBP = 5, RAX = 0, RDX = 2;

/** The most instructions in one region. */
export const MAX_BLOCK = 256;

// Locals. Parameter 0 is the record's offset.
const REC = 0;
const G = (n) => 1 + n;          // rax..r15, i64
const F = 17;                     // flags, i32
const A = 18, B = 19, RES = 20, ADDR = 21, T = 22, RIP = 23; // i64
const RET = 24;                   // i32, the return value
const SPAN = 25;                  // i64, addresses [lo, lo + SPAN) are in range
const LOCALS = [...Array(16).fill('i64'), 'i32', 'i64', 'i64', 'i64', 'i64', 'i64', 'i64', 'i32', 'i64'];

/**
 * Whether an instruction transfers control, so the next one starts a block.
 * The interpreter uses this to count executions per block start.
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

class Unsupported extends Error {}
const unsupported = () => { throw new Unsupported(); };

/**
 * Lift the block at `rip`.
 * @param {number} rip
 * @param {(rip: number) => object|null} fetch decoded instruction at an address, or null if it cannot be fetched
 * @returns {{bytes: Uint8Array, count: number, len: number, key: string} | null} the module (importing
 *   memory `m.mem` and i64 globals `m.lo`, `m.hi`, exporting `run`), the instructions and bytes it
 *   covers, and a cache key; null if the first instruction is not handled
 */
export function liftBlock(rip, fetch) {
  const c = new Code();
  const lifter = new Lifter(c);
  let at = rip, count = 0;
  const key = [rip.toString(16)];
  // Entry: registers and flags from the record, and the span of valid addresses.
  for (let n = 0; n < 16; n++) c.localGet(REC).mem('i64_load', R.GPR + 8 * n).localSet(G(n));
  c.localGet(REC).mem('i32_load', R.FLAGS).localSet(F);
  // SPAN = min(hi, BIAS + memory bytes) - lo
  c.globalGet(1).memorySize().op(OP.i64_extend_i32_u).i64Const(16).op(OP.i64_shl).i64Const(BIAS).op(OP.i64_add).localTee(T)
    .globalGet(1).localGet(T).op(OP.i64_lt_u).op(OP.select).globalGet(0).op(OP.i64_sub).localSet(SPAN);
  c.block(); // $exit
  let ended = false;
  while (count < MAX_BLOCK) {
    const insn = fetch(at);
    if (!insn) break;
    const mark = c.b.length;
    lifter.k = count;
    lifter.rip = at;
    lifter.next = at + insn.len;
    try {
      lifter.insn(insn);
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      c.b.length = mark;
      break;
    }
    key.push(Array.from(insn.bytes, (b) => b.toString(16).padStart(2, '0')).join(''));
    count++;
    at += insn.len;
    if (endsBlock(insn)) { ended = true; break; }
  }
  if (!count) return null;
  // Falling out of the last instruction: RIP was set by a control transfer, or is the next instruction.
  if (!ended) c.i64Const(at).localSet(RIP);
  c.i32Const((count << 2) | EXIT.NEXT).localSet(RET);
  c.end();
  // Exit: everything back to the record.
  for (let n = 0; n < 16; n++) c.localGet(REC).localGet(G(n)).mem('i64_store', R.GPR + 8 * n);
  c.localGet(REC).localGet(F).mem('i32_store', R.FLAGS);
  c.localGet(REC).localGet(RIP).mem('i64_store', R.RIP);
  c.localGet(REC).localGet(RET).i32Const(3).op(OP.i32_and).mem('i32_store', R.STATUS);
  c.localGet(RET);

  const m = new Module();
  m.importMemory('m', 'mem', { min: 1, max: 65535 });
  m.importGlobal('m', 'lo', 'i64');
  m.importGlobal('m', 'hi', 'i64');
  const f = m.func(m.type(['i32'], ['i32']), LOCALS.slice(), c);
  m.export('run', 'func', f);
  return { bytes: m.bytes(), count, len: at - rip, key: key.join(' ') };
}

/** Emits one instruction at a time into a Code, inside the function's exit block. */
class Lifter {
  constructor(c) {
    this.c = c;
    this.depth = 0;  // blocks open inside $exit
    this.k = 0;      // instructions completed before this one
    this.rip = 0;
    this.next = 0;
  }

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
    this.c.i64Const(rip).localSet(RIP).i32Const((done << 2) | status).localSet(RET).br(this.depth);
  }

  /** Exit with FAULT, before this instruction, if [ADDR, ADDR + size) is out of range. */
  check(size) {
    const c = this.c;
    c.localGet(ADDR).globalGet(0).op(OP.i64_sub).localGet(SPAN).i64Const(size).op(OP.i64_sub).op(OP.i64_gt_u).if();
    this.depth++;
    this.exit(this.rip, this.k, EXIT.FAULT);
    this.depth--;
    c.end();
  }

  /** Compute the memory operand's address into ADDR and check it for `size` bytes. */
  ea(insn, size) {
    const c = this.c;
    if (insn.adsize) unsupported();
    if (insn.ripRel) c.i64Const(BigInt(this.next) + BigInt(insn.disp));
    else {
      c.i64Const(insn.disp);
      if (insn.base >= 0) c.localGet(G(insn.base)).op(OP.i64_add);
      if (insn.index >= 0) {
        c.localGet(G(insn.index));
        if (insn.scale) c.i64Const(insn.scale).op(OP.i64_shl);
        c.op(OP.i64_add);
      }
    }
    if (insn.seg === 'fs' || insn.seg === 'gs') c.localGet(REC).mem('i64_load', insn.seg === 'fs' ? R.FS_BASE : R.GS_BASE).op(OP.i64_add);
    c.localSet(ADDR);
    this.check(size);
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
   * its value and `write` stores one.
   */
  rm(insn, size) {
    if (insn.mod === 3) {
      return { prepare() {}, read: () => this.getReg(insn.rm, size, insn), write: (v) => this.setReg(insn.rm, size, insn, v) };
    }
    return { prepare: () => this.ea(insn, size), read: () => this.load(size), write: (v) => this.store(size, v) };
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
    const bit = (n) => { c.localGet(F).i32Const(n).op(OP.i32_shr_u).i32Const(1).op(OP.i32_and); };
    switch (cc >> 1) {
      case 0: bit(11); break;
      case 1: c.localGet(F).i32Const(1).op(OP.i32_and); break;
      case 2: bit(6); break;
      case 3: c.localGet(F).i32Const(CF | ZF).op(OP.i32_and).i32Const(0).op(OP.i32_ne); break;
      case 4: bit(7); break;
      case 5: bit(2); break;
      case 6: bit(7); bit(11); c.op(OP.i32_xor); break;
      case 7: bit(7); bit(11); c.op(OP.i32_xor); bit(6); c.op(OP.i32_or); break;
    }
    if (cc & 1) c.i32Const(1).op(OP.i32_xor);
  }

  /**
   * ALU op 0..7 (add, or, adc, sbb, and, sub, xor, cmp) on A and B at `size`:
   * RES and F as alu() in cpu.js leaves them.
   */
  alu(op, size) {
    const c = this.c;
    const carry = () => c.localGet(F).i32Const(1).op(OP.i32_and).op(OP.i64_extend_i32_u);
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
    const logic = op === 1 || op === 4 || op === 6;
    // CF, computed before F changes (adc and sbb read the old carry).
    if (!logic) {
      switch (op) {
        case 0: c.localGet(RES).localGet(A).op(OP.i64_lt_u); break;
        case 2: c.localGet(RES).localGet(A).op(OP.i64_le_u).localGet(RES).localGet(A).op(OP.i64_lt_u)
          .localGet(F).i32Const(1).op(OP.i32_and).op(OP.select); break;
        case 3: c.localGet(A).localGet(B).op(OP.i64_le_u).localGet(A).localGet(B).op(OP.i64_lt_u)
          .localGet(F).i32Const(1).op(OP.i32_and).op(OP.select); break;
        default: c.localGet(A).localGet(B).op(OP.i64_lt_u);
      }
      // OF
      if (op === 0 || op === 2) c.localGet(A).localGet(RES).op(OP.i64_xor).localGet(B).localGet(RES).op(OP.i64_xor).op(OP.i64_and);
      else c.localGet(A).localGet(B).op(OP.i64_xor).localGet(A).localGet(RES).op(OP.i64_xor).op(OP.i64_and);
      this.signBit(size, 11);
      c.op(OP.i32_or);
      this.af();
      c.op(OP.i32_or);
    } else {
      c.i32Const(0);
    }
    this.szp(size);
    c.op(OP.i32_or).localGet(F).i32Const(~(CF | OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(F);
  }

  /** F's SZP from RES, CF from the i32 `cf()` pushes, OF from `of()`, AF cleared: shifts and imul. */
  shiftFlags(size, cf, of) {
    const c = this.c;
    cf();
    of();
    c.i32Const(11).op(OP.i32_shl).op(OP.i32_or);
    this.szp(size);
    c.op(OP.i32_or).localGet(F).i32Const(~(CF | OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(F);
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
    c.localSet(RET); // scratch: the overflow bit
    this.shiftFlags(size, () => c.localGet(RET), () => c.localGet(RET));
  }

  /** Push `v` to the stack (the address checked first, then RSP changes). */
  push(value) {
    const c = this.c;
    c.localGet(G(RSP)).i64Const(8).op(OP.i64_sub).localSet(ADDR);
    this.check(8);
    this.store(8, value);
    c.localGet(ADDR).localSet(G(RSP));
  }

  /** A control transfer to the i64 `target()` pushes: exits with FALLBACK at this instruction if it is not a user address. */
  jumpTo(target) {
    const c = this.c;
    target();
    c.localTee(RIP).i64Const(USER_LIMIT).op(OP.i64_ge_u).if();
    this.depth++;
    this.exit(this.rip, this.k, EXIT.FALLBACK);
    this.depth--;
    c.end();
  }

  /** A relative jump target, known when lifting. */
  rel(insn) {
    const t = BigInt(this.next) + insn.imm;
    if (t < 0n || t >= USER_LIMIT) unsupported();
    return t;
  }

  // ---- instructions ----

  insn(insn) {
    if (insn.vex || insn.map === -1) unsupported();
    if (insn.map === MAP_1BYTE) return this.op1(insn);
    if (insn.map === MAP_0F) return this.op0F(insn);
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
          const d = this.rm(insn, size);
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
      case 0x78: case 0x79: case 0x7a: case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f: {
        const t = this.rel(insn);
        c.i64Const(t).i64Const(this.next);
        this.cond(op & 15);
        c.op(OP.select).localSet(RIP);
        return;
      }
      case 0x80: case 0x81: case 0x83: {
        const size = op === 0x80 ? 1 : sz;
        const aop = insn.reg & 7;
        const d = this.rm(insn, size);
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
        const d = this.rm(insn, size);
        d.prepare(); d.read(); c.localSet(T);
        d.write(() => this.getReg(insn.reg, size, insn));
        this.setReg(insn.reg, size, insn, () => c.localGet(T));
        return;
      }
      case 0x91: case 0x92: case 0x93: case 0x94: case 0x95: case 0x96: case 0x97: { // xchg r, rax
        const n = (op & 7) | (insn.rexB << 3);
        this.getReg(n, sz, insn); c.localSet(T);
        this.setReg(n, sz, insn, () => this.getReg(RAX, sz, insn));
        this.setReg(RAX, sz, insn, () => c.localGet(T));
        return;
      }
      case 0x88: case 0x89: {
        const size = op === 0x88 ? 1 : sz;
        const d = this.rm(insn, size);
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
        if (insn.mod === 3 || insn.adsize) unsupported();
        this.setReg(insn.reg, sz, insn, () => {
          if (insn.ripRel) { c.i64Const(BigInt(this.next) + BigInt(insn.disp)); return; }
          c.i64Const(insn.disp);
          if (insn.base >= 0) c.localGet(G(insn.base)).op(OP.i64_add);
          if (insn.index >= 0) {
            c.localGet(G(insn.index));
            if (insn.scale) c.i64Const(insn.scale).op(OP.i64_shl);
            c.op(OP.i64_add);
          }
        });
        return;
      }
      case 0x90:
        if (insn.rexB) unsupported(); // xchg r8, rax
        return;
      case 0x98: // cbw / cwde / cdqe
        this.setReg(RAX, sz, insn, () => { this.getReg(RAX, sz / 2, insn); this.sext(sz / 2); });
        return;
      case 0x99: // cwd / cdq / cqo
        this.setReg(RDX, sz, insn, () => { c.i64Const(0); this.getReg(RAX, sz, insn); this.signBit(sz, 0); c.op(OP.i64_extend_i32_u).op(OP.i64_sub); });
        return;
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
      case 0xc0: case 0xc1: case 0xd0: case 0xd1:
        return this.shift(insn, op & 1 ? sz : 1, op <= 0xc1 ? Number(insn.imm & 0xffn) : 1);
      case 0xc3: // ret
        c.localGet(G(RSP)).localSet(ADDR);
        this.check(8);
        this.jumpTo(() => this.load(8));
        c.localGet(G(RSP)).i64Const(8).op(OP.i64_add).localSet(G(RSP));
        return;
      case 0xc6: case 0xc7: {
        if ((insn.reg & 7) !== 0) unsupported();
        const size = op === 0xc6 ? 1 : sz;
        const d = this.rm(insn, size);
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
        const t = this.rel(insn);
        this.push(() => c.i64Const(this.next));
        c.i64Const(t).localSet(RIP);
        return;
      }
      case 0xe9: case 0xeb:
        c.i64Const(this.rel(insn)).localSet(RIP);
        return;
      case 0xf6: case 0xf7: {
        const size = op === 0xf6 ? 1 : sz;
        const d = this.rm(insn, size);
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
        unsupported();
      }
      // eslint-disable-next-line no-fallthrough
      case 0xfe: case 0xff: {
        const r = insn.reg & 7;
        const size = op === 0xfe ? 1 : sz;
        if (r === 0 || r === 1) {
          const d = this.rm(insn, size);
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
          c.op(OP.i32_or).localGet(F).i32Const(~(OF | AF | SZP)).op(OP.i32_and).op(OP.i32_or).localSet(F);
          d.write(() => c.localGet(RES));
          return;
        }
        if (op === 0xfe) unsupported();
        if (r === 2 || r === 4) { // call / jmp r/m64
          const s = this.rm(insn, 8);
          s.prepare(); s.read(); c.localSet(T);
          if (r === 2) { c.localGet(G(RSP)).i64Const(8).op(OP.i64_sub).localSet(ADDR); this.check(8); }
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
        unsupported();
      }
    }
    unsupported();
  }

  /** rol, ror, shl, shr, sal, sar by a constant count. */
  shift(insn, size, count) {
    const c = this.c;
    const op = insn.reg & 7;
    if (op === 2 || op === 3) unsupported(); // rcl, rcr
    const d = this.rm(insn, size);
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
      const bitOfRes = (b) => { c.localGet(RES).i64Const(b).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32Const(1).op(OP.i32_and); };
      if (op === 0) { bitOfRes(0); bitOfRes(0); bitOfRes(bits - 1); } // cf = bit 0; of = msb ^ cf
      else { bitOfRes(bits - 1); bitOfRes(bits - 1); bitOfRes(bits - 2); } // cf = msb; of = msb ^ next
      c.op(OP.i32_xor).i32Const(11).op(OP.i32_shl).op(OP.i32_or);
      c.localGet(F).i32Const(~(CF | OF)).op(OP.i32_and).op(OP.i32_or).localSet(F);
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
    if (op >= 0x40 && op <= 0x4f) { // cmovcc: the source is read (and may fault) whatever the condition
      const s = this.rm(insn, sz);
      s.prepare();
      this.setReg(insn.reg, sz, insn, () => { s.read(); this.getReg(insn.reg, sz, insn); this.cond(op & 15); c.op(OP.select); });
      return;
    }
    if (op >= 0x80 && op <= 0x8f) {
      const t = this.rel(insn);
      c.i64Const(t).i64Const(this.next);
      this.cond(op & 15);
      c.op(OP.select).localSet(RIP);
      return;
    }
    if (op >= 0x90 && op <= 0x9f) {
      const d = this.rm(insn, 1);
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
    }
    unsupported();
  }
}
