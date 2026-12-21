import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemFS } from '../src/linux/memfs.js';
import { Vfs } from '../src/linux/vfs.js';
import { Overlay, MemoryStore, changes } from '../src/linux/overlay.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const lower = () => new MemFS({
  '/etc/motd': 'hello\n', '/etc/hosts': '127.0.0.1 localhost\n', '/bin/sh': { link: 'busybox' }, '/bin/busybox': 'ELF',
  '/usr/share/a/x': 'x', '/usr/share/a/y': 'y', '/tmp/t': 't', '/home/old': 'old', '/root/.profile': '',
});

/** Everything a program would see, for comparing two trees. */
function tree(fs, path = '/', out = {}) {
  for (const { name } of fs.readdir(path)) {
    const p = path === '/' ? `/${name}` : `${path}/${name}`;
    const st = fs.stat(p, false);
    const type = st.mode >> 12;
    out[p] = [st.mode, type === 8 ? dec.decode(fs.readFile(p)) : type === 10 ? fs.readlink(p) : null];
    if (type === 4) tree(fs, p, out);
  }
  return out;
}

function session(vfs) {
  vfs.get('/etc/motd').write(0, enc.encode('HELLO'));           // write a lower file
  vfs.create('/etc/new', 0o600).write(0, enc.encode('new'));      // a new file
  vfs.unlink('/etc/hosts');                                       // remove a lower file
  vfs.rename('/home/old', '/home/renamed');                       // rename, never written
  vfs.rename('/usr/share/a', '/usr/share/b');                     // rename a whole lower directory
  vfs.mkdir('/root/work', 0o700);
  vfs.symlink('/etc/new', '/root/work/link');
  vfs.get('/bin/busybox').mode = 0o100700;                        // chmod
  vfs.create('/tmp/scratch', 0o644);                              // not kept
}

test('an overlay saved from one session puts the same tree over a fresh one', async () => {
  const vfs = new Vfs(lower());
  session(vfs);
  const store = new MemoryStore(), overlay = new Overlay(store);
  assert.equal(await overlay.save(vfs), true);
  const n = overlay.saved;
  assert.ok(n > 0);
  assert.ok(!changes(vfs).some((e) => e.path.startsWith('/tmp')));
  assert.deepEqual([...store.files.keys()].sort(), ['b1', 'b2', 'index.json']); // the two files with contents of their own

  const fresh = new Vfs(lower());
  assert.equal(await new Overlay(store).load(fresh), n);
  const want = tree(vfs);
  delete want['/tmp/scratch'];
  assert.deepEqual(tree(fresh), want);
  assert.equal(fresh.get('/home/renamed').lower, '/home/old'); // still read from below
  assert.deepEqual(changes(fresh).map((e) => e.path), changes(vfs).map((e) => e.path));
});

test('saving again writes only the contents that changed and drops blobs no longer used', async () => {
  const vfs = new Vfs(lower());
  session(vfs);
  const store = new MemoryStore(), overlay = new Overlay(store);
  await overlay.save(vfs);
  const before = new Map(store.files);
  assert.equal(await overlay.save(vfs), false);
  assert.deepEqual([...store.files.keys()].sort(), [...before.keys()].sort());
  for (const name of before.keys()) if (name !== 'index.json') assert.equal(store.files.get(name), before.get(name));

  vfs.get('/etc/new').write(3, enc.encode('er'));
  vfs.unlink('/etc/motd');
  await overlay.save(vfs);
  assert.deepEqual([...store.files.keys()].sort(), ['b3', 'index.json']);
  const fresh = new Vfs(lower());
  await new Overlay(store).load(fresh);
  assert.equal(dec.decode(fresh.readFile('/etc/new')), 'newer');
  assert.equal(fresh.stat('/etc/motd'), null);
  const again = new Overlay(store);
  await again.load(new Vfs(lower()));
  assert.equal(await again.save(fresh), false); // what was loaded is what is kept
  await again.clear();
  assert.deepEqual(store.files.size, 0);
});

test('a directory removed and made again loses what was below it', async () => {
  const vfs = new Vfs(lower());
  for (const f of ['x', 'y']) vfs.unlink(`/usr/share/a/${f}`);
  vfs.rmdir('/usr/share/a');
  vfs.mkdir('/usr/share/a', 0o755);
  vfs.create('/usr/share/a/z', 0o644);
  const store = new MemoryStore();
  await new Overlay(store).save(vfs);
  const fresh = new Vfs(lower());
  await new Overlay(store).load(fresh);
  assert.deepEqual(fresh.readdir('/usr/share/a').map((e) => e.name), ['z']);
});

test('an untouched session saves nothing', async () => {
  const vfs = new Vfs(lower());
  vfs.readdir('/etc');
  vfs.readFile('/etc/motd');
  assert.deepEqual(changes(vfs), []);
});
