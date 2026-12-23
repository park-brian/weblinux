// node's `contextify` and `module_wrap` bindings: running scripts, and ES
// modules as functions (transform.js).

import { transformModule, transformScript } from './transform.js';

const globalEval = self.eval;
const URL_COMMENT = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/;
const named = (source, filename) => `${source}\n//# sourceURL=${String(filename).replace(/[\r\n]/g, ' ')}`;

const namespaces = new WeakSet();

/**
 * A module namespace's exports are getters here. Whoever asks what they are is
 * told what they would be: called before node's library takes its copies of
 * these functions.
 */
export function describeNamespaces() {
  const plain = (o, k, d) => (d?.get && namespaces.has(o) ? { value: d.get(), writable: true, enumerable: d.enumerable, configurable: false } : d);
  const { getOwnPropertyDescriptor, getOwnPropertyDescriptors } = Object;
  const patch = (on, name, value) => Object.defineProperty(on, name, { value, writable: true, configurable: true, enumerable: false });
  patch(Object, 'getOwnPropertyDescriptor', { getOwnPropertyDescriptor: (o, k) => plain(o, k, getOwnPropertyDescriptor(o, k)) }.getOwnPropertyDescriptor);
  patch(Reflect, 'getOwnPropertyDescriptor', { getOwnPropertyDescriptor: (o, k) => { if (typeof o !== 'object' && typeof o !== 'function') throw new TypeError('Reflect.getOwnPropertyDescriptor called on non-object'); return plain(o, k, getOwnPropertyDescriptor(o, k)); } }.getOwnPropertyDescriptor);
  patch(Object, 'getOwnPropertyDescriptors', { getOwnPropertyDescriptors: (o) => { const all = getOwnPropertyDescriptors(o); if (namespaces.has(o)) for (const k of Reflect.ownKeys(all)) all[k] = plain(o, k, all[k]); return all; } }.getOwnPropertyDescriptors);
}

