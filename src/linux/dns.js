// Name resolution (step 7.2): a DNS server inside the kernel, at the
// address the kernel writes into the guest's /etc/resolv.conf. It answers
// A and AAAA queries over UDP from `resolve(name, type)`, which the
// embedder gives the kernel: DNS over HTTPS in the page (dohResolver), the
// host's resolver in Node. Other query types get an empty answer, so a
// resolver that asks for them goes on.

import { AF_INET, SOCK_DGRAM } from './sockets.js';

/** Where the guest sends its queries: systemd-resolved's stub address, which nothing else in a guest uses. */
export const RESOLVER = { family: AF_INET, ip: '127.0.0.53', port: 53 };
export const RESOLV_CONF = 'nameserver 127.0.0.53\n';

const TYPES = { 1: 'A', 28: 'AAAA' };
const NOERROR = 0, SERVFAIL = 2, NXDOMAIN = 3, NOTIMP = 4;

/**
 * The server, bound in the kernel's ports like a datagram socket: a query
 * delivered to it is answered by a datagram to its sender, when resolve
 * settles. Until then the kernel counts it as pending, which keeps the
 * asynchronous loop waiting.
 * @param {(name: string, type: 'A'|'AAAA') => string[]|null|Promise<string[]|null>} resolve
 *   addresses as text, [] when the name has none of that type, null when it does not exist
 */
export class DnsServer {
  constructor(k, resolve) {
    this.k = k;
    this.resolve = resolve;
    this.family = AF_INET;
    this.type = SOCK_DGRAM;
    this.name = null;
    this.v6only = false;
    this.dead = false;
    this.queued = 0;
  }

  deliver({ data, from }) {
    const q = parseQuery(data);
    if (!q) return true; // not a query: dropped
    const reply = (rcode, addresses = []) => {
      const to = this.k.ports.find(SOCK_DGRAM, from);
      to?.deliver({ data: response(q, rcode, addresses), fds: [], from: this.name });
    };
    if (q.opcode || q.class !== 1) { reply(NOTIMP); return true; }
    const type = TYPES[q.type];
    if (!type) { reply(NOERROR); return true; }
    const settle = (addresses) => reply(addresses ? NOERROR : NXDOMAIN, addresses ?? []);
    let r;
    try { r = this.resolve(q.name, type); } catch { reply(SERVFAIL); return true; }
    if (!r?.then) { settle(r); return true; }
    this.k.pending++;
    r.then(settle, () => reply(SERVFAIL)).finally(() => { this.k.pending--; this.k.changed(); });
    return true;
  }
}

/** The query in a DNS message: { id, flags, opcode, name, type, class, question (its bytes) }, or null. */
export function parseQuery(b) {
  if (b.length < 17 || b[2] & 0x80 || ((b[4] << 8) | b[5]) !== 1) return null;
  const labels = [];
  let at = 12;
  while (at < b.length && b[at]) {
    const n = b[at];
    if (n > 63 || at + 1 + n > b.length) return null; // no compression in a question
    labels.push(String.fromCharCode(...b.subarray(at + 1, at + 1 + n)));
    at += 1 + n;
  }
  if (at + 5 > b.length) return null;
  const end = at + 5;
  return { id: (b[0] << 8) | b[1], flags: (b[2] << 8) | b[3], opcode: (b[2] >> 3) & 0xf, name: labels.join('.').toLowerCase(),
    type: (b[at + 1] << 8) | b[at + 2], class: (b[at + 3] << 8) | b[at + 4], question: b.subarray(12, end) };
}

/** The answer to query q: its question, and an A or AAAA record for each address. */
export function response(q, rcode, addresses) {
  const records = addresses.map(ipBytes).filter((ip) => ip.length === (q.type === 1 ? 4 : 16));
  const parts = [new Uint8Array([q.id >> 8, q.id & 0xff, 0x80 | (q.flags >> 8 & 0x01), 0x80 | rcode, 0, 1, 0, records.length, 0, 0, 0, 0]), q.question];
  for (const ip of records) parts.push(new Uint8Array([0xc0, 12, 0, q.type, 0, 1, 0, 0, 0, 60, 0, ip.length]), ip);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** An IPv4 or IPv6 address in text as its bytes (empty if it is neither). */
export function ipBytes(text) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) return new Uint8Array(text.split('.').map(Number));
  const halves = text.split('::');
  if (halves.length > 2) return new Uint8Array(0);
  const groups = halves.map((h) => (h ? h.split(':') : []));
  const fill = halves.length === 2 ? 8 - groups[0].length - groups[1].length : 0;
  const all = [...groups[0], ...Array(fill).fill('0'), ...(groups[1] ?? [])];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return new Uint8Array(0);
  return new Uint8Array(all.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff]));
}

/**
 * resolve() through DNS over HTTPS, in the JSON form Cloudflare and Google
 * serve to any origin.
 */
export function dohResolver(endpoint = 'https://cloudflare-dns.com/dns-query') {
  return async (name, type) => {
    const r = await fetch(`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: 'application/dns-json' } });
    if (!r.ok) throw new Error(`DNS over HTTPS: ${r.status}`);
    const j = await r.json();
    if (j.Status === NXDOMAIN) return null;
    if (j.Status !== NOERROR) throw new Error(`DNS over HTTPS: status ${j.Status}`);
    const want = type === 'A' ? 1 : 28;
    return (j.Answer ?? []).filter((a) => a.type === want).map((a) => a.data);
  };
}
