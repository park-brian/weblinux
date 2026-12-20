#!/usr/bin/env node
// Run milestone 0 experiments in Node, and in Chromium through Playwright.
//
//   node experiments/run.js [--browser] [--json FILE] [NAME...]
//
// NAME is an experiment file's prefix (exp7, exp1, ...); all by default.
// Each experiment module exports `run(options)` returning plain data, and
// uses nothing but standard JavaScript and WebAssembly, so the same file runs
// in both places. Firefox and Safari are run by hand from the same page.

import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, extname } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const browser = args.includes('--browser');
const jsonAt = args.indexOf('--json');
const jsonFile = jsonAt >= 0 ? args[jsonAt + 1] : null;
const names = args.filter((a, i) => !a.startsWith('--') && (jsonAt < 0 || i !== jsonAt + 1));
const files = readdirSync(join(root, 'experiments')).filter((f) => /^exp\d+-.*\.js$/.test(f))
  .filter((f) => !names.length || names.some((n) => f.startsWith(n + '-')))
  .sort((a, b) => parseInt(a.slice(3)) - parseInt(b.slice(3)));

const results = {};
if (!browser) {
  for (const f of files) {
    const m = await import(pathToFileURL(join(root, 'experiments', f)));
    results[f] = await m.run();
    console.log(f, JSON.stringify(results[f], null, 1));
  }
} else {
  // Playwright is not a dependency: use the copy installed on the machine.
  const { chromium } = createRequire(import.meta.url)('playwright');
  const types = { '.js': 'text/javascript', '.html': 'text/html' };
  const server = createServer((req, res) => {
    const path = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!path.startsWith(root)) { res.writeHead(403).end(); return; }
    try {
      res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(readFileSync(path));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/experiments/page.html`;
  const base = ['--js-flags=--expose-gc', '--enable-features=WebAssemblyExperimentalJSPI'];
  let b = null, bFlags = null, page = null;
  for (const f of files) {
    // An experiment may need its own browser flags (see exp5).
    const { browserFlags = [] } = await import(pathToFileURL(join(root, 'experiments', f)));
    if (!b || bFlags !== browserFlags.join(' ')) {
      if (b) await b.close();
      b = await chromium.launch({ args: [...base, ...browserFlags] });
      bFlags = browserFlags.join(' ');
      page = await b.newPage();
      page.on('console', (msg) => console.error('[page]', msg.text()));
      await page.goto(url);
      results.browser = await b.version();
    }
    results[f] = await page.evaluate(async (file) => (await import(`/experiments/${file}`)).run(), f);
    console.log(f, JSON.stringify(results[f], null, 1));
  }
  await b?.close();
  server.close();
}
if (jsonFile) writeFileSync(jsonFile, JSON.stringify({ engine: browser ? results.browser : `node ${process.version}`, results }, null, 1));
