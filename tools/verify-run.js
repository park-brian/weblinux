#!/usr/bin/env node
// Run many programs natively and in the interpreter, and compare.
//
//   node tools/verify-run.js [options] [CASES.json ...]
//
// Sources of cases (any mix):
//   CASES.json               [{ "name", "argv": [path, ...], "stdin"?, "cwd"?, "tmpdir"? }, ...]
//                            (tmpdir: run in a fresh empty directory, for cases that write files)
//                            (paths starting with ./ or ../ are relative to the file)
//   --busybox PATH           every applet of a BusyBox binary, run with --help
//   --dir DIR --args "A B"   every x86-64 ELF executable in DIR, run with the given arguments
//
// Options:
//   --jobs N                 parallel workers (default: CPU count)
//   --filter REGEX           only cases whose name matches
//   --max-instructions N     interpreter budget per case (default 2e8)
//   --memory sparse|wasm|pool  guest memory back end (default sparse); pool shares a few
//                            small WebAssembly memories between processes, to test sharing
//   --async                  run through the asynchronous run loop (engine.js), with
//                            standard input arriving after the program starts
//   --record FILE            save native results, so a later run (or a browser) can compare without running natively
//   --expect FILE            compare against recorded native results instead of running natively
//   --json FILE              write every result
//   --show N                 failures to list (default 20)
//
// The report leads with what blocks the most cases: the most common
// unimplemented instruction and unknown system call. Fixing the top line is
// always the best next step.

import { readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, openSync, readSync, closeSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync, fork } from 'node:child_process';
import { join, resolve } from 'node:path';
import { cpus } from 'node:os';
import { runProgram, runProgramAsync } from '../src/run.js';
import { Source } from '../src/linux/files.js';
import { WasmMemory, MemoryPool } from '../src/wasm-memory.js';
import { isElf64X86 } from '../src/elf.js';
import { HostFS } from './lib/hostfs.js';

const ENV = ['PATH=/usr/bin:/bin', 'HOME=/root', 'LANG=C', 'LC_ALL=C', 'TZ=UTC', 'TERM=dumb'];

if (process.send) worker();
else await main();

async function main() {
  const args = process.argv.slice(2);
  const opt = { jobs: cpus().length, filter: null, maxInstructions: 2e8, memory: 'sparse', record: null, expect: null, json: null, show: 20 };
  let cases = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--jobs') opt.jobs = +args[++i];
    else if (a === '--filter') opt.filter = new RegExp(args[++i]);
    else if (a === '--max-instructions') opt.maxInstructions = +args[++i];
    else if (a === '--memory') opt.memory = args[++i];
    else if (a === '--async') opt.async = true;
    else if (a === '--record') opt.record = args[++i];
    else if (a === '--expect') opt.expect = args[++i];
    else if (a === '--json') opt.json = args[++i];
    else if (a === '--show') opt.show = +args[++i];
    else if (a === '--busybox') cases.push(...busyboxCases(args[++i]));
    else if (a === '--dir') {
      const dir = args[++i];
      let extra = ['--version'];
      if (args[i + 1] === '--args') { extra = args[i + 2].split(' ').filter(Boolean); i += 2; }
      cases.push(...dirCases(dir, extra));
    } else {
      // Paths in a cases file that start with ./ or ../ are relative to the file.
      const rel = (p) => (p.startsWith('./') || p.startsWith('../') ? resolve(a, '..', p) : p);
      cases.push(...JSON.parse(readFileSync(a, 'utf8')).map((c) => ({ ...c, argv: [rel(c.argv[0]), ...c.argv.slice(1)], cwd: c.cwd ? rel(c.cwd) : undefined })));
    }
  }
  if (opt.filter) cases = cases.filter((c) => opt.filter.test(c.name));
  if (!cases.length) {
    console.error('no cases: pass a cases file, --busybox PATH or --dir DIR');
    process.exit(2);
  }
  const expected = opt.expect ? new Map(JSON.parse(readFileSync(opt.expect, 'utf8')).map((r) => [r.name, r])) : null;

  const t0 = performance.now();
  const results = [];
  let next = 0;
  // Workers are child processes, replaced when they grow large: a process
  // returns memory to the system when it exits, which threads in one process
  // do not reliably do after running big programs.
  const RECYCLE_RSS = 1.5e9;
  const self = new URL(import.meta.url).pathname;
  await Promise.all(Array.from({ length: Math.min(opt.jobs, cases.length) }, () => new Promise((done) => {
    let w = null, current = null;
    const start = () => {
      w = fork(self, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: ['--max-old-space-size=4096'] });
      w.on('message', onMessage);
      w.on('exit', onExit);
    };
    const feed = () => {
      if (next >= cases.length) { current = null; w.disconnect(); return; }
      current = cases[next++];
      w.send({ c: current, native: expected ? null : true, maxInstructions: opt.maxInstructions, memory: opt.memory, async: opt.async });
    };
    const record = (r) => {
      if (expected) r.native = expected.get(r.name)?.native ?? null;
      results.push(r);
      if (process.stderr.isTTY) process.stderr.write(`\r${results.length}/${cases.length}`);
    };
    const onMessage = ({ result, rss }) => {
      record(result);
      current = null;
      if (rss > RECYCLE_RSS) w.kill(); // onExit starts a fresh worker
      else feed();
    };
    function onExit(code, signal) {
      if (current) {
        // The worker died during a case (out of memory, or a crash in the tool itself).
        record({ name: current.name, argv: current.argv, xfail: current.xfail, native: null,
          emu: { status: null, signal: 'INTERNAL', stdout: '', stderr: '', error: `worker exited (${signal ?? code})`, unimplemented: null, unknownSyscalls: {}, instructions: 0, timedOut: false } });
        current = null;
      }
      if (next < cases.length) { start(); feed(); } else done();
    }
    start();
    feed();
  })));
  if (process.stderr.isTTY) process.stderr.write('\n');
  const secs = (performance.now() - t0) / 1000;

  for (const r of results) r.verdict = verdict(r);
  results.sort((a, b) => a.name.localeCompare(b.name));
  report(results, secs, opt);
  if (opt.record) writeFileSync(opt.record, JSON.stringify(results.map((r) => ({ name: r.name, argv: r.argv, native: r.native })), null, 1));
  if (opt.json) writeFileSync(opt.json, JSON.stringify(results, null, 1));
  process.exit(results.every((r) => r.verdict === 'pass' || r.verdict === 'xfail') ? 0 : 1);
}

