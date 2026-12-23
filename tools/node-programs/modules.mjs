// ES modules: namespaces, cycles, CommonJS, JSON, top-level await, errors.
import fs, { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
fs.mkdirSync('esm/node_modules/dual', { recursive: true });
process.chdir('esm');
const files = {
  'a.mjs': 'import { b } from "./b.mjs"; export let count = 0; export function inc() { count++; } export default class A {} export const fromB = b();',
  'b.mjs': 'import * as a from "./a.mjs"; export const b = () => [typeof a.inc, Reflect.ownKeys(a).length]; export { a as "a string" };',
  'c.cjs': 'exports.named = 1; module.exports.other = __filename.length > 5; exports.dynamic = () => import("./a.mjs");',
  'bad.mjs': 'import { missing } from "./a.mjs";',
  'data.json': '{"x": [1, 2]}',
  'node_modules/dual/package.json': '{"name": "dual", "exports": {".": {"import": "./i.mjs", "require": "./r.cjs"}, "./sub/*": "./s-*.mjs"}}',
  'node_modules/dual/i.mjs': 'export default "import";', 'node_modules/dual/r.cjs': 'module.exports = "require";', 'node_modules/dual/s-one.mjs': 'export * from "./i.mjs"; export const one = 1;',
};
for (const [name, text] of Object.entries(files)) writeFileSync(name, text);
const at = (f) => new URL(f, `file://${process.cwd()}/`).href;
const a = await import(at('a.mjs'));
a.inc();
console.log(a, a.count, a.default.name);
const c = await import(at('c.cjs'));
console.log(c.named, c.other, (await c.dynamic()) === a, Object.keys(c));
console.log((await import(at('data.json'), { with: { type: 'json' } })).default);
try { await import(at('bad.mjs')); } catch (e) { console.log(e.name, e.message.split('\n')[0]); }
try { await import('no-such-package'); } catch (e) { console.log(e.code); }
const require = createRequire(at('x.js'));
console.log(require('dual'), require('./data.json').x, path.basename(import.meta.filename), typeof import.meta.dirname);
writeFileSync('d.mjs', 'import d from "dual"; import * as s from "dual/sub/one"; export default [d, { ...s }, import.meta.resolve("dual").endsWith("i.mjs")];');
console.log((await import(at('d.mjs'))).default);
console.log(await import('data:text/javascript,export default 1 + 1'));
