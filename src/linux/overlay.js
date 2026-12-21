// The persistent overlay (step 7.4): what a session changed in the guest's
// files, kept between visits. `changes(vfs)` lists, parents first, every
// entry of the writable filesystem that differs from the read-only one under
// it (vfs.js), and every lower entry that is gone; `restore(vfs, entries)`
// puts them back over a fresh one. `Overlay` keeps them in a store (the
// page's origin-private file system, web/overlay-store.js), the contents of
// each file in a blob written only when the file changed.
//
// A file renamed but not written still reads from where it was in the
// lower filesystem, so it is kept as a reference (`from`), not a copy. Hard
// links between changed files come back as separate files. The kernel's
// own trees, and /tmp and /run, which are memory on Linux too, are not kept.

import { S_IFMT, S_IFDIR, S_IFREG, S_IFLNK } from './files.js';
import { Inode } from './vfs.js';

const SKIP = new Set(['/proc', '/dev', '/sys', '/tmp', '/run']);

/**
 * The entries that differ from the lower filesystem: { path, gone } for a
 * lower entry that was removed, else { path, mode, uid, gid, mtimeMs,
 * rdev?, target? (links), from? (a file's contents, at a lower path), node
 * (files whose contents are the session's own) }.
 */
export function changes(vfs) {
  const out = [];
  const lower = vfs.lower;
  // `moved`: dir came here from elsewhere, so its entries not yet looked up are another lower directory's.
  const visit = (dir, path, moved) => {
    const entries = moved ? dir.dir() : dir.entries;
    if (!entries) return; // never listed: as it is below
    let below = [];
    try { if (lower && (lower.stat(path || '/', false)?.mode & S_IFMT) === S_IFDIR) below = lower.readdir(path || '/').map((e) => e.name); } catch { /* unreadable: empty */ }
    for (const name of below) if (!entries.has(name) && !SKIP.has(`${path}/${name}`)) out.push({ path: `${path}/${name}`, gone: true });
    for (const name of [...entries.keys()]) {
      const p = `${path}/${name}`;
      if (SKIP.has(p)) continue;
      if (entries.get(name) === null && !moved) continue; // never looked up: as it is below
      const node = dir.child(name);
      if (!node) continue;
      const st = lower?.stat(p, false) ?? null;
      const same = st && (st.mode === node.mode) && (st.uid ?? 0) === node.uid && (st.gid ?? 0) === node.gid;
      if (node.isDir) {
        const here = node.lower === p;
        if (!(same && here && (st.mtimeMs ?? node.mtimeMs) === node.mtimeMs)) out.push(meta(p, node));
        visit(node, p, !here);
      } else if (node.isLink) {
        if (!(same && lower.readlink(p) === node.target)) out.push({ ...meta(p, node), target: node.target });
      } else if (node.isFile) {
        if (node.lower === p && same && (st.mtimeMs ?? node.mtimeMs) === node.mtimeMs) continue;
        out.push(node.lower !== null ? { ...meta(p, node), from: node.lower } : { ...meta(p, node), node });
      } else if (!(same && (st.rdev ?? 0) === node.rdev)) out.push({ ...meta(p, node), rdev: node.rdev });
    }
  };
  visit(vfs.root, '', false);
  return out;
}

const meta = (path, n) => ({ path, mode: n.mode, uid: n.uid, gid: n.gid, mtimeMs: n.mtimeMs });

