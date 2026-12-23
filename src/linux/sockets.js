// Sockets inside the kernel. Local (AF_UNIX) ones (step 6.4): stream,
// datagram and seqpacket, made by socketpair or by socket, bind, listen,
// connect and accept, with names in the filesystem (a socket inode) or the
// abstract namespace; descriptors travel with SCM_RIGHTS. Internet ones
// (AF_INET, AF_INET6; step 7.1) are the same objects with addresses and
// ports for names (Ports), for streams (TCP) and datagrams (UDP) between
// the guest's own loopback addresses; a stream to any other address
// (step 7.3) has a Remote for its peer, which passes bytes to and from a
// connection the embedder makes.
//
// Data goes into the peer's queue of messages: { data, fds, from }. A
// stream reads across message boundaries (descriptors come with the first
// byte of the message that carried them); datagram and seqpacket sockets
// read one message at a time. Readiness is poll's (files.js), so poll,
// select and epoll see sockets like any other descriptor.

import * as E from './errno.js';
import { OpenFile, errno, O_NONBLOCK, POLLIN, POLLOUT, POLLERR, POLLHUP, S_IFMT } from './files.js';

export const AF_UNIX = 1, AF_INET = 2, AF_INET6 = 10;
export const SOCK_STREAM = 1, SOCK_DGRAM = 2, SOCK_SEQPACKET = 5;
export const S_IFSOCK = 0o140000;
export const POLLRDHUP = 0x2000;
export const MSG_PEEK = 2, MSG_TRUNC = 0x20, MSG_DONTWAIT = 0x40, MSG_WAITALL = 0x100, MSG_NOSIGNAL = 0x4000;
export const QUEUE_BYTES = 212992; // net.core.wmem_default, as Linux reports SO_SNDBUF

export class Socket extends OpenFile {
  constructor(k, type, flags, family = AF_UNIX) {
    super(flags | 2 /* O_RDWR */);
    this.k = k;
    this.family = family;
    this.type = type;
    this.queue = [];      // messages to read: { data, fds, from (the sender's address) }
    this.queued = 0;      // bytes in queue
    this.peer = null;     // the connected socket
    this.name = null;     // bound address: a path, or '\0' and an abstract name; an internet address
    this.remote = null;   // an internet socket's peer address
    this.v6only = false;  // IPV6_V6ONLY
    this.connecting = null; // a connection leaving the guest, until it is made or fails
    this.waiting = false;   // a blocking connect() waits for it
    this.options = new Map(); // 'level option' -> the bytes setsockopt gave
    this.recvTimeout = 0;   // SO_RCVTIMEO and SO_SNDTIMEO in ms; 0: none
    this.sendTimeout = 0;
    this.error = 0;         // SO_ERROR: why such a connection failed
    this.backlog = null;  // listening: sockets connected and not yet accepted
    this.readShut = false;
    this.writeShut = false;
    this.peerShut = false; // the peer will send no more
    this.dead = false;     // released
    this.pid = k.task?.proc.pid ?? 0; // SO_PEERCRED
    this.ino = k.nextIno++;
  }
  get stream() { return this.type === SOCK_STREAM; }