export function moduleBindings({ facts, load, symbols }) {
  let acornModule;
  const emptyBuffer = () => { const { Buffer } = load('buffer'); return Buffer['alloc'](0); };
  const acorn = () => (acornModule ??= load('internal/deps/acorn/acorn/dist/acorn'));
  let importDynamically, initImportMeta;
  const importer = (symbol, referrer) => (specifier, options) => {
    let s;
    try { s = `${specifier}`; } catch (e) { return Promise.reject(e); }
    return Promise.resolve(importDynamically(symbol, s, Object.assign({ __proto__: null }, options?.with), referrer)).then((r) => (r instanceof ModuleWrap ? r.getNamespace() : r));
  };
  const USES_IMPORT = /\bimport\s*(?:\(|\/\*)/;

  /** The text of a script, with import() made to work; `needs` says whether it takes $wl_import. */
  const prepare = (source) => {
    if (source.startsWith('#!')) source = `//${source.slice(2)}`;
    if (!USES_IMPORT.test(source)) return { source, needs: false };
    const out = transformScript(acorn, source);
    return { source: out, needs: out !== source };
  };
  const fixError = (e, filename) => { if (e instanceof SyntaxError && !e.stack.startsWith(filename)) e.stack = `${filename}\n${e.stack}`; return e; };

  const compile = (source, filename, params, symbol) => {
    const p = prepare(source);
    // On one line with the source's first, so that lines keep their numbers.
    if (!p.needs) return globalEval(named(`(function (${params.join(', ')}) { ${p.source}\n})`, filename));
    return globalEval(named(`(function ($wl_import) { return (function (${params.join(', ')}) { ${p.source}\n}) })`, filename))(importer(symbol, filename));
  };
  const ESM_ERRORS = /Cannot use import statement outside a module|Unexpected token 'export'|Cannot use 'import\.meta' outside a module|import\.meta|await is only valid/;
  const parsesAsModule = (source) => { try { acorn().parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }); return true; } catch { return false; } };

  const functionWithImport = (params, body, from) => {
    const text = prepare(body).source;
    return globalEval(`(function ($wl_import) { return function anonymous(${params.join(',')}\n) {\n${text}\n} })`)(importer(symbols.vm_dynamic_import_default_internal, from));
  };

  // ---- contexts: objects that serve as globals ----

  const contexts = new WeakMap(); // sandbox, or its global object -> the state below
  const BUILTINS = Object.getOwnPropertyNames(globalThis).filter((k) => /^(Array|ArrayBuffer|Atomics|BigInt|BigInt64Array|BigUint64Array|Boolean|DataView|Date|Error|EvalError|AggregateError|FinalizationRegistry|Float32Array|Float64Array|Function|Infinity|Int16Array|Int32Array|Int8Array|Intl|Iterator|JSON|Map|Math|NaN|Number|Object|Promise|Proxy|RangeError|ReferenceError|Reflect|RegExp|Set|SharedArrayBuffer|String|Symbol|SyntaxError|TypeError|URIError|Uint16Array|Uint32Array|Uint8Array|Uint8ClampedArray|WeakMap|WeakRef|WeakSet|WebAssembly|decodeURI|decodeURIComponent|encodeURI|encodeURIComponent|escape|eval|isFinite|isNaN|parseFloat|parseInt|undefined|unescape)$/.test(k));
  const builtins = Object.fromEntries(BUILTINS.map((k) => [k, globalThis[k]]));
  function makeContext(sandbox) {
    const target = typeof sandbox === 'symbol' ? {} : sandbox;
    const lexical = Object.create(null); // let, const and class at the top of scripts
    const proxy = new Proxy(target, {
      has: (t, k) => typeof k === 'string' && k !== '$wl_import' && k !== '$wl_code',
      get(t, k, r) {
        if (k === Symbol.unscopables) return undefined;
        if (k in lexical) return lexical[k];
        if (k in t) return t[k];
        if (k === 'globalThis') return global;
        if (Object.hasOwn(builtins, k)) return builtins[k];
        if (typeof k === 'string' && !state.asked.has(k)) throw new ReferenceError(`${k} is not defined`);
        return undefined;
      },
      set(t, k, v) { if (k in lexical) lexical[k] = v; else t[k] = v; return true; },
    });
    // The global object as an object: the sandbox, with the language's own names.
    const builtin = (t, k) => !(k in t) && (Object.hasOwn(builtins, k) || k === 'globalThis');
    const global = new Proxy(target, {
      has: (t, k) => k in t || builtin(t, k),
      get: (t, k) => (builtin(t, k) ? (k === 'globalThis' ? global : builtins[k]) : t[k]),
      set: (t, k, v) => { t[k] = v; return true; },
      ownKeys: (t) => [...new Set([...Reflect.ownKeys(t), ...BUILTINS, 'globalThis'])],
      getOwnPropertyDescriptor: (t, k) => (builtin(t, k) ? { value: k === 'globalThis' ? global : builtins[k], writable: true, enumerable: false, configurable: true } : Reflect.getOwnPropertyDescriptor(t, k)),
    });
    const state = { proxy, target, lexical, global, asked: new Set() };
    contexts.set(target, state);
    contexts.set(global, state);
    if (typeof sandbox === 'symbol') return global;
    sandbox[symbols.contextify_context_private_symbol] = sandbox;
    return sandbox;
  }
  // `typeof x` of a name nobody has must not throw, so such names read as undefined.
  const noteTypeof = (state, source) => { for (const [, name] of source.matchAll(/\btypeof[\s(]+([\w$]+)/g)) state.asked.add(name); };
  const runIn = (state, script) => {
    const { source } = script;
    let decls = [], code = source;
    try {
      const ast = acorn().parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
      const edits = [];
      for (const n of ast.body) {
        if (n.type === 'FunctionDeclaration') decls.push(n.id.name);
        else if (n.type === 'ClassDeclaration') { edits.push([n.start, `${n.id.name} = `]); state.lexical[n.id.name] = undefined; } else if (n.type === 'VariableDeclaration' && n.kind !== 'var' && n.declarations.every((d) => d.id.type === 'Identifier')) {
          for (const d of n.declarations) state.lexical[d.id.name] = undefined;
          edits.push([n.start, '', n.start + n.kind.length]);
          for (const d of n.declarations) if (!d.init) edits.push([d.end, ' = undefined']);
        }
      }
      for (const [at, text, end = at] of edits.sort((a, b) => b[0] - a[0])) code = code.slice(0, at) + text + code.slice(end);
    } catch { /* the engine reports it */ }
    if (decls.length) code = `${decls.map((d) => `this.${d} = ${d};`).join(' ')} ${code}`;
    noteTypeof(state, source);
    return globalEval('(function ($wl_scope, $wl_import, $wl_code) { with ($wl_scope) { return eval($wl_code); } })').call(state.global, state.proxy, importer(script.symbol, script.filename), named(code, script.filename));
  };

  class ContextifyScript {
    constructor(code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, symbol) {
      const p = prepare(`${code}`);
      this.source = p.source;
      this.needs = p.needs;
      this.filename = filename;
      this.symbol = symbol ?? symbols.vm_dynamic_import_missing_flag;
      this[symbols.host_defined_option_symbol] = this.symbol;
      for (const k of ['source', 'needs', 'filename', 'symbol']) Object.defineProperty(this, k, { enumerable: false });
      this.sourceMapURL = URL_COMMENT.exec(code)?.[1];
      if (cachedData) this.cachedDataRejected = true;
      // Syntax errors come when a script is made, not when it runs.
      try { new HostFunction('$wl_import', p.source); } catch (e) { if (e instanceof SyntaxError && !/^Illegal return/.test(e.message)) throw fixError(e, filename); }
    }
    runInContext(sandbox) {
      if (sandbox === null) {
        if (this.needs) return globalEval(`(function ($wl_import, $wl_code) { return eval($wl_code); })`)(importer(this.symbol, this.filename), named(this.source, this.filename));
        return globalEval(named(this.source, this.filename));
      }
      return runIn(contexts.get(sandbox) ?? (makeContext(sandbox), contexts.get(sandbox)), this);
    }
    createCachedData() { return emptyBuffer(); }
  }
  const HostFunction = Function;

  const contextify = {
    makeContext, ContextifyScript,
    compileFunction(code, filename, lineOffset, columnOffset, cachedData, produceCachedData, parsingContext, extensions, params, symbol) {
      let fn;
      try {
        if (parsingContext) {
          const state = contexts.get(parsingContext);
          noteTypeof(state, code);
          fn = globalEval(named(`(function ($wl_scope, $wl_import) { with ($wl_scope) { return (function (${(params ?? []).join(', ')}) { ${prepare(code).source}\n}); } })`, filename))(state.proxy, importer(symbol, filename));
        } else fn = compile(code, filename, params ?? [], symbol);
      } catch (e) { throw fixError(e, filename); }
      fn[symbols.host_defined_option_symbol] = symbol;
      return { __proto__: null, function: fn, sourceMapURL: URL_COMMENT.exec(code)?.[1], sourceURL: undefined };
    },
    compileFunctionForCJSLoader(code, filename, isSea, detect) {
      let fn, canParseAsESM = false;
      try { fn = compile(code, filename, ['exports', 'require', 'module', '__filename', '__dirname'], symbols.vm_dynamic_import_default_internal); } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        canParseAsESM = parsesAsModule(code);
        if (!detect || !canParseAsESM) throw fixError(e, filename);
      }
      return { __proto__: null, cachedDataRejected: false, sourceMapURL: code.length > 40 ? URL_COMMENT.exec(code.slice(-2000))?.[1] : undefined, sourceURL: undefined, canParseAsESM, function: fn };
    },
    containsModuleSyntax(code, filename, resource, cjsVar) {
      if (!/\b(import|export|await)\b/.test(code)) return false;
      try { new HostFunction('exports', 'require', 'module', '__filename', '__dirname', code.startsWith('#!') ? `//${code}` : code); return false; } catch (e) { return e instanceof SyntaxError && parsesAsModule(code); }
    },
    startSigintWatchdog() {}, stopSigintWatchdog: () => false, watchdogHasPendingSigint: () => false,
    measureMemory: () => Promise.resolve({ total: { jsMemoryEstimate: 0, jsMemoryRange: [0, 0] } }),
    constants: facts.b_contextify.constants,
  };

  // ---- modules ----

  const M = facts.b_module_wrap, { kUninstantiated, kInstantiated, kEvaluating, kEvaluated, kErrored } = M;
  const missing = (specifier, name) => new SyntaxError(`The requested module '${specifier}' does not provide an export named '${name}'`);

  class ModuleWrap {
    #status = kUninstantiated; #error; #linked = []; #values = new Map(); #listeners = new Map(); #namespace = null; #body = null; #done = null; #synthetic = null; #async; #names = null; #resolving = false;
    constructor(url, context, source, ...rest) {
      this.url = url;
      if (Array.isArray(source)) { // synthetic: export names, and a function that sets them
        this.#synthetic = rest[0];
        this.t = { requests: [], imports: [], exports: [...source], reexports: [], stars: [], async: false };
        for (const n of source) this.#values.set(n, undefined);
      } else {
        source = `${source}`;
        const symbol = this[symbols.host_defined_option_symbol] = typeof rest[2] === 'symbol' ? rest[2] : Symbol(url);
        try { this.t = transformModule(acorn(), source); } catch (e) {
          if (e.loc) throw this.syntaxError(source, e);
          throw e;
        }
        this.sourceMapURL = URL_COMMENT.exec(source.slice(-2000))?.[1];
        const meta = { __proto__: null };
        let ready = false;
        const self2 = this;
        this.make = (set) => globalEval(named(this.t.code, url))((n, v) => { this.setExport(n, v); return v; },
          (value, ...pairs) => { for (let i = 0; i < pairs.length; i += 2) this.setExport(pairs[i], pairs[i + 1]); return value; },
          (fn) => (Object.defineProperty(fn, 'name', { value: 'default', configurable: true }), fn),
          new Proxy(meta, { get(t, k) { if (!ready) { ready = true; initImportMeta(symbol, meta, self2); } return t[k]; }, has(t, k) { if (!ready) { ready = true; initImportMeta(symbol, meta, self2); } return k in t; }, ownKeys(t) { if (!ready) { ready = true; initImportMeta(symbol, meta, self2); } return Reflect.ownKeys(t); } }),
          importer(symbol, url), set);
      }
      for (const k of ['t', 'make']) Object.defineProperty(this, k, { enumerable: false });
    }
    /** The engine's own error for a module acorn refuses, if it has one, with the place. */
    syntaxError(source, e) {
      const line = source.split('\n')[e.loc.line - 1] ?? '';
      const err = new SyntaxError(e.message.replace(/ \(\d+:\d+\)$/, ''));
      err.stack = `${this.url}:${e.loc.line}\n${line}\n${' '.repeat(e.loc.column)}^\n\nSyntaxError: ${err.message}`;
      return err;
    }
    getModuleRequests() { return this.t.requests.map((r) => Object.freeze({ ...r })); }
    link(modules) { this.#linked = Array.prototype.slice.call(modules); }
    getStatus() { return this.#status; }
    getError() { return this.#error; }
    hasTopLevelAwait() { return this.t.async; }
    isGraphAsync(seen = new Set()) {
      if (this.#async !== undefined) return this.#async;
      if (seen.has(this)) return false;
      seen.add(this);
      return (this.#async = this.t.async || this.#linked.some((m) => m.isGraphAsync(seen)));
    }

    /** The names this module exports, with those of `export *`. */
    names(seen = new Set()) {
      if (this.#names) return this.#names;
      if (seen.has(this)) return [];
      seen.add(this);
      const out = new Set(this.t.exports);
      for (const i of this.t.stars) for (const n of this.#linked[i].names(seen)) if (n !== 'default') out.add(n);
      if (seen.size === 1 || !this.t.stars.length) this.#names = [...out];
      return [...out];
    }
    /** Where an export's value lives: [module, name], or null. A name of '*' is that module's namespace. */
    resolveExport(name, seen = new Set()) {
      const key = `${name}`;
      if (seen.has(this) && seen.has(key)) return null;
      seen.add(this).add(key);
      const r = this.t.reexports.find((x) => x.as === name);
      if (r) return r.name === '*' ? [this.#linked[r.from], '*'] : this.#linked[r.from].resolveExport(r.name, new Set());
      if (this.t.exports.includes(name)) return [this, name];
      if (name === 'default') return null;
      for (const i of this.t.stars) { const f = this.#linked[i].resolveExport(name, seen); if (f) return f; }
      return null;
    }
    setExport(name, value) {
      this.#values.set(name, value);
      const l = this.#listeners.get(name);
      if (l) for (const fn of l) fn(value);
    }
    /** Give `fn` an export's value now, if it has one, and whenever it changes. */
    follow(name, fn) {
      if (!this.#listeners.has(name)) this.#listeners.set(name, []);
      this.#listeners.get(name).push(fn);
      if (this.#values.has(name)) fn(this.#values.get(name));
    }
    value(name) {
      if (!this.#values.has(name)) throw new ReferenceError(`Cannot access '${name}' before initialization`);
      return this.#values.get(name);
    }

    instantiate() {
      if (this.#status !== kUninstantiated) return;
      this.#status = M.kInstantiating;
      try {
        for (const m of this.#linked) m.instantiate();
        const set = [];
        if (this.make) {
          this.#body = this.make(set);
          // To the first yield: imports can be set, and functions are exported.
          if (this.t.async) this.#body.first = this.#body.next(); else this.#body.next();
        }
        this.t.imports.forEach((x, i) => {
          const from = this.#linked[x.from];
          if (x.name === '*') { set[i](from.getNamespace()); return; }
          const found = from.resolveExport(x.name);
          if (!found) {
            const e = missing(this.t.requests[x.from].specifier, x.name);
            e.stack = `${this.url}:1\nimport { ${x.name} } from '${this.t.requests[x.from].specifier}';\n\n${e.stack}`;
            throw e;
          }
          if (found[1] === '*') set[i](found[0].getNamespace()); else found[0].follow(found[1], set[i]);
        });
        this.#status = kInstantiated;
      } catch (e) { this.#status = kUninstantiated; throw e; }
    }
    instantiateSync() { this.instantiate(); return this.isGraphAsync(); }

    getNamespace() {
      if (this.#namespace) return this.#namespace;
      const ns = Object.create(null);
      this.#namespace = ns;
      namespaces.add(ns);
      for (const n of this.names().sort()) {
        const found = this.resolveExport(n);
        if (!found) continue;
        const [m, name] = found;
        Object.defineProperty(ns, n, { enumerable: true, configurable: false, get: name === '*' ? () => m.getNamespace() : () => m.value(name) });
      }
      Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
      return ns;
    }
    getNamespaceSync() { return this.getNamespace(); }

    /** Run this module's dependencies, then it, all at once: none awaits. */
    #runSync() {
      if (this.#status === kErrored) throw this.#error;
      if (this.#status !== kInstantiated) return;
      this.#status = kEvaluating;
      try {
        for (const m of this.#linked) m.#runSync();
        if (this.#synthetic) this.#synthetic.call(this); else this.#body.next();
        this.#body = null;
        this.#status = kEvaluated;
      } catch (e) { this.#status = kErrored; this.#error = e; throw e; }
    }
    #runAsync() {
      if (this.#done) return this.#done;
      if (!this.isGraphAsync()) { try { this.#runSync(); return (this.#done = Promise.resolve()); } catch (e) { return (this.#done = Promise.reject(e)); } }
      if (this.#status === kErrored) return Promise.reject(this.#error);
      this.#status = kEvaluating;
      return (this.#done = (async () => {
        try {
          for (const m of this.#linked) if (m.#status !== kEvaluating || m.t.async) await (m.#status === kEvaluating && m.#cycleWith(this) ? undefined : m.#runAsync());
          if (this.#synthetic) this.#synthetic.call(this);
          else if (this.t.async) { await this.#body.first; await this.#body.next(); } else this.#body.next();
          this.#status = kEvaluated;
        } catch (e) { this.#status = kErrored; this.#error = e; throw e; }
      })());
    }
    #cycleWith(other, seen = new Set()) {
      if (this === other) return true;
      if (seen.has(this)) return false;
      seen.add(this);
      return this.#linked.some((m) => m.#cycleWith(other, seen));
    }
    evaluate() { return this.#runAsync(); }
    evaluateSync(filename, parent) {
      if (this.isGraphAsync()) throw Object.assign(new Error(`${'require'}() cannot be used on an ESM graph with top-level await. Use import() instead. To see where the top-level await comes from, use --experimental-print-required-tla.`), { code: 'ERR_REQUIRE_ASYNC_MODULE' });
      this.#runSync();
      this.#done ??= Promise.resolve();
      return this.getNamespace();
    }
    createCachedData() { return emptyBuffer(); }
  }

  const module_wrap = {
    ...M,
    ModuleWrap,
    setImportModuleDynamicallyCallback(fn) { importDynamically = fn; },
    setInitializeImportMetaObjectCallback(fn) { initImportMeta = fn; },
    createRequiredModuleFacade(wrap) {
      const ns = wrap.getNamespace(), out = Object.create(null);
      for (const k of Object.keys(ns)) Object.defineProperty(out, k, { enumerable: true, get: () => ns[k] });
      Object.defineProperty(out, '__esModule', { value: true, enumerable: true });
      Object.defineProperty(out, Symbol.toStringTag, { value: 'Module' });
      namespaces.add(out);
      return out;
    },
    throwIfPromiseRejected() {},
  };
  return { contextify, module_wrap, functionWithImport, isNamespace: (x) => namespaces.has(x) };
}
