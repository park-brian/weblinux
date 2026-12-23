// Terminals: the line discipline, termios, window size and job control.
//
// A Tty is the kernel side of a terminal. The host feeds it keystrokes with
// `input(bytes)` and receives everything programs write, after output
// processing, through `output(bytes)`. Programs see it through TtyFile
// descriptors: as their controlling terminal, as /dev/tty, and as fds 0 to 2
// of a session the host starts on it.
//
// A program can hold the host's end instead, as tmux and script do: opening
// /dev/ptmx makes a Tty whose keystrokes are what is written to the PtyMaster
// and whose output is what is read from it.

import * as E from './errno.js';
import { BLOCK, errno, OpenFile, S_IFCHR, O_NONBLOCK, POLLIN, POLLOUT, POLLERR, POLLHUP } from './files.js';
import * as S from './signals.js';

// c_iflag
const ICRNL = 0o400, INLCR = 0o100, IGNCR = 0o200, ISTRIP = 0o40, IXON = 0o2000, IUTF8 = 0o40000;
// c_oflag
const OPOST = 1, ONLCR = 4;
// c_lflag
const ISIG = 1, ICANON = 2, ECHO = 0o10, ECHOE = 0o20, ECHOK = 0o40, ECHONL = 0o100, NOFLSH = 0o200, TOSTOP = 0o400,
  ECHOCTL = 0o1000, ECHOKE = 0o4000, IEXTEN = 0o100000;
// c_cc indexes
const VINTR = 0, VQUIT = 1, VERASE = 2, VKILL = 3, VEOF = 4, VTIME = 5, VMIN = 6, VSUSP = 10, VEOL = 11, VWERASE = 14, VEOL2 = 16;

const TCGETS = 0x5401, TCSETS = 0x5402, TCSETSW = 0x5403, TCSETSF = 0x5404, TCSBRK = 0x5409, TCXONC = 0x540a,
  TCFLSH = 0x540b, TIOCSCTTY = 0x540e, TIOCGPGRP = 0x540f, TIOCSPGRP = 0x5410, TIOCOUTQ = 0x5411, TIOCGWINSZ = 0x5413,
  TIOCSWINSZ = 0x5414, FIONREAD = 0x541b, TIOCNOTTY = 0x5422, TIOCGSID = 0x5429, TIOCVHANGUP = 0x5437,
  TIOCGPTPEER = 0x5441, TIOCGPTN = 0x80045430, TIOCSPTLCK = 0x40045431;

const OUTPUT_BYTES = 65536; // output a pseudo-terminal holds until its master reads it

export class Tty {
  /**
   * @param {object} k the kernel
   * @param {(bytes: Uint8Array) => void} output receives the terminal's output
   * @param {number} index the N of /dev/pts/N
   */
  constructor(k, output, index = 0) {
    this.k = k;
    this.output = output;
    this.index = index;
    this.iflag = ICRNL | IXON | IUTF8;
    this.oflag = OPOST | ONLCR;
    this.cflag = 0o277; // B38400 | CS8 | CREAD
    this.lflag = ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | ECHOKE | IEXTEN;
    this.cc = new Uint8Array(19);
    this.cc.set([3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, 0, 0, 0]);
    this.rows = 24;
    this.cols = 80;
    this.line = [];      // the line being edited, in canonical mode
    this.ready = [];     // bytes programs can read
    this.eofs = 0;       // pending end-of-file marks (^D on an empty line)
    this.fg = 0;         // foreground process group
    this.sid = 0;        // session that has this as its controlling terminal
    this.node = null;    // /dev/pts/N, set by the kernel
    this.master = null;  // a pseudo-terminal's PtyMaster
    this.users = 0;      // descriptions programs have open, but for a master
    this.dead = false;   // its master is closed
  }

  /** The other end is gone: end what runs here, and give every reader the end of the input. */
  hangUp() {
    this.dead = true;
    for (const p of this.k.procs.values()) {
      if (p.state !== 'live' || !this.sid || p.sid !== this.sid) continue;
      p.tty = null;
      if (p.pid !== this.sid && p.pgid !== this.fg) continue;
      this.k.sendProcess(p, S.SIGHUP, S.siginfo(S.SIGHUP, S.SI_KERNEL));
      this.k.sendProcess(p, S.SIGCONT, S.siginfo(S.SIGCONT, S.SI_KERNEL));
    }
    this.sid = this.fg = 0;
    this.k.changed();
  }

