// node's bindings that need no more than JavaScript and a system call or two.

import { sys, committed, u8, dv, DATA, BUF, getString, getCString, putString, enc, dec } from './sys.js';
import { HOST_GUEST } from './channel.js';
import * as browser from './browser.js';
import { performance, TextDecoder } from './browser.js';
import * as loop from './loop.js';
import { env, ref, unref, complete, wake } from './loop.js';
import { errorMap, uvError, uvName } from './errors.js';
import { hooks, queueDestroy, AsyncWrap, HandleWrap, inContext } from './wrap.js';
import { toBuffer } from './buffer.js';

const str = Object.prototype.toString;
const isTagged = (tag) => (x) => typeof x === 'object' && x !== null && str.call(x) === `[object ${tag}]`;
/** Whether `method`, which checks its receiver, takes `x`. */
const takes = (method, ...args) => (x) => { if (typeof x !== 'object' || x === null) return false; try { method.apply(x, args); return true; } catch { return false; } };
const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
const TypedArray = Object.getPrototypeOf(Uint8Array);
const typedTag = getter(TypedArray.prototype, Symbol.toStringTag);
const AsyncFunctionProto = Object.getPrototypeOf(async () => {}), GeneratorProto = Object.getPrototypeOf(function* () {}), AsyncGeneratorProto = Object.getPrototypeOf(async function* () {});
const fnText = Function.prototype.toString;
const hostStructuredClone = browser.structuredClone;
const hostError = Error;

export function typeBindings({ isNamespace, proxies, external }) {
  const types = {
    isExternal: (x) => external.has(x),
    isArgumentsObject: (x) => isTagged('Arguments')(x) && !(Symbol.toStringTag in x),
    isArrayBuffer: takes(getter(ArrayBuffer.prototype, 'byteLength')),
    isSharedArrayBuffer: takes(getter(SharedArrayBuffer.prototype, 'byteLength')),
    isAsyncFunction: (x) => typeof x === 'function' && (Object.getPrototypeOf(x) === AsyncFunctionProto || Object.getPrototypeOf(x) === AsyncGeneratorProto || /^async\b/.test(fnText.call(x))),
    isGeneratorFunction: (x) => typeof x === 'function' && (Object.getPrototypeOf(x) === GeneratorProto || Object.getPrototypeOf(x) === AsyncGeneratorProto),
    isGeneratorObject: (x) => isTagged('Generator')(x) || isTagged('AsyncGenerator')(x),
    isBigIntObject: takes(BigInt.prototype.valueOf),
    isBooleanObject: takes(Boolean.prototype.valueOf),
    isNumberObject: takes(Number.prototype.valueOf),
    isStringObject: takes(String.prototype.valueOf),
    isSymbolObject: takes(Symbol.prototype.valueOf),
    isDate: takes(Date.prototype.getTime),
    isDataView: takes(getter(DataView.prototype, 'byteLength')),
    isMap: takes(getter(Map.prototype, 'size')),
    isSet: takes(getter(Set.prototype, 'size')),
    isWeakMap: takes(WeakMap.prototype.has, {}),
    isWeakSet: takes(WeakSet.prototype.has, {}),
    isMapIterator: isTagged('Map Iterator'),
    isSetIterator: isTagged('Set Iterator'),
    isModuleNamespaceObject: (x) => typeof x === 'object' && x !== null && (isNamespace(x) || (isTagged('Module')(x) && Object.getPrototypeOf(x) === null)),
    isNativeError: (x) => typeof x === 'object' && x !== null && (hostError.isError ? hostError.isError(x) : x instanceof hostError || str.call(x) === '[object Error]'),
    isPromise: (x) => { if (typeof x !== 'object' || x === null) return false; if (x instanceof Promise) return !proxies.has(x); return isTagged('Promise')(x) && typeof x.then === 'function'; },
    isProxy: (x) => (typeof x === 'object' || typeof x === 'function') && x !== null && proxies.has(x),
    isRegExp: takes(getter(RegExp.prototype, 'flags')),
  };
  const source = getter(RegExp.prototype, 'source');
  types.isRegExp = (x) => { if (typeof x !== 'object' || x === null || x === RegExp.prototype) return false; try { source.call(x); return true; } catch { return false; } };
  types.isAnyArrayBuffer = (x) => types.isArrayBuffer(x) || types.isSharedArrayBuffer(x);
  types.isBoxedPrimitive = (x) => typeof x === 'object' && x !== null && (types.isNumberObject(x) || types.isStringObject(x) || types.isBooleanObject(x) || types.isBigIntObject(x) || types.isSymbolObject(x));
  return types;
}

/** A property that node reads through the engine's API and scripts do not see. */
export function privateSymbols(names, shown) {
  const out = { __proto__: null };
  for (const n of names) {
    const s = out[n] = Symbol(shown[n].slice(7, -1));
    Object.defineProperty(Object.prototype, s, { configurable: true, get: () => undefined, set(value) { Object.defineProperty(this, s, { value, writable: true, configurable: true, enumerable: false }); } });
  }
  return out;
}

