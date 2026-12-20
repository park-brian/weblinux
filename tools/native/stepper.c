// Single-step a program natively under ptrace and stream its state.
//
//   stepper [-x] [-n MAX_STEPS] [-c CPUID_TABLE] PROGRAM [ARGS...]
//
// Used by tools/lockstep.js. Writes a binary stream to stdout, little-endian:
//
//   'S' u32 nregions { u64 start, u64 end, u32 prot, bytes[end-start] }...  initial memory
//   'R' u64 regs[27] [u8 fxsave[512] with -x]                              state after each step (and at start)
//   'M' u32 nregions { u64 start, u64 end, u32 prot, u8 new, [bytes] }...   mappings after a system call;
//                                                                         contents only for new or resized ones
//   'D' u32 npages { u64 addr, bytes[4096] }...                             pages a system call wrote
//   'E' i32 wait status                                                     the process ended
//
// Address randomisation is turned off, and the vDSO is hidden from the
// program (its auxv entry becomes AT_IGNORE), so neither side runs vDSO code.
// Pages written by a system call are found with soft-dirty tracking, or by
// comparing writable memory before and after where the kernel lacks it.
//
// With -c, cpuid faults in the program (arch_prctl ARCH_SET_CPUID, set right
// after exec because exec clears it) and the stepper answers it from the
// table: records of u32 leaf, subleaf, eax, ebx, ecx, edx. A leaf with no
// record for the subleaf uses subleaf 0's record; an unknown leaf gives zeros.
// The program then sees the interpreter's processor, so glibc chooses the
// same code paths on both sides.

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/personality.h>
#include <sys/ptrace.h>
#include <sys/uio.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <unistd.h>

static FILE *out;
static pid_t child;
static int with_fp = 0;
static uint32_t (*cpuid_table)[6];
static size_t cpuid_count;

static void die(const char *m) { perror(m); if (child > 0) kill(child, SIGKILL); exit(2); }

static void put(const void *p, size_t n) { if (fwrite(p, 1, n, out) != n) die("write"); }
static void put_u32(uint32_t v) { put(&v, 4); }
static void put_u64(uint64_t v) { put(&v, 8); }

typedef struct { uint64_t start, end; uint32_t prot; } region;

static int read_maps(region *r, int max) {
  char path[64], line[512];
  snprintf(path, sizeof path, "/proc/%d/maps", child);
  FILE *f = fopen(path, "r");
  if (!f) die("maps");
  int n = 0;
  while (n < max && fgets(line, sizeof line, f)) {
    unsigned long s, e; char perms[5];
    if (sscanf(line, "%lx-%lx %4s", &s, &e, perms) != 3) continue;
    if (strstr(line, "[vvar") || strstr(line, "[vsyscall]") || strstr(line, "[vdso]")) continue;
    r[n].start = s; r[n].end = e;
    r[n].prot = (perms[0] == 'r' ? 1 : 0) | (perms[1] == 'w' ? 2 : 0) | (perms[2] == 'x' ? 4 : 0);
    n++;
  }
  fclose(f);
  return n;
}

static void read_mem(uint64_t addr, void *buf, size_t len) {
  struct iovec local = { buf, len }, remote = { (void *)addr, len };
  ssize_t got = process_vm_readv(child, &local, 1, &remote, 1, 0);
  if (got != (ssize_t)len) {
    // Fall back to /proc/pid/mem for pages process_vm_readv refuses (no read permission).
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/mem", child);
    int fd = open(path, O_RDONLY);
    if (fd < 0 || pread(fd, buf, len, addr) != (ssize_t)len) memset(buf, 0, len);
    if (fd >= 0) close(fd);
  }
}

static region prev[512];
static int nprev;

static void maps_record(void) {
  region r[512];
  int n = read_maps(r, 512);
  put("M", 1);
  put_u32(n);
  for (int i = 0; i < n; i++) {
    int known = 0;
    for (int j = 0; j < nprev; j++) if (prev[j].start == r[i].start && prev[j].end == r[i].end) known = 1;
    put_u64(r[i].start); put_u64(r[i].end); put_u32(r[i].prot);
    uint8_t isnew = !known;
    put(&isnew, 1);
    if (isnew) {
      size_t len = r[i].end - r[i].start;
      char *buf = malloc(len);
      read_mem(r[i].start, buf, len);
      put(buf, len);
      free(buf);
    }
  }
  memcpy(prev, r, sizeof(region) * n);
  nprev = n;
}

static void snapshot(void) {
  region r[512];
  int n = read_maps(r, 512);
  memcpy(prev, r, sizeof(region) * n);
  nprev = n;
  put("S", 1);
  put_u32(n);
  for (int i = 0; i < n; i++) {
    size_t len = r[i].end - r[i].start;
    char *buf = malloc(len);
    read_mem(r[i].start, buf, len);
    put_u64(r[i].start); put_u64(r[i].end); put_u32(r[i].prot);
    put(buf, len);
    free(buf);
  }
}

