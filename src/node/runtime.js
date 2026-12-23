// A node process, in its worker: loads node's own library, gives it the
// bindings its C++ would (the other files here), and runs a program with it.

import { setTimeout as hostTimeout } from './browser.js';
import * as S from './sys.js';
import { sys } from './sys.js';
import * as loop from './loop.js';
import { env } from './loop.js';
import { setErrorMap } from './errors.js';
import { hooks } from './wrap.js';
import * as core from './core.js';
import { fsBinding } from './fs.js';
import { bufferBindings } from './buffer.js';
import { urlBinding } from './url.js';
import { HOST_THREAD_EXIT } from './channel.js';
import { threadBindings } from './threads.js';
import { describeNamespaces, moduleBindings } from './modules.js';
import { streamBindings } from './streams.js';
import { httpParserBinding } from './http.js';
import { zlibBinding } from './zlib.js';
import { cryptoBinding } from './crypto.js';

const host = self;
const post = self.postMessage.bind(self), importScript = self.importScripts.bind(self), on = self.addEventListener.bind(self);
const log = (text) => post({ type: 'log', text });
const hostConsole = self.console;

/** What the program asked for; filled in when it starts. */
const state = { argv: ['node'], execArgv: [], options: null, title: 'node', exe: '/usr/local/bin/node', pid: 0, cwd: null };
let node = null, streams = null, threads = null, ready = null;

export function receive(m) {
  switch (m.type) {
    case 'prepare': S.attach(m.memory, m.doorbell); ready = prepare(m); break;
    case 'start': ready.then(() => start(m)).catch((e) => { log(`node: ${e?.stack ?? e}`); core.writeAll(2, `node: ${e?.stack ?? e}\n`); sys(231, 70); }); break;
    case 'signal': streams?.onSignal(m.signal); loop.wake(); break;
    case 'events': loop.onEvents(); break;
    case 'addon': state.addons?.onEvents(); loop.wake(); break;
    default: threads?.onHost(m);
  }
}

