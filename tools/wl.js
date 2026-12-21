#!/usr/bin/env node
// Run an x86-64 Linux program in the reference interpreter.
//
//   node tools/wl.js [--strace] [--stats] PROGRAM [ARGS...]
//   node tools/wl.js --tty PROGRAM [ARGS...]      e.g. --tty busybox sh
//   node tools/wl.js --image DIR PROGRAM [ARGS...] e.g. --image build/alpine /bin/sh -c 'cat /etc/os-release'
//
// The guest sees the host filesystem, or with --image an image directory
// (tools/build-image.js) and the image's environment; its writes stay in memory. Standard
// input is read fully before the program starts, except with --tty, which
// gives the program a terminal connected to this one. --strace prints every
// system call in strace's form. A process killed by a fault gets a crash
// report on standard error.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runProgram, runProgramAsync } from '../src/run.js';
import { hostResolve } from './lib/resolve.js';
import { hostConnect } from './lib/connect.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { Kernel } from '../src/linux/kernel.js';
import { Engine } from '../src/engine.js';
import { formatSyscall } from '../src/linux/diagnostics.js';
import { SIGNAL_NUMBERS } from '../src/linux/signals.js';
import { HostFS } from './lib/hostfs.js';

const args = process.argv.slice(2);
let trace = false, stats = false, tty = false, image = null;
while (args[0]?.startsWith('--')) {
  const a = args.shift();
  if (a === '--strace' || a === '--trace') trace = true;
  else if (a === '--stats') stats = true;
  else if (a === '--tty') tty = true;
  else if (a === '--image') image = args.shift();
}
if (!args.length) { console.error('usage: wl.js [--strace] [--stats] [--tty | --image DIR] PROGRAM [ARGS...]'); process.exit(2); }

const fs = image ? await ImageFS.open(async (p) => new Uint8Array(readFileSync(join(image, p)))) : new HostFS('/');
const path = image ? args[0] : args[0].includes('/') ? new URL(args[0], `file://${process.cwd()}/`).pathname : `/usr/bin/${args[0]}`;
const env = fs.manifest?.config?.env.length ? fs.manifest.config.env
  : ['PATH=/usr/bin:/bin', 'HOME=/', 'LANG=C', `TERM=${tty ? process.env.TERM ?? 'xterm' : 'dumb'}`];
const cwd = image ? fs.manifest.config?.cwd ?? '/' : process.cwd();
if (tty) interactive();
else batch();

/** A terminal session through the asynchronous run loop, as in the browser. */
async function interactive() {
  const k = new Kernel({ fs, cwd, resolve: hostResolve, connect: hostConnect });
  const term = k.createTty((b) => process.stdout.write(b));
  term.resize(process.stdout.rows ?? 24, process.stdout.columns ?? 80);
  k.onCrash = (report) => process.stderr.write(`\r\n[wl] ${report.text.replace(/\n/g, '\r\n')}\r\n`);
  const proc = await k.spawnAsync({ path, argv: args, env, tty: term });
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', (d) => term.input(new Uint8Array(d)));
  process.stdout.on('resize', () => term.resize(process.stdout.rows, process.stdout.columns));
  await new Engine(k).run();
  process.stdin.setRawMode?.(false);
  process.exit(proc.wstatus & 0x7f ? 128 + (proc.wstatus & 0x7f) : proc.wstatus >> 8);
}

async function batch() {
let stdin = new Uint8Array(0);
if (!process.stdin.isTTY) { try { stdin = new Uint8Array(readFileSync(0)); } catch { /* no readable stdin */ } }
const t0 = performance.now();
// An image's files are fetched as they are read, which needs the asynchronous loop.
// Names and connections out go through the host only in the asynchronous loop, which can wait for them.
const r = await (image ? runProgramAsync : runProgram)({ path, argv: args, stdin, trace, env, fs, cwd, resolve: image ? hostResolve : null, connect: image ? hostConnect : null });
const ms = performance.now() - t0;
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (trace) for (const s of r.syscalls) console.error(formatSyscall(s));
for (const c of r.crashes) console.error(`[wl] ${c.text}`);
if (r.error && !r.crashes.length) console.error(`[wl] ${r.signal}: ${r.error}`);
if (r.timedOut) console.error(`[wl] stopped after ${r.instructions.toLocaleString()} instructions, the budget`);
if (stats || r.error) console.error(`[wl] ${r.instructions.toLocaleString()} instructions in ${ms.toFixed(0)} ms (${(r.instructions / ms / 1000).toFixed(2)} M/s)${Object.keys(r.unknownSyscalls).length ? ', unknown syscalls ' + JSON.stringify(r.unknownSyscalls) : ''}`);
process.exit(r.status ?? 128 + (SIGNAL_NUMBERS[r.signal] ?? 1));
}
