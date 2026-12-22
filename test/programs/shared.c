// Shared mappings across fork and between processes: checks whose output
// must match native.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define FUTEX_WAIT 0 // linux/futex.h, which musl-gcc lacks
#define FUTEX_WAKE 1
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static void children(int n, void (*fn)(int)) {
  for (int i = 0; i < n; i++) if (fork() == 0) { fn(i); _exit(0); }
  while (wait(NULL) > 0) {}
}

static volatile long *counter;
static void count(int who) {
  (void)who;
  for (int i = 0; i < 100000; i++) __atomic_fetch_add(counter, 1, __ATOMIC_SEQ_CST);
}

static char *page;
static void hello(int who) { snprintf(page + 64 * who, 64, "hello from child %d", who); }

static void child_writes_file(int who) {
  (void)who;
  memcpy(page, "CHILD", 5);
}

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  long ps = sysconf(_SC_PAGESIZE);

  // A counter in anonymous shared memory, incremented by the parent and two
  // children at once.
  counter = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (fork() == 0) { count(0); _exit(0); }
  if (fork() == 0) { count(1); _exit(0); }
  count(2);
  while (wait(NULL) > 0) {}
  printf("counter %ld\n", *counter);

  // Private memory stays private.
  char *priv = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  strcpy(priv, "parent");
  if (fork() == 0) { strcpy(priv, "child"); _exit(0); }
  wait(NULL);
  printf("private: %s\n", priv);

  // Two pages, the second made read-only (splitting the mapping), written
  // by children before that and read by the parent after.
  page = mmap(NULL, 2 * ps, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  children(3, hello);
  for (int i = 0; i < 3; i++) printf("%s\n", page + 64 * i);
  strcpy(page + ps, "second page");
  mprotect(page + ps, ps, PROT_READ);
  if (fork() == 0) { strcpy(page, "after mprotect"); printf("child sees: %s\n", page + ps); _exit(0); }
  wait(NULL);
  printf("parent sees: %s\n", page);
  madvise(page, ps, MADV_DONTNEED);
  printf("after MADV_DONTNEED: %s\n", page);
  munmap(page, 2 * ps);

  // A shared file mapping: a child's writes reach the parent's mapping and
  // the file; the parent's reach the file at msync.
  char path[64];
  snprintf(path, sizeof path, "/tmp/wl-shared-%d", getpid());
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  write(fd, "0123456789", 10);
  page = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  children(1, child_writes_file);
  printf("mapping after child: %.10s\n", page);
  char buf[16] = { 0 };
  pread(fd, buf, 10, 0);
  printf("file after child: %s\n", buf);
  memcpy(page + 5, "PAREN", 5);
  msync(page, ps, MS_SYNC);
  pread(fd, buf, 10, 0);
  printf("file after msync: %s\n", buf);

  // The same file mapped again by another process, after a fork, sees it too.
  if (fork() == 0) {
    int fd2 = open(path, O_RDWR);
    char *again = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_SHARED, fd2, 0);
    printf("second mapping: %.10s\n", again);
    memcpy(again, "AGAIN", 5);
    _exit(0);
  }
  wait(NULL);
  printf("first mapping: %.10s\n", page);
  munmap(page, ps);
  close(fd);
  unlink(path);

  // memfd_create, mapped by a parent and a child.
  int mfd = memfd_create("wl-test", MFD_CLOEXEC);
  fallocate(mfd, 0, 0, ps);
  page = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
  if (fork() == 0) { strcpy(page, "memfd from child"); _exit(0); }
  wait(NULL);
  printf("%s, size %ld\n", page, (long)lseek(mfd, 0, SEEK_END));

  // A futex in shared memory: a child waits, the parent wakes it.
  int *word = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (fork() == 0) {
    __atomic_store_n(word + 1, 1, __ATOMIC_SEQ_CST); // ready
    while (__atomic_load_n(word, __ATOMIC_SEQ_CST) == 0) syscall(SYS_futex, word, FUTEX_WAIT, 0, NULL, NULL, 0);
    printf("child woken\n");
    _exit(0);
  }
  while (__atomic_load_n(word + 1, __ATOMIC_SEQ_CST) == 0) usleep(1000);
  usleep(10000); // the child is waiting by now
  __atomic_store_n(word, 1, __ATOMIC_SEQ_CST);
  syscall(SYS_futex, word, FUTEX_WAKE, 1, NULL, NULL, 0);
  wait(NULL);

  // mremap keeps a mapping shared.
  char *grown = mremap(page, ps, 2 * ps, MREMAP_MAYMOVE);
  if (fork() == 0) { strcpy(grown, "after mremap"); _exit(0); }
  wait(NULL);
  printf("%s\n", grown);
  return 0;
}
