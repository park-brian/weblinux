// What the worker needs of the browser, taken before programs run: they find
// none of it (runtime.js hides it), or node's own in its place.

export const { performance, location, Headers, Blob, AbortController, TextDecoder, TextEncoder, URL, MessageChannel, crypto } = globalThis;
export const fetch = globalThis.fetch.bind(globalThis), setTimeout = globalThis.setTimeout.bind(globalThis), clearTimeout = globalThis.clearTimeout.bind(globalThis), queueMicrotask = globalThis.queueMicrotask.bind(globalThis);
export const structuredClone = globalThis.structuredClone.bind(globalThis);
export const cpus = Math.max(1, globalThis.navigator?.hardwareConcurrency ?? 4);
