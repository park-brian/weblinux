// The block lifter against the interpreter: each instruction, run from many
// random states once by cpu.js and once as a translated region, must leave
// the same registers, flags, rip, XMM registers and memory, or exit before
// the instruction (where the interpreter faults, or must run it) and change
// nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROT_READ, PROT_WRITE, PROT_EXEC, Fault } from '../src/memory.js';
import { WasmMemory, MemoryPool } from '../src/wasm-memory.js';
import { CPU } from '../src/x86/cpu.js';
import { Translator } from '../src/translate.js';
import { liftRegion } from '../src/x86/lift.js';
import { R, EXIT } from '../src/x86/record.js';

const CODE = 0x400000, DATA = 0x500000, STACK = 0x700000;
const RBX = DATA + 0x100, RSI = DATA + 0x200, RSP = STACK + 0x8000;
const WINDOWS = [[DATA, 0x800], [RSP - 0x200, 0x400]]; // randomized and compared: every access a case makes in range

// Encodings from GNU as (intel syntax).
const CASES = [
  ['48 01 c8', 'add rax, rcx'],
  ['01 d1', 'add ecx, edx'],
  ['00 d1', 'add cl, dl'],
  ['00 dc', 'add ah, bl'],
  ['00 f7', 'add bh, dh'],
  ['48 11 c8', 'adc rax, rcx'],
  ['11 f8', 'adc eax, edi'],
  ['4c 19 c2', 'sbb rdx, r8'],
  ['18 ca', 'sbb dl, cl'],
  ['4d 29 d1', 'sub r9, r10'],
  ['66 29 c8', 'sub ax, cx'],
  ['48 39 c8', 'cmp rax, rcx'],
  ['38 f9', 'cmp cl, bh'],
  ['48 21 c8', 'and rax, rcx'],
  ['09 fa', 'or edx, edi'],
  ['45 31 db', 'xor r11d, r11d'],
  ['30 e0', 'xor al, ah'],
  ['48 03 03', 'add rax, qword ptr [rbx]'],
  ['48 01 4b 08', 'add qword ptr [rbx+8], rcx'],
  ['29 04 8e', 'sub dword ptr [rsi+rcx*4], eax'],
  ['10 63 03', 'adc byte ptr [rbx+3], ah'],
  ['48 39 05 10 00 00 00', 'cmp qword ptr [rip+0x10], rax'],
  ['05 78 56 34 12', 'add eax, 0x12345678'],
  ['04 7f', 'add al, 0x7f'],
  ['66 1d 00 80', 'sbb ax, 0x8000'],
  ['48 83 c0 fb', 'add rax, -5'],
  ['81 e1 ff 00 00 00', 'and ecx, 0xff'],
  ['48 83 0b 40', 'or qword ptr [rbx], 0x40'],
  ['83 7b 04 03', 'cmp dword ptr [rbx+4], 3'],
  ['80 36 81', 'xor byte ptr [rsi], 0x81'],
  ['48 83 d1 01', 'adc rcx, 1'],
  ['83 da ff', 'sbb edx, -1'],
  ['48 85 c8', 'test rax, rcx'],
  ['84 e1', 'test cl, ah'],
  ['a9 00 00 00 80', 'test eax, 0x80000000'],
  ['a8 01', 'test al, 1'],
  ['48 85 13', 'test qword ptr [rbx], rdx'],
  ['f7 03 f0 f0 00 00', 'test dword ptr [rbx], 0xf0f0'],
  ['48 a1 00 01 50 00 00 00 00 00', 'movabs rax, [0x500100]'],
  ['64 a0 00 02 00 00 00 00 00 00', 'movabs al, fs:[0x200]'],
  ['66 a3 00 01 50 00 00 00 00 00', 'movabs [0x500100], ax'],
  ['67 a3 00 02 50 00', 'mov dword ptr [0x500200], eax (32-bit address)'],
  ['a2 00 01 50 00 00 00 00 80', 'movabs [0x8000000000500100], al'],
  ['f3 48 ab', 'rep stos qword ptr [rdi], rax'],
  ['f3 aa', 'rep stos byte ptr [rdi], al'],
  ['66 ab', 'stos word ptr [rdi], ax'],
  ['f3 a4', 'rep movs byte ptr [rdi], byte ptr [rsi]'],
  ['f3 48 a5', 'rep movs qword ptr [rdi], qword ptr [rsi]'],
  ['a5', 'movs dword ptr [rdi], dword ptr [rsi]'],
  ['48 ff c0', 'inc rax'],
  ['ff c1', 'inc ecx'],
  ['66 ff ca', 'dec dx'],
  ['fe cb', 'dec bl'],
  ['fe 03', 'inc byte ptr [rbx]'],
  ['48 ff 4e 08', 'dec qword ptr [rsi+8]'],
  ['48 f7 d8', 'neg rax'],
  ['f7 d9', 'neg ecx'],
  ['f6 df', 'neg bh'],
  ['48 f7 d2', 'not rdx'],
  ['66 f7 13', 'not word ptr [rbx]'],
  ['48 d1 e0', 'shl rax, 1'],
  ['c1 e1 05', 'shl ecx, 5'],
  ['c0 e2 07', 'shl dl, 7'],
  ['66 c1 e2 11', 'shl dx, 17'],
  ['48 c1 e8 3f', 'shr rax, 63'],
  ['d0 e9', 'shr cl, 1'],
  ['c1 eb 1f', 'shr ebx, 31'],
  ['48 c1 f8 03', 'sar rax, 3'],
  ['c0 f9 06', 'sar cl, 6'],
  ['d1 fa', 'sar edx, 1'],
  ['66 c1 fe 0f', 'sar si, 15'],
  ['48 c1 23 04', 'shl qword ptr [rbx], 4'],
  ['48 c1 e8 00', 'shr rax, 0'],
  ['c1 e1 20', 'shl ecx, 32'],
  ['48 c1 c0 0d', 'rol rax, 13'],
  ['c1 c9 07', 'ror ecx, 7'],
  ['d0 c2', 'rol dl, 1'],
  ['66 c1 cb 11', 'ror bx, 17'],
  ['66 c1 c0 10', 'rol ax, 16'],
  ['d1 c8', 'ror eax, 1'],
  ['48 c1 03 09', 'rol qword ptr [rbx], 9'],
  ['48 0f af c1', 'imul rax, rcx'],
  ['0f af ca', 'imul ecx, edx'],
  ['66 0f af d6', 'imul dx, si'],
  ['48 0f af 03', 'imul rax, qword ptr [rbx]'],
  ['48 69 c1 45 23 01 00', 'imul rax, rcx, 0x12345'],
  ['6b ca fd', 'imul ecx, edx, -3'],
  ['66 69 d6 ff 7f', 'imul dx, si, 0x7fff'],
  ['4d 6b c1 07', 'imul r8, r9, 7'],
  ['48 0f 44 c1', 'cmovz rax, rcx'],
  ['0f 45 ca', 'cmovnz ecx, edx'],
  ['66 0f 42 c6', 'cmovb ax, si'],
  ['48 0f 4e 13', 'cmovle rdx, qword ptr [rbx]'],
  ['44 0f 4f 06', 'cmovg r8d, dword ptr [rsi]'],
  ['48 0f 4a c7', 'cmovp rax, rdi'],
  ['0f 48 cd', 'cmovs ecx, ebp'],
  ['48 0f 40 c1', 'cmovo rax, rcx'],
  ['0f 47 c1', 'cmova eax, ecx'],
  ['0f 4d d0', 'cmovge edx, eax'],
  ['0f 90 c0', 'seto al'],
  ['0f 92 c1', 'setb cl'],
  ['0f 94 c4', 'setz ah'],
  ['0f 96 c2', 'setbe dl'],
  ['0f 98 c7', 'sets bh'],
  ['0f 9a 03', 'setp byte ptr [rbx]'],
  ['41 0f 9c c1', 'setl r9b'],
  ['40 0f 9e c6', 'setle sil'],
  ['0f 95 c0', 'setnz al'],
  ['0f 9f c1', 'setg cl'],
  ['48 89 c8', 'mov rax, rcx'],
  ['89 d1', 'mov ecx, edx'],
  ['88 e0', 'mov al, ah'],
  ['88 cf', 'mov bh, cl'],
  ['40 88 d6', 'mov sil, dl'],
  ['66 89 c8', 'mov ax, cx'],
  ['48 8b 03', 'mov rax, qword ptr [rbx]'],
  ['48 89 53 10', 'mov qword ptr [rbx+16], rdx'],
  ['8b 44 ce 04', 'mov eax, dword ptr [rsi+rcx*8+4]'],
  ['88 23', 'mov byte ptr [rbx], ah'],
  ['8a 63 01', 'mov ah, byte ptr [rbx+1]'],
  ['66 89 0b', 'mov word ptr [rbx], cx'],
  ['64 48 8b 04 25 28 00 00 00', 'mov rax, qword ptr fs:[0x28]'],
  ['b8 ef be ad de', 'mov eax, 0xdeadbeef'],
  ['48 b8 f0 de bc 9a 78 56 34 12', 'mov rax, 0x123456789abcdef0'],
  ['b0 80', 'mov al, 0x80'],
  ['b4 7f', 'mov ah, 0x7f'],
  ['41 b2 05', 'mov r10b, 5'],
  ['48 c7 03 fe ff ff ff', 'mov qword ptr [rbx], -2'],
  ['c7 03 00 00 00 80', 'mov dword ptr [rbx], 0x80000000'],
  ['c6 03 ff', 'mov byte ptr [rbx], 0xff'],
  ['66 c7 06 34 12', 'mov word ptr [rsi], 0x1234'],
  ['0f b6 c1', 'movzx eax, cl'],
  ['48 0f b7 03', 'movzx rax, word ptr [rbx]'],
  ['0f b6 cc', 'movzx ecx, ah'],
  ['48 0f be c1', 'movsx rax, cl'],
  ['0f bf 03', 'movsx eax, word ptr [rbx]'],
  ['66 0f be ca', 'movsx cx, dl'],
  ['48 63 c1', 'movsxd rax, ecx'],
  ['48 63 13', 'movsxd rdx, dword ptr [rbx]'],
  ['66 0f b6 03', 'movzx ax, byte ptr [rbx]'],
  ['48 8d 44 8b 08', 'lea rax, [rbx+rcx*4+8]'],
  ['8d 0c 10', 'lea ecx, [rax+rdx]'],
  ['48 8d 15 00 01 00 00', 'lea rdx, [rip+0x100]'],
  ['66 8d 43 01', 'lea ax, [rbx+1]'],
  ['48 98', 'cdqe'],
  ['98', 'cwde'],
  ['66 98', 'cbw'],
  ['48 99', 'cqo'],
  ['99', 'cdq'],
  ['66 99', 'cwd'],
  ['50', 'push rax'],
  ['41 54', 'push r12'],
  ['6a 12', 'push 0x12'],
  ['68 00 00 f0 ff', 'push -0x100000'],
  ['ff 33', 'push qword ptr [rbx]'],
  ['59', 'pop rcx'],
  ['41 5f', 'pop r15'],
  ['5c', 'pop rsp'],
  ['54', 'push rsp'],
  ['c9', 'leave'],
  ['48 91', 'xchg rax, rcx'],
  ['87 d1', 'xchg ecx, edx'],
  ['86 e0', 'xchg al, ah'],
  ['48 87 33', 'xchg qword ptr [rbx], rsi'],
  ['97', 'xchg eax, edi'],
  ['49 91', 'xchg r9, rax'],
  ['41 90', 'xchg r8d, eax'],
  ['0f c8', 'bswap eax'],
  ['48 0f c9', 'bswap rcx'],
  ['49 0f ca', 'bswap r10'],
  ['90', 'nop'],
  ['f3 0f 1e fa', 'endbr64'],
  ['48 d3 e0', 'shl rax, cl'],
  ['d3 e2', 'shl edx, cl'],
  ['d2 e3', 'shl bl, cl'],
  ['66 d3 e6', 'shl si, cl'],
  ['48 d3 e8', 'shr rax, cl'],
  ['d2 e9', 'shr cl, cl'],
  ['66 d3 ea', 'shr dx, cl'],
  ['48 d3 f8', 'sar rax, cl'],
  ['d3 fb', 'sar ebx, cl'],
  ['d2 fa', 'sar dl, cl'],
  ['48 d3 c0', 'rol rax, cl'],
  ['d3 ca', 'ror edx, cl'],
  ['d2 c3', 'rol bl, cl'],
  ['66 d3 ce', 'ror si, cl'],
  ['48 d3 23', 'shl qword ptr [rbx], cl'],
  ['48 f7 e1', 'mul rcx'],
  ['f7 e1', 'mul ecx'],
  ['66 f7 e1', 'mul cx'],
  ['f6 e1', 'mul cl'],
  ['48 f7 e9', 'imul rcx'],
  ['f7 e9', 'imul ecx'],
  ['66 f7 e9', 'imul cx'],
  ['f6 e9', 'imul cl'],
  ['48 f7 23', 'mul qword ptr [rbx]'],
  ['48 f7 f1', 'div rcx'],
  ['f7 f1', 'div ecx'],
  ['66 f7 f1', 'div cx'],
  ['f6 f1', 'div cl'],
  ['48 f7 f9', 'idiv rcx'],
  ['f7 f9', 'idiv ecx'],
  ['66 f7 f9', 'idiv cx'],
  ['f6 f9', 'idiv cl'],
  ['f7 33', 'div dword ptr [rbx]'],
  ['48 0f bc c1', 'bsf rax, rcx'],
  ['0f bc c1', 'bsf eax, ecx'],
  ['66 0f bc c1', 'bsf ax, cx'],
  ['48 0f bd c1', 'bsr rax, rcx'],
  ['0f bd 13', 'bsr edx, dword ptr [rbx]'],
  ['f3 48 0f bc c1', 'tzcnt rax, rcx'],
  ['f3 0f bc c1', 'tzcnt eax, ecx'],
  ['66 f3 0f bc c1', 'tzcnt ax, cx'],
  ['f3 48 0f bd c1', 'lzcnt rax, rcx'],
  ['f3 0f bd d1', 'lzcnt edx, ecx'],
  ['66 f3 0f bd c1', 'lzcnt ax, cx'],
  ['48 0f a3 c8', 'bt rax, rcx'],
  ['0f a3 d1', 'bt ecx, edx'],
  ['48 0f ab c8', 'bts rax, rcx'],
  ['0f b3 ca', 'btr edx, ecx'],
  ['48 0f bb fe', 'btc rsi, rdi'],
  ['0f ba e0 05', 'bt eax, 5'],
  ['48 0f ba e0 3f', 'bt rax, 63'],
  ['0f ba e9 1f', 'bts ecx, 31'],
  ['48 0f ba 33 07', 'btr qword ptr [rbx], 7'],
  ['66 0f ba 3b 03', 'btc word ptr [rbx], 3'],
  ['0f ba 23 28', 'bt dword ptr [rbx], 40'],
  ['66 0f ef c1', 'pxor xmm0, xmm1'],
  ['66 0f ef 13', 'pxor xmm2, xmmword ptr [rbx]'],
  ['66 0f eb dc', 'por xmm3, xmm4'],
  ['66 0f db ee', 'pand xmm5, xmm6'],
  ['66 41 0f df f8', 'pandn xmm7, xmm8'],
  ['0f 57 ca', 'xorps xmm1, xmm2'],
  ['44 0f 54 0e', 'andps xmm9, xmmword ptr [rsi]'],
  ['66 0f 55 c3', 'andnpd xmm0, xmm3'],
  ['66 0f 56 e5', 'orpd xmm4, xmm5'],
  ['66 0f 74 c1', 'pcmpeqb xmm0, xmm1'],
  ['66 0f 75 d3', 'pcmpeqw xmm2, xmm3'],
  ['66 0f 76 23', 'pcmpeqd xmm4, xmmword ptr [rbx]'],
  ['66 0f 64 ee', 'pcmpgtb xmm5, xmm6'],
  ['66 0f 65 f8', 'pcmpgtw xmm7, xmm0'],
  ['66 0f 66 ca', 'pcmpgtd xmm1, xmm2'],
  ['66 0f da dc', 'pminub xmm3, xmm4'],
  ['66 0f de ee', 'pmaxub xmm5, xmm6'],
  ['66 0f fc c1', 'paddb xmm0, xmm1'],
  ['66 0f fd d3', 'paddw xmm2, xmm3'],
  ['66 0f fe e5', 'paddd xmm4, xmm5'],
  ['66 0f d4 f7', 'paddq xmm6, xmm7'],
  ['66 0f f8 c1', 'psubb xmm0, xmm1'],
  ['66 0f f9 d3', 'psubw xmm2, xmm3'],
  ['66 0f fa e5', 'psubd xmm4, xmm5'],
  ['66 0f fb 36', 'psubq xmm6, xmmword ptr [rsi]'],
  ['66 0f d7 c1', 'pmovmskb eax, xmm1'],
  ['66 45 0f d7 ca', 'pmovmskb r9d, xmm10'],
  ['0f 10 43 01', 'movups xmm0, xmmword ptr [rbx+1]'],
  ['0f 11 4b 03', 'movups xmmword ptr [rbx+3], xmm1'],
  ['0f 10 d3', 'movups xmm2, xmm3'],
  ['66 0f 10 26', 'movupd xmm4, xmmword ptr [rsi]'],
  ['0f 28 03', 'movaps xmm0, xmmword ptr [rbx]'],
  ['0f 29 0e', 'movaps xmmword ptr [rsi], xmm1'],
  ['0f 28 d3', 'movaps xmm2, xmm3'],
  ['66 0f 28 63 10', 'movapd xmm4, xmmword ptr [rbx+16]'],
  ['66 0f 6f 03', 'movdqa xmm0, xmmword ptr [rbx]'],
  ['66 0f 7f 6b 20', 'movdqa xmmword ptr [rbx+32], xmm5'],
  ['66 0f 6f f7', 'movdqa xmm6, xmm7'],
  ['f3 0f 6f 43 05', 'movdqu xmm0, xmmword ptr [rbx+5]'],
  ['f3 44 0f 7f 46 07', 'movdqu xmmword ptr [rsi+7], xmm8'],
  ['f3 45 0f 6f ca', 'movdqu xmm9, xmm10'],
  ['f3 0f 10 03', 'movss xmm0, dword ptr [rbx]'],
  ['f3 0f 11 4b 04', 'movss dword ptr [rbx+4], xmm1'],
  ['f3 0f 10 d3', 'movss xmm2, xmm3'],
  ['f2 0f 10 03', 'movsd xmm0, qword ptr [rbx]'],
  ['f2 0f 11 4e 08', 'movsd qword ptr [rsi+8], xmm1'],
  ['f2 0f 10 d3', 'movsd xmm2, xmm3'],
  ['66 0f 6e c0', 'movd xmm0, eax'],
  ['66 0f 6e 0b', 'movd xmm1, dword ptr [rbx]'],
  ['66 48 0f 6e d1', 'movq xmm2, rcx'],
  ['f3 0f 7e 1b', 'movq xmm3, qword ptr [rbx]'],
  ['66 0f 7e c0', 'movd eax, xmm0'],
  ['66 0f 7e 0b', 'movd dword ptr [rbx], xmm1'],
  ['66 48 0f 7e d1', 'movq rcx, xmm2'],
  ['f3 0f 7e e5', 'movq xmm4, xmm5'],
  ['f3 0f 7e 36', 'movq xmm6, qword ptr [rsi]'],
  ['66 0f d6 7b 08', 'movq qword ptr [rbx+8], xmm7'],
  ['66 0f 70 c1 1b', 'pshufd xmm0, xmm1, 0x1b'],
  ['66 0f 3a 0f c1 05', 'palignr xmm0, xmm1, 5'],
  ['66 0f 3a 0f d3 10', 'palignr xmm2, xmm3, 16'],
  ['66 0f 3a 0f e5 15', 'palignr xmm4, xmm5, 21'],
  ['66 0f 3a 0f 33 28', 'palignr xmm6, xmmword ptr [rbx], 40'],
  ['66 0f 3a 63 03 1a', 'pcmpistri xmm0, xmmword ptr [rbx], 0x1a'],
  ['66 0f 38 00 c1', 'pshufb xmm0, xmm1'],
  ['66 0f 38 00 13', 'pshufb xmm2, xmmword ptr [rbx]'],
  ['66 0f 38 38 c1', 'pminsb xmm0, xmm1'],
  ['66 0f 38 39 d3', 'pminsd xmm2, xmm3'],
  ['66 0f 38 3a e5', 'pminuw xmm4, xmm5'],
  ['66 0f 38 3b f7', 'pminud xmm6, xmm7'],
  ['66 0f 38 3c c1', 'pmaxsb xmm0, xmm1'],
  ['66 0f 38 3d d3', 'pmaxsd xmm2, xmm3'],
  ['66 0f 38 3e e5', 'pmaxuw xmm4, xmm5'],
  ['66 0f 38 3f 33', 'pmaxud xmm6, xmmword ptr [rbx]'],
  ['66 0f 38 40 c1', 'pmulld xmm0, xmm1'],
  ['66 0f 38 29 d3', 'pcmpeqq xmm2, xmm3'],
  ['66 0f 38 37 e5', 'pcmpgtq xmm4, xmm5'],
  ['66 0f 38 1c c1', 'pabsb xmm0, xmm1'],
  ['66 0f 38 1d d3', 'pabsw xmm2, xmm3'],
  ['66 0f 38 1e e5', 'pabsd xmm4, xmm5'],
  ['66 0f 38 20 c1', 'pmovsxbw xmm0, xmm1'],
  ['66 0f 38 21 d3', 'pmovsxbd xmm2, xmm3'],
  ['66 0f 38 22 e5', 'pmovsxbq xmm4, xmm5'],
  ['66 0f 38 23 f7', 'pmovsxwd xmm6, xmm7'],
  ['66 0f 38 24 c1', 'pmovsxwq xmm0, xmm1'],
  ['66 0f 38 25 d3', 'pmovsxdq xmm2, xmm3'],
  ['66 0f 38 30 e5', 'pmovzxbw xmm4, xmm5'],
  ['66 0f 38 31 f7', 'pmovzxbd xmm6, xmm7'],
  ['66 0f 38 35 c1', 'pmovzxdq xmm0, xmm1'],
  ['66 0f 38 30 13', 'pmovzxbw xmm2, qword ptr [rbx]'],
  ['66 0f 38 33 2b', 'pmovzxwd xmm5, qword ptr [rbx]'],
  ['66 0f 38 21 36', 'pmovsxbd xmm6, dword ptr [rsi]'],
  ['66 0f 70 13 00', 'pshufd xmm2, xmmword ptr [rbx], 0'],
  ['f2 0f 70 dc b1', 'pshuflw xmm3, xmm4, 0xb1'],
  ['f3 0f 70 ee 4e', 'pshufhw xmm5, xmm6, 0x4e'],
  ['66 0f 60 c1', 'punpcklbw xmm0, xmm1'],
  ['66 0f 61 d3', 'punpcklwd xmm2, xmm3'],
  ['66 0f 62 e5', 'punpckldq xmm4, xmm5'],
  ['66 0f 6c f7', 'punpcklqdq xmm6, xmm7'],
  ['66 0f 68 03', 'punpckhbw xmm0, xmmword ptr [rbx]'],
  ['66 0f 69 d3', 'punpckhwd xmm2, xmm3'],
  ['66 0f 6a e5', 'punpckhdq xmm4, xmm5'],
  ['66 0f 6d f7', 'punpckhqdq xmm6, xmm7'],
  ['66 0f 73 d8 03', 'psrldq xmm0, 3'],
  ['66 0f 73 f9 05', 'pslldq xmm1, 5'],
  ['66 0f 73 da 10', 'psrldq xmm2, 16'],
  ['66 0f 73 d3 07', 'psrlq xmm3, 7'],
  ['66 0f 73 f4 3f', 'psllq xmm4, 63'],
  ['66 0f 73 d5 40', 'psrlq xmm5, 64'],
  ['66 0f 71 d0 03', 'psrlw xmm0, 3'],
  ['66 0f 71 e1 0f', 'psraw xmm1, 15'],
  ['66 0f 71 f2 10', 'psllw xmm2, 16'],
  ['66 0f 72 d3 1f', 'psrld xmm3, 31'],
  ['66 0f 72 e4 28', 'psrad xmm4, 40'],
  ['66 0f 72 f5 07', 'pslld xmm5, 7'],
  ['66 0f d1 c1', 'psrlw xmm0, xmm1 (count)'],
  ['66 0f d2 d3', 'psrld xmm2, xmm3 (count)'],
  ['66 0f d3 23', 'psrlq xmm4, xmmword ptr [rbx] (count)'],
  ['66 0f e1 c1', 'psraw xmm0, xmm1 (count)'],
  ['66 0f e2 d3', 'psrad xmm2, xmm3 (count)'],
  ['66 0f f1 e5', 'psllw xmm4, xmm5 (count)'],
  ['66 0f f2 f7', 'pslld xmm6, xmm7 (count)'],
  ['66 0f f3 c1', 'psllq xmm0, xmm1 (count)'],
  ['67 47 8d 1c 2b', 'lea r11d, [r11d + r13d]'],
  ['67 48 8d 44 8b 08', 'lea rax, [ebx + ecx*4 + 8]'],
  ['67 8b 43 04', 'mov eax, dword ptr [ebx + 4]'],
  ['66 0f f4 c1', 'pmuludq xmm0, xmm1'],
  ['66 0f f4 13', 'pmuludq xmm2, xmmword ptr [rbx]'],
  ['0f 16 03', 'movhps xmm0, qword ptr [rbx]'],
  ['66 0f 16 0b', 'movhpd xmm1, qword ptr [rbx]'],
  ['0f 12 13', 'movlps xmm2, qword ptr [rbx]'],
  ['0f 17 1b', 'movhps qword ptr [rbx], xmm3'],
  ['66 0f 13 23', 'movlpd qword ptr [rbx], xmm4'],
  ['0f 16 ee', 'movlhps xmm5, xmm6'],
  ['0f 12 f9', 'movhlps xmm7, xmm1'],
  ['f2 0f 58 c1', 'addsd xmm0, xmm1'],
  ['f2 0f 5c 13', 'subsd xmm2, qword ptr [rbx]'],
  ['f2 0f 59 dc', 'mulsd xmm3, xmm4'],
  ['f2 0f 5e 2e', 'divsd xmm5, qword ptr [rsi]'],
  ['f2 0f 51 f7', 'sqrtsd xmm6, xmm7'],
  ['f2 0f 5d c1', 'minsd xmm0, xmm1'],
  ['f2 0f 5f 13', 'maxsd xmm2, qword ptr [rbx]'],
  ['f3 0f 58 c1', 'addss xmm0, xmm1'],
  ['f3 0f 5c 13', 'subss xmm2, dword ptr [rbx]'],
  ['f3 0f 59 dc', 'mulss xmm3, xmm4'],
  ['f3 0f 5e 2e', 'divss xmm5, dword ptr [rsi]'],
  ['f3 0f 51 f7', 'sqrtss xmm6, xmm7'],
  ['f3 0f 5d c1', 'minss xmm0, xmm1'],
  ['f3 0f 5f 13', 'maxss xmm2, dword ptr [rbx]'],
  ['66 0f 2e c1', 'ucomisd xmm0, xmm1'],
  ['66 0f 2f 13', 'comisd xmm2, qword ptr [rbx]'],
  ['0f 2e dc', 'ucomiss xmm3, xmm4'],
  ['0f 2f 2e', 'comiss xmm5, dword ptr [rsi]'],
  ['f2 0f 2a c0', 'cvtsi2sd xmm0, eax'],
  ['f2 48 0f 2a 0b', 'cvtsi2sd xmm1, qword ptr [rbx]'],
  ['f3 0f 2a d1', 'cvtsi2ss xmm2, ecx'],
  ['f3 48 0f 2a d8', 'cvtsi2ss xmm3, rax'],
  ['f2 0f 2c c1', 'cvttsd2si eax, xmm1'],
  ['f2 48 0f 2c 13', 'cvttsd2si rdx, qword ptr [rbx]'],
  ['f3 0f 2c c1', 'cvttss2si eax, xmm1'],
  ['f3 48 0f 2d c1', 'cvtss2si rax, xmm1'],
  ['f2 0f 2d 0e', 'cvtsd2si ecx, qword ptr [rsi]'],
  ['f2 48 0f 2d c2', 'cvtsd2si rax, xmm2'],
  ['74 1e', 'jz .+0x20'],
  ['75 1e', 'jnz .+0x20'],
  ['72 ee', 'jb .-0x10'],
  ['7e 3e', 'jle .+0x40'],
  ['7f 3e', 'jg .+0x40'],
  ['7a 1e', 'jp .+0x20'],
  ['78 1e', 'js .+0x20'],
  ['70 1e', 'jo .+0x20'],
  ['eb 2e', 'jmp .+0x30'],
  ['e8 4b 00 00 00', 'call .+0x50'],
  ['c3', 'ret'],
  ['c2 18 00', 'ret 0x18'],
  ['c2 00 80', 'ret 0x8000'],
  ['fc', 'cld'],
  ['fd', 'std'],
  ['f0 48 0f b1 0b', 'lock cmpxchg qword ptr [rbx], rcx'],
  ['0f b1 13', 'cmpxchg dword ptr [rbx], edx'],
  ['0f b1 d1', 'cmpxchg ecx, edx'],
  ['66 0f b1 c1', 'cmpxchg cx, ax'],
  ['0f b0 e5', 'cmpxchg ch, ah'],
  ['f0 48 0f c1 03', 'lock xadd qword ptr [rbx], rax'],
  ['0f c1 d1', 'xadd ecx, edx'],
  ['0f c1 c9', 'xadd ecx, ecx'],
  ['66 0f c1 0b', 'xadd word ptr [rbx], cx'],
  ['0f c0 e0', 'xadd al, ah'],
  ['0f c6 c1 1b', 'shufps xmm0, xmm1, 0x1b'],
  ['0f c6 13 d8', 'shufps xmm2, xmmword ptr [rbx], 0xd8'],
  ['66 0f c6 d9 01', 'shufpd xmm3, xmm1, 1'],
  ['66 0f c6 d9 02', 'shufpd xmm3, xmm1, 2'],
  ['0f 14 c1', 'unpcklps xmm0, xmm1'],
  ['0f 15 03', 'unpckhps xmm0, xmmword ptr [rbx]'],
  ['66 0f 14 c1', 'unpcklpd xmm0, xmm1'],
  ['66 0f 15 e5', 'unpckhpd xmm4, xmm5'],
  ['ff e0', 'jmp rax'],
  ['ff d0', 'call rax'],
  ['ff 23', 'jmp qword ptr [rbx]'],
  ['ff 53 08', 'call qword ptr [rbx+8]'],
  // x87 (step 4.8), through m.x87, on random stacks, tags and control words.
  ['d9 03', 'fld dword ptr [rbx]'],
  ['dd 03', 'fld qword ptr [rbx]'],
  ['db 2b', 'fld tbyte ptr [rbx]'],
  ['df 03', 'fild word ptr [rbx]'],
  ['db 03', 'fild dword ptr [rbx]'],
  ['df 2b', 'fild qword ptr [rbx]'],
  ['d9 16', 'fst dword ptr [rsi]'],
  ['dd 1e', 'fstp qword ptr [rsi]'],
  ['db 3e', 'fstp tbyte ptr [rsi]'],
  ['db 1e', 'fistp dword ptr [rsi]'],
  ['dd 0e', 'fisttp qword ptr [rsi]'],
  ['df 3e', 'fistp qword ptr [rsi]'],
  ['df 16', 'fist word ptr [rsi]'],
  ['d8 c1', 'fadd st, st(1)'],
  ['de e2', 'fsubrp st(2), st'],
  ['d8 0c 8b', 'fmul dword ptr [rbx+rcx*4]'],
  ['dc 33', 'fdiv qword ptr [rbx]'],
  ['de 3b', 'fidivr word ptr [rbx]'],
  ['db f1', 'fcomi st, st(1)'],
  ['df ea', 'fucomip st, st(2)'],
  ['da c1', 'fcmovb st, st(1)'],
  ['db d3', 'fcmovnbe st, st(3)'],
  ['df e0', 'fnstsw ax'],
  ['dd 3e', 'fnstsw word ptr [rsi]'],
  ['d9 3e', 'fnstcw word ptr [rsi]'],
  ['d9 2b', 'fldcw word ptr [rbx]'],
  ['d9 c9', 'fxch st(1)'],
  ['d9 e0', 'fchs'],
  ['d9 fa', 'fsqrt'],
  ['d9 fc', 'frndint'],
  ['d9 e8', 'fld1'],
  ['d8 d1', 'fcom st(1)'],
  ['de d9', 'fcompp'],
  ['d9 36', 'fnstenv [rsi]'],
  ['66 d9 36', 'fnstenv [rsi] (14 bytes)'],
  ['d9 23', 'fldenv [rbx]'],
  ['dd 36', 'fnsave [rsi]'],
  ['dd 23', 'frstor [rbx]'],
  ['db e3', 'fninit'],
  ['d9 f8', 'fprem'],
  ['9b', 'fwait'],
];

