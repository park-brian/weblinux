// An interactive shell on a terminal, from an image: what the browser page's
// worker runs, kept free of browser APIs so Node tests run it the same way.

import { Kernel } from './linux/kernel.js';
import { tarFS } from './linux/tar.js';
import { MemoryPool } from './wasm-memory.js';
import { Engine } from './engine.js';

/**
 * Start `/bin/sh -l` on a terminal and run it through the asynchronous loop.
 * @param {object} opts
 * @param {Uint8Array} opts.image a tar archive (see tools/build-image.js)
 * @param {(bytes: Uint8Array) => void} opts.output everything written to the terminal
 * @param {number} [opts.rows]
 * @param {number} [opts.cols]
 * @param {string[]} [opts.argv] the program to start, `/bin/sh -l` by default
 * @param {boolean} [opts.wasm] keep guest memory in WebAssembly memories (default), or in the sparse back end
 * @param {boolean} [opts.translate] run hot code as WebAssembly (needs `wasm`)
 * @returns {{kernel: Kernel, engine: Engine, tty: object, done: Promise<object>, input(bytes: Uint8Array): void, resize(rows: number, cols: number): void}}
 */
export function startShell({ image, output, rows = 24, cols = 80, argv = ['/bin/sh', '-l'], wasm = true, translate = false }) {
  const pool = wasm ? new MemoryPool() : null;
  const kernel = new Kernel({ fs: tarFS(image), cwd: '/root', createMemory: pool ? (o) => pool.create(o) : undefined, translate });
  const tty = kernel.createTty(output);
  tty.resize(rows, cols);
  kernel.spawn({ path: argv[0], argv, env: ['TERM=xterm', 'HOME=/root', 'PATH=/bin:/sbin:/usr/bin:/usr/sbin', 'SHELL=/bin/sh', 'USER=root'], tty });
  const engine = new Engine(kernel);
  return {
    kernel, engine, tty,
    done: engine.run(),
    input(bytes) { tty.input(bytes); },
    resize(r, c) { tty.resize(r, c); },
  };
}
