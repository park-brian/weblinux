// In-memory read-only filesystem, and the interface every filesystem the
// kernel uses must provide:
//
//   stat(path, follow) -> { mode, size, ino?, nlink?, uid?, gid?, mtimeMs? } | null
//   readFile(path)     -> Uint8Array
//   readdir(path)      -> [{ name, type }]   (type: 4 dir, 8 file, 10 symlink)
//   readlink(path)     -> string
//
// Paths are absolute and normalised. The Node tools provide a host
// filesystem with the same interface (tools/lib/hostfs.js).

const S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;

export class MemFS {
  /** @param {Record<string, Uint8Array | string | {link: string}>} files */
  constructor(files = {}) {
    this.nodes = new Map([['/', { dir: true }]]);
    for (const [path, v] of Object.entries(files)) this.add(path, v);
  }

  add(path, v, mode = 0o755) {
    const parts = path.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const p = '/' + parts.slice(0, i).join('/');
      if (!this.nodes.has(p)) this.nodes.set(p, { dir: true });
    }
    if (v && typeof v === 'object' && 'link' in v) this.nodes.set(path, { link: v.link });
    else this.nodes.set(path, { data: typeof v === 'string' ? new TextEncoder().encode(v) : v, mode });
  }

  lookup(path, follow, depth = 0) {
    const n = this.nodes.get(path);
    if (n && n.link && follow) {
      if (depth > 8) return null;
      const target = n.link.startsWith('/') ? n.link : path.replace(/[^/]*$/, '') + n.link;
      return this.lookup(target, true, depth + 1);
    }
    return n ? { path, node: n } : null;
  }

  stat(path, follow = true) {
    const r = this.lookup(path, follow);
    if (!r) return null;
    const n = r.node;
    if (n.dir) return { mode: S_IFDIR | 0o755, size: 4096 };
    if (n.link) return { mode: S_IFLNK | 0o777, size: n.link.length };
    return { mode: S_IFREG | n.mode, size: n.data.length };
  }

  readFile(path) {
    return this.lookup(path, true).node.data;
  }

  readdir(path) {
    const prefix = path === '/' ? '/' : path + '/';
    const out = [];
    for (const [p, n] of this.nodes) {
      if (p !== '/' && p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
        out.push({ name: p.slice(prefix.length), type: n.dir ? 4 : n.link ? 10 : 8 });
      }
    }
    return out;
  }

  readlink(path) {
    return this.nodes.get(path).link;
  }
}