  /** Block for up to `timeout` ms (0: for ever), or fail if the call must not. */
  wait(flags, timeout) {
    if (flags & MSG_DONTWAIT || this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
    if (timeout && this.k.now() >= this.k.deadline(timeout)) throw errno(E.EAGAIN);
    this.k.block(timeout ? this.k.deadline(timeout) : undefined);
  }

  /** Queue a message from `from`, unless the queue is full. */
  deliver(msg) {
    if (this.readShut) return true; // dropped, as Linux does
    if (this.queued && this.queued + msg.data.length > QUEUE_BYTES) return false;
    this.queue.push(msg);
    this.queued += msg.data.length;
    this.k.changed();
    return true;
  }

  /**
   * Send `data` with descriptions `fds` to the peer, or to `to` (a datagram
   * socket's destination). Returns the bytes sent.
   */
  send(data, fds, flags, to = null) {
    if (!this.stream) return this.put(data, fds, flags, to);
    return this.k.transfer(data.length, (done) => this.put(data.subarray(done), done ? [] : fds, done ? flags | MSG_NOSIGNAL : flags, to));
  }

  /** Send what fits of `data`, or block. */
  put(data, fds, flags, to) {
    const target = to ?? this.peer;
    if (this.writeShut || (this.stream && this.peer?.dead)) {
      if (!(flags & MSG_NOSIGNAL)) this.k.signalTask(this.k.task, 13);
      throw errno(E.EPIPE);
    }
    if (!target) throw errno(this.stream || this.type === SOCK_SEQPACKET ? E.ENOTCONN : E.EDESTADDRREQ);
    if (target.dead) throw errno(this.stream ? E.EPIPE : E.ECONNREFUSED);
    if (!this.stream && data.length > QUEUE_BYTES) throw errno(E.EMSGSIZE);
    const from = this.family === AF_UNIX || !this.name ? this.name : sourceFor(this.name); // a wildcard sends from loopback
    if (this.type === SOCK_DGRAM && from?.port && target.remote && target.remote.port !== from.port) return data.length; // connected to another: dropped
    if (this.stream && !data.length) return 0; // nothing for the reader, who would take it for the end
    // A stream takes what fits; other sockets a whole message or nothing.
    const room = this.stream ? QUEUE_BYTES - target.queued : data.length;
    if ((this.stream && room <= 0) || !target.deliver({ data: this.stream ? data.slice(0, room) : data.slice(), fds, from })) this.wait(flags, this.sendTimeout);
    for (const d of fds) d.refs++; // in flight
    return Math.min(room, data.length);
  }

  /**
   * Receive up to `len` bytes: { data, fds, from, truncated }, or block.
   * A stream collects across messages up to the first that carries
   * descriptors after the first byte.
   */
  recv(len, flags) {
    if (!this.queue.length) {
      if (this.stream && !this.peer) throw errno(E.ENOTCONN);
      if (this.readShut || this.peerShut || (this.peer ? this.peer.dead : this.type !== SOCK_DGRAM)) return { data: new Uint8Array(0), fds: [], from: null };
      this.wait(flags, this.recvTimeout);
    }
    const peek = (flags & MSG_PEEK) !== 0;
    if (!this.stream) {
      const m = this.queue[0];
      if (!peek) { this.queue.shift(); this.queued -= m.data.length; this.k.changed(); }
      return { data: m.data.subarray(0, len), fds: peek ? [] : m.fds, from: m.from, truncated: m.data.length > len, size: m.data.length };
    }
    const parts = [], fds = [];
    let n = 0;
    for (const m of this.queue) {
      if (n === len || (m.fds.length && n)) break; // descriptors start a read of their own
      const take = Math.min(m.data.length, len - n);
      parts.push(m.data.subarray(0, take));
      fds.push(...m.fds);
      n += take;
    }
    if (!peek) {
      for (let left = n; left;) {
        const m = this.queue[0];
        m.fds = [];
        if (m.data.length <= left) { left -= m.data.length; this.queue.shift(); } else { m.data = m.data.subarray(left); left = 0; }
      }
      this.queued -= n;
      this.k.changed();
    }
    const data = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { data.set(p, o); o += p.length; }
    return { data, fds: peek ? [] : fds, from: null };
  }

  ioctl(k, req, arg) {
    if (req !== 0x541b /* FIONREAD */) throw errno(E.ENOTTY);
    k.copyOut(arg, new Uint8Array(new Uint32Array([this.stream ? this.queued : this.queue[0]?.data.length ?? 0]).buffer));
    return 0;
  }

  read(k, len) { return this.recv(len, 0).data; }
  write(k, bytes) { return this.send(bytes, [], 0); }

  /** Bytes from a Remote peer, queued whatever the queue holds: the network does not wait. */
  arrive(data) {
    if (this.readShut) return;
    this.queue.push({ data, fds: [], from: null });
    this.queued += data.length;
    this.k.changed();
  }

  poll() {
    if (this.backlog) return this.backlog.length ? POLLIN : 0;
    if (this.connecting) return 0;
    if (this.error) return POLLOUT | POLLERR | POLLHUP;
    const dead = this.peer?.dead, eof = dead || this.peerShut || this.readShut;
    let r = 0;
    if (this.queue.length || eof) r |= POLLIN;
    if (dead || (this.readShut && this.writeShut)) r |= POLLHUP;
    if (eof) r |= POLLRDHUP;
    if (dead || (this.peer && !this.writeShut && this.peer.queued < QUEUE_BYTES)) r |= POLLOUT; // a dead peer fails writes at once
    if (!this.peer && this.type === SOCK_DGRAM) r |= POLLOUT; // an unconnected datagram socket can send
    return r;
  }

  shutdown(how) {
    if (this.stream && !this.peer && !this.backlog) throw errno(E.ENOTCONN);
    if (how === 0 || how === 2) this.readShut = true;
    if (how === 1 || how === 2) { this.writeShut = true; if (this.peer) this.peer.peerShut = true; }
    this.k.changed();
  }

  stat() { return { mode: S_IFSOCK | 0o777, size: 0, ino: 0, dev: 8 }; }

  release(k) {
    this.dead = true;
    if (this.peer instanceof Remote) this.peer.close();
    for (const m of this.queue) for (const d of m.fds) if (--d.refs === 0) d.release(k);
    this.queue = [];
    for (const s of this.backlog ?? []) s.release(k);
    if (this.family !== AF_UNIX) k.ports.unbind(this);
    else if (this.name?.startsWith('\0')) k.unixNames.delete(this.name);
    else if (this.name && this.node?.socket === this) this.node.socket = null;
    k.changed();
  }
}

/**
 * The far end of a stream that leaves the guest (step 7.3): what the
 * socket sends goes to `link`, the connection the embedder's connect()
 * made, and what arrives on it goes to the socket. It never fills, so the
 * socket can always write. While it is open the kernel counts it as
 * pending work: the host may still deliver to it.
 */
export class Remote {
  constructor(k, so) {
    this.k = k;
    this.link = null;
    this.name = so.remote;
    this.queued = 0;
    this.dead = false;
    k.pending++;
  }
  deliver(msg) { this.link?.write(msg.data); return true; }
  /** The socket's shutdown(SHUT_WR). */
  set peerShut(v) { if (v) this.link?.end(); }
  /** The connection ended, or the socket did. */
  close() {
    if (this.dead) return;
    this.dead = true;
    this.link?.close();
    this.k.pending--;
    this.k.changed();
  }
}

/**
 * Connect stream socket `so` to `a`, outside the guest, through
 * `connect(address, events)` (Kernel's opts.connect). The socket waits in
 * `connecting` until the connection is made, then has a Remote for its
 * peer, or fails, with the errno in `error`.
 */
export function connectOut(k, so, a, connect) {
  const state = so.connecting = {};
  const remote = new Remote(k, so);
  const events = {
    data: (b) => so.arrive(b),
    end: () => { so.peerShut = true; k.changed(); },
    close: () => remote.close(),
  };
  // The socket's state changes before the pending count drops, so the run loop sees the result.
  const done = () => { if (so.connecting === state) so.connecting = null; k.changed(); };
  Promise.resolve().then(() => connect(unmapped(a), events)).then((link) => {
    remote.link = link;
    done();
    if (so.dead) remote.close(); else so.peer = remote;
  }, (e) => {
    so.error = typeof e === 'number' ? e : E.ECONNREFUSED;
    done();
    remote.close();
  });
}

/** A connected pair (socketpair, or connect and accept). */
export function connectPair(a, b) {
  a.peer = b;
  b.peer = a;
}

/** The sockaddr of a socket of `family` for address `name` (null: unnamed). */
export function encodeAddress(family, name) {
  if (family !== AF_UNIX) return encodeInet(family, name ?? { family, ip: family === AF_INET ? ANY4 : ANY6, port: 0 });
  const bytes = new TextEncoder().encode(name ?? '');
  const b = new Uint8Array(2 + bytes.length + (name && !name.startsWith('\0') ? 1 : 0));
  b[0] = AF_UNIX;
  b.set(bytes, 2);
  return b;
}

/** The address in a sockaddr for a socket of `family`: for AF_UNIX a path, or '\0' and an abstract name. */
export function decodeAddress(family, b) {
  const got = b.length < 2 ? -1 : b[0] | (b[1] << 8);
  if (family !== AF_UNIX) {
    if (got !== family) throw errno(got === AF_INET || got === AF_INET6 ? E.EAFNOSUPPORT : E.EINVAL);
    if (b.length < (family === AF_INET ? 16 : 24)) throw errno(E.EINVAL);
    const port = (b[2] << 8) | b[3];
    return { family, ip: family === AF_INET ? [...b.subarray(4, 8)].join('.') : v6Text(b.subarray(8, 24)), port };
  }
  if (got !== AF_UNIX) throw errno(E.EINVAL);
  const path = b.subarray(2);
  if (!path.length) throw errno(E.EINVAL);
  if (path[0] === 0) return '\0' + new TextDecoder().decode(path.subarray(1));
  const end = path.indexOf(0);
  return new TextDecoder().decode(end < 0 ? path : path.subarray(0, end));
}

// ---- internet addresses (step 7.1) ----
//
// An internet address is { family, ip, port }, the ip as text: dotted for
// IPv4, eight groups of hex digits without shortening for IPv6, so equal
// addresses have equal text. An IPv4 address seen by an IPv6 socket is
// mapped (::ffff:a.b.c.d).

const ANY4 = '0.0.0.0', ANY6 = '0:0:0:0:0:0:0:0', MAPPED = '0:0:0:0:0:ffff:';

function v6Text(b) {
  const g = [];
  for (let i = 0; i < 16; i += 2) g.push(((b[i] << 8) | b[i + 1]).toString(16));
  return g.join(':');
}

function encodeInet(family, a) {
  const b = new Uint8Array(family === AF_INET ? 16 : 28);
  if (a.family !== family) a = family === AF_INET6 ? mapped(a) : a;
  b[0] = family;
  b[2] = a.port >> 8;
  b[3] = a.port & 0xff;
  if (family === AF_INET) b.set(a.ip.split('.').map(Number), 4);
  else a.ip.split(':').forEach((g, i) => { const n = parseInt(g, 16); b[8 + 2 * i] = n >> 8; b[9 + 2 * i] = n & 0xff; });
  return b;
}

/** An IPv4 address as an IPv6 socket sees it. */
function mapped(a) {
  const [w, x, y, z] = a.ip.split('.').map(Number);
  return { family: AF_INET6, ip: MAPPED + ((w << 8) | x).toString(16) + ':' + ((y << 8) | z).toString(16), port: a.port };
}

/** An IPv4-mapped IPv6 address as IPv4; any other address as it is. */
function unmapped(a) {
  if (a.family !== AF_INET6 || !a.ip.startsWith(MAPPED)) return a;
  const [hi, lo] = a.ip.slice(MAPPED.length).split(':').map((g) => parseInt(g, 16));
  return { family: AF_INET, ip: [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.'), port: a.port };
}

const isAny = (a) => a.ip === (a.family === AF_INET ? ANY4 : ANY6);

/** Whether connecting to `a` stays in the guest: a loopback or wildcard address. */
export function isLocal(a) {
  a = unmapped(a);
  return isAny(a) || (a.family === AF_INET ? a.ip.startsWith('127.') : a.ip === '0:0:0:0:0:0:0:1');
}

/**
 * The address a connection to `a` comes from: for a local address, `a`
 * itself or loopback for a wildcard; for one outside, the guest's own
 * address there (QEMU's user networking's, which programs may recognise).
 */
export function sourceFor(a) {
  if (!isLocal(a)) return { ...a, ip: a.family === AF_INET ? '10.0.2.15' : 'fec0:0:0:0:0:0:0:15' };
  return isAny(a) ? { ...a, ip: a.family === AF_INET ? '127.0.0.1' : '0:0:0:0:0:0:0:1' } : { ...a };
}

/** A datagram to a port nobody has bound is dropped, as UDP does. */
export const NOWHERE = { dead: false, queued: 0, deliver: () => true };

/** The bound internet sockets, by protocol and port. */
export class Ports {
  constructor() {
    this.bound = new Map(); // `${type}/${port}` -> sockets
    this.next = 32768;      // the next ephemeral port (net.ipv4.ip_local_port_range)
  }

  /** Bind socket `so` to local address `a`; port 0 takes a free ephemeral port. */
  bind(so, a) {
    if (!a.port) {
      for (let tries = 0; ; tries++) {
        if (tries === 28232) throw errno(E.EADDRINUSE);
        const port = this.next;
        this.next = port === 60999 ? 32768 : port + 1;
        if (!this.bound.has(`${so.type}/${port}`)) { a = { ...a, port }; break; }
      }
    }
    const key = `${so.type}/${a.port}`, list = this.bound.get(key) ?? [];
    if (list.some((o) => overlap(o, so, a))) throw errno(E.EADDRINUSE);
    so.name = a;
    list.push(so);
    this.bound.set(key, list);
  }

  unbind(so) {
    const key = `${so.type}/${so.name?.port}`, list = this.bound.get(key);
    if (!list) return;
    const rest = list.filter((o) => o !== so);
    if (rest.length) this.bound.set(key, rest); else this.bound.delete(key);
  }

  /** The socket of `type` that address `a` reaches, preferring one bound to it over a wildcard; or null. */
  find(type, a) {
    a = unmapped(a);
    const list = this.bound.get(`${type}/${a.port}`) ?? [];
    const takes = (o) => (o.family === a.family || (a.family === AF_INET && !o.v6only)) && !o.dead;
    return list.find((o) => takes(o) && unmapped(o.name).ip === a.ip && unmapped(o.name).family === a.family)
      ?? list.find((o) => takes(o) && isAny(o.name)) ?? null;
  }
}

/** Whether socket `so` binding `a` would clash with bound socket `o`. */
function overlap(o, so, a) {
  const x = unmapped(o.name), y = unmapped(a);
  if (x.family === y.family) return x.ip === y.ip || isAny(x) || isAny(y);
  // IPv4 and IPv6: only an IPv6 wildcard that also takes IPv4 clashes.
  const six = x.family === AF_INET6 ? o : so, sixAddress = x.family === AF_INET6 ? x : y;
  return isAny(sixAddress) && !six.v6only;
}

export const isSocketNode = (node) => (node.mode & S_IFMT) === S_IFSOCK;
