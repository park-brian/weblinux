// System calls on event descriptors: epoll, eventfd, timerfd and signalfd
// (events.js).
// Methods of Kernel (kernel.js).

import { Epoll, EventFd, TimerFd, SignalFd } from '../events.js';
import * as E from '../errno.js';
import { errno, O_NONBLOCK } from '../files.js';
import * as S from '../signals.js';
import { O_CLOEXEC, concat, earliest } from '../abi.js';

export class EventCalls {
  sysEpollCtl(epfd, op, fd, evPtr) {
    const ep = this.fd(epfd);
    if (!(ep instanceof Epoll)) throw errno(E.EINVAL);
    const d = this.fd(fd);
    let events = 0, data = 0n;
    if (op !== 2 /* EPOLL_CTL_DEL */) {
      const dv = new DataView(this.copyIn(evPtr, 12).buffer);
      events = dv.getUint32(0, true);
      data = dv.getBigUint64(4, true);
    }
    ep.ctl(op, fd, d, events, data);
    this.changed();
    return 0;
  }

  /** epoll_wait, epoll_pwait and epoll_pwait2: `timeout` in ms, undefined to wait for ever. */
  sysEpollWait(epfd, evPtr, max, timeout, maskPtr = 0) {
    const ep = this.fd(epfd);
    if (!(ep instanceof Epoll) || max <= 0 || max > 1 << 20) throw errno(E.EINVAL);
    const ready = ep.collect(max, this.events);
    if (ready.length) {
      const b = new Uint8Array(12 * ready.length), dv = new DataView(b.buffer);
      ready.forEach(([events, data], i) => { dv.setUint32(12 * i, events, true); dv.setBigUint64(12 * i + 4, data, true); });
      this.copyOut(evPtr, b);
      return ready.length;
    }
    if (timeout === 0) return 0;
    this.tempMask(maskPtr);
    const until = timeout === undefined ? undefined : this.deadline(timeout);
    if (until !== undefined && this.now() >= until) return 0;
    return this.block(earliest(until, ep.wakeAt()));
  }

  sysEventfd(value, flags) {
    const EFD_SEMAPHORE = 1;
    if (flags & ~(EFD_SEMAPHORE | O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    return this.allocFd(new EventFd(value, flags & O_NONBLOCK, (flags & EFD_SEMAPHORE) !== 0), 0, (flags & O_CLOEXEC) !== 0);
  }

  sysTimerfdCreate(clock, flags) {
    if (![0, 1, 7, 8, 9].includes(clock)) throw errno(E.EINVAL);
    if (flags & ~(O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    return this.allocFd(new TimerFd(this, clock, flags & O_NONBLOCK), 0, (flags & O_CLOEXEC) !== 0);
  }

  /** timerfd_settime, or timerfd_gettime with no new setting. */
  sysTimerfdSettime(fd, flags, newPtr, oldPtr) {
    const t = this.fd(fd);
    if (!(t instanceof TimerFd)) throw errno(E.EINVAL);
    const old = newPtr > 0 ? t.set(this.readTimespec(newPtr + 16), this.readTimespec(newPtr), (flags & 1) !== 0) : t.get();
    if (oldPtr > 0) this.copyOut(oldPtr, concat(this.timespec(old[1]), this.timespec(old[0])));
    return 0;
  }

  sysSignalfd(fd, maskPtr, flags) {
    if (flags & ~(O_NONBLOCK | O_CLOEXEC)) throw errno(E.EINVAL);
    const mask = this.readU64(maskPtr) & ~S.UNBLOCKABLE;
    if (fd !== -1) {
      const f = this.fd(fd);
      if (!(f instanceof SignalFd)) throw errno(E.EINVAL);
      f.mask = mask;
      return fd;
    }
    return this.allocFd(new SignalFd(this, mask, flags & O_NONBLOCK), 0, (flags & O_CLOEXEC) !== 0);
  }
}
