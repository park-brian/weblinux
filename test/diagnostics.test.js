import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runProgram, MemFS } from '../src/index.js';
import { formatSyscall } from '../src/linux/diagnostics.js';

const crash = new URL('../build/programs/crash', import.meta.url);

test('system calls print in strace form', () => {
  assert.equal(formatSyscall({ pid: 7, name: 'openat', args: [0xffffff9cn, 0x4000n, 0x80000n, 0n, 9n, 9n], ret: -2 }), '[7] openat(-100, 16384, 0x80000, 0) = -1 ENOENT');
  assert.equal(formatSyscall({ pid: 7, name: 'brk', args: [0n, 5n, 5n, 5n, 5n, 5n], ret: 0x60e000 }), '[7] brk(0) = 0x60e000');
  assert.equal(formatSyscall({ pid: 7, name: 'syscall_999', args: [1n, 2n, 0n, 0n, 0n, 0n], ret: 0 }), '[7] syscall_999(1, 2) = 0');
});

test('a process killed by a fault leaves a crash report', { skip: !existsSync(crash) && 'run tools/build-test-programs.sh first' }, () => {
  const fs = new MemFS({ '/bin/crash': new Uint8Array(readFileSync(crash)) });
  const r = runProgram({ path: '/bin/crash', fs });
  assert.equal(r.signal, 'SIGSEGV');
  assert.equal(r.crashes.length, 1);
  const t = r.crashes[0].text;
  assert.match(t, /^process \d+ \(crash, \/bin\/crash\) killed by SIGSEGV: unmapped address 0x10$/m);
  assert.match(t, /^ {2}rip +0x[0-9a-f]+ {2}flags/m);
  assert.match(t, /^ {2}code at rip: [0-9a-f]{2}( [0-9a-f]{2})+$/m);
  assert.match(t, /r-x \/bin\/crash$/m);
  assert.match(t, /rw- \[stack\]$/m);
  assert.match(t, /^ {2}\[\d+\] write\(1, 0x[0-9a-f]+, 15\) = 15$/m);
});
