// Read a container image without Docker: an OCI image layout (a directory
// with index.json and blobs/sha256/), or a tar archive of one, or of what
// `docker save` writes (manifest.json and layer archives). The layers are
// flattened in order, applying whiteouts, into the entries tar.js reads, and
// the configuration's command, environment and working directory are kept.

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readTar } from '../../src/linux/tar.js';

const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

/**
 * @param {string} path an OCI layout directory, or a tar archive
 * @returns {{entries: import('../../src/linux/tar.js').TarEntry[], config: {cmd: string[], env: string[], cwd: string}}}
 */
export function readImage(path) {
  let file;
  if (statSync(path).isDirectory()) file = (p) => readFileSync(join(path, p));
  else {
    const files = new Map(readTar(readFileSync(path)).filter((e) => e.type === 'file').map((e) => [e.path.slice(1), e.data]));
    file = (p) => { const d = files.get(p.replace(/^\.?\//, '')); if (!d) throw new Error(`${path}: no ${p}`); return d; };
  }
  const blob = (digest) => file(`blobs/${digest.replace(':', '/')}`);
  let configBytes, layers;
  let index = null;
  try { index = json(file('index.json')); } catch { /* not an OCI layout */ }
  if (index) {
    let m = index;
    while (m.manifests) { // an index: the linux/amd64 image, or the only one
      const d = m.manifests.find((x) => !x.platform || (x.platform.os === 'linux' && x.platform.architecture === 'amd64'));
      if (!d) throw new Error(`${path}: no linux/amd64 image`);
      m = json(blob(d.digest));
    }
    configBytes = blob(m.config.digest);
    layers = m.layers.map((l) => blob(l.digest));
  } else {
    const [m] = json(file('manifest.json')); // docker save
    configBytes = file(m.Config);
    layers = m.Layers.map((l) => file(l));
  }
  const c = json(configBytes).config ?? {};
  return {
    entries: flatten(layers.map((l) => readTar(l[0] === 0x1f && l[1] === 0x8b ? gunzipSync(l) : l))),
    config: { cmd: [...(c.Entrypoint ?? []), ...(c.Cmd ?? [])], env: c.Env ?? [], cwd: c.WorkingDir || '/' },
  };
}

/** Layers' entries, lowest first, as one tree: a later entry replaces an earlier one, and whiteouts delete. */
export function flatten(layers) {
  const tree = new Map();
  const remove = (path, self) => {
    if (self) tree.delete(path);
    for (const p of tree.keys()) if (p.startsWith(path + '/')) tree.delete(p);
  };
  const name = (e) => e.path.slice(e.path.lastIndexOf('/') + 1);
  for (const entries of layers) {
    // Whiteouts hide what the layers below have; then the layer's own entries go in.
    for (const e of entries) {
      const dir = e.path.slice(0, e.path.lastIndexOf('/'));
      if (name(e) === '.wh..wh..opq') remove(dir, false); // an opaque directory
      else if (name(e).startsWith('.wh.')) remove(`${dir}/${name(e).slice(4)}`, true);
    }
    for (const e of entries) {
      if (name(e).startsWith('.wh.')) continue;
      if (tree.get(e.path)?.type === 'dir' && e.type !== 'dir') remove(e.path, false);
      tree.set(e.path, e);
    }
  }
  // A hard link takes its target's contents, as the tree has them.
  return [...tree.values()].map((e) => e.type === 'hardlink' ? { ...e, type: 'file', data: tree.get(e.link)?.data ?? new Uint8Array(0) } : e);
}
