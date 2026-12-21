#!/usr/bin/env node
// Run a program natively and in the interpreter one instruction at a time,
// and stop at the first instruction whose results differ.
//
//   node tools/lockstep.js [-x] [-n MAX_STEPS] PROGRAM [ARGS...]
//
//   -x   also compare xmm registers and MXCSR
//   -r N pass the interpreter's state through a CPU record (x86/record.js) every N instructions
//   -c   make cpuid fault natively and answer it from the interpreter's
//        table, so glibc and other programs that check the processor
//        choose the same code on both sides (needs CPUID faulting)
//
// Needs build/stepper (cc -O2 -o build/stepper tools/native/stepper.c).
// The interpreter starts from a copy of the native process at its first
// instruction, so addresses, stack contents and the auxiliary vector match.
// System calls are not run by the interpreter: their results, and the memory
// they wrote, are copied from the native side. Lockstep therefore tests
// instructions; the bulk run tool tests the kernel. Results of cpuid, rdtsc
// and similar machine-dependent instructions are copied too.
//
// Statically linked musl programs are the intended input: they make no
// processor-dependent choices, so the native run never enters code the
// interpreter's baseline CPU would not.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Memory, Fault } from '../src/memory.js';
import { CPU, opcodeKey, REG_NAMES, CF, PF, AF, ZF, SF, OF, DF } from '../src/x86/cpu.js';
import { writeRecord, readRecord, RECORD_SIZE } from '../src/x86/record.js';

const recordBuf = new Uint8Array(RECORD_SIZE);

const args = process.argv.slice(2);
const stepperArgs = [];
let withFp = false, roundTrip = 0;
while (args[0]?.startsWith('-')) {
  const a = args.shift();
  if (a === '-x') { withFp = true; stepperArgs.push('-x'); }
  else if (a === '-n') stepperArgs.push('-n', args.shift());
  else if (a === '-c') stepperArgs.push('-c', cpuidTable());
  else if (a === '-r') roundTrip = +args.shift();
}
if (!args.length) { console.error('usage: lockstep.js [-x] [-c] [-n MAX_STEPS] [-r N] PROGRAM [ARGS...]'); process.exit(2); }
const stepper = fileURLToPath(new URL('../build/stepper', import.meta.url));
if (!existsSync(stepper)) { console.error(`missing ${stepper}: cc -O2 -o build/stepper tools/native/stepper.c`); process.exit(2); }

/** Writes the interpreter's cpuid answers as the stepper's table file. */
function cpuidTable() {
  const c = new CPU(new Memory()), rows = [];
  const leaves = [0, 1, 2, 3, 4, 5, 6, 7, 0xb, 0xd, 0x80000000, 0x80000001, 0x80000002, 0x80000003, 0x80000004, 0x80000005, 0x80000006, 0x80000007, 0x80000008];
  for (const leaf of leaves) for (let sub = 0; sub < 8; sub++) {
    c.r[0] = BigInt(leaf); c.r[1] = BigInt(sub);
    c.cpuid();
    rows.push(leaf, sub, ...[0, 3, 1, 2].map((i) => Number(c.r[i])));
  }
  const file = join(mkdtempSync(join(tmpdir(), 'lockstep-')), 'cpuid');
  writeFileSync(file, new Uint32Array(rows));
  return file;
}

// user_regs_struct field order -> our register numbers
const NATIVE_ORDER = ['r15', 'r14', 'r13', 'r12', 'rbp', 'rbx', 'r11', 'r10', 'r9', 'r8', 'rax', 'rcx', 'rdx', 'rsi', 'rdi', 'orig_rax', 'rip', 'cs', 'eflags', 'rsp', 'ss', 'fs_base', 'gs_base', 'ds', 'es', 'fs', 'gs'];
const IDX = Object.fromEntries(NATIVE_ORDER.map((n, i) => [n, i]));
const REC = 1 + 27 * 8 + (withFp ? 512 : 0);

// ---- stream reader ----