// A small xorshift generator, so failures repeat.
let seed = 0x9e3779b97f4a7c15n;
function rand64() {
  seed ^= (seed << 13n) & 0xffffffffffffffffn; seed ^= seed >> 7n; seed ^= (seed << 17n) & 0xffffffffffffffffn;
  return seed;
}
let seed32 = 1;
const byte = () => { seed32 ^= seed32 << 13; seed32 ^= seed32 >>> 17; seed32 ^= seed32 << 5; return seed32 & 0xff; };
const EDGES = [0n, 1n, 2n, 7n, 0x7fn, 0x80n, 0xffn, 0x7fffn, 0x8000n, 0xffffn, 0x7fffffffn, 0x80000000n, 0xffffffffn,
  0x7fffffffffffffffn, 0x8000000000000000n, 0xffffffffffffffffn, 0xffffffff80000000n];
// Floats that take the special paths: zeros, infinities, NaNs (quiet, signalling,
// negative), denormals, ties, and the edges of the integer conversions.
const SPECIAL = {
  8: [0n, 0x8000000000000000n, 0x3ff0000000000000n, 0xbff8000000000000n, 0x7ff0000000000000n, 0xfff0000000000000n,
    0x7ff8000000000000n, 0x7ff0000000000001n, 0xfff8000000000123n, 1n, 0x800fffffffffffffn, 0x7fefffffffffffffn,
    0x43e0000000000000n, 0xc3e0000000000000n, 0xc3e0000000000001n, 0x41e0000000000000n, 0xc1e0000000200000n, 0xc1e0000000000000n,
    0x4004000000000000n, 0x400c000000000000n, 0xc004000000000000n, 0x3fb999999999999an],
  4: [0n, 0x80000000n, 0x3f800000n, 0xbfc00000n, 0x7f800000n, 0xff800000n, 0x7fc00000n, 0x7f800001n, 0xffc00123n, 1n,
    0x807fffffn, 0x7f7fffffn, 0x5f000000n, 0xdf000000n, 0x4f000000n, 0xcf000000n, 0x40200000n, 0x40600000n, 0xc0200000n, 0x3dcccccdn],
};
const special = (w) => SPECIAL[w][Number(rand64() % BigInt(SPECIAL[w].length))];
const value = () => {
  const r = Number(rand64() & 3n);
  return r === 0 ? EDGES[Number(rand64() % BigInt(EDGES.length))] : r === 1 ? rand64() & 0xfn : rand64();
};

