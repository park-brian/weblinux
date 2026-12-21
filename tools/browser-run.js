#!/usr/bin/env node
// Run bulk cases in Chromium and compare with native runs.
//
//   node tools/browser-run.js [--expect FILE] [--filter REGEX] [--max-instructions N] [--translate] [--json FILE] CASES.json ...
//
// Each case first runs in the interpreter here, with a filesystem that notes
// every path it touches. Those files (and the names in directories it lists)
// go into one tar archive, which the page (web/run.html) loads as its filesystem.
// The page then runs every case through the asynchronous run loop with
// WebAssembly memories, as the browser shell does. Native results come from
// running each case here, or from a file that `verify-run --record` wrote.

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, lstatSync, readlinkSync, readdirSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { runProgram } from '../src/run.js';
import { writeTar } from '../src/linux/tar.js';
import { HostFS } from './lib/hostfs.js';
import { ENV, loadCases, verdict, report } from './lib/cases.js';
import { serve } from './serve.js';

const args = process.argv.slice(2);
const opt = { expect: null, filter: null, maxInstructions: 2e8, json: null, show: 20 };
let cases = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--expect') opt.expect = args[++i];
  else if (a === '--filter') opt.filter = new RegExp(args[++i]);
  else if (a === '--max-instructions') opt.maxInstructions = +args[++i];
  else if (a === '--json') opt.json = args[++i];
  else if (a === '--translate') opt.translate = true;
  else if (a === '--show') opt.show = +args[++i];
  else cases.push(...loadCases(a));
}
if (opt.filter) cases = cases.filter((c) => opt.filter.test(c.name));
if (!cases.length) { console.error('no cases: pass a cases file'); process.exit(2); }
const expected = opt.expect ? new Map(JSON.parse(readFileSync(opt.expect, 'utf8')).map((r) => [r.name, r])) : null;
const latin1 = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');

/** A host filesystem that notes what it is asked for. */
class TracingFS extends HostFS {
  constructor() { super('/'); this.touched = new Set(); this.listed = new Set(); }
  stat(p, follow) { this.touched.add(p); return super.stat(p, follow); }
  readFile(p) { this.touched.add(p); return super.readFile(p); }
  readlink(p) { this.touched.add(p); return super.readlink(p); }
  readdir(p) { this.listed.add(p); return super.readdir(p); }
}

// ---- here: trace each case, and run it natively ----

const fs = new TracingFS();
const dirs = new Set(['/tmp']);
const prepared = [];
for (const c of cases) {
  // A case that writes files runs in a fresh directory: the same empty path in the archive.
  const cwd = c.tmpdir ? mkdtempSync('/tmp/browser-run-') : c.cwd ?? '/tmp';
  const stdin = new TextEncoder().encode(c.stdin ?? '');
  runProgram({ path: c.argv[0], argv: c.argv, env: ENV, stdin, fs, cwd, maxInstructions: opt.maxInstructions });
  let native = expected?.get(c.name)?.native ?? null;
  if (!expected) {
    const n = spawnSync(c.argv[0], c.argv.slice(1), { input: stdin, cwd, timeout: 10000, maxBuffer: 16 << 20, env: Object.fromEntries(ENV.map((e) => e.split(/=(.*)/s).slice(0, 2))) });
    native = { status: n.status, signal: n.signal, stdout: latin1(n.stdout), stderr: latin1(n.stderr) };
  }
  if (c.tmpdir) { rmSync(cwd, { recursive: true, force: true }); dirs.add(cwd); }
  prepared.push({ c, cwd, native });
}

// ---- the archive ----

