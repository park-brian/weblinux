// Node on the browser's own engine (src/node/host.js), for an image that has
// node's library (tools/build-node-lib.js) on a page that may share memory.

import { NodeHost } from '../src/node/host.js';

/** The host for an image, or null if it has none or the page is not isolated. */
export async function openNodeHost(image) {
  if (!self.crossOriginIsolated) return null;
  const lib = new URL('node-lib/', new URL(image.endsWith('/') ? image : `${image}/`, self.location.href)).href;
  const r = await fetch(`${lib}index.json`);
  if (!r.ok) return null;
  const { binaries } = await r.json();
  return new NodeHost({
    binaries, start: { lib },
    createWorker: (onMessage) => {
      const w = new Worker(new URL('../src/node/worker.js', import.meta.url));
      w.onmessage = (e) => onMessage(e.data);
      w.onerror = (e) => console.error(`node worker: ${e.message} ${e.filename}:${e.lineno}`);
      return w;
    },
  });
}
