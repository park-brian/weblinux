#!/usr/bin/env node
// Run an x86-64 Linux program in the reference interpreter.
//
//   node tools/wl.js [--trace] [--stats] PROGRAM [ARGS...]
//
// The guest sees the host filesystem read-only. Standard input is read fully
// before the program starts.

import { readFileSync } from 'node:fs';
import { runProgram } from '../src/run.js';
import { SIGNAL_NUMBERS } from '../src/linux/signals.js';
import { HostFS } from './lib/hostfs.js';

const args = process.argv.slice(2);
let trace = false, stats = false;
while (args[0]?.startsWith('--')) {
  const a = args.shift();
  if (a === '--trace') trace = true;
  else if (a === '--stats') stats = true;
}
if (!args.length) { console.error('usage: wl.js [--trace] [--stats] PROGRAM [ARGS...]'); process.exit(2); }

const path = args[0].includes('/') ? new URL(args[0], `file://${process.cwd()}/`).pathname : `/usr/bin/${args[0]}`;
let stdin = new Uint8Array(0);
if (!process.stdin.isTTY) { try { stdin = new Uint8Array(readFileSync(0)); } catch { /* no readable stdin */ } }
const t0 = performance.now();
const r = runProgram({
  path, argv: args, stdin, trace,
  env: ['PATH=/usr/bin:/bin', 'HOME=/', 'LANG=C'], fs: new HostFS('/'), cwd: process.cwd(),
});
const ms = performance.now() - t0;
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (trace) for (const s of r.syscalls) console.error(`[${s.pid}] ${s.name}(${s.args.slice(0, 3).map((a) => '0x' + a.toString(16)).join(', ')}) = ${s.ret}`);
if (r.error) console.error(`[wl] ${r.signal}: ${r.error}`);
if (stats || r.error) console.error(`[wl] ${r.instructions.toLocaleString()} instructions in ${ms.toFixed(0)} ms (${(r.instructions / ms / 1000).toFixed(2)} M/s)${Object.keys(r.unknownSyscalls).length ? ', unknown syscalls ' + JSON.stringify(r.unknownSyscalls) : ''}`);
process.exit(r.status ?? 128 + (SIGNAL_NUMBERS[r.signal] ?? 1));
