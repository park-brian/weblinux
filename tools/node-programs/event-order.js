// The order callbacks run in: ticks, microtasks, timers, immediates, I/O.
const log = [], l = (x) => log.push(x);
setTimeout(() => {
  l('timer 1');
  process.nextTick(() => l('timer 1: tick'));
  Promise.resolve().then(() => { l('timer 1: microtask'); process.nextTick(() => l('timer 1: microtask: tick')); });
}, 0);
setTimeout(() => { l('timer 2'); queueMicrotask(() => l('timer 2: microtask')); }, 0);
process.nextTick(() => l('tick'));
Promise.resolve().then(() => l('microtask'));
(async () => {
  l('async 1');
  await 0;
  l('async 2');
  await new Promise((r) => setTimeout(r, 20));
  l('async 3');
  require('fs').readFile(__filename, () => {
    l('file');
    setTimeout(() => l('file: timer'), 0);
    setImmediate(() => { l('file: immediate'); Promise.resolve().then(() => l('file: immediate: microtask')); setImmediate(() => l('third immediate')); });
    setImmediate(() => l('second immediate'));
  });
})();
let n = 0;
const interval = setInterval(() => { if (++n === 3) clearInterval(interval); }, 3);
let told = false;
process.on('beforeExit', () => { if (!told) { told = true; l('beforeExit'); setTimeout(() => l('last timer'), 1); } });
// Whether the immediates or the timer come first after a file is a race in the end, but not among themselves.
process.on('exit', (code) => console.log(log.filter((x) => x !== 'file: timer').join('\n'), n, code));