const rawFrames = (_, f) => f;
/** The engine's frames of the stack here, `n` of them after the first `skip`. */
export const callSites = (skip, n) => {
  const was = [hostError.prepareStackTrace, hostError.stackTraceLimit];
  let frames;
  hostError.stackTraceLimit = n + skip + 1;
  hostError.prepareStackTrace = rawFrames;
  const o = {};
  try { hostError.captureStackTrace(o, callSites); frames = o.stack; } finally { [hostError.prepareStackTrace, hostError.stackTraceLimit] = was; }
  return Array.isArray(frames) ? frames.slice(skip) : [];
};
export function utilBinding({ facts, types, symbols, proxies, load }) {
  const HANDLE = { TCP: 0, TTY: 1, UDP: 2, FILE: 3, PIPE: 4, UNKNOWN: 5 };
  const S = Symbol.toStringTag;
  return {
    constants: facts.util, privateSymbols: symbols,
    shouldAbortOnUncaughtToggle: new Uint32Array([1]),
    isInsideNodeModules: (limit = 10) => { for (const f of callSites(2, limit)) { const file = f.getScriptNameOrSourceURL(); if (!file || /^(node:|internal\/)/.test(file)) continue; return /[/\\]node_modules[/\\]/.test(file); } return false; },
    defineLazyProperties(target, id, keys, enumerable = true) {
      for (const key of keys) {
        const set = (value) => Object.defineProperty(target, key, { __proto__: null, value, writable: true, configurable: true, enumerable });
        const get = { [key]() { const v = load(id)[key]; set(v); return v; } }[key];
        Object.defineProperty(target, key, { __proto__: null, configurable: true, enumerable, get, set: { [key](v) { set(v); } }[key] });
      }
    },
    getPromiseDetails: (p) => { const d = settled.get(p); return d ?? [facts.util.kPending]; },
    getProxyDetails: (x, full = true) => { const d = proxies.get(x); return d === undefined ? undefined : full ? [d.target, d.handler] : d.target; },
    getCallerLocation: () => { const f = callSites(3, 1)[0]; return f ? [f.getLineNumber(), f.getColumnNumber(), f.getScriptNameOrSourceURL()] : undefined; },
    previewEntries(x, isIterator) {
      let entries, keyed = false;
      try {
        if (types.isMapIterator(x) || types.isMap(x)) {
          // Iterators cannot be looked into without moving them, so look at what they would say next.
          entries = types.isMap(x) ? [...x].flat() : [];
          keyed = true;
        } else if (types.isSet(x)) entries = [...x]; else entries = [];
      } catch { entries = []; }
      return isIterator ? [entries, keyed] : entries;
    },
    getOwnNonIndexProperties(o, filter) {
      const all = filter === facts.util.ONLY_ENUMERABLE ? Object.keys(o) : Object.getOwnPropertyNames(o);
      const out = [];
      if (ArrayBuffer.isView(o) || Array.isArray(o)) { for (let i = all.length; i-- > 0;) { const c = all[i].charCodeAt(0); if (c >= 48 && c <= 57 && /^(0|[1-9]\d*)$/.test(all[i])) break; out.push(all[i]); } out.reverse(); } else out.push(...all.filter((k) => !/^(0|[1-9]\d*)$/.test(k)));
      for (const s of Object.getOwnPropertySymbols(o)) if (filter !== facts.util.ONLY_ENUMERABLE || Object.prototype.propertyIsEnumerable.call(o, s)) out.push(s);
      return out;
    },
    getConstructorName(o) {
      for (let p = o; p; p = Object.getPrototypeOf(p)) { const d = Object.getOwnPropertyDescriptor(p, 'constructor'); if (typeof d?.value === 'function' && d.value.name) return d.value.name; }
      return str.call(o).slice(8, -1);
    },
    getExternalValue: () => 0n,
    getCallSites: (n) => callSites(2, n).map((f) => ({ functionName: f.getFunctionName() ?? '', scriptId: '0', scriptName: f.getScriptNameOrSourceURL() ?? '', lineNumber: f.getLineNumber() ?? 0, columnNumber: f.getColumnNumber() ?? 0, column: f.getColumnNumber() ?? 0 })),
    sleep: (ms) => { dv.setBigInt64(DATA, BigInt(Math.floor(ms / 1000)), true); dv.setBigInt64(DATA + 8, BigInt((ms % 1000) * 1e6), true); sys(35, DATA, 0); },
    parseEnv: (text) => parseEnv(text),
    arrayBufferViewHasBuffer: () => true,
    guessHandleType: (fd) => {
      const r = sys(5, fd, DATA);
      if (r < 0) return HANDLE.UNKNOWN;
      switch (dv.getUint32(DATA + 24, true) & 0o170000) {
        case 0o100000: return HANDLE.FILE;
        case 0o020000: return sys(16, fd, 0x5401, BUF) === 0 ? HANDLE.TTY : HANDLE.FILE;
        case 0o010000: return HANDLE.PIPE;
        case 0o140000: {
          const opt = (o) => { dv.setUint32(BUF + 4, 4, true); return sys(55, fd, 1, o, BUF, BUF + 4) < 0 ? -1 : dv.getInt32(BUF, true); };
          const domain = opt(39), type = opt(3);
          return domain === 1 ? HANDLE.PIPE : type === 2 ? HANDLE.UDP : HANDLE.TCP;
        }
      }
      return HANDLE.UNKNOWN;
    },
    isArrayBuffer: types.isArrayBuffer, isArrayBufferView: (x) => ArrayBuffer.isView(x), isAsyncFunction: types.isAsyncFunction, isDataView: types.isDataView, isDate: types.isDate,
    isExternal: types.isExternal, isMap: types.isMap, isMapIterator: types.isMapIterator, isNativeError: types.isNativeError, isPromise: types.isPromise, isRegExp: types.isRegExp,
    isSet: types.isSet, isSetIterator: types.isSetIterator, isAnyArrayBuffer: types.isAnyArrayBuffer,
    isTypedArray: (x) => typedTag.call(x) !== undefined, isUint8Array: (x) => typedTag.call(x) === 'Uint8Array',
  };
}
/** What is known of promises' results: those that were rejected and reported. */
export const settled = new WeakMap();

