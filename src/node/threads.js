// node's `messaging`, `worker` and `serdes` bindings: message ports, threads,
// and values as bytes (serialize.js).
//
// A thread is a hosted process's second worker (host.js), with memory of its
// own for its system calls: the kernel sees another task of the process.
// Ports whose two ends are in one thread pass messages directly. Once an end
// is sent to another thread, both ends' messages go through the kernel, which
// keeps them: so a thread can take one without returning to its event loop,
// as `receiveMessageOnPort` must.

import { Reader, Writer } from './serialize.js';
import { HandleWrap } from './wrap.js';
import { complete, ref, unref } from './loop.js';
import { sys, commit, u8, BUF, BUF_SIZE } from './sys.js';
import { perContext, program } from './core.js';
import * as C from './channel.js';

const enc = new TextEncoder();
const CLOSED = -32;
const viewOf = (x) => new Uint8Array(x.buffer, x.byteOffset, x.byteLength);

/**
 * @param {object} o
 * @param {(m: object) => void} o.post tells the host
 * @param {{id: number, name: string, port: number, limits: number[]} | null} o.thread this thread, if not the main one
 */
export function threadBindings({ facts, symbols, load, post, thread, env, options }) {
  let create = null; // makes an object of node's own classes, by its name
  const DOMException = () => perContext.domexception.DOMException;
  const cloneError = (message) => new (DOMException())(message, 'DataCloneError');

  // ---- values to messages ----

  let nextKey = 1;
  const shared = new Map(); // key -> objects that came for a message

  /** A message: `bytes`, and what cannot be bytes: `ports` moved, `objects` shared. */
  function pack(value, transfer = []) {
    const ports = [], objects = [], buffers = [], moved = new Set();
    for (const x of transfer) {
      if (moved.has(x)) throw cloneError(x instanceof MessagePort ? 'Transfer list contains duplicate host object' : 'Transfer list contains duplicate ArrayBuffer');
      moved.add(x);
      if (x instanceof ArrayBuffer) buffers.push(x);
      else if (x instanceof MessagePort) { if (isClosed(x)) throw cloneError('MessagePort in transfer list is already detached'); }
      else if (typeof x?.[symbols.messaging_transfer_symbol] !== 'function') throw cloneError('Found invalid object in transferList');
    }
    let within = 0;
    const w = new Writer({
      error: cloneError,
      hostObject: (x) => x instanceof MessagePort || typeof x[symbols.messaging_clone_symbol] === 'function' || typeof x[symbols.messaging_transfer_symbol] === 'function',
      writeHostObject(x) {
        if (x instanceof MessagePort) {
          if (!moved.has(x) && !within) throw Object.assign(new TypeError('Object that needs transfer was found in message but not listed in transferList'), { code: 'ERR_MISSING_TRANSFERABLE_IN_TRANSFER_LIST' });
          w.varint(0); w.varint(ports.push(x) - 1);
          return;
        }
        const how = moved.has(x) && x[symbols.messaging_transfer_symbol] ? symbols.messaging_transfer_symbol : symbols.messaging_clone_symbol;
        if (typeof x[how] !== 'function') { if (within) throw cloneError('Cannot transfer object of unsupported type.'); throw Object.assign(new TypeError('Object that needs transfer was found in message but not listed in transferList'), { code: 'ERR_MISSING_TRANSFERABLE_IN_TRANSFER_LIST' }); }
        const { data, deserializeInfo } = x[how]();
        w.varint(1); w.string(deserializeInfo);
        within++;
        try { w.value(data); } finally { within--; }
      },
      external: (x) => { const i = objects.indexOf(x); return i < 0 ? objects.push(x) - 1 : i; },
    });
    w.header();
    w.value(value);
    for (const b of buffers) if (b.byteLength || !b.detached) { try { b.transfer(); } catch { /* not one that can move */ } }
    for (const x of moved) if (x instanceof MessagePort && !ports.includes(x)) ports.push(x);
    return { bytes: w.bytes(), objects, ports };
  }
  /** Returns the value, and the ports that came with it. */
  function unpack({ bytes, objects, ports }) {
    const r = new Reader(bytes, {
      error: cloneError,
      readHostObject() {
        if (r.varint() === 0) return ports[r.varint()];
        const o = create(r.string());
        o[symbols.messaging_deserialize_symbol](r.value());
        return o;
      },
      external: (n) => objects[n],
    });
    r.header();
    return [r.value(), ports];
  }

  // ---- ports ----

  // node puts its EventTarget in the place of HandleWrap as what a port
  // inherits from, so what HandleWrap does is called by name.
  const H = HandleWrap.prototype, isClosed = (p) => Reflect.get(H, 'closed', p);
  const setActive = (p, on) => H.setActive.call(p, on), close = (p) => H.close.call(p);
  function make() {
    const p = Reflect.construct(HandleWrap, [], MessagePort);
    for (const [k, value] of Object.entries({ $queue: [], $other: null, $id: 0, $started: false, $due: false })) Object.defineProperty(p, k, { value, writable: true, enumerable: false, configurable: true });
    p[symbols.oninit]?.();
    return p;
  }
  const byId = new Map(); // ports whose messages the kernel keeps

  class MessagePort extends HandleWrap {
    static provider = 'MESSAGEPORT';
    constructor() { super(); throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_CONSTRUCT_CALL_INVALID' }); }
    postMessage(data, transfer) {
      if (!arguments.length) throw Object.assign(new TypeError('Not enough arguments'), { code: 'ERR_MISSING_ARGS' });
      const list = transfer === undefined || transfer === null ? [] : typeof transfer[Symbol.iterator] === 'function' ? [...transfer] : [...(transfer.transfer ?? [])];
      if (list.includes(this)) throw cloneError('Transfer list contains source port');
      const m = pack(data, list);
      if (isClosed(this)) return undefined;
      const o = this.$other;
      if (this.$id) send(this.$id, m);
      else if (o) {
        if (m.ports.length) m.ports = m.ports.map((p) => detach(p)); // the same end, as another object
        o.$queue.push(m);
        if (o.$started) deliver(o);
      }
      return true;
    }
    start() { if (isClosed(this)) return; this.$started = true; setActive(this, true); if (this.$id) sys(C.HOST_PORT_WATCH, this.$id, 1); deliver(this); }
    onClose() {
      if (this.$id) { byId.delete(this.$id); sys(C.HOST_PORT_CLOSE, this.$id); return; }
      const o = this.$other;
      this.$other = null;
      if (o) { o.$other = null; ref(); complete(() => { unref(); close(o); }); }
    }
  }
  const emit = (p, [value, ports]) => H.emit.call(p, perContext.messageport.emitMessage, value, ports, 'message');
  /** The next message, null if there is none, or undefined if what it shares has yet to come. */
  function take(p) {
    if (p.$queue.length) return p.$queue.shift();
    return p.$id ? receive(p.$id) : null;
  }
  const receiveNow = (p) => {
    const m = take(p);
    return m ? unpack({ ...m, ports: m.ports.map((x) => (typeof x === 'number' ? attach(x) : x)) }) : null;
  };
  /** Give a port's messages to the program, one to a turn of the loop. */
  function deliver(p) {
    if (p.$due || !p.$started || isClosed(p)) return;
    p.$due = true;
    ref();
    complete(() => {
      unref();
      p.$due = false;
      if (!p.$started || isClosed(p)) return;
      let got;
      try { got = receiveNow(p); } catch (e) { deliver(p); H.emit.call(p, perContext.messageport.emitMessage, e, [], 'messageerror'); return; }
      if (!got) return;
      deliver(p); // before the program runs, which may throw
      emit(p, got);
    });
  }

  /** Move an end to a new object; the old one is closed to the program. */
  function detach(p) {
    const q = make();
    q.$queue = p.$queue; q.$other = p.$other; q.$id = p.$id;
    if (q.$other) q.$other.$other = q;
    if (q.$id) byId.set(q.$id, q);
    p.$queue = []; p.$other = null; p.$id = 0;
    close(p);
    return q;
  }
  function attach(id) { const p = make(); p.$id = id; byId.set(id, p); return p; }
  /** Have the kernel keep a pair's messages from now on. Returns this end's number. */
  function publish(p) {
    if (p.$id) return p.$id;
    const o = p.$other, id = sys(C.HOST_PORT_NEW);
    p.$id = id;
    if (o) { o.$id = id ^ 1; o.$other = null; byId.set(o.$id, o); if (o.$started) sys(C.HOST_PORT_WATCH, o.$id, 1); } else sys(C.HOST_PORT_CLOSE, id ^ 1);
    p.$other = null;
    for (const m of p.$queue.splice(0)) send(id ^ 1, m); // what waits for an end moves with it
    return id;
  }
  /** Send a message from the port numbered `id`: [ports, key of the shared objects, bytes]. */
  function send(id, { bytes, objects, ports }) {
    const ids = ports.map((p) => { const n = publish(p); byId.delete(n); p.$id = 0; close(p); return n; });
    let key = 0;
    if (objects.length) { key = `${thread?.id ?? 0}:${nextKey++}`; post({ type: 'share', key, objects }); }
    const head = enc.encode(JSON.stringify([ids, key]));
    const all = new Uint8Array(4 + head.length + bytes.length);
    new DataView(all.buffer).setUint32(0, head.length, true);
    all.set(head, 4); all.set(bytes, 4 + head.length);
    for (let at = 0; ; at += BUF_SIZE) {
      const part = all.subarray(at, at + BUF_SIZE), last = at + BUF_SIZE >= all.length;
      u8.set(part, BUF);
      sys(C.HOST_PORT_SEND, id, BUF, part.length, last ? 1 : 0);
      if (last) return;
    }
  }
  const held = new Map(); // port -> a message whose objects have yet to come
  function receive(id) {
    let m = held.get(id);
    if (!m) {
      const n = sys(C.HOST_PORT_TAKE, id, BUF, BUF_SIZE, 0);
      if (n === CLOSED) { const p = byId.get(id); if (p) { byId.delete(id); p.$id = 0; close(p); } return null; }
      if (n < 0) return null;
      const all = new Uint8Array(n);
      for (let at = 0; ;) { all.set(u8.subarray(BUF, BUF + Math.min(BUF_SIZE, n - at)), at); at += BUF_SIZE; if (at >= n) break; sys(C.HOST_PORT_TAKE, id, BUF, BUF_SIZE, at); }
      const size = new DataView(all.buffer).getUint32(0, true), [ports, key] = JSON.parse(new TextDecoder().decode(all.subarray(4, 4 + size)));
      m = { bytes: all.subarray(4 + size), ports, key, objects: [] };
      if (key) { held.set(id, m); post({ type: 'want', key, port: id }); }
    }
    if (m.key) {
      if (!shared.has(m.key)) return undefined;
      m.objects = shared.get(m.key);
      shared.delete(m.key);
      held.delete(id);
    }
    return m;
  }
  const readyNow = (id) => { const p = byId.get(id); if (p) deliver(p); };

  const messaging = {
    MessageChannel: class MessageChannel { constructor() { this.port1 = make(); this.port2 = make(); this.port1.$other = this.port2; this.port2.$other = this.port1; } },
    MessagePort,
    setDeserializerCreateObjectFunction(fn) { create = fn; },
    stopMessagePort(p) { if (p.$id && p.$started) sys(C.HOST_PORT_WATCH, p.$id, 0); p.$started = false; setActive(p, false); },
    drainMessagePort(p) { if (p) for (let got; !isClosed(p) && (got = receiveNow(p));) emit(p, got); },
    receiveMessageOnPort(p) {
      if (!(p instanceof MessagePort)) throw Object.assign(new TypeError('The "port" argument must be a MessagePort instance'), { code: 'ERR_INVALID_ARG_TYPE' });
      const got = isClosed(p) ? null : receiveNow(p);
      return got ? got[0] : symbols.no_message_symbol;
    },
    moveMessagePortToContext: (p) => p, checkMessagePort: (p) => p instanceof MessagePort,
    broadcastChannel(name) { const p = attach(0); byId.delete(0); const b = enc.encode(name); u8.set(b, BUF); p.$id = sys(C.HOST_PORT_JOIN, BUF, b.length); byId.set(p.$id, p); return p; },
    structuredClone(value, o) {
      const m = pack(value, o?.transfer ?? []);
      m.ports = m.ports.map((p) => detach(p));
      return unpack(m)[0];
    },
    exposeLazyDOMExceptionProperty(target) { Object.defineProperty(target, 'DOMException', { configurable: true, enumerable: false, writable: true, value: DOMException() }); },
    get DOMException() { return DOMException(); },
  };

  // ---- threads ----

  const threads = new Map(); // id -> Worker
  class WorkerHandle extends HandleWrap {
    static provider = 'WORKER';
    #start;
    /** Nothing here says how large a heap may grow, so the limits are kept but not enforced. */
    constructor(url, vars, execArgv, limits, trackFds, internal, name) {
      super();
      if (execArgv) { const { errors } = options.parse(execArgv); if (errors.length) { this.invalidExecArgv = errors; return; } }
      const { port1, port2 } = new messaging.MessageChannel();
      this.messagePort = port1;
      this.threadName = name || 'WorkerThread';
      this.threadId = sys(C.HOST_THREAD_NEW);
      this.limits = limits ?? new Float64Array(4);
      const port = publish(port2);
      byId.delete(port);
      this.#start = {
        thread: { id: this.threadId, name: this.threadName, port, limits: [...this.limits], internal: !!internal },
        env: vars ? Object.entries(vars).map(([k, v]) => `${k}=${v}`) : env(), execArgv: execArgv ?? options.execArgv(), argv: [program.argv[0]], exe: program.exe,
      };
    }
    startThread() {
      commit();
      threads.set(this.threadId, this);
      this.setActive(true);
      const b = enc.encode(JSON.stringify(this.#start));
      if (b.length > BUF_SIZE) throw Object.assign(new Error('The environment is too large'), { code: 'ERR_WORKER_INIT_FAILED' });
      u8.set(b, BUF);
      sys(C.HOST_THREAD_START, this.threadId, BUF, b.length);
    }
    stopThread() { sys(C.HOST_THREAD_STOP, this.threadId); }
    getResourceLimits() { return this.limits; }
    loopIdleTime() { return 0; } loopStartTime() { return -1; }
    ended(code) { threads.delete(this.threadId); this.setActive(false); this.emit('onexit', code, null, null); }
  }
  let envPort = null;
  const W = facts.b_worker;
  const worker = {
    ...Object.fromEntries(Object.entries(W).filter(([, v]) => typeof v === 'number')),
    Worker: WorkerHandle, getEnvMessagePort: () => envPort ??= thread ? attach(thread.port) : undefined,
    threadId: thread?.id ?? 0, threadName: thread?.name ?? '', isMainThread: !thread, isInternalThread: !!thread?.internal, ownsProcessState: !thread,
    resourceLimits: Float64Array.from(thread?.limits ?? [0, 0, 0, 0]),
  };

  /** What the host tells: a message has come, or what one shares, or a thread has ended. */
  function onHost(m) {
    if (m.type === 'port') readyNow(m.id);
    else if (m.type === 'shared') { shared.set(m.key, m.objects); readyNow(m.port); }
    else if (m.type === 'ended') { const t = threads.get(m.id); if (t) complete(() => t.ended(m.code)); }
  }

  // ---- v8.Serializer and v8.Deserializer ----

  const words = (hi, lo) => (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
  class Serializer {
    #w; #delegate = {};
    constructor() {
      const d = this.#delegate;
      const call = (name) => { if (typeof this[name] !== 'function') throw Object.assign(new TypeError(`${name} is not a function`)); return this[name].bind(this); };
      d.error = (message) => new (this._getDataCloneError ?? Error)(message);
      d.writeHostObject = (x) => { if (typeof this._writeHostObject !== 'function') throw d.error('#<Object> could not be cloned.'); this._writeHostObject(x); };
      d.external = (x) => (typeof this._getSharedArrayBufferId === 'function' ? call('_getSharedArrayBufferId')(x) >>> 0 : undefined);
      this.#w = new Writer(d);
    }
    writeHeader() { this.#w.header(); }
    writeValue(v) { this.#w.value(v); return true; }
    releaseBuffer() { const { Buffer } = load('buffer'), b = this.#w.bytes(); this.#w = new Writer(this.#delegate); return Buffer['from'](b.buffer, b.byteOffset, b.length); }
    transferArrayBuffer(id, b) { this.#w.transferred.set(b, id); }
    writeUint32(n) { this.#w.varint(n >>> 0); }
    writeUint64(hi, lo) { this.#w.varint64(words(hi, lo)); }
    writeDouble(n) { this.#w.double(n); }
    writeRawBytes(b) { if (!ArrayBuffer.isView(b) && !(b instanceof ArrayBuffer)) throw Object.assign(new TypeError('source must be a TypedArray or a DataView'), { code: 'ERR_INVALID_ARG_TYPE' }); this.#w.raw(b instanceof ArrayBuffer ? new Uint8Array(b) : viewOf(b)); }
    _setTreatArrayBufferViewsAsHostObjects(on) { this.#delegate.viewsAreHost = !!on; }
  }
  class Deserializer {
    #r;
    constructor(buffer) {
      if (!ArrayBuffer.isView(buffer)) throw Object.assign(new TypeError('buffer must be a TypedArray or a DataView'), { code: 'ERR_INVALID_ARG_TYPE' });
      this.buffer = buffer;
      this.#r = new Reader(buffer, {
        readHostObject: () => { if (typeof this._readHostObject !== 'function') throw new Error('Unable to deserialize cloned data.'); return this._readHostObject(); },
        external: (n) => this._getSharedArrayBufferFromId?.(n),
      });
    }
    readHeader() { this.#r.header(); return true; }
    readValue() { return this.#r.value(); }
    getWireFormatVersion() { return this.#r.version; }
    transferArrayBuffer(id, b) { this.#r.transferred.set(id, b); }
    readUint32() { return this.#r.varint(); }
    readUint64() { const n = this.#r.varint64(); return [Number(n >> 32n), Number(n & 0xffffffffn)]; }
    readDouble() { return this.#r.double(); }
    _readRawBytes(n) { this.#r.raw(n); return this.#r.at - n; }
  }

  return { messaging, worker, serdes: { Serializer, Deserializer }, onHost };
}