/** Load node's library, and run what of it does not depend on the program. */
async function prepare({ lib, thread }) {
  state.thread = thread ?? null;
  importScript(`${lib}lib.js`);
  const { modules, lazy, facts } = self.nodeLib;
  delete self.nodeLib;
  facts.encodingNames = facts.b_string_decoder.encodings;
  setErrorMap(facts.uv);
  env.onTimezone = () => {};

  const proxies = proxiesKnown(), external = new WeakSet();
  const symbols = { __proto__: null }, privateSymbols = core.privateSymbols(facts.priv, facts.b_util.privateSymbols);
  for (const s of facts.sym) symbols[s] = Symbol(s);
  settleWebAssembly();
  describeNamespaces();
  functionImports(() => mods);
  hideBrowser();

  // process, before node's library fills it in.
  const processPrototype = Object.create(Object.prototype, { constructor: { value: function process() {}, writable: true, configurable: true, enumerable: false } }); // eslint-disable-line
  const guest = Object.create(processPrototype);
  const exitInfo = new Int32Array(3);
  Object.assign(guest, { version: `v${facts.versions.node}`, versions: facts.versions, arch: 'x64', platform: 'linux', release: facts.release });
  guest[privateSymbols.exit_info_private_symbol] = exitInfo;

  const primordials = {};
  const compiled = (id) => { if (!modules[id] && lazy[id]) { importLazy(`${lib}${lazy[id]}`, modules); } return modules[id]; };
  for (const id of ['primordials', 'domexception', 'messageport']) modules[`internal/per_context/${id}`](core.perContext[id] ?? {}, primordials, privateSymbols, symbols);

  let internals = null;
  const load = (id) => internals.load(id);
  const fatal = { trigger: (e, fromPromise) => onFatal(e, fromPromise) };
  const buffers = bufferBindings({ facts });
  const files = fsBinding({ Buffer: () => load('buffer').Buffer, facts });
  symbols.fs_use_promises_symbol = files.fs.kUsePromises;
  const mods = moduleBindings({ facts, load, symbols: { ...symbols, ...privateSymbols } });
  const types = core.typeBindings({ isNamespace: mods.isNamespace, proxies, external });
  const asyncs = core.asyncBindings({ facts });
  hooks.onclose = symbols.handle_onclose;
  streams = streamBindings({ facts });
  threads = threadBindings({
    facts, symbols, load, post, thread, env: () => Object.entries(guest.env).map(([k, v]) => `${k}=${v}`),
    options: { parse: (args) => core.parseOptions(facts, ['node', ...args], ''), execArgv: () => state.execArgv },
  });
  const small = core.smallBindings({ facts, state, guest, symbols, load, external });
  const ids = facts.natives.filter((id) => modules[id] || lazy[id]);
  const bindings = {
    __proto__: null,
    ...small, messaging: threads.messaging, worker: threads.worker, serdes: threads.serdes, ...asyncs, ...core.loopBindings({ facts }), ...core.processBindings({ facts, state, guest, fatal, load }),
    ...streams, ...buffers, url: urlBinding(),
    fs: files.fs, fs_dir: files.fs_dir, fs_event_wrap: files.fs_event_wrap,
    modules: { ...files.modules }, contextify: mods.contextify, module_wrap: mods.module_wrap,
    types, util: core.utilBinding({ facts, types, symbols: privateSymbols, proxies, load }), errors: core.errorsBinding({ facts, fatal }),
    http_parser: httpParserBinding({ facts }),
    builtins: { builtinIds: ids, config: facts.builtinsConfig, natives: {}, builtinCategories: { canBeRequired: ids, cannotBeRequired: [] }, hasCachedBuiltins: () => true, setInternalLoaders(binding, req) { internals = { load: req, internalBinding: binding }; }, compileFunction: compiled },
  };
  // What is rarely used is made when it is.
  const lazily = { zlib: () => zlibBinding({ facts }), crypto: () => cryptoBinding({ facts }), http2: () => Object.assign(core.fromShape('http2', facts.b_http2), { refreshDefaultSettings() {}, setCallbackFunctions() {} }) };
  const getInternalBinding = (name) => {
    if (lazily[name]) { bindings[name] = lazily[name](); delete lazily[name]; }
    const b = bindings[name];
    if (!b) throw new Error(`No such binding: ${name}`);
    return b;
  };
  const optionsBefore = core.parseOptions(facts, ['node'], '');
  state.options = optionsBefore.values;
  guest.env = {};
  guest.argv = ['node']; guest.execArgv = [];

  modules['internal/bootstrap/realm'](guest, () => { throw new Error('No such binding'); }, getInternalBinding, primordials);
  const run = (id) => compiled(id)(guest, internals.load, internals.internalBinding, primordials);
  run('internal/bootstrap/node');
  run('internal/bootstrap/web/exposed-wildcard');
  run('internal/bootstrap/web/exposed-window-or-worker');
  run(`internal/bootstrap/switches/${thread ? 'is_not_main_thread' : 'is_main_thread'}`);
  run(`internal/bootstrap/switches/${thread ? 'does_not_own_process_state' : 'does_own_process_state'}`);
  callSites();
  hooks.module = internals.load('internal/async_hooks');
  const { Buffer } = internals.load('buffer');
  streams.setBuffer((u) => Buffer['from'](u.buffer, u.byteOffset, u.byteLength));
  node = { guest, exitInfo, run, load: internals.load, facts, fatal };
  // Modules most programs use, so that they are there when one starts.
  for (const id of ['internal/modules/run_main', 'net', 'stream', 'child_process', 'internal/fs/streams']) internals.load(id);

  env.process = guest;
  env.onFatal = onFatal;
  env.onEmpty = onEmpty;
  on('unhandledrejection', (e) => { e.preventDefault(); core.settled.set(e.promise, [2, e.reason]); reject(0, e.promise, e.reason); });
  on('rejectionhandled', (e) => { reject(1, e.promise); });
}
const reject = (type, promise, reason) => { try { env.onReject?.(type, promise, reason); } catch (e) { onFatal(e, false); } loop.wake(); };

/** Scripts loaded late find `self` gone, so they are given somewhere to put what they define. */
function importLazy(url, modules) { host.nodeLib = { modules }; Object.defineProperty(globalThis, 'self', { value: host, configurable: true }); try { importScript(url); } finally { delete globalThis.self; delete host.nodeLib; } }

// ---- the program ----

function start({ argv, env: vars, exe, pid, cwd, execArgv }) {
  const { guest, facts, run } = node;
  Object.assign(state, { exe, pid, cwd });
  Object.assign(core.program, { exe, argv, env: vars });
  guest.env = core.environment(vars);
  const o = core.parseOptions(facts, argv, guest.env.NODE_OPTIONS);
  Object.assign(state, { options: o.values, execArgv: o.execArgv, argv: [argv[0], ...o.rest], title: argv[0] });
  if (state.thread) {
    S.commit(); // a program with threads cannot start over
    state.options = core.parseOptions(facts, [argv[0], ...execArgv], guest.env.NODE_OPTIONS).values;
    state.execArgv = execArgv;
    loop.start(() => run('internal/main/worker_thread'));
    return;
  }
  if (o.errors.length) { for (const e of o.errors) core.writeAll(2, `${argv[0]}: ${e}\n`); sys(231, 9); }
  const v = o.values;
  if (v['--version']) { core.writeAll(1, `${guest.version}\n`); sys(231, 0); }
  loop.start(() => {
    // As node::LoadEnvironment chooses.
    const first = o.rest[0];
    if (first === 'inspect') return run('internal/main/inspect');
    if (v['--help']) return run('internal/main/print_help');
    if (v['--check'] && first !== undefined) return run('internal/main/check_syntax');
    if (v['--test']) return run('internal/main/test_runner');
    if (v['--watch'] && first !== undefined) return run('internal/main/watch_mode');
    if (v['[has_eval_string]'] && !v['--interactive']) return run('internal/main/eval_string');
    if (first !== undefined && first !== '-') return run('internal/main/run_main_module');
    if (v['--interactive'] || S.sys(16, 0, 0x5401, S.DATA) === 0) return run('internal/main/repl');
    return run('internal/main/eval_stdin');
  });
}