static void regs_record(void) {
  struct user_regs_struct regs;
  if (ptrace(PTRACE_GETREGS, child, 0, &regs) < 0) die("getregs");
  put("R", 1);
  put(&regs, sizeof regs);
  if (with_fp) {
    struct user_fpregs_struct fp;
    if (ptrace(PTRACE_GETFPREGS, child, 0, &fp) < 0) die("getfpregs");
    put(&fp, 512);
  }
}

// Pages a system call writes are found with soft-dirty tracking where the
// kernel has it, and otherwise by copying every writable page before the call
// and comparing afterwards.
static int soft_dirty = -1;
static struct { uint64_t start, end; char *data; } saved[512];
static int nsaved;

static int have_soft_dirty(void) {
  static char page[4096] __attribute__((aligned(4096)));
  page[0] = 1;
  int fd = open("/proc/self/clear_refs", O_WRONLY), pm = open("/proc/self/pagemap", O_RDONLY);
  uint64_t ent = 0;
  if (fd >= 0 && pm >= 0 && write(fd, "4", 1) == 1) {
    page[1] = 2;
    if (pread(pm, &ent, 8, ((uintptr_t)page / 4096) * 8) != 8) ent = 0;
  }
  if (fd >= 0) close(fd);
  if (pm >= 0) close(pm);
  return (ent >> 55) & 1;
}

static void before_syscall(void) {
  if (soft_dirty) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/clear_refs", child);
    int fd = open(path, O_WRONLY);
    if (fd < 0 || write(fd, "4", 1) != 1) die("clear_refs");
    close(fd);
    return;
  }
  for (int i = 0; i < nsaved; i++) free(saved[i].data);
  region r[512];
  int n = read_maps(r, 512);
  nsaved = 0;
  for (int i = 0; i < n; i++) {
    if (!(r[i].prot & 2)) continue;
    size_t len = r[i].end - r[i].start;
    saved[nsaved].start = r[i].start; saved[nsaved].end = r[i].end;
    saved[nsaved].data = malloc(len);
    read_mem(r[i].start, saved[nsaved].data, len);
    nsaved++;
  }
}

static void dirty_pages(void) {
  region r[512];
  int n = read_maps(r, 512);
  int fd = -1;
  if (soft_dirty) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/pagemap", child);
    fd = open(path, O_RDONLY);
    if (fd < 0) die("pagemap");
  }
  // Count first, then write.
  uint32_t count = 0;
  char page[4096];
  for (int pass = 0; pass < 2; pass++) {
    if (pass == 1) { put("D", 1); put_u32(count); }
    for (int i = 0; i < n; i++) {
      if (!(r[i].prot & 2)) continue;
      const char *old = NULL;
      if (!soft_dirty) {
        for (int j = 0; j < nsaved; j++) if (saved[j].start <= r[i].start && saved[j].end >= r[i].end) old = saved[j].data + (r[i].start - saved[j].start);
        if (!old) continue; // new mappings arrive whole in the 'M' record
      }
      for (uint64_t a = r[i].start; a < r[i].end; a += 4096) {
        if (soft_dirty) {
          uint64_t ent;
          if (pread(fd, &ent, 8, (a / 4096) * 8) != 8 || !(ent & (1ULL << 55))) continue;
          read_mem(a, page, 4096);
        } else {
          read_mem(a, page, 4096);
          if (!memcmp(page, old + (a - r[i].start), 4096)) continue;
        }
        if (pass == 0) { count++; continue; }
        put_u64(a);
        put(page, 4096);
      }
    }
  }
  if (fd >= 0) close(fd);
}

// Replace AT_SYSINFO_EHDR (33) in the initial auxv with AT_IGNORE (1).
static void hide_vdso(void) {
  struct user_regs_struct regs;
  ptrace(PTRACE_GETREGS, child, 0, &regs);
  uint64_t p = regs.rsp;
  uint64_t argc = ptrace(PTRACE_PEEKDATA, child, p, 0);
  p += 8 * (argc + 2);
  while (ptrace(PTRACE_PEEKDATA, child, p, 0) != 0) p += 8;
  p += 8;
  for (;;) {
    uint64_t type = ptrace(PTRACE_PEEKDATA, child, p, 0);
    if (type == 0) break;
    if (type == 33) ptrace(PTRACE_POKEDATA, child, p, (void *)1);
    p += 16;
  }
}


static void load_cpuid_table(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) die("cpuid table");
  static uint32_t table[4096][6];
  cpuid_count = fread(table, 24, 4096, f);
  fclose(f);
  cpuid_table = table;
}

static const uint32_t *cpuid_lookup(uint32_t leaf, uint32_t sub) {
  static const uint32_t zero[6];
  const uint32_t *first = zero;
  for (size_t i = 0; i < cpuid_count; i++) {
    if (cpuid_table[i][0] != leaf) continue;
    if (cpuid_table[i][1] == sub) return cpuid_table[i];
    if (cpuid_table[i][1] == 0) first = cpuid_table[i];
  }
  return first;
}

