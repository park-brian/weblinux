import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTar, writeTar, tarFS } from '../src/linux/tar.js';

const enc = new TextEncoder();
const long = '/very' + '/long-directory-name'.repeat(8) + '/file.txt';

test('writeTar and readTar round-trip files, directories, links and long names', () => {
  const entries = [
    { path: '/etc', type: 'dir', mode: 0o755 },
    { path: '/etc/passwd', type: 'file', mode: 0o644, data: enc.encode('root:x:0:0::/root:/bin/sh\n') },
    { path: '/bin/sh', type: 'link', link: '/bin/busybox' },
    { path: long, type: 'file', mode: 0o600, data: new Uint8Array(1000).fill(7) },
    { path: '/hard', type: 'hardlink', link: '/etc/passwd' },
  ];
  const back = readTar(writeTar(entries));
  assert.deepEqual(back.map((e) => [e.path, e.type, e.mode & 0o777, e.link ?? null, e.data?.length ?? null]), [
    ['/etc', 'dir', 0o755, null, null], ['/etc/passwd', 'file', 0o644, null, 26], ['/bin/sh', 'link', 0o755, '/bin/busybox', null],
    [long, 'file', 0o600, null, 1000], ['/hard', 'hardlink', 0o755, '/etc/passwd', null]]);
  const fs = tarFS(writeTar(entries));
  assert.equal(new TextDecoder().decode(fs.readFile('/hard')), 'root:x:0:0::/root:/bin/sh\n');
  assert.equal(fs.readlink('/bin/sh'), '/bin/busybox');
  assert.equal(fs.stat(long).size, 1000);
  assert.deepEqual(fs.readdir('/etc').map((e) => e.name), ['passwd']);
});

test('readTar reads what GNU tar writes, in gnu and pax formats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tar-test-'));
  try {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'a', 'b'), { recursive: true });
    writeFileSync(join(src, 'a', 'b', 'hello'), 'hi\n');
    mkdirSync(join(src, long.slice(1, long.lastIndexOf('/'))), { recursive: true });
    writeFileSync(join(src, long.slice(1)), 'deep\n');
    symlinkSync('b/hello', join(src, 'a', 'link'));
    for (const format of ['gnu', 'pax']) {
      const out = join(dir, `${format}.tar`);
      execFileSync('tar', [`--format=${format}`, '-cf', out, '-C', src, '.']);
      const fs = tarFS(new Uint8Array(readFileSync(out)));
      assert.equal(new TextDecoder().decode(fs.readFile('/a/b/hello')), 'hi\n', format);
      assert.equal(new TextDecoder().decode(fs.readFile(long)), 'deep\n', format);
      assert.equal(fs.readlink('/a/link'), 'b/hello', format);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
