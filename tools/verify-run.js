#!/usr/bin/env node
// Run many programs natively and in the interpreter, and compare.
//
//   node tools/verify-run.js [options] [CASES.json ...]
//
// Sources of cases (any mix):
//   CASES.json               [{ "name", "argv": [path, ...], "stdin"?, "cwd"?, "tmpdir"?, "xfail"?, "maxInstructions"? }, ...]
//                            (tmpdir: run in a fresh empty directory, for cases that write files;
//                            maxInstructions: this case's budget, for the few that need more)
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
//                            and names and connections out through the host (linux/dns.js, sockets.js); network cases need it
//   --translate              run hot blocks as WebAssembly (step 3.4); implies --memory wasm
//                            unless pool is given
//   --check                  with --translate, also run the first 4 entries of every region in the
//                            interpreter and fail the case where they disagree (the region check)
//   --threshold N            with --translate, lift a block at its Nth run instead of its 100th
//   --record-roundtrip       pass each task's state through its CPU record around every slice
//   --image DIR              run the programs from an image (tools/build-image.js) instead of the
//                            host's files, through the asynchronous run loop; cases run in /tmp
//   --docker IMAGE           with --image: run them natively in containers of IMAGE, the image
//                            DIR was built from (without it, or --expect, there is nothing to compare)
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
import { join } from 'node:path';
import { cpus } from 'node:os';
import { runProgram, runProgramAsync } from '../src/run.js';
import { hostResolve } from './lib/resolve.js';
import { hostConnect } from './lib/connect.js';
import { Source } from '../src/linux/files.js';
import { WasmMemory, MemoryPool } from '../src/wasm-memory.js';
import { Translator } from '../src/translate.js';
import { isElf64X86 } from '../src/elf.js';
import { HostFS } from './lib/hostfs.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { verdict, report, ENV, loadCases } from './lib/cases.js';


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
    else if (a === '--record-roundtrip') opt.recordRoundTrip = true;
    else if (a === '--translate') opt.translate = { ...opt.translate };
    else if (a === '--check') opt.translate = { ...opt.translate, check: 4 };
    else if (a === '--threshold') opt.translate = { ...opt.translate, threshold: +args[++i] };
    else if (a === '--image') { opt.image = args[++i]; opt.async = true; }
    else if (a === '--docker') opt.docker = args[++i];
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
      cases.push(...loadCases(a));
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
      w.send({ c: current, native: !expected && (!opt.image || opt.docker), maxInstructions: opt.maxInstructions, memory: opt.memory, async: opt.async, recordRoundTrip: opt.recordRoundTrip, translate: opt.translate, image: opt.image, docker: opt.docker });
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
  let fs = null;
  const latin1 = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
  process.on('disconnect', () => process.exit(0));
  process.on('message', async (msg) => {
    const { c, maxInstructions, async, recordRoundTrip, translate, image, docker } = msg;
    fs ??= image ? await ImageFS.open(async (p) => new Uint8Array(readFileSync(join(image, p)))) : new HostFS('/', 256 << 20);
    const memory = translate && msg.memory === 'sparse' ? 'wasm' : msg.memory;
    const translator = translate && new Translator(translate);
    const stdin = c.stdin != null ? new TextEncoder().encode(c.stdin) : new Uint8Array(0);
    // A case that writes files gets a fresh directory. The interpreter runs
    // first: it never writes to the host, so the native run then starts from
    // the same empty directory. From an image, both start from its /tmp.
    const tmpdir = c.tmpdir && !image;
    const cwd = tmpdir ? mkdtempSync('/tmp/verify-run-') : image ? '/tmp' : c.cwd ?? '/tmp';
    if (process.env.VERIFY_RUN_LOG) appendFileSync(process.env.VERIFY_RUN_LOG, `start ${c.name} rss=${(process.memoryUsage().rss / 1e6).toFixed(0)}MB\n`);
    const t0 = performance.now();
    let emu;
    const pool = memory === 'pool' ? new MemoryPool({ maxMemories: 4, sliceSize: 64 << 20, keep: 1 }) : null;
    try {
      const opts = {
        path: c.argv[0], argv: c.argv, env: ENV, stdin, fs, cwd, maxInstructions: c.maxInstructions ?? maxInstructions, recordRoundTrip, translate: translator,
        createMemory: pool ? (o) => pool.create(o) : memory === 'wasm' ? () => new WasmMemory() : undefined,
      };
      let r;
      if (async) {
        // Standard input arrives in two parts once the program is running.
        const src = new Source(new Uint8Array(0), { open: true });
        const half = stdin.length >> 1;
        setTimeout(() => { src.push(stdin.subarray(0, half)); setTimeout(() => { src.push(stdin.subarray(half)); src.end(); }, 1); }, 1);
        r = await runProgramAsync({ ...opts, stdin: src, resolve: hostResolve, connect: hostConnect }); // the host's names and network
      } else r = runProgram(opts);
      emu = { status: r.status, signal: r.signal, stdout: latin1(r.stdout), stderr: latin1(r.stderr), error: r.error,
        unimplemented: r.unimplemented, unknownSyscalls: r.unknownSyscalls, instructions: r.instructions, translated: r.translated?.insns ?? 0, timedOut: r.timedOut,
        crashes: r.crashes.map((x) => x.text) };
    } catch (e) {
      emu = { status: null, signal: 'INTERNAL', stdout: '', stderr: '', error: String(e.stack || e), unimplemented: null, unknownSyscalls: {}, instructions: 0, timedOut: false };
    }
    emu.ms = performance.now() - t0;
    let native = null;
    if (msg.native) {
      const env = Object.fromEntries(ENV.map((e) => e.split(/=(.*)/s).slice(0, 2)));
      const run = () => docker
        ? spawnSync('docker', ['run', '--rm', '-i', '-w', cwd, ...ENV.flatMap((e) => ['-e', e]), docker, ...c.argv], { input: stdin, timeout: 60000, maxBuffer: 16 << 20 })
        : spawnSync(c.argv[0], c.argv.slice(1), { input: stdin, cwd, timeout: 60000, maxBuffer: 16 << 20, env });
      let n = run();
      if (n.error?.code === 'ETIMEDOUT') n = run(); // the network stalls at times; a run cut short is nothing to compare with
      native = { status: n.status, signal: n.signal, stdout: latin1(n.stdout), stderr: latin1(n.stderr) };
    }
    if (tmpdir) rmSync(cwd, { recursive: true, force: true });
    process.send({ result: { name: c.name, argv: c.argv, xfail: c.xfail, native, emu }, rss: process.memoryUsage().rss });
  });
}
