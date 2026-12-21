// Programs that rely on SIGSEGV: loads and stores from hot loops to pages
// that do not allow them (a guard page, a read-only page, an unmapped page),
// each fault caught and the loop resumed, and the same pages after mprotect
// allows the access. The faults must come at the same accesses whether the
// loop runs interpreted or translated.
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

static sigjmp_buf back;
static volatile long faults;
static volatile void *fault_addr;

static void on_segv(int sig, siginfo_t *si, void *ctx) {
  (void)sig; (void)ctx;
  faults++;
  fault_addr = si->si_addr;
  siglongjmp(back, 1);
}

// The access is the hot block: an indexed load or store, the same instruction each time.
__attribute__((noinline)) static long load(volatile long *p, long i) { return p[i]; }
__attribute__((noinline)) static void store(volatile long *p, long i, long v) { p[i] = v; }

// n accesses walking from base by step bytes; returns the number that faulted.
static long walk(char *base, long step, int n, int write) {
  long before = faults, sum = 0;
  for (volatile int k = 0; k < n; k++) {
    if (sigsetjmp(back, 1)) continue;
    volatile long *p = (volatile long *)(base + k * step);
    if (write) store(p, 0, k); else sum += load(p, 0);
  }
  (void)sum;
  return faults - before;
}

int main(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_segv;
  sa.sa_flags = SA_SIGINFO | SA_NODEFER;
  sigaction(SIGSEGV, &sa, 0);
  long pg = sysconf(_SC_PAGESIZE);

  // [rw][guard][rw]: 512 accesses of 8 bytes over three pages, a third on the guard.
  char *m = mmap(0, 3 * pg, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  mprotect(m + pg, pg, PROT_NONE);
  long loads = walk(m, 3 * pg / 512, 512, 0), stores = walk(m, 3 * pg / 512, 512, 1);
  printf("guard: loads %ld, stores %ld faulted\n", loads, stores);
  printf("fault at guard page offset %ld\n", (long)((char *)fault_addr - m) / pg);

  // Read-only: loads pass, stores fault.
  mprotect(m + pg, pg, PROT_READ);
  loads = walk(m + pg, 8, 300, 0), stores = walk(m + pg, 8, 300, 1);
  printf("read-only: loads %ld, stores %ld faulted\n", loads, stores);

  // Writable again: nothing faults, and the stores land.
  mprotect(m + pg, pg, PROT_READ | PROT_WRITE);
  loads = walk(m + pg, 8, 300, 0), stores = walk(m + pg, 8, 300, 1);
  printf("writable: loads %ld, stores %ld faulted, last %ld\n", loads, stores, ((long *)(m + pg))[299]);

  // Unmapped: the last page goes, and accesses past the middle one fault.
  munmap(m + 2 * pg, pg);
  printf("unmapped: loads %ld faulted\n", walk(m + pg, 16, 512, 0));

  // An access that straddles into the guard: 8 bytes starting 4 before it.
  mprotect(m + pg, pg, PROT_NONE);
  long straddled = 0;
  for (volatile int k = 0; k < 200; k++) {
    if (sigsetjmp(back, 1)) { straddled++; continue; }
    load((volatile long *)(m + pg - 4), 0);
  }
  printf("straddling: %ld of 200 faulted\n", straddled);
  printf("total faults %ld\n", faults);
  return 0;
}
