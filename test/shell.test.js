// The browser shell's engine side, run in Node from the built image.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startShell } from '../src/shell.js';
import { Kernel } from '../src/linux/kernel.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { Screen } from '../web/screen.js';

const image = new URL('../build/image/', import.meta.url).pathname;

test('the image boots to a prompt on a terminal and runs a pipeline', { skip: !existsSync(join(image, 'manifest.json')) && 'run node tools/build-image.js first' }, async () => {
  const screen = new Screen(24, 80, { reply: (s) => shell.input(new TextEncoder().encode(s)) });
  const fs = await ImageFS.open(async (path) => new Uint8Array(readFileSync(join(image, path))));
  const executables = new Set();
  const shell = await startShell({ fs, output: (b) => screen.write(b), onExecutable: (path) => executables.add(path) });
  const until = async (re) => {
    for (let i = 0; i < 200 && !re.test(screen.text().join('\n')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(screen.text().join('\n'), re);
  };
  await until(/^~ [$#]$/m);
  // Keys made in the guest cannot be foretold: its random numbers are the host's, not a kernel's repeatable ones.
  assert.notDeepEqual(shell.kernel.randomBytes(16), new Kernel({ fs }).randomBytes(16));
  shell.input(new TextEncoder().encode('echo hi | tr a-z A-Z; stty size\r'));
  await until(/^HI\n24 80$/m);
  shell.resize(30, 100);
  shell.input(new TextEncoder().encode('stty size; exit\r'));
  assert.deepEqual(await shell.done, { done: true });
  assert.match(screen.text().join('\n'), /^30 100$/m);
  // Each program run, by its real path, for the page to fetch its translations (web/translation-cache.js).
  assert.deepEqual([...executables], ['/bin/busybox']);
});
