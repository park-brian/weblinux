// System calls on sockets (sockets.js).
// Methods of Kernel (kernel.js).

import { wakeAt } from '../events.js';
import {
  Socket, NOWHERE, connectOut, connectPair, encodeAddress, decodeAddress, isLocal, sourceFor, isSocketNode, S_IFSOCK, QUEUE_BYTES, AF_UNIX, AF_INET,
  AF_INET6, SOCK_STREAM, SOCK_DGRAM, SOCK_SEQPACKET, MSG_PEEK, MSG_WAITALL,
} from '../sockets.js';
import * as E from '../errno.js';
import { BLOCK, Errno, errno, O_NONBLOCK, POLLIN, POLLOUT, POLLERR, POLLHUP, POLLNVAL } from '../files.js';
import * as S from '../signals.js';
import { Inode } from '../vfs.js';
import { O_CLOEXEC, u32le, concat, encoder, earliest } from '../abi.js';

const SO_RCVTIMEO = 20, SO_SNDTIMEO = 21;

export class SocketCalls {
  socket(fd) {
    const f = this.fd(fd);
    if (!(f instanceof Socket)) throw errno(E.ENOTSOCK);
    return f;
  }

  /** A new socket from socket(2)'s domain, type (with SOCK_NONBLOCK and SOCK_CLOEXEC) and protocol. */
  newSocket(domain, type, protocol = 0) {
    const kind = type & 0xf;
    if (type & ~(0xf | O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    if (domain === AF_UNIX) {
      if (![SOCK_STREAM, SOCK_DGRAM, SOCK_SEQPACKET].includes(kind)) throw errno(E.ESOCKTNOSUPPORT);
    } else if (domain === AF_INET || domain === AF_INET6) {
      if (kind !== SOCK_STREAM && kind !== SOCK_DGRAM) throw errno(E.ESOCKTNOSUPPORT);
      if (protocol && protocol !== (kind === SOCK_STREAM ? 6 /* TCP */ : 17 /* UDP */)) throw errno(E.EPROTONOSUPPORT);
    } else throw errno(E.EAFNOSUPPORT);
    return new Socket(this, kind, type & O_NONBLOCK, domain);
  }

  sysSocket(domain, type, protocol) {
    return this.allocFd(this.newSocket(domain, type, protocol), 0, (type & O_CLOEXEC) !== 0);
  }

  sysSocketpair(domain, type, sv) {
    if (domain !== AF_UNIX) throw errno(domain === AF_INET || domain === AF_INET6 ? E.EOPNOTSUPP : E.EAFNOSUPPORT);
    const a = this.newSocket(domain, type), b = this.newSocket(domain, type);
    connectPair(a, b);
    const fa = this.allocFd(a, 0, (type & O_CLOEXEC) !== 0), fb = this.allocFd(b, 0, (type & O_CLOEXEC) !== 0);
    this.copyOut(sv, concat(u32le(fa), u32le(fb)));
    return 0;
  }

  /** The address at addr for socket so. */
  address(so, addr, len) {
    return decodeAddress(so.family, this.copyIn(addr, Math.min(len, 128)));
  }

  /** The socket bound to address `name`, or throw ECONNREFUSED; for an internet datagram, NOWHERE. */
  boundSocket(so, name) {
    if (so.family !== AF_UNIX) {
      const to = this.ports.find(so.type, name);
      if (!to && so.type === SOCK_STREAM) throw errno(E.ECONNREFUSED);
      return to ?? NOWHERE;
    }
    if (name.startsWith('\0')) {
      const to = this.unixNames.get(name);
      if (!to) throw errno(E.ECONNREFUSED);
      return to;
    }
    const node = this.lookup(this.resolve(name));
    if (!isSocketNode(node)) throw errno(E.ECONNREFUSED);
    if (!node.socket || node.socket.dead) throw errno(E.ECONNREFUSED);
    return node.socket;
  }

  /** Bind an internet socket that has no name yet to a wildcard (or `local`) address and a free port. */
  autobind(so, local = null) {
    if (so.family === AF_UNIX || so.name) return;
    this.ports.bind(so, local ?? decodeAddress(so.family, encodeAddress(so.family, null)));
  }

  sysBind(fd, addr, len) {
    const so = this.socket(fd);
    if (so.name !== null) throw errno(E.EINVAL);
    const name = this.address(so, addr, len);
    if (so.family !== AF_UNIX) {
      if (!isLocal(name)) throw errno(E.EADDRNOTAVAIL);
      this.ports.bind(so, name);
      return 0;
    }
    if (name.startsWith('\0')) {
      if (this.unixNames.has(name)) throw errno(E.EADDRINUSE);
      this.unixNames.set(name, so);
    } else {
      const path = this.resolve(name);
      if (this.fs.walk(path, false).node) throw errno(E.EADDRINUSE);
      so.node = this.fs.add(path, new Inode(this.fs, S_IFSOCK | (0o777 & ~this.proc.umask)));
      so.node.socket = so;
    }
    so.name = name;
    return 0;
  }

  sysListen(fd) {
    const so = this.socket(fd);
    if (so.type === SOCK_DGRAM) throw errno(E.EOPNOTSUPP);
    if (so.peer) throw errno(E.EINVAL);
    this.autobind(so);
    so.backlog ??= [];
    return 0;
  }

  sysConnect(fd, addr, len) {
    const so = this.socket(fd);
    if (so.waiting) { // a blocking connect out, run again until it is made or fails
      if (so.connecting) return this.block();
      so.waiting = false;
      if (so.error) { const e = so.error; so.error = 0; throw errno(e); }
      return 0;
    }
    if (so.connecting) throw errno(E.EALREADY);
    const name = this.address(so, addr, len);
    if (so.peer && so.type !== SOCK_DGRAM) throw errno(E.EISCONN);
    if (so.family !== AF_UNIX && !isLocal(name)) {
      if (!this.connectOut || so.type !== SOCK_STREAM) throw errno(E.ENETUNREACH);
      this.autobind(so, { ...sourceFor(name), port: 0 });
      so.remote = name;
      connectOut(this, so, name, this.connectOut);
      if (so.flags & O_NONBLOCK) throw errno(E.EINPROGRESS);
      so.waiting = true;
      return this.block();
    }
    const target = this.boundSocket(so, name);
    if (target !== NOWHERE && target.type !== so.type) throw errno(E.EPROTOTYPE);
    this.autobind(so, so.family === AF_UNIX ? null : { ...sourceFor(name), port: 0 });
    so.remote = so.family === AF_UNIX ? null : name;
    if (so.type === SOCK_DGRAM) { so.peer = target; return 0; }
    if (!target.backlog) throw errno(E.ECONNREFUSED);
    const server = new Socket(this, so.type, 0, target.family); // the end accept returns
    server.name = so.family === AF_UNIX ? target.name : { ...sourceFor(name), port: target.name.port };
    server.remote = so.family === AF_UNIX ? null : so.name;
    server.pid = target.pid; // SO_PEERCRED names the listener
    connectPair(so, server);
    target.backlog.push(server);
    this.changed();
    // Connected at once; a non-blocking internet socket reports it as Linux does, through poll and SO_ERROR.
    if (so.family !== AF_UNIX && so.flags & O_NONBLOCK) throw errno(E.EINPROGRESS);
    return 0;
  }

  sysAccept(fd, addr, lenPtr, flags) {
    const so = this.socket(fd);
    if (!so.backlog) throw errno(E.EINVAL);
    if (flags & ~(O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    if (!so.backlog.length) so.wait(0, so.recvTimeout);
    const conn = so.backlog.shift();
    conn.flags |= flags & O_NONBLOCK;
    const nfd = this.allocFd(conn, 0, (flags & O_CLOEXEC) !== 0);
    if (addr > 0) this.putAddress(conn, conn.remote ?? conn.peer.name, addr, lenPtr);
    return nfd;
  }

  /** Write socket so's sockaddr for `name` to addr, as much as *lenPtr allows, and its length to *lenPtr. */
  putAddress(so, name, addr, lenPtr) {
    if (addr <= 0) return 0;
    const b = encodeAddress(so.family, name);
    const room = new DataView(this.copyIn(lenPtr, 4).buffer).getUint32(0, true);
    this.copyOut(addr, b.subarray(0, Math.min(room, b.length)));
    this.copyOut(lenPtr, u32le(b.length));
    return 0;
  }

  /** Where a datagram socket's message goes: the address at addr, if given. */
  destination(so, addr, len) {
    if (addr <= 0 || so.type !== SOCK_DGRAM) return null;
    const name = this.address(so, addr, len);
    if (so.family !== AF_UNIX && !isLocal(name)) throw errno(E.ENETUNREACH);
    this.autobind(so);
    return this.boundSocket(so, name);
  }

  sysSendto(fd, buf, len, flags, addr, alen) {
    const so = this.socket(fd);
    return so.send(this.copyIn(buf, len), [], flags, this.destination(so, addr, alen));
  }

  sysRecvfrom(fd, buf, len, flags, addr, lenPtr) {
    const so = this.socket(fd);
    if (so.stream && flags & MSG_WAITALL && !(flags & MSG_PEEK)) return this.transfer(len, (done) => {
      const { data } = so.recv(len - done, flags);
      this.copyOut(buf + done, data);
      return data.length;
    });
    const m = so.recv(len, flags);
    this.copyOut(buf, m.data);
    if (addr > 0) this.putAddress(so, m.from, addr, lenPtr);
    for (const d of m.fds) if (--d.refs === 0) d.release(this); // no room for descriptors: they are closed
    return flags & 0x20 /* MSG_TRUNC */ && m.size !== undefined ? m.size : m.data.length;
  }

  sysSendmsg(fd, msgPtr, flags) {
    const so = this.socket(fd);
    const dv = new DataView(this.copyIn(msgPtr, 56).buffer);
    const name = Number(dv.getBigUint64(0, true)), namelen = dv.getUint32(8, true);
    const vecs = this.iovecs(Number(dv.getBigUint64(16, true)), Number(dv.getBigUint64(24, true)));
    const ctl = Number(dv.getBigUint64(32, true)), ctllen = Number(dv.getBigUint64(40, true));
    const fds = [];
    if (ctl > 0 && ctllen >= 16) {
      const c = this.copyIn(ctl, ctllen), cv = new DataView(c.buffer);
      for (let off = 0; off + 16 <= ctllen;) {
        const clen = Number(cv.getBigUint64(off, true));
        if (clen < 16 || off + clen > ctllen) throw errno(E.EINVAL);
        if (cv.getInt32(off + 8, true) === 1 && cv.getInt32(off + 12, true) === 1) // SOL_SOCKET, SCM_RIGHTS
          for (let i = off + 16; i + 4 <= off + clen; i += 4) fds.push(this.fd(cv.getInt32(i, true)));
        off += (clen + 7) & ~7;
      }
    }
    const to = this.destination(so, name, namelen);
    return so.send(concat(...vecs.map(([b, l]) => (l ? this.copyIn(b, l) : new Uint8Array(0)))), fds, flags, to);
  }

  sysRecvmsg(fd, msgPtr, flags) {
    const MSG_CTRUNC = 8, MSG_CMSG_CLOEXEC = 0x40000000;
    const so = this.socket(fd);
    const b = this.copyIn(msgPtr, 56), dv = new DataView(b.buffer);
    const vecs = this.iovecs(Number(dv.getBigUint64(16, true)), Number(dv.getBigUint64(24, true)));
    const m = so.recv(vecs.reduce((n, [, l]) => n + l, 0), flags);
    let o = 0;
    for (const [base, len] of vecs) {
      if (o >= m.data.length) break;
      const n = Math.min(len, m.data.length - o);
      this.copyOut(base, m.data.subarray(o, o + n));
      o += n;
    }
    let msgFlags = m.truncated ? 0x20 : 0;
    const name = Number(dv.getBigUint64(0, true));
    if (name > 0) {
      const a = encodeAddress(so.family, m.from);
      this.copyOut(name, a.subarray(0, Math.min(dv.getUint32(8, true), a.length)));
      dv.setUint32(8, a.length, true);
    }
    const ctl = Number(dv.getBigUint64(32, true)), room = Number(dv.getBigUint64(40, true));
    let used = 0;
    if (m.fds.length) {
      const fit = ctl > 0 && room >= 20 ? Math.min(m.fds.length, Math.floor((room - 16) / 4)) : 0;
      if (fit < m.fds.length) msgFlags |= MSG_CTRUNC;
      const nums = m.fds.slice(0, fit).map((d) => this.allocFd(d, 0, (flags & MSG_CMSG_CLOEXEC) !== 0));
      for (const d of m.fds) if (--d.refs === 0) d.release(this); // the reference in flight
      if (fit) {
        const c = new Uint8Array(16 + 4 * fit), cv = new DataView(c.buffer);
        cv.setBigUint64(0, BigInt(c.length), true);
        cv.setInt32(8, 1, true);
        cv.setInt32(12, 1, true);
        nums.forEach((n, i) => cv.setInt32(16 + 4 * i, n, true));
        this.copyOut(ctl, c);
        used = (c.length + 7) & ~7;
      }
    }
    dv.setBigUint64(40, BigInt(Math.min(used, room)), true);
    dv.setInt32(48, msgFlags, true);
    this.copyOut(msgPtr, b);
    return flags & 0x20 && m.size !== undefined ? m.size : m.data.length;
  }

  /**
   * sendmmsg and recvmmsg: `one` for each mmsghdr (a msghdr and its msg_len)
   * while it succeeds, waiting only for the first (as with MSG_WAITFORONE:
   * a wait after some went would run the call again from the start).
   * Returns how many went, or the first one's error.
   */
  mmsg(fd, vec, n, flags, one) {
    let done = 0;
    for (; done < Math.min(n, 1024); done++) {
      let len;
      try {
        len = one(fd, vec + 64 * done, done ? flags | 0x40 /* MSG_DONTWAIT */ : flags);
      } catch (e) {
        if (done && (e === BLOCK || e instanceof Errno)) break;
        throw e;
      }
      this.copyOut(vec + 64 * done + 56, u32le(len));
    }
    return done;
  }

  sysGetsockopt(fd, level, opt, val, lenPtr) {
    const so = this.socket(fd);
    const SO_TYPE = 3, SO_ERROR = 4, SO_SNDBUF = 7, SO_RCVBUF = 8, SO_LINGER = 13, SO_PEERCRED = 17, SO_ACCEPTCONN = 30, SO_PROTOCOL = 38, SO_DOMAIN = 39;
    let out = so.options.get(`${level} ${opt}`) ?? (level === 1 && opt === SO_LINGER ? new Uint8Array(8) : u32le(0));
    if (level === 1 /* SOL_SOCKET */) {
      switch (opt) {
        case SO_TYPE: out = u32le(so.type); break;
        case SO_SNDBUF: case SO_RCVBUF: out = u32le(QUEUE_BYTES); break;
        case SO_PEERCRED: if (!so.peer) throw errno(E.ENOTCONN); out = concat(u32le(so.peer.pid), u32le(0), u32le(0)); break;
        case SO_ACCEPTCONN: out = u32le(so.backlog ? 1 : 0); break;
        case SO_PROTOCOL: out = u32le(so.family === AF_UNIX ? 0 : so.type === SOCK_STREAM ? 6 : 17); break;
        case SO_DOMAIN: out = u32le(so.family); break;
        case SO_ERROR: out = u32le(so.error); so.error = 0; break;
      }
    } else if (so.family === AF_UNIX || ![0 /* IP */, 6 /* TCP */, 17 /* UDP */, 41 /* IPV6 */].includes(level)) {
      throw errno(E.ENOPROTOOPT);
    } else if (level === 41 && opt === 26 /* IPV6_V6ONLY */) out = u32le(so.v6only ? 1 : 0);
    const room = new DataView(this.copyIn(lenPtr, 4).buffer).getUint32(0, true);
    this.copyOut(val, out.subarray(0, Math.min(room, out.length)));
    this.copyOut(lenPtr, u32le(Math.min(room, out.length)));
    return 0;
  }

  /** Options are accepted without effect, but IPV6_V6ONLY. */
  sysSetsockopt(fd, level, opt, val, len) {
    const so = this.socket(fd);
    if (level === 41 && opt === 26 && so.family === AF_INET6) {
      if (so.name) throw errno(E.EINVAL);
      so.v6only = len >= 4 && new DataView(this.copyIn(val, 4).buffer).getInt32(0, true) !== 0;
    }
    // Options change nothing but the timeouts, and are read back as they were set.
    if (len < 0 || len > 256) return 0;
    const bytes = this.copyIn(val, len);
    if (level === 1 && (opt === SO_RCVTIMEO || opt === SO_SNDTIMEO)) {
      if (len < 16) throw errno(E.EINVAL);
      const dv = new DataView(bytes.buffer), ms = Number(dv.getBigInt64(0, true)) * 1000 + Number(dv.getBigInt64(8, true)) / 1000;
      so[opt === SO_RCVTIMEO ? 'recvTimeout' : 'sendTimeout'] = Math.max(0, ms);
    }
    so.options.set(`${level} ${opt}`, bytes);
    return 0;
  }

  pollOne(fd, events) {
    const slot = this.fds.get(fd);
    if (!slot) return POLLNVAL;
    return slot.d.poll() & (events | POLLERR | POLLHUP);
  }

  sysPoll(fdsPtr, n, timeout) {
    return this.doPoll(fdsPtr, n, timeout < 0 ? undefined : timeout);
  }

  sysPpoll(fdsPtr, n, tsPtr, maskPtr) {
    return this.doPoll(fdsPtr, n, tsPtr > 0 ? this.readTimespec(tsPtr) : undefined, maskPtr);
  }

  doPoll(fdsPtr, n, timeout, maskPtr = 0) {
    if (n < 0 || n > 1024) throw errno(E.EINVAL);
    const b = this.copyIn(fdsPtr, n * 8);
    const dv = new DataView(b.buffer);
    let ready = 0;
    for (let i = 0; i < n; i++) {
      const fd = dv.getInt32(i * 8, true);
      const rev = fd < 0 ? 0 : this.pollOne(fd, dv.getInt16(i * 8 + 4, true));
      dv.setInt16(i * 8 + 6, rev, true);
      if (rev) ready++;
    }
    if (ready || timeout === 0) { this.copyOut(fdsPtr, b); return ready; }
    this.tempMask(maskPtr);
    const until = timeout === undefined ? undefined : this.deadline(timeout);
    if (until !== undefined && this.now() >= until) { this.copyOut(fdsPtr, b); return 0; }
    const fds = Array.from({ length: n }, (_, i) => this.fds.get(dv.getInt32(i * 8, true))?.d).filter(Boolean);
    return this.block(earliest(until, wakeAt(fds)));
  }

  /** ppoll and pselect6 run with a temporary signal mask, restored after any handler. */
  tempMask(maskPtr) {
    if (maskPtr <= 0) return;
    const t = this.task;
    const c = (t.call ??= {});
    if (c.savedMask === undefined) { c.savedMask = t.sigmask; t.sigmask = this.readU64(maskPtr) & ~S.UNBLOCKABLE; }
  }

  sysSelect(n, rPtr, wPtr, ePtr, tPtr, pselect, sigPtr = 0) {
    if (n < 0 || n > 1024) throw errno(E.EINVAL);
    const bytes = Math.ceil(n / 64) * 8;
    const sets = [rPtr, wPtr, ePtr].map((p) => (p > 0 ? this.copyIn(p, bytes) : null));
    const out = sets.map((s) => (s ? new Uint8Array(s.length) : null));
    let ready = 0;
    for (let fd = 0; fd < n; fd++) {
      const want = sets.map((s) => s && (s[fd >> 3] >> (fd & 7)) & 1);
      if (!want.some(Boolean)) continue;
      const rev = this.pollOne(fd, POLLIN | POLLOUT);
      if (rev & POLLNVAL) throw errno(E.EBADF);
      const got = [rev & (POLLIN | POLLHUP | POLLERR), rev & (POLLOUT | POLLERR), 0];
      for (let i = 0; i < 3; i++) if (want[i] && got[i]) { out[i][fd >> 3] |= 1 << (fd & 7); ready++; }
    }
    let timeout;
    if (tPtr > 0) {
      const dv = new DataView(this.copyIn(tPtr, 16).buffer);
      timeout = Number(dv.getBigInt64(0, true)) * 1000 + Number(dv.getBigInt64(8, true)) / (pselect ? 1e6 : 1e3);
    }
    const finish = () => { [rPtr, wPtr, ePtr].forEach((p, i) => { if (p > 0) this.copyOut(p, out[i]); }); return ready; };
    if (ready || timeout === 0) return finish();
    if (pselect && sigPtr > 0) {
      const dv = new DataView(this.copyIn(sigPtr, 16).buffer);
      this.tempMask(Number(dv.getBigUint64(0, true)));
    }
    const until = timeout === undefined ? undefined : this.deadline(timeout);
    if (until !== undefined && this.now() >= until) return finish();
    const fds = [];
    for (let fd = 0; fd < n; fd++) if (sets.some((s) => s && (s[fd >> 3] >> (fd & 7)) & 1)) fds.push(this.fds.get(fd)?.d);
    return this.block(earliest(until, wakeAt(fds.filter(Boolean))));
  }

  sysGetcwd(buf, len) {
    if (!this.fs.stat(this.proc.cwd)) throw errno(E.ENOENT); // removed
    const b = encoder.encode(this.proc.cwd + '\0');
    if (b.length > len) throw errno(E.ERANGE);
    this.copyOut(buf, b);
    return b.length;
  }

  sysChdir(path) {
    const p = this.resolve(path);
    if (!this.lookup(p).isDir) throw errno(E.ENOTDIR);
    this.proc.cwd = this.realpath(p);
    return 0;
  }
}
