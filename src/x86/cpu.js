// Reference interpreter for user-mode x86-64.
//
// This is the specification the translator is tested against, so it favours
// clarity over speed: 64-bit values are BigInts, flags are computed eagerly,
// and each instruction is one case in a switch. Instructions that are not yet
// implemented raise SIGILL with an `unimplemented` marker, which the bulk run
// tool counts so the next instruction to implement is always the most common
// missing one.

import { decode, MAP_1BYTE, MAP_0F, MAP_0F38, MAP_0F3A } from './decode.js';
import { Fault, PROT_EXEC, PAGE_SIZE } from '../memory.js';
import { execSSE } from './sse.js';

export const CF = 0x1, PF = 0x4, AF = 0x10, ZF = 0x40, SF = 0x80, TF = 0x100, IF = 0x200, DF = 0x400, OF = 0x800;
// Flags user code can change with popf.
const POPF_MASK = CF | PF | AF | ZF | SF | TF | DF | OF | 0x40000 /* AC */ | 0x200000 /* ID */;

const M64 = 0xffffffffffffffffn;
const MASK = [0n, 0xffn, 0xffffn, 0n, 0xffffffffn, 0n, 0n, 0n, M64];
const SIGN = [0n, 0x80n, 0x8000n, 0n, 0x80000000n, 0n, 0n, 0n, 0x8000000000000000n];
const BITS = [0n, 8n, 16n, 0n, 32n, 0n, 0n, 0n, 64n];

const PARITY = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let p = 1;
  for (let b = i; b; b >>= 1) p ^= b & 1;
  PARITY[i] = p ? PF : 0;
}

const USER_LIMIT = 0x800000000000n;

export const REG_NAMES = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'];
export const RAX = 0, RCX = 1, RDX = 2, RBX = 3, RSP = 4, RBP = 5, RSI = 6, RDI = 7;

class Unimplemented extends Fault {
  constructor(insn, bytes, rip) {
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
    super('SIGILL', rip, `unimplemented instruction at 0x${rip.toString(16)}: ${hex}`);
    this.unimplemented = opcodeKey(insn);
  }
}

/** A stable name for an opcode, used to group unimplemented instructions. */
export function opcodeKey(insn) {
  const map = ['', '0f ', '0f38 ', '0f3a '][insn.map] ?? `map${insn.map} `;
  const enc = insn.vex === 4 ? 'evex ' : insn.vex === 5 ? 'xop ' : insn.vex ? 'vex ' : '';
  const pfx = insn.mandatory ? insn.mandatory.toString(16) + ' ' : '';
  let key = `${enc}${pfx}${map}${insn.opcode.toString(16).padStart(2, '0')}`;
  if (insn.hasModrm && GROUP_OPCODES.has(`${insn.map}:${insn.opcode}`)) key += ` /${insn.reg & 7}`;
  return key;
}
const GROUP_OPCODES = new Set(['0:128', '0:129', '0:131', '0:192', '0:193', '0:208', '0:209', '0:210', '0:211', '0:246', '0:247', '0:254', '0:255', '0:143', '0:198', '0:199',
  '1:0', '1:1', '1:24', '1:113', '1:114', '1:115', '1:174', '1:186', '1:199',
  ...[0xd8, 0xd9, 0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf].map((o) => `0:${o}`)]);

export class CPU {
  /**
   * @param {import('../memory.js').Memory} mem
   */
  constructor(mem) {
    this.mem = mem;
    this.r = new Array(16).fill(0n);
    this.rip = 0;
    this.flags = 0x202;
    this.fsBase = 0n;
    this.gsBase = 0n;
    this.xmmBuf = new ArrayBuffer(16 * 16);
    this.xmm = new Uint8Array(this.xmmBuf);
    this.xmm32 = new Uint32Array(this.xmmBuf);
    this.xmm64 = new BigUint64Array(this.xmmBuf);
    this.xmmF32 = new Float32Array(this.xmmBuf);
    this.xmmF64 = new Float64Array(this.xmmBuf);
    this.mxcsr = 0x1f80;
    this.fpuCw = 0x37f;
    this.insnCount = 0;
    /** Called for `syscall`. Returns nothing; must set rax. */
    this.onSyscall = null;
    /** Called for cpuid with (leaf, subleaf); returns [eax, ebx, ecx, edx] or null for the default. */
    this.onCpuid = null;
    this.cache = new Map();
    this.cachedPages = new Set();
    mem.onCodeWrite = (page) => this.invalidatePage(page);
    this.tmp = new Uint8Array(16);
    this.tmp2 = new Uint8Array(16);
  }

  invalidatePage(page) {
    if (!this.cachedPages.has(page)) return;
    for (const addr of this.cache.keys()) if (Math.floor(addr / PAGE_SIZE) === page) this.cache.delete(addr);
    this.cachedPages.delete(page);
  }

  /** Drop every cached decoding (after munmap or mprotect). */
  flushCache() {
    this.cache.clear();
    this.cachedPages.clear();
  }

  // ---- fetch and decode ----

  fetch(rip) {
    let insn = this.cache.get(rip);
    if (insn) return insn;
    const buf = this.tmp;
    let n = 0;
    try {
      for (; n < 15; n++) buf[n] = this.mem.pageData(rip + n, PROT_EXEC)[(rip + n) & (PAGE_SIZE - 1)];
    } catch (e) {
      if (n === 0) throw new Fault('SIGSEGV', rip, `instruction fetch from 0x${rip.toString(16)}`);
    }
    insn = decode(buf, 0, n);
    if (insn.invalid) {
      if (insn.len >= n && n < 15) throw new Fault('SIGSEGV', rip + n, `instruction at 0x${rip.toString(16)} runs into an unmapped page`);
      throw new Fault('SIGILL', rip, `invalid instruction at 0x${rip.toString(16)}`);
    }
    insn.bytes = buf.slice(0, insn.len);
    this.cache.set(rip, insn);
    this.cachedPages.add(Math.floor(rip / PAGE_SIZE));
    return insn;
  }

  /** Execute one instruction. */
  step() {
    const rip = this.rip;
    const insn = this.fetch(rip);
    this.rip = rip + insn.len;
    this.insnCount++;
    try {
      this.exec(insn, rip);
    } catch (e) {
      // A faulting instruction leaves rip pointing at itself, as on hardware.
      if (e instanceof Fault) this.rip = rip;
      throw e;
    }
  }

  // ---- registers ----

  getReg(n, size, insn) {
    if (size === 8) return this.r[n];
    if (size === 1 && n >= 4 && n < 8 && !insn.rex && !insn.vex) return (this.r[n - 4] >> 8n) & 0xffn;
    return this.r[n] & MASK[size];
  }

