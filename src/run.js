// Run one program, and everything it starts, to completion in the reference interpreter.

import { Fault } from './memory.js';
import { Kernel, Errno } from './linux/kernel.js';
import { signalName } from './linux/signals.js';

/**
 * @param {object} opts
 * @param {string} opts.path the executable's path inside the guest filesystem
 * @param {string[]} [opts.argv]
 * @param {string[]} [opts.env]
 * @param {Uint8Array} [opts.stdin]
 * @param {object} opts.fs filesystem (see linux/memfs.js)
 * @param {string} [opts.cwd]
 * @param {number} [opts.maxInstructions] stop with a timeout after this many, over all processes
 * @param {number} [opts.maxOutput] bytes of stdout and stderr together before the run is killed
 * @param {boolean} [opts.trace] record system calls
 * @param {(opts: {low?: boolean}) => import('./memory.js').Memory} [opts.createMemory] makes an address space (sparse by default); `low` asks for one that can hold a non-PIE executable
 * @returns {{status: number|null, signal: string|null, stdout: Uint8Array, stderr: Uint8Array,
 *   instructions: number, error: string|null, unimplemented: string|null, unknownSyscalls: object, syscalls: object[]|null, timedOut: boolean}}
 */
export function runProgram(opts) {
  const { path, argv = [path], env = [], stdin, fs, cwd = '/', maxInstructions = 5e8, maxOutput = 16 << 20, trace = false, now, createMemory } = opts;
  const out = { 1: [], 2: [] };
  let outBytes = 0;
  const kernel = new Kernel({ fs, stdin, cwd, trace, now, createMemory, output: (fd, b) => {
    outBytes += b.length;
    if (outBytes > maxOutput) throw new Fault('SIGXFSZ', null, `output limit of ${maxOutput} bytes exceeded`);
    out[fd].push(b);
  } });
  const result = { status: null, signal: null, error: null, unimplemented: null, timedOut: false };
  let proc = null;
  try {
    proc = kernel.spawn({ path, argv, env, cwd });
    proc.topLevel = true;
    const r = kernel.run({ maxInstructions });
    result.timedOut = r.timedOut;
    if (proc.state !== 'live') {
      const w = proc.wstatus;
      if (w & 0x7f) result.signal = signalName(w & 0x7f);
      else result.status = (w >> 8) & 0xff;
      const f = proc.fault;
      if (f) { result.error = f.message; result.unimplemented = f.unimplemented ?? null; }
    } else if (r.deadlock) {
      result.signal = 'DEADLOCK';
      result.error = 'every process is waiting and nothing can wake them';
    }
  } catch (e) {
    if (e instanceof Errno) { result.signal = 'EXEC'; result.error = `cannot execute ${path}: errno ${e.code}`; }
    else { result.signal = 'INTERNAL'; result.error = e && e.stack ? e.stack : String(e); }
  }
  return {
    ...result,
    stdout: join(out[1]),
    stderr: join(out[2]),
    instructions: kernel.insns,
    unknownSyscalls: Object.fromEntries(kernel.unknown),
    syscalls: kernel.trace,
    kernel,
  };
}

function join(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const b = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { b.set(p, o); o += p.length; }
  return b;
}