const entries = new Map();
const MAX_FILE = 64 << 20;
/** Add a path, every directory above it, and whatever a symbolic link on the way points to. */
function add(p, depth = 0) {
  if (entries.has(p) || depth > 16) return;
  const parts = p.split('/').filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    const q = '/' + parts.slice(0, i).join('/');
    if (entries.has(q) && entries.get(q).type !== 'link') continue;
    let st;
    try { st = lstatSync(q); } catch { return; }
    if (st.isSymbolicLink()) {
      const link = readlinkSync(q);
      entries.set(q, { path: q, type: 'link', link });
      const target = resolve(dirname(q), link);
      add(i === parts.length ? target : target + '/' + parts.slice(i).join('/'), depth + 1);
      return;
    }
    if (st.isDirectory()) { if (!entries.has(q)) entries.set(q, { path: q, type: 'dir', mode: st.mode & 0o7777 }); }
    else if (st.isFile() && i === parts.length) {
      entries.set(q, { path: q, type: 'file', mode: st.mode & 0o7777, data: st.size <= MAX_FILE ? new Uint8Array(readFileSync(q)) : new Uint8Array(0) });
    } else return;
  }
}
for (const p of fs.touched) add(p);
// A listed directory gets all its names, but only touched files keep their
// contents: the others are empty, which is enough for a listing.
for (const d of fs.listed) {
  add(d);
  let names = [];
  try { names = readdirSync(d, { withFileTypes: true }); } catch { /* gone */ }
  for (const e of names) {
    const p = d === '/' ? `/${e.name}` : `${d}/${e.name}`;
    if (entries.has(p) || fs.touched.has(p)) continue;
    if (e.isDirectory()) entries.set(p, { path: p, type: 'dir', mode: 0o755 });
    else if (e.isSymbolicLink()) entries.set(p, { path: p, type: 'link', link: readlinkSync(p) });
    else if (e.isFile()) entries.set(p, { path: p, type: 'file', mode: lstatSync(p).mode & 0o7777, data: new Uint8Array(0) });
  }
}
for (const d of dirs) entries.set(d, { path: d, type: 'dir', mode: 0o1777 });
const root = new URL('../build/', import.meta.url).pathname;
mkdirSync(root, { recursive: true });
const tar = writeTar([...entries.values()].sort((a, b) => a.path.localeCompare(b.path)));
writeFileSync(root + 'browser-run.tar', tar);
console.error(`archive: ${entries.size} entries, ${(tar.length / 1e6).toFixed(1)} MB`);

// ---- the browser ----

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch { playwright = require(require.resolve('playwright', { paths: [process.cwd()] })); }
const server = await serve({ port: 0, quiet: true });
const browser = await playwright.chromium.launch({ args: ['--disable-features=WebAssemblyTrapHandler'] });
const page = await browser.newPage();
const { port } = server.address();
await page.goto(`http://127.0.0.1:${port}/web/run.html`);
await page.evaluate((url) => window.loadImage(url), `http://127.0.0.1:${port}/build/browser-run.tar`);
console.error(`browser: Chromium ${browser.version()}`);

const t0 = performance.now();
const results = [];
for (const { c, cwd, native } of prepared) {
  let emu;
  try {
    emu = await page.evaluate((x) => window.runCase(x), { argv: c.argv, stdin: c.stdin, cwd, env: ENV, maxInstructions: opt.maxInstructions, translate: opt.translate });
  } catch (e) {
    emu = { status: null, signal: 'INTERNAL', stdout: '', stderr: '', error: String(e.message ?? e), unimplemented: null, unknownSyscalls: {}, instructions: 0, timedOut: false };
  }
  const r = { name: c.name, argv: c.argv, xfail: c.xfail, native, emu };
  r.verdict = verdict(r);
  results.push(r);
  if (process.stderr.isTTY) process.stderr.write(`\r${results.length}/${prepared.length}`);
}
if (process.stderr.isTTY) process.stderr.write('\n');
await browser.close();
server.close();
results.sort((a, b) => a.name.localeCompare(b.name));
report(results, (performance.now() - t0) / 1000, opt);
if (opt.json) writeFileSync(opt.json, JSON.stringify(results, null, 1));
process.exit(results.every((r) => r.verdict === 'pass' || r.verdict === 'xfail') ? 0 : 1);
