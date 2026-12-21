// The asynchronous run loop, with the host's static BusyBox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { runProgramAsync, Kernel, Engine, Source } from '../src/index.js';
import { HostFS } from '../tools/lib/hostfs.js';

const BUSYBOX = '/usr/bin/busybox';
const skip = !existsSync(BUSYBOX) && 'needs busybox';
const fs = new HostFS('/');
const text = (b) => new TextDecoder().decode(b);
const later = (ms) => new Promise((r) => setTimeout(r, ms));

test('standard input that arrives after the program blocked on it wakes it', { skip }, async () => {
  const stdin = new Source(new Uint8Array(0), { open: true });
  const run = runProgramAsync({ path: BUSYBOX, argv: ['cat'], stdin, fs, realTime: true });
  await later(30);
  stdin.push(new TextEncoder().encode('abc\n'));
  await later(30);
  stdin.push(new TextEncoder().encode('def\n'));
  stdin.end();
  const r = await run;
  assert.equal(r.status, 0);
  assert.equal(text(r.stdout), 'abc\ndef\n');
});

test('a sleeping program wakes in real time, and the event loop runs meanwhile', { skip }, async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  const t0 = performance.now();
  const r = await runProgramAsync({ path: BUSYBOX, argv: ['sleep', '0.2'], fs, realTime: true });
  clearInterval(timer);
  assert.equal(r.status, 0);
  assert.ok(performance.now() - t0 >= 190);
  assert.ok(ticks >= 5, `${ticks} ticks`);
});

test('a busy program yields to the event loop every few milliseconds', { skip }, async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  const r = await runProgramAsync({ path: BUSYBOX, argv: ['sh', '-c', 'i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo $i'], fs });
  clearInterval(timer);
  assert.equal(text(r.stdout), '20000\n');
  assert.ok(ticks >= 3, `${ticks} ticks`);
});

test('a terminal session waits for input instead of ending, until stopped', { skip }, async () => {
  const k = new Kernel({ fs, cwd: '/tmp' });
  let screen = '';
  const tty = k.createTty((b) => { screen += text(b); });
  k.spawn({ path: BUSYBOX, argv: ['sh'], env: ['PS1=$ ', 'TERM=dumb'], tty });
  const engine = new Engine(k);
  const run = engine.run();
  await later(50);
  tty.input(new TextEncoder().encode('echo $((6*7))\r'));
  await later(50);
  assert.match(screen, /\r\n42\r\n/);
  engine.stop();
  assert.deepEqual(await run, { stopped: true });
});
