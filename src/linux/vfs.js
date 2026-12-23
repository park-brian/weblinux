// The writable filesystem: an in-memory tree of inodes, optionally over a
// read-only lower filesystem (the host directory in Node, an image or a tar
// archive in the browser).
//
// Lower entries are brought into the tree when first looked up, and a
// directory's entries when it is first listed or searched, so the tree holds
// only what programs have touched. A file's contents are read from the lower
// filesystem on first use. After that every change happens in memory: the
// lower filesystem is never written. This gives overlay semantics without
// whiteouts, because a deleted lower entry is simply gone from its loaded
// directory.
//
// The lower filesystem needs four methods (see memfs.js):
//   stat(path, follow) -> { mode, size, ... } | null
//   readFile(path) -> Uint8Array
//   readdir(path) -> [{ name, type }]
//   readlink(path) -> string

import * as E from './errno.js';
import { errno, S_IFMT, S_IFDIR, S_IFREG, S_IFLNK } from './files.js';

const MAX_LINKS = 40;
const DT = { [S_IFDIR]: 4, [S_IFREG]: 8, [S_IFLNK]: 10, 0o010000: 1, 0o020000: 2, 0o060000: 6, 0o140000: 12 };

export class Inode {
  constructor(fs, mode, lower = null) {
    this.fs = fs;
    this.ino = fs.nextIno++;
    this.mode = mode;
    this.uid = 0;
    this.gid = 0;
    this.nlink = (mode & S_IFMT) === S_IFDIR ? 2 : 1;
    this.rdev = 0;
    const t = fs.now();
    this.atimeMs = this.mtimeMs = this.ctimeMs = t;
    this.lower = lower;   // path in the lower filesystem, while contents are still there
    this.entries = null;  // directories: name -> Inode, loaded on demand
    this.data = null;     // regular files: contents, loaded on demand; may be longer than size
    this.size = 0;
    this.target = null;   // symbolic links
  }

  get isDir() { return (this.mode & S_IFMT) === S_IFDIR; }
  get isFile() { return (this.mode & S_IFMT) === S_IFREG; }
  get isLink() { return (this.mode & S_IFMT) === S_IFLNK; }

  /** Directory entries, loading them from the lower filesystem the first time. */
  dir() {
    if (!this.isDir) throw errno(E.ENOTDIR);
    if (!this.entries) {
      this.entries = new Map();
      if (this.lower !== null) {
        let list = [];
        try { list = this.fs.lower.readdir(this.lower || '/'); } catch { /* unreadable: empty */ }
        for (const e of list) this.entries.set(e.name, null); // null: not yet looked up
      }
    }
    return this.entries;
  }

  child(name) {
    const entries = this.dir();
    if (!entries.has(name)) return null;
    let node = entries.get(name);
    if (node === null) {
      const path = `${this.lower === '/' ? '' : this.lower}/${name}`;
      node = this.fs.fromLower(path);
      if (node) entries.set(name, node);
      else entries.delete(name);
    }
    return node;
  }

  /** File contents (a view of exactly `size` bytes). */
  contents() {
    if (this.data === null) {
      this.data = this.lower !== null ? this.fs.lower.readFile(this.lower) : new Uint8Array(0);
      this.size = this.data.length;
    }
    return this.data.subarray(0, this.size);
  }

  /** Make the contents private and writable, with room for at least `n` bytes. */
  reserve(n) {
    this.contents();
    if (this.lower !== null || this.data.length < n) {
      const grown = new Uint8Array(Math.max(n, this.lower !== null ? this.size : Math.min(this.data.length * 2, n + (16 << 20))));
      grown.set(this.data.subarray(0, this.size));
      this.data = grown;
      this.lower = null;
    }
  }

  write(off, bytes) {
    const end = off + bytes.length;
    this.reserve(end);
    if (off > this.size) this.data.fill(0, this.size, off);
    this.data.set(bytes, off);
    if (end > this.size) this.size = end;
    this.mtimeMs = this.ctimeMs = this.fs.now();
    return bytes.length;
  }

