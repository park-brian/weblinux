// Event descriptors (step 6.3): epoll, eventfd, timerfd and signalfd.
//
// They are built on the same readiness as poll: every description has
// poll(), which says what it is ready for now, and a call that must wait
// blocks until something changes (kernel.js retries it then). A description
// whose readiness changes with time alone, a timer, also has wakeAt(): the
// time it next may, which pollers take as a deadline.

import * as E from './errno.js';
import { OpenFile, RegularFile, Directory, BLOCK, errno, O_NONBLOCK, POLLIN, POLLOUT, POLLERR, POLLHUP, S_IFREG } from './files.js';

export const EPOLLET = 1 << 31, EPOLLONESHOT = 1 << 30;
const EPOLL_ALWAYS = POLLERR | POLLHUP;
const MAX_COUNT = (1n << 64n) - 2n;

/** fstat of an anonymous inode. */
const anon = () => ({ mode: S_IFREG | 0o600, size: 0, ino: 0, dev: 13 });
const wouldBlock = (d) => { if (d.flags & O_NONBLOCK) throw errno(E.EAGAIN); throw BLOCK; };

/** The earliest wakeAt() of `descs`, or undefined. */
export function wakeAt(descs) {
  let at;
  for (const d of descs) { const t = d.wakeAt?.(); if (t !== undefined && (at === undefined || t < at)) at = t; }
  return at;
}

/**
 * An epoll instance: an interest list of (description, fd) pairs, each with
 * the events it waits for and the 64 bits of data it reports. Level
 * triggered by default. With EPOLLET an item is reported again only when it
 * is ready for something new, or after anything changed (kernel.events):
 * Linux reports again at each write to a pipe, drained or not, and a
 * program using EPOLLET reads until EAGAIN, so a report too many costs one
 * read, where one too few would hang it. With EPOLLONESHOT an item is
 * disabled after one report, until EPOLL_CTL_MOD.
 * An item goes when its description's last descriptor is closed.
 */
export class Epoll extends OpenFile {
  anon = '[eventpoll]'; // /proc/<pid>/fd shows anon_inode:[eventpoll]
  constructor(flags, k) {
    super(flags);
    this.k = k;
    this.items = []; // { d, fd, events, data (BigInt), seen (events reported, for EPOLLET), at (kernel.events then) }
  }

  ctl(op, fd, d, events, data) {
    const ADD = 1, DEL = 2, MOD = 3;
    if (d === this) throw errno(E.EINVAL);
    if (d instanceof RegularFile || d instanceof Directory) throw errno(E.EPERM); // always ready
    const item = this.items.find((i) => i.fd === fd && i.d === d);
    if (op === ADD) {
      if (item) throw errno(E.EEXIST);
      this.items.push({ d, fd, events, data, seen: 0, at: -1 });
    } else if (op === DEL || op === MOD) {
      if (!item) throw errno(E.ENOENT);
      if (op === DEL) this.items.splice(this.items.indexOf(item), 1);
      else Object.assign(item, { events, data, seen: 0, at: -1 });
    } else throw errno(E.EINVAL);
  }

  /** Whether `item` is to be reported, with `rev` the events it is ready for. */
  due(item, rev, events) {
    return item.events & EPOLLET ? rev && (rev & ~item.seen || item.at !== events) : rev;
  }

  /** The items ready now, as [events, data] pairs, at most `max`, marking them reported; `events` is kernel.events. */
  collect(max, events) {
    const out = [];
    this.items = this.items.filter((i) => i.d.refs > 0);
    for (const item of this.items) {
      const rev = item.d.poll() & (item.events | EPOLL_ALWAYS);
      if (!this.due(item, rev, events) || out.length >= max) continue;
      out.push([rev, item.data]);
      item.seen = rev;
      item.at = events;
      if (item.events & EPOLLONESHOT) item.events &= EPOLLET | EPOLLONESHOT; // nothing more until EPOLL_CTL_MOD
    }
    return out;
  }

  poll() {
    return this.items.some((i) => i.d.refs > 0 && this.due(i, i.d.poll() & (i.events | EPOLL_ALWAYS), this.k.events)) ? POLLIN : 0;
  }
  wakeAt() { return wakeAt(this.items.map((i) => i.d)); }
  stat() { return anon(); }
}