export function parseEnv(text) {
  const out = {}, lines = text.replace(/\r\n?/g, '\n');
  const re = /^\s*(?:export\s+)?([^\s=#][^=\n]*?)\s*=[^\S\n]*(?:'([^']*)'|"((?:\\"|[^"])*)"|`([^`]*)`|([^\n#]*))?[^\n]*$/gm;
  for (const m of lines.matchAll(re)) out[m[1]] = m[2] ?? m[3]?.replace(/\\n/g, '\n') ?? m[4] ?? (m[5] ?? '').trim();
  return out;
}

export function errorsBinding({ facts, fatal }) {
  const e = fatal;
  return {
    setPrepareStackTraceCallback(fn) { e.prepare = fn; }, setGetSourceMapErrorSource(fn) { e.source = fn; }, setSourceMapsEnabled() {}, setMaybeCacheGeneratedSourceMap(fn) { e.cache = fn; },
    setEnhanceStackForFatalException(before, after) { e.before = before; e.after = after; },
    noSideEffectsToString: (x) => { try { return typeof x === 'object' && x !== null ? (x instanceof hostError ? `${x.name}: ${x.message}` : `#<${x.constructor?.name ?? 'Object'}>`) : String(x); } catch { return '[object]'; } },
    triggerUncaughtException(err, fromPromise) { e.trigger(err, fromPromise); },
    getErrorSourcePositions: () => ({}),
    exitCodes: facts.b_errors.exitCodes,
  };
}

export function asyncBindings({ facts }) {
  const { kInit } = facts.b_async_wrap.constants;
  const fields = new Uint32Array(9), ids = new Float64Array([1, 0, 1, -1]);
  fields[6] = 1; // kCheck
  env.asyncHookFields = fields; env.asyncIdFields = ids;
  const resources = [];
  const b = {
    setupHooks(h) { hooks.native = h; }, setCallbackTrampoline() {}, registerDestroyHook() {},
    async_hook_fields: fields, async_id_fields: ids, async_ids_stack: new Float64Array(32), execution_async_resources: resources,
    // These two are for stacks deeper than async_ids_stack.
    pushAsyncContext(id, trigger) {
      const n = fields[7];
      if (n * 2 >= b.async_ids_stack.length) { const s = new Float64Array(b.async_ids_stack.length * 3); s.set(b.async_ids_stack); b.async_ids_stack = s; }
      b.async_ids_stack[2 * n] = ids[0]; b.async_ids_stack[2 * n + 1] = ids[1];
      fields[7]++;
      ids[0] = id; ids[1] = trigger;
    },
    popAsyncContext(id) {
      if (!fields[7]) return false;
      const n = --fields[7];
      ids[0] = b.async_ids_stack[2 * n]; ids[1] = b.async_ids_stack[2 * n + 1];
      resources.length = Math.min(resources.length, n);
      return n > 0;
    },
    executionAsyncResource: (i) => resources[i],
    clearAsyncIdStack() { ids[0] = 0; ids[1] = 0; fields[7] = 0; resources.length = 0; },
    queueDestroyAsyncId: queueDestroy,
    setPromiseHooks(...h) { b.promiseHooks = h; }, getPromiseHooks: () => b.promiseHooks ?? [undefined, undefined, undefined, undefined],
    constants: facts.b_async_wrap.constants, Providers: facts.b_async_wrap.Providers,
  };
  hooks.providers = facts.b_async_wrap.Providers;
  void kInit;
  return { async_wrap: b, async_context_frame: { getContinuationPreservedEmbedderData: () => env.frame, setContinuationPreservedEmbedderData(f) { env.frame = f; } } };
}

export function loopBindings({ facts }) {
  const queue = browser.queueMicrotask;
  return {
    task_queue: {
      tickInfo: env.tickInfo, promiseRejectEvents: facts.b_task_queue.promiseRejectEvents,
      runMicrotasks: loop.runMicrotasks,
      enqueueMicrotask(fn) { queue(() => { try { fn(); } catch (e) { env.onFatal(e, false); } }); wake(); },
      setTickCallback(fn) { env.tickCallback = fn; }, setPromiseRejectCallback(fn) { env.onReject = fn; },
    },
    timers: {
      setupTimers(immediate, timers) { env.processImmediate = immediate; env.processTimers = timers; },
      getLibuvNow: loop.now, scheduleTimer: loop.scheduleTimer, toggleTimerRef: loop.toggleTimerRef, toggleImmediateRef(on) { if (!on) wake(); },
      immediateInfo: env.immediateInfo, timeoutInfo: env.timeoutInfo,
    },
  };
}

/** guest.env: a string for every value, and assignments that make them so. */
export function environment(list) {
  const vars = {};
  for (const e of list) { const i = e.indexOf('=', 1); if (i > 0 && !Object.hasOwn(vars, e.slice(0, i))) vars[e.slice(0, i)] = e.slice(i + 1); }
  return new Proxy(vars, {
    set(t, k, v) { if (typeof k === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string'); t[k] = `${v}`; if (k === 'TZ') env.onTimezone?.(t[k]); return true; },
    defineProperty(t, k, d) {
      if ('value' in d) {
        if (!d.configurable || !d.writable || !d.enumerable) throw Object.assign(new TypeError(`'${'process'}.env' only accepts a configurable, writable, and enumerable data descriptor`), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' });
        return Reflect.defineProperty(t, k, { ...d, value: `${d.value}` });
      }
      if (d.get || d.set) throw Object.assign(new TypeError(`'${'process'}.env' does not accept an accessor(getter/setter) descriptor`), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' });
      return Reflect.defineProperty(t, k, d);
    },
  });
}

/** Read a small file whole, or null. */
export function readSmall(path) {
  const n = sys(5001, putString(DATA, path) && DATA, BUF, 1 << 20);
  if (n >= 0) return getString(BUF, Math.min(n, 1 << 20));
  const fd = sys(257, -100, DATA, 0, 0);
  if (fd < 0) return null;
  let s = '';
  for (;;) { const r = sys(0, fd, BUF, 65536); if (r <= 0) break; s += getString(BUF, r); }
  sys(3, fd);
  return s;
}

export function processBindings({ facts, state, guest, fatal }) {
  const hr = new Uint32Array(3), hrBig = new BigInt64Array(hr.buffer, 0, 1);
  const origin = performance.timeOrigin, p = performance;
  const nanos = () => BigInt(Math.round((origin + p.now()) * 1000)) * 1000n;
  const usage = (a, i) => { sys(98, 0, DATA); a[i] = Number(dv.getBigInt64(DATA, true)) * 1e6 + Number(dv.getBigInt64(DATA + 8, true)); a[i + 1] = Number(dv.getBigInt64(DATA + 16, true)) * 1e6 + Number(dv.getBigInt64(DATA + 24, true)); };
  const ids = (nr) => () => sys(nr);
  const setId = (nr, name, what) => (id) => {
    let n = id;
    if (typeof id === 'string') {
      const line = readSmall(name === 'user' ? '/etc/passwd' : '/etc/group')?.split('\n').map((l) => l.split(':')).find((l) => l[0] === id);
      if (!line) return 1;
      n = +line[2];
    }
    const r = sys(nr, n);
    if (r < 0) throw uvError(r, what);
    return 0;
  };
  const process_methods = {
    hrtime() { const t = nanos(), s = t / 1000000000n; hr[0] = Number(s >> 32n); hr[1] = Number(s & 0xffffffffn); hr[2] = Number(t % 1000000000n); },
    hrtimeBigInt() { hrBig[0] = nanos(); }, hrtimeBuffer: hr,
    _debugProcess() {}, _debugEnd() {}, abort() { sys(62, state.pid, 6); process_methods.reallyExit(134); }, causeSegfault() { process_methods.reallyExit(139); },
    chdir(dir) { putString(DATA, dir); const r = sys(80, DATA); if (r < 0) { const e = uvError(r, 'chdir', undefined, state.cwd, dir); throw e; } state.cwd = null; },
    cwd() {
      if (state.cwd === null) { const r = sys(79, DATA, 4096); if (r < 0) throw uvError(r, 'uv_cwd'); state.cwd = getCString(DATA); }
      return state.cwd;
    },
    umask(m) { if (m === undefined) { const old = sys(95, 0); sys(95, old); return old; } return sys(95, m); },
    memoryUsage(a) { const m = performance.memory; a[0] = (m?.totalJSHeapSize ?? 5e7) + 3e7; a[1] = m?.totalJSHeapSize ?? 5e7; a[2] = m?.usedJSHeapSize ?? 3e7; a[3] = 1e6; a[4] = 1e4; },
    constrainedMemory: () => 0, availableMemory: () => 2 ** 31, rss: () => 8e7,
    cpuUsage(a) { usage(a, 0); a[0] ||= Math.round(p.now() * 1000); }, threadCpuUsage(a) { usage(a, 0); a[0] ||= Math.round(p.now() * 1000); },
    resourceUsage(a) { usage(a, 0); a[2] = 8e4; },
    _getActiveRequests: () => [], _getActiveHandles: () => [], getActiveResourcesInfo: () => [],
    _kill(pid, sig) { return sys(62, pid, sig); },
    _rawDebug(s) { writeAll(2, `${s}\n`); },
    dlopen(module, filename) { unsupported(`The native addon ${filename}`); },
    reallyExit(code) { sys(231, code | 0); for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); },
    execve(file, args, envp) { throw uvError(execve(file, args, envp), 'execve', undefined, file); },
    uptime: () => p.now() / 1000,
    patchProcessObject(proc) {
      const def = (k, value, writable = true) => Object.defineProperty(proc, k, { value, writable, enumerable: true, configurable: true });
      Object.defineProperty(proc, 'title', { get: () => state.title, set(v) { state.title = `${v}`; putString(DATA, state.title.slice(0, 15)); sys(157, 15, DATA); }, enumerable: true, configurable: true });
      def('argv', [...state.argv]); def('execArgv', [...state.execArgv]); def('versions', Object.freeze({ ...facts.versions }), false);
      def('pid', state.pid, false); Object.defineProperty(proc, 'ppid', { get: () => sys(110), enumerable: true, configurable: true });
      def('execPath', state.exe); def('debugPort', 9229);
      // Read by its C++ code from the process object, and by programs.
    },
    loadEnvFile(path) { const t = readSmall(path); if (t === null) throw uvError(-2, 'open', undefined, path); for (const [k, v] of Object.entries(parseEnv(t))) if (guest.env[k] === undefined) guest.env[k] = v; },
    setEmitWarningSync(fn) { fatal.warn = fn; },
  };
  const credentials = {
    safeGetenv: (k) => guest.env[k], getTempDir: () => guest.env.TMPDIR ?? '/tmp', implementsPosixCredentials: true,
    getuid: ids(102), geteuid: ids(107), getgid: ids(104), getegid: ids(108),
    getgroups() { const n = sys(115, 1024, DATA), out = []; for (let i = 0; i < n; i++) out.push(dv.getUint32(DATA + 4 * i, true)); return out; },
    initgroups: () => 0, setgroups: () => 0,
    setuid: setId(105, 'user', 'setuid'), seteuid: setId(105, 'user', 'seteuid'), setgid: setId(106, 'group', 'setgid'), setegid: setId(106, 'group', 'setegid'),
  };
  const uname = () => { sys(63, DATA); return [0, 1, 2, 3, 4].map((i) => getCString(DATA + 65 * i)); };
  const sysinfo = () => { sys(99, DATA); const unit = dv.getUint32(DATA + 104, true) || 1; return { uptime: Number(dv.getBigInt64(DATA, true)), loads: [1, 2, 3].map((i) => Number(dv.getBigUint64(DATA + 8 * i, true)) / 65536), total: Number(dv.getBigUint64(DATA + 32, true)) * unit, free: Number(dv.getBigUint64(DATA + 40, true)) * unit }; };
  const { cpus } = browser;
  const os = {
    getHostname: () => uname()[1], getOSInformation: () => { const [name, , release, version, machine] = uname(); return [name, version, release, machine]; },
    getLoadAvg(a) { a.set(sysinfo().loads); }, getUptime: () => sysinfo().uptime, getTotalMem: () => sysinfo().total, getFreeMem: () => sysinfo().free,
    getCPUs: () => Array.from({ length: cpus }, () => ['weblinux', 2000, 1e6, 0, 1e6, 1e7, 0]).flat(),
    getInterfaceAddresses: () => ['lo', '127.0.0.1', '255.0.0.0', 'IPv4', '00:00:00:00:00:00', true, -1],
    getHomeDirectory: () => guest.env.HOME ?? os.getUserInfo({}).homedir,
    getUserInfo() {
      const uid = sys(102), l = readSmall('/etc/passwd')?.split('\n').map((x) => x.split(':')).find((x) => +x[2] === uid);
      return { __proto__: null, uid, gid: sys(104), username: l?.[0] ?? 'root', homedir: l?.[5] ?? '/root', shell: l?.[6] ?? '/bin/sh' };
    },
    setPriority: () => 0, getPriority: () => 0, getAvailableParallelism: () => cpus, isBigEndian: false,
  };
  return { process_methods, credentials, os };
}

/** The system call: returns only if it failed. */
export function execve(file, args, envp) {
  let at = DATA + 4096;
  const list = (l) => {
    const ps = l.map((s) => { const was = at; at = putString(at, s); return was; }), table = at;
    ps.forEach((x, i) => dv.setBigUint64(table + 8 * i, BigInt(x), true));
    dv.setBigUint64(table + 8 * ps.length, 0n, true);
    at = table + 8 * ps.length + 8;
    return table;
  };
  putString(DATA, file);
  const a = list(args), e = list(envp);
  return sys(59, DATA, a, e);
}

/**
 * The program needs something this node lacks. The guest's own node, which is
 * translated and slow, lacks nothing: if the program has done nothing yet that
 * cannot be done twice, it starts over there. Otherwise this is an error.
 */
export function unsupported(what) {
  if (!committed) { sys(HOST_GUEST); execve(program.exe, program.argv, program.env); }
  throw Object.assign(new hostError(`${what} is not supported yet by this node. To run the guest's own: WEBLINUX_NODE=guest`), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
}
/** What this process was started with. */
export const program = { exe: '', argv: [], env: [] };

/** Write a string to a descriptor, all of it. */
export function writeAll(fd, s) {
  const b = enc.encode(s);
  for (let at = 0; at < b.length;) { const part = b.subarray(at, at + 65536); u8.set(part, BUF); const n = sys(1, fd, BUF, part.length); if (n < 0) return; at += n; }
}

// ---- command line options ----

/** node's options from a command line and NODE_OPTIONS, as its C++ parser finds them. */
export function parseOptions(facts, argv, nodeOptions) {
  const types = new Map(facts.info.options), aliases = new Map(facts.info.aliases), K = facts.types;
  const values = { __proto__: null, ...structuredCloneJson(facts.opts) };
  values['--expose-internals'] = false;
  values['--no-expose-internals'] = true;
  const errors = [];
  const set = (name, value) => { values[name] = value; if (typeof value === 'boolean') values[name.startsWith('--no-') ? `--${name.slice(5)}` : `--no-${name.slice(2)}`] = !value; };
  /** Take options off `args`; returns the ones that were. */
  const take = (args, inEnv) => {
    const seen = [];
    while (args.length && args[0].length > 1 && args[0].startsWith('-')) {
      let arg = args.shift();
      seen.push(arg);
      if (arg === '--') break;
      let value, eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
      const written = arg;
      if (eq > 0) { value = arg.slice(eq + 1); arg = arg.slice(0, eq); }
      arg = arg.startsWith('--') ? `--${arg.slice(2).replace(/_/g, '-')}` : arg;
      for (let i = 0; i < 8; i++) {
        const to = (value !== undefined && aliases.get(`${arg}=`)) || (value === undefined && args.length && !args[0].startsWith('-') && aliases.get(`${arg} <arg>`)) || aliases.get(arg);
        if (!to || to[0] === arg) break;
        arg = to[0];
        args.unshift(...to.slice(1));
      }
      let negated = false, info = types.get(arg);
      if (!info && arg.startsWith('--no-') && types.has(`--${arg.slice(5)}`)) { negated = true; arg = `--${arg.slice(5)}`; info = types.get(arg); }
      if (!info) { if (V8_OPTION.test(arg)) continue; errors.push(`bad option: ${written}`); continue; }
      if (inEnv && info.envVarSettings === facts.envSettings.kDisallowedInEnvvar) { errors.push(`${written} is not allowed in NODE_OPTIONS`); continue; }
      if (info.type === K.kBoolean) { if (value !== undefined) errors.push(`${written} is an invalid negation because it is not a boolean option`); set(arg, !negated); continue; }
      if (info.type === K.kNoOp || info.type === K.kV8Option) continue;
      if (value === undefined) {
        if (!args.length || (args[0].startsWith('-') && args[0] !== '-' && args[0].length > 1 && !(arg === '--eval'))) { if (arg === '--eval' && values['--print']) { values['--eval'] = undefined; continue; } errors.push(`${written} requires an argument`); continue; }
        value = args.shift();
        seen.push(value);
        if (value.startsWith('\\-')) value = value.slice(1);
      }
      if (info.type === K.kStringList) values[arg] = [...values[arg], value];
      else if (info.type === K.kInteger || info.type === K.kUInteger) values[arg] = parseInt(value, 10) || 0;
      else if (info.type === K.kHostPort) { const m = /^(?:(.*):)?(\d*)$/.exec(value); values[arg] = { host: m?.[1] || '127.0.0.1', port: +(m?.[2] || 9229) }; } else values[arg] = value;
      if (arg === '--eval') values['[has_eval_string]'] = true;
    }
    return seen;
  };
  if (nodeOptions) take(splitOptions(nodeOptions), true);
  const rest = argv.slice(1);
  const execArgv = take(rest, false);
  if (execArgv.at(-1) === '--') execArgv.pop();
  return { values, execArgv, rest, errors };
}
const V8_OPTION = /^--(?:no-)?(?:max|min|stack|trace|allow|expose|harmony|optimize|jit|jitless|gc|heap|initial|semi|abort|always|turbo|sparkplug|maglev|single|predictable|huge|interpreted|experimental-wasm|wasm|use|random|enable|disable|perf|log|es|js|lite|optimize|concurrent|parallel|stress|print|lazy|flush|v8|track|cache|incremental|compact)/;
const structuredCloneJson = (x) => JSON.parse(JSON.stringify(x));
const splitOptions = (s) => { const out = []; let cur = '', quoted = false, any = false; for (let i = 0; i < s.length; i++) { const c = s[i]; if (c === '\\' && quoted) cur += s[++i] ?? ''; else if (c === '"') { quoted = !quoted; any = true; } else if (c === ' ' && !quoted) { if (cur || any) out.push(cur); cur = ''; any = false; } else cur += c; } if (cur || any) out.push(cur); return out; };

// ---- the rest ----

/**
 * A binding from what is recorded of the real one's: its numbers and arrays as
 * they are, and functions and classes that say, when used, that they are missing.
 */
export function fromShape(name, shape) {
  const b = {};
  for (const [k, v] of Object.entries(shape)) {
    const array = typeof v === 'string' && /^((?:Big)?(?:Uint|Int|Float)\d+Array)\((\d+)\)/.exec(v);
    const no = () => unsupported(`${name}: ${k}`);
    b[k] = array ? new globalThis[array[1]](+array[2]) : typeof v !== 'string' || !v.startsWith('fn') ? v : v.startsWith('fn:') ? class { constructor() { no(); } } : no;
  }
  return b;
}

const FLUSH = 1, FATAL = 2, IGNORE_BOM = 4; // internal/encoding.js
/** Decoding of text in other encodings than UTF-8, by the browser's decoders. */
const converters = {
  getConverter: (name, flags) => { try { return { decoder: new TextDecoder(name, { fatal: !!(flags & FATAL), ignoreBOM: !!(flags & IGNORE_BOM) }) }; } catch { return undefined; } },
  decode({ decoder }, input, flags, encoding) {
    try { return decoder.decode(copyOf(input), { stream: !(flags & FLUSH) }); } catch { throw Object.assign(new TypeError(`The encoded data was not valid for encoding ${encoding}`), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' }); }
  },
};
const copyOf = (x) => (ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x)).slice();

export function smallBindings({ facts, state, guest, symbols, load, external }) {
  const nop = () => {};
  const P = facts.b_performance, W = facts.b_worker, V = facts.b_v8;
  const numbers = (b) => Object.fromEntries(Object.entries(b).filter(([, v]) => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'object' && v !== null) || (typeof v === 'string' && !/^(fn|Uint|Int|Float|Big|Symbol)/.test(v))));
  const origin = performance.timeOrigin;
  class Histogram {
    constructor() { this.values = []; }
    record(v) { this.values.push(Number(v)); } count() { return this.values.length; } countBigInt() { return BigInt(this.values.length); }
    exceeds() { return 0; } exceedsBigInt() { return 0n; } min() { return this.values.length ? Math.min(...this.values) : 9223372036854776000; } minBigInt() { return BigInt(this.min()); }
    max() { return this.values.length ? Math.max(...this.values) : 0; } maxBigInt() { return BigInt(this.max()); }
    mean() { return this.values.reduce((a, b) => a + b, 0) / this.values.length; } stddev() { const m = this.mean(); return Math.sqrt(this.values.reduce((a, b) => a + (b - m) ** 2, 0) / this.values.length); }
    percentile(q) { const s = [...this.values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q / 100 * s.length) - 1))] ?? 0; } percentileBigInt(q) { return BigInt(this.percentile(q)); }
    percentiles(m) { for (const q of [0, 50, 75, 90, 99, 100]) m.set(q, this.percentile(q)); } percentilesBigInt(m) { for (const q of [0, 50, 75, 90, 99, 100]) m.set(q, BigInt(this.percentile(q))); }
    reset() { this.values = []; } recordDelta() { const t = performance.now(); if (this.last) this.record((t - this.last) * 1e6); this.last = t; } add(o) { this.values.push(...o.values); }
    start() {} stop() {}
  }
  const milestones = new Float64Array(8).fill(-1);
  milestones[0] = origin * 1000; milestones[1] = 0; milestones[2] = 1e6; milestones[3] = 1e6; milestones[4] = 1e6;
  // hrtime counts from the epoch here, so node's own origin is where performance.now() is 0.
  milestones[1] = 0;
  const stream = () => ({});
  class BlobHandle {
    constructor(bytes) { this.bytes = bytes; }
    getReader() { let at = 0; const { bytes } = this; return { pull(cb) { if (at >= bytes.length) { cb(0, undefined, undefined); return; } const part = bytes.slice(at, at + 65536); at += part.length; cb(1, part.buffer, undefined); } }; }
    slice(a, b) { return new BlobHandle(this.bytes.slice(a, b)); }
  }
  const joined = (parts) => { const l = parts.map((x) => (x instanceof BlobHandle ? x.bytes : x instanceof ArrayBuffer || x instanceof SharedArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength))); const out = new Uint8Array(l.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of l) { out.set(x, at); at += x.length; } return out; };
  const objects = new Map();
  const heap = new Float64Array(14);
  return {
    config: facts.config, constants: Object.setPrototypeOf(facts.constants, null), symbols,
    uv: { ...facts.uvc, errname: uvName, getErrorMap: errorMap, getErrorMessage: (e) => errorMap().get(e)?.[1] ?? `Unknown system error ${e}` },
    options: { getCLIOptionsValues: () => state.options, getCLIOptionsInfo: () => ({ options: new Map(facts.info.options), aliases: new Map(facts.info.aliases) }), getEmbedderOptions: () => facts.embed, getEnvOptionsInputType: () => new Map(), envSettings: facts.envSettings, types: facts.types },
    trace_events: { getEnabledCategories: nop, setTraceCategoryStateUpdateHandler: nop, getCategoryEnabledBuffer: () => new Uint8Array(1), CategorySet: class { enable() {} disable() {} }, isTraceCategoryEnabled: () => false, trace: nop, available: false },
    performance: {
      ...numbers(P), Histogram, setupObservers: nop, installGarbageCollectionTracking: nop, removeGarbageCollectionTracking: nop, notify: nop, loopIdleTime: () => 0,
      createELDHistogram: () => new Histogram(), markBootstrapComplete() { milestones[7] = performance.now() * 1e6; }, uvMetricsInfo: () => [0, 0, 0], now: () => performance.now(),
      observerCounts: new Uint32Array(5), milestones, constants: P.constants,
    },
    worker: { ...numbers(W), Worker: class { constructor() { unsupported('worker_threads'); } }, getEnvMessagePort: nop, threadId: 0, threadName: '', isMainThread: true, isInternalThread: false, ownsProcessState: true, resourceLimits: new Float64Array(4) },
    blob: {
      createBlob: (parts) => new BlobHandle(joined(parts)), concat: (parts) => joined(parts).buffer, createBlobFromFilePath: nop,
      storeDataObject(id, handle, size, type) { objects.set(id, [handle, size, type]); }, getDataObject: (id) => objects.get(id), revokeObjectURL(u) { objects.delete(String(u).split(':').pop()); },
    },
    inspector: { ...numbers(facts.b_inspector), consoleCall(inspector, node, ...args) { return Reflect.apply(node, this, args); }, setConsoleExtensionInstaller: nop, console: {}, isEnabled: () => false, url: nop, registerAsyncHook: nop, emitProtocolEvent: nop, setupNetworkTracking: nop, open: nop, waitForDebugger: () => false, callAndPauseOnStart: (fn, t, ...a) => fn.apply(t, a), Connection: class {}, MainThreadConnection: class {} },
    mksnapshot: { ...numbers(facts.b_mksnapshot), setSerializeCallback: nop, setDeserializeCallback: nop, setDeserializeMainFunction: nop, isBuildingSnapshotBuffer: new Uint8Array(1), runEmbedderPreload: nop, compileSerializeMain: nop },
    permission: { has: () => true }, sea: { isSea: () => false, isExperimentalSeaWarningNeeded: () => false, getAsset: nop },
    report: Object.fromEntries(Object.keys(facts.b_report).map((k) => [k, k.startsWith('get') ? () => (k === 'getSignal' ? 'SIGUSR2' : k === 'getReport' ? '{}' : '') : k.startsWith('should') ? () => false : nop])),
    v8: {
      ...numbers(V), heapStatisticsBuffer: heap, heapCodeStatisticsBuffer: new Float64Array(4), heapSpaceStatisticsBuffer: new Float64Array(4), cachedDataVersionTag: () => 1165837636, setHeapSnapshotNearHeapLimit: nop,
      updateHeapStatisticsBuffer() { const b = heap, m = performance.memory; b[0] = b[2] = m?.totalJSHeapSize ?? 5e7; b[4] = m?.usedJSHeapSize ?? 3e7; b[5] = b[3] = m?.jsHeapSizeLimit ?? 4e9; },
      updateHeapCodeStatisticsBuffer: nop, updateHeapSpaceStatisticsBuffer: nop, getCppHeapStatistics: () => ({}), setFlagsFromString: nop,
      isStringOneByteRepresentation: (s) => !/[^\0-\xff]/.test(s), GCProfiler: class { start() {} stop() {} }, startupSnapshot: {},
    },
    heap_utils: { buildEmbedderGraph: () => [], triggerHeapSnapshot: nop, createHeapSnapshotStream: stream },
    wasm_web_api: { setImplementation: nop },
    builtins: null,
    block_list: blockList(facts),
    messaging: messaging({ symbols, load }),
    icu: { icuErrName: () => 'U_ILLEGAL_ARGUMENT_ERROR', transcode: (src, from, to) => { const B = load('buffer').Buffer; return B.from(B.from(src.buffer, src.byteOffset, src.byteLength).toString(from), to); }, getStringWidth: width, hasConverter: (n) => { try { return !!new TextDecoder(n); } catch { return false; } }, ...converters },
    profiler: { setCoverageDirectory: nop, setSourceMapCacheGetter: nop, takeCoverage: nop, stopCoverage: nop },
    internal_only_v8: { queryObjects: () => [] }, watchdog: {}, stream_pipe: {}, webstorage: {}, quic: {}, wasi: { WASI: class { constructor() { unsupported('WASI'); } } }, sqlite: {},
    http2: null,
  };
}

/** Columns a string takes: two for wide characters, none for marks and controls. */
function width(s, ambiguousFull, expandEmoji) {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 32 || (c >= 0x7f && c < 0xa0) || /\p{Mn}|\p{Me}|\p{Cf}/u.test(ch)) continue;
    n += (c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x20000 && c <= 0x3fffd))) || /\p{Emoji_Presentation}/u.test(ch) ? 2 : 1;
  }
  void ambiguousFull; void expandEmoji;
  return n;
}

