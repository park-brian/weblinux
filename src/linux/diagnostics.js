// Diagnostics: system calls in strace's form, and the report written when a
// fault kills a process.

import * as E from './errno.js';
import { REG_NAMES } from '../x86/cpu.js';

const ERRNO_NAMES = Object.fromEntries(Object.entries(E).map(([k, v]) => [v, k]));
const hex = (v) => '0x' + v.toString(16);
// Arguments each call takes, so the log shows only those.
const ARITY = Object.fromEntries(`
read:3 write:3 open:3 close:1 stat:2 fstat:2 lstat:2 poll:3 lseek:3 mmap:6 mprotect:3 munmap:2 brk:1
rt_sigaction:4 rt_sigprocmask:4 rt_sigreturn:0 ioctl:3 pread64:4 pwrite64:4 readv:3 writev:3 access:2 pipe:1
select:5 sched_yield:0 mremap:5 msync:3 madvise:3 dup:1 dup2:2 pause:0 nanosleep:2 getitimer:2 alarm:1
setitimer:3 getpid:0 sendfile:4 socket:3 connect:3 clone:5 fork:0 vfork:0 execve:3 exit:1 wait4:4 kill:2
uname:1 fcntl:3 flock:2 fsync:1 fdatasync:1 truncate:2 ftruncate:2 getdents:3 getcwd:2 chdir:1 fchdir:1
rename:2 mkdir:2 rmdir:1 creat:2 link:2 unlink:1 symlink:2 readlink:3 chmod:2 fchmod:2 chown:3 fchown:3
lchown:3 umask:1 gettimeofday:2 getrlimit:2 getrusage:2 sysinfo:1 times:1 getuid:0 getgid:0 setuid:1
setgid:1 geteuid:0 getegid:0 setpgid:2 getppid:0 getpgrp:0 setsid:0 getgroups:2 setgroups:2 getpgid:1
getsid:1 rt_sigpending:2 rt_sigtimedwait:4 rt_sigsuspend:2 sigaltstack:2 statfs:2 fstatfs:2 getpriority:2
setpriority:3 prctl:5 arch_prctl:2 gettid:0 time:1 futex:6 sched_getaffinity:3 set_tid_address:1
getdents64:3 clock_gettime:2 clock_getres:2 clock_nanosleep:4 exit_group:1 tgkill:3 openat:4 mkdirat:3
fchownat:5 newfstatat:4 unlinkat:3 renameat:4 linkat:5 symlinkat:3 readlinkat:4 fchmodat:3 faccessat:3
pselect6:6 ppoll:5 set_robust_list:2 utimensat:4 pipe2:2 dup3:3 prlimit64:4 getrandom:3 statx:5 rseq:4
faccessat2:4 waitid:5 getcpu:3 renameat2:5 sched_getparam:2 setrlimit:2 sync:0 fadvise64:4`.split(/\s+/).filter(Boolean).map((x) => { const [k, v] = x.split(':'); return [k, +v]; }));
const PROT = (p) => (p & 1 ? 'r' : '-') + (p & 2 ? 'w' : '-') + (p & 4 ? 'x' : '-');

/**
 * One system call as strace would print it, without knowing argument types:
 * small values in decimal, others in hex. Calls missing from the arity table
 * show their arguments up to the last that is not zero.
 * @param {{pid: number, name: string, args: bigint[], ret: number}} s
 */
export function formatSyscall(s) {
  let n = ARITY[s.name];
  if (n === undefined) { n = s.args.length; while (n > 1 && s.args[n - 1] === 0n) n--; }
  const args = s.args.slice(0, n).map((a) => {
    // Ints arrive with their upper half clear: -100 (AT_FDCWD) as 0xffffff9c.
    const signed = a >= 0xfffff000n && a <= 0xffffffffn ? BigInt.asIntN(32, a) : BigInt.asIntN(64, a);
    return signed > -4096n && signed < 65536n ? String(signed) : hex(a);
  });
  const ret = s.ret < 0 && s.ret > -4096 ? `-1 ${ERRNO_NAMES[-s.ret] ?? `E${-s.ret}`}` : s.ret > 65535 ? hex(s.ret) : String(s.ret);
  return `[${s.pid}] ${s.name}(${args.join(', ')}) = ${ret}`;
}

/**
 * What a process killed by a fault was doing: the fault, the registers, the
 * code at rip, its mappings and its last system calls.
 * @returns {{pid: number, comm: string, signal: string, message: string, text: string}}
 */
export function crashReport(kernel, task, fault) {
  const proc = task.proc, cpu = task.cpu, mem = proc.mem;
  const lines = [`process ${proc.pid} (${proc.comm}, ${proc.exePath}) killed by ${fault.signal}: ${fault.message}`];
  lines.push(`  rip ${hex(cpu.rip).padStart(18)}  flags ${hex(cpu.flags)}  fs ${hex(cpu.fsBase)}`);
  for (let i = 0; i < 16; i += 4) {
    lines.push('  ' + [0, 1, 2, 3].map((j) => `${REG_NAMES[i + j].padStart(3)} ${cpu.r[i + j].toString(16).padStart(16, '0')}`).join('  '));
  }
  const code = [];
  for (let i = 0; i < 16; i++) {
    try { code.push(mem.read8(cpu.rip + i).toString(16).padStart(2, '0')); } catch { break; }
  }
  lines.push(`  code at rip: ${code.length ? code.join(' ') : 'unreadable'}`);
  lines.push('mappings:');
  for (const v of mem.vmas) lines.push(`  ${v.start.toString(16).padStart(12, '0')}-${v.end.toString(16).padStart(12, '0')} ${PROT(v.prot)} ${v.name ?? ''}`.trimEnd());
  const calls = [];
  for (let i = 0; i < kernel.recent.length; i++) {
    const s = kernel.recent[(kernel.recentNext + i) % kernel.recent.length];
    if (s && s.pid === task.tid) calls.push(s);
  }
  lines.push(`last system calls of task ${task.tid}:`);
  for (const s of calls.slice(-16)) lines.push('  ' + formatSyscall(s));
  return { pid: proc.pid, comm: proc.comm, signal: fault.signal, message: fault.message, text: lines.join('\n') };
}
