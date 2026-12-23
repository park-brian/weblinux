// HTTP/1.1 messages, as node's `http_parser` binding (llhttp) reads them, and
// for web.js to read requests with.

import { performance } from './browser.js';
import { toBuffer, u8of } from './buffer.js';

const BEGIN = 0, HEADERS = 1, HEADERS_COMPLETE = 2, BODY = 3, COMPLETE = 4, EXECUTE = 5, TIMEOUT = 6;
export const REQUEST = 1, RESPONSE = 2;
const START = 0, HEAD = 1, LENGTH = 2, CHUNK_SIZE = 3, CHUNK_DATA = 4, CHUNK_END = 5, TRAILERS = 6, EOF_BODY = 7, UPGRADED = 8, DEAD = 9;
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const latin1 = (u, a, b) => { let s = ''; for (; a < b; a += 8192) s += String.fromCharCode.apply(null, u.subarray(a, Math.min(b, a + 8192))); return s; };

/** Reads messages of one kind from pieces of a connection, and calls `on` with what it finds. */
export class Parser {
  /**
   * @param {number} type REQUEST or RESPONSE
   * @param {{begin?(): void, headers(m: object): number | void, body(b: Uint8Array): void, trailers?(h: string[]): void, complete(): void}} on
   *   `headers` returns 1 if the message has no body whatever it says, 2 if the connection is no longer HTTP's
   */
  constructor(type, on, maxHeader = 16384) { this.type = type; this.on = on; this.maxHeader = maxHeader; this.reset(); }
  reset() { this.state = START; this.line = ''; this.left = 0; this.headSize = 0; }
  fail(code, reason, at) { this.state = DEAD; const e = new Error(`Parse Error: ${reason}`); e.code = code; e.reason = reason; e.bytesParsed = at; return e; }

  /** The next line, ending in \n, from `u` at `this.at`; null if it is not all there. */
  take(u) {
    const end = u.indexOf(10, this.at);
    this.line += latin1(u, this.at, end < 0 ? u.length : end);
    this.headSize += (end < 0 ? u.length : end + 1) - this.at;
    this.at = end < 0 ? u.length : end + 1;
    if (end < 0) return null;
    const l = this.line.endsWith('\r') ? this.line.slice(0, -1) : this.line;
    this.line = '';
    return l;
  }