// Run arch_prctl(ARCH_SET_CPUID, 0) in the stopped child by writing a syscall
// instruction over the one at rip, stepping it, and putting everything back.
static void fault_cpuid(void) {
  struct user_regs_struct saved, regs;
  ptrace(PTRACE_GETREGS, child, 0, &saved);
  errno = 0;
  long word = ptrace(PTRACE_PEEKTEXT, child, saved.rip, 0);
  if (errno) die("peek");
  ptrace(PTRACE_POKETEXT, child, saved.rip, (void *)((word & ~0xffffL) | 0x050f));
  regs = saved;
  regs.rax = 158; regs.rdi = 0x1012; regs.rsi = 0;
  ptrace(PTRACE_SETREGS, child, 0, &regs);
  int status;
  if (ptrace(PTRACE_SINGLESTEP, child, 0, 0) < 0 || waitpid(child, &status, 0) < 0) die("inject");
  ptrace(PTRACE_GETREGS, child, 0, &regs);
  ptrace(PTRACE_POKETEXT, child, saved.rip, (void *)word);
  ptrace(PTRACE_SETREGS, child, 0, &saved);
  if ((long)regs.rax < 0) {
    fprintf(stderr, "stepper: this processor or kernel has no CPUID faulting (arch_prctl: %s)\n", strerror(-(long)regs.rax));
    kill(child, SIGKILL);
    exit(3);
  }
}

// The child stopped with SIGSEGV: if it was a faulting cpuid, answer it.
static int emulate_cpuid(void) {
  struct user_regs_struct regs;
  ptrace(PTRACE_GETREGS, child, 0, &regs);
  errno = 0;
  long word = ptrace(PTRACE_PEEKTEXT, child, regs.rip, 0);
  if (errno || (word & 0xffff) != 0xa20f) return 0;
  const uint32_t *e = cpuid_lookup((uint32_t)regs.rax, (uint32_t)regs.rcx);
  regs.rax = e[2]; regs.rbx = e[3]; regs.rcx = e[4]; regs.rdx = e[5];
  regs.rip += 2;
  ptrace(PTRACE_SETREGS, child, 0, &regs);
  return 1;
}

int main(int argc, char **argv) {
  long max_steps = 50 * 1000 * 1000;
  int i = 1;
  for (; i < argc && argv[i][0] == '-'; i++) {
    if (!strcmp(argv[i], "-x")) with_fp = 1;
    else if (!strcmp(argv[i], "-n") && i + 1 < argc) max_steps = atol(argv[++i]);
    else if (!strcmp(argv[i], "-c") && i + 1 < argc) load_cpuid_table(argv[++i]);
    else break;
  }
  if (i >= argc) { fprintf(stderr, "usage: stepper [-x] [-n MAX_STEPS] [-c CPUID_TABLE] PROGRAM [ARGS...]\n"); return 2; }
  out = stdout;
  static char obuf[1 << 20];
  setvbuf(out, obuf, _IOFBF, sizeof obuf);

  child = fork();
  if (child < 0) die("fork");
  if (child == 0) {
    personality(ADDR_NO_RANDOMIZE);
    if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) die("traceme");
    // Keep the guest's standard output away from the record stream.
    int null = open("/dev/null", O_WRONLY);
    dup2(null, 1);
    execv(argv[i], argv + i);
    _exit(127);
  }
  int status;
  if (waitpid(child, &status, 0) < 0 || !WIFSTOPPED(status)) die("exec stop");
  ptrace(PTRACE_SETOPTIONS, child, 0, PTRACE_O_EXITKILL);

  soft_dirty = have_soft_dirty();
  if (cpuid_table) fault_cpuid();
  hide_vdso();
  snapshot();
  regs_record();

  for (long n = 0; n < max_steps; n++) {
    // Is the next instruction a system call (0f 05)?
    struct user_regs_struct regs;
    ptrace(PTRACE_GETREGS, child, 0, &regs);
    errno = 0;
    long word = ptrace(PTRACE_PEEKTEXT, child, regs.rip, 0);
    int is_syscall = errno == 0 && (word & 0xffff) == 0x050f;
    if (is_syscall) before_syscall();

    if (ptrace(PTRACE_SINGLESTEP, child, 0, 0) < 0) die("singlestep");
    if (waitpid(child, &status, 0) < 0) die("wait");
    if (WIFEXITED(status) || WIFSIGNALED(status)) break;
    if (WSTOPSIG(status) == SIGSEGV && cpuid_table && emulate_cpuid()) { regs_record(); continue; }
    if (WSTOPSIG(status) != SIGTRAP) {
      // The program received a signal (for example SIGSEGV): report and stop.
      break;
    }
    if (is_syscall) { maps_record(); dirty_pages(); }
    regs_record();
  }
  put("E", 1);
  int32_t st = status;
  put(&st, 4);
  fflush(out);
  kill(child, SIGKILL);
  return 0;
}