  /** Bytes typed by the user. */
  input(bytes) {
    const echo = [];
    for (let c of bytes) {
      if (this.iflag & ISTRIP) c &= 0x7f;
      if (c === 13) { if (this.iflag & IGNCR) continue; if (this.iflag & ICRNL) c = 10; }
      else if (c === 10 && this.iflag & INLCR) c = 13;
      const cc = this.cc;
      if (this.lflag & ISIG) {
        const sig = c === cc[VINTR] ? S.SIGINT : c === cc[VQUIT] ? S.SIGQUIT : c === cc[VSUSP] ? S.SIGTSTP : 0;
        if (sig && c) {
          if (!(this.lflag & NOFLSH)) { this.line = []; this.ready = []; this.eofs = 0; }
          if (this.lflag & ECHO) echo.push(...this.ctl(c));
          this.signalGroup(sig);
          continue;
        }
      }
      if (this.lflag & ICANON) {
        if (c === cc[VERASE] || c === 8) {
          if (this.line.length) {
            // Erase a whole UTF-8 character.
            let n = 1;
            while (n < this.line.length && (this.line[this.line.length - n] & 0xc0) === 0x80) n++;
            const gone = this.line.splice(this.line.length - n, n);
            if (this.lflag & ECHO && this.lflag & ECHOE) echo.push(...(gone[0] < 32 && this.lflag & ECHOCTL ? [8, 8, 32, 32, 8, 8] : [8, 32, 8]));
          }
          continue;
        }
        if (c === cc[VWERASE] && this.lflag & IEXTEN) {
          while (this.line.length && this.line[this.line.length - 1] === 32) { this.line.pop(); if (this.lflag & ECHO) echo.push(8, 32, 8); }
          while (this.line.length && this.line[this.line.length - 1] !== 32) { this.line.pop(); if (this.lflag & ECHO) echo.push(8, 32, 8); }
          continue;
        }
        if (c === cc[VKILL]) {
          if (this.lflag & ECHO) for (let i = 0; i < this.line.length; i++) echo.push(8, 32, 8);
          this.line = [];
          continue;
        }
        if (c === cc[VEOF]) {
          if (this.line.length) { this.ready.push(...this.line); this.line = []; }
          else this.eofs++;
          this.k.changed();
          continue;
        }
        this.line.push(c);
        if (this.lflag & ECHO) echo.push(...(c < 32 && c !== 10 && c !== 9 && this.lflag & ECHOCTL ? this.ctl(c) : [c]));
        else if (c === 10 && this.lflag & ECHONL) echo.push(10);
        if (c === 10 || (c === cc[VEOL] && c) || (c === cc[VEOL2] && c)) {
          this.ready.push(...this.line);
          this.line = [];
          this.k.changed();
        }
      } else {
        this.ready.push(c);
        if (this.lflag & ECHO) echo.push(c);
        this.k.changed();
      }
    }
    if (echo.length) this.write(Uint8Array.from(echo));
  }

  ctl(c) { return [94, c === 127 ? 63 : c + 64]; } // ^C

  signalGroup(sig) {
    if (!this.fg) return;
    for (const p of this.k.procs.values()) if (p.state === 'live' && p.pgid === this.fg) this.k.sendProcess(p, sig, S.siginfo(sig, S.SI_KERNEL));
  }

  /** Output processing, then to the host. */
  write(bytes) {
    if (this.oflag & OPOST && this.oflag & ONLCR && bytes.includes(10)) {
      const out = [];
      for (const b of bytes) { if (b === 10) out.push(13); out.push(b); }
      bytes = Uint8Array.from(out);
    }
    this.output(bytes);
  }

  resize(rows, cols) {
    if (rows === this.rows && cols === this.cols) return;
    this.rows = rows;
    this.cols = cols;
    this.signalGroup(S.SIGWINCH);
  }

  termios() {
    const b = new Uint8Array(36); // the kernel's struct termios: four flag words, c_line, c_cc[19]
    const dv = new DataView(b.buffer);
    dv.setUint32(0, this.iflag, true);
    dv.setUint32(4, this.oflag, true);
    dv.setUint32(8, this.cflag, true);
    dv.setUint32(12, this.lflag, true);
    b.set(this.cc, 17);
    return b;
  }