const child = spawn(stepper, [...stepperArgs, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
let waiting = null;
let ended = false;
child.stdout.on('data', (d) => {
  buf = buf.length ? Buffer.concat([buf, d]) : d;
  if (buf.length > 64 << 20) child.stdout.pause();
  if (waiting) { const w = waiting; waiting = null; w(); }
});
child.stdout.on('end', () => { ended = true; if (waiting) { const w = waiting; waiting = null; w(); } });

async function need(n) {
  while (buf.length < n) {
    if (ended) throw new Error('stepper stream ended early');
    child.stdout.resume();
    await new Promise((r) => { waiting = r; });
  }
}
async function take(n) {
  await need(n);
  const out = buf.subarray(0, n);
  buf = buf.subarray(n);
  if (buf.length < 16 << 20) child.stdout.resume();
  return out;
}
const u32 = async () => (await take(4)).readUInt32LE(0);
const u64 = async () => Number((await take(8)).readBigUInt64LE(0));

async function readRegs() {
  const b = Buffer.from(await take(27 * 8));
  const v = (name) => b.readBigUInt64LE(IDX[name] * 8);
  const regs = { gpr: REG_NAMES.map(v), rip: Number(v('rip')), flags: Number(v('eflags')), fsBase: v('fs_base'), gsBase: v('gs_base') };
  if (withFp) {
    const fp = Buffer.from(await take(512));
    regs.mxcsr = fp.readUInt32LE(24);
    regs.xmm = new Uint8Array(fp.subarray(160, 416));
    regs.fx = new Uint8Array(fp.subarray(0, 160)); // x87 control, status, tags and registers
  }
  return regs;
}

async function readRegions(withNewFlag) {
  const n = await u32();
  const out = [];
  for (let i = 0; i < n; i++) {
    const start = await u64(), end = await u64(), prot = await u32();
    const hasData = withNewFlag ? (await take(1))[0] === 1 : true;
    const data = hasData ? new Uint8Array(await take(end - start)) : null;
    out.push({ start, end, prot, data });
  }
  return out;
}

// ---- comparison ----

const ALL = CF | PF | AF | ZF | SF | OF | DF;

/** Flags whose value after `insn` is architecturally defined. */
function definedFlags(insn, cpu) {
  const op = insn.opcode, r = insn.reg & 7;
  if (insn.map === 0) {
    if (op < 0x40 && [0x08, 0x20, 0x30].includes(op & 0x38) && (op & 7) < 6) return ALL & ~AF; // or, and, xor
    if (op === 0x84 || op === 0x85 || op === 0xa8 || op === 0xa9) return ALL & ~AF;              // test
    if ((op === 0x80 || op === 0x81 || op === 0x83) && (r === 1 || r === 4 || r === 6)) return ALL & ~AF;
    if ((op === 0xf6 || op === 0xf7) && r < 2) return ALL & ~AF;
    if ((op === 0xf6 || op === 0xf7) && (r === 4 || r === 5)) return CF | OF | DF;               // mul, imul
    if ((op === 0xf6 || op === 0xf7) && r >= 6) return DF;                                        // div, idiv
    if (op === 0x69 || op === 0x6b) return CF | OF | DF;
    if (op >= 0xc0 && op <= 0xd3 && !(op >= 0xc2 && op <= 0xcf)) {                                // shifts and rotates
      const one = op === 0xd0 || op === 0xd1 || ((op === 0xc0 || op === 0xc1) && (insn.imm & 0x1fn) === 1n);
      let m = r < 4 ? CF | OF | DF : ALL & ~AF;
      if (!one) m &= ~OF;
      return m;
    }
  } else if (insn.map === 1) {
    if (op === 0xaf) return CF | OF | DF;
    if (op === 0xbc || op === 0xbd) return insn.mandatory === 0xf3 ? ALL & ~(OF | SF | AF | PF) : ZF | DF;
    if (op === 0xa3 || op === 0xab || op === 0xb3 || op === 0xbb || op === 0xba) return CF | DF;
    if (op === 0xa4 || op === 0xa5 || op === 0xac || op === 0xad) return ALL & ~(AF | OF);
  }
  return ALL;
}

// x87 state from the FXSAVE image: control word, condition codes and TOP,
// abridged tags, and each register that holds a value. Sticky exception
// flags are not compared. Transcendental results may differ in the last
// bits, as they do between processor models, so they are compared after
// rounding to double.
const TRANSCENDENTAL = new Set([0xf0, 0xf1, 0xf2, 0xf3, 0xf9, 0xfb, 0xfe, 0xff]);
function x87Diffs(insn, nfx) {
  const ours = new Uint8Array(160);
  cpu.x87.save(ours);
  const dv = new DataView(ours.buffer), nv = new DataView(nfx.buffer, nfx.byteOffset);
  const out = [];
  if (dv.getUint16(0, true) !== nv.getUint16(0, true)) out.push(`fcw ${hex(dv.getUint16(0, true))} vs native ${hex(nv.getUint16(0, true))}`);
  const SWMASK = 0x4700 | 0x3800;
  if ((dv.getUint16(2, true) ^ nv.getUint16(2, true)) & SWMASK) out.push(`fsw ${hex(dv.getUint16(2, true) & SWMASK)} vs native ${hex(nv.getUint16(2, true) & SWMASK)}`);
  if (ours[4] !== nfx[4]) out.push(`x87 tags ${hex(ours[4])} vs native ${hex(nfx[4])}`);
  const approx = insn.map === 0 && insn.opcode === 0xd9 && insn.mod === 3 && TRANSCENDENTAL.has(insn.bytes[insn.bytes.length - 1]);
  const top = (dv.getUint16(2, true) >> 11) & 7;
  for (let i = 0; i < 8; i++) {
    if (!((nfx[4] >> ((top + i) & 7)) & 1)) continue;
    const a = ours.subarray(32 + 16 * i, 42 + 16 * i), b = nfx.subarray(32 + 16 * i, 42 + 16 * i);
    const same = approx ? cpu.x87.toNumber(read80(a)) === cpu.x87.toNumber(read80(b)) : a.every((x, j) => x === b[j]);
    if (!same) out.push(`st${i} ${xmmHex(a)} vs native ${xmmHex(b)}`);
  }
  // After an approximate match, continue from the processor's exact result.
  if (approx && !out.length) cpu.x87.restore(nfx);
  return out;
}

function read80(b) {
  let v = 0n;
  for (let i = 9; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function describe(insn) {
  const hex = Array.from(insn.bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
  return `${hex}  (${opcodeKey(insn)})`;
}

function flagNames(f) {
  return [[CF, 'CF'], [PF, 'PF'], [AF, 'AF'], [ZF, 'ZF'], [SF, 'SF'], [OF, 'OF'], [DF, 'DF']].filter(([b]) => f & b).map(([, n]) => n).join(' ') || '-';
}

// ---- main loop ----

const MACHINE_DEPENDENT = (insn) => insn.map === 1 && (insn.opcode === 0xa2 || insn.opcode === 0x31 || (insn.opcode === 0x01 && insn.mod === 3) || (insn.opcode === 0xc7 && insn.mod === 3));

const mem = new Memory();
const cpu = new CPU(mem);

function applyRegs(r) {
  r.gpr.forEach((v, i) => { cpu.r[i] = v; });
  cpu.rip = r.rip;
  cpu.flags = r.flags;
  cpu.fsBase = r.fsBase;
  cpu.gsBase = r.gsBase;
  if (r.xmm) { cpu.xmm.set(r.xmm); cpu.mxcsr = r.mxcsr; cpu.x87.restore(r.fx); }
}

const history = [];
let lastNat = null, prevNat = null;
let steps = 0;

async function main() {
  let tag = String.fromCharCode((await take(1))[0]);
  if (tag !== 'S') throw new Error('expected snapshot');
  for (const r of await readRegions(false)) {
    mem.map(r.start, r.end - r.start, r.prot);
    mem.writeBytes(r.start, r.data);
  }
  if (String.fromCharCode((await take(1))[0]) !== 'R') throw new Error('expected registers');
  applyRegs(await readRegs());

  for (;;) {
    let insn;
    try { insn = cpu.fetch(cpu.rip); } catch (e) { insn = null; }
    const before = cpu.rip;
    let emuFault = null;
    if (insn && insn.map === 1 && insn.opcode === 0x05) {
      cpu.rip += insn.len; // the native side ran the system call
    } else {
      try { cpu.step(); } catch (e) { if (e instanceof Fault) emuFault = e; else throw e; }
    }
    // -r: pass the state through a CPU record every N instructions.
    if (roundTrip && cpu.insnCount % roundTrip === 0) { writeRecord(cpu, recordBuf, 0); readRecord(cpu, recordBuf, 0); }
    tag = String.fromCharCode((await take(1))[0]);
    if (tag === 'E') {
      const status = (await take(4)).readInt32LE(0);
      const sig = (status & 0x7f) && (status & 0x7f) !== 0x7f ? status & 0x7f : (status >> 8) & 0xff;
      const stopped = (status & 0xff) === 0x7f;
      if (emuFault && stopped) {
        console.log(`both sides stopped at 0x${before.toString(16)}: native signal ${sig}, interpreter ${emuFault.signal} (${emuFault.message})`);
        console.log(`${steps.toLocaleString()} instructions matched`);
        process.exit(0);
      }
      console.log(`native process ended after ${steps.toLocaleString()} matching instructions (wait status 0x${status.toString(16)})`);
      process.exit(0);
    }
    if (emuFault) return diverge(insn, before, `interpreter raised ${emuFault.signal}: ${emuFault.message}`, null);
    if (tag === 'M') {
      const regions = await readRegions(true);
      // Drop what is gone, then (re)map new or resized regions with their contents.
      for (const v of [...mem.vmas]) if (!regions.some((r) => r.start <= v.start && r.end >= v.end)) mem.unmap(v.start, v.end - v.start);
      for (const r of regions) {
        if (r.data) { mem.map(r.start, r.end - r.start, r.prot); mem.writeBytes(r.start, r.data); }
        else mem.protect(r.start, r.end - r.start, r.prot);
      }
      cpu.flushCache();
      tag = String.fromCharCode((await take(1))[0]);
    }
    if (tag === 'D') {
      const n = await u32();
      for (let i = 0; i < n; i++) {
        const a = await u64();
        const page = new Uint8Array(await take(4096));
        if (mem.isMapped(a, 4096)) mem.writeBytes(a, page);
      }
      cpu.flushCache();
      tag = String.fromCharCode((await take(1))[0]);
    }
    if (tag !== 'R') throw new Error(`unexpected record ${tag}`);
    prevNat = lastNat;
    let nat = await readRegs();
    lastNat = nat;
    // A single step of a rep-prefixed string instruction runs one iteration.
    // The interpreter ran them all: skip native records until it moves on.
    if (insn && insn.rep && insn.map === 0 && insn.opcode >= 0xa4 && insn.opcode <= 0xaf) {
      while (nat.rip === before && cpu.rip !== before) {
        if (String.fromCharCode((await take(1))[0]) !== 'R') throw new Error('unexpected record inside rep');
        nat = await readRegs();
      }
    }
    steps++;
    if (insn) { history.push([before, insn]); if (history.length > 8) history.shift(); }
    if (!insn || (insn.map === 1 && insn.opcode === 0x05) || MACHINE_DEPENDENT(insn)) { applyRegs(nat); continue; }

    const diffs = [];
    if (cpu.rip !== nat.rip) diffs.push(`rip ${hex(cpu.rip)} vs native ${hex(nat.rip)}`);
    for (let i = 0; i < 16; i++) if (cpu.r[i] !== nat.gpr[i]) diffs.push(`${REG_NAMES[i]} ${hex(cpu.r[i])} vs native ${hex(nat.gpr[i])}`);
    const mask = definedFlags(insn, cpu);
    if ((cpu.flags ^ nat.flags) & mask) diffs.push(`flags ${flagNames(cpu.flags & mask)} vs native ${flagNames(nat.flags & mask)}`);
    if (cpu.fsBase !== nat.fsBase) diffs.push(`fs_base ${hex(cpu.fsBase)} vs native ${hex(nat.fsBase)}`);
    if (withFp) {
      for (let i = 0; i < 16; i++) {
        const a = cpu.xmm.subarray(i * 16, i * 16 + 16), b = nat.xmm.subarray(i * 16, i * 16 + 16);
        if (a.some((x, j) => x !== b[j])) diffs.push(`xmm${i} ${xmmHex(a)} vs native ${xmmHex(b)}`);
      }
      // MXCSR exception flags (bits 0-5) are not recorded: an accepted limitation.
      if ((cpu.mxcsr ^ nat.mxcsr) & ~0x3f) diffs.push(`mxcsr ${hex(cpu.mxcsr)} vs native ${hex(nat.mxcsr)}`);
      diffs.push(...x87Diffs(insn, nat.fx));
    }
    if (diffs.length) return diverge(insn, before, diffs.join('\n  '), nat);
    // Undefined flags: take the native values so they cannot cause a later false alarm.
    cpu.flags = (cpu.flags & mask) | (nat.flags & ~mask);
    if (withFp) cpu.mxcsr = nat.mxcsr;
  }
}

function diverge(insn, rip, what) {
  console.log(`divergence after ${steps.toLocaleString()} matching instructions`);
  console.log('recent instructions:');
  for (const [a, i] of history.slice(0, -1)) console.log(`  ${hex(a)}  ${describe(i)}`);
  console.log(`> ${hex(rip)}  ${insn ? describe(insn) : '(could not fetch)'}`);
  console.log(`  ${what}`);
  if (prevNat?.fx) {
    const top = (prevNat.fx[3] >> 3) & 7;
    const regs = [];
    for (let i = 0; i < 8; i++) if ((prevNat.fx[4] >> ((top + i) & 7)) & 1) regs.push(`st${i}=${xmmHex(prevNat.fx.subarray(32 + 16 * i, 42 + 16 * i))}`);
    console.log(`  x87 before: fcw ${hex(prevNat.fx[0] | (prevNat.fx[1] << 8))} ${regs.join(' ')}`);
  }
  child.kill('SIGKILL');
  process.exit(1);
}

const hex = (v) => '0x' + v.toString(16);
const xmmHex = (b) => Array.from(b).reverse().map((x) => x.toString(16).padStart(2, '0')).join('');

main().catch((e) => { console.error(e.stack || e); child.kill('SIGKILL'); process.exit(2); });