function setup() {
  const mem = new WasmMemory();
  mem.map(CODE, 0x8000, PROT_READ | PROT_EXEC);
  mem.map(DATA, 0x100000, PROT_READ | PROT_WRITE);
  mem.map(STACK, 0x10000, PROT_READ | PROT_WRITE);
  return mem;
}

function state(cpu, mem) {
  return { r: cpu.r.slice(), rip: cpu.rip, flags: cpu.flags, xmm: cpu.xmm.slice(), x87: cpu.x87.state(), windows: WINDOWS.map(([a, n]) => mem.readBytes(a, n)) };
}

test('every lifted instruction matches the interpreter from random states', () => {
  const mem = setup();
  const tr = new Translator({ threshold: 1 });
  const hex = (s) => Uint8Array.from(s.split(' '), (b) => parseInt(b, 16));
  let exits = 0;
  CASES.forEach(([code, text], i) => {
    const at = CODE + i * 64;
    mem.writeBytes(at, Uint8Array.of(...hex(code), 0xcc)); // int3 ends the block
    const region = liftRegion(at, (a) => new CPU(mem).fetch(a));
    assert.ok(region?.blocks?.[0].count === 1, `${text} is lifted`);
    const indexed = new CPU(mem).fetch(at).index === 1;
    for (let trial = 0; trial < 150; trial++) {
      const cpu = new CPU(mem);
      for (let n = 0; n < 16; n++) cpu.r[n] = value();
      cpu.r[3] = BigInt(RBX); cpu.r[4] = BigInt(RSP); cpu.r[6] = BigInt(RSI);
      // rcx as an index stays in the windows, or goes far out of range.
      if (indexed) cpu.r[1] = trial % 4 ? rand64() & 0x3fn : rand64() | (1n << 62n);
      // String instructions: rdi in the window, above rsi's elements, or just above rsi (an overlapping copy).
      if (/movs|stos/.test(text)) {
        cpu.r[1] = trial % 4 ? rand64() & 0x3fn : rand64() | (1n << 62n);
        cpu.r[7] = BigInt(trial % 5 ? RSI + 0x300 : RSI + 1);
      }
      // A dividend that fits rax alone, unsigned or signed, so 64-bit division runs translated.
      if (trial % 3 === 1) cpu.r[2] = 0n;
      if (trial % 3 === 2) cpu.r[2] = cpu.r[0] >> 63n ? 0xffffffffffffffffn : 0n;
      for (let i = 0; i < 256; i++) cpu.xmm[i] = byte();
      // A shift count in an xmm register or memory: in most trials one up to a little past the widest lane.
      if (/\(count\)/.test(text) && trial % 4) {
        const count = Uint8Array.of(trial % 70, 0, 0, 0, 0, 0, 0, 0);
        for (let x = 0; x < 16; x++) cpu.xmm.set(count, 16 * x);
      }
      cpu.flags = 0x202 | (Number(rand64() & 0xfffn) & 0x8d5);
      cpu.fsBase = BigInt(DATA);
      cpu.rip = at;
      for (const [a, n] of WINDOWS) mem.writeBytes(a, Uint8Array.from({ length: n }, byte));
      if (/\(count\)/.test(text) && trial % 4) mem.writeBytes(RBX, Uint8Array.of(trial % 70, 0, 0, 0, 0, 0, 0, 0));
      // Floating point: special operands in most trials, and now and then an MXCSR that is not the default.
      const w = /sd |sd2|2sd|sd$|ss |ss2|2ss|ss$/.test(text) ? (/sd/.test(text) ? 8 : 4) : 0;
      if (w && trial % 4) {
        const put = (bytes, off, v) => { for (let k = 0; k < w; k++) bytes[off + k] = Number((v >> BigInt(8 * k)) & 0xffn); };
        for (let x = 0; x < 16; x++) put(cpu.xmm, 16 * x, special(w));
        for (const a of [RBX, RSI]) { const b = new Uint8Array(w); put(b, 0, special(w)); mem.writeBytes(a, b); }
      }
      cpu.mxcsr = w && trial % 10 === 9 ? 0x1f80 | [0x2000, 0x4000, 0x6000, 0x8000, 0x40][trial % 5] : 0x1f80;
      // x87: a stack of special doubles and random 80-bit values, some registers empty, and now and then another rounding or precision.
      const x = cpu.x87;
      x.top = trial & 7;
      for (let p = 0; p < 8; p++) {
        x.regs[p] = trial % 2 ? x.fromDouble(special(8)) : ((rand64() & 0xffffn) << 64n) | rand64();
        x.tags[p] = (trial + p) % 5 !== 0;
      }
      x.cw = trial % 10 === 9 ? (0x37f & ~0xf00) | (Number(rand64() & 0xfn) << 8) : 0x37f;
      // cmpxchg: in half the trials its operand, [rbx] or rcx, holds what rax does. ret: to a user address in most.
      if (/cmpxchg/.test(text) && trial % 2) { cpu.r[1] = cpu.r[0]; mem.write(RBX, 8, cpu.r[0]); }
      if (/^ret/.test(text) && trial % 4) mem.write(RSP, 8, rand64() & 0x7fffffffn);
      const before = state(cpu, mem);
      const regs = cpu.r.slice(), mxcsr = cpu.mxcsr;
      let fault = null;
      try { cpu.step(); } catch (e) { if (!(e instanceof Fault)) throw e; fault = e; }
      const want = state(cpu, mem);
      // Again from the same state, translated.
      cpu.r = regs.slice(); cpu.rip = at; cpu.flags = before.flags; cpu.xmm.set(before.xmm); cpu.mxcsr = mxcsr; cpu.x87.setState(before.x87);
      WINDOWS.forEach(([a], k) => mem.writeBytes(a, before.windows[k]));
      const n = tr.enter(cpu, mem, 100);
      const got = state(cpu, mem);
      const where = `${text} (trial ${trial}, regs ${regs.map((v) => v.toString(16)).join(' ')}, flags ${before.flags.toString(16)})`;
      if (fault || n === 0) {
        assert.equal(n, 0, `${where}: the region exits before the faulting instruction`);
        assert.deepEqual(got, before, `${where}: and changes nothing`);
        exits++;
      } else {
        assert.equal(n, 1, `${where}: runs one instruction`);
        assert.deepEqual(got, want, where);
      }
    }
  });
  assert.ok(exits < CASES.length * 150 / 5, `most trials run translated (${exits} exits)`);
});

