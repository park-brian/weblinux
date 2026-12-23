// /proc (step 6.2): directories, files and links made from the kernel's
// state each time they are looked up, so a file read shows the state when
// it was opened, as Linux's do. Mounted over whatever /proc the lower
// filesystem has, so a program never sees the host's.
//
// What is here is what programs read: /proc/self and /proc/<pid> (stat,
// status, cmdline, environ, comm, maps, exe, cwd, fd/, task/), and the
// system-wide meminfo, cpuinfo, stat, uptime, loadavg, version, mounts and
// filesystems. Writes are not refused, but go nowhere.

import { Inode } from './vfs.js';
import { S_IFDIR, S_IFREG, S_IFLNK } from './files.js';

const encoder = new TextEncoder();
const MEMORY_KB = 4 << 20; // 4 GB, as sysinfo and statfs report

/** A stable inode number for a /proc path. */
function ino(path) {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) h = Math.imul(h ^ path.charCodeAt(i), 0x01000193) >>> 0;
  return 0x40000000 + (h & 0x3fffffff);
}

class ProcDir extends Inode {
  /** @param {() => Map<string, () => Inode>} entries */
  constructor(fs, path, entries) {
    super(fs, S_IFDIR | 0o555);
    this.ino = ino(path);
    this.make = entries;
  }
  dir() { return new Map([...this.make().keys()].map((name) => [name, null])); }
  child(name) { return this.make().get(name)?.() ?? null; }
}

class ProcFile extends Inode {
  /** @param {() => string} text */
  constructor(fs, path, text) {
    super(fs, S_IFREG | 0o444);
    this.ino = ino(path);
    this.text = text;
  }
  contents() {
    if (this.data === null) { this.data = encoder.encode(this.text()); this.size = this.data.length; }
    return this.data.subarray(0, this.size);
  }
}

class ProcLink extends Inode {
  constructor(fs, path, target) {
    super(fs, S_IFLNK | 0o777);
    this.ino = ino(path);
    this.target = target;
  }
}

/**
 * The /proc directory of kernel `k`, to put in its filesystem's root.
 * @param {import('./kernel.js').Kernel} k
 */
export function procRoot(k) {
  const fs = k.fs;
  const dir = (path, entries) => () => new ProcDir(fs, path, () => new Map(Object.entries(entries())));
  const file = (path, text) => () => new ProcFile(fs, path, text);
  const link = (path, target) => () => new ProcLink(fs, path, target());

  const pidDir = (proc) => {
    const p = `/proc/${proc.pid}`;
    return dir(p, () => ({
      stat: file(`${p}/stat`, () => statLine(k, proc, proc.pid)),
      status: file(`${p}/status`, () => status(k, proc, proc.pid)),
      cmdline: file(`${p}/cmdline`, () => proc.argv.map((a) => a + '\0').join('')),
      environ: file(`${p}/environ`, () => proc.env.map((a) => a + '\0').join('')),
      comm: file(`${p}/comm`, () => proc.comm + '\n'),
      maps: file(`${p}/maps`, () => maps(proc)),
      exe: link(`${p}/exe`, () => proc.exePath),
      cwd: link(`${p}/cwd`, () => proc.cwd),
      root: link(`${p}/root`, () => '/'),
      mounts: file(`${p}/mounts`, mounts), mountinfo: file(`${p}/mountinfo`, mountinfo),
      fd: dir(`${p}/fd`, () => Object.fromEntries([...proc.fds].map(([fd, slot]) => [fd, link(`${p}/fd/${fd}`, () => k.fdTarget(slot.d))]))),
      task: dir(`${p}/task`, () => Object.fromEntries([...proc.tasks].map((t) => [t.tid, dir(`${p}/task/${t.tid}`, () => ({
        stat: file(`${p}/task/${t.tid}/stat`, () => statLine(k, proc, t.tid)),
        status: file(`${p}/task/${t.tid}/status`, () => status(k, proc, t.tid)),
        comm: file(`${p}/task/${t.tid}/comm`, () => proc.comm + '\n'),
      }))]))),
    }));
  };

  const live = () => [...k.procs.values()].filter((p) => p.state !== 'reaped');
  return new ProcDir(fs, '/proc', () => new Map([
    ...live().map((p) => [String(p.pid), pidDir(p)]),
    ['self', link('/proc/self', () => String(k.task?.proc.pid ?? 1))],
    ['thread-self', link('/proc/thread-self', () => `${k.task?.proc.pid ?? 1}/task/${k.task?.tid ?? 1}`)],
    ['mounts', file('/proc/mounts', mounts)],
    ['filesystems', file('/proc/filesystems', () => 'nodev\tproc\n\text4\n')],
    ['version', file('/proc/version', () => 'Linux version 6.1.0 (weblinux) #1 SMP weblinux\n')],
    ['uptime', file('/proc/uptime', () => { const s = ((k.now() - k.boot) / 1000).toFixed(2); return `${s} ${s}\n`; })],
    ['loadavg', file('/proc/loadavg', () => `0.00 0.00 0.00 1/${live().length} ${k.nextPid - 1}\n`)],
    ['meminfo', file('/proc/meminfo', meminfo)],
    ['cpuinfo', file('/proc/cpuinfo', cpuinfo)],
    ['stat', file('/proc/stat', () => `cpu  0 0 0 0 0 0 0 0 0 0\ncpu0 0 0 0 0 0 0 0 0 0 0\nintr 0\nctxt 0\nbtime ${Math.floor(k.boot / 1000)}\nprocesses ${k.nextPid - 1000}\nprocs_running 1\nprocs_blocked 0\n`)],
  ]));
}

