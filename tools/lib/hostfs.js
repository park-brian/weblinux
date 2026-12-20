// Read-only view of the host filesystem with the interface the kernel expects
// (see src/linux/memfs.js). Node only.

import { statSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';

export class HostFS {
  /** @param {string} [root] host directory that appears as / in the guest */
  constructor(root = '/', cacheBytes = 768 << 20) {
    this.root = root.replace(/\/$/, '');
    // Recently read files, so a library loaded by many programs is read once.
    this.cache = new Map();
    this.cacheBytes = cacheBytes;
    this.cached = 0;
  }

  host(path) { return this.root + path; }

  stat(path, follow = true) {
    try {
      const s = follow ? statSync(this.host(path)) : lstatSync(this.host(path));
      return { mode: s.mode, size: s.size, ino: s.ino, nlink: s.nlink, uid: s.uid, gid: s.gid, dev: s.dev, rdev: s.rdev,
        atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
    } catch {
      return null;
    }
  }

  readFile(path) {
    const hit = this.cache.get(path);
    if (hit) { this.cache.delete(path); this.cache.set(path, hit); return hit; }
    const data = new Uint8Array(readFileSync(this.host(path)));
    if (data.length <= this.cacheBytes / 2) {
      this.cache.set(path, data);
      this.cached += data.length;
      for (const [k, v] of this.cache) {
        if (this.cached <= this.cacheBytes) break;
        this.cache.delete(k);
        this.cached -= v.length;
      }
    }
    return data;
  }

  readdir(path) {
    return readdirSync(this.host(path), { withFileTypes: true }).map((d) => ({
      name: d.name, type: d.isDirectory() ? 4 : d.isSymbolicLink() ? 10 : d.isFile() ? 8 : 0,
    }));
  }

  readlink(path) { return readlinkSync(this.host(path)); }
}