test('every condition and flag reader after a flag writer matches the interpreter', () => {
  // A flag writer, then an instruction that reads the flags, merges into
  // them, or exits before running, in one block.
  const WRITERS = ['48 01 c8', '48 29 c8', '48 39 c8', '48 85 c8', '48 31 c8', '38 c8', '39 c8', '66 39 c8', '00 c8', '83 e1 0f'];
  const READERS = [];
  for (let cc = 0; cc < 16; cc++) {
    const x = cc.toString(16);
    READERS.push(`0f 9${x} c2`, `48 0f 4${x} d1`, `7${x} 02`); // setcc dl; cmovcc rdx, rcx; jcc +2
  }
  READERS.push('48 11 d1', '48 ff c2', '48 d1 e2', '48 89 04 0b'); // adc rcx, rdx; inc rdx; shl rdx, 1; mov [rbx+rcx], rax
  const mem = setup();
  const AT = CODE + 0x10000;
  mem.map(AT, 0x8000, PROT_READ | PROT_EXEC);
  const tr = new Translator({ threshold: 1 });
  const hex = (s) => s.split(' ').map((b) => parseInt(b, 16));
  let i = 0;
  for (const w of WRITERS) {
    for (const r of READERS) {
      const at = AT + 32 * i++;
      mem.writeBytes(at, Uint8Array.of(...hex(w), ...hex(r), 0xcc, 0xcc, 0xcc)); // int3 at both of jcc's targets
      for (let trial = 0; trial < 12; trial++) {
        const cpu = new CPU(mem);
        for (let n = 0; n < 16; n++) cpu.r[n] = value();
        cpu.r[3] = BigInt(RBX); cpu.r[4] = BigInt(RSP);
        if (trial % 2) cpu.r[1] = rand64() & 0x3fn; // in the window, or anywhere
        cpu.flags = 0x202 | (Number(rand64() & 0xfffn) & 0x8d5);
        cpu.rip = at;
        const before = state(cpu, mem);
        const states = [before];
        try { for (let k = 0; k < 2; k++) { cpu.step(); states.push(state(cpu, mem)); } } catch (e) { if (!(e instanceof Fault)) throw e; }
        cpu.r = before.r.slice(); cpu.rip = at; cpu.flags = before.flags;
        WINDOWS.forEach(([a], k) => mem.writeBytes(a, before.windows[k]));
        const n = tr.enter(cpu, mem, 100);
        const where = `${w} then ${r} (trial ${trial}, regs ${before.r.map((v) => v.toString(16)).join(' ')}, flags ${before.flags.toString(16)})`;
        assert.equal(n, states.length - 1, `${where}: runs as far as the interpreter`);
        assert.deepEqual(state(cpu, mem), states[n], where);
      }
    }
  }
});