const exit = (code) => { if (state.thread) sys(HOST_THREAD_EXIT, code | 0); streams.restoreTerminal(); sys(231, code & 255); for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };

/** Nothing is left to do: tell the program, which may find more, and leave. */
let last = false;
function onEmpty(alive) {
  // A rejection nobody handled is reported in a task after this one.
  if (!last) { last = true; hostTimeout(() => { loop.wake(); }, 0); return; }
  last = false;
  const { guest, exitInfo } = node;
  if (!node.idle) { node.idle = true; loop.enter(() => guest.emit('beforeExit', exitInfo[2] ? exitInfo[1] : 0)); if (alive()) { node.idle = false; } loop.wake(); return; }
  node.idle = false;
  if (alive()) return;
  leave();
}
function leave() {
  const { guest, exitInfo } = node;
  let code = exitInfo[2] ? exitInfo[1] : 0;
  if (!guest._exiting) {
    guest._exiting = true;
    loop.enter(() => guest.emit('exit', code));
    code = exitInfo[2] ? exitInfo[1] : code;
  }
  exit(code);
}

let failing = false;
function onFatal(e, fromPromise) {
  const { guest, exitInfo } = node ?? {};
  if (!node || failing) { core.writeAll(2, `${e?.stack ?? e}\n`); exit(7); }
  failing = true;
  let handled = false;
  const shown = describe(e);
  try { handled = guest._fatalException(e, fromPromise) !== false; } catch (again) { core.writeAll(2, `${describe(again)}\n\nNode.js ${guest.version}\n`); exit(7); }
  failing = false;
  if (handled) return;
  core.writeAll(2, `${shown}\n\nNode.js ${guest.version}\n`);
  exit(exitInfo[2] && exitInfo[1] ? exitInfo[1] : 1);
}

