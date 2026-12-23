// What the worker needs of the browser, taken before programs run: they find
// none of it (runtime.js hides it), or node's own in its place.

export const { performance, location, Headers, Blob, AbortController, TextDecoder, TextEncoder, URL, MessageChannel, crypto } = self;
export const fetch = self.fetch.bind(self), setTimeout = self.setTimeout.bind(self), clearTimeout = self.clearTimeout.bind(self), queueMicrotask = self.queueMicrotask.bind(self);
export const structuredClone = self.structuredClone.bind(self);
export const cpus = Math.max(1, self.navigator?.hardwareConcurrency ?? 4);
