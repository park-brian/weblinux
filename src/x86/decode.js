// x86-64 instruction decoder.
//
// Decodes one instruction in 64-bit mode into a plain object. It covers every
// encoding a user-mode Linux program can contain, including VEX, EVEX and XOP,
// at least far enough to know the instruction's length and operand fields. The
// interpreter decides which instructions it can execute; this module only says
// what the bytes are.
//
// The decoder never reads past `end` and never throws on bad input: an
// encoding that is invalid in 64-bit mode, or one that runs past `end` or the
// architectural 15-byte limit, comes back with `invalid` set.

// Opcode attribute bits.
const M = 1;        // has a ModRM byte
const IB = 2;       // imm8
const IZ = 4;       // imm16 with operand-size prefix, else imm32
const IV = 8;       // imm16/32/64 by operand size (mov r, imm)
const IW = 16;      // imm16
const MO = 32;      // moffs: address-size bytes (8, or 4 with 0x67)
const X = 64;       // invalid in 64-bit mode
const GRP3 = 128;   // F6/F7: imm only when ModRM.reg is 0 or 1
const ESC = 256;    // prefix or escape, handled outside the table

function table(spec) {
  const t = new Uint16Array(256);
  for (const [attr, ...ops] of spec) {
    for (const op of ops) {
      if (Array.isArray(op)) for (let i = op[0]; i <= op[1]; i++) t[i] |= attr;
      else t[op] |= attr;
    }
  }
  return t;
}

// One-byte opcode map.
const MAP1 = (() => {
  const s = [];
  // ALU blocks 00-3F: r/m,r forms take ModRM; AL,ib and eAX,iz forms take immediates.
  for (let b = 0; b < 0x40; b += 8) {
    s.push([M, [b, b + 3]], [IB, b + 4], [IZ, b + 5]);
  }
  s.push(
    [X, 0x06, 0x07, 0x0e, 0x16, 0x17, 0x1e, 0x1f, 0x27, 0x2f, 0x37, 0x3f, 0x60, 0x61, 0x82, 0x9a, 0xce, 0xd4, 0xd5, 0xd6, 0xea],
    [ESC, 0x0f, 0x26, 0x2e, 0x36, 0x3e, [0x40, 0x4f], 0x62, 0x64, 0x65, 0x66, 0x67, 0xc4, 0xc5, 0xf0, 0xf2, 0xf3],
    [M, 0x63, 0x69, 0x6b, [0x84, 0x8f], [0xc0, 0xc1], [0xc6, 0xc7], [0xd0, 0xd3], [0xd8, 0xdf], 0xf6, 0xf7, 0xfe, 0xff],
    [IZ, 0x68, 0x69, 0x81, 0xa9, 0xc7, 0xe8, 0xe9],
    [IB, 0x6a, 0x6b, [0x70, 0x7f], 0x80, 0x83, 0xa8, [0xb0, 0xb7], 0xc0, 0xc1, 0xc6, 0xcd, [0xe0, 0xe7], 0xeb],
    [M, 0x80, 0x81, 0x83],
    [MO, [0xa0, 0xa3]],
    [IV, [0xb8, 0xbf]],
    [IW, 0xc2, 0xca, 0xc8],
    [GRP3, 0xf6, 0xf7],
  );
  const t = table(s);
  t[0xc8] |= IB; // enter iw, ib
  return t;
})();

// Two-byte map (0F xx).
const MAP2 = (() => {
  const noModrm = [0x05, 0x06, 0x07, 0x08, 0x09, 0x0b, 0x0e, [0x30, 0x37], 0x77, [0x80, 0x8f], 0xa0, 0xa1, 0xa2, 0xa8, 0xa9, 0xaa, [0xc8, 0xcf]];
  const invalid = [0x04, 0x0a, 0x0c, 0x24, 0x25, 0x26, 0x27, 0x36, 0x39, [0x3b, 0x3f], 0x7a, 0x7b];
  const t = new Uint16Array(256).fill(M);
  for (const op of noModrm) {
    if (Array.isArray(op)) for (let i = op[0]; i <= op[1]; i++) t[i] = 0;
    else t[op] = 0;
  }
  for (const op of invalid) {
    if (Array.isArray(op)) for (let i = op[0]; i <= op[1]; i++) t[i] = X;
    else t[op] = X;
  }
  for (let i = 0x80; i <= 0x8f; i++) t[i] |= IZ; // jcc rel32
  for (const op of [0x70, 0x71, 0x72, 0x73, 0xa4, 0xac, 0xba, 0xc2, 0xc4, 0xc5, 0xc6]) t[op] |= IB;
  t[0x0f] = M | IB; // 3DNow!: ModRM then an opcode byte in the immediate position
  t[0x38] = ESC;
  t[0x3a] = ESC;
  return t;
})();