/** An eventfd: a 64-bit counter that writes add to and reads take. */
export class EventFd extends OpenFile {
  anon = '[eventfd]'; // /proc/<pid>/fd shows anon_inode:[eventfd]
  constructor(value, flags, semaphore) {
    super(flags | 2 /* O_RDWR */);
    this.count = BigInt(value);
    this.semaphore = semaphore;
  }
  read(k, len) {
    if (len < 8) throw errno(E.EINVAL);
    if (!this.count) wouldBlock(this);
    const n = this.semaphore ? 1n : this.count;
    this.count -= n;
    k.changed();
    return u64(n);
  }
  write(k, bytes) {
    if (bytes.length < 8) throw errno(E.EINVAL);
    const n = new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0, true);
    if (n === (1n << 64n) - 1n) throw errno(E.EINVAL);
    if (this.count + n > MAX_COUNT) wouldBlock(this);
    this.count += n;
    k.changed();
    return 8;
  }
  poll() { return (this.count ? POLLIN : 0) | (this.count < MAX_COUNT ? POLLOUT : 0); }
  stat() { return anon(); }
}

/**
 * A timerfd: expires at `next` (ms on the kernel's clock), then every
 * `interval` ms if that is not 0; reads take the expirations so far.
 */
export class TimerFd extends OpenFile {
  anon = '[timerfd]'; // /proc/<pid>/fd shows anon_inode:[timerfd]
  constructor(k, clock, flags) {
    super(flags);
    this.k = k;
    this.clock = clock;
    this.next = 0;      // 0: disarmed
    this.interval = 0;
    this.expired = 0n;  // expirations not yet read, before `next`
  }
  /** Count expirations up to now. */
  update() {
    const now = this.k.now();
    if (!this.next || now < this.next) return;
    if (!this.interval) { this.expired++; this.next = 0; return; }
    const n = Math.floor((now - this.next) / this.interval) + 1;
    this.expired += BigInt(n);
    this.next += n * this.interval;
  }
  /** Arm at `value` ms (from now, or on its clock with `absolute`), repeating every `interval`; returns the old setting. */
  set(value, interval, absolute) {
    const old = this.get();
    this.update();
    this.expired = 0n;
    this.interval = interval;
    this.next = !value ? 0 : absolute ? value - this.k.clockNow(this.clock) + this.k.now() : this.k.now() + value;
    if (this.next && this.next <= this.k.now()) this.update();
    this.k.changed();
    return old;
  }
  /** [ms to the next expiry, interval]. */
  get() {
    this.update();
    return [this.next ? Math.max(this.next - this.k.now(), 1e-6) : 0, this.interval];
  }
  read(k, len) {
    if (len < 8) throw errno(E.EINVAL);
    this.update();
    if (!this.expired) {
      if (this.flags & O_NONBLOCK || !this.next) wouldBlock(this);
      k.block(this.next);
    }
    const n = this.expired;
    this.expired = 0n;
    return u64(n);
  }
  poll() { this.update(); return this.expired ? POLLIN : 0; }
  wakeAt() { return this.next || undefined; }
  stat() { return anon(); }
}

/** A signalfd: reads take the reading task's pending signals in `mask`, as signalfd_siginfo records. */
export class SignalFd extends OpenFile {
  anon = '[signalfd]'; // /proc/<pid>/fd shows anon_inode:[signalfd]
  constructor(k, mask, flags) {
    super(flags);
    this.k = k;
    this.mask = mask;
  }
  read(k, len) {
    if (len < 128) throw errno(E.EINVAL);
    const out = [];
    for (let taken; out.length < Math.floor(len / 128) && (taken = k.takeSignal(k.task, this.mask));) out.push(record(taken));
    if (!out.length) wouldBlock(this);
    const b = new Uint8Array(out.length * 128);
    out.forEach((r, i) => b.set(r, i * 128));
    return b;
  }
  poll() {
    const t = this.k.task;
    return t && (t.pending | t.proc.pending) & this.mask ? POLLIN : 0;
  }
  stat() { return anon(); }
}

/** A signalfd_siginfo from a signal and its siginfo (signals.js). */
function record({ sig, info }) {
  const src = new DataView(info.buffer, info.byteOffset);
  const b = new Uint8Array(128), dv = new DataView(b.buffer);
  dv.setUint32(0, sig, true);
  dv.setInt32(8, src.getInt32(8, true), true);    // code
  dv.setUint32(12, src.getInt32(16, true), true); // pid
  dv.setUint32(16, src.getInt32(20, true), true); // uid
  dv.setInt32(40, src.getInt32(24, true), true);  // status
  return b;
}

function u64(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}
