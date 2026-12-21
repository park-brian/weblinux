#!/usr/bin/env node
// Guest instructions per second, interpreted and translated (step 3.4).
//
//   node tools/bench.js [--busybox PATH] [--runs N] [--json FILE]
//
// Each workload runs on the WebAssembly memory back end, once with the
// interpreter alone and once with translation on, and must give the same
// output both ways. The best of N runs is reported.

import { readFileSync, writeFileSync } from 'node:fs';
import { runProgram } from '../src/run.js';
import { WasmMemory } from '../src/wasm-memory.js';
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
  { name: 'sha256sum of 256 KB', argv: [bb, 'sha256sum'], stdin: readFileSync(bb).subarray(0, 256 << 10) },
  { name: 'gzip -1 of 128 KB', argv: [bb, 'gzip', '-1', '-c'], stdin: readFileSync(bb).subarray(0, 128 << 10) },
  { name: 'shell loop, 2,000 iterations', argv: [bb, 'sh', '-c', 'i=0; while [ $i -lt 2000 ]; do i=$((i+1)); done; echo $i'] },
  { name: 'shell start', argv: [bb, 'sh', '-c', 'true'] },
];

const fs = new HostFS('/', 256 << 20);

function once(w, translate) {
  const t0 = performance.now();
  const r = runProgram({ path: w.argv[0], argv: w.argv, env: ENV, fs, cwd: '/tmp', stdin: w.stdin ?? new Uint8Array(0),
    createMemory: () => new WasmMemory(), translate, maxInstructions: 1e10 });
  const ms = performance.now() - t0;
  if (r.status !== 0) throw new Error(`${w.name}: exit ${r.status ?? r.signal} ${r.error ?? ''}`);
  return { ms, insns: r.instructions, translated: r.translated?.insns ?? 0, out: Buffer.from(r.stdout).toString('latin1') };
}

function best(w, translate) {
  let b = null;
  for (let i = 0; i < opt.runs; i++) { const r = once(w, translate); if (!b || r.ms < b.ms) b = r; }
  return b;
}

const rows = [];
for (const w of WORKLOADS) {
  const i = best(w, false), t = best(w, true);
  if (i.out !== t.out) throw new Error(`${w.name}: translated output differs`);
  rows.push({ name: w.name, insns: i.insns, interpMs: i.ms, transMs: t.ms, translatedShare: t.translated / t.insns });
}

const m = (n) => (n / 1e6).toFixed(1);
console.log(`Node ${process.version}, best of ${opt.runs}\n`);
console.log('| Workload | Instructions | Interpreted | Translated | Speedup | Share translated |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const r of rows) {
  console.log(`| ${r.name} | ${m(r.insns)}M | ${m(r.insns / r.interpMs * 1000)}M/s | ${m(r.insns / r.transMs * 1000)}M/s | ` +
    `${(r.interpMs / r.transMs).toFixed(1)}x | ${(r.translatedShare * 100).toFixed(0)}% |`);
}
if (opt.json) writeFileSync(opt.json, JSON.stringify({ node: process.version, rows }, null, 1));
