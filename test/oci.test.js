// The image builder's container input (tools/lib/oci.js), end to end: an
// OCI layout made here, flattened, written as an image and run from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { writeTar } from '../src/linux/tar.js';
import { readImage } from '../tools/lib/oci.js';
import { writeImage } from '../tools/lib/image.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { runProgramAsync } from '../src/run.js';

const busybox = '/usr/bin/busybox';
const text = (s) => new TextEncoder().encode(s);

/** An OCI layout in dir: two gzipped layers (tar entries without the leading slash) and a configuration. */
function layout(dir, layers, config) {
  mkdirSync(join(dir, 'blobs/sha256'), { recursive: true });
  const put = (bytes) => {
    const hex = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(dir, 'blobs/sha256', hex), bytes);
    return { digest: `sha256:${hex}`, size: bytes.length };
  };
  const manifest = put(text(JSON.stringify({
    schemaVersion: 2,
    config: put(text(JSON.stringify({ architecture: 'amd64', os: 'linux', config }))),
    layers: layers.map((l) => put(gzipSync(writeTar(l)))),
  })));
  const index = put(text(JSON.stringify({ schemaVersion: 2, manifests: [{ ...manifest, platform: { os: 'linux', architecture: 'amd64' } }] })));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [index] })); // an index of an index, as registries serve
}

test('a container image is flattened with its whiteouts, written as an image and run from it', { skip: !existsSync(busybox) && 'needs busybox-static' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-'));
  try {
    const f = (path, s, mode = 0o644) => ({ path, type: 'file', mode, data: typeof s === 'string' ? text(s) : s });
    layout(join(dir, 'oci'), [
      [{ path: '/bin', type: 'dir', mode: 0o755 }, f('/bin/busybox', new Uint8Array(readFileSync(busybox)), 0o755),
        { path: '/bin/sh', type: 'link', link: 'busybox' }, f('/etc/old/a', 'a'), f('/etc/gone', 'gone'), f('/etc/keep', 'keep')],
      [f('/etc/old/.wh..wh..opq', ''), f('/etc/old/b', 'b\n'), f('/etc/.wh.gone', ''),
        { path: '/etc/same', type: 'hardlink', link: '/etc/keep', mode: 0o644 }],
    ], { Entrypoint: ['/bin/sh'], Cmd: ['-l'], Env: ['PATH=/bin'], WorkingDir: '/root' });

    const { entries, config } = readImage(join(dir, 'oci'));
    assert.deepEqual(config, { cmd: ['/bin/sh', '-l'], env: ['PATH=/bin'], cwd: '/root' });
    const paths = entries.map((e) => e.path).sort();
    assert.deepEqual(paths, ['/bin', '/bin/busybox', '/bin/sh', '/etc/keep', '/etc/old/b', '/etc/same']);
    assert.equal(new TextDecoder().decode(entries.find((e) => e.path === '/etc/same').data), 'keep');

    writeImage(join(dir, 'image'), entries, config);
    const fs = await ImageFS.open(async (p) => new Uint8Array(readFileSync(join(dir, 'image', p))));
    assert.deepEqual(fs.manifest.config, config);
    const r = await runProgramAsync({ path: '/bin/sh', argv: ['sh', '-c', 'cat /etc/old/b; ls /etc /etc/old'], env: config.env, fs });
    assert.equal(r.status, 0, r.error ?? new TextDecoder().decode(r.stderr));
    assert.equal(new TextDecoder().decode(r.stdout), 'b\n/etc:\nkeep\nold\nsame\n\n/etc/old:\nb\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
