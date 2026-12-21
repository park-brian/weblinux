// Where the persistent overlay (src/linux/overlay.js) is kept in the page: a
// directory of the origin-private file system, one for each image, since an
// overlay means something only over the files it was made over.

/**
 * The store for `image`'s overlay, or null where the browser has no
 * origin-private file system.
 * @param {string} image the image's URL
 */
export async function openOverlayStore(image) {
  if (!navigator.storage?.getDirectory) return null;
  const top = await (await navigator.storage.getDirectory()).getDirectoryHandle('overlays', { create: true });
  const dir = await top.getDirectoryHandle(encodeURIComponent(image), { create: true });
  return {
    async get(name) {
      try { return new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer()); } catch { return null; }
    },
    async put(name, bytes) {
      const file = await dir.getFileHandle(name, { create: true });
      if (file.createWritable) {
        const w = await file.createWritable();
        await w.write(bytes);
        await w.close();
      } else { // Safari has only the synchronous handle, in workers
        const h = await file.createSyncAccessHandle();
        try { h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); } finally { h.close(); }
      }
    },
    async delete(name) { await dir.removeEntry(name).catch(() => {}); },
    async names() {
      const out = [];
      for await (const name of dir.keys()) out.push(name);
      return out;
    },
  };
}