/** An uncaught error as node prints it: where, the line, and the stack. */
function describe(e) {
  const { fatal } = node;
  const isError = typeof e === 'object' && e !== null && (e instanceof Error || Object.prototype.toString.call(e) === '[object Error]');
  let text;
  try {
    if (isError) { fatal.before?.(e); text = fatal.after?.(e) ?? e.stack; } else text = `Uncaught:\n${node.load('internal/util/inspect').inspect(e)}`;
  } catch { text = String(e?.stack ?? e); }
  if (typeof text !== 'string') text = String(e?.stack ?? e);
  let where = '';
  const m = isError && typeof e.stack === 'string' && !e.stack.startsWith('/') && /\n {4}at (?:.*\()?(?:file:\/\/)?(\/[^\n]*?):(\d+):(\d+)\)?/.exec(e.stack);
  if (m) {
    const line = core.readSmall(decodeURI(m[1]))?.split('\n')[m[2] - 1];
    if (line !== undefined && line.length < 500) where = `${m[1]}:${m[2]}\n${line}\n${' '.repeat(Math.max(0, m[3] - 1))}^\n\n`;
  } else if (!isError) where = '';
  else if (!m && /\n {4}at .*node:internal/.test(e.stack ?? '')) { const n = /\n {4}at (?:.*\()?(node:[^\n]*?:\d+)/.exec(e.stack); if (n) where = `${n[1]}\n      throw err;\n      ^\n\n`; }
  return where + text;
}

// ---- the engine, as node expects it ----

/** Remember what proxies are made of, for util.inspect. Only those of programs. */
function proxiesKnown() {
  const known = new WeakMap(), HostProxy = Proxy;
  function make(target, handler) { const p = new HostProxy(target, handler); known.set(p, { target, handler }); return p; }
  const P = function Proxy(target, handler) { if (!new.target) throw new TypeError('Constructor Proxy requires \'new\''); return make(target, handler); }; // eslint-disable-line
  Object.defineProperty(P, 'length', { value: 2 });
  P.revocable = (target, handler) => { const r = HostProxy.revocable(target, handler); known.set(r.proxy, { target, handler }); return r; };
  P.prototype = undefined;
  Object.defineProperty(globalThis, 'Proxy', { value: P, writable: true, configurable: true, enumerable: false });
  return known;
}

/** WebAssembly's promises are the browser's: hold the loop open for them. */
function settleWebAssembly() {
  const W = WebAssembly;
  for (const k of ['compile', 'instantiate']) {
    const f = W[k];
    Object.defineProperty(W, k, { configurable: true, writable: true, enumerable: true, value: { [k](...a) { loop.ref(); const p = f.apply(W, a); const done = () => { loop.unref(); loop.wake(); }; p.then(done, done); return p; } }[k] });
  }
  for (const k of ['compileStreaming', 'instantiateStreaming']) delete W[k];
}

/**
 * Scripts here are eval's, named by a comment, and the engine's stack frames do
 * not say that name as their file's. So a program's own prepareStackTrace is
 * given frames that do. Called once node's library has set its own.
 */
function callSites() {
  const standard = Error.prepareStackTrace;
  Error.prepareStackTrace = (_, f) => f;
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(new Error().stack[0])).filter((k) => k !== 'constructor');
  class CallSite { #of; constructor(of) { this.#of = of; } static call(site, k) { return site.#of[k](); } }
  for (const k of names) Object.defineProperty(CallSite.prototype, k, { configurable: true, value: { [k]() { return CallSite.call(this, k); } }[k] });
  const named = (site) => CallSite.call(site, 'getScriptNameOrSourceURL');
  Object.defineProperties(CallSite.prototype, {
    getFileName: { value() { return named(this) ?? undefined; } },
    isEval: { value() { return !named(this) && CallSite.call(this, 'isEval'); } },
    getEvalOrigin: { value() { return named(this) ? undefined : CallSite.call(this, 'getEvalOrigin'); } },
  });
  // What is read back is what was set, wrapped; setting that again unwraps it.
  const wrapped = new WeakMap();
  const wrap = (fn) => { if (typeof fn !== 'function' || fn === standard || wrapped.has(fn)) return fn; const w = (e, frames) => fn.call(Error, e, frames.map((f) => new CallSite(f))); wrapped.set(w, fn); return w; };
  let current = standard;
  Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, enumerable: false, get: () => current, set(fn) { current = wrap(fn); } });
}

/** `new Function` with an import() in it: the browser's would take it. */
function functionImports(mods) {
  const HostFunction = Function;
  const F = function Function(...args) { // eslint-disable-line
    const body = args.length ? `${args[args.length - 1]}` : '';
    if (/\bimport\s*\(/.test(body)) {
      // It imports as the script that made it would.
      const from = core.callSites(1, 1)[0]?.getScriptNameOrSourceURL();
      return mods().functionWithImport(args.slice(0, -1).map(String), body, from?.startsWith('/') || from?.startsWith('file:') ? from : undefined);
    }
    return Reflect.construct(HostFunction, args, new.target && new.target !== F ? new.target : HostFunction);
  };
  F.prototype = HostFunction.prototype;
  Object.defineProperty(F, 'length', { value: 1 });
  Object.defineProperty(HostFunction.prototype, 'constructor', { value: F, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(globalThis, 'Function', { value: F, writable: true, configurable: true, enumerable: false });
}

/** Take away what only browsers have: programs look for it to tell where they are. */
function hideBrowser() {
  const keep = new Set(['Object', 'Function', 'Array', 'Number', 'parseFloat', 'parseInt', 'Infinity', 'NaN', 'undefined', 'Boolean', 'String', 'Symbol', 'Date', 'Promise', 'RegExp', 'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'SuppressedError', 'DisposableStack', 'AsyncDisposableStack', 'globalThis', 'JSON', 'Math', 'Intl', 'ArrayBuffer', 'Atomics', 'Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Float16Array', 'Float32Array', 'Float64Array', 'Uint8ClampedArray', 'BigUint64Array', 'BigInt64Array', 'DataView', 'Map', 'BigInt', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Proxy', 'Reflect', 'FinalizationRegistry', 'Iterator', 'SharedArrayBuffer', 'Temporal', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape', 'eval', 'isFinite', 'isNaN', 'console', 'WebAssembly']);
  for (let o = globalThis; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Reflect.ownKeys(o)) if (k !== 'constructor' && !(o === globalThis && keep.has(k))) { try { delete o[k]; } catch { /* stays */ } }
  // node's console extends the engine's.
  const c = {};
  for (const k of Object.keys(hostConsole)) c[k] = () => {};
  Object.defineProperty(globalThis, 'console', { value: c, writable: true, configurable: true, enumerable: false });
}