test('pcmpistri of bytes matches the interpreter for every control byte', () => {
  const mem = setup(), at = CODE + 0x7000;
  for (let imm = 0; imm < 128; imm += 2) {
    mem.writeBytes(at, Uint8Array.of(0x66, 0x0f, 0x3a, 0x63, 0xca, imm, 0xcc)); // pcmpistri xmm1, xmm2, imm
    const tr = new Translator({ threshold: 1, check: 40 }); // which compares, and throws where they differ
    for (let trial = 0; trial < 40; trial++) {
      const cpu = new CPU(mem);
      cpu.rip = at; cpu.r[1] = rand64(); cpu.flags = 0x202 | (Number(rand64() & 0xfffn) & 0x8d5);
      // Few different bytes, and zeros in some, so that strings match and end.
      const letters = trial % 4 + 1, zeros = trial & 4 ? 6n : 40n;
      for (let i = 16; i < 48; i++) cpu.xmm[i] = rand64() % zeros ? 0x7f + Number(rand64() % BigInt(letters)) : 0;
      assert.equal(tr.enter(cpu, mem, 10), (imm & 0xc) === 4 ? 0 : 1); // ranges are left to the interpreter
    }
  }
});

test('an x87 instruction that faults part way through changes nothing, translated', () => {
  // fistp dword ptr [rbx]; int3, with the stack empty (so the status word takes
  // an invalid operation before the store) and rbx on a page inside the
  // address space's range that is not mapped.
  const at = CODE + 0x7800, mem = setup();
  mem.writeBytes(at, Uint8Array.of(0xdb, 0x1b, 0xcc));
  const cpu = new CPU(mem);
  cpu.rip = at; cpu.r[3] = 0x600000n;
  const before = cpu.x87.state();
  assert.equal(new Translator({ threshold: 1 }).enter(cpu, mem, 10), 0);
  assert.deepEqual([cpu.rip, cpu.x87.state()], [at, before]);
  assert.throws(() => cpu.step(), Fault);
});

