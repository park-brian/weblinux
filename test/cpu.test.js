import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Memory, Fault, PROT_READ, PROT_WRITE, PROT_EXEC } from '../src/memory.js';
import { CPU, CF, ZF, SF, OF, PF } from '../src/x86/cpu.js';

const CODE = 0x400000, DATA = 0x600000;

/** Run a byte string of instructions with initial registers; returns the CPU. */
function run(hex, regs = {}, flags = 0x202) {
  const mem = new Memory();
  const bytes = Uint8Array.from(hex.trim().split(/\s+/), (b) => parseInt(b, 16));
  mem.map(CODE, 4096, PROT_READ | PROT_EXEC);
  mem.writeBytes(CODE, bytes);
  mem.map(DATA, 4096, PROT_READ | PROT_WRITE);
  const cpu = new CPU(mem);
  cpu.rip = CODE;
  cpu.flags = flags;
  cpu.r[4] = BigInt(DATA + 4096);
  for (const [k, v] of Object.entries(regs)) cpu.r[['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi'].indexOf(k)] = BigInt(v);
  while (cpu.rip < CODE + bytes.length) cpu.step();
  return cpu;
}

test('add sets carry, overflow, zero, sign, parity', () => {
  let c = run('01 c8', { rax: 0xffffffff, rcx: 1 }); // add eax, ecx
  assert.equal(c.r[0], 0n);
  assert.ok(c.flags & CF && c.flags & ZF && c.flags & PF && !(c.flags & OF));
  c = run('01 c8', { rax: 0x7fffffff, rcx: 1 });
  assert.equal(c.r[0], 0x80000000n);
  assert.ok(c.flags & OF && c.flags & SF && !(c.flags & CF));
});

test('32-bit writes zero the upper half, 8 and 16-bit writes do not', () => {
  assert.equal(run('89 c8', { rax: -1, rcx: 5 }).r[0], 5n);                       // mov eax, ecx
  assert.equal(run('66 89 c8', { rax: 0x1111111111111111n, rcx: 0x2222 }).r[0], 0x1111111111112222n);
  assert.equal(run('88 cc', { rax: 0x1111, rcx: 0x33 }).r[0], 0x3311n);           // mov ah, cl
  assert.equal(run('40 88 ce', { rsi: 0x1111, rcx: 0x33 }).r[6], 0x1133n);        // mov sil, cl
});

test('cmov with a false condition still zero-extends a 32-bit destination', () => {
  const c = run('85 c0 0f 45 c1', { rax: 0xffffffff00000000n, rcx: 7 }); // test eax,eax; cmovne eax, ecx
  assert.equal(c.r[0], 0n);
});

test('shifts and rotates', () => {
  assert.equal(run('48 c1 e0 04', { rax: 0x0f00000000000001n }).r[0], 0xf000000000000010n);
  const c = run('d1 e8', { rax: 3 }); // shr eax, 1
  assert.equal(c.r[0], 1n);
  assert.ok(c.flags & CF);
  assert.equal(run('48 c1 f8 3f', { rax: 0x8000000000000000n }).r[0], 0xffffffffffffffffn); // sar rax, 63
  assert.equal(run('c1 c0 08', { rax: 0x12345678 }).r[0], 0x34567812n); // rol eax, 8
});

test('multiply and divide', () => {
  let c = run('48 f7 e1', { rax: 0xffffffffffffffffn, rcx: 2 }); // mul rcx
  assert.equal(c.r[0], 0xfffffffffffffffen);
  assert.equal(c.r[2], 1n);
  assert.ok(c.flags & CF && c.flags & OF);
  c = run('48 99 48 f7 f9', { rax: -7, rcx: 2 }); // cqo; idiv rcx
  assert.equal(BigInt.asIntN(64, c.r[0]), -3n);
  assert.equal(BigInt.asIntN(64, c.r[2]), -1n);
  assert.throws(() => run('f7 f1', { rax: 1, rcx: 0 }), (e) => e instanceof Fault && e.signal === 'SIGFPE');
});

test('push, call and ret use the stack', () => {
  // call +0 (pushes the next address); pop rax
  const c = run('e8 00 00 00 00 58');
  assert.equal(c.r[0], BigInt(CODE + 5));
  assert.equal(c.r[4], BigInt(DATA + 4096));
});

test('rep stosb fills memory', () => {
  const c = run('f3 aa', { rax: 0xab, rcx: 16, rdi: DATA });
  assert.equal(c.r[1], 0n);
  assert.equal(c.mem.read8(DATA + 15), 0xab);
  assert.equal(c.mem.read8(DATA + 16), 0);
});

test('a store to a read-only page faults and leaves rip at the instruction', () => {
  const mem = new Memory();
  mem.map(CODE, 4096, PROT_READ | PROT_EXEC);
  mem.writeBytes(CODE, Uint8Array.of(0x89, 0x07)); // mov [rdi], eax
  const cpu = new CPU(mem);
  cpu.rip = CODE;
  cpu.r[7] = BigInt(CODE);
  assert.throws(() => cpu.step(), (e) => e.signal === 'SIGSEGV');
  assert.equal(cpu.rip, CODE);
});

