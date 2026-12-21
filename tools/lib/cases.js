// What the bulk runners share: the cases file format, the environment
// cases run in, and how a result is judged and reported.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ENV = ['PATH=/usr/bin:/bin', 'HOME=/root', 'LANG=C', 'LC_ALL=C', 'TZ=UTC', 'TERM=dumb'];

/** The cases in a cases file. Paths that start with ./ or ../ are relative to the file. */
export function loadCases(file) {
  const rel = (p) => (p.startsWith('./') || p.startsWith('../') ? resolve(file, '..', p) : p);
  return JSON.parse(readFileSync(file, 'utf8')).map((c) => ({ ...c, argv: [rel(c.argv[0]), ...c.argv.slice(1)], cwd: c.cwd ? rel(c.cwd) : undefined }));
}

export function verdict(r) {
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

export function report(results, secs, opt) {
  const by = (k) => results.filter((r) => r.verdict === k);
  const counts = {};
  for (const r of results) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
  const insns = results.reduce((s, r) => s + r.emu.instructions, 0);
  const translated = results.reduce((s, r) => s + (r.emu.translated ?? 0), 0);
  const tr = translated ? ` (${(translated / 1e6).toFixed(1)}M of them translated)` : '';
  console.log(`cases: ${results.length} in ${secs.toFixed(1)} s, ${(insns / 1e6).toFixed(1)}M guest instructions run${tr}`);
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
    // What the interpreter saw when a fault killed a process, for the first few.
    const crashed = fails.filter((r) => r.emu.crashes?.length).slice(0, 3);
    for (const r of crashed) console.log(`\ncrash in ${r.name}:\n${r.emu.crashes[0].replace(/^/gm, '  ')}`);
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

