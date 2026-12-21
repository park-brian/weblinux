#!/usr/bin/env node
// Build an image (src/linux/imagefs.js): by default the browser shell's, a
// static BusyBox, a link for each applet, and a minimal /etc; with --from,
// a container image's files (an OCI layout or archive, or `docker save`
// output: tools/lib/oci.js).
//
//   node tools/build-image.js [--busybox PATH] [--out DIR]
//   node tools/build-image.js --from IMAGE --out DIR
//
// Defaults: /usr/bin/busybox (the busybox-static package), build/image.
// An image in build/ is listed in build/images.json, from which the page
// offers the images it can find (web/index.html).

import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeImage } from './lib/image.js';
import { readImage } from './lib/oci.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const busybox = opt('--busybox', '/usr/bin/busybox');
const out = opt('--out', new URL('../build/image', import.meta.url).pathname);
const from = opt('--from', null);
const BUILD = new URL('../build', import.meta.url).pathname;

/** List the images in build/, the shell's first. */
function listImages() {
  if (dirname(resolve(out)) !== resolve(BUILD)) return;
  const names = readdirSync(BUILD).filter((d) => existsSync(join(BUILD, d, 'manifest.json'))).sort((a, b) => (b === 'image') - (a === 'image') || a.localeCompare(b));
  writeFileSync(join(BUILD, 'images.json'), `${JSON.stringify(names)}\n`);
}
if (from) {
  const { entries, config } = readImage(from);
  const { files, bytes } = writeImage(out, entries, config);
  console.log(`${out}: ${entries.length} entries from ${from}, ${files} files, ${(bytes / 1e6).toFixed(1)} MB`);
  listImages();
  process.exit(0);
}

const text = (s) => new TextEncoder().encode(s);
const entries = [];
for (const d of ['/bin', '/sbin', '/usr', '/usr/bin', '/usr/sbin', '/etc', '/root', '/home', '/dev', '/proc', '/var', '/var/log']) entries.push({ path: d, type: 'dir', mode: 0o755 });
entries.push({ path: '/tmp', type: 'dir', mode: 0o1777 });
entries.push({ path: '/bin/busybox', type: 'file', mode: 0o755, data: new Uint8Array(readFileSync(busybox)) });
const applets = execFileSync(busybox, ['--list-full'], { encoding: 'utf8' }).split('\n').filter(Boolean);
for (const a of applets) if (a !== 'bin/busybox') entries.push({ path: '/' + a, type: 'link', link: '/bin/busybox' });
const etc = {
  '/etc/passwd': 'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/false\n',
  '/etc/group': 'root:x:0:\nnobody:x:65534:\n',
  '/etc/hostname': 'weblinux\n',
  '/etc/shells': '/bin/sh\n/bin/ash\n',
  '/etc/profile': 'export PATH=/bin:/sbin:/usr/bin:/usr/sbin\nexport HOME=/root\nexport PS1="\\w \\$ "\ncd\n',
  '/etc/motd': 'weblinux: x86-64 Linux programs, interpreted in JavaScript.\n',
};
for (const [path, s] of Object.entries(etc)) entries.push({ path, type: 'file', mode: 0o644, data: text(s) });

const { files, bytes } = writeImage(out, entries);
console.log(`${out}: ${applets.length} applets, ${files} files, ${(bytes / 1e6).toFixed(1)} MB`);
listImages();