  truncate(len) {
    if (len === 0 && this.lower !== null) { this.data = new Uint8Array(0); this.size = 0; this.lower = null; } // no need to read it first
    this.reserve(len);
    if (len > this.size) this.data.fill(0, this.size, len);
    this.size = len;
    this.mtimeMs = this.ctimeMs = this.fs.now();
  }

  stat() {
    return {
      dev: 0x801, ino: this.ino, mode: this.mode, nlink: this.nlink, uid: this.uid, gid: this.gid, rdev: this.rdev,
      size: this.isFile ? (this.data === null ? this.lowerSize ?? 0 : this.size) : this.isLink ? this.target.length : this.isDir ? 4096 : 0,
      atimeMs: this.atimeMs, mtimeMs: this.mtimeMs, ctimeMs: this.ctimeMs,
    };
  }
}

export class Vfs {
  /**
   * @param {object|null} lower read-only filesystem shown underneath, or null for an empty tree
   * @param {{ now?: () => number }} [opts]
   */
  constructor(lower = null, { now = () => Date.now() } = {}) {
    this.lower = lower;
    this.now = now;
    this.nextIno = 2;
    this.root = lower ? this.fromLower('/') : new Inode(this, S_IFDIR | 0o755);
    if (!this.root) this.root = new Inode(this, S_IFDIR | 0o755);
  }

  fromLower(path) {
    const st = this.lower.stat(path, false);
    if (!st) return null;
    const node = new Inode(this, st.mode, path);
    node.uid = st.uid ?? 0;
    node.gid = st.gid ?? 0;
    node.rdev = st.rdev ?? 0;
    node.nlink = st.nlink ?? node.nlink;
    node.atimeMs = st.atimeMs ?? node.atimeMs;
    node.mtimeMs = st.mtimeMs ?? node.mtimeMs;
    node.ctimeMs = st.ctimeMs ?? node.ctimeMs;
    if (node.isLink) { node.target = this.lower.readlink(path); node.lower = null; }
    else if (node.isFile) node.lowerSize = st.size;
    else if (!node.isDir) node.lower = null;
    return node;
  }

  /**
   * Walk an absolute, normalised path. Symbolic links in the middle are
   * always followed; the last one only if `follow`.
   * @returns {{ node: Inode|null, parent: Inode|null, name: string }}
   *   node is null when the last component does not exist (its parent does).
   */
  walk(path, follow = true, depth = 0) {
    const parts = path.split('/').filter(Boolean);
    let node = this.root, parent = null, name = '';
    for (let i = 0; i < parts.length; i++) {
      if (!node.isDir) throw errno(E.ENOTDIR);
      name = parts[i];
      parent = node;
      const next = node.child(name);
      if (!next) {
        if (i < parts.length - 1) throw errno(E.ENOENT);
        return { node: null, parent, name };
      }
      if (next.isLink && (follow || i < parts.length - 1)) {
        if (depth >= MAX_LINKS) throw errno(E.ELOOP);
        const base = '/' + parts.slice(0, i).join('/');
        const target = next.target.startsWith('/') ? next.target : `${base}/${next.target}`;
        const rest = parts.slice(i + 1).join('/');
        return this.walk(normalize(rest ? `${target}/${rest}` : target), follow, depth + 1);
      }
      node = next;
    }
    return { node, parent, name };
  }

  /** The inode at a path, or throw ENOENT. */
  get(path, follow = true) {
    const r = this.walk(path, follow);
    if (!r.node) throw errno(E.ENOENT);
    return r.node;
  }

