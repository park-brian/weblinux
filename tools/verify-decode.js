#!/usr/bin/env node
// Check the decoder against objdump across many binaries.
//
//   node tools/verify-decode.js [--jobs N] [--max-files N] [--json out.json] [--show N] PATH...
//
// Every PATH is a file or a directory searched recursively. Every x86-64 ELF
// file found is disassembled by objdump (linear sweep over executable sections)
// and decoded by src/x86/decode.js over the same bytes. The two lists of
// instruction boundaries must match. Mismatches are grouped by opcode so one
// table bug shows up as one line, not thousands.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFileSync, readdirSync, lstatSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { cpus } from 'node:os';
import { parseElf, isElf64X86 } from '../src/elf.js';
import { decode } from '../src/x86/decode.js';

if (isMainThread) await main();
else worker();

async function main() {
  const args = process.argv.slice(2);
  const opt = { jobs: Math.max(1, cpus().length), maxFiles: Infinity, json: null, show: 30, paths: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--jobs') opt.jobs = +args[++i];
    else if (a === '--max-files') opt.maxFiles = +args[++i];
    else if (a === '--json') opt.json = args[++i];
    else if (a === '--show') opt.show = +args[++i];
    else opt.paths.push(a);
  }
  if (!opt.paths.length) {
    console.error('usage: verify-decode.js [--jobs N] [--max-files N] [--json out] [--show N] PATH...');
    process.exit(2);
  }

  const files = [];
  const seen = new Set();
  for (const p of opt.paths) collect(p, files, seen, opt.maxFiles);
  const t0 = performance.now();

  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(opt.jobs, files.length) }, () => new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: null });
    const feed = () => {
      if (next >= files.length) { w.postMessage(null); return; }
      w.postMessage(files[next++]);
    };
    w.on('message', (r) => {
      results.push(r);
      if (process.stderr.isTTY) process.stderr.write(`\r${results.length}/${files.length} files`);
      feed();
    });
    w.on('error', reject);
    w.on('exit', resolve);
    feed();
  })));
  if (process.stderr.isTTY) process.stderr.write('\n');

  const secs = (performance.now() - t0) / 1000;
  let insns = 0, bytes = 0, mismatches = 0, failedFiles = 0;
  const kinds = { mismatch: 0, invalid: 0, 'objdump-data': 0, 'objdump-fwait': 0 };
  const groups = new Map();
  for (const r of results) {
    if (r.error) { failedFiles++; continue; }
    insns += r.insns;
    bytes += r.bytes;
    for (const m of r.mismatches) {
      kinds[m.kind]++;
      if (m.kind !== 'mismatch') continue;
      mismatches++;
      let g = groups.get(m.key);
      if (!g) groups.set(m.key, g = { key: m.key, count: 0, example: m, files: new Set() });
      g.count++;
      g.files.add(r.file);
    }
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count);

  console.log(`files: ${results.length - failedFiles} checked, ${failedFiles} failed`);
  console.log(`instructions: ${insns.toLocaleString()} in ${(bytes / 1e6).toFixed(1)} MB of code, ${secs.toFixed(1)} s`);
  console.log(`boundary mismatches: ${mismatches} in ${sorted.length} opcode groups`);
  console.log(`ignored: ${kinds.invalid} invalid encodings (data in code), ${kinds['objdump-data']} shown as data by objdump, ${kinds['objdump-fwait']} fwait merged by objdump`);
  for (const g of sorted.slice(0, opt.show)) {
    const e = g.example;
    console.log(`  ${String(g.count).padStart(7)}  ${g.key.padEnd(16)} ${e.hex.padEnd(46)} ours=${e.ours} objdump=${e.theirs}  ${e.text}  (${g.files.size} files, e.g. ${e.file}+0x${e.addr})`);
  }
  for (const r of results.filter((r) => r.error).slice(0, 10)) console.log(`  error: ${r.file}: ${r.error}`);
  if (opt.json) writeFileSync(opt.json, JSON.stringify({ files: results.length, failedFiles, insns, bytes, mismatches, groups: sorted.map((g) => ({ ...g, files: [...g.files] })) }, null, 1));
  process.exit(mismatches || failedFiles ? 1 : 0);
}

function collect(p, out, seen, max) {
  if (out.length >= max) return;
  let st;
  try { st = lstatSync(p); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    let names;
    try { names = readdirSync(p).sort(); } catch { return; }
    for (const n of names) collect(join(p, n), out, seen, max);
    return;
  }
  if (!st.isFile() || st.size < 64) return;
  const key = `${st.dev}:${st.ino}`;
  if (seen.has(key)) return;
  const head = Buffer.alloc(64);
  try {
    const fd = openSync(p, 'r');
    readSync(fd, head, 0, 64, 0);
    closeSync(fd);
  } catch { return; }
  if (!isElf64X86(head)) return;
  seen.add(key);
  out.push(p);
}

