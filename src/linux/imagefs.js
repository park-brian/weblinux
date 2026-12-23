// A read-only filesystem served as a directory of static files, the image
// format of milestone 5 (spec, "Image layout"):
//
//   manifest.json   every path: its type, mode, size and link target, and
//                   where its contents are
//   blobs/<hash>    a large file's contents, by SHA-256; a file past CHUNK
//                   bytes is split into blobs/<hash>.0, .1, ... so that hosts
//                   without range requests serve it
//   packs/<hash>    small files concatenated, grouped by directory, so that
//                   reading a directory's files takes one request
//
// Blobs and packs are gzipped (step 8.17), each chunk on its own: the files
// are programs and libraries, a third their size that way. Hashes and sizes
// are of the contents before.
//
// Nothing is fetched before it is read: the manifest says everything stat,
// readdir and readlink need. readFile throws Pending (files.js) while a
// file's contents are on their way, and the system call that asked waits for
// them. tools/lib/image.js writes images.

import * as E from './errno.js';
import { errno, Pending } from './files.js';

export const IMAGE_VERSION = 2;
/** Bytes in each chunk of a large blob. */
export const CHUNK = 8 << 20;

const TYPE = { dir: 0o040000, file: 0o100000, link: 0o120000 };

/** The bytes in gzipped `data`, a Uint8Array or a Response. */
export async function gunzip(data) {
  const { body } = data instanceof Response ? data : new Response(data);
  return new Uint8Array(await new Response(body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

export class ImageFS {
  /**
   * @param {(path: string) => Promise<Uint8Array>} load fetches a file of the image by its relative path
   */
  static async open(load) {
    const manifest = JSON.parse(new TextDecoder().decode(await load('manifest.json')));
    if (manifest.version !== IMAGE_VERSION) throw new Error(`image version ${manifest.version}, expected ${IMAGE_VERSION}`);
    return new ImageFS(manifest, load);
  }

  /** An image at a URL, fetched with `fetch`. */
  static fromURL(base) {
    const url = new URL(base.endsWith('/') ? base : base + '/');
    return ImageFS.open(async (path) => {
      const res = await fetch(new URL(path, url));
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    });
  }

  constructor(manifest, load) {
    this.manifest = manifest;
    this.load = load;
    this.entries = new Map(Object.entries(manifest.entries));
    const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
    if (!this.entries.has('/')) this.entries.set('/', { type: 'dir', mode: 0o755 });
    for (const path of [...this.entries.keys()]) { // directories a path implies
      for (let p = parent(path); !this.entries.has(p); p = parent(p)) this.entries.set(p, { type: 'dir', mode: 0o755 });
    }
    this.children = new Map(); // directory -> [{ name, type }]
    this.packs = new Map();    // pack -> the paths of its files
    for (const [path, e] of this.entries) {
      if (e.pack) this.packs.set(e.pack, [...this.packs.get(e.pack) ?? [], path]);
      if (path === '/') continue;
      if (!this.children.has(parent(path))) this.children.set(parent(path), []);
      this.children.get(parent(path)).push({ name: path.slice(path.lastIndexOf('/') + 1), type: e.type === 'dir' ? 4 : e.type === 'link' ? 10 : 8 });
    }
    this.contents = new Map(); // path -> Uint8Array, or the Errno its fetch failed with
    this.fetches = new Map();  // path or pack -> Promise that never rejects
  }

  /** The entry at path, following links when asked: [path, entry], or null. */
  lookup(path, follow, depth = 0) {
    const e = this.entries.get(path);
    if (!e || e.type !== 'link' || !follow) return e ? [path, e] : null;
    if (depth > 8) return null;
    return this.lookup(e.link.startsWith('/') ? e.link : path.replace(/[^/]*$/, '') + e.link, true, depth + 1);
  }

  stat(path, follow = true) {
    const [, e] = this.lookup(path, follow) ?? [];
    if (!e) return null;
    return { mode: TYPE[e.type] | e.mode, size: e.type === 'file' ? e.size : e.type === 'link' ? e.link.length : 4096, mtimeMs: (e.mtime ?? 0) * 1000 };
  }

  readdir(path) { return this.children.get(path) ?? []; }

  readlink(path) { return this.entries.get(path).link; }

  readFile(path) {
    const [at] = this.lookup(path, true) ?? [];
    if (!at) throw errno(E.ENOENT);
    const got = this.contents.get(at);
    if (got instanceof Uint8Array) return got;
    if (got) throw got;
    throw new Pending(this.fetch(at));
  }

  /** Fetch the contents of the files at `paths` (and of the links' targets), so readFile returns them at once. */
  async prefetch(paths) {
    await Promise.all(paths.map((p) => this.lookup(p, true)).filter(Boolean).map(([at]) => this.fetch(at)));
  }

  /**
   * Fetch the contents of the file at `at` into `contents`: with a pack,
   * those of every file in it. A failure is kept as EIO.
   */
  fetch(at) {
    if (this.contents.has(at)) return Promise.resolve();
    const e = this.entries.get(at);
    const key = e.pack ? `packs/${e.pack}` : at;
    if (!this.fetches.has(key)) {
      const paths = e.pack ? this.packs.get(e.pack) : [at];
      const load = async (path) => gunzip(await this.load(path));
      const got = e.pack ? load(key)
        : e.size > CHUNK ? Promise.all(Array.from({ length: Math.ceil(e.size / CHUNK) }, (_, i) => load(`blobs/${e.hash}.${i}`))).then(concat)
        : e.size ? load(`blobs/${e.hash}`) : Promise.resolve(new Uint8Array(0));
      this.fetches.set(key, got.then((d) => {
        for (const p of paths) {
          const f = this.entries.get(p), part = e.pack ? d.subarray(f.offset, f.offset + f.size) : d;
          this.contents.set(p, part.length === f.size ? part : errno(E.EIO));
        }
      }, () => { for (const p of paths) this.contents.set(p, errno(E.EIO)); }));
    }
    return this.fetches.get(key);
  }
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