  setReg(n, size, v, insn) {
    switch (size) {
      case 8: this.r[n] = v & M64; return;
      case 4: this.r[n] = v & 0xffffffffn; return;
      case 2: this.r[n] = (this.r[n] & ~0xffffn) | (v & 0xffffn); return;
      case 1:
        if (n >= 4 && n < 8 && !insn.rex && !insn.vex) {
          const h = n - 4;
          this.r[h] = (this.r[h] & ~0xff00n) | ((v & 0xffn) << 8n);
        } else {
          this.r[n] = (this.r[n] & ~0xffn) | (v & 0xffn);
        }
    }
  }

  // ---- memory operands ----

  ea(insn) {
    let a;
    if (insn.ripRel) a = BigInt(this.rip) + BigInt(insn.disp);
    else {
      a = BigInt(insn.disp);
      if (insn.base >= 0) a += this.r[insn.base];
      if (insn.index >= 0) a += this.r[insn.index] << BigInt(insn.scale);
    }
    if (insn.adsize) a &= 0xffffffffn;
    if (insn.seg === 'fs') a += this.fsBase;
    else if (insn.seg === 'gs') a += this.gsBase;
    return this.addr(a);
  }

  /** Convert a guest address to a number, faulting on non-user addresses. */
  addr(a) {
    a &= M64;
    if (a >= USER_LIMIT) throw new Fault('SIGSEGV', null, `access to non-user address 0x${a.toString(16)}`);
    return Number(a);
  }

  readRM(insn, size) {
    if (insn.mod === 3) return this.getReg(insn.rm, size, insn);
    return this.mem.read(this.ea(insn), size);
  }

  writeRM(insn, size, v) {
    if (insn.mod === 3) this.setReg(insn.rm, size, v, insn);
    else this.mem.write(this.ea(insn), size, v & MASK[size]);
  }

  push(v) {
    const sp = (this.r[RSP] - 8n) & M64;
    this.mem.write64(this.addr(sp), v & M64);
    this.r[RSP] = sp;
  }

  pop() {
    const v = this.mem.read64(this.addr(this.r[RSP]));
    this.r[RSP] = (this.r[RSP] + 8n) & M64;
    return v;
  }

  // ---- flags ----

  setSZP(size, r) {
    let f = this.flags & ~(SF | ZF | PF);
    if (r === 0n) f |= ZF;
    if (r & SIGN[size]) f |= SF;
    f |= PARITY[Number(r & 0xffn)];
    this.flags = f;
  }

  setFlag(bit, on) {
    if (on) this.flags |= bit; else this.flags &= ~bit;
  }

  cond(cc) {
    const f = this.flags;
    let t;
    switch (cc >> 1) {
      case 0: t = f & OF; break;
      case 1: t = f & CF; break;
      case 2: t = f & ZF; break;
      case 3: t = f & (CF | ZF); break;
      case 4: t = f & SF; break;
      case 5: t = f & PF; break;
      case 6: t = !(f & SF) !== !(f & OF); break;
      case 7: t = (f & ZF) || (!(f & SF) !== !(f & OF)); break;
    }
    return (cc & 1) ? !t : !!t;
  }

  // ---- arithmetic ----

  /** ALU op 0..7 = add, or, adc, sbb, and, sub, xor, cmp. Returns the result (cmp returns null). */
  alu(op, size, a, b) {
    const m = MASK[size], s = SIGN[size];
    let r, cf, of;
    switch (op) {
      case 0: // add
        r = (a + b) & m; cf = r < a; of = ((a ^ r) & (b ^ r) & s) !== 0n; break;
      case 2: { // adc
        const c = this.flags & CF ? 1n : 0n;
        r = (a + b + c) & m; cf = c ? r <= a : r < a; of = ((a ^ r) & (b ^ r) & s) !== 0n; break;
      }
      case 3: { // sbb
        const c = this.flags & CF ? 1n : 0n;
        r = (a - b - c) & m; cf = c ? a <= b : a < b; of = ((a ^ b) & (a ^ r) & s) !== 0n; break;
      }
      case 5: case 7: // sub, cmp
        r = (a - b) & m; cf = a < b; of = ((a ^ b) & (a ^ r) & s) !== 0n; break;
      case 1: r = a | b; cf = false; of = false; break;
      case 4: r = a & b; cf = false; of = false; break;
      case 6: r = a ^ b; cf = false; of = false; break;
    }
    this.setSZP(size, r);
    let f = this.flags & ~(CF | OF | AF);
    if (cf) f |= CF;
    if (of) f |= OF;
    if (op === 0 || op === 2 || op === 3 || op === 5 || op === 7) f |= Number((a ^ b ^ r) & 0x10n);
    this.flags = f;
    return op === 7 ? null : r;
  }

  incdec(size, a, dec) {
    const m = MASK[size], s = SIGN[size];
    const r = dec ? (a - 1n) & m : (a + 1n) & m;
    this.setSZP(size, r);
    let f = this.flags & ~(OF | AF);
    if (dec ? r === s - 1n : r === s) f |= OF;
    f |= Number((a ^ 1n ^ r) & 0x10n);
    this.flags = f;
    return r;
  }

