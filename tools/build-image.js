#!/usr/bin/env node
// Build the browser shell's image: a tar archive with a static BusyBox, a
// link for each applet, and a minimal /etc.
//
//   node tools/build-image.js [--busybox PATH] [--out FILE]
//
// Defaults: /usr/bin/busybox (the busybox-static package), build/image.tar.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { writeTar } from '../src/linux/tar.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const busybox = opt('--busybox', '/usr/bin/busybox');
const out = opt('--out', new URL('../build/image.tar', import.meta.url).pathname);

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

mkdirSync(dirname(out), { recursive: true });
const tar = writeTar(entries);
writeFileSync(out, tar);
console.log(`${out}: ${applets.length} applets, ${(tar.length / 1e6).toFixed(1)} MB`);