test('SSE2 integer compare and mask', () => {
  // pcmpeqb xmm0, xmm1 ; pmovmskb eax, xmm0
  const mem = new Memory();
  mem.map(CODE, 4096, PROT_READ | PROT_EXEC);
  mem.writeBytes(CODE, Uint8Array.of(0x66, 0x0f, 0x74, 0xc1, 0x66, 0x0f, 0xd7, 0xc0));
  const cpu = new CPU(mem);
  cpu.rip = CODE;
  cpu.xmm.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], 0);
  cpu.xmm.set([1, 0, 3, 0, 5, 0, 7, 0, 9, 0, 11, 0, 13, 0, 15, 0], 16);
  cpu.step(); cpu.step();
  assert.equal(cpu.r[0], 0x5555n);
});

test('cvtsi2ss from a 64-bit integer rounds once', () => {
  // 2^60 + 2^36 + 1: rounding to double first lands on a tie and then rounds down; the right answer rounds up.
  const v = (1n << 60n) + (1n << 36n) + 1n;
  const mem = new Memory();
  mem.map(CODE, 4096, PROT_READ | PROT_EXEC);
  mem.writeBytes(CODE, Uint8Array.of(0xf3, 0x48, 0x0f, 0x2a, 0xc0)); // cvtsi2ss xmm0, rax
  const cpu = new CPU(mem);
  cpu.rip = CODE;
  cpu.r[0] = v;
  cpu.step();
  const f = new Float32Array(cpu.xmm.buffer, 0, 1)[0];
  assert.equal(BigInt(f), (1n << 60n) + (1n << 37n));
});

test('rcpps and rsqrtps are within the error the architecture promises', () => {
  const f = new Float32Array([3, -7e-20, 0, 8e37, 2, 1e-30, 4e37, Infinity]);
  const xs = [f.subarray(0, 4), f.subarray(4)];
  for (const [op, sqrt, x] of [['53', false, xs[0]], ['53', false, xs[1]], ['52', true, xs[1]]]) {
    const cpu = new CPU(new Memory());
    cpu.mem.map(CODE, 4096, PROT_READ | PROT_WRITE | PROT_EXEC);
    cpu.mem.writeBytes(CODE, Uint8Array.from([0x0f, parseInt(op, 16), 0xc1])); // xmm0, xmm1
    cpu.rip = CODE;
    new Float32Array(cpu.xmm.buffer, 16, 4).set(x);
    cpu.step();
    new Float32Array(cpu.xmm.buffer, 0, 4).forEach((got, i) => {
      const want = 1 / (sqrt ? Math.sqrt(x[i]) : x[i]);
      assert.ok(got === want || Math.abs(got / want - 1) <= 1.5 * 2 ** -12, `${op} ${x[i]}: ${got} want ${want}`);
    });
  }
});

test('rep movsb with a 32-bit address size wraps rsi and rdi at 4 GB', () => {
  const c = run('67 f3 a4', { rcx: 1, rsi: 0x1_0060_0000, rdi: 0x1_0060_0010 });
  assert.equal(c.r[6], 0x600001n);
  assert.equal(c.r[7], 0x600011n);
});

test('rep movs and rep stos match the same instruction one element at a time', () => {
  // Three pages with a pattern and an unmapped one after them; copies that
  // overlap either way, cross pages, straddle a page end, and fault part way.
  const start = (bytes) => {
    const mem = new Memory();
    mem.map(CODE, 4096, PROT_READ | PROT_EXEC);
    mem.writeBytes(CODE, Uint8Array.from(bytes));
    mem.map(DATA, 3 * 4096, PROT_READ | PROT_WRITE);
    mem.writeBytes(DATA, Uint8Array.from({ length: 3 * 4096 }, (_, i) => (i * 7 + 3) & 0xff));
    const cpu = new CPU(mem);
    cpu.rip = CODE;
    return cpu;
  };
  const state = (cpu, fault) => ({ rcx: cpu.r[1], rsi: cpu.r[6], rdi: cpu.r[7], rip: cpu.rip, fault, data: cpu.mem.readBytes(DATA, 3 * 4096) });
  for (const op of [[0xa4], [0x66, 0xa5], [0xa5], [0x48, 0xa5], [0xaa], [0x66, 0xab], [0xab], [0x48, 0xab]]) {
    for (const [src, dst, count] of [[0, 1, 5000], [0, 3, 3000], [5, 0, 3000], [100, 4090, 9], [4093, 8000, 700], [0, 4096, 2000], [9000, 12000, 300], [0, 8, 0]]) {
      const regs = (cpu) => { cpu.r[0] = 0x1122334455667788n; cpu.r[1] = BigInt(count); cpu.r[6] = BigInt(DATA + src); cpu.r[7] = BigInt(DATA + dst); };
      const rep = start([0xf3, ...op]);
      regs(rep);
      let fault = null;
      try { rep.step(); } catch (e) { fault = e.signal; }
      const one = start(op);
      regs(one);
      let faultOne = null;
      try { for (; one.r[1]; one.r[1]--) { one.step(); one.rip = CODE; } } catch (e) { faultOne = e.signal; }
      if (!faultOne && rep.rip !== CODE) one.rip = rep.rip; // past the instruction once done
      assert.deepEqual(state(rep, fault), state(one, faultOne), `${op.map((b) => b.toString(16)).join(' ')} from +${src} to +${dst}, ${count}`);
    }
  }
});
