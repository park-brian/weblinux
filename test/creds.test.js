import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Creds } from '../src/linux/creds.js';

const EPERM = (f) => assert.throws(f, (e) => e.code === 1);

test('root sets every id; an unprivileged process only ids it holds', () => {
  const c = new Creds();
  c.setGroups([100, 101]);
  c.set('gid', 42);
  c.set('uid', 42);                  // as apt drops to _apt
  assert.deepEqual([c.uid, c.gid, c.groups], [[42, 42, 42], [42, 42, 42], [100, 101]]);
  EPERM(() => c.set('uid', 0));      // and cannot come back
  EPERM(() => c.setGroups([]));
  EPERM(() => c.setAll('uid', -1, 0, -1));
  c.setAll('uid', -1, 42, -1);
  assert.equal(c.copy().uid[1], 42);
});

test('a privileged process can drop its effective id and take it back from the saved one', () => {
  const c = new Creds();
  c.setAll('uid', -1, 1000, -1);
  assert.deepEqual(c.uid, [0, 1000, 0]);
  assert.equal(c.privileged, false);
  c.set('uid', 0);                   // the saved id is 0
  assert.deepEqual(c.uid, [0, 0, 0]);
});

test('setreuid moves the saved id with the effective one', () => {
  const c = new Creds();
  c.setReal('uid', 5, 6);
  assert.deepEqual(c.uid, [5, 6, 6]);
  c.setReal('uid', -1, 5);           // back to the real id: the saved one stays
  assert.deepEqual(c.uid, [5, 5, 6]);
  c.setReal('uid', 5, 6);            // the real id is set: the saved one follows the effective one
  assert.deepEqual(c.uid, [5, 6, 6]);
  EPERM(() => c.setReal('uid', 7, -1));
});