test('a block runs to its control transfer; regions chain', () => {
  const mem = setup();
  // loop: add rax, rcx; dec rdx; jnz loop; then int3
  mem.writeBytes(CODE, Uint8Array.of(0x48, 0x01, 0xc8, 0x48, 0xff, 0xca, 0x75, 0xf8, 0xcc));
  const cpu = new CPU(mem);
  cpu.rip = CODE; cpu.r[1] = 3n; cpu.r[2] = 1000n;
  const tr = new Translator({ threshold: 1 });
  const n = tr.enter(cpu, mem, 1e9);
  assert.equal(n, 3000);
  assert.equal(cpu.r[0], 3000n);
  assert.equal(cpu.r[2], 0n);
  assert.equal(cpu.rip, CODE + 8);
  assert.equal(cpu.insnCount, 3000);
  assert.equal(tr.stats.entries, 1);
});

test('a region takes in the blocks it branches to that have run, and loops inside', () => {
  const mem = setup();
  // A: dec rcx; jz done.  B: add rax, 2; jmp A.  done: int3
  mem.writeBytes(CODE, Uint8Array.of(0x48, 0xff, 0xc9, 0x74, 0x06, 0x48, 0x83, 0xc0, 0x02, 0xeb, 0xf5, 0xcc));
  const cpu = new CPU(mem);
  cpu.rip = CODE; cpu.r[1] = 1000n;
  const tr = new Translator({ threshold: 1 });
  // A becomes a region alone (B has not run); B's region takes in A, so the loop runs in it.
  assert.equal(tr.enter(cpu, mem, 1e9), 999 * 4 + 2);
  assert.equal(cpu.r[0], 999n * 2n);
  assert.equal(cpu.rip, CODE + 11);
  assert.equal(tr.stats.entries, 1);
  assert.deepEqual(mem.regions.run.get(CODE + 5).blocks.map((b) => [b.rip - CODE, b.count, b.next.map((t) => t - CODE)]), [[5, 2, [0]], [0, 2, [5]]]);
  // Code changing in any of its blocks drops it.
  mem.regions.drop(CODE, CODE + 1);
  assert.equal(mem.regions.run.size, 0);
});