  /** Returns the bytes taken (all of them, unless the connection stopped being HTTP), or an Error. */
  execute(u) {
    this.at = 0;
    while (this.at < u.length) {
      switch (this.state) {
        case START: {
          const l = this.take(u);
          if (l === null) { if (this.line.length > this.maxHeader) return this.fail('HPE_HEADER_OVERFLOW', 'Header overflow', this.at); break; }
          if (l === '') { if (this.type === REQUEST || !this.started) break; }
          this.started = true;
          const m = this.type === REQUEST ? /^([A-Z-]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(l) : /^HTTP\/(\d)\.(\d) (\d{3})(?: (.*))?$/.exec(l);
          if (!m) return this.fail(this.type === REQUEST ? (/^[A-Z-]+ /.test(l) ? 'HPE_INVALID_URL' : 'HPE_INVALID_METHOD') : 'HPE_INVALID_CONSTANT', this.type === REQUEST ? 'Invalid method encountered' : 'Expected HTTP/', 0);
          this.m = this.type === REQUEST ? { method: m[1], url: m[2], major: +m[3], minor: +m[4], headers: [] } : { status: +m[3], message: m[4] ?? '', major: +m[1], minor: +m[2], headers: [] };
          this.on.begin?.();
          this.state = HEAD;
          break;
        }
        case HEAD: case TRAILERS: {
          const l = this.take(u);
          if (this.headSize > this.maxHeader) return this.fail('HPE_HEADER_OVERFLOW', 'Header overflow', this.at);
          if (l === null) break;
          const h = this.m.headers;
          if (l !== '') {
            if ((l[0] === ' ' || l[0] === '\t') && h.length) { h[h.length - 1] += ` ${l.trim()}`; break; }
            const i = l.indexOf(':'), name = l.slice(0, i);
            if (i <= 0 || !TOKEN.test(name)) return this.fail('HPE_INVALID_HEADER_TOKEN', 'Invalid header token', this.at);
            h.push(name, l.slice(i + 1).replace(/^[ \t]+|[ \t]+$/g, ''));
            break;
          }
          this.headSize = 0;
          if (this.state === TRAILERS) { if (h.length) this.on.trailers?.(h); this.finished(); break; }
          const e = this.headed();
          if (e) return e;
          if (this.state === UPGRADED) return this.at;
          break;
        }
        case LENGTH: case CHUNK_DATA: case EOF_BODY: {
          const n = this.state === EOF_BODY ? u.length - this.at : Math.min(this.left, u.length - this.at);
          const part = u.subarray(this.at, this.at + n);
          this.at += n; this.left -= n;
          this.on.body(part);
          if (this.state === LENGTH && this.left === 0) this.finished();
          else if (this.state === CHUNK_DATA && this.left === 0) this.state = CHUNK_END;
          break;
        }
        case CHUNK_END: if (this.take(u) !== null) this.state = CHUNK_SIZE; break;
        case CHUNK_SIZE: {
          const l = this.take(u);
          if (l === null) break;
          const m = /^([0-9a-fA-F]+)\s*(?:;.*)?$/.exec(l);
          if (!m) return this.fail('HPE_INVALID_CHUNK_SIZE', 'Invalid character in chunk size', this.at);
          this.left = parseInt(m[1], 16);
          this.headSize = 0;
          if (this.left) this.state = CHUNK_DATA; else { this.state = TRAILERS; this.m.headers = []; }
          break;
        }
        case UPGRADED: return this.at;
        case DEAD: return this.fail('HPE_CLOSED_CONNECTION', 'Data after `Connection: close`', this.at);
      }
    }
    return this.at;
  }

  headed() {
    const m = this.m, h = m.headers;
    let length = null, chunked = false, connection = '', upgrade = false, encoded = false;
    for (let i = 0; i < h.length; i += 2) {
      const n = h[i].length;
      if (n !== 7 && n !== 10 && n !== 14 && n !== 17) continue;
      switch (h[i].toLowerCase()) {
        case 'content-length': if (!/^\d+$/.test(h[i + 1]) || (length !== null && length !== +h[i + 1])) return this.fail('HPE_INVALID_CONTENT_LENGTH', 'Invalid character in Content-Length', this.at); length = +h[i + 1]; break;
        case 'transfer-encoding': encoded = true; chunked = /(?:^|,)\s*chunked\s*$/i.test(h[i + 1]); break;
        case 'connection': connection += `,${h[i + 1].toLowerCase()}`; break;
        case 'upgrade': upgrade = true; break;
      }
    }
    if (encoded && length !== null) return this.fail('HPE_INVALID_CONTENT_LENGTH', 'Content-Length can\'t be present with Transfer-Encoding', this.at);
    if (encoded && !chunked && this.type === REQUEST) return this.fail('HPE_INVALID_TRANSFER_ENCODING', 'Request has invalid `Transfer-Encoding`', this.at);
    const none = this.type === RESPONSE && (m.status < 200 || m.status === 204 || m.status === 304);
    const toEof = this.type === RESPONSE && !none && !chunked && length === null;
    m.upgrade = this.type === REQUEST ? m.method === 'CONNECT' || (upgrade && /upgrade/.test(connection)) : m.status === 101 && upgrade;
    m.keepAlive = m.major === 1 && m.minor === 1 ? !/\bclose\b/.test(connection) : /keep-alive/.test(connection);
    if (toEof) m.keepAlive = false;
    const said = this.on.headers(m);
    if (m.upgrade || said === 2) { if (said === 2 || m.upgrade) { this.on.complete(); this.state = UPGRADED; } return null; }
    if (said === 1 || none) this.finished();
    else if (chunked) this.state = CHUNK_SIZE;
    else if (length) { this.state = LENGTH; this.left = length; } else if (toEof) this.state = EOF_BODY;
    else this.finished();
    return null;
  }
  finished() { this.state = START; this.headSize = 0; this.on.complete(); }
  /** The connection ended. */
  finish() {
    if (this.state === EOF_BODY) { this.finished(); return undefined; }
    if (this.state === START || this.state === UPGRADED || this.state === DEAD) return undefined;
    return this.fail('HPE_INVALID_EOF_STATE', 'Invalid EOF state', 0);
  }
}

export function httpParserBinding({ facts }) {
  const { methods, allMethods } = facts.b_http_parser;
  const number = new Map(allMethods.map((m, i) => [m, i]));
  class HTTPParser {
    #p = null; #buffer = null; #list = null;
    lastStart = 0; headersDone = false; idle = true;
    initialize(type, resource, maxHeader, lenient, list) {
      this.#p = new Parser(type, {
        begin: () => { this.lastStart = performance.now(); this.headersDone = false; this.idle = false; this[BEGIN]?.(); },
        headers: (m) => {
          this.headersDone = true;
          return this[HEADERS_COMPLETE](m.major, m.minor, m.headers, m.method === undefined ? undefined : number.get(m.method), m.url, m.status, m.message, m.upgrade, m.keepAlive);
        },
        body: (b) => this[BODY]?.(toBuffer(b)), trailers: (h) => this[HEADERS]?.(h, ''),
        complete: () => { this.idle = true; this.lastStart = 0; this[COMPLETE]?.(); },
      }, maxHeader || 16384);
      for (const k of ['lastStart', 'headersDone', 'idle']) Object.defineProperty(this, k, { enumerable: false });
      this.#list?.parsers.delete(this);
      this.#list = list ?? null;
      list?.parsers.add(this);
    }
    execute(b) { this.#buffer = b; return this.#p.execute(u8of(b)); }
    finish() { return this.#p?.finish(); }
    getCurrentBuffer() { return this.#buffer ? toBuffer(this.#buffer) : undefined; }
    // Data comes through the socket's own events instead.
    consume() {} unconsume() {} pause() {} resume() {}
    remove() { this.#list?.parsers.delete(this); }
    free() { this.remove(); this.#p = null; this.#buffer = null; }
    close() { this.free(); }
  }
  Object.assign(HTTPParser, {
    REQUEST, RESPONSE, kOnMessageBegin: BEGIN, kOnHeaders: HEADERS, kOnHeadersComplete: HEADERS_COMPLETE, kOnBody: BODY, kOnMessageComplete: COMPLETE, kOnExecute: EXECUTE, kOnTimeout: TIMEOUT,
    kLenientNone: 0, kLenientHeaders: 1, kLenientChunkedLength: 2, kLenientKeepAlive: 4, kLenientTransferEncoding: 8, kLenientVersion: 16, kLenientDataAfterClose: 32, kLenientOptionalLFAfterCR: 64, kLenientOptionalCRLFAfterChunk: 128, kLenientOptionalCRBeforeLF: 256, kLenientSpacesAfterChunkSize: 512, kLenientAll: 1023, HPE_PAUSED: 21,
  });
  class ConnectionsList {
    parsers = new Set();
    all() { return [...this.parsers]; } idle() { return [...this.parsers].filter((p) => p.idle); } active() { return [...this.parsers].filter((p) => !p.idle); }
    expired(headers, request) {
      const now = performance.now(), out = [];
      for (const p of this.parsers) if (!p.idle && p.lastStart && ((!p.headersDone && headers > 0 && now - p.lastStart > headers) || (request > 0 && now - p.lastStart > request))) { out.push(p); this.parsers.delete(p); }
      return out;
    }
  }
  return { HTTPParser, ConnectionsList, methods, allMethods };
}
