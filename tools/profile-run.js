#!/usr/bin/env node
// Where one program's run goes: run it translated, from the host's files or
// an image, with the host's names and network, under the profiler, and print
// its time split as tools/bench.js splits it and the functions with the
// most time of their own (step 8.6).
//
//   node tools/profile-run.js [--image DIR] [--top N] [--out FILE] [--interpret] [--interpreted] -- PROGRAM [ARGS...]
//
// --interpreted also counts the instructions the interpreter runs, by form
// (map, mandatory prefix, opcode and reg field), and lists the most run:
// with translation on, those translated code leaves to the interpreter, and
// every block's first runs. Then the instructions it ran most, by the file
// they are in and their offset there.
// --out writes the CPU profile, which Chromium's devtools open. The program
// runs in /tmp with the bulk run's environment and empty standard input;
// its output is printed after the profile, cut to its last 2,000 bytes.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runProgramAsync } from '../src/run.js';
import { MemoryPool } from '../src/wasm-memory.js';
import { Translator } from '../src/translate.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { CPU } from '../src/x86/cpu.js';
import { HostFS } from './lib/hostfs.js';
import { ENV } from './lib/cases.js';
import { hostResolve } from './lib/resolve.js';
import { hostConnect } from './lib/connect.js';
import { PARTS, profile } from './lib/profile.js';

const args = process.argv.slice(2);
const dash = args.indexOf('--');
const argv = dash < 0 ? [] : args.slice(dash + 1);
const opts = dash < 0 ? args : args.slice(0, dash);
const opt = (name) => (opts.includes(name) ? opts[opts.indexOf(name) + 1] : null);
if (!argv.length) { console.error('usage: profile-run.js [--image DIR] [--top N] [--out FILE] [--interpret] -- PROGRAM [ARGS...]'); process.exit(2); }
const image = opt('--image');

const fs = image ? await ImageFS.open(async (p) => new Uint8Array(readFileSync(join(image, p)))) : new HostFS('/', 256 << 20);
const pool = new MemoryPool();
const translate = !opts.includes('--interpret') && new Translator();
const forms = new Map(); // form -> [count, an instance's bytes]
const places = new Map(); // file:offset -> count
if (opts.includes('--interpreted')) {
  const step = CPU.prototype.step;
  CPU.prototype.step = function () {
    const rip = this.rip;
    const insn = step.call(this);
    const form = (insn.map << 20) | (insn.mandatory << 12) | (insn.opcode << 4) | (insn.reg & 7);
    const f = forms.get(form);
    if (f) f[0]++; else forms.set(form, [1, insn.bytes]);
    const vma = this.mem.vmaAt(rip);
    const place = vma?.name ? `${vma.name}+0x${((vma.offset ?? 0) + rip - vma.start).toString(16)}` : `0x${rip.toString(16)}`;
    places.set(place, (places.get(place) ?? 0) + 1);
    return insn;
  };
}
const t0 = performance.now();
const { result: r, split, top, profile: cpu } = await profile(() => runProgramAsync({
  path: argv[0], argv, env: ENV, fs, cwd: '/tmp', stdin: new Uint8Array(0), createMemory: (o) => pool.create(o),
  translate, resolve: hostResolve, connect: hostConnect, maxInstructions: 1e12,
}), { interval: 500, top: +(opt('--top') ?? 25) });
const secs = (performance.now() - t0) / 1000;

const pct = (x) => `${(x * 100).toFixed(1)}%`.padStart(6);
console.log(`${argv.join(' ')}: exit ${r.status ?? r.signal}, ${(r.instructions / 1e9).toFixed(2)}G instructions in ${secs.toFixed(1)} s ` +
  `(${(r.instructions / secs / 1e6).toFixed(1)}M/s), ${pct((r.translated?.insns ?? 0) / r.instructions).trim()} translated`);
if (r.translated) console.log(`translator: ${JSON.stringify(r.translated)}`);
console.log(`\n${PARTS.map((p) => `${p} ${pct(split[p]).trim()}`).join(', ')}\n\nThe most time of their own:`);
for (const t of top) console.log(`${pct(t.share)}  ${t.name}`);
if (forms.size) {
  const all = [...forms.values()].reduce((n, [k]) => n + k, 0);
  console.log(`\nInterpreted, ${(all / 1e6).toFixed(1)}M in all, the most run forms (an instance's bytes):`);
  for (const [n, bytes] of [...forms.values()].sort((a, b) => b[0] - a[0]).slice(0, 30)) {
    console.log(`${pct(n / all)}  ${String(n).padStart(11)}  ${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
  }
  console.log('\nThe most interpreted instructions, by file and offset:');
  for (const [place, n] of [...places].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`${pct(n / all)}  ${String(n).padStart(11)}  ${place}`);
}
if (opt('--out')) writeFileSync(opt('--out'), JSON.stringify(cpu));
const out = new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr);
console.log(`\n--- output ---\n${out.slice(-2000)}`);
process.exit(r.status === 0 ? 0 : 1);
