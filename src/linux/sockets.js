// Local (AF_UNIX) sockets (step 6.4): stream, datagram and seqpacket, made
// by socketpair or by socket, bind, listen, connect and accept, with names
// in the filesystem (a socket inode) or the abstract namespace. Descriptors
// travel with SCM_RIGHTS.
//
// Data goes into the peer's queue of messages: { data, fds, from }. A
// stream reads across message boundaries (descriptors come with the first
// byte of the message that carried them); datagram and seqpacket sockets
// read one message at a time. Readiness is poll's (files.js), so poll,
// select and epoll see sockets like any other descriptor.

import * as E from './errno.js';
import { OpenFile, BLOCK, errno, O_NONBLOCK, POLLIN, POLLOUT, POLLHUP, S_IFMT } from './files.js';

export const SOCK_STREAM = 1, SOCK_DGRAM = 2, SOCK_SEQPACKET = 5;
export const S_IFSOCK = 0o140000;
export const POLLRDHUP = 0x2000;
export const MSG_PEEK = 2, MSG_TRUNC = 0x20, MSG_DONTWAIT = 0x40, MSG_WAITALL = 0x100, MSG_NOSIGNAL = 0x4000;
export const QUEUE_BYTES = 212992; // net.core.wmem_default, as Linux reports SO_SNDBUF

export class UnixSocket extends OpenFile {
  constructor(k, type, flags) {
    super(flags | 2 /* O_RDWR */);
    this.k = k;
    this.type = type;
    this.queue = [];      // messages to read: { data, fds, from (the sender's address) }
    this.queued = 0;      // bytes in queue
    this.peer = null;     // the connected socket
    this.name = null;     // bound address: a path, or '\0' and an abstract name
    this.backlog = null;  // listening: sockets connected and not yet accepted
    this.readShut = false;
    this.writeShut = false;
    this.peerShut = false; // the peer will send no more
    this.dead = false;     // released
    this.pid = k.task?.proc.pid ?? 0; // SO_PEERCRED
    this.ino = k.nextIno++;
  }
  get stream() { return this.type === SOCK_STREAM; }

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
    const target = to ?? this.peer;
    if (this.writeShut || (this.stream && this.peer?.dead)) {
      if (!(flags & MSG_NOSIGNAL)) this.k.signalTask(this.k.task, 13);
      throw errno(E.EPIPE);
    }
    if (!target) throw errno(this.stream || this.type === SOCK_SEQPACKET ? E.ENOTCONN : E.EDESTADDRREQ);
    if (target.dead) throw errno(this.stream ? E.EPIPE : E.ECONNREFUSED);
    if (!this.stream && data.length > QUEUE_BYTES) throw errno(E.EMSGSIZE);
    const from = this.name;
    // A stream takes what fits; other sockets a whole message or nothing.
    const room = this.stream ? QUEUE_BYTES - target.queued : data.length;
    if ((this.stream && room <= 0) || !target.deliver({ data: this.stream ? data.slice(0, room) : data.slice(), fds, from })) {
      if (flags & MSG_DONTWAIT || this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      throw BLOCK;
    }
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
      if (this.readShut || this.peerShut || (this.peer ? this.peer.dead : this.type !== SOCK_DGRAM)) return { data: new Uint8Array(0), fds: [], from: null };
      if (flags & MSG_DONTWAIT || this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      throw BLOCK;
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

  read(k, len) { return this.recv(len, 0).data; }
  write(k, bytes) { return this.send(bytes, [], 0); }

  poll() {
    if (this.backlog) return this.backlog.length ? POLLIN : 0;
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
    if (how === 0 || how === 2) this.readShut = true;
    if (how === 1 || how === 2) { this.writeShut = true; if (this.peer) this.peer.peerShut = true; }
    this.k.changed();
  }

  stat() { return { mode: S_IFSOCK | 0o777, size: 0, ino: 0, dev: 8 }; }

  release(k) {
    this.dead = true;
    for (const m of this.queue) for (const d of m.fds) if (--d.refs === 0) d.release(k);
    this.queue = [];
    for (const s of this.backlog ?? []) s.release(k);
    if (this.name?.startsWith('\0')) k.unixNames.delete(this.name);
    else if (this.name && this.node?.socket === this) this.node.socket = null;
    k.changed();
  }
}

/** A connected pair (socketpair, or connect and accept). */
export function connectPair(a, b) {
  a.peer = b;
  b.peer = a;
}

/** sockaddr_un for address `name` (null: unnamed). */
export function encodeAddress(name) {
  const bytes = new TextEncoder().encode(name ?? '');
  const b = new Uint8Array(2 + bytes.length + (name && !name.startsWith('\0') ? 1 : 0));
  b[0] = 1; // AF_UNIX
  b.set(bytes, 2);
  return b;
}

/** The name in a sockaddr_un: a path, or '\0' and an abstract name. */
export function decodeAddress(b) {
  if (b.length < 2 || (b[0] | (b[1] << 8)) !== 1) throw errno(E.EINVAL);
  const path = b.subarray(2);
  if (!path.length) throw errno(E.EINVAL);
  if (path[0] === 0) return '\0' + new TextDecoder().decode(path.subarray(1));
  const end = path.indexOf(0);
  return new TextDecoder().decode(end < 0 ? path : path.subarray(0, end));
}

export const isSocketNode = (node) => (node.mode & S_IFMT) === S_IFSOCK;
