import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeImage } from '../tools/lib/image.js';
import { ImageFS, CHUNK } from '../src/linux/imagefs.js';
import { Pending, Errno } from '../src/linux/files.js';

test('an image is read back as written: metadata at once, contents fetched on first read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'image-'));
  try {
    const big = Uint8Array.from({ length: CHUNK + 5000 }, (_, i) => i * 7);
    const mid = Uint8Array.from({ length: 100000 }, (_, i) => i);
    const text = (s) => new TextEncoder().encode(s);
    writeImage(dir, [
      { path: '/bin', type: 'dir', mode: 0o755 },
      { path: '/bin/big', type: 'file', mode: 0o755, data: big },
      { path: '/bin/mid', type: 'file', mode: 0o755, data: mid },
      { path: '/bin/sh', type: 'link', link: 'big' },
      { path: '/etc/a', type: 'file', mode: 0o644, data: text('a\n') },
      { path: '/etc/b', type: 'file', mode: 0o600, data: text('bb\n') },
      { path: '/etc/empty', type: 'file', mode: 0o644, data: new Uint8Array(0) },
      { path: '/etc/c', type: 'hardlink', link: '/etc/b' },
    ]);
    assert.deepEqual(readdirSync(join(dir, 'blobs')).length, 3); // mid, and big in two chunks
    assert.deepEqual(readdirSync(join(dir, 'packs')).length, 1); // /etc's small files

    const fetched = [];
    const fs = await ImageFS.open(async (p) => { fetched.push(p); return new Uint8Array(readFileSync(join(dir, p))); });
    assert.deepEqual(fs.stat('/bin/sh', false), { mode: 0o120000 | 0o777, size: 3, mtimeMs: 0 });
    assert.equal(fs.stat('/bin/sh').size, big.length);
    assert.equal(fs.stat('/etc/b').mode, 0o100600);
    assert.equal(fs.stat('/etc').mode & 0o170000, 0o040000); // implied by its files
    assert.deepEqual(fs.readdir('/etc').map((e) => e.name).sort(), ['a', 'b', 'c', 'empty']);
    assert.equal(fs.readlink('/bin/sh'), 'big');
    assert.equal(fs.stat('/nope'), null);
    assert.deepEqual(fetched, ['manifest.json']);

    // A first read waits; then the contents are there.
    let pending = null;
    try { fs.readFile('/etc/a'); } catch (e) { pending = e; }
    assert.ok(pending instanceof Pending);
    await pending.promise;
    assert.equal(new TextDecoder().decode(fs.readFile('/etc/a')), 'a\n');
    assert.equal(new TextDecoder().decode(fs.readFile('/etc/c')), 'bb\n'); // the same pack: no fetch
    assert.equal(fs.readFile('/etc/empty').length, 0);
    await fs.prefetch(['/bin/sh', '/bin/mid']);
    assert.deepEqual(fs.readFile('/bin/sh'), big);
    assert.deepEqual(fs.readFile('/bin/mid'), mid);
    assert.equal(fetched.filter((p) => p.startsWith('packs/')).length, 1);
    assert.equal(fetched.length, 1 + 1 + 3);

    // A fetch that fails is an I/O error.
    const broken = await ImageFS.open(async (p) => { if (p.startsWith('blobs/')) throw new Error('offline'); return new Uint8Array(readFileSync(join(dir, p))); });
    await broken.prefetch(['/bin/mid']);
    assert.throws(() => broken.readFile('/bin/mid'), (e) => e instanceof Errno && e.code === 5);
    // So is one cut short.
    const cut = await ImageFS.open(async (p) => { const d = new Uint8Array(readFileSync(join(dir, p))); return p.startsWith('blobs/') ? d.subarray(0, -20) : d; });
    await cut.prefetch(['/bin/mid']);
    assert.throws(() => cut.readFile('/bin/mid'), (e) => e instanceof Errno && e.code === 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