function verdict(r) {
  const v = rawVerdict(r);
  if (r.xfail) return v === 'pass' ? 'xpass' : 'xfail';
  return v;
}

function rawVerdict(r) {
  const e = r.emu;
  if (e.signal === 'INTERNAL') return 'internal-error';
  if (!r.native) return 'no-native';
  if (e.unimplemented) return 'unimplemented';
  if (e.signal === 'INTERNAL') return 'internal-error';
  if (e.timedOut) return 'timeout';
  const sameStatus = e.status === r.native.status && e.signal === r.native.signal;
  const sameOut = e.stdout === r.native.stdout;
  const sameErr = e.stderr === r.native.stderr;
  if (sameStatus && sameOut && sameErr) return 'pass';
  if (Object.keys(e.unknownSyscalls).length) return 'unknown-syscall';
  if (!sameStatus) return 'status';
  return sameOut ? 'stderr' : 'stdout';
}

function report(results, secs, opt) {
  const by = (k) => results.filter((r) => r.verdict === k);
  const counts = {};
  for (const r of results) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
  const insns = results.reduce((s, r) => s + r.emu.instructions, 0);
  console.log(`cases: ${results.length} in ${secs.toFixed(1)} s, ${(insns / 1e6).toFixed(1)}M guest instructions interpreted`);
  console.log('verdicts: ' + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', '));

  const unimpl = tally(by('unimplemented').map((r) => r.emu.unimplemented));
  if (unimpl.length) {
    console.log('\nunimplemented instructions, by cases blocked:');
    for (const [k, n] of unimpl.slice(0, 15)) {
      const ex = results.find((r) => r.emu.unimplemented === k);
      console.log(`  ${String(n).padStart(5)}  ${k.padEnd(18)} ${ex.emu.error.replace(/^unimplemented instruction /, '')}`);
    }
  }
  const sys = tally(results.flatMap((r) => Object.keys(r.emu.unknownSyscalls)));
  if (sys.length) {
    console.log('\nunknown system calls, by cases that made them:');
    console.log('  ' + sys.slice(0, 15).map(([k, n]) => `${k}:${n}`).join('  '));
  }
  const fails = results.filter((r) => !['pass', 'xfail', 'unimplemented', 'no-native'].includes(r.verdict));
  if (fails.length) {
    console.log(`\nother failures (${fails.length}):`);
    for (const r of fails.slice(0, opt.show)) console.log(`  ${r.verdict.padEnd(15)} ${r.name}: ${firstDiff(r)}`);
  }
}