const mountinfo = () => '20 1 8:0 / / rw,relatime - ext4 /dev/root rw\n21 20 0:5 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw\n';
const mounts = () => '/dev/root / ext4 rw 0 0\nproc /proc proc rw,nosuid,nodev,noexec 0 0\n';

function meminfo() {
  const lines = [['MemTotal', MEMORY_KB], ['MemFree', MEMORY_KB / 2], ['MemAvailable', MEMORY_KB / 2], ['Buffers', 0], ['Cached', 0],
    ['SwapCached', 0], ['SwapTotal', 0], ['SwapFree', 0], ['Shmem', 0], ['CommitLimit', MEMORY_KB], ['Committed_AS', 0]];
  return lines.map(([name, kb]) => `${(name + ':').padEnd(16)}${String(kb).padStart(8)} kB\n`).join('');
}

function cpuinfo() {
  const flags = 'fpu tsc cx8 cmov pat clflush mmx fxsr sse sse2 syscall nx lm rep_good nopl cx16';
  return `processor\t: 0\nvendor_id\t: GenuineIntel\ncpu family\t: 6\nmodel\t\t: 0\nmodel name\t: weblinux x86-64\nstepping\t: 0\ncpu MHz\t\t: 1000.000\ncache size\t: 1024 KB\nphysical id\t: 0\nsiblings\t: 1\ncore id\t\t: 0\ncpu cores\t: 1\nfpu\t\t: yes\nflags\t\t: ${flags}\nbogomips\t: 2000.00\nclflush size\t: 64\ncache_alignment\t: 64\naddress sizes\t: 48 bits physical, 48 bits virtual\n\n`;
}

/** One letter for a process's state. */
const stateOf = (proc) => (proc.state === 'zombie' ? 'Z' : proc.stopped ? 'T' : 'R');

function sizes(proc) {
  const vm = proc.mem ? proc.mem.vmas.reduce((n, v) => n + v.end - v.start, 0) : 0;
  const rss = proc.mem ? proc.mem.pageCount() * 4096 : 0;
  return { vm, rss };
}

/** /proc/<pid>/stat, the 52 fields of proc(5); times and faults are 0. */
function statLine(k, proc, tid) {
  const { vm, rss } = sizes(proc);
  const ppid = proc.parent?.pid ?? 0;
  const tty = proc.tty ? (136 << 8) + proc.tty.index : 0; // /dev/pts/N
  const f = [tid, `(${proc.comm})`, stateOf(proc), ppid, proc.pgid, proc.sid, tty, proc.tty?.fg ?? -1, 0x400000,
    0, 0, 0, 0, 0, 0, 0, 0, 20 + proc.nice, proc.nice, proc.tasks.size || 1, 0, 0, vm, rss / 4096, '18446744073709551615',
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  return f.join(' ') + '\n';
}

function status(k, proc, tid) {
  const { vm, rss } = sizes(proc);
  const state = { R: 'R (running)', Z: 'Z (zombie)', T: 'T (stopped)' }[stateOf(proc)];
  const hex = (v) => BigInt.asUintN(64, BigInt(v)).toString(16).padStart(16, '0');
  let ignored = 0n, caught = 0n;
  for (const [sig, a] of proc.actions) {
    const bit = 1n << BigInt(sig - 1);
    if (a.handler === 1n) ignored |= bit;
    else if (a.handler !== 0n) caught |= bit;
  }
  const task = [...proc.tasks].find((t) => t.tid === tid);
  const ids = ([r, e, s]) => [r, e, s, e].join('\t'); // real, effective, saved, filesystem
  return [
    `Name:\t${proc.comm}`, `Umask:\t${proc.umask.toString(8).padStart(4, '0')}`, `State:\t${state}`,
    `Tgid:\t${proc.pid}`, 'Ngid:\t0', `Pid:\t${tid}`, `PPid:\t${proc.parent?.pid ?? 0}`, 'TracerPid:\t0',
    `Uid:\t${ids(proc.creds.uid)}`, `Gid:\t${ids(proc.creds.gid)}`,
    'FDSize:\t1024', `Groups:\t${proc.creds.groups.join(' ')}`,
    `VmPeak:\t${String(vm >> 10).padStart(8)} kB`, `VmSize:\t${String(vm >> 10).padStart(8)} kB`,
    `VmRSS:\t${String(rss >> 10).padStart(8)} kB`, `Threads:\t${proc.tasks.size || 1}`,
    `SigPnd:\t${hex(task?.pending ?? 0n)}`, `ShdPnd:\t${hex(proc.pending)}`, `SigBlk:\t${hex(task?.sigmask ?? 0n)}`,
    `SigIgn:\t${hex(ignored)}`, `SigCgt:\t${hex(caught)}`,
    'CapInh:\t0000000000000000', 'CapPrm:\t000001ffffffffff', 'CapEff:\t000001ffffffffff', 'CapBnd:\t000001ffffffffff',
    'Cpus_allowed:\t1', 'Cpus_allowed_list:\t0', 'voluntary_ctxt_switches:\t0', 'nonvoluntary_ctxt_switches:\t0',
  ].join('\n') + '\n';
}

function maps(proc) {
  if (!proc.mem) return '';
  const hex = (n, w = 0) => n.toString(16).padStart(w, '0');
  return proc.mem.vmas.map((v) => {
    const perms = (v.prot & 1 ? 'r' : '-') + (v.prot & 2 ? 'w' : '-') + (v.prot & 4 ? 'x' : '-') + (v.shared ? 's' : 'p');
    const name = v.name ?? '';
    return `${hex(v.start, 8)}-${hex(v.end, 8)} ${perms} ${hex(v.offset ?? 0, 8)} 00:00 0${name ? ' '.repeat(19) + name : ''}\n`;
  }).join('');
}
