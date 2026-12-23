// A native addon (tools/native/addon.c), and what the kernel says of a process with one.
const addon = require('./addon.node');
const { readFileSync } = require('fs');
console.log(addon);
console.log(addon.add(1.5, 2), addon.reversed('héllo'.normalize('NFD').replace(/[^a-z]/g, '')));
try { addon.add('1', 2); } catch (e) { console.log(e.name, e.code, e.message, e instanceof RangeError); }
const bytes = Buffer.from([1, 2, 255]);
console.log(addon.increment(bytes) === bytes, bytes, addon.increment(bytes));
console.log(addon.squares(5), addon.squares(300).at(299));
console.log(addon.attempt(() => [1, { a: 2 }]), addon.attempt(() => { throw new TypeError('thrown'); }).message);
console.log(addon.attempt(() => addon.attempt(() => addon.add(20, 22))));
class Twice extends addon.Counter { next() { super.next(); return super.next(); } }
const one = new addon.Counter(5), two = new Twice(10);
console.log(one.next(), one.next(), one.value, two.next(), two.value, two instanceof addon.Counter, addon.Counter.name, one.next.name);
console.log(readFileSync('/proc/self/stat', 'utf8').split(' ').length);
const { Worker, isMainThread } = require('worker_threads');
(async () => {
  console.log(await Promise.all([addon.sumLater(100), addon.sumLater(100000)]));
  await new Promise((resolve) => addon.countOnThread((i) => { console.log('from a thread', i); if (i === 2) resolve(); }));
  if (isMainThread) new Worker(__filename).on('exit', (code) => console.log('worker', code));
})();