  /** Shift/rotate group: op 0..7 = rol, ror, rcl, rcr, shl, shr, sal, sar. */
  shift(op, size, a, count) {
    const bits = BITS[size], m = MASK[size], s = SIGN[size];
    count &= size === 8 ? 63 : 31;
    if (count === 0) return a;
    const c = BigInt(count);
    let r, cf, of;
    switch (op) {
      case 0: { // rol
        const n = c % bits;
        r = ((a << n) | (a >> ((bits - n) % bits))) & m;
        cf = (r & 1n) !== 0n;
        of = ((r & s) !== 0n) !== cf;
        this.flags = (this.flags & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        return r;
      }
      case 1: { // ror
        const n = c % bits;
        r = ((a >> n) | (a << ((bits - n) % bits))) & m;
        cf = (r & s) !== 0n;
        of = cf !== ((r & (s >> 1n)) !== 0n);
        this.flags = (this.flags & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        return r;
      }
      case 2: case 3: { // rcl, rcr: rotate through carry, bits+1 wide
        const n = count % (size === 1 ? 9 : size === 2 ? 17 : count + 1);
        r = a; let carry = this.flags & CF ? 1n : 0n;
        for (let i = 0; i < n; i++) {
          if (op === 2) { const out = (r & s) ? 1n : 0n; r = ((r << 1n) | carry) & m; carry = out; }
          else { const out = r & 1n; r = (r >> 1n) | (carry << (bits - 1n)); carry = out; }
        }
        cf = carry !== 0n;
        of = op === 2 ? (((r & s) !== 0n) !== cf) : (((r & s) !== 0n) !== ((r & (s >> 1n)) !== 0n));
        this.flags = (this.flags & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
        return r;
      }
      case 4: case 6: // shl
        r = (a << c) & m;
        cf = c <= bits ? ((a >> (bits - c)) & 1n) !== 0n : false;
        of = ((r & s) !== 0n) !== cf;
        break;
      case 5: // shr
        r = a >> c;
        cf = ((a >> (c - 1n)) & 1n) !== 0n;
        of = (a & s) !== 0n;
        break;
      case 7: { // sar
        const sa = BigInt.asIntN(Number(bits), a);
        r = (sa >> c) & m;
        cf = ((sa >> (c - 1n)) & 1n) !== 0n;
        of = false;
        break;
      }
    }
    this.setSZP(size, r);
    this.flags = (this.flags & ~(CF | OF | AF)) | (cf ? CF : 0) | (of ? OF : 0);
    return r;
  }

  // ---- branches ----

  jump(target) {
    this.rip = this.addr(target);
  }

  relTarget(insn) {
    return BigInt(this.rip) + insn.imm;
  }

  // ---- string instructions ----

  stringOp(insn, rip) {
    const op = insn.opcode;
    const size = (op & 1) === 0 ? 1 : insn.opsz;
    const step = BigInt(this.flags & DF ? -size : size);
    const rep = insn.rep;
    const repCount = insn.adsize ? 0xffffffffn : M64;
    const adv = (n) => { this.r[n] = (this.r[n] + step) & M64; };
    const src = () => this.addr((insn.seg === 'fs' ? this.fsBase : insn.seg === 'gs' ? this.gsBase : 0n) + this.r[RSI]);
    const dst = () => this.addr(this.r[RDI]);
    const once = () => {
      switch (op) {
        case 0xa4: case 0xa5: this.mem.write(dst(), size, this.mem.read(src(), size)); adv(RSI); adv(RDI); return true;
        case 0xaa: case 0xab: this.mem.write(dst(), size, this.r[RAX] & MASK[size]); adv(RDI); return true;
        case 0xac: case 0xad: this.setReg(RAX, size, this.mem.read(src(), size), insn); adv(RSI); return true;
        case 0xa6: case 0xa7: this.alu(7, size, this.mem.read(src(), size), this.mem.read(dst(), size)); adv(RSI); adv(RDI); return 'cmp';
        case 0xae: case 0xaf: this.alu(7, size, this.r[RAX] & MASK[size], this.mem.read(dst(), size)); adv(RDI); return 'cmp';
      }
    };
    if (!rep) { once(); return; }
    // Run the whole repetition here. Each iteration commits before the next
    // can fault, so a fault part-way leaves rcx/rsi/rdi exact and rip at the
    // instruction, which restarts it, as on hardware.
    while ((this.r[RCX] & repCount) !== 0n) {
      const kind = once();
      this.r[RCX] = insn.adsize ? (this.r[RCX] - 1n) & 0xffffffffn : (this.r[RCX] - 1n) & M64;
      if (kind === 'cmp') {
        const zf = (this.flags & ZF) !== 0;
        if (rep === 0xf3 && !zf) break;
        if (rep === 0xf2 && zf) break;
      }
    }
  }

  // ---- SSE helpers ----

  xmmOff(n) { return n * 16; }

  /** Read the xmm/m128 operand into this.tmp2 and return it. */
  readXmmRM(insn, size = 16) {
    const out = this.tmp2;
    if (insn.mod === 3) out.set(this.xmm.subarray(insn.rm * 16, insn.rm * 16 + 16));
    else {
      const a = this.ea(insn);
      out.fill(0);
      for (let i = 0; i < size; i++) out[i] = this.mem.read8(a + i);
    }
    return out;
  }

  writeXmmM(insn, src, size = 16) {
    if (insn.mod === 3) { this.xmm.set(src.subarray(0, 16), insn.rm * 16); return; }
    const a = this.ea(insn);
    this.mem.page(a, 2); this.mem.page(a + size - 1, 2);
    for (let i = 0; i < size; i++) this.mem.write8(a + i, src[i]);
  }

  alignCheck(insn) {
    if (insn.mod !== 3 && this.ea(insn) % 16 !== 0) throw new Fault('SIGSEGV', this.ea(insn), 'misaligned 16-byte access');
  }

  // ---- the instruction set ----

  exec(insn, rip) {
    if (insn.vex) throw new Unimplemented(insn, insn.bytes, rip);
    if (insn.map === MAP_1BYTE) return this.exec1(insn, rip);
    if (insn.map === MAP_0F) return this.exec0F(insn, rip);
    if (insn.map === MAP_0F38) return this.exec0F38(insn, rip);
    throw new Unimplemented(insn, insn.bytes, rip);
  }

  exec1(insn, rip) {
    const op = insn.opcode;
    const sz = insn.opsz;

    if (op < 0x40 && (op & 7) < 6) {
      const aop = op >> 3;
      let size, a, b, toReg = false;
      switch (op & 7) {
        case 0: size = 1; a = this.readRM(insn, 1); b = this.getReg(insn.reg, 1, insn); break;
        case 1: size = sz; a = this.readRM(insn, sz); b = this.getReg(insn.reg, sz, insn); break;
        case 2: size = 1; a = this.getReg(insn.reg, 1, insn); b = this.readRM(insn, 1); toReg = true; break;
        case 3: size = sz; a = this.getReg(insn.reg, sz, insn); b = this.readRM(insn, sz); toReg = true; break;
        case 4: size = 1; a = this.r[RAX] & 0xffn; b = insn.imm & 0xffn; break;
        case 5: size = sz; a = this.r[RAX] & MASK[sz]; b = insn.imm & MASK[sz]; break;
      }
      const r = this.alu(aop, size, a, b);
      if (r === null) return;
      if ((op & 7) >= 4) this.setReg(RAX, size, r, insn);
      else if (toReg) this.setReg(insn.reg, size, r, insn);
      else this.writeRM(insn, size, r);
      return;
    }

    switch (op) {
      case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57: {
        const n = (op & 7) | (insn.rexB << 3);
        if (insn.opsize) throw new Unimplemented(insn, insn.bytes, rip);
        this.push(this.r[n]);
        return;
      }
      case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        const n = (op & 7) | (insn.rexB << 3);
        if (insn.opsize) throw new Unimplemented(insn, insn.bytes, rip);
        this.r[n] = this.pop();
        return;
      }
      case 0x63: // movsxd
        this.setReg(insn.reg, sz, BigInt.asUintN(64, BigInt.asIntN(32, this.readRM(insn, 4))), insn);
        return;
      case 0x68: case 0x6a:
        this.push(insn.imm & M64);
        return;
      case 0x69: case 0x6b: { // imul r, r/m, imm
        const a = BigInt.asIntN(sz * 8, this.readRM(insn, sz));
        this.imulFlags(sz, a * insn.imm, insn.reg, insn);
        return;
      }
      case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76: case 0x77:
      case 0x78: case 0x79: case 0x7a: case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f:
        if (this.cond(op & 15)) this.jump(this.relTarget(insn));
        return;
      case 0x80: case 0x81: case 0x83: {
        const size = op === 0x80 ? 1 : sz;
        const r = this.alu(insn.reg & 7, size, this.readRM(insn, size), insn.imm & MASK[size]);
        if (r !== null) this.writeRM(insn, size, r);
        return;
      }
      case 0x84: case 0x85: {
        const size = op === 0x84 ? 1 : sz;
        this.alu(4, size, this.readRM(insn, size), this.getReg(insn.reg, size, insn));
        return;
      }
      case 0x86: case 0x87: {
        const size = op === 0x86 ? 1 : sz;
        const a = this.readRM(insn, size);
        const b = this.getReg(insn.reg, size, insn);
        this.writeRM(insn, size, b);
        this.setReg(insn.reg, size, a, insn);
        return;
      }
      case 0x88: this.writeRM(insn, 1, this.getReg(insn.reg, 1, insn)); return;
      case 0x89: this.writeRM(insn, sz, this.getReg(insn.reg, sz, insn)); return;
      case 0x8a: this.setReg(insn.reg, 1, this.readRM(insn, 1), insn); return;
      case 0x8b: this.setReg(insn.reg, sz, this.readRM(insn, sz), insn); return;
      case 0x8d: {
        if (insn.mod === 3) throw new Fault('SIGILL', rip, 'lea with register operand');
        let a;
        if (insn.ripRel) a = BigInt(this.rip) + BigInt(insn.disp);
        else {
          a = BigInt(insn.disp);
          if (insn.base >= 0) a += this.r[insn.base];
          if (insn.index >= 0) a += this.r[insn.index] << BigInt(insn.scale);
        }
        if (insn.adsize) a &= 0xffffffffn;
        this.setReg(insn.reg, sz, a & M64, insn);
        return;
      }
      case 0x8f: { // pop r/m
        const v = this.pop();
        try { this.writeRM(insn, 8, v); } catch (e) { this.r[RSP] = (this.r[RSP] - 8n) & M64; throw e; }
        return;
      }
      case 0x90:
        if (insn.rexB) { const t = this.r[8]; this.setReg(8, sz, this.r[RAX], insn); this.setReg(RAX, sz, t, insn); }
        return; // nop / pause
      case 0x91: case 0x92: case 0x93: case 0x94: case 0x95: case 0x96: case 0x97: {
        const n = (op & 7) | (insn.rexB << 3);
        const t = this.getReg(n, sz, insn);
        this.setReg(n, sz, this.getReg(RAX, sz, insn), insn);
        this.setReg(RAX, sz, t, insn);
        return;
      }
      case 0x98: // cbw / cwde / cdqe
        if (sz === 8) this.r[RAX] = BigInt.asUintN(64, BigInt.asIntN(32, this.r[RAX]));
        else if (sz === 4) this.setReg(RAX, 4, BigInt.asUintN(32, BigInt.asIntN(16, this.r[RAX] & 0xffffn)), insn);
        else this.setReg(RAX, 2, BigInt.asUintN(16, BigInt.asIntN(8, this.r[RAX] & 0xffn)), insn);
        return;
      case 0x99: { // cwd / cdq / cqo
        const neg = (this.r[RAX] & SIGN[sz]) !== 0n;
        this.setReg(RDX, sz, neg ? MASK[sz] : 0n, insn);
        return;
      }
      case 0x9c: this.push(BigInt(this.flags & ~(TF | 0x10000))); return; // pushf
      case 0x9d: this.flags = (this.flags & ~POPF_MASK) | (Number(this.pop() & 0xffffffffn) & POPF_MASK) | 2; return;
      case 0x9e: this.flags = (this.flags & ~0xd5) | (Number((this.r[RAX] >> 8n) & 0xffn) & 0xd5); return; // sahf
      case 0x9f: this.setReg(4, 1, BigInt((this.flags & 0xd5) | 2), { rex: 0 }); return; // lahf -> ah
      case 0xa8: this.alu(4, 1, this.r[RAX] & 0xffn, insn.imm & 0xffn); return;
      case 0xa9: this.alu(4, sz, this.r[RAX] & MASK[sz], insn.imm & MASK[sz]); return;
      case 0xa4: case 0xa5: case 0xa6: case 0xa7: case 0xaa: case 0xab: case 0xac: case 0xad: case 0xae: case 0xaf:
        this.stringOp(insn, rip);
        return;
      case 0xb0: case 0xb1: case 0xb2: case 0xb3: case 0xb4: case 0xb5: case 0xb6: case 0xb7:
        this.setReg((op & 7) | (insn.rexB << 3), 1, insn.imm, insn);
        return;
      case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc: case 0xbd: case 0xbe: case 0xbf:
        this.setReg((op & 7) | (insn.rexB << 3), sz, insn.imm & MASK[sz], insn);
        return;
      case 0xc0: case 0xc1: case 0xd0: case 0xd1: case 0xd2: case 0xd3: {
        const size = (op & 1) ? sz : 1;
        const count = op <= 0xc1 ? Number(insn.imm & 0xffn) : op <= 0xd1 ? 1 : Number(this.r[RCX] & 0xffn);
        const a = this.readRM(insn, size);
        const r = this.shift(insn.reg & 7, size, a, count);
        this.writeRM(insn, size, r);
        return;
      }
      case 0xc2: case 0xc3: {
        const t = this.pop();
        if (op === 0xc2) this.r[RSP] = (this.r[RSP] + (insn.imm & 0xffffn)) & M64;
        this.jump(t);
        return;
      }
      case 0xc6: this.writeRM(insn, 1, insn.imm & 0xffn); return;
      case 0xc7: this.writeRM(insn, sz, insn.imm & MASK[sz]); return;
      case 0xc9: // leave
        this.r[RSP] = this.r[RBP];
        this.r[RBP] = this.pop();
        return;
      case 0xcc: throw new Fault('SIGTRAP', rip, 'int3');
      case 0xe8: {
        const t = this.relTarget(insn);
        this.push(BigInt(this.rip));
        this.jump(t);
        return;
      }
      case 0xe9: case 0xeb: this.jump(this.relTarget(insn)); return;
      case 0xf4: throw new Fault('SIGSEGV', rip, 'hlt in user mode');
      case 0xf5: this.flags ^= CF; return;
      case 0xf6: case 0xf7: return this.group3(insn, op === 0xf6 ? 1 : sz, rip);
      case 0xf8: this.flags &= ~CF; return;
      case 0xf9: this.flags |= CF; return;
      case 0xfc: this.flags &= ~DF; return;
      case 0xfd: this.flags |= DF; return;
      case 0xfe: case 0xff: {
        const r = insn.reg & 7;
        const size = op === 0xfe ? 1 : sz;
        if (r === 0 || r === 1) { this.writeRM(insn, size, this.incdec(size, this.readRM(insn, size), r === 1)); return; }
        if (op === 0xfe) break;
        if (r === 2) { const t = this.readRM(insn, 8); this.push(BigInt(this.rip)); this.jump(t); return; }
        if (r === 4) { this.jump(this.readRM(insn, 8)); return; }
        if (r === 6) { this.push(this.readRM(insn, 8)); return; }
        break;
      }
    }
    throw new Unimplemented(insn, insn.bytes, rip);
  }

  imulFlags(size, product, dstReg, insn) {
    const r = BigInt.asUintN(size * 8, product);
    const overflow = BigInt.asIntN(size * 8, r) !== product;
    this.setReg(dstReg, size, r, insn);
    this.setSZP(size, r);
    this.flags = (this.flags & ~(CF | OF | AF)) | (overflow ? CF | OF : 0);
  }

  group3(insn, size, rip) {
    const m = MASK[size], bits = size * 8;
    switch (insn.reg & 7) {
      case 0: case 1: this.alu(4, size, this.readRM(insn, size), insn.imm & m); return;
      case 2: this.writeRM(insn, size, ~this.readRM(insn, size) & m); return;
      case 3: { // neg
        const a = this.readRM(insn, size);
        const r = this.alu(5, size, 0n, a);
        this.writeRM(insn, size, r);
        this.setFlag(CF, a !== 0n);
        return;
      }
      case 4: case 5: { // mul, imul (one operand)
        const signed = (insn.reg & 7) === 5;
        let a = this.readRM(insn, size);
        let b = size === 1 ? this.r[RAX] & 0xffn : this.r[RAX] & m;
        if (signed) { a = BigInt.asIntN(bits, a); b = BigInt.asIntN(bits, b); }
        const p = a * b;
        const lo = BigInt.asUintN(bits, p);
        const hi = BigInt.asUintN(bits, p >> BigInt(bits));
        const over = signed ? BigInt.asIntN(bits, lo) !== p : hi !== 0n;
        if (size === 1) this.setReg(RAX, 2, (hi << 8n) | lo, insn);
        else { this.setReg(RAX, size, lo, insn); this.setReg(RDX, size, hi, insn); }
        this.setSZP(size, lo);
        this.flags = (this.flags & ~(CF | OF | AF)) | (over ? CF | OF : 0);
        return;
      }
      case 6: case 7: { // div, idiv
        const signed = (insn.reg & 7) === 7;
        let d = this.readRM(insn, size);
        let n = size === 1 ? this.r[RAX] & 0xffffn : ((this.r[RDX] & m) << BigInt(bits)) | (this.r[RAX] & m);
        if (signed) { d = BigInt.asIntN(bits, d); n = BigInt.asIntN(bits * 2, n); }
        if (d === 0n) throw new Fault('SIGFPE', rip, 'divide by zero');
        const q = n / d, rem = n % d; // BigInt division truncates toward zero, as idiv does
        if (signed ? BigInt.asIntN(bits, q) !== q : q > m) throw new Fault('SIGFPE', rip, 'divide overflow');
        if (size === 1) this.setReg(RAX, 2, ((BigInt.asUintN(8, rem)) << 8n) | BigInt.asUintN(8, q), insn);
        else { this.setReg(RAX, size, BigInt.asUintN(bits, q), insn); this.setReg(RDX, size, BigInt.asUintN(bits, rem), insn); }
        return;
      }
    }
  }

  exec0F(insn, rip) {
    const op = insn.opcode;
    const sz = insn.opsz;
    const pfx = insn.mandatory;
    switch (op) {
      case 0x05: // syscall
        this.r[RCX] = BigInt(this.rip);
        this.r[11] = BigInt(this.flags);
        this.onSyscall(this);
        return;
      case 0x0b: throw new Fault('SIGILL', rip, 'ud2');
      case 0x0d: case 0x18: case 0x19: case 0x1a: case 0x1b: case 0x1c: case 0x1d: case 0x1e: case 0x1f:
        return; // prefetch, hint nops, endbr64
      case 0x10: case 0x11: { // movups/movupd/movss/movsd
        if (pfx === 0xf3 || pfx === 0xf2) {
          const n = pfx === 0xf3 ? 4 : 8;
          if (op === 0x10) {
            const src = this.readXmmRM(insn, n);
            const d = insn.reg * 16;
            if (insn.mod === 3) this.xmm.set(src.subarray(0, n), d);
            else { this.xmm.fill(0, d, d + 16); this.xmm.set(src.subarray(0, n), d); }
          } else {
            const s = this.xmm.slice(insn.reg * 16, insn.reg * 16 + 16);
            if (insn.mod === 3) this.xmm.set(s.subarray(0, n), insn.rm * 16);
            else this.writeXmmM(insn, s, n);
          }
          return;
        }
        if (op === 0x10) this.xmm.set(this.readXmmRM(insn), insn.reg * 16);
        else this.writeXmmM(insn, this.xmm.slice(insn.reg * 16, insn.reg * 16 + 16));
        return;
      }
      case 0x12: case 0x13: case 0x16: case 0x17: { // movlps/movlpd/movhps/movhpd (memory forms)
        if (pfx === 0xf2 || pfx === 0xf3 || (insn.mod === 3 && (op & 1))) break;
        const hi = op >= 0x16 ? 8 : 0;
        if (op & 1) { // store 8 bytes
          const s = this.xmm.slice(insn.reg * 16 + hi, insn.reg * 16 + hi + 8);
          this.writeXmmM(insn, s, 8);
        } else if (insn.mod === 3) { // movhlps / movlhps
          const s = this.xmm.slice(insn.rm * 16, insn.rm * 16 + 16);
          if (op === 0x12) this.xmm.set(s.subarray(8, 16), insn.reg * 16);
          else this.xmm.set(s.subarray(0, 8), insn.reg * 16 + 8);
        } else {
          const s = this.readXmmRM(insn, 8);
          this.xmm.set(s.subarray(0, 8), insn.reg * 16 + hi);
        }
        return;
      }
      case 0x28: case 0x29: { // movaps/movapd
        if (pfx === 0xf2 || pfx === 0xf3) break;
        this.alignCheck(insn);
        if (op === 0x28) this.xmm.set(this.readXmmRM(insn), insn.reg * 16);
        else this.writeXmmM(insn, this.xmm.slice(insn.reg * 16, insn.reg * 16 + 16));
        return;
      }
      case 0x31: { // rdtsc
        const t = BigInt(this.insnCount);
        this.r[RAX] = t & 0xffffffffn;
        this.r[RDX] = (t >> 32n) & 0xffffffffn;
        return;
      }
      case 0x40: case 0x41: case 0x42: case 0x43: case 0x44: case 0x45: case 0x46: case 0x47:
      case 0x48: case 0x49: case 0x4a: case 0x4b: case 0x4c: case 0x4d: case 0x4e: case 0x4f: {
        const v = this.readRM(insn, sz); // the source is read (and may fault) even if the condition is false
        if (this.cond(op & 15)) this.setReg(insn.reg, sz, v, insn);
        else if (sz === 4) this.setReg(insn.reg, 4, this.r[insn.reg], insn); // 32-bit cmov always zero-extends
        return;
      }
      case 0x54: case 0x55: case 0x56: case 0x57: case 0xdb: case 0xdf: case 0xeb: case 0xef: { // and/andn/or/xor ps/pd, pand/pandn/por/pxor
        if (pfx === 0xf2 || pfx === 0xf3) break;
        if (op >= 0xdb && pfx !== 0x66) break; // MMX forms
        const s = this.readXmmRM(insn);
        if (pfx === 0x66 && insn.mod !== 3 && op >= 0xdb) this.alignCheck(insn);
        const d = insn.reg * 16;
        const kind = { 0x54: 'and', 0xdb: 'and', 0x55: 'andn', 0xdf: 'andn', 0x56: 'or', 0xeb: 'or', 0x57: 'xor', 0xef: 'xor' }[op];
        for (let i = 0; i < 16; i++) {
          const a = this.xmm[d + i], b = s[i];
          this.xmm[d + i] = kind === 'and' ? a & b : kind === 'andn' ? ~a & b : kind === 'or' ? a | b : a ^ b;
        }
        return;
      }
      case 0x6e: { // movd/movq xmm, r/m
        if (pfx !== 0x66) break;
        const v = this.readRM(insn, insn.rexW ? 8 : 4);
        const d = insn.reg * 2;
        this.xmm64[d] = v; this.xmm64[d + 1] = 0n;
        return;
      }
      case 0x7e: {
        if (pfx === 0x66) { // movd/movq r/m, xmm
          const v = this.xmm64[insn.reg * 2];
          this.writeRM(insn, insn.rexW ? 8 : 4, insn.rexW ? v : v & 0xffffffffn);
          return;
        }
        if (pfx === 0xf3) { // movq xmm, xmm/m64
          const s = this.readXmmRM(insn, 8);
          const d = insn.reg * 16;
          this.xmm.set(s.subarray(0, 8), d); this.xmm.fill(0, d + 8, d + 16);
          return;
        }
        break;
      }
      case 0xd6: { // movq xmm/m64, xmm
        if (pfx !== 0x66) break;
        const s = this.xmm.slice(insn.reg * 16, insn.reg * 16 + 16);
        if (insn.mod === 3) { this.xmm.set(s.subarray(0, 8), insn.rm * 16); this.xmm.fill(0, insn.rm * 16 + 8, insn.rm * 16 + 16); }
        else this.writeXmmM(insn, s, 8);
        return;
      }
      case 0x6f: case 0x7f: { // movdqa / movdqu
        if (pfx !== 0x66 && pfx !== 0xf3) break;
        if (pfx === 0x66) this.alignCheck(insn);
        if (op === 0x6f) this.xmm.set(this.readXmmRM(insn), insn.reg * 16);
        else this.writeXmmM(insn, this.xmm.slice(insn.reg * 16, insn.reg * 16 + 16));
        return;
      }
      case 0x60: case 0x61: case 0x62: case 0x6c: case 0x68: case 0x69: case 0x6a: case 0x6d: { // punpckl/h
        if (pfx !== 0x66) break;
        if (insn.mod !== 3) this.alignCheck(insn);
        const s = this.readXmmRM(insn).slice();
        const d = this.xmm.slice(insn.reg * 16, insn.reg * 16 + 16);
        const w = { 0x60: 1, 0x61: 2, 0x62: 4, 0x6c: 8, 0x68: 1, 0x69: 2, 0x6a: 4, 0x6d: 8 }[op];
        const base = op >= 0x68 && op !== 0x6c ? 8 : 0;
        const out = new Uint8Array(16);
        for (let i = 0, o = 0; o < 16; i += w) {
          out.set(d.subarray(base + i, base + i + w), o); o += w;
          out.set(s.subarray(base + i, base + i + w), o); o += w;
        }
        this.xmm.set(out, insn.reg * 16);
        return;
      }
      case 0x70: { // pshufd
        if (pfx !== 0x66) break;
        if (insn.mod !== 3) this.alignCheck(insn);
        const s = new Uint32Array(this.readXmmRM(insn).slice().buffer);
        const imm = Number(insn.imm & 0xffn);
        const d = insn.reg * 4;
        for (let i = 0; i < 4; i++) this.xmm32[d + i] = s[(imm >> (2 * i)) & 3];
        return;
      }
      case 0x73: { // psrlq/psrldq/psllq/pslldq imm
        if (pfx !== 0x66 || insn.mod !== 3) break;
        const n = Number(insn.imm & 0xffn);
        const d = insn.rm * 16;
        const r = insn.reg & 7;
        if (r === 3 || r === 7) {
          const v = this.xmm.slice(d, d + 16);
          this.xmm.fill(0, d, d + 16);
          if (n < 16) {
            if (r === 3) this.xmm.set(v.subarray(n), d);
            else this.xmm.set(v.subarray(0, 16 - n), d + n);
          }
          return;
        }
        if (r === 2 || r === 6) {
          for (let i = 0; i < 2; i++) {
            const v = this.xmm64[insn.rm * 2 + i];
            this.xmm64[insn.rm * 2 + i] = n > 63 ? 0n : r === 2 ? v >> BigInt(n) : (v << BigInt(n)) & M64;
          }
          return;
        }
        break;
      }
      case 0x74: case 0x75: case 0x76: { // pcmpeqb/w/d
        if (pfx !== 0x66) break;
        if (insn.mod !== 3) this.alignCheck(insn);
        const s = this.readXmmRM(insn);
        const w = op === 0x74 ? 1 : op === 0x75 ? 2 : 4;
        const d = insn.reg * 16;
        for (let i = 0; i < 16; i += w) {
          let eq = true;
          for (let j = 0; j < w; j++) if (this.xmm[d + i + j] !== s[i + j]) eq = false;
          this.xmm.fill(eq ? 0xff : 0, d + i, d + i + w);
        }
        return;
      }
      case 0x80: case 0x81: case 0x82: case 0x83: case 0x84: case 0x85: case 0x86: case 0x87:
      case 0x88: case 0x89: case 0x8a: case 0x8b: case 0x8c: case 0x8d: case 0x8e: case 0x8f:
        if (this.cond(op & 15)) this.jump(this.relTarget(insn));
        return;
      case 0x90: case 0x91: case 0x92: case 0x93: case 0x94: case 0x95: case 0x96: case 0x97:
      case 0x98: case 0x99: case 0x9a: case 0x9b: case 0x9c: case 0x9d: case 0x9e: case 0x9f:
        this.writeRM(insn, 1, this.cond(op & 15) ? 1n : 0n);
        return;
      case 0xa2: return this.cpuid();
      case 0xa3: case 0xab: case 0xb3: case 0xbb: case 0xba: return this.bitTest(insn, rip);
      case 0xa4: case 0xa5: case 0xac: case 0xad: { // shld / shrd
        const count = (op & 1 ? Number(this.r[RCX] & 0xffn) : Number(insn.imm & 0xffn)) & (sz === 8 ? 63 : 31);
        if (count === 0) return;
        const bits = BigInt(sz * 8), m = MASK[sz], c = BigInt(count);
        const a = this.readRM(insn, sz), b = this.getReg(insn.reg, sz, insn);
        let r, cf;
        if (op <= 0xa5) { r = ((a << c) | (b >> (bits - c))) & m; cf = ((a >> (bits - c)) & 1n) !== 0n; }
        else { r = ((a >> c) | (b << (bits - c))) & m; cf = ((a >> (c - 1n)) & 1n) !== 0n; }
        this.writeRM(insn, sz, r);
        this.setSZP(sz, r);
        const of = ((r ^ a) & SIGN[sz]) !== 0n;
        this.flags = (this.flags & ~(CF | OF | AF)) | (cf ? CF : 0) | (of ? OF : 0);
        return;
      }
      case 0xae: {
        if (insn.mod === 3) return; // lfence / mfence / sfence
        const r = insn.reg & 7;
        if (r === 2) { this.mxcsr = Number(this.mem.read32(this.ea(insn))); return; } // ldmxcsr
        if (r === 3) { this.mem.write32(this.ea(insn), this.mxcsr); return; } // stmxcsr
        if (r === 0) return this.fxsave(this.ea(insn));
        if (r === 1) return this.fxrstor(this.ea(insn));
        if (r === 7 || r === 6) return; // clflush, clwb
        break;
      }
      case 0xaf: { // imul r, r/m
        const a = BigInt.asIntN(sz * 8, this.getReg(insn.reg, sz, insn));
        const b = BigInt.asIntN(sz * 8, this.readRM(insn, sz));
        this.imulFlags(sz, a * b, insn.reg, insn);
        return;
      }
      case 0xb0: case 0xb1: { // cmpxchg
        const size = op === 0xb0 ? 1 : sz;
        const dst = this.readRM(insn, size);
        const acc = this.r[RAX] & MASK[size];
        this.alu(7, size, acc, dst);
        if (acc === dst) this.writeRM(insn, size, this.getReg(insn.reg, size, insn));
        else { this.writeRM(insn, size, dst); this.setReg(RAX, size, dst, insn); }
        return;
      }
      case 0xb6: this.setReg(insn.reg, sz, this.readRM(insn, 1), insn); return;
      case 0xb7: this.setReg(insn.reg, sz, this.readRM(insn, 2), insn); return;
      case 0xbe: this.setReg(insn.reg, sz, BigInt.asUintN(64, BigInt.asIntN(8, this.readRM(insn, 1))), insn); return;
      case 0xbf: this.setReg(insn.reg, sz, BigInt.asUintN(64, BigInt.asIntN(16, this.readRM(insn, 2))), insn); return;
      case 0xb8: { // popcnt
        const v = this.readRM(insn, sz);
        let n = 0n;
        for (let x = v; x; x >>= 1n) n += x & 1n;
        this.setReg(insn.reg, sz, n, insn);
        this.flags = (this.flags & ~(CF | PF | AF | ZF | SF | OF)) | (v === 0n ? ZF : 0);
        return;
      }
      case 0xbc: case 0xbd: { // bsf / bsr, tzcnt / lzcnt with F3
        const v = this.readRM(insn, sz);
        const bits = sz * 8;
        if (pfx === 0xf3) {
          let n = 0;
          if (op === 0xbc) { while (n < bits && !((v >> BigInt(n)) & 1n)) n++; }
          else { while (n < bits && !((v >> BigInt(bits - 1 - n)) & 1n)) n++; }
          this.setReg(insn.reg, sz, BigInt(n), insn);
          this.flags = (this.flags & ~(CF | ZF)) | (v === 0n ? CF : 0) | (n === 0 ? ZF : 0);
          return;
        }
        if (v === 0n) { this.flags |= ZF; return; } // destination unchanged (as Intel and AMD both do)
        let n;
        if (op === 0xbc) { n = 0; while (!((v >> BigInt(n)) & 1n)) n++; }
        else { n = bits - 1; while (!((v >> BigInt(n)) & 1n)) n--; }
        this.setReg(insn.reg, sz, BigInt(n), insn);
        this.flags &= ~ZF;
        return;
      }
      case 0xc0: case 0xc1: { // xadd
        const size = op === 0xc0 ? 1 : sz;
        const a = this.readRM(insn, size), b = this.getReg(insn.reg, size, insn);
        const r = this.alu(0, size, a, b);
        this.setReg(insn.reg, size, a, insn);
        this.writeRM(insn, size, r);
        return;
      }
      case 0xc8: case 0xc9: case 0xca: case 0xcb: case 0xcc: case 0xcd: case 0xce: case 0xcf: { // bswap
        const n = (op & 7) | (insn.rexB << 3);
        const v = this.r[n];
        let r = 0n;
        for (let i = 0; i < sz; i++) r = (r << 8n) | ((v >> BigInt(8 * i)) & 0xffn);
        this.setReg(n, sz, r, insn);
        return;
      }
      case 0xd4: case 0xfb: case 0xfe: case 0xfa: case 0xfc: case 0xf8: case 0xfd: case 0xf9: { // padd/psub
        if (pfx !== 0x66) break;
        if (insn.mod !== 3) this.alignCheck(insn);
        const s = this.readXmmRM(insn).slice();
        const d = insn.reg * 16;
        const w = { 0xd4: 8, 0xfb: 8, 0xfe: 4, 0xfa: 4, 0xfd: 2, 0xf9: 2, 0xfc: 1, 0xf8: 1 }[op];
        const sub = op === 0xfb || op === 0xfa || op === 0xf9 || op === 0xf8;
        const bits = BigInt(w * 8);
        for (let i = 0; i < 16; i += w) {
          let a = 0n, b = 0n;
          for (let j = w - 1; j >= 0; j--) { a = (a << 8n) | BigInt(this.xmm[d + i + j]); b = (b << 8n) | BigInt(s[i + j]); }
          const r = BigInt.asUintN(Number(bits), sub ? a - b : a + b);
          for (let j = 0; j < w; j++) this.xmm[d + i + j] = Number((r >> BigInt(8 * j)) & 0xffn);
        }
        return;
      }
      case 0xd7: { // pmovmskb
        if (pfx !== 0x66 || insn.mod !== 3) break;
        let m = 0;
        for (let i = 0; i < 16; i++) if (this.xmm[insn.rm * 16 + i] & 0x80) m |= 1 << i;
        this.setReg(insn.reg, 4, BigInt(m), insn);
        return;
      }
      case 0xda: case 0xde: { // pminub / pmaxub
        if (pfx !== 0x66) break;
        if (insn.mod !== 3) this.alignCheck(insn);
        const s = this.readXmmRM(insn);
        const d = insn.reg * 16;
        for (let i = 0; i < 16; i++) this.xmm[d + i] = op === 0xda ? Math.min(this.xmm[d + i], s[i]) : Math.max(this.xmm[d + i], s[i]);
        return;
      }
    }
    if (execSSE(this, insn)) return;
    throw new Unimplemented(insn, insn.bytes, rip);
  }

  exec0F38(insn, rip) {
    throw new Unimplemented(insn, insn.bytes, rip);
  }

  bitTest(insn, rip) {
    const sz = insn.opsz;
    const bits = sz * 8;
    let kind, bit;
    if (insn.opcode === 0xba) {
      const r = insn.reg & 7;
      if (r < 4) throw new Unimplemented(insn, insn.bytes, rip);
      kind = r - 4;
      bit = Number(insn.imm & 0xffn) % bits;
      return this.bitApply(insn, kind, sz, bit, 0);
    }
    kind = { 0xa3: 0, 0xab: 1, 0xb3: 2, 0xbb: 3 }[insn.opcode];
    const off = BigInt.asIntN(bits, this.getReg(insn.reg, sz, insn));
    if (insn.mod === 3) return this.bitApply(insn, kind, sz, Number(off & BigInt(bits - 1)), 0);
    // Memory form: the bit offset can address outside the operand.
    const byteOff = Number((off >> 3n) & ~BigInt(sz - 1));
    return this.bitApply(insn, kind, sz, Number(BigInt.asUintN(64, off) & BigInt(bits - 1)), byteOff);
  }

  bitApply(insn, kind, sz, bit, byteOff) {
    const b = 1n << BigInt(bit);
    let v, addr;
    if (insn.mod === 3) v = this.getReg(insn.rm, sz, insn);
    else { addr = this.ea(insn) + byteOff; v = this.mem.read(addr, sz); }
    this.setFlag(CF, (v & b) !== 0n);
    if (kind === 0) return;
    const r = kind === 1 ? v | b : kind === 2 ? v & ~b & MASK[sz] : v ^ b;
    if (insn.mod === 3) this.setReg(insn.rm, sz, r, insn);
    else this.mem.write(addr, sz, r);
  }

  // 512-byte FXSAVE area: control and status words, MXCSR, x87 registers, xmm0-15.
  fxsave(a) {
    if (a % 16) throw new Fault('SIGSEGV', a, 'misaligned fxsave');
    const b = new Uint8Array(512);
    const dv = new DataView(b.buffer);
    dv.setUint16(0, this.fpuCw, true);
    dv.setUint16(2, this.fpuSw ?? 0, true);
    dv.setUint32(24, this.mxcsr, true);
    dv.setUint32(28, 0xffff, true); // MXCSR_MASK
    if (this.fpuSave) this.fpuSave(b);
    b.set(this.xmm, 160);
    this.mem.page(a, 2); this.mem.page(a + 511, 2);
    this.mem.writeBytes(a, b);
  }

  fxrstor(a) {
    if (a % 16) throw new Fault('SIGSEGV', a, 'misaligned fxrstor');
    const b = this.mem.readBytes(a, 512);
    const dv = new DataView(b.buffer);
    this.fpuCw = dv.getUint16(0, true);
    this.fpuSw = dv.getUint16(2, true);
    this.mxcsr = dv.getUint32(24, true);
    if (this.fpuRestore) this.fpuRestore(b);
    this.xmm.set(b.subarray(160, 416));
  }

  /** cpuid(1).edx, which Linux passes to programs as AT_HWCAP. */
  hwcap() {
    const res = (this.onCpuid && this.onCpuid(1, 0)) || defaultCpuid(1, 0);
    return res[3] >>> 0;
  }

  cpuid() {
    const leaf = Number(this.r[RAX] & 0xffffffffn), sub = Number(this.r[RCX] & 0xffffffffn);
    let res = this.onCpuid ? this.onCpuid(leaf, sub) : null;
    if (!res) res = defaultCpuid(leaf, sub);
    this.r[RAX] = BigInt(res[0] >>> 0);
    this.r[RBX] = BigInt(res[1] >>> 0);
    this.r[RCX] = BigInt(res[2] >>> 0);
    this.r[RDX] = BigInt(res[3] >>> 0);
  }
}

// A baseline x86-64 processor: SSE2, no SSE3 or later, no AVX, no XSAVE.
// Programs that check features pick their baseline code paths. The vendor is
// Intel because glibc reads the feature bits only for vendors it knows, and
// leaves 2 and 4 describe a plain cache hierarchy for glibc's memcpy tuning.
function defaultCpuid(leaf, sub) {
  const str = (s) => [0, 4, 8].map((i) => s.charCodeAt(i) | (s.charCodeAt(i + 1) << 8) | (s.charCodeAt(i + 2) << 16) | (s.charCodeAt(i + 3) << 24));
  switch (leaf) {
    case 0: { const [b, d, c] = str('GenuineIntel'); return [4, b, c, d]; }
    case 1: return [0x000006f6, 0x00010800, 0,
      (1 << 0) | (1 << 4) | (1 << 5) | (1 << 8) | (1 << 15) | (1 << 19) | (1 << 23) | (1 << 24) | (1 << 25) | (1 << 26)];
    case 2: return [0x00feff01, 0, 0, 0]; // descriptor 0xff: see leaf 4
    case 4: // deterministic cache parameters: 32K L1d, 32K L1i, 256K L2, 8M L3, 64-byte lines
      switch (sub) {
        case 0: return [0x121, (7 << 22) | 63, 63, 0];
        case 1: return [0x122, (7 << 22) | 63, 63, 0];
        case 2: return [0x143, (7 << 22) | 63, 511, 0];
        case 3: return [0x163, (15 << 22) | 63, 8191, 0];
        default: return [0, 0, 0, 0];
      }
    case 0x80000000: return [0x80000001, 0, 0, 0];
    case 0x80000001: return [0, 0, 1 /* lahf */, (1 << 11) | (1 << 20) | (1 << 29)];
    default: return [0, 0, 0, 0];
  }
}