test('a return goes on to the block after the call in the same region', () => {
  const mem = setup();
  // A: call F.  B: dec rcx; jnz A.  int3.  F: add rax, 1; ret
  mem.writeBytes(CODE, Uint8Array.of(0xe8, 0x08, 0, 0, 0, 0x48, 0xff, 0xc9, 0x75, 0xf6, 0xcc, 0x90, 0x90, 0x48, 0x83, 0xc0, 0x01, 0xc3));
  const cpu = new CPU(mem);
  cpu.rip = CODE; cpu.r[1] = 1000n; cpu.r[4] = BigInt(STACK + 0x8000);
  const tr = new Translator({ threshold: 2 });
  // A, F and B run once interpreted; then A is hot, and its region takes in F, and B after the call.
  for (let i = 0; i < 20 && cpu.rip !== CODE + 10; i++) if (!tr.enter(cpu, mem, 10000)) cpu.step();
  assert.equal(cpu.r[0], 1000n);
  assert.deepEqual([tr.stats.lifted, tr.stats.entries, tr.stats.insns], [1, 1, 999 * 5]);
  assert.equal(cpu.rip, CODE + 10);
  assert.deepEqual(mem.regions.run.get(CODE).blocks.map((b) => [b.rip - CODE, b.next.map((t) => t - CODE)]), [[0, [13]], [5, [0]], [13, [5]]]);
});

test('control enters a region at any of its blocks, from the interpreter, another region or another address space', () => {
  // A: dec rcx; jz done.  B: add rax, 2; jmp A.  done: int3.  C: inc rbx; jmp B.  At an address no other test uses.
  const at = CODE + 0x4000, A = at, B = at + 5, C = at + 12;
  const code = Uint8Array.of(0x48, 0xff, 0xc9, 0x74, 0x06, 0x48, 0x83, 0xc0, 0x02, 0xeb, 0xf5, 0xcc, 0x48, 0xff, 0xc3, 0xeb, 0xf4);
  const tr = new Translator({ threshold: 2 }), cpu = new CPU(setup());
  cpu.mem.writeBytes(at, code);
  const run = (cpu, rip) => {
    cpu.rip = rip; cpu.r[0] = 0n; cpu.r[1] = 10n;
    while (cpu.rip !== at + 11) if (!tr.enter(cpu, cpu.mem, 1000)) cpu.step();
    return cpu.r[0];
  };
  assert.equal(run(cpu, A), 18n); // A is hot at its second run, with B
  assert.deepEqual([tr.stats.lifted, tr.stats.entries], [1, 1]);
  assert.equal(run(cpu, B), 20n);
  assert.deepEqual([tr.stats.lifted, tr.stats.entries], [1, 2]);
  new Translator({ threshold: 1 }).enter(Object.assign(cpu, { rip: C }), cpu.mem, 2); // C, a region of its own
  assert.equal(run(cpu, C), 20n); // chains to B
  assert.deepEqual([tr.stats.lifted, tr.stats.entries], [1, 3]);
  const other = new CPU(setup());
  other.mem.writeBytes(at, code);
  assert.equal(run(other, B), 20n); // at its first run
  assert.deepEqual([tr.stats.lifted, tr.stats.entries, tr.stats.reused], [1, 4, 1]);
  // A change to one block ends entry at the others.
  cpu.mem.writeBytes(B + 3, Uint8Array.of(3));
  assert.deepEqual([A, B, C].map((rip) => cpu.mem.regions.run.has(rip)), [false, false, false]);
  assert.equal(run(cpu, C), 30n);
});

test('another address space reuses a region lifted from the same bytes, on its first run', () => {
  // inc rax; int3, at an address no other test uses.
  const at = CODE + 0x6000, code = Uint8Array.of(0x48, 0xff, 0xc0, 0xcc);
  const run = (bytes, tr) => {
    const mem = setup();
    mem.writeBytes(at, bytes);
    const cpu = new CPU(mem);
    cpu.rip = at;
    return { n: tr.enter(cpu, mem, 10), cpu, mem };
  };
  const tr = new Translator({ threshold: 2 });
  assert.equal(run(code, tr).n, 0);           // counted once: not hot yet, nothing to reuse
  const first = run(code, new Translator({ threshold: 1 }));
  assert.equal(first.n, 1);                   // lifted
  const second = run(code, tr);
  assert.equal(second.n, 1);                  // reused at its first run
  assert.equal(second.cpu.r[0], 1n);
  assert.equal(tr.stats.reused, 1);
  // Other bytes at the same address are not the same region.
  assert.equal(run(Uint8Array.of(0x48, 0xff, 0xc8, 0xcc), tr).n, 0); // dec rax
  assert.equal(tr.stats.reused, 1);
});

test('the next address space in a slot takes over the regions the last one left, if it runs the same program and bytes', () => {
  // inc rax; int3, at an address no other test uses.
  const at = CODE + 0x5000, code = Uint8Array.of(0x48, 0xff, 0xc0, 0xcc), dec = Uint8Array.of(0x48, 0xff, 0xc8, 0xcc);
  const pool = new MemoryPool({ maxMemories: 1 });
  const tr = new Translator({ threshold: 1 });
  const run = (exe, bytes) => {
    const mem = pool.create({ low: true, exe });
    mem.map(CODE, 0x8000, PROT_READ | PROT_EXEC);
    mem.writeBytes(at, bytes);
    const cpu = new CPU(mem);
    cpu.rip = at;
    const n = tr.enter(cpu, mem, 10);
    mem.release();
    return [n, cpu.r[0]];
  };
  const stats = () => [tr.stats.lifted, tr.stats.adopted, tr.stats.reused];
  assert.deepEqual(run('a', code), [1, 1n]);
  assert.deepEqual(run('a', code), [1, 1n]);
  assert.deepEqual(stats(), [1, 1, 0]); // taken over, not instantiated again
  assert.deepEqual(run('a', dec), [1, 2n ** 64n - 1n]);
  assert.deepEqual(stats(), [2, 1, 0]); // other bytes: lifted afresh
  assert.deepEqual(run('b', dec), [1, 2n ** 64n - 1n]);
  assert.deepEqual(stats(), [2, 1, 1]); // another program: instantiated from the lifted region
});

test('a region taken over from the last address space in a slot runs x87 instructions on the new one', () => {
  // fld1; fld1; faddp; int3, at an address no other test uses.
  const at = CODE + 0x3000, code = Uint8Array.of(0xd9, 0xe8, 0xd9, 0xe8, 0xde, 0xc1, 0xcc);
  const pool = new MemoryPool({ maxMemories: 1 });
  const tr = new Translator({ threshold: 1 });
  const run = () => {
    const mem = pool.create({ low: true, exe: 'x87' });
    mem.map(CODE, 0x8000, PROT_READ | PROT_EXEC);
    mem.writeBytes(at, code);
    const cpu = new CPU(mem);
    cpu.rip = at;
    const n = tr.enter(cpu, mem, 10);
    mem.release();
    return [n, cpu.x87.toDouble(cpu.x87.st(0))]; // the bits of a double
  };
  assert.deepEqual(run(), [3, 0x4000000000000000n]); // 2.0
  assert.deepEqual(run(), [3, 0x4000000000000000n]); // 2.0
  assert.equal(tr.stats.adopted, 1);
});