  /** Create an entry at `path`, or where a walk to it ended; throws EEXIST. */
  add(path, node, r = this.walk(path, false)) {
    if (r.node) throw errno(E.EEXIST);
    if (!r.parent) throw errno(E.ENOENT);
    r.parent.dir().set(r.name, node);
    r.parent.mtimeMs = r.parent.ctimeMs = this.now();
    if (node.isDir) r.parent.nlink++;
    return node;
  }

  create(path, mode, at) { return this.add(path, new Inode(this, S_IFREG | (mode & 0o7777)), at); }

  mkdir(path, mode) {
    const n = new Inode(this, S_IFDIR | (mode & 0o7777));
    n.entries = new Map();
    return this.add(path, n);
  }

  mknod(path, mode, rdev) {
    const n = new Inode(this, mode);
    n.rdev = rdev;
    return this.add(path, n);
  }

  symlink(target, path) {
    const n = new Inode(this, S_IFLNK | 0o777);
    n.target = target;
    return this.add(path, n);
  }

  link(oldPath, newPath) {
    const n = this.get(oldPath, false);
    if (n.isDir) throw errno(E.EPERM);
    this.add(newPath, n);
    n.nlink++;
    n.ctimeMs = this.now();
  }

  unlink(path) {
    const r = this.walk(path, false);
    if (!r.node) throw errno(E.ENOENT);
    if (r.node.isDir) throw errno(E.EISDIR);
    r.parent.dir().delete(r.name);
    r.node.nlink--;
    r.node.ctimeMs = r.parent.mtimeMs = r.parent.ctimeMs = this.now();
  }

  rmdir(path) {
    const r = this.walk(path, false);
    if (!r.node) throw errno(E.ENOENT);
    if (!r.node.isDir) throw errno(E.ENOTDIR);
    if (r.node === this.root) throw errno(E.EBUSY);
    const entries = r.node.dir();
    for (const name of [...entries.keys()]) if (r.node.child(name)) throw errno(E.ENOTEMPTY);
    r.parent.dir().delete(r.name);
    r.parent.nlink--;
    r.node.nlink = 0;
    r.parent.mtimeMs = r.parent.ctimeMs = this.now();
  }

  rename(oldPath, newPath) {
    const a = this.walk(oldPath, false);
    if (!a.node) throw errno(E.ENOENT);
    const b = this.walk(newPath, false);
    if (!a.parent || !b.parent) throw errno(E.EBUSY);
    if (a.node === b.node) return;
    if (a.node.isDir) {
      // A directory cannot move inside itself.
      if (newPath === oldPath || newPath.startsWith(oldPath + '/')) throw errno(E.EINVAL);
      if (b.node && !b.node.isDir) throw errno(E.ENOTDIR);
      if (b.node) this.rmdir(newPath);
    } else if (b.node) {
      if (b.node.isDir) throw errno(E.EISDIR);
      b.node.nlink--;
    }
    a.parent.dir().delete(a.name);
    b.parent.dir().set(b.name, a.node);
    if (a.node.isDir && a.parent !== b.parent) { a.parent.nlink--; b.parent.nlink++; }
    const t = this.now();
    a.parent.mtimeMs = a.parent.ctimeMs = b.parent.mtimeMs = b.parent.ctimeMs = a.node.ctimeMs = t;
  }

  /** Directory listing with types, for getdents. */
  list(node) {
    const out = [];
    for (const name of [...node.dir().keys()]) {
      const c = node.child(name);
      if (c) out.push({ name, type: DT[c.mode & S_IFMT] ?? 0, ino: c.ino });
    }
    return out;
  }

  // The read-only interface, so a Vfs can stand wherever a lower filesystem can.
  stat(path, follow = true) {
    try { return this.walk(path, follow).node?.stat() ?? null; } catch { return null; }
  }
  readFile(path) { return this.get(path).contents(); }
  readdir(path) { return this.list(this.get(path)); }
  readlink(path) {
    const n = this.get(path, false);
    if (!n.isLink) throw errno(E.EINVAL);
    return n.target;
  }
}

export function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}
