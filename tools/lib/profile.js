// Where the time of a run goes, from a CPU profile of this process: shared
// by tools/bench.js and tools/profile-run.js.

import { Session } from 'node:inspector/promises';

/** The parts a sample is put in, by the function it was taken in. */
export const PARTS = ['translated', 'interpreter', 'translation', 'kernel', 'memory', 'gc', 'other'];

function part({ functionName: f, url }) {
  if (url === 'node:inspector' || f === '(idle)') return null; // the profiler's own calls, and waiting
  if (f === 'held') return 'memory'; // wasm-memory.js's scan for pages in use
  if (f.startsWith('wasm-function') || f === 'js-to-wasm') return 'translated';
  if (f === 'Module' || f === 'Instance' || /\/src\/(translate|x86\/lift|wasm\/)/.test(url)) return 'translation';
  if (/\/src\/x86\//.test(url)) return 'interpreter';
  if (/\/src\/linux\//.test(url)) return 'kernel';
  if (/\/src\/(wasm-)?memory\.js/.test(url)) return 'memory';
  if (f === '(garbage collector)') return 'gc';
  return 'other';
}

let session = null;

/**
 * Run `fn` (which may be async) under the profiler.
 * @returns {Promise<{result: any, split: Record<string, number>, top: {name: string, share: number}[], profile: object}>}
 *   what fn returned, each part's share of the time, and the functions with the most time of their own
 */
export async function profile(fn, { interval = 100, top = 20 } = {}) {
  if (!session) {
    session = new Session();
    session.connect();
    await session.post('Profiler.enable');
  }
  await session.post('Profiler.setSamplingInterval', { interval });
  await session.post('Profiler.start');
  const result = await fn();
  const { profile } = await session.post('Profiler.stop');
  const nodes = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
  const parts = Object.fromEntries(PARTS.map((p) => [p, 0]));
  const self = new Map();
  profile.samples.forEach((id, i) => {
    const frame = nodes.get(id), p = part(frame), dt = profile.timeDeltas[i] ?? 0;
    if (!p) return;
    parts[p] += dt;
    const name = frame.functionName.startsWith('wasm-function') ? 'translated code' : `${frame.functionName || '(anonymous)'} ${frame.url.replace(/^.*\/(src|tools|web)\//, '$1/')}:${frame.lineNumber + 1}`;
    self.set(name, (self.get(name) ?? 0) + dt);
  });
  const total = Object.values(parts).reduce((a, b) => a + b, 0) || 1;
  return {
    result, profile,
    split: Object.fromEntries(PARTS.map((p) => [p, parts[p] / total])),
    top: [...self].sort((a, b) => b[1] - a[1]).slice(0, top).map(([name, t]) => ({ name, share: t / total })),
  };
}