function firstDiff(r) {
  const e = r.emu, n = r.native;
  if (e.signal === 'INTERNAL' || e.timedOut) return (e.error ?? 'instruction budget exhausted').split('\n')[0];
  if (e.status !== n.status || e.signal !== n.signal) {
    return `status ${e.signal ?? e.status} vs native ${n.signal ?? n.status}${e.error ? ' (' + e.error + ')' : ''}`;
  }
  const [a, b, which] = e.stdout !== n.stdout ? [e.stdout, n.stdout, 'stdout'] : [e.stderr, n.stderr, 'stderr'];
  const la = a.split('\n'), lb = b.split('\n');
  let i = 0;
  while (i < la.length && la[i] === lb[i]) i++;
  return `${which} line ${i + 1}: ${JSON.stringify((la[i] ?? '<eof>').slice(0, 80))} vs native ${JSON.stringify((lb[i] ?? '<eof>').slice(0, 80))}`;
}

function tally(keys) {
  const m = new Map();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
}

function busyboxCases(path) {
  const r = spawnSync(path, ['--list'], { encoding: 'latin1' });
  return r.stdout.split('\n').filter(Boolean).map((applet) => ({ name: `busybox ${applet} --help`, argv: [path, applet, '--help'] }));
}

function dirCases(dir, extra) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (!st.isFile() || !(st.mode & 0o111) || st.size < 64) continue;
    const head = Buffer.alloc(64);
    const fd = openSync(p, 'r'); readSync(fd, head, 0, 64, 0); closeSync(fd);
    if (!isElf64X86(head)) continue;
    out.push({ name: `${name} ${extra.join(' ')}`.trim(), argv: [p, ...extra] });
  }
  return out;
}

// ---- worker ----

function worker() {
  const fs = new HostFS('/', 256 << 20);
  const latin1 = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
  process.on('disconnect', () => process.exit(0));
  process.on('message', async (msg) => {
    const { c, maxInstructions, memory, async } = msg;
    const stdin = c.stdin != null ? new TextEncoder().encode(c.stdin) : new Uint8Array(0);
    // A case that writes files gets a fresh directory. The interpreter runs
    // first: it never writes to the host, so the native run then starts from
    // the same empty directory.
    const cwd = c.tmpdir ? mkdtempSync('/tmp/verify-run-') : c.cwd ?? '/tmp';
    if (process.env.VERIFY_RUN_LOG) appendFileSync(process.env.VERIFY_RUN_LOG, `start ${c.name} rss=${(process.memoryUsage().rss / 1e6).toFixed(0)}MB\n`);
    const t0 = performance.now();
    let emu;
    const pool = memory === 'pool' ? new MemoryPool({ maxMemories: 4, sliceSize: 64 << 20, keep: 1 }) : null;
    try {
      const opts = {
        path: c.argv[0], argv: c.argv, env: ENV, stdin, fs, cwd, maxInstructions,
        createMemory: pool ? (o) => pool.create(o) : memory === 'wasm' ? () => new WasmMemory() : undefined,
      };
      let r;
      if (async) {
        // Standard input arrives in two parts once the program is running.
        const src = new Source(new Uint8Array(0), { open: true });
        const half = stdin.length >> 1;
        setTimeout(() => { src.push(stdin.subarray(0, half)); setTimeout(() => { src.push(stdin.subarray(half)); src.end(); }, 1); }, 1);
        r = await runProgramAsync({ ...opts, stdin: src });
      } else r = runProgram(opts);
      emu = { status: r.status, signal: r.signal, stdout: latin1(r.stdout), stderr: latin1(r.stderr), error: r.error,
        unimplemented: r.unimplemented, unknownSyscalls: r.unknownSyscalls, instructions: r.instructions, timedOut: r.timedOut };
    } catch (e) {
      emu = { status: null, signal: 'INTERNAL', stdout: '', stderr: '', error: String(e.stack || e), unimplemented: null, unknownSyscalls: {}, instructions: 0, timedOut: false };
    }
    emu.ms = performance.now() - t0;
    let native = null;
    if (msg.native) {
      const n = spawnSync(c.argv[0], c.argv.slice(1), {
        input: stdin, cwd, timeout: 10000, maxBuffer: 16 << 20,
        env: Object.fromEntries(ENV.map((e) => e.split(/=(.*)/s).slice(0, 2))),
      });
      native = { status: n.status, signal: n.signal, stdout: latin1(n.stdout), stderr: latin1(n.stderr) };
    }
    if (c.tmpdir) rmSync(cwd, { recursive: true, force: true });
    process.send({ result: { name: c.name, argv: c.argv, xfail: c.xfail, native, emu }, rss: process.memoryUsage().rss });
  });
}
