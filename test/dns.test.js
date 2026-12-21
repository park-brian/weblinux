import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { parseQuery, response, ipBytes, dohResolver } from '../src/linux/dns.js';
import { runProgram, runProgramAsync } from '../src/index.js';
import { HostFS } from '../tools/lib/hostfs.js';

// A query for example.test, type AAAA, recursion desired.
const query = new Uint8Array([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, ...new TextEncoder().encode('example'), 4, ...new TextEncoder().encode('test'), 0, 0, 28, 0, 1]);

test('dns: a query is answered with its question and a record per address', () => {
  const q = parseQuery(query);
  assert.deepEqual([q.id, q.name, q.type, q.class], [0x1234, 'example.test', 28, 1]);
  const r = response(q, 0, ['2001:db8::7', '192.0.2.1']); // the IPv4 address does not fit an AAAA answer
  assert.deepEqual([...r.subarray(0, 12)], [0x12, 0x34, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual([...r.subarray(12, query.length)], [...query.subarray(12)]);
  assert.deepEqual([...r.subarray(-16)], [...ipBytes('2001:db8::7')]);
  assert.equal(response(q, 3, [])[3], 0x83); // NXDOMAIN
  assert.equal(parseQuery(r), null); // a response is not a query
});

test('dns: addresses in text', () => {
  assert.deepEqual([...ipBytes('192.0.2.7')], [192, 0, 2, 7]);
  assert.deepEqual([...ipBytes('::1')], [...Array(15).fill(0), 1]);
  assert.deepEqual([...ipBytes('2001:db8::')].slice(0, 4), [0x20, 0x01, 0x0d, 0xb8]);
  assert.equal(ipBytes('1::2::3').length, 0);
});

test('dns: DNS over HTTPS asks for JSON and keeps the records of the type asked', async () => {
  const seen = [];
  const json = { 'example.test': { Status: 0, Answer: [{ type: 5, data: 'alias.test.' }, { type: 1, data: '192.0.2.7' }] }, 'nope.test': { Status: 3 } };
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push([url, init.headers.accept]);
    return { ok: true, json: async () => json[new URL(url).searchParams.get('name')] };
  };
  try {
    const resolve = dohResolver('https://doh.test/dns-query');
    assert.deepEqual(await resolve('example.test', 'A'), ['192.0.2.7']);
    assert.equal(await resolve('nope.test', 'A'), null);
  } finally { globalThis.fetch = fetch; }
  assert.deepEqual(seen[0], ['https://doh.test/dns-query?name=example.test&type=A', 'application/dns-json']);
});

const table = { 'example.test': ['192.0.2.7', '2001:db8::7'] };
const stub = (name, type) => (name in table ? table[name].filter((a) => a.includes(':') === (type === 'AAAA')) : null);
const out = (r) => new TextDecoder().decode(r.stdout);
const python = '/usr/bin/python3';
const script = "import socket\nprint(sorted({a[4][0] for a in socket.getaddrinfo('example.test', 80)}))\ntry: socket.gethostbyname('nope.test')\nexcept socket.gaierror: print('not found')";

test('dns: the guest resolves names through the kernel, from a resolver that answers at once', { skip: !existsSync(python) && 'no python3' }, () => {
  const r = runProgram({ path: python, argv: [python, '-c', script], fs: new HostFS('/'), cwd: '/tmp', resolve: stub, maxInstructions: 5e8 });
  assert.equal(out(r), "['192.0.2.7', '2001:db8::7']\nnot found\n");
});

test('dns: and from one that answers later, in the asynchronous loop', { skip: !existsSync(python) && 'no python3' }, async () => {
  const later = (name, type) => new Promise((done) => setTimeout(() => done(stub(name, type)), 5));
  const r = await runProgramAsync({ path: python, argv: [python, '-c', script], fs: new HostFS('/'), cwd: '/tmp', resolve: later, maxInstructions: 5e8 });
  assert.equal(out(r), "['192.0.2.7', '2001:db8::7']\nnot found\n");
});
