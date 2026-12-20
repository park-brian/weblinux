// Threads, futexes and clocks: checks whose output must match native.
#define _GNU_SOURCE
#include <errno.h>
#define FUTEX_WAIT 0
#define FUTEX_WAKE 1
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

static atomic_int word, a_waiting, a_done, release, b_waiting, b_woken;
static pid_t a_tid;

static long futex(atomic_int *addr, int op, int val) { return syscall(SYS_futex, addr, op, val, NULL, NULL, 0); }
static void on_usr1(int sig) { (void)sig; }

static void *thread_a(void *arg) {
  (void)arg;
  a_tid = gettid();
  atomic_store(&a_waiting, 1);
  long r = futex(&word, FUTEX_WAIT, 0); // interrupted by SIGUSR1
  printf("a: futex wait returned %ld (%s)\n", r, r < 0 && errno == EINTR ? "EINTR" : "other");
  atomic_store(&a_done, 1);
  while (!atomic_load(&release)) usleep(1000); // stay alive while b waits
  return NULL;
}

static void *thread_b(void *arg) {
  (void)arg;
  atomic_store(&b_waiting, 1);
  while (futex(&word, FUTEX_WAIT, 0) != 0 && errno == EINTR) {}
  atomic_store(&b_woken, 1);
  return NULL;
}

static double ms(clockid_t c) {
  struct timespec t;
  clock_gettime(c, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(void) {
  struct sigaction sa = { .sa_handler = on_usr1 }; // no SA_RESTART
  sigaction(SIGUSR1, &sa, NULL);

  // A waiter interrupted by a signal must not keep its place in the queue:
  // the next wake belongs to the thread still waiting.
  pthread_t a, b;
  pthread_create(&a, NULL, thread_a, NULL);
  while (!atomic_load(&a_waiting)) sched_yield();
  usleep(20000);
  syscall(SYS_tgkill, getpid(), a_tid, SIGUSR1);
  while (!atomic_load(&a_done)) sched_yield();
  pthread_create(&b, NULL, thread_b, NULL);
  while (!atomic_load(&b_waiting)) sched_yield();
  usleep(20000);
  long n = futex(&word, FUTEX_WAKE, 1);
  pthread_join(b, NULL);
  atomic_store(&release, 1);
  pthread_join(a, NULL);
  printf("wake woke %ld, b woken %d\n", n, atomic_load(&b_woken));

  // An absolute sleep on the monotonic clock ends at that clock's time.
  double t0 = ms(CLOCK_MONOTONIC);
  struct timespec until;
  clock_gettime(CLOCK_MONOTONIC, &until);
  until.tv_nsec += 50 * 1000000;
  if (until.tv_nsec >= 1000000000) { until.tv_sec++; until.tv_nsec -= 1000000000; }
  clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &until, NULL);
  double slept = ms(CLOCK_MONOTONIC) - t0;
  printf("absolute sleep: %s\n", slept >= 50 && slept < 500 ? "about 50 ms" : "wrong");
  return 0;
}