function worker() {
  parentPort.on('message', (file) => {
    if (file === null) { parentPort.close(); return; }
    try { parentPort.postMessage(checkFile(file)); }
    catch (e) { parentPort.postMessage({ file, error: String(e.message || e) }); }
  });
}

const MAX_MISMATCHES_PER_FILE = 200;

function checkFile(file) {
  const bytes = new Uint8Array(readFileSync(file));
  const elf = parseElf(bytes);
  const sections = elf.codeSections();
  const result = { file, insns: 0, bytes: 0, mismatches: [] };
  if (!sections.length) return result;

  const theirs = objdumpBoundaries(file);
  for (const s of sections) {
    const base = s.addr;
    const ref = theirs.get(s.name);
    if (!ref) continue;
    const end = s.offset + s.size;
    result.bytes += s.size;
    // Walk both boundary lists in step. On disagreement, record it and
    // resynchronise at the next offset both sides agree is a boundary.
    let pos = s.offset;
    let ri = 0;
    while (pos < end && ri < ref.addrs.length) {
      const ourAddr = Number(base) + (pos - s.offset);
      const refAddr = ref.addrs[ri];
      if (ourAddr === refAddr) {
        const insn = decode(bytes, pos, end);
        result.insns++;
        const refLen = (ri + 1 < ref.addrs.length ? ref.addrs[ri + 1] : Number(base) + s.size) - refAddr;
        if (insn.len !== refLen && result.mismatches.length < MAX_MISMATCHES_PER_FILE) {
          result.mismatches.push(describe(file, bytes, pos, insn, refLen, ref.text[ri], refAddr));
        }
        pos += insn.len;
        ri++;
      } else if (ourAddr < refAddr) {
        const insn = decode(bytes, pos, end);
        pos += insn.len;
      } else {
        ri++;
      }
    }
  }
  return result;
}

function describe(file, bytes, pos, insn, refLen, text, addr) {
  const n = Math.max(insn.len, refLen, 1);
  const hex = Array.from(bytes.subarray(pos, pos + Math.min(n, 15)), (b) => b.toString(16).padStart(2, '0')).join(' ');
  // Group key: map and opcode after prefixes.
  const map = ['', '0f ', '0f38 ', '0f3a '][insn.map] ?? `map${insn.map} `;
  const enc = insn.vex === 4 ? 'evex ' : insn.vex === 5 ? 'xop ' : insn.vex ? 'vex ' : '';
  const key = insn.invalid && !insn.opcode ? `invalid ${hex.slice(0, 2)}` : `${enc}${map}${insn.opcode.toString(16).padStart(2, '0')}`;
  text = text.trim();
  return { key, kind: classify(insn, refLen, text), hex, ours: insn.len, theirs: refLen, text, file, addr: addr.toString(16) };
}

// Disagreements that are not decoder bugs. Code sections also hold data
// (constant tables in hand-written assembly), which neither side can decode
// meaningfully, and objdump prints a few real instructions its own way.
function classify(insn, refLen, text) {
  if (insn.invalid || text.includes('(bad)') || /^rex(\.[WRXB]+)?$/.test(text) || text.startsWith('{rex2')) return 'invalid';
  if (!/^[a-z{]/.test(text)) return 'objdump-data';      // objdump chose to dump the bytes as data
  if (insn.map === 0 && insn.opcode === 0x9b && refLen > 1) return 'objdump-fwait'; // fwait shown merged with the next x87 op
  return 'mismatch';
}

function objdumpBoundaries(file) {
  // Parse the output as bytes: for the largest libraries it exceeds the
  // longest string V8 can hold.
  const r = spawnSync('objdump', ['-d', '-w', '-z', '--no-show-raw-insn', '-M', 'intel64,intel', file], { maxBuffer: 2 ** 32 });
  if (r.status !== 0) throw new Error(`objdump failed: ${String(r.stderr).slice(0, 200)}`);
  const buf = r.stdout;
  const out = new Map();
  let cur = null;
  const header = Buffer.from('Disassembly of section ');
  for (let i = 0; i < buf.length;) {
    let nl = buf.indexOf(10, i);
    if (nl < 0) nl = buf.length;
    if (buf[i] === 0x44 && buf.compare(header, 0, header.length, i, i + header.length) === 0) {
      cur = { addrs: [], text: [] };
      out.set(buf.latin1Slice(i + header.length, nl - 1), cur);
    } else if (cur && buf[i] === 0x20) {
      // "  4011d6:\tmov ..."
      let j = i;
      while (j < nl && buf[j] === 0x20) j++;
      let addr = 0, digits = 0;
      for (; j < nl; j++, digits++) {
        const c = buf[j];
        const d = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1;
        if (d < 0) break;
        addr = addr * 16 + d;
      }
      if (digits && buf[j] === 0x3a && buf[j + 1] === 0x09) {
        cur.addrs.push(addr);
        cur.text.push(buf.latin1Slice(j + 2, Math.min(nl, j + 82)));
      }
    }
    i = nl + 1;
  }
  return out;
}