test('a block hot only over many address spaces is lifted, for the next to take at its first run', () => {
  // inc rax; int3, at an address no other test uses.
  const at = CODE + 0x4000, code = Uint8Array.of(0x48, 0xff, 0xc0, 0xcc);
  const tr = new Translator({ threshold: 3 });
  const space = () => { const mem = setup(); mem.writeBytes(at, code); return { mem, cpu: new CPU(mem) }; };
  const enter = ({ cpu, mem }) => { cpu.rip = at; return tr.enter(cpu, mem, 10); };
  const a = space();
  assert.equal(enter(a) + enter(space()) + enter(a), 0); // the third run, the second in a: lifted, not instantiated
  assert.deepEqual([tr.stats.lifted, tr.stats.reused], [1, 0]);
  assert.equal(enter(space()), 1);                       // taken at the first run
  assert.deepEqual([tr.stats.lifted, tr.stats.reused], [1, 1]);
});

test('address spaces share decodings of the same bytes, and count runs each on their own', () => {
  // inc rax; int3, at an address no other test uses.
  const at = CODE + 0x7000, code = Uint8Array.of(0x48, 0xff, 0xc0, 0xcc);
  const space = (bytes = code) => { const mem = setup(); mem.writeBytes(at, bytes); return { mem, cpu: new CPU(mem) }; };
  const a = space(), b = space();
  assert.equal(a.cpu.fetch(at), b.cpu.fetch(at));
  const tr = new Translator({ threshold: 3 });
  const enter = ({ cpu, mem }) => { cpu.rip = at; return tr.enter(cpu, mem, 10); };
  assert.equal(enter(a) + enter(b) + enter(a), 0); // lifted at the third run, which is the second in a
  assert.equal(enter(a), 1);                       // instantiated at the third in a
  // A store to the code starts the count again, though the bytes, and so the decoding, are the same.
  a.mem.writeBytes(at, code.subarray(0, 1));
  assert.equal(a.cpu.fetch(at), b.cpu.fetch(at));
  assert.equal(enter(a) + enter(a), 0);
  assert.equal(enter(a), 1);                       // the region lifted before, from the same bytes
  assert.deepEqual([tr.stats.lifted, tr.stats.reused], [1, 2]);
  assert.notEqual(space(Uint8Array.of(0x48, 0xff, 0xc8, 0xcc)).cpu.fetch(at), a.cpu.fetch(at)); // dec rax
});

test('past maxRegions every region is dropped, in every address space, and hot code is translated again', () => {
  // inc rax; int3, at addresses no other test uses.
  const at = CODE + 0x5800, code = Uint8Array.of(0x48, 0xff, 0xc0, 0xcc);
  const space = () => { const mem = setup(); mem.writeBytes(at, code); mem.writeBytes(at + 64, code); return { mem, cpu: new CPU(mem) }; };
  const tr = new Translator({ threshold: 2 });
  const enter = ({ cpu, mem }, rip = at) => { cpu.rip = rip; return tr.enter(cpu, mem, 10); };
  const a = space(), b = space();
  assert.deepEqual([enter(a), enter(a), enter(b)], [0, 1, 1]);
  tr.maxRegions = 1;
  enter(a, at + 64);
  tr.maxRegions = Infinity;
  assert.equal(tr.stats.flushed, 1);
  assert.deepEqual([a, b].map((s) => s.mem.regions.run.size), [0, 0]);
  assert.deepEqual([enter(b), enter(b), enter(a)], [0, 1, 1]);
  assert.equal(b.cpu.r[0], 2n);
  assert.deepEqual([tr.stats.compiled, tr.stats.reused], [2, 2]);
});

test('a chain of regions that runs out of stack between two goes on from there', () => {
  // inc rax; int3, at an address no other test uses.
  const at = CODE + 0x7800, mem = setup(), cpu = new CPU(mem), tr = new Translator({ threshold: 1 });
  mem.writeBytes(at, Uint8Array.of(0x48, 0xff, 0xc0, 0xcc));
  const enter = () => { cpu.rip = at; return tr.enter(cpu, mem, 10); };
  assert.equal(enter(), 1);
  const r = mem.regions.run.get(at), run = r.fn;
  let status = EXIT.NEXT;
  r.fn = (rec, ...rest) => { run(rec, ...rest); new DataView(mem.space.wasm.buffer).setUint32(rec + R.STATUS, status, true); throw new RangeError('Maximum call stack size exceeded'); };
  assert.deepEqual([enter(), cpu.r[0], cpu.rip], [10, 2n, at + 3]);
  status = EXIT.RUNNING; // in the middle of a region
  assert.throws(enter, RangeError);
});

test('a thousand regions lifted one by one come to share a module, wherever they run', () => {
  // inc rax; jmp to the next, 1,100 times, then int3, at an address no other test uses.
  const at = 0x2000000, n = 1100, tr = new Translator({ threshold: 1 });
  const space = () => {
    const mem = setup();
    mem.map(at, n * 16 + 16, PROT_READ | PROT_EXEC);
    for (let i = 0; i < n; i++) mem.writeBytes(at + 16 * i, Uint8Array.of(0x48, 0xff, 0xc0, 0xeb, 0x0b));
    mem.writeBytes(at + 16 * n, Uint8Array.of(0xcc));
    return new CPU(mem);
  };
  const run = (cpu) => { cpu.rip = at; cpu.r[0] = 0n; while (cpu.rip !== at + 16 * n) assert.ok(tr.enter(cpu, cpu.mem, 100)); return cpu.r[0]; };
  const a = space(), b = space();
  tr.enter(Object.assign(b, { rip: at }), b.mem, 1); // b has the first, from a module of its own
  assert.deepEqual([run(a), run(a), run(b), run(b)], [1100n, 1100n, 1100n, 1100n]);
  assert.equal(tr.stats.compiled, n);
  assert.ok(a.mem.regions.instances.size < 200 && b.mem.regions.instances.size < 200, 'most share a module');
});

test('regions are dropped when their code is unmapped or written', () => {
  const mem = setup();
  mem.writeBytes(CODE, Uint8Array.of(0x48, 0xff, 0xc0, 0xcc)); // inc rax
  const cpu = new CPU(mem);
  const tr = new Translator({ threshold: 1 });
  const enter = () => { cpu.rip = CODE; return tr.enter(cpu, mem, 10); };
  assert.equal(enter(), 1);
  assert.equal(mem.regions.run.size, 1);
  mem.flushCode(CODE, CODE + 4096); // munmap, mprotect
  assert.equal(mem.regions.run.size, 0);
  assert.equal(enter(), 1);
  mem.onCodeWrite(CODE / 4096);     // an interpreted store to the page
  assert.equal(mem.regions.run.size, 0);
});

test('the region check catches a region that disagrees with the interpreter', () => {
  const mem = setup();
  mem.writeBytes(CODE, Uint8Array.of(0x48, 0xff, 0xc0, 0xcc)); // inc rax
  const cpu = new CPU(mem);
  const tr = new Translator({ threshold: 1, check: 4 });
  const enter = () => { cpu.rip = CODE; return tr.enter(cpu, mem, 10); };
  assert.equal(enter(), 1); // agrees
  const r = mem.regions.run.get(CODE);
  const real = r.fn;
  r.fn = (off) => { const ret = real(off); new DataView(mem.wasm.buffer).setBigUint64(off, 0n, true); return ret; }; // clobbers rax
  assert.throws(enter, /region check: region at 0x400000 .*register 0/);
});

test('chained regions stop at the budget, with the state of the instructions they ran', () => {
  const mem = setup();
  // loop: add rax, rcx; dec rdx; jnz loop; then int3
  mem.writeBytes(CODE, Uint8Array.of(0x48, 0x01, 0xc8, 0x48, 0xff, 0xca, 0x75, 0xf8, 0xcc));
  const cpu = new CPU(mem);
  cpu.rip = CODE; cpu.r[1] = 1n; cpu.r[2] = 1000n;
  const tr = new Translator({ threshold: 1 });
  const n = tr.enter(cpu, mem, 300);
  assert.ok(n >= 300 && n < 310 && n % 3 === 0, `ran ${n}`);
  assert.equal(cpu.r[0], BigInt(n / 3));
  assert.equal(cpu.r[2], BigInt(1000 - n / 3));
  assert.equal(cpu.rip, CODE);
  assert.equal(tr.enter(cpu, mem, 1e9), 3000 - n); // and runs on from there
  assert.equal(cpu.r[2], 0n);
});
