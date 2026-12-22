import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { runProgram, MemFS, Kernel, WasmMemory, MemoryPool } from '../src/index.js';
import { HostFS } from '../tools/lib/hostfs.js';

const hello = new URL('../build/programs/hello', import.meta.url);

for (const [name, createMemory] of [['sparse', undefined], ['wasm', () => new WasmMemory()]]) test(`a static musl program runs against an in-memory filesystem (${name} memory)`, { skip: !existsSync(hello) && 'run tools/build-test-programs.sh first' }, () => {
  const bytes = new Uint8Array(readFileSync(hello));
  const fs = new MemFS({ '/bin/hello': bytes });
  const r = runProgram({ path: '/bin/hello', argv: ['/bin/hello', 'x'], fs, createMemory });
  assert.equal(r.status, 3);
  assert.equal(new TextDecoder().decode(r.stdout), 'hello from /bin/hello with 2 args\narg 1: x\n');
});

test('arguments and then the environment lie in order without gaps, for programs that write a title over them', { skip: !existsSync(hello) && 'run tools/build-test-programs.sh first' }, () => {
  const k = new Kernel({ fs: new MemFS({ '/bin/hello': new Uint8Array(readFileSync(hello)) }) });
  k.spawn({ path: '/bin/hello', argv: ['hello', 'one', 'two'], env: ['A=1', 'B=2'] });
  const first = Number(k.readU64(Number(k.cpu.r[4]) + 8)); // argv[0], past argc at rsp
  assert.equal(new TextDecoder().decode(k.mem.readBytes(first, 22)), 'hello\0one\0two\0A=1\0B=2\0');
});

test('src/ is isomorphic: no Node built-ins', () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(new URL(d.name + '/', dir)) : [new URL(d.name, dir)]));
  for (const file of walk(new URL('../src/', import.meta.url))) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /from ['"]node:|\brequire\(|\bprocess\.[a-z]|(?<![A-Za-z])Buffer\./, file.pathname);
  }
});

test('duplicated descriptors share one file offset', () => {
  const k = new Kernel({ fs: new MemFS({ '/f': 'abcdef' }) });
  k.createProcess();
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
  const k = new Kernel({ fs: new MemFS({}) });
  k.createProcess();
  k.mem.map(0x10000, 4096, 1);
  assert.throws(() => k.copyOut(0x10000, Uint8Array.of(1)), /errno 14/);
});

test('orphans are reaped when they exit', { skip: !existsSync('/usr/bin/busybox') && 'needs busybox' }, () => {
  // The inner shell exits at once, leaving its background child to its new parent, init.
  const r = runProgram({ path: '/usr/bin/busybox', argv: ['busybox', 'sh', '-c', 'sh -c "sleep 1 &"; sleep 2'], fs: new HostFS('/') });
  assert.equal(r.status, 0);
  assert.deepEqual([...r.kernel.procs.values()].map((p) => p.state), ['zombie']); // only the top-level shell, kept for its status
});

const forks = new URL('../build/programs/forks', import.meta.url);

test('500 live processes fit in 4 WebAssembly memories, and one that grows gets its own', { skip: !existsSync(forks) && 'run tools/build-test-programs.sh first' }, () => {
  const fs = new MemFS({ '/bin/forks': new Uint8Array(readFileSync(forks)) });
  const pool = new MemoryPool({ maxMemories: 4, sliceSize: 16 << 20, keep: 0 });
  let r = runProgram({ path: '/bin/forks', argv: ['/bin/forks', '500', '8'], fs, createMemory: (o) => pool.create(o) });
  assert.equal(new TextDecoder().decode(r.stdout), '500 of 500 children kept their memory\n');
  assert.equal(r.status, 0);
  assert.ok(pool.memories <= 4);
  // Each child's 20 MB heap is more than a 16 MB slot holds, so each moves to a memory of its own.
  let own = 0;
  const whole = pool.whole.bind(pool);
  pool.whole = () => { const s = whole(); own = Math.max(own, pool.dedicated.length); return s; };
  r = runProgram({ path: '/bin/forks', argv: ['/bin/forks', '2', '20000'], fs, createMemory: (o) => pool.create(o) });
  assert.equal(new TextDecoder().decode(r.stdout), '2 of 2 children kept their memory\n');
  assert.equal(own, 2);
});

const threads = new URL('../build/programs/threads', import.meta.url);

test('a process with threads gives its memory back when it ends, and so does a failed start', { skip: !existsSync(threads) && 'run tools/build-test-programs.sh first' }, () => {
  const pool = new MemoryPool(), createMemory = (o) => pool.create(o), fs = new HostFS('/');
  assert.equal(runProgram({ path: threads.pathname, fs, createMemory }).status, 0);
  assert.ok(runProgram({ path: '/no/such/program', fs, createMemory }).error);
  assert.equal(pool.dedicated.length, 0);
  assert.ok(pool.shared.every((s) => s.empty));
});