function blockList(facts) {
  const v4 = (a) => a.split('.').reduce((n, x) => n * 256n + BigInt(x), 0n);
  const num = (a, family) => {
    if (family === 2) return v4(a);
    let [head, tail] = a.split('%')[0].split('::');
    const words = (s) => (s ? s.split(':').flatMap((w) => (w.includes('.') ? [(v4(w) >> 16n).toString(16), (v4(w) & 0xffffn).toString(16)] : [w])) : []);
    head = words(head); tail = tail === undefined ? [] : words(tail);
    return [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail].reduce((n, w) => n * 65536n + BigInt(`0x${w}`), 0n);
  };
  class SocketAddress {
    constructor(address, port, family, flowlabel) { this.a = address; this.p = port; this.f = family; this.l = flowlabel; this.n = num(address, family); }
    detail(o) { o.address = this.a; o.port = this.p; o.family = this.f; o.flowlabel = this.l; return o; }
    legacyDetail() { return this.detail({}); } flowlabel() { return this.l; }
  }
  const as = (x) => (x.f === 10 && x.n >> 32n === 0xffffn ? { f: 2, n: x.n & 0xffffffffn } : x);
  class BlockList {
    constructor() { this.rules = []; }
    addAddress(x) { this.rules.unshift({ test: (y) => y.f === x.f && y.n === x.n, text: `Address: ${x.f === 2 ? 'IPv4' : 'IPv6'} ${x.a}` }); }
    addRange(x, y) { if (x.n > y.n) return false; this.rules.unshift({ test: (z) => z.f === x.f && z.n >= x.n && z.n <= y.n, text: `Range: ${x.f === 2 ? 'IPv4' : 'IPv6'} ${x.a}-${y.a}` }); return true; }
    addSubnet(x, prefix) { const s = BigInt((x.f === 2 ? 32 : 128) - prefix); this.rules.unshift({ test: (y) => y.f === x.f && y.n >> s === x.n >> s, text: `Subnet: ${x.f === 2 ? 'IPv4' : 'IPv6'} ${x.a}/${prefix}` }); }
    check(x) { return this.rules.some((r) => r.test(x) || r.test(as(x))); }
    getRules() { return this.rules.map((r) => r.text); }
  }
  return { BlockList, SocketAddress, AF_INET: facts.b_block_list.AF_INET, AF_INET6: facts.b_block_list.AF_INET6 };
}

