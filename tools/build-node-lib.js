#!/usr/bin/env node
// Add node's own JavaScript library to an image that has node (step 8.22):
// run the image's node once, have it write its library and what its native
// bindings hold (tools/lib/node-facts.cjs), and put them in IMAGE/node-lib/
// for the page to run node programs on the browser's own engine with it
// (src/node/, web/node-host.js). It is the library of exactly that node, as
// node's functions reach into it.
//
//   node tools/build-node-lib.js IMAGE [--node /usr/local/bin/node]
//
// lib.js has the modules most programs load, one function each, for the
// browser to compile as they are first called; large and rare ones have a
// file each. The image's manifest gets `nodeLib`: node's version, and the
// binaries the library is of, by path and size.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImageFS } from '../src/linux/imagefs.js';
import { startShell } from '../src/shell.js';
import { Translator } from '../src/translate.js';

/** The names a module's function takes, by the kind of module (node's builtins compiler, node_builtins.cc). */
function parameters(id) {
  if (id.startsWith('internal/per_context/')) return 'exports, primordials, privateSymbols, perIsolateSymbols';
  if (id === 'internal/bootstrap/realm') return 'process, getLinkedBinding, getInternalBinding, primordials';
  if (/^internal\/(main|bootstrap)\//.test(id)) return 'process, require, internalBinding, primordials';
  return 'exports, require, module, process, internalBinding, primordials';
}

/** Of no use in a browser: V8's own tools, the debugger, QUIC. */
const LEFT_OUT = /^internal\/deps\/v8\/|inspect_repl|quic/;
/** Loaded on their own when first required, as are large ones. */
const RARE = /^internal\/(test_runner|http2)|deps\/(acorn|minimatch)/, LARGE = 400_000;

/** The files of IMAGE/node-lib/ for a node's library: [name, text] each. */
export function nodeLibFiles({ facts, sources }) {
  const files = [], lazy = {};
  let lib = 'self.nodeLib = { modules: { __proto__: null }, lazy: {} };\n';
  for (const id of facts.natives) {
    if (LEFT_OUT.test(id) || typeof sources[id] !== 'string') continue;
    const define = `self.nodeLib.modules[${JSON.stringify(id)}] = function(${parameters(id)}) {${sources[id]}\n};\n`;
    if (sources[id].length > LARGE || RARE.test(id)) {
      // .lib.js, for `node --test` takes any file named *-test.js for a test.
      files.push([lazy[id] = `${id.replaceAll('/', '-')}.lib.js`, define]);
    } else lib += define;
  }
  lib += `Object.assign(self.nodeLib.lazy, ${JSON.stringify(lazy)});\nself.nodeLib.facts = ${JSON.stringify(facts)};\n`;
  return [['lib.js', lib], ...files];
}

async function main(args) {
  const opt = (name, def) => (args.includes(name) ? args[args.indexOf(name) + 1] : def);
  const image = args.find((a, i) => !a.startsWith('--') && !(i && args[i - 1].startsWith('--')));
  if (!image) { console.error('usage: build-node-lib.js IMAGE [--node PATH]'); process.exit(2); }
  const node = opt('--node', '/usr/local/bin/node');

  const fs = await ImageFS.open(async (p) => new Uint8Array(readFileSync(join(image, p))));
  if (!fs.stat(node)) { console.error(`${image} has no ${node}`); process.exit(1); }
  const dump = readFileSync(new URL('lib/node-facts.cjs', import.meta.url), 'utf8');
  let output = '';
  const shell = await startShell({
    fs, translate: new Translator(), output: (b) => { output += new TextDecoder().decode(b); },
    argv: ['/bin/sh', '-c', `cat > /tmp/facts.cjs && NODE_OPTIONS= exec ${node} --disable-wasm-trap-handler --no-warnings --expose-internals /tmp/facts.cjs /tmp/node.json`],
  });
  shell.input(new TextEncoder().encode(`${dump}\x04`));
  await shell.done;
  const { kernel } = shell;
  if (!kernel.fs.stat('/tmp/node.json')) { console.error(`node did not write its library:\n${output}`); process.exit(1); }
  const written = JSON.parse(new TextDecoder().decode(kernel.fs.readFile('/tmp/node.json')));

  const out = join(image, 'node-lib');
  if (existsSync(out)) rmSync(out, { recursive: true });
  mkdirSync(out);
  const files = nodeLibFiles(written);
  for (const [name, text] of files) writeFileSync(join(out, name), text);
  const manifest = { ...fs.manifest, nodeLib: { version: written.facts.versions.node, binaries: { [kernel.realpath(node)]: kernel.fs.stat(node).size } } };
  writeFileSync(join(image, 'manifest.json'), JSON.stringify(manifest));
  const bytes = files.reduce((n, [, text]) => n + text.length, 0);
  console.log(`${out}: node ${written.facts.versions.node}, ${Object.keys(written.sources).length} modules in ${files.length} files, ${(bytes / 1e6).toFixed(1)} MB`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
