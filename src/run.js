// Run one program, and everything it starts, to completion in the reference
// interpreter: synchronously (runProgram), or through the asynchronous run
// loop (runProgramAsync, see engine.js).

import { Fault } from './memory.js';
import { Kernel, Errno } from './linux/kernel.js';
import { signalName } from './linux/signals.js';
import { Engine } from './engine.js';

/**
 * @param {object} opts
 * @param {string} opts.path the executable's path inside the guest filesystem
 * @param {string[]} [opts.argv]
 * @param {string[]} [opts.env]
 * @param {Uint8Array|import('./linux/files.js').Source} [opts.stdin]
 * @param {object} opts.fs filesystem (see linux/memfs.js)
 * @param {string} [opts.cwd]
 * @param {number} [opts.maxInstructions] stop with a timeout after this many, over all processes
 * @param {number} [opts.maxOutput] bytes of stdout and stderr together before the run is killed
 * @param {boolean} [opts.trace] record system calls
 * @param {Function} [opts.resolve] name resolution for the guest (Kernel, dns.js); one that returns promises needs runProgramAsync
 * @param {Function} [opts.connect] connections that leave the guest (Kernel); needs runProgramAsync
 * @param {(opts: {low?: boolean, exe?: string, whole?: boolean}) => import('./memory.js').Memory} [opts.createMemory] makes an address space (sparse by default); `low` asks for one that can hold a non-PIE executable, `exe` names the program it is for, `whole` asks for one with room for a large program
 * @returns {{status: number|null, signal: string|null, stdout: Uint8Array, stderr: Uint8Array,
 *   instructions: number, error: string|null, unimplemented: string|null, unknownSyscalls: object, syscalls: object[]|null, timedOut: boolean,
 *   crashes: {pid: number, comm: string, signal: string, message: string, text: string}[]}}
 */
export function runProgram(opts) {
  const run = start(opts);
  try {
    run.began(run.kernel.spawn(run.spawn));
  } catch (e) {
    return run.finish(null, e);
  }
  try {
    return run.finish(run.kernel.run({ maxInstructions: opts.maxInstructions ?? 5e8 }));
  } catch (e) {
    return run.finish(null, e);
  }
}

/**
 * runProgram through the asynchronous run loop. Same options and result;
 * `realTime` makes sleeps take real time.
 * @param {Parameters<typeof runProgram>[0] & {realTime?: boolean}} opts
 * @returns {Promise<ReturnType<typeof runProgram>>}
 */
export async function runProgramAsync(opts) {
  const run = start(opts);
  try {
    run.began(await run.kernel.spawnAsync(run.spawn)); // once its files are fetched, from an image
  } catch (e) {
    return run.finish(null, e);
  }
  try {
    const engine = new Engine(run.kernel, { realTime: opts.realTime ?? false });
    return run.finish(await engine.run({ maxInstructions: opts.maxInstructions ?? 5e8 }));
  } catch (e) {
    return run.finish(null, e);
  }
}

/** Set up a kernel for the program; the caller spawns it (`spawn`) and passes the process to began(). */
function start(opts) {
  const { path, argv = [path], env = [], stdin, fs, cwd = '/', maxOutput = 16 << 20, trace = false, now, createMemory, recordRoundTrip, translate, resolve, connect } = opts;
  const out = { 1: [], 2: [] };
  let outBytes = 0;
  const kernel = new Kernel({ fs, stdin, cwd, trace, now, createMemory, recordRoundTrip, translate, resolve, connect, output: (fd, b) => {
    outBytes += b.length;
    if (outBytes > maxOutput) throw new Fault('SIGXFSZ', null, `output limit of ${maxOutput} bytes exceeded`);
    out[fd].push(b);
  } });
  const result = { status: null, signal: null, error: null, unimplemented: null, timedOut: false };
  let proc = null;
  const began = (p) => { proc = p; proc.topLevel = true; };
  const finish = (r, e) => {
    if (e) fail(result, e, path);
    else if (r) {
      result.timedOut = !!r.timedOut;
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
    }
    return {
      ...result,
      stdout: join(out[1]),
      stderr: join(out[2]),
      instructions: kernel.insns, translated: kernel.translator?.stats ?? null,
      unknownSyscalls: Object.fromEntries(kernel.unknown),
      syscalls: kernel.trace,
      crashes: kernel.crashes,
      kernel,
    };
  };
  return { kernel, spawn: { path, argv, env, cwd }, began, finish };
}

function fail(result, e, path) {
  if (e instanceof Errno) { result.signal = 'EXEC'; result.error = `cannot execute ${path}: errno ${e.code}`; }
  else { result.signal = 'INTERNAL'; result.error = e && e.stack ? e.stack : String(e); }
}

function join(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const b = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { b.set(p, o); o += p.length; }
  return b;
}