function messaging({ symbols, load }) {
  let create = null;
  const box = (x, transfer) => { // objects of node's own classes say how to be cloned
    const clone = symbols.messaging_clone_symbol, xfer = symbols.messaging_transfer_symbol;
    if (typeof x === 'object' && x !== null && (typeof x[clone] === 'function' || (transfer?.includes(x) && typeof x[xfer] === 'function'))) {
      const { data, deserializeInfo } = transfer?.includes(x) && x[xfer] ? x[xfer]() : x[clone]();
      const o = create(deserializeInfo);
      o[symbols.messaging_deserialize_symbol](data);
      return { own: o };
    }
    return null;
  };
  const cloneOf = (x, transfer) => {
    const b = box(x, transfer);
    if (b) return b.own;
    try { return hostStructuredClone(x, transfer?.length ? { transfer } : undefined); } catch (e) {
      const { DOMException } = load('internal/util').lazyDOMExceptionClass ? { DOMException: load('internal/util').lazyDOMExceptionClass() } : {};
      throw DOMException ? new DOMException(e.message.replace(/^.*?: /, ''), 'DataCloneError') : e;
    }
  };
  class MessagePort extends HandleWrap {
    static provider = 'MESSAGEPORT';
    constructor() { if (!making) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_CONSTRUCT_CALL_INVALID' }); super(); this.q = []; Object.defineProperty(this, 'q', { enumerable: false }); Object.defineProperty(this, 'other', { value: null, writable: true, enumerable: false }); Object.defineProperty(this, 'started', { value: false, writable: true, enumerable: false }); this[symbols.oninit]?.(); }
    postMessage(data, transfer) {
      const list = Array.isArray(transfer) ? transfer : transfer?.transfer;
      const m = cloneOf(data, list?.filter((x) => !(x instanceof MessagePort)));
      const o = this.other;
      if (!o) return;
      o.q.push({ m, ports: list?.filter((x) => x instanceof MessagePort) ?? [] });
      o.deliver();
    }
    deliver() { if (this.started && this.q.length && !this.due) { this.due = true; ref(); complete(() => { unref(); this.due = false; const e = this.started && this.q.shift(); if (e) this.emit(emitMessage(), e.m, e.ports, 'message'); this.deliver(); }); } }
    start() { this.started = true; this.setActive(true); this.deliver(); }
    drain() { while (this.q.length) { const e = this.q.shift(); this.emit(emitMessage(), e.m, e.ports, 'message'); } }
    onClose() { const o = this.other; this.other = null; if (o) { o.other = null; ref(); complete(() => { unref(); o.close(); }); } }
  }
  let making = false;
  const make = () => { making = true; try { return new MessagePort(); } finally { making = false; } };
  class MessageChannel { constructor() { this.port1 = make(); this.port2 = make(); this.port1.other = this.port2; this.port2.other = this.port1; } }
  const emitMessage = () => perContext.messageport.emitMessage;
  return {
    MessageChannel, MessagePort, setDeserializerCreateObjectFunction(fn) { create = fn; },
    stopMessagePort(p) { p.started = false; p.setActive(false); }, drainMessagePort(p) { p?.drain?.(); },
    receiveMessageOnPort: (p) => (p?.q?.length ? p.q.shift().m : symbols.no_message_symbol),
    moveMessagePortToContext: (p) => p, broadcastChannel: () => make(), checkMessagePort: (p) => p instanceof MessagePort,
    structuredClone: (x, o) => cloneOf(x, o?.transfer),
    exposeLazyDOMExceptionProperty(target) { Object.defineProperty(target, 'DOMException', { configurable: true, enumerable: false, writable: true, value: perContext.domexception.DOMException }); },
    get DOMException() { return perContext.domexception.DOMException; },
  };
}
/** What node's per-context scripts export. */
export const perContext = { messageport: {}, domexception: {} };
export { inContext, AsyncWrap, toBuffer, dec };
