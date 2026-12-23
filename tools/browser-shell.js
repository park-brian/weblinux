#!/usr/bin/env node
// Check the browser shell end to end: serve the repository, open the page in
// Chromium, type commands and read the terminal's screen.
//
//   node tools/browser-shell.js [--screenshot FILE] [--root DIR | --url URL] [--image DIR] [--install PACKAGE]
//                               [--interpret] [--cross-origin]
//
// --root serves another directory laid out like the repository, such as the
// site the Pages workflow assembles, without the headers the development
// server adds and Pages cannot (web/isolate.js). --url checks a page that is already
// served, such as the deployed one. --image opens another image than
// build/image, such as one tools/build-image.js made from Alpine's, and
// --install installs a package in it with `apk` through the relay first
// (step 7.5), which must then still be there after the reload. --interpret
// turns translation off.
// --cross-origin opens web/embed.html from a second origin, which loads the
// engine and the image from the first, as a page does from a CDN.
// The page is then reloaded, to check that it starts with the files and,
// translated, the translations the first visit kept. Served here,
// the page also has the server's relay, and the shell fetches a page from
// this machine through it (step 7.3).
// Chromium runs with its default settings, as a visitor's browser does.
// Needs the image (tools/build-image.js) and Playwright with Chromium.
// Playwright is not a dependency of the project: the copy installed on the
// machine (or by CI) is used.

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.js';

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const shot = opt('--screenshot');
const crossOrigin = args.includes('--cross-origin');
const root = opt('--root') ? resolve(opt('--root')) + '/' : undefined;
const url = opt('--url');
const image = opt('--image') ?? 'build/image';
const pkg = opt('--install');
if (!url && !existsSync(join(root ?? fileURLToPath(new URL('..', import.meta.url)), image, 'manifest.json'))) { console.error(`${image} is missing: run node tools/build-image.js`); process.exit(2); }

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch { playwright = require(require.resolve('playwright', { paths: [process.cwd()] })); }
const server = url ? null : await serve({ port: 0, quiet: true, root, relay: true, isolated: !root });
const host = crossOrigin ? await serve({ port: 0, quiet: true, root }) : server;
const browser = await playwright.chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 900 } }); // tall enough that no prompt scrolls away: `run` counts them
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const screen = () => page.evaluate(() => window.term.screen.text().join('\n'));
const fail = async (why) => {
  console.error(`FAIL: ${why}\n--- screen ---\n${await screen().catch(() => '(none)')}\n--- page errors ---\n${errors.join('\n')}`);
  if (shot) await page.screenshot({ path: shot });
  await browser.close();
  server?.close(); host?.close();
  process.exit(1);
};
/** Wait until the screen matches, then return it. */
const until = async (re, what, ms = 30000) => {
  const end = Date.now() + ms;
  for (;;) {
    const s = await screen().catch(() => '');
    if (re.test(s)) return s;
    if (Date.now() > end) await fail(`timed out waiting for ${what}`);
    await page.waitForTimeout(50);
  }
};
// A prompt: BusyBox's `~ #`, or another image's, such as Alpine's `host:~#`
// or bash's `root@host:~#`; not the end of a long command the terminal wrapped.
const PROMPT = /^[\w@:~/.-]* ?[$#]( |$)/;
const AT_PROMPT = /^[\w@:~/.-]* ?[$#]$/m; // waiting at one
const prompts = async () => (await screen()).split('\n').filter((l) => PROMPT.test(l)).length;
/** Type a command and wait for the next prompt. */
const run = async (cmd, ms) => {
  const before = await prompts();
  await page.keyboard.type(cmd);
  await page.keyboard.press('Enter');
  const end = Date.now() + (ms ?? 30000);
  while ((await prompts()) <= before) { if (Date.now() > end) await fail(`no prompt after ${JSON.stringify(cmd)}`); await page.waitForTimeout(50); }
  return screen();
};

const t0 = Date.now();
const engine = url ? null : `http://127.0.0.1:${server.address().port}`;
if (url) await page.goto(url);
else if (crossOrigin) await page.goto(`http://127.0.0.1:${host.address().port}/web/embed.html?from=${engine}/web/&image=${engine}/${image}/`);
else await page.goto(`${engine}/web/?relay=/relay&image=../${image}/${args.includes('--interpret') ? '&translate=0' : ''}`);
await until(AT_PROMPT, 'the first prompt');
if (root && existsSync(join(root, image, 'node-lib'))) { // the page reloads itself once, isolated
  await page.waitForFunction(() => self.crossOriginIsolated && window.term, null, { timeout: 15000 });
  await until(AT_PROMPT, 'the first prompt of the isolated page');
}
const ready = Date.now() - t0;
await page.click('#term');

let s = await run('echo hi | tr a-z A-Z');
if (!/^HI$/m.test(s)) await fail('pipeline output');
s = await run('ls /bin | wc -l');
if (!/^\s*\d{2,}$/m.test(s)) await fail('ls | wc');
// ^C interrupts a foreground job and the shell reports status 130.
await page.keyboard.type('sleep 100');
await page.keyboard.press('Enter');
await page.waitForTimeout(300);
const before = await prompts();
await page.keyboard.press('Control+c');
const end = Date.now() + 10000;
while ((await prompts()) <= before) { if (Date.now() > end) await fail('^C did not interrupt sleep'); await page.waitForTimeout(50); }
s = await run('echo status $?');
if (!/^status 130$/m.test(s)) await fail('status after ^C');
// Line editing: the cursor moves left and a character goes in mid-line.
{
  const before = await prompts();
  await page.keyboard.type('echo wrld');
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('o');
  await page.keyboard.press('Enter');
  await until(/^world$/m, 'the edited line');
  while ((await prompts()) <= before) await page.waitForTimeout(50);
}
// A connection out of the guest, through the relay to this server (10.0.2.2 is this machine).
if (server && !crossOrigin) {
  const page1 = `http://10.0.2.2:${server.address().port}/web/index.html`;
  s = await run(`{ wget -qO- ${page1} || curl -s ${page1}; } 2>/dev/null | head -1`); // BusyBox's wget, or Debian's curl
  if (!/^<!doctype html>$/m.test(s)) await fail('a page fetched through the relay');
}
if (errors.length) await fail('page errors');
const speed = await page.evaluate(() => document.getElementById('speed')?.textContent ?? 'embedded');

// Files and translations are kept between visits. Files the shell changed
// are there after a reload (web/overlay-store.js), and gone after one with
// ?reset=1. Once the translations of this visit are saved, a reload loads
// them and lifts few itself; an image with translations
// (tools/build-translations.js) gives them to the first visit, each
// program's as it first runs.
const PRINT_42 = {
  python3: "python3 -c 'print(6 * 7)'",
  node: `WEBLINUX_NODE=guest node -e 'require("http").createServer((q, r) => r.end("42")).listen(8080, async () => { console.log(await (await fetch("http://127.0.0.1:8080")).text()); process.exit(); })'`,
  go: `printf 'package main\\nimport "fmt"\\nfunc main() { fmt.Println(6 * 7) }\\n' > /tmp/a.go; go run /tmp/a.go`,
  gcc: `printf '#include <stdio.h>\\nint main(void) { printf("%%d\\\\n", 6 * 7); }\\n' > /tmp/a.c; gcc -o /tmp/a /tmp/a.c && /tmp/a`,
  make: `printf '#include <iostream>\\nint main() { std::cout << 6 * 7 << std::endl; }\\n' > /tmp/b.cpp; make -sC /tmp b && /tmp/b`, // with g++
  rustc: `echo 'fn main() { println!("{}", 6 * 7); }' > /tmp/a.rs; rustc -o /tmp/a /tmp/a.rs && /tmp/a`,
  javac: `echo 'class A { public static void main(String[] a) { System.out.println(6 * 7); } }' > /tmp/A.java; javac /tmp/A.java && java -cp /tmp A`,
  php: `php -r 'echo 6 * 7, "\\n";'`,
};
const HOSTED = [
  ['a hosted node', `node -p '[6 * 7, process.version.split(".")[0]].join()'`, /^42,v\d+$/m],
  ['its files, pipes, children and modules', `cd /tmp; echo 'import { execSync } from "node:child_process"; import fs from "node:fs"; fs.writeFileSync("out", "a b"); console.log(execSync("cat out | tr a-z A-Z").toString() + (await import("node:path")).join("x", "y"))' > h.mjs; node h.mjs | cat; cd`, /^A Bx\/y$/m],
  ['its HTTP server and fetch', `node -e 'require("http").createServer((q, r) => r.end("4" + "3")).listen(8081, async () => { console.log(await (await fetch("http://127.0.0.1:8081")).text()); process.exit(); })'`, /^43$/m],
  ['npm --version', 'npm --version', /^\d+\.\d+\.\d+$/m],
];
let cache = '';
if (!crossOrigin) {
  const stats = () => page.evaluate(() => window.stats);
  // A package installed through the relay (an image with `apk`) is kept like any other file.
  if (pkg && !new RegExp(`^/\\S*/${pkg}$`, 'm').test(await run(`apk add -q ${pkg} && command -v ${pkg}`, 300000))) await fail(`apk add ${pkg}`);
  const translated = !args.includes('--interpret');
  const prebuilt = !url && existsSync(join(root ?? fileURLToPath(new URL('..', import.meta.url)), image, 'translations'));
  // An image's translations for a program come with its first run: Python's in an image with it, say.
  for (const [program, command] of prebuilt && translated ? Object.entries(PRINT_42) : []) {
    if (!new RegExp(`^/\\S*/${program}$`, 'm').test(await run(`command -v ${program}`))) continue;
    const had = (await stats()).prebuilt, end = Date.now() + 15000;
    if (!/^42$/m.test(await run(command, 180000))) await fail(program);
    let n;
    while ((n = (await stats()).prebuilt) <= had) { if (Date.now() > end) await fail(`no translations for ${program} (${had} before)`); await page.waitForTimeout(100); }
    cache += `; ${program}'s first run fetched ${n - had} translations`;
  }
  // Node on the browser's own engine (src/node/), if the image has its library.
  if (!url && existsSync(join(root ?? fileURLToPath(new URL('..', import.meta.url)), image, 'node-lib'))) {
    for (const [what, command, expect] of HOSTED) {
      const t = Date.now();
      if (!expect.test(await run(command, 60000))) await fail(`${what} on the browser's engine`);
      cache += `; ${what} in ${Date.now() - t} ms`;
    }
    await page.waitForTimeout(600); // the counts come every half second
    if (!((await stats()).hosted >= HOSTED.length)) await fail('node did not run on the browser\'s engine');
  }
  const was = (await stats()).stored;
  await run('mkdir /root/kept && echo kept > /root/kept/file && mv /etc/motd /root/kept && rm /etc/shells && chmod 600 /etc/profile');
  const check = 'echo $(cat /root/kept/file 2>/dev/null) $(ls /etc | grep -cx -e motd -e shells) $(stat -c %a /etc/profile) $(test -s /root/kept/motd && echo moved)' + (pkg ? ` $(${pkg} --version > /dev/null && echo ${pkg})` : '');
  const end = Date.now() + 15000;
  // Changes are written every two seconds, if there are any: a count that has
  // stood longer covers this command's, not only what a write already under way had.
  let m, stored = was, since = 0;
  while (!((m = await stats()) && m.stored > was && m.stored === stored && Date.now() - since > 3000 && (!translated || (m.saved >= m.lifted && (m.prebuilt || !prebuilt))))) {
    if (m && m.stored !== stored) { stored = m.stored; since = Date.now(); }
    if (Date.now() > end) await fail(`files or translations not kept: ${JSON.stringify(m)}`);
    await page.waitForTimeout(100);
  }
  const first = m;
  const t1 = Date.now();
  await page.reload();
  await until(AT_PROMPT, 'the first prompt after a reload');
  const again = Date.now() - t1;
  // The stats of the start alone: the check below lifts regions of its own.
  if (translated) {
    while (!(m = await stats())) await page.waitForTimeout(100);
    // A region takes in the blocks that have run when it is lifted, which
    // depends on how typing interleaves with the shell, so a reload may lift
    // a few regions the first session made differently: up to 34 in CI, where
    // a start with nothing kept lifts over 300.
    if (m.cached < first.saved || m.lifted > Math.max(first.lifted / 4, 50)) await fail(`after a reload: ${JSON.stringify(m)}, before: ${JSON.stringify(first)}`);
    cache = `; ${first.prebuilt} translations from the image${cache}, ${first.lifted} lifted, all kept for the reload, which lifted ${m.lifted} (prompt after ${again} ms)`;
  }
  await page.click('#term');
  if (!new RegExp(`^kept 0 600 moved${pkg ? ` ${pkg}` : ''}$`, 'm').test(await run(check))) await fail('files changed before the reload');
  const reset = new URL(page.url());
  reset.searchParams.set('reset', '1');
  await page.goto(reset.href);
  await until(AT_PROMPT, 'the first prompt after a reset');
  await page.click('#term');
  if (!/^2 644$/m.test(await run(check))) await fail('files after a reset');
  cache = `; ${first.kept} changed files and directories kept for a reload and forgotten by a reset${cache}`;
}

if (shot) await page.screenshot({ path: shot });
await browser.close();
server?.close(); host?.close();
console.log(`ok: prompt after ${ready} ms; pipeline, ls | wc, ^C, status and line editing checked (${speed})${cache}`);
