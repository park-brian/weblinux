#!/usr/bin/env node
// Guest instructions per second, interpreted and translated (step 3.4).
//
//   node tools/bench.js [--busybox PATH] [--runs N] [--json FILE]
//
// It fails when a workload's speedup falls below its floor (step 4.9): a
// third or so of what a single cold run on a CI runner reaches, so that
// only a real regression (translation off, a region that stopped
// chaining) trips it, not a runner's noise.
//
// Each workload runs on the WebAssembly memory back end, from a memory pool
// as in the shell, once with the interpreter alone and once with
// translation on, and must give the same output both ways. The best of N
// runs is reported, and where the time of N more translated runs goes, from
// a CPU profile (step 4.3): translated code, the interpreter, translation
// (lifting and compiling), the kernel, guest memory, garbage collection, and
// the rest (host files, the runtime).

import { readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { runProgram } from '../src/run.js';
import { MemoryPool } from '../src/wasm-memory.js';
import { HostFS } from './lib/hostfs.js';
import { ENV } from './lib/cases.js';

const args = process.argv.slice(2);
const opt = { busybox: '/usr/bin/busybox', runs: 3, json: null };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--busybox') opt.busybox = args[++i];
  else if (args[i] === '--runs') opt.runs = +args[++i];
  else if (args[i] === '--json') opt.json = args[++i];
  else { console.error(`unknown option ${args[i]}`); process.exit(2); }
}

const bb = opt.busybox;
const WORKLOADS = [
  { name: 'sha256sum of 256 KB', argv: [bb, 'sha256sum'], stdin: readFileSync(bb).subarray(0, 256 << 10), floor: 10 },
  { name: 'gzip -1 of 128 KB', argv: [bb, 'gzip', '-1', '-c'], stdin: readFileSync(bb).subarray(0, 128 << 10), floor: 10 },
  { name: 'shell loop, 2,000 iterations', argv: [bb, 'sh', '-c', 'i=0; while [ $i -lt 2000 ]; do i=$((i+1)); done; echo $i'], floor: 5 },
  { name: 'shell start', argv: [bb, 'sh', '-c', 'true'], floor: 0 }, // one cold run is mostly lifting and compiling
  { name: 'spawn, 50 processes', argv: [bb, 'sh', '-c', `i=0; while [ $i -lt 50 ]; do ${bb} true; i=$((i+1)); done`], floor: 2 },
];

const fs = new HostFS('/', 256 << 20);
const pool = new MemoryPool();

function once(w, translate) {
  const t0 = performance.now();
  const r = runProgram({ path: w.argv[0], argv: w.argv, env: ENV, fs, cwd: '/tmp', stdin: w.stdin ?? new Uint8Array(0),
    createMemory: (o) => pool.create(o), translate, maxInstructions: 1e10 });
  const ms = performance.now() - t0;
  if (r.status !== 0) throw new Error(`${w.name}: exit ${r.status ?? r.signal} ${r.error ?? ''}`);
  return { ms, insns: r.instructions, translated: r.translated?.insns ?? 0, out: Buffer.from(r.stdout).toString('latin1') };
}

function best(w, translate) {
  let b = null;
  for (let i = 0; i < opt.runs; i++) { const r = once(w, translate); if (!b || r.ms < b.ms) b = r; }
  return b;
}

// Where a sample's time goes, by the function it was taken in.
const PARTS = ['translated', 'interpreter', 'translation', 'kernel', 'memory', 'gc', 'other'];
function part({ functionName: f, url }) {
  if (url === 'node:inspector' || f === '(idle)') return null; // the profiler's own calls
  if (f === 'held') return 'memory'; // wasm-memory.js's scan for pages in use
  if (f.startsWith('wasm-function') || f === 'js-to-wasm') return 'translated';
  if (f === 'Module' || f === 'Instance' || /\/src\/(translate|x86\/lift|wasm\/)/.test(url)) return 'translation';
  if (/\/src\/x86\//.test(url)) return 'interpreter';
  if (/\/src\/linux\//.test(url)) return 'kernel';
  if (/\/src\/(wasm-)?memory\.js/.test(url)) return 'memory';
  if (f === '(garbage collector)') return 'gc';
  return 'other';
}

const session = new Session();
session.connect();
await session.post('Profiler.enable');
await session.post('Profiler.setSamplingInterval', { interval: 100 });
/** The share of N translated runs' time in each part. */
async function split(w) {
  await session.post('Profiler.start');
  for (let i = 0; i < opt.runs; i++) once(w, true);
  const { profile } = await session.post('Profiler.stop');
  const nodes = new Map(profile.nodes.map((n) => [n.id, part(n.callFrame)]));
  const ms = Object.fromEntries(PARTS.map((p) => [p, 0]));
  profile.samples.forEach((id, i) => { const p = nodes.get(id); if (p) ms[p] += profile.timeDeltas[i] ?? 0; });
  const total = Object.values(ms).reduce((a, b) => a + b, 0);
  return Object.fromEntries(PARTS.map((p) => [p, ms[p] / total]));
}

const rows = [];
for (const w of WORKLOADS) {
  const i = best(w, false), t = best(w, true);
  if (i.out !== t.out) throw new Error(`${w.name}: translated output differs`);
  rows.push({ name: w.name, floor: w.floor, insns: i.insns, interpMs: i.ms, transMs: t.ms, translatedShare: t.translated / t.insns, split: await split(w) });
}

const m = (n) => (n / 1e6).toFixed(1);
console.log(`Node ${process.version}, best of ${opt.runs}\n`);
console.log('| Workload | Instructions | Interpreted | Translated | Speedup | Share translated |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const r of rows) {
  console.log(`| ${r.name} | ${m(r.insns)}M | ${m(r.insns / r.interpMs * 1000)}M/s | ${m(r.insns / r.transMs * 1000)}M/s | ` +
    `${(r.interpMs / r.transMs).toFixed(1)}x | ${(r.translatedShare * 100).toFixed(0)}% |`);
}
console.log(`\nWhere a translated run's time goes:\n\n| Workload | ${PARTS.join(' | ')} |\n|---|${PARTS.map(() => '---:').join('|')}|`);
for (const r of rows) console.log(`| ${r.name} | ${PARTS.map((p) => `${(r.split[p] * 100).toFixed(0)}%`).join(' | ')} |`);
if (opt.json) writeFileSync(opt.json, JSON.stringify({ node: process.version, rows }, null, 1));
const slow = rows.filter((r) => r.interpMs / r.transMs < r.floor);
for (const r of slow) console.error(`${r.name}: ${(r.interpMs / r.transMs).toFixed(1)}x, below its floor of ${r.floor}x`);
if (slow.length) process.exit(1);
