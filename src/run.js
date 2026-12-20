// Run one program to completion in the reference interpreter.

import { Memory, Fault } from './memory.js';
import { CPU } from './x86/cpu.js';
import { Kernel, Exit } from './linux/kernel.js';
import { loadProgram } from './linux/loader.js';

/**
 * @param {object} opts
 * @param {Uint8Array} opts.bytes the executable
 * @param {string} opts.path its path inside the guest
 * @param {string[]} [opts.argv]
 * @param {string[]} [opts.env]
 * @param {Uint8Array} [opts.stdin]
 * @param {object} opts.fs filesystem (see linux/memfs.js)
 * @param {string} [opts.cwd]
 * @param {number} [opts.maxInstructions] stop with a timeout after this many
 * @param {boolean} [opts.trace] record system calls
 * @returns {{status: number|null, signal: string|null, stdout: Uint8Array, stderr: Uint8Array,
 *   instructions: number, error: string|null, unimplemented: string|null, unknownSyscalls: object, syscalls: object[]|null, timedOut: boolean}}
 */
export function runProgram(opts) {
  const { bytes, path, argv = [path], env = [], stdin, fs, cwd = '/', maxInstructions = 5e8, maxOutput = 16 << 20, trace = false, now } = opts;
  const out = { 1: [], 2: [] };
  let outBytes = 0;
  const mem = new Memory();
  const cpu = new CPU(mem);
  const kernel = new Kernel({ mem, fs, stdin, cwd, trace, now, output: (fd, b) => {
    outBytes += b.length;
    if (outBytes > maxOutput) throw new Fault('SIGXFSZ', null, `output limit of ${maxOutput} bytes exceeded`);
    out[fd].push(b.slice());
  } });
  kernel.attach(cpu);
  const result = { status: null, signal: null, error: null, unimplemented: null, timedOut: false };
  try {
    loadProgram({ mem, cpu, kernel, bytes, path, argv, env });
    for (;;) {
      // Plain loop: the instruction budget is checked every 4096 steps.
      for (let i = 0; i < 4096; i++) cpu.step();
      if (cpu.insnCount >= maxInstructions) { result.timedOut = true; break; }
    }
  } catch (e) {
    if (e instanceof Exit) result.status = e.status;
    else if (e instanceof Fault) {
      result.signal = e.signal;
      result.error = e.message;
      result.unimplemented = e.unimplemented ?? null;
    } else {
      result.signal = 'INTERNAL';
      result.error = e && e.stack ? e.stack : String(e);
    }
  }
  return {
    ...result,
    stdout: join(out[1]),
    stderr: join(out[2]),
    instructions: cpu.insnCount,
    unknownSyscalls: Object.fromEntries(kernel.unknown),
    syscalls: kernel.trace,
    rip: cpu.rip,
  };
}

function join(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const b = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { b.set(p, o); o += p.length; }
  return b;
}
