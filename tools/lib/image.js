// Write an image directory (src/linux/imagefs.js reads it) from a list of
// entries, as tar.js reads them: {path, type: 'file'|'dir'|'link'|'hardlink', mode, data, link, mtime}.
//
// A file of PACK_FILE bytes or more is a blob named by its SHA-256 (chunked
// past CHUNK); smaller ones go into packs, one directory's files at a time,
// each pack closed at PACK_SIZE bytes and named by its own hash. Names by
// content let a host cache them forever. Both are gzipped.

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { IMAGE_VERSION, CHUNK } from '../../src/linux/imagefs.js';

const PACK_FILE = 64 << 10;
const PACK_SIZE = 256 << 10;

const sha256 = (d) => createHash('sha256').update(d).digest('hex');

/**
 * Write `entries` as an image in `dir`, replacing what is there.
 * @param {{cmd: string[], env: string[], cwd: string}} [config] what the image runs, from a container's configuration
 * @returns {{files: number, bytes: number}} files written and their total size
 */
export function writeImage(dir, entries, config = null) {
  rmSync(dir, { recursive: true, force: true });
  for (const d of ['blobs', 'packs']) mkdirSync(join(dir, d), { recursive: true });
  let files = 0, bytes = 0;
  const put = (name, data) => { writeFileSync(join(dir, name), data); files++; bytes += data.length; };

  const out = {};
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const small = [];
  for (const e of entries) {
    const meta = { mode: e.mode, ...(e.mtime ? { mtime: e.mtime } : {}) };
    if (e.type === 'dir') out[e.path] = { type: 'dir', ...meta };
    else if (e.type === 'link') out[e.path] = { type: 'link', link: e.link, ...meta, mode: 0o777 };
    else {
      const data = e.type === 'hardlink' ? byPath.get(e.link).data : e.data;
      out[e.path] = { type: 'file', ...meta, size: data.length };
      if (data.length < PACK_FILE) small.push([e.path, data]);
      else {
        const hash = out[e.path].hash = sha256(data);
        if (data.length <= CHUNK) put(`blobs/${hash}`, gzipSync(data));
        else for (let i = 0; i * CHUNK < data.length; i++) put(`blobs/${hash}.${i}`, gzipSync(data.subarray(i * CHUNK, (i + 1) * CHUNK)));
      }
    }
  }

  // Packs: a directory's small files together, in path order.
  const dirOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
  small.sort(([a], [b]) => (dirOf(a) === dirOf(b) ? (a < b ? -1 : 1) : dirOf(a) < dirOf(b) ? -1 : 1));
  let pack = [], size = 0;
  const close = () => {
    if (!pack.length) return;
    const data = new Uint8Array(size);
    let off = 0;
    for (const [path, d] of pack) { data.set(d, off); Object.assign(out[path], { offset: off }); off += d.length; }
    const hash = sha256(data);
    for (const [path] of pack) out[path].pack = hash;
    put(`packs/${hash}`, gzipSync(data));
    pack = [];
    size = 0;
  };
  for (const [i, [path, d]] of small.entries()) {
    if (i && (dirOf(path) !== dirOf(small[i - 1][0]) || size + d.length > PACK_SIZE)) close();
    pack.push([path, d]);
    size += d.length;
  }
  close();

  put('manifest.json', new TextEncoder().encode(JSON.stringify({ version: IMAGE_VERSION, ...(config ? { config } : {}), entries: out })));
  return { files, bytes };
}
