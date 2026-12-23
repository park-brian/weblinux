#!/usr/bin/env node
// Run the programs in tools/node-programs/ in Chromium, by the shell of an image with
// node on the browser's own engine (src/node/), and compare what they print,
// and their exit status, with this node's.
//
//   node tools/browser-node.js [--image DIR] [--filter REGEX] [--guest]
//
// Needs an image with node and node's library (tools/build-node-lib.js), of
// the same major version as this node, a C compiler, and Playwright with
// Chromium. --guest runs the image's own node instead, translated.

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { serve } from './serve.js';

const args = process.argv.slice(2);
const opt = (name, def) => (args.includes(name) ? args[args.indexOf(name) + 1] : def);
const image = opt('--image', 'build/node'), filter = new RegExp(opt('--filter', ''));
const DIR = new URL('./node-programs/', import.meta.url).pathname;
const programs = readdirSync(DIR).filter((f) => filter.test(f));
/** What a program needs beside it, from the repository. */
const FILES = { 'addon.js': 'build/addon.node' };
if (programs.includes('addon.js')) execFileSync('cc', ['-shared', '-fPIC', '-O2', '-nostdlib', '-o', 'build/addon.node', 'tools/native/addon.c'], { stdio: 'inherit' });

// Both write to pipes, so that what is printed does not depend on the terminal.
/** What a program prints that names a line of code, or a directory, differs; as does where in it. */
const NORMAL = String.raw`grep -vE '^ +at |^Node.js v|^[^ ]*:[0-9]+$|^ *\^+$'`;
const native = programs.map((f) => {
  const cwd = mkdtempSync(join(tmpdir(), 'browser-node-'));
  copyFileSync(DIR + f, join(cwd, f));
  if (FILES[f]) copyFileSync(FILES[f], join(cwd, basename(FILES[f])));
  return spawnSync('sh', ['-c', `{ '${process.execPath}' ${f} 2>&1; echo "status $?"; } | ${NORMAL}`], { cwd, encoding: 'utf8' }).stdout;
});

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch { playwright = require(require.resolve('playwright', { paths: [process.cwd()] })); }
const server = await serve({ port: 0, quiet: true, relay: true });
const { port } = server.address();
const browser = await playwright.chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 1800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(`http://127.0.0.1:${port}/web/?relay=/relay&image=../${image}/`);
const screen = () => page.evaluate(() => window.term.screen.text().join('\n')).catch(() => '');
const until = async (re, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(20)) { const m = re.exec(await screen()); if (m) return m; }
  return null;
};
const type = async (s) => { await page.keyboard.type(s); await page.keyboard.press('Enter'); };
await until(/[$#] *$/m, 30000);
await page.click('#term');
if (args.includes('--guest')) await type('export WEBLINUX_NODE=guest');

let failed = 0;
for (const [i, f] of programs.entries()) {
  const t = Date.now();
  await type(`clear; mkdir /tmp/${i}; cd /tmp/${i}; wget -q http://10.0.2.2:${port}/tools/node-programs/${f}; ${FILES[f] ? `wget -q http://10.0.2.2:${port}/${FILES[f]}; ` : ''}{ node ${f} 2>&1; echo "status $?"; } | ${NORMAL} > out; echo "=${i}=$(sha256sum < out)"`);
  const m = await until(new RegExp(`^=${i}=([0-9a-f]{64})`, 'm'), 60000);
  if (m?.[1] === createHash('sha256').update(native[i]).digest('hex')) { console.log(`ok ${f} (${Date.now() - t} ms)`); continue; }
  failed++;
  if (!m) await page.keyboard.press('Control+c');
  await type('clear; cat out');
  await page.waitForTimeout(500);
  console.log(`FAIL ${f}${m ? '' : ': timed out'}\n--- native ---\n${native[i]}--- here ---\n${(await screen()).trimEnd()}\n---`);
  if (!m) break;
}
if (errors.length) { failed++; console.log(`page errors:\n${errors.join('\n')}`); }
await browser.close();
server.close();
console.log(failed ? `${failed} failed` : `${programs.length} programs match node ${process.version}`);
process.exit(failed ? 1 : 0);
