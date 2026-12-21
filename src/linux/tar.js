// Tar archives: the image format of the browser shell (milestone 2) and the
// way the browser runner ships each case's files.
//
// readTar understands ustar, with GNU long names and links ('L', 'K') and pax
// headers ('x', 'g': path and linkpath). writeTar writes ustar, with a GNU
// long name record for any path that does not fit.

import { MemFS } from './memfs.js';

const BLOCK = 512;
const dec = new TextDecoder();
const enc = new TextEncoder();

/**
 * @typedef {{path: string, type: 'file'|'dir'|'link'|'hardlink', mode: number, data?: Uint8Array, link?: string, mtime?: number}} TarEntry
 * Paths are absolute ('/bin/sh'), whatever the archive held ('bin/sh', './bin/sh').
 */

const str = (b, off, len) => { const s = b.subarray(off, off + len); const z = s.indexOf(0); return dec.decode(z < 0 ? s : s.subarray(0, z)); };
const oct = (b, off, len) => {
  if (b[off] & 0x80) { let v = 0; for (let i = 1; i < len; i++) v = v * 256 + b[off + i]; return v; } // GNU base-256
  return parseInt(str(b, off, len).trim() || '0', 8);
};
const absolute = (p) => '/' + p.split('/').filter((s) => s && s !== '.').join('/');

/** @returns {TarEntry[]} */
export function readTar(bytes) {
  const out = [];
  let longName = null, longLink = null, pax = {};
  for (let off = 0; off + BLOCK <= bytes.length;) {
    const h = bytes.subarray(off, off + BLOCK);
    if (h.every((x) => x === 0)) break;
    const size = oct(h, 124, 12);
    const type = String.fromCharCode(h[156] || 0x30);
    const data = bytes.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L') { longName = str(data, 0, data.length); continue; }
    if (type === 'K') { longLink = str(data, 0, data.length); continue; }
    if (type === 'x' || type === 'g') {
      const text = dec.decode(data);
      for (let i = 0; i < text.length;) {
        const sp = text.indexOf(' ', i);
        const len = parseInt(text.slice(i, sp), 10);
        if (!(len > 0)) break;
        const rec = text.slice(sp + 1, i + len - 1);
        const eq = rec.indexOf('=');
        if (type === 'x') pax[rec.slice(0, eq)] = rec.slice(eq + 1);
        i += len;
      }
      continue;
    }
    const prefix = str(h, 345, 155);
    let path = pax.path ?? longName ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
    const link = pax.linkpath ?? longLink ?? str(h, 157, 100);
    longName = longLink = null;
    pax = {};
    path = absolute(path);
    const mode = oct(h, 100, 8) & 0o7777, mtime = oct(h, 136, 12);
    if (type === '0' || type === '7' || type === '\0') out.push({ path, type: 'file', mode, data, mtime });
    else if (type === '5') out.push({ path, type: 'dir', mode, mtime });
    else if (type === '2') out.push({ path, type: 'link', mode, link, mtime });
    else if (type === '1') out.push({ path, type: 'hardlink', mode, link: absolute(link), mtime });
    // Devices, fifos and anything else are left out: the kernel provides /dev.
  }
  return out;
}

/** @param {TarEntry[]} entries @returns {Uint8Array} */
export function writeTar(entries) {
  const blocks = [];
  const header = (name, type, { mode = 0o644, size = 0, link = '', mtime = 0 } = {}) => {
    const h = new Uint8Array(BLOCK);
    const put = (s, off, len) => h.set(enc.encode(s).subarray(0, len), off);
    const num = (v, off, len) => put(v.toString(8).padStart(len - 1, '0'), off, len - 1);
    put(name, 0, 100);
    num(mode, 100, 8); num(0, 108, 8); num(0, 116, 8); num(size, 124, 12); num(Math.floor(mtime), 136, 12);
    h[156] = type.charCodeAt(0);
    put(link, 157, 100);
    put('ustar\x0000', 257, 8);
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const x of h) sum += x;
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    blocks.push(h);
  };
  const body = (data) => {
    const padded = new Uint8Array(Math.ceil(data.length / BLOCK) * BLOCK);
    padded.set(data);
    blocks.push(padded);
  };
  for (const e of entries) {
    let name = e.path.replace(/^\/+/, '') + (e.type === 'dir' ? '/' : '');
    const link = e.type === 'hardlink' ? e.link.replace(/^\/+/, '') : e.link ?? '';
    if (enc.encode(link).length > 100) { const l = enc.encode(link + '\0'); header('././@LongLink', 'K', { size: l.length }); body(l); }
    if (enc.encode(name).length > 100) { const n = enc.encode(name + '\0'); header('././@LongLink', 'L', { size: n.length }); body(n); }
    const type = { file: '0', dir: '5', link: '2', hardlink: '1' }[e.type];
    const data = e.type === 'file' ? e.data : new Uint8Array(0);
    header(name, type, { mode: e.mode ?? (e.type === 'file' ? 0o644 : 0o755), size: data.length, link, mtime: e.mtime ?? 0 });
    if (data.length) body(data);
  }
  blocks.push(new Uint8Array(BLOCK * 2));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of blocks) { out.set(b, o); o += b.length; }
  return out;
}

/** A read-only filesystem (memfs.js) holding an archive's contents. */
export function tarFS(bytes) {
  const fs = new MemFS();
  const files = new Map();
  for (const e of readTar(bytes)) {
    if (e.type === 'dir') fs.nodes.set(e.path, { dir: true });
    else if (e.type === 'link') fs.add(e.path, { link: e.link });
    else if (e.type === 'hardlink') { const t = files.get(e.link); if (t) fs.add(e.path, t.data, t.mode); }
    else { fs.add(e.path, e.data, e.mode); files.set(e.path, e); }
  }
  return fs;
}
