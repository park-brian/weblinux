// The internet, as a browser lets a page reach it. A page cannot open TCP
// connections, only make HTTP requests. So a name outside the guest gets an
// address made up for it, and a connection to that address is to a small
// server here, which reads the HTTP requests sent and answers them with
// fetch(). TLS is the browser's (streams.js wraps nothing): programs see a
// connection that was verified, which it was.

import { fetch as hostFetch, location, Headers, Blob, AbortController } from './browser.js';
import { Parser, REQUEST } from './http.js';
import { ref, unref, complete } from './loop.js';
import { readSmall } from './core.js';
import { enc } from './sys.js';

const pageIsSecure = location.protocol === 'https:';
const byName = new Map(), byAddress = new Map();
let next = 1;

/** The names and addresses /etc/hosts gives. */
function hosts(name) {
  const out = [];
  for (const l of (readSmall('/etc/hosts') ?? '').split('\n')) { const f = l.replace(/#.*/, '').trim().split(/\s+/); if (f.length > 1 && f.slice(1).includes(name)) out.push(f[0]); }
  return out;
}

/** Addresses for a name: the guest's own if it knows it, one made up otherwise. */
export function lookup(name) {
  name = name.toLowerCase().replace(/\.$/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name) || name.includes(':')) return [name];
  if (name === 'localhost' || name.endsWith('.localhost')) { const h = hosts('localhost'); return h.length ? h : ['127.0.0.1']; }
  const known = hosts(name);
  if (known.length) return known;
  if (!name.includes('.')) return [];
  let a = byName.get(name);
  if (!a) { a = `198.18.${next >> 8}.${next & 255}`; next++; byName.set(name, a); byAddress.set(a, name); }
  return [a];
}
/** The host behind a made-up address. The machine the page is on is 10.0.2.2, as in other emulators. */
export const nameOf = (address) => byAddress.get(address) ?? (address === '10.0.2.2' ? 'localhost' : undefined);

// What browsers set themselves, or refuse, or ask the server's permission for.
const DROP = /^(host|connection|content-length|transfer-encoding|accept-encoding|accept-charset|user-agent|keep-alive|te|trailer|upgrade|expect|origin|referer|cookie2?|date|dnt|via|proxy-.*|sec-.*)$/i;
const DROP_FOR_REGISTRY = /^(npm-.*|pacote-.*|x-fetch-.*|if-none-match|if-modified-since|cache-control|pragma)$/i;
const DROP_BACK = /^(content-encoding|content-length|transfer-encoding|connection|keep-alive)$/i;

/** One connection to a server outside. The stream that owns it sets `onData(bytes)` and `onEnd()`. */
export class WebConnection {
  constructor(name, port) {
    this.name = name; this.port = port; this.secure = port === 443;
    this.queue = Promise.resolve();
    this.abort = new AbortController();
    this.parser = new Parser(REQUEST, {
      headers: (m) => { this.request = m; this.body = []; return 0; },
      body: (b) => this.body.push(b.slice()),
      complete: () => { const r = this.request, body = this.body; ref(); this.queue = this.queue.then(() => this.answer(r, body)).catch((e) => this.failed(e)).finally(unref); },
    }, 1 << 20);
  }
  write(bytes) { const r = this.parser.execute(bytes); if (r instanceof Error) this.failed(r); }
  send(x) { const bytes = typeof x === 'string' ? enc.encode(x) : x; ref(); complete(() => { unref(); this.onData?.(bytes); }); }
  end() { ref(); complete(() => { unref(); this.onEnd?.(); }); }
  failed(e) { if (!this.closed) { this.error = e; ref(); complete(() => { unref(); this.onError?.(e); }); } }
  close() { this.closed = true; this.abort.abort(); this.onData = this.onEnd = this.onError = null; }

  async answer({ method, url, headers }, body) {
    if (this.closed) return;
    const h = new Headers();
    const registry = this.name === 'registry.npmjs.org' || this.name === 'registry.yarnpkg.com' || this.name === 'localhost';
    for (let i = 0; i < headers.length; i += 2) if (!DROP.test(headers[i]) && !(registry && DROP_FOR_REGISTRY.test(headers[i]))) { try { h.append(headers[i], headers[i + 1]); } catch { /* not a header browsers send */ } }
    if (registry && method === 'GET') h.delete('content-type');
    const secure = this.secure || (pageIsSecure && this.name !== 'localhost');
    const standard = this.port === (this.secure ? 443 : 80);
    const target = /^https?:/.test(url) ? url : `${secure ? 'https' : 'http'}://${this.name}${standard ? '' : `:${this.port}`}${url}`;
    let r;
    try {
      r = await hostFetch(target, { method, headers: h, body: method === 'GET' || method === 'HEAD' || !body.length ? undefined : new Blob(body), redirect: 'manual', signal: this.abort.signal, credentials: 'omit' });
      // Where a redirect leads is not told, so follow it.
      if (r.type === 'opaqueredirect') r = await hostFetch(target, { method, headers: h, signal: this.abort.signal, credentials: 'omit' });
    } catch (e) { this.failed(e); return; }
    let head = `HTTP/1.1 ${r.status} ${r.statusText || 'OK'}\r\n`;
    r.headers.forEach((v, k) => { if (!DROP_BACK.test(k)) head += `${k}: ${v}\r\n`; });
    const none = method === 'HEAD' || r.status === 204 || r.status === 304;
    this.send(`${head}${none ? '' : 'transfer-encoding: chunked\r\n'}connection: keep-alive\r\n\r\n`);
    if (none || !r.body) { if (!none) this.send('0\r\n\r\n'); return; }
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (this.closed) { reader.cancel().catch(() => {}); return; }
      if (done) break;
      const size = enc.encode(`${value.length.toString(16)}\r\n`), chunk = new Uint8Array(size.length + value.length + 2);
      chunk.set(size); chunk.set(value, size.length); chunk[chunk.length - 2] = 13; chunk[chunk.length - 1] = 10;
      this.send(chunk);
    }
    this.send('0\r\n\r\n');
  }
}
