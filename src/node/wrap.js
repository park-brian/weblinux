// What node's C++ classes share: ids for async_hooks, and callbacks made in
// the context of the object that waits for them.

import { env, enter, ref as loopRef, unref as loopUnref, whenClosed } from './loop.js';

export const hooks = { native: null, module: null, providers: null, onclose: null };

let destroys = [];
export function queueDestroy(id) {
  if (!env.asyncHookFields?.[3]) return;
  if (!destroys.length) setTimeoutSoon(() => { const ids = destroys; destroys = []; for (const i of ids) hooks.native.destroy(i); });
  destroys.push(id);
}
const setTimeoutSoon = (fn) => { loopRef(); whenClosed(() => { loopUnref(); fn(); }); };

/** Something asynchronous: a request or a handle. */
export class AsyncWrap {
  #id = 0; #trigger = 0;
  // Not by way of `this`: node gives message ports another prototype.
  constructor() { AsyncWrap.prototype.asyncReset.call(this); }
  asyncReset(resource) {
    const ids = env.asyncIdFields;
    this.#id = ++ids[2];
    this.#trigger = ids[3] >= 0 ? ids[3] : ids[0];
    if (env.asyncHookFields[0]) hooks.native.init(this.#id, this.constructor.provider ?? this.constructor.name.toUpperCase(), this.#trigger, resource ?? this);
  }
  getAsyncId() { return this.#id; }
  getProviderType() { return hooks.providers[this.constructor.provider] ?? 0; }
  /** Call `this[name](...args)` as an event of the loop. Call it from a turn. */
  emit(fn, ...args) {
    if (typeof fn !== 'function') fn = this[fn];
    if (typeof fn !== 'function') return undefined;
    return inContext(this.#id, this.#trigger, this, () => fn.apply(this, args));
  }
}
export function inContext(id, trigger, resource, fn) {
  const m = hooks.module;
  if (!m || !id) return fn();
  m.emitBefore(id, trigger, resource);
  try { return fn(); } finally { if (env.asyncHookFields[7]) m.emitAfter(id); }
}

/** A handle: keeps the process alive while it is active and referenced. */
export class HandleWrap extends AsyncWrap {
  #active = false; #ref = true; #closed = false;
  #update(active, on) {
    const was = this.#active && this.#ref, is = active && on;
    this.#active = active; this.#ref = on;
    if (is && !was) loopRef(); else if (was && !is) loopUnref();
  }
  setActive(on) { if (!this.#closed || !on) this.#update(on, this.#ref); }
  ref() { this.#update(this.#active, true); }
  unref() { this.#update(this.#active, false); }
  hasRef() { return this.#ref && !this.#closed; }
  #asyncId() { return AsyncWrap.prototype.getAsyncId.call(this); }
  get closed() { return this.#closed; }
  close(cb) {
    if (this.#closed) return;
    this.#closed = true;
    this.onClose?.();
    this.#update(false, this.#ref);
    if (cb) this[hooks.onclose] = cb;
    loopRef();
    whenClosed(() => { loopUnref(); AsyncWrap.prototype.emit.call(this, hooks.onclose); queueDestroy(this.#asyncId()); });
  }
}
export { enter };
