import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { runProgram, MemFS, Kernel, Memory } from '../src/index.js';

const hello = new URL('../build/programs/hello', import.meta.url);

test('a static musl program runs against an in-memory filesystem', { skip: !existsSync(hello) && 'run tools/build-test-programs.sh first' }, () => {
  const bytes = new Uint8Array(readFileSync(hello));
  const fs = new MemFS({ '/bin/hello': bytes });
  const r = runProgram({ bytes, path: '/bin/hello', argv: ['/bin/hello', 'x'], fs });
  assert.equal(r.status, 3);
  assert.equal(new TextDecoder().decode(r.stdout), 'hello from /bin/hello with 2 args\narg 1: x\n');
});

test('src/ is isomorphic: no Node built-ins', () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(new URL(d.name + '/', dir)) : [new URL(d.name, dir)]));
  for (const file of walk(new URL('../src/', import.meta.url))) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /from ['"]node:|\brequire\(|\bprocess\.[a-z]|(?<![A-Za-z])Buffer\./, file.pathname);
  }
});

test('duplicated descriptors share one file offset', () => {
  const k = new Kernel({ mem: new Memory(), fs: new MemFS({ '/f': 'abcdef' }), output: () => {} });
  const enc = new TextEncoder();
  k.mem.map(0x10000, 4096, 3);
  k.mem.writeBytes(0x10000, enc.encode('/f\0'));
  const fd = k.sysOpen(-100, 0x10000, 0);
  const dup = k.sysDup(fd);
  assert.equal(k.sysRead(fd, 0x10100, 2), 2);
  assert.equal(k.sysRead(dup, 0x10100, 2), 2);
  assert.equal(new TextDecoder().decode(k.mem.readBytes(0x10100, 2)), 'cd');
});

test('a system call cannot write into a read-only page', () => {
  const k = new Kernel({ mem: new Memory(), fs: new MemFS({}), output: () => {} });
  k.mem.map(0x10000, 4096, 1);
  assert.throws(() => k.copyOut(0x10000, Uint8Array.of(1)), /errno 14/);
});
