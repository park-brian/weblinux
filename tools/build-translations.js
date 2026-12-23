#!/usr/bin/env node
// Add translations to an image (step 5.7): start its shell as the browser
// page does, type commands into it, and write every region the translator
// lifts to IMAGE/translations/<translator version>/, a file for each
// program or library the region's code is in, and an index of them by real
// path, which the page fetches as it first runs each (web/translation-cache.js),
// so those commands' code runs translated at its first run in a
// visitor's first visit.
//
//   node tools/build-translations.js IMAGE [--commands FILE]
//
// FILE has one shell command a line; the default suits the BusyBox image.
// A region is used only where memory holds the bytes it was lifted from, so
// translations made with other files, or another translator, are never wrong,
// only unused; the version in the name keeps the second from being fetched.

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ImageFS } from '../src/linux/imagefs.js';
import { startShell } from '../src/shell.js';
import { Translator } from '../src/translate.js';
import { translatorVersion, encode } from '../web/translation-cache.js';

const COMMANDS = `
ls -la /bin /etc | wc -l
cat /etc/passwd | grep root | cut -d: -f1
echo hello | tr a-z A-Z; for i in 1 2 3; do echo $i; done
seq 3000 | sort -r | uniq | wc -l
seq 3000 | awk '{ s += $1 } END { print s }'
seq 3000 | sed 's/1/x/g' | head -3
seq 20000 | gzip | gunzip | md5sum
seq 2000 | sha256sum; seq 2000 | xargs echo | wc -c
find / -type f 2>/dev/null | wc -l
i=0; while [ $i -lt 300 ]; do i=$((i+1)); done; echo $i
date; uname -a; env | sort | head -3; ps; df; free; du -s /bin; id; pwd
`;

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const image = args.find((a, i) => !a.startsWith('--') && !(i && args[i - 1].startsWith('--')));
if (!image) { console.error('usage: build-translations.js IMAGE [--commands FILE]'); process.exit(2); }
const commands = (opt('--commands') ? readFileSync(opt('--commands'), 'utf8') : COMMANDS).split('\n').filter((l) => l.trim());

const src = new URL('../src/', import.meta.url);
const version = await translatorVersion(async (f) => readFileSync(new URL(f, src), 'utf8'));
const byFile = new Map(); // real path -> records
const lifted = [];
// Lifting costs a visitor nothing here, so code is kept that runs less often than would pay in the page (100 times).
const translate = new Translator({ threshold: 10, onLift: (e) => lifted.push(e) });
const fs = await ImageFS.open(async (p) => new Uint8Array(readFileSync(join(image, p))));
let output = '';
const shell = await startShell({ fs, translate, output: (b) => { output += new TextDecoder().decode(b); } });
shell.input(new TextEncoder().encode(commands.join('\n') + '\nexit\n'));
await shell.done;
if (!/^hello$/im.test(output)) { console.error(`the shell did not run the commands:\n${output}`); process.exit(1); }

// Code outside any file (generated at run time) is left out.
for (const e of lifted) {
  if (!e.file) continue;
  const path = shell.kernel.realpath(e.file);
  if (!byFile.has(path)) byFile.set(path, []);
  byFile.get(path).push(encode(e));
}
const root = join(image, 'translations'), dir = join(root, version);
rmSync(root, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const index = {};
let packed = 0;
[...byFile].sort((a, b) => b[1].length - a[1].length).forEach(([path, records], i) => {
  const data = gzipSync(Buffer.concat(records));
  writeFileSync(join(dir, index[path] = `${i}.gz`), data);
  packed += data.length;
  if (i < 8) console.log(`  ${path}: ${records.length} regions, ${(data.length / 1e6).toFixed(2)} MB`);
});
writeFileSync(join(dir, 'index.json'), JSON.stringify(index));
console.log(`${dir}: ${lifted.length} regions from ${commands.length} commands, in ${byFile.size} files, ${(packed / 1e6).toFixed(2)} MB`);
