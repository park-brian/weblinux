#!/usr/bin/env node
// Run an x86-64 Linux program in the reference interpreter.
//
//   node tools/wl.js [--trace] [--stats] PROGRAM [ARGS...]
//   node tools/wl.js --tty PROGRAM [ARGS...]      e.g. --tty busybox sh
//
// The guest sees the host filesystem; its writes stay in memory. Standard
// input is read fully before the program starts, except with --tty, which
// gives the program a terminal connected to this one.

import { readFileSync } from 'node:fs';
import { runProgram } from '../src/run.js';
import { Kernel } from '../src/linux/kernel.js';
import { SIGNAL_NUMBERS } from '../src/linux/signals.js';
import { HostFS } from './lib/hostfs.js';

const args = process.argv.slice(2);
let trace = false, stats = false, tty = false;
while (args[0]?.startsWith('--')) {
  const a = args.shift();
  if (a === '--trace') trace = true;
  else if (a === '--stats') stats = true;
  else if (a === '--tty') tty = true;
}
if (!args.length) { console.error('usage: wl.js [--trace] [--stats] PROGRAM [ARGS...]'); process.exit(2); }

const path = args[0].includes('/') ? new URL(args[0], `file://${process.cwd()}/`).pathname : `/usr/bin/${args[0]}`;
const env = ['PATH=/usr/bin:/bin', 'HOME=/', 'LANG=C', `TERM=${tty ? process.env.TERM ?? 'xterm' : 'dumb'}`];
if (tty) interactive();
else batch();

/** A terminal session: the asynchronous run loop the browser will use, in Node. */
function interactive() {
  const k = new Kernel({ fs: new HostFS('/'), cwd: process.cwd() });
  const term = k.createTty((b) => process.stdout.write(b));
  term.resize(process.stdout.rows ?? 24, process.stdout.columns ?? 80);
  const proc = k.spawn({ path, argv: args, env, tty: term });
  let timer = null;
  const pump = () => {
    clearTimeout(timer);
    timer = null;
    const r = k.run({ realTime: true, maxInstructions: k.insns + 2e6 });
    if (r.done || proc.state !== 'live') {
      process.stdin.setRawMode?.(false);
      process.exit(proc.wstatus & 0x7f ? 128 + (proc.wstatus & 0x7f) : proc.wstatus >> 8);
    }
    if (!r.idle) timer = setTimeout(pump, 0);
    else if (r.deadline !== Infinity) timer = setTimeout(pump, Math.max(0, r.deadline - k.now()));
  };
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', (d) => { term.input(new Uint8Array(d)); pump(); });
  process.stdout.on('resize', () => { term.resize(process.stdout.rows, process.stdout.columns); pump(); });
  pump();
}

function batch() {
let stdin = new Uint8Array(0);
if (!process.stdin.isTTY) { try { stdin = new Uint8Array(readFileSync(0)); } catch { /* no readable stdin */ } }
const t0 = performance.now();
const r = runProgram({
  path, argv: args, stdin, trace, env, fs: new HostFS('/'), cwd: process.cwd(),
});
const ms = performance.now() - t0;
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (trace) for (const s of r.syscalls) console.error(`[${s.pid}] ${s.name}(${s.args.slice(0, 3).map((a) => '0x' + a.toString(16)).join(', ')}) = ${s.ret}`);
if (r.error) console.error(`[wl] ${r.signal}: ${r.error}`);
if (stats || r.error) console.error(`[wl] ${r.instructions.toLocaleString()} instructions in ${ms.toFixed(0)} ms (${(r.instructions / ms / 1000).toFixed(2)} M/s)${Object.keys(r.unknownSyscalls).length ? ', unknown syscalls ' + JSON.stringify(r.unknownSyscalls) : ''}`);
process.exit(r.status ?? 128 + (SIGNAL_NUMBERS[r.signal] ?? 1));
}
