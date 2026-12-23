// The event loop of a hosted process, on the worker's.
//
// Node's phases are kept: timers, completed operations, polling, immediates,
// closing handles; and between any two callbacks, every guest.nextTick
// callback and then every microtask. JavaScript cannot run its microtasks
// itself, only return to the engine, which then does. So each callback runs
// in a task of its own, posted to a message channel. Where node's library runs
// many timers or immediates in one go, it asks for microtasks between them
// (`runMicrotasks`): that ends the run, as an error in one would, and the next
// task takes up the rest.
//
// What waits on descriptors goes through an epoll instance that the reactor
// thread waits on (sys.js), as libuv's does.

import { performance, MessageChannel, setTimeout as hostSetTimeout, clearTimeout as hostClearTimeout } from './browser.js';
import { sys, startReactor, reactorResult, u8, dv } from './sys.js';
import { EVENTS } from './channel.js';

export const env = {
  tickInfo: new Uint8Array(2),
  tickCallback: null,
  process: null,
  immediateInfo: new Uint32Array(3),
  timeoutInfo: new Int32Array(1),
  processImmediate: null,
  processTimers: null,
  asyncHookFields: null,
  asyncIdFields: null,
  onFatal: null,
  /** Called when nothing is left to wait for; returns once the program was told. */
  onEmpty: null,
};

const channel = new MessageChannel();
let posted = false, running = false, started = false;
export function wake() { if (!posted && started) { posted = true; channel.port2.postMessage(0); } }

const pending = [];   // completed operations: functions
let pendingHead = 0;
const closing = [];
/** Requests and handles that keep the process alive. */
let refs = 0;
export function ref() { refs++; }
export function unref() { refs--; if (!refs) wake(); }

// ---- timers ----

const t0 = performance.now();
export const now = () => Math.floor(performance.now() - t0);
let timerAt = -1, timerRef = false, hostTimer = 0;
export function scheduleTimer(ms) {
  const at = now() + Math.max(1, ms);
  timerAt = at;
  arm();
}
function arm() {
  hostClearTimeout(hostTimer);
  hostTimer = hostSetTimeout(wake, Math.max(0, timerAt - now()));
}
export function toggleTimerRef(on) { timerRef = on; if (!on) wake(); }

// ---- calling the program ----

/** Run a callback from the loop, then the ticks it leaves; microtasks follow once this returns. Returns whether it ran to its end. */
export function enter(fn, asyncId = 0, triggerId = 0) {
  running = true;
  const ids = env.asyncIdFields;
  if (ids) { ids[0] = asyncId; ids[1] = triggerId; }
  let whole = true;
  try { fn(); } catch (e) { whole = false; if (e !== CUT) env.onFatal(e, false); }
  batch = false;
  if (ids) { ids[0] = 0; ids[1] = 0; env.asyncHookFields[7] = 0; }
  if (env.tickInfo[0]) runTicks();
  running = false;
  return whole;
}
const CUT = Symbol('microtasks');
let batch = false;
/** Called by node's library in the middle of a turn, where nothing can run them, unless it ends. */
export function runMicrotasks() { if (batch) { batch = false; throw CUT; } }
function runTicks() {
  for (;;) {
    try { env.tickCallback.call(env.process); return; } catch (e) { env.onFatal(e, false); if (!env.tickInfo[0]) return; }
  }
}

/** A finished operation: `fn` runs in the loop's next pending phase. */
export function complete(fn) { pending.push(fn); wake(); }
export function whenClosed(fn) { closing.push(fn); wake(); }

const alive = () => refs > 0 || pendingHead < pending.length || closing.length > 0 || env.immediateInfo[1] > 0 || (timerRef && timerAt >= 0);

let phase = 0;
function turn() {
  if (env.tickInfo[0] || env.tickInfo[1]) {
    running = true;
    runTicks();
    running = false;
    wake();
    return;
  }
  // One callback a turn, from the first phase, in order, that has one.
  for (let i = 0; i < 4; i++) {
    const p = phase;
    if (p === 0) { phase = 1; if (timerAt >= 0 && now() >= timerAt) { timers(); wake(); return; } }
    else if (p === 1) {
      if (pendingHead < pending.length) {
        const fn = pending[pendingHead];
        pending[pendingHead++] = undefined;
        if (pendingHead === pending.length) { pending.length = pendingHead = 0; phase = 2; }
        enter(fn);
        wake();
        return;
      }
      phase = 2;
      poll();
    } else if (p === 2) { phase = 3; if (env.immediateInfo[0] || env.immediateInfo[2]) { batch = true; enter(env.processImmediate); if (env.immediateInfo[2]) phase = 2; wake(); return; } }
    else { phase = 0; if (closing.length) { enter(closing.shift()); if (closing.length) phase = 3; wake(); return; } }
  }
  poll();
  if (!alive()) env.onEmpty(alive);
}

function timers() {
  timerAt = -1;
  let next = 0;
  batch = true;
  const whole = enter(() => { next = env.processTimers(now()); });
  if (!whole) { timerAt = 0; timerRef = true; phase = 0; } else if (next) {
    timerRef = next > 0;
    timerAt = Math.abs(next);
    arm();
  }
}

export function start(fn) {
  channel.port1.onmessage = () => { posted = false; turn(); };
  started = true;
  enter(fn);
  wake();
}

// ---- descriptors ----

const EPOLL_CLOEXEC = 0o2000000, ADD = 1, DEL = 2, MOD = 3;
export const POLLIN = 1, POLLOUT = 4, POLLERR = 8, POLLHUP = 16;
let epfd = -1, waiting = false;
const watched = new Map(); // fd -> { events, fn }
const CTL = EVENTS + 48 * 1024; // where epoll_event structures for epoll_ctl go

function ctl(op, fd, events) {
  dv.setUint32(CTL, events, true);
  dv.setUint32(CTL + 4, fd, true);
  dv.setUint32(CTL + 8, 0, true);
  return sys(233, epfd, op, fd, CTL);
}

/** Call `fn(events)` in the loop whenever `fd` is ready for `events`; 0 stops. */
export function watch(fd, events, fn) {
  const w = watched.get(fd);
  if (!events) { if (w) { watched.delete(fd); ctl(DEL, fd, 0); } return 0; }
  if (w) { w.fn = fn; if (w.events === events) return 0; w.events = events; return ctl(MOD, fd, events); }
  if (epfd < 0) epfd = sys(291, EPOLL_CLOEXEC);
  const r = ctl(ADD, fd, events);
  if (r < 0) return r;
  watched.set(fd, { events, fn });
  poll();
  return 0;
}

function poll() {
  if (waiting || !watched.size) return;
  waiting = true;
  startReactor(232, epfd, EVENTS, 1024, -1);
}

export function onEvents() {
  waiting = false;
  const n = reactorResult();
  for (let i = 0; i < n; i++) {
    const at = EVENTS + i * 12, events = dv.getUint32(at, true), fd = dv.getUint32(at + 4, true), w = watched.get(fd);
    if (w) pending.push(() => { if (watched.get(fd) === w) w.fn(events); });
  }
  wake();
}
