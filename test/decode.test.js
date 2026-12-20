import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode } from '../src/x86/decode.js';

const hex = (s) => Uint8Array.from(s.trim().split(/\s+/), (b) => parseInt(b, 16));

// [bytes, length, extra checks]
const CASES = [
  ['90', 1],                                   // nop
  ['48 89 e5', 3, { opcode: 0x89, rexW: true, mod: 3, reg: 4, rm: 5 }],
  ['48 8b 05 10 00 00 00', 7, { ripRel: true, disp: 16 }],
  ['8b 04 24', 3, { hasSib: true, base: 4, index: -1 }],
  ['8b 04 25 00 10 40 00', 7, { base: -1, disp: 0x401000 }],
  ['42 8b 44 8d f8', 5, { index: 9, scale: 2, base: 5, disp: -8 }],
  ['48 b8 88 77 66 55 44 33 22 11', 10, { imm: 0x1122334455667788n }],
  ['66 b8 34 12', 4, { imm: 0x1234n, opsz: 2 }],
  ['e8 fb ff ff ff', 5, { imm: -5n }],
  ['66 e8 fb ff ff ff', 6],                    // 0x66 ignored on near call (Intel)
  ['0f 84 00 01 00 00', 6, { map: 1, opcode: 0x84 }],
  ['f6 c1 01', 3, { imm: 1n }],               // test cl, 1
  ['f7 d8', 2],                                // neg eax: no immediate
  ['f7 c0 ff ff ff 7f', 6],                    // test eax, imm32
  ['c8 10 00 01', 4],                          // enter 16, 1
  ['a1 00 00 00 00 00 00 00 00', 9],           // mov eax, moffs64
  ['67 a1 00 00 00 00', 6],                    // mov eax, moffs32
  ['f3 0f 1e fa', 4, { mandatory: 0xf3 }],     // endbr64
  ['66 0f 3a 0f c1 08', 6, { map: 3 }],        // palignr
  ['66 0f 38 00 c1', 5, { map: 2 }],           // pshufb
  ['c5 f9 6f 07', 4, { vex: 2, mandatory: 0x66 }],        // vmovdqa xmm0, [rdi]
  ['c4 e3 7d 18 c1 01', 6, { vex: 3, map: 3, vexL: 1 }],  // vinsertf128
  ['62 f1 7d 48 6f 07', 6, { vex: 4 }],                   // vmovdqa32 zmm0, [rdi]
  ['c5 f8 77', 3],                             // vzeroupper: no ModRM
  ['8f c0', 2],                                // pop rax via 8f /0
  ['f0 48 0f b1 0f', 5, { lock: true }],       // lock cmpxchg [rdi], rcx
  ['64 48 8b 04 25 28 00 00 00', 9, { seg: 'fs' }],
  ['41 50', 2, { rexB: 1 }],                   // push r8
  ['48 40 01 c0', 4, { rex: 0x40, rexW: false }], // only the last REX counts
];

test('instruction lengths and fields', () => {
  for (const [bytes, len, fields = {}] of CASES) {
    const insn = decode(hex(bytes), 0);
    assert.equal(insn.invalid, false, bytes);
    assert.equal(insn.len, len, `length of ${bytes}`);
    for (const [k, v] of Object.entries(fields)) assert.equal(insn[k], v, `${k} of ${bytes}`);
  }
});

test('invalid and truncated encodings', () => {
  for (const bytes of ['06', '27', '9a 00 00 00 00 00 00', 'd6', '0f 04']) {
    assert.equal(decode(hex(bytes), 0).invalid, true, bytes);
  }
  const t = decode(hex('48 8b 05 10 00'), 0); // disp32 cut off
  assert.equal(t.invalid, true);
  assert.ok(t.len >= 1);
  const long = decode(hex('66 '.repeat(15) + '90'), 0); // over 15 bytes
  assert.equal(long.invalid, true);
});