// Opcodes in map 1 (0F) whose VEX/EVEX forms take an imm8.
const VEX_MAP1_IMM = new Set([0x70, 0x71, 0x72, 0x73, 0xc2, 0xc4, 0xc5, 0xc6]);

const SEG_PREFIX = { 0x26: 'es', 0x2e: 'cs', 0x36: 'ss', 0x3e: 'ds', 0x64: 'fs', 0x65: 'gs' };

// Opcode maps, as stored in `insn.map`.
export const MAP_1BYTE = 0;
export const MAP_0F = 1;
export const MAP_0F38 = 2;
export const MAP_0F3A = 3;
// VEX/EVEX/XOP maps beyond these keep their encoded number (5, 6 for EVEX; 8, 9, 10 for XOP).

/**
 * Decode one instruction.
 * @param {Uint8Array} bytes
 * @param {number} pos offset of the first byte
 * @param {number} [end] offset one past the last readable byte
 * @returns {object} instruction; `len` is always at least 1
 */
export function decode(bytes, pos, end = bytes.length) {
  const start = pos;
  const limit = Math.min(end, start + 15);
  const insn = {
    len: 0,
    invalid: false,
    // prefixes
    lock: false, rep: 0, opsize: false, adsize: false, seg: null,
    rex: 0, rexW: false, rexR: 0, rexX: 0, rexB: 0,
    // encoding
    vex: 0,           // 0 legacy, 2 or 3 VEX bytes, 4 EVEX, 5 XOP
    vvvv: 0, vexL: 0, vexW: false, evex: null,
    map: MAP_1BYTE, opcode: 0,
    hasModrm: false, mod: 0, reg: 0, rm: 0,
    hasSib: false, scale: 0, index: -1, base: -1,
    ripRel: false,
    disp: 0, dispSize: 0,
    imm: 0n, immSize: 0, imm2: 0, imm2Size: 0,
    opsz: 4,          // operand size in bytes for general-purpose forms: 2, 4 or 8
  };
  const fail = () => {
    insn.invalid = true;
    insn.len = Math.max(1, pos - start);
    if (insn.len > limit - start && limit > start) insn.len = limit - start;
    return insn;
  };

  // Legacy prefixes and REX. A REX byte counts only if it immediately precedes
  // the opcode; a legacy prefix after it cancels it.
  let mandatory = 0; // last of 66/F2/F3, for SSE opcode selection
  for (;;) {
    if (pos >= limit) return fail();
    const b = bytes[pos];
    if (b === 0x66) { insn.opsize = true; if (!mandatory || mandatory === 0x66) mandatory = 0x66; insn.rex = 0; pos++; continue; }
    if (b === 0x67) { insn.adsize = true; insn.rex = 0; pos++; continue; }
    if (b === 0xf2 || b === 0xf3) { insn.rep = b; mandatory = b; insn.rex = 0; pos++; continue; }
    if (b === 0xf0) { insn.lock = true; insn.rex = 0; pos++; continue; }
    if (b in SEG_PREFIX) {
      // In 64-bit mode es/cs/ss/ds overrides are ignored but still prefixes.
      if (b === 0x64 || b === 0x65) insn.seg = SEG_PREFIX[b];
      insn.rex = 0; pos++; continue;
    }
    if ((b & 0xf0) === 0x40) { insn.rex = b; pos++; continue; }
    break;
  }
  insn.mandatory = mandatory;
  if (insn.rex) {
    insn.rexW = (insn.rex & 8) !== 0;
    insn.rexR = (insn.rex >> 2) & 1;
    insn.rexX = (insn.rex >> 1) & 1;
    insn.rexB = insn.rex & 1;
  }

  let b = bytes[pos++];
  let attr;
  let vexImm = false;

  if (b === 0xc4 || b === 0xc5 || b === 0x62 || (b === 0x8f && pos < limit && (bytes[pos] & 0x1f) >= 8)) {
    // VEX, EVEX or XOP. Any REX or 66/F2/F3/F0 before them is invalid.
    if (insn.rex || insn.opsize || insn.rep || insn.lock) return fail();
    if (b === 0xc5) {
      if (pos + 1 >= limit) return fail();
      const p = bytes[pos++];
      insn.vex = 2;
      insn.rexR = ((p >> 7) & 1) ^ 1;
      insn.vvvv = (~p >> 3) & 15;
      insn.vexL = (p >> 2) & 1;
      mandatory = [0, 0x66, 0xf3, 0xf2][p & 3];
      insn.map = MAP_0F;
    } else if (b === 0xc4 || b === 0x8f) {
      if (pos + 2 >= limit) return fail();
      const p0 = bytes[pos++], p1 = bytes[pos++];
      insn.vex = b === 0xc4 ? 3 : 5;
      insn.rexR = ((p0 >> 7) & 1) ^ 1;
      insn.rexX = ((p0 >> 6) & 1) ^ 1;
      insn.rexB = ((p0 >> 5) & 1) ^ 1;
      insn.map = p0 & 0x1f;
      insn.vexW = (p1 & 0x80) !== 0;
      insn.vvvv = (~p1 >> 3) & 15;
      insn.vexL = (p1 >> 2) & 1;
      mandatory = [0, 0x66, 0xf3, 0xf2][p1 & 3];
      if (insn.vex === 3 && (insn.map < 1 || insn.map > 3)) return fail();
      if (insn.vex === 5 && (insn.map < 8 || insn.map > 10)) return fail();
    } else {
      if (pos + 3 >= limit) return fail();
      const p0 = bytes[pos++], p1 = bytes[pos++], p2 = bytes[pos++];
      insn.vex = 4;
      insn.rexR = ((p0 >> 7) & 1) ^ 1;
      insn.rexX = ((p0 >> 6) & 1) ^ 1;
      insn.rexB = ((p0 >> 5) & 1) ^ 1;
      insn.map = p0 & 7;
      insn.vexW = (p1 & 0x80) !== 0;
      insn.vvvv = (~p1 >> 3) & 15;
      mandatory = [0, 0x66, 0xf3, 0xf2][p1 & 3];
      insn.vexL = (p2 >> 5) & 3;
      insn.evex = { rr: ((p0 >> 4) & 1) ^ 1, z: (p2 >> 7) & 1, b: (p2 >> 4) & 1, vv: ((p2 >> 3) & 1) ^ 1, aaa: p2 & 7 };
      if (insn.map === 0 || insn.map === 4 || insn.map === 7) return fail();
    }
    insn.mandatory = mandatory;
    insn.rexW = insn.vexW;
    insn.opcode = bytes[pos++];
    attr = M;
    if (insn.map === MAP_0F) {
      if (insn.opcode === 0x77 && insn.vex !== 4) attr = 0; // vzeroupper / vzeroall
      else if (VEX_MAP1_IMM.has(insn.opcode)) vexImm = true;
    } else if (insn.map === MAP_0F3A || insn.map === 8) {
      vexImm = true;
    }
    if (vexImm) attr |= IB;
    if (insn.map === 10) attr |= IZ; // XOP map A: imm32
  } else if (b === 0x0f) {
    if (pos >= limit) return fail();
    b = bytes[pos++];
    if (b === 0x38 || b === 0x3a) {
      if (pos >= limit) return fail();
      insn.map = b === 0x38 ? MAP_0F38 : MAP_0F3A;
      insn.opcode = bytes[pos++];
      attr = insn.map === MAP_0F3A ? (M | IB) : M;
    } else {
      insn.map = MAP_0F;
      insn.opcode = b;
      attr = MAP2[b];
      // SSE4a extrq/insertq take two imm8s.
      if (b === 0x78 && (mandatory === 0x66 || mandatory === 0xf2)) attr = M | IB;
      // popcnt/tzcnt/lzcnt are F3-prefixed; without F3, 0F B8 is jmpe (invalid here).
      if (b === 0xb8 && mandatory !== 0xf3) return fail();
    }
  } else {
    insn.map = MAP_1BYTE;
    insn.opcode = b;
    attr = MAP1[b];
    if (attr & ESC) return fail(); // stray prefix byte where an opcode belongs (e.g. 0x62 handled above)
  }
  if (attr & X) return fail();

  // Operand size for general-purpose forms.
  insn.opsz = insn.rexW ? 8 : insn.opsize ? 2 : 4;

  // ModRM, SIB, displacement.
  if (attr & M) {
    if (pos >= limit) return fail();
    const modrm = bytes[pos++];
    insn.hasModrm = true;
    insn.mod = modrm >> 6;
    insn.reg = ((modrm >> 3) & 7) | (insn.rexR << 3);
    insn.rm = (modrm & 7) | (insn.rexB << 3);
    if (insn.mod !== 3) {
      const rm3 = modrm & 7;
      if (rm3 === 4) {
        if (pos >= limit) return fail();
        const sib = bytes[pos++];
        insn.hasSib = true;
        insn.scale = sib >> 6;
        const idx = ((sib >> 3) & 7) | (insn.rexX << 3);
        insn.index = idx === 4 ? -1 : idx;
        const base3 = sib & 7;
        if (base3 === 5 && insn.mod === 0) { insn.base = -1; insn.dispSize = 4; }
        else insn.base = base3 | (insn.rexB << 3);
      } else if (rm3 === 5 && insn.mod === 0) {
        insn.ripRel = true;
        insn.dispSize = 4;
      } else {
        insn.base = insn.rm;
      }
      if (insn.mod === 1) insn.dispSize = 1;
      else if (insn.mod === 2) insn.dispSize = 4;
      if (pos + insn.dispSize > limit) return fail();
      if (insn.dispSize === 1) insn.disp = (bytes[pos] << 24) >> 24;
      else if (insn.dispSize === 4) insn.disp = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24);
      pos += insn.dispSize;
    }
    // XOP vs. pop r/m: 8F with reg != 0 was taken as XOP above.
    if (insn.vex === 0 && insn.map === MAP_1BYTE && insn.opcode === 0x8f && (insn.reg & 7) !== 0) return fail();
  }

  // Immediates.
  let immSize = 0;
  if (attr & IB) immSize = 1;
  if (attr & IZ) immSize = insn.opsize && insn.vex === 0 && !isNearBranch(insn) ? 2 : 4;
  if (attr & IV) immSize = insn.rexW ? 8 : insn.opsize ? 2 : 4;
  if (attr & IW) immSize = 2;
  if (attr & MO) immSize = insn.adsize ? 4 : 8;
  if (attr & GRP3 && (insn.reg & 7) < 2) immSize = insn.opcode === 0xf6 ? 1 : (insn.opsize ? 2 : 4);
  // xabort ib / xbegin rel: C6 F8, C7 F8 (already sized by IB / IZ).
  if (insn.map === MAP_1BYTE && insn.opcode === 0xc8) { immSize = 2; insn.imm2Size = 1; }
  if (insn.map === MAP_0F && insn.opcode === 0x78 && (mandatory === 0x66 || mandatory === 0xf2)) insn.imm2Size = 1;

  if (immSize) {
    if (pos + immSize > limit) return fail();
    insn.imm = readImm(bytes, pos, immSize, !(attr & (MO | IW)) && !(insn.map === MAP_1BYTE && insn.opcode === 0xc8));
    insn.immSize = immSize;
    pos += immSize;
  }
  if (insn.imm2Size) {
    if (pos + 1 > limit) return fail();
    insn.imm2 = bytes[pos++];
  }

  insn.len = pos - start;
  return insn;
}

function isNearBranch(insn) {
  // In 64-bit mode Intel processors ignore 0x66 on near call/jmp/jcc and keep
  // rel32; this matches what compilers emit and what objdump decodes for -M intel64.
  // AMD processors honour it. Compilers never emit it, so pick the Intel reading.
  if (insn.map === MAP_1BYTE) return insn.opcode === 0xe8 || insn.opcode === 0xe9;
  if (insn.map === MAP_0F) return insn.opcode >= 0x80 && insn.opcode <= 0x8f;
  return false;
}

// Read a little-endian immediate. Signed values are sign-extended to 64 bits.
function readImm(bytes, pos, size, signed) {
  let v = 0n;
  for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[pos + i]);
  if (signed && size < 8) v = BigInt.asIntN(size * 8, v);
  return v;
}

/** Decode a linear run of instructions, for tools and tests. */
export function* decodeAll(bytes, pos = 0, end = bytes.length) {
  while (pos < end) {
    const insn = decode(bytes, pos, end);
    insn.offset = pos;
    yield insn;
    pos += insn.len;
  }
}
