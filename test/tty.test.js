// An interactive shell on a terminal: line editing, signals from the
// keyboard and job control. Uses the host's static BusyBox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Kernel } from '../src/linux/kernel.js';
import { TtyFile } from '../src/linux/tty.js';
import { HostFS } from '../tools/lib/hostfs.js';
import { Memory } from '../src/memory.js';
import { WasmMemory } from '../src/wasm-memory.js';

const BUSYBOX = '/usr/bin/busybox';

function session(Back) {
  let screen = '';
  const k = new Kernel({ fs: new HostFS('/'), cwd: '/tmp', createMemory: () => new Back() });
  const tty = k.createTty((b) => {
    const text = new TextDecoder().decode(b);
    // Answer cursor position queries the way a terminal emulator would.
    if (text.includes('\x1b[6n')) tty.input(new TextEncoder().encode('\x1b[1;3R'));
    screen += text.replaceAll('\x1b[6n', '');
  });
  const sh = k.spawn({ path: BUSYBOX, argv: ['sh', '-i'], env: ['PS1=$ ', 'PATH=/usr/bin:/bin', 'HOME=/tmp', 'TERM=dumb'], tty });
  // Run until everything waits for input, letting short timeouts (the
  // shell's 32 ms wait for a cursor report) expire at once.
  const settle = () => {
    for (let i = 0; i < 200; i++) {
      const r = k.run({ realTime: true, maxInstructions: k.insns + 5e7 });
      if (r.done) return r;
      if (!r.idle) continue;
      if (r.deadline - k.now() > 1000) return r;
      k.skew += Math.max(0, r.deadline - k.now());
    }
    throw new Error('shell did not settle');
  };
  return {
    k, sh, tty, settle,
    type(text) { tty.input(new TextEncoder().encode(text)); return settle(); },
    take() { const s = screen; screen = ''; return s; },
  };
}

for (const [name, Back] of [['sparse', Memory], ['wasm', WasmMemory]]) test(`an interactive shell on a terminal (${name} memory)`, { skip: !existsSync(BUSYBOX) && 'needs busybox' }, () => {
  const s = session(Back);
  s.settle();
  assert.match(s.take(), /\$ $/);
  assert.equal(new TtyFile(s.tty, 2).write(s.k, new Uint8Array(0)), 0); // does not wait, as npm found

  s.type('echo hello | tr a-z A-Z\r');
  assert.match(s.take(), /echo hello \| tr a-z A-Z\r\nHELLO\r\n\$ $/);

  // Erase and kill: the line the shell receives is the edited one.
  s.type('echo abX\x7fc\r');
  assert.match(s.take(), /\r\nabc\r\n/);
  s.type('garbage\x15echo killed\r');
  assert.match(s.take(), /\r\nkilled\r\n/);

  // ^C interrupts the foreground job, and the shell reports the status.
  s.type('sleep 100\r');
  const r = s.type('\x03');
  assert.ok(r.idle);
  s.type('echo status $?\r');
  assert.match(s.take(), /\^C[\s\S]*status 130/);

  // ^Z stops a job (sleep alone is built into this shell, so it runs in a child shell),
  // jobs lists it, and SIGKILL ends it while stopped.
  s.type('sh -c "sleep 100"\r');
  s.type('\x1a');
  s.type('jobs\r');
  s.type('kill -9 %1\r'); // SIGTERM would stay pending until the job continued
  s.type('wait; echo waited\r');
  const out = s.take();
  assert.match(out, /\^Z/);
  assert.match(out, /Stopped\s+sh -c "sleep 100"/);
  assert.match(out, /waited/);

  // A program reading the terminal gets one line per read; ^D ends input.
  s.type('cat\r');
  s.type('line one\r');
  s.type('\x04');
  s.type('echo after cat\r');
  assert.match(s.take(), /line one\r\nline one\r\n[\s\S]*after cat/);

  // Raw mode through stty, then back.
  s.type('stty -icanon -echo; dd bs=1 count=3 2>/dev/null | od -c | head -1; stty sane\r');
  s.type('xyz');
  assert.match(s.take(), /x\s+y\s+z/);

  s.type('exit 3\r');
  assert.equal(s.sh.state, 'zombie');
  assert.equal(s.sh.wstatus >> 8, 3);
});