  setTermios(b) {
    const dv = new DataView(b.buffer, b.byteOffset);
    this.iflag = dv.getUint32(0, true);
    this.oflag = dv.getUint32(4, true);
    this.cflag = dv.getUint32(8, true);
    const wasCanon = this.lflag & ICANON;
    this.lflag = dv.getUint32(12, true);
    this.cc.set(b.subarray(17, 36));
    if (wasCanon && !(this.lflag & ICANON)) { this.ready.push(...this.line); this.line = []; }
    this.k.changed();
  }
}

/** A descriptor open on a terminal. */
export class TtyFile extends OpenFile {
  constructor(tty, flags) {
    super(flags);
    this.tty = tty;
    this.path = `/dev/pts/${tty.index}`;
    tty.users++;
  }

  release(k) {
    if (--this.tty.users === 0) k.changed(); // a master reads the end
  }

  /** Job control: a background process group touching its terminal gets a signal. */
  checkJob(k, sig) {
    const t = this.tty, p = k.proc;
    if (!t.sid || p.sid !== t.sid || p.pgid === t.fg) return;
    const ignored = k.ignored(p, sig) && k.action(p, sig).handler === S.SIG_IGN;
    if (ignored || k.task.sigmask & S.bit(sig)) {
      if (sig === S.SIGTTIN) throw errno(E.EIO);
      return; // writes and tcsetpgrp proceed
    }
    for (const q of k.procs.values()) if (q.state === 'live' && q.pgid === p.pgid) k.sendProcess(q, sig, S.siginfo(sig, S.SI_KERNEL));
    throw BLOCK; // retried after SIGCONT, or interrupted
  }

  read(k, len) {
    const t = this.tty;
    if (t.dead) return new Uint8Array(0);
    this.checkJob(k, S.SIGTTIN);
    if (t.lflag & ICANON) {
      if (!t.ready.length) {
        if (t.eofs) { t.eofs--; return new Uint8Array(0); }
        if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
        throw BLOCK;
      }
      // One line at most per read.
      let n = 0;
      while (n < t.ready.length && n < len) { if (t.ready[n++] === 10) break; }
      return Uint8Array.from(t.ready.splice(0, n));
    }
    const min = t.cc[VMIN], time = t.cc[VTIME];
    if (t.ready.length < Math.max(1, min) && len > 0) {
      if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      if (time) {
        const until = k.deadline(time * 100);
        if (k.now() < until && !(min === 0 && t.ready.length)) return k.block(until);
        if (!t.ready.length) return new Uint8Array(0);
      } else if (min === 0) return new Uint8Array(0);
      else throw BLOCK;
    }
    return Uint8Array.from(t.ready.splice(0, len));
  }

  write(k, bytes) {
    if (this.tty.lflag & TOSTOP) this.checkJob(k, S.SIGTTOU);
    const { master } = this.tty;
    return k.transfer(bytes.length, (done) => {
      if (this.tty.dead) throw errno(E.EIO);
      const room = master ? OUTPUT_BYTES - master.queued : Infinity;
      if (room <= 0 && bytes.length) {
        if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
        throw BLOCK;
      }
      const some = bytes.subarray(done, done + room);
      this.tty.write(some);
      return some.length;
    });
  }

  stat() { return this.tty.node.stat(); }

  poll() {
    const t = this.tty;
    if (t.dead) return POLLIN | POLLOUT | POLLERR | POLLHUP;
    const readable = t.lflag & ICANON ? t.ready.length > 0 || t.eofs > 0 : t.ready.length > 0;
    return (readable ? POLLIN : 0) | (t.master?.queued >= OUTPUT_BYTES ? 0 : POLLOUT);
  }

