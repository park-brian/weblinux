// Node on the browser's own engine (src/node/host.js), for an image that has
// node's library (tools/build-node-lib.js) on a page that may share memory.

import { NodeHost } from '../src/node/host.js';

/**
 * The host for an image, or null without node's library or shared memory.
 * @param {string} image the image's URL
 * @param {object} manifest the image's (src/linux/imagefs.js)
 * @param {() => void} needsIsolation called if shared memory is all that is missing
 */
export function openNodeHost(image, { nodeLib }, needsIsolation) {
  // A page that embeds the shell from another origin cannot start its workers.
  if (!nodeLib || new URL(import.meta.url).origin !== self.location.origin) return null;
  if (!self.crossOriginIsolated) { needsIsolation(); return null; }
  const lib = new URL('node-lib/', image.endsWith('/') ? image : `${image}/`).href;
  return new NodeHost({
    binaries: nodeLib.binaries, start: { lib },
    createWorker: (onMessage) => {
      const w = new Worker(new URL('./node-worker.js', import.meta.url));
      w.onmessage = (e) => onMessage(e.data);
      w.onerror = (e) => console.error(`node worker: ${e.message} ${e.filename}:${e.lineno}`);
      return w;
    },
  });
}