/** Put entries from changes() back over `vfs`, with each own file's contents in `data`. */
export function restore(vfs, entries) {
  for (const e of entries) {
    const slash = e.path.lastIndexOf('/');
    const parent = vfs.walk(e.path.slice(0, slash) || '/', false).node;
    if (!parent?.isDir) continue;
    const name = e.path.slice(slash + 1);
    const old = parent.child(name);
    if (e.gone) { if (old) parent.dir().delete(name); continue; }
    if (old?.isDir && (e.mode & S_IFMT) === S_IFDIR) { Object.assign(old, { mode: e.mode, uid: e.uid, gid: e.gid, mtimeMs: e.mtimeMs }); continue; }
    const node = new Inode(vfs, e.mode);
    Object.assign(node, { uid: e.uid, gid: e.gid, mtimeMs: e.mtimeMs, ctimeMs: e.mtimeMs, rdev: e.rdev ?? 0 });
    const type = e.mode & S_IFMT;
    if (type === S_IFDIR) node.entries = new Map();
    else if (type === S_IFLNK) node.target = e.target;
    else if (type === S_IFREG) {
      if (e.from) { node.lower = e.from; node.lowerSize = vfs.lower?.stat(e.from)?.size ?? 0; }
      else { node.data = e.data ?? new Uint8Array(0); node.size = node.data.length; }
    }
    parent.dir().set(name, node);
  }
}

/**
 * The overlay in a store: `index.json` (the entries, each own file with
 * the name of its blob) and the blobs. The store has get(name) ->
 * Uint8Array|null, put(name, bytes), delete(name) and names(), each
 * returning a promise.
 */
export class Overlay {
  constructor(store) {
    this.store = store;
    this.blobs = new Map(); // path -> { blob, mtimeMs, size } of the contents last saved
    this.next = 1;
    this.saved = 0;          // entries kept
    this.index = null;       // the index last written or read
  }

  /** Read the overlay and put it over `vfs`. Returns the number of entries. */
  async load(vfs) {
    const index = await this.store.get('index.json');
    if (!index) return 0;
    const text = new TextDecoder().decode(index);
    let entries, next;
    try { ({ entries, next } = JSON.parse(text)); } catch { return 0; } // unreadable: the next save replaces it
    this.index = text;
    this.next = next;
    for (const e of entries) {
      if (!e.blob) continue;
      e.data = await this.store.get(e.blob) ?? new Uint8Array(0);
      this.blobs.set(e.path, { blob: e.blob, mtimeMs: e.mtimeMs, size: e.data.length });
    }
    restore(vfs, entries);
    return this.saved = entries.length;
  }

  /**
   * Write what differs now, if anything differs from the last save: blobs
   * for files whose contents changed since then, then the index. What is
   * written is taken at the call, so the guest may run while it is written.
   * Returns whether anything was written.
   */
  async save(vfs) {
    const entries = changes(vfs), blobs = new Map(), writes = [];
    for (const e of entries) {
      if (!e.node) continue;
      const { node } = e;
      delete e.node;
      let b = this.blobs.get(e.path);
      if (!b || b.mtimeMs !== node.mtimeMs || b.size !== node.size) {
        b = { blob: `b${this.next++}`, mtimeMs: node.mtimeMs, size: node.size };
        writes.push([b.blob, node.contents().slice()]);
      }
      e.blob = b.blob;
      blobs.set(e.path, b);
    }
    const index = JSON.stringify({ entries, next: this.next });
    if (index === this.index) return false;
    this.index = index;
    this.blobs = blobs;
    this.saved = entries.length;
    for (const [name, bytes] of writes) await this.store.put(name, bytes);
    await this.store.put('index.json', new TextEncoder().encode(index));
    const keep = new Set([...blobs.values()].map((b) => b.blob));
    for (const name of await this.store.names()) if (name !== 'index.json' && !keep.has(name)) await this.store.delete(name);
    return true;
  }

  /** Forget everything kept. */
  async clear() {
    for (const name of await this.store.names()) await this.store.delete(name);
    this.blobs.clear();
    this.index = null;
    this.saved = 0;
  }
}

/** A store in memory, for tests and for Node. */
export class MemoryStore {
  constructor() { this.files = new Map(); }
  async get(name) { return this.files.get(name) ?? null; }
  async put(name, bytes) { this.files.set(name, bytes); }
  async delete(name) { this.files.delete(name); }
  async names() { return [...this.files.keys()]; }
}