  ioctl(k, req, arg) {
    const t = this.tty;
    const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b; };
    const readInt = () => new DataView(k.copyIn(arg, 4).buffer).getInt32(0, true);
    switch (req) {
      case TCGETS: k.copyOut(arg, t.termios()); return 0;
      case TCSETS: case TCSETSW: case TCSETSF:
        this.checkJob(k, S.SIGTTOU);
        if (req === TCSETSF) { t.ready = []; t.line = []; }
        t.setTermios(k.copyIn(arg, 36));
        return 0;
      case TIOCGWINSZ: {
        const b = new Uint8Array(8);
        const dv = new DataView(b.buffer);
        dv.setUint16(0, t.rows, true);
        dv.setUint16(2, t.cols, true);
        k.copyOut(arg, b);
        return 0;
      }
      case TIOCSWINSZ: {
        const dv = new DataView(k.copyIn(arg, 8).buffer);
        t.resize(dv.getUint16(0, true), dv.getUint16(2, true));
        return 0;
      }
      case TIOCGPGRP:
        if (k.proc.sid !== t.sid) throw errno(E.ENOTTY);
        k.copyOut(arg, u32(t.fg));
        return 0;
      case TIOCSPGRP: {
        if (k.proc.sid !== t.sid) throw errno(E.ENOTTY);
        const pg = readInt();
        if (pg < 0) throw errno(E.EINVAL);
        if (![...k.procs.values()].some((p) => p.state === 'live' && p.pgid === pg && p.sid === t.sid)) throw errno(E.EPERM);
        this.checkJob(k, S.SIGTTOU);
        t.fg = pg;
        return 0;
      }
      case TIOCGSID:
        if (!t.sid) throw errno(E.ENOTTY);
        k.copyOut(arg, u32(t.sid));
        return 0;
      case TIOCSCTTY:
        if (k.proc.sid !== k.proc.pid) throw errno(E.EPERM);
        t.sid = k.proc.sid;
        t.fg = k.proc.pgid;
        k.proc.tty = t;
        return 0;
      case TIOCNOTTY:
        if (k.proc.tty === t) k.proc.tty = null;
        return 0;
      case FIONREAD: k.copyOut(arg, u32(t.ready.length)); return 0;
      case TIOCOUTQ: k.copyOut(arg, u32(0)); return 0;
      case TCFLSH: { const q = arg; if (q === 0 || q === 2) { t.ready = []; t.line = []; } return 0; }
      case TCSBRK: case TCXONC: case TIOCVHANGUP: return 0;
      default: throw errno(E.ENOTTY);
    }
  }
}

/** What opening /dev/ptmx gives: the end of a new pseudo-terminal where a terminal emulator sits. */
export class PtyMaster extends TtyFile {
  constructor(k, flags) {
    super(k.createTty((bytes) => { this.chunks.push(bytes); this.queued += bytes.length; k.changed(); }), flags);
    this.path = '/dev/ptmx';
    this.chunks = [];
    this.queued = 0;
    this.opened = false; // a program has opened /dev/pts/N
    this.tty.master = this;
    this.tty.users = 0;
  }

  /** Every program that had the terminal open has closed it. */
  get ended() { return this.opened && !this.tty.users; }

  checkJob() {} // job control is for the other end

  read(k, len) {
    if (!this.queued && len) {
      if (this.ended) throw errno(E.EIO);
      if (this.flags & O_NONBLOCK) throw errno(E.EAGAIN);
      throw BLOCK;
    }
    const chunk = this.chunks[0] ?? new Uint8Array(0), out = chunk.subarray(0, len);
    if (out.length === chunk.length) this.chunks.shift(); else this.chunks[0] = chunk.subarray(len);
    this.queued -= out.length;
    k.changed();
    return out;
  }

  write(k, bytes) {
    this.tty.input(bytes);
    return bytes.length;
  }

  poll() { return (this.queued ? POLLIN : 0) | POLLOUT | (this.ended ? POLLHUP : 0); }

  stat() { return { mode: S_IFCHR | 0o666, size: 0, rdev: 0x502, ino: 0x502 }; }

  ioctl(k, req, arg) {
    const u32 = (v) => new Uint8Array(Uint32Array.of(v).buffer);
    switch (req) {
      case TIOCGPTN: k.copyOut(arg, u32(this.tty.index)); return 0;
      case TIOCSPTLCK: return 0; // never locked
      case TIOCGPTPEER: return k.allocFd(k.openTty(this.tty, arg), 0, (arg & 0o2000000 /* O_CLOEXEC */) !== 0);
      case TIOCGPGRP: k.copyOut(arg, u32(this.tty.fg)); return 0;
      default: return super.ioctl(k, req, arg);
    }
  }

  release(k) {
    this.tty.hangUp();
    k.removeTty(this.tty);
  }
}
