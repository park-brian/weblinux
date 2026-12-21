// epoll, eventfd, timerfd and signalfd: checks whose output must match native.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>
#include <unistd.h>

static int ep;

/** epoll_wait with no wait: how many items are ready, and the first one's data. */
static int ready(uint64_t *data) {
  struct epoll_event ev[4];
  int n = epoll_wait(ep, ev, 4, 0);
  if (n > 0 && data) *data = ev[0].data.u64;
  return n;
}

static void add(int fd, uint32_t events, uint64_t data) {
  struct epoll_event ev = { .events = events, .data.u64 = data };
  if (epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev)) perror("epoll_ctl");
}

int main(void) {
  char buf[64];
  uint64_t v = 0, data = 0;

  // eventfd: writes add, a read takes everything, or one in semaphore mode.
  int n, e = eventfd(0, EFD_NONBLOCK);
  v = 3; write(e, &v, 8);
  v = 4; write(e, &v, 8);
  read(e, &v, 8);
  printf("eventfd read %llu\n", (unsigned long long)v);
  printf("eventfd empty: %s\n", read(e, &v, 8) < 0 && errno == EAGAIN ? "EAGAIN" : "other");
  int sem = eventfd(2, EFD_SEMAPHORE);
  read(sem, &v, 8);
  printf("semaphore read %llu, ", (unsigned long long)v);
  read(sem, &v, 8);
  printf("%llu\n", (unsigned long long)v);

  // Level triggered: ready while data is there.
  ep = epoll_create1(EPOLL_CLOEXEC);
  int a[2], b[2], c[2];
  pipe(a); pipe(b); pipe(c);
  add(a[0], EPOLLIN, 111);
  printf("level: %d", ready(NULL));
  write(a[1], "x", 1);
  n = ready(&data);
  printf(" %d", n);
  printf(" %d (data %llu)\n", ready(NULL), (unsigned long long)data);
  read(a[0], buf, sizeof buf);
  printf("level after read: %d\n", ready(NULL));

  // Edge triggered: once per change from not ready to ready.
  add(b[0], EPOLLIN | EPOLLET, 222);
  write(b[1], "y", 1);
  n = ready(&data);
  printf("edge: %d", n);
  printf(" %d", ready(NULL));
  read(b[0], buf, sizeof buf);
  write(b[1], "z", 1);
  printf(" %d (data %llu)\n", ready(NULL), (unsigned long long)data);
  read(b[0], buf, sizeof buf);

  // One shot: disabled after one report, until EPOLL_CTL_MOD.
  add(c[0], EPOLLIN | EPOLLONESHOT, 333);
  write(c[1], "w", 1);
  printf("oneshot: %d", ready(NULL));
  printf(" %d", ready(NULL));
  struct epoll_event ev = { .events = EPOLLIN | EPOLLONESHOT, .data.u64 = 334 };
  epoll_ctl(ep, EPOLL_CTL_MOD, c[0], &ev);
  n = ready(&data);
  printf(" %d (data %llu)\n", n, (unsigned long long)data);
  read(c[0], buf, sizeof buf);

  // Errors.
  ev.events = EPOLLIN;
  printf("add twice: %s\n", epoll_ctl(ep, EPOLL_CTL_ADD, a[0], &ev) < 0 && errno == EEXIST ? "EEXIST" : "other");
  printf("delete unknown: %s\n", epoll_ctl(ep, EPOLL_CTL_DEL, a[1], &ev) < 0 && errno == ENOENT ? "ENOENT" : "other");
  int f = open("/proc/self/exe", O_RDONLY);
  printf("regular file: %s\n", epoll_ctl(ep, EPOLL_CTL_ADD, f, &ev) < 0 && errno == EPERM ? "EPERM" : "other");

  // Writable ends, and hang-up when the writer closes.
  int w = epoll_create1(0);
  struct epoll_event out = { .events = EPOLLOUT, .data.u64 = 1 };
  epoll_ctl(w, EPOLL_CTL_ADD, a[1], &out);
  printf("pipe writable: %d\n", epoll_wait(w, &out, 1, 0));
  close(a[1]);
  struct epoll_event got;
  epoll_ctl(ep, EPOLL_CTL_DEL, b[0], NULL);
  epoll_ctl(ep, EPOLL_CTL_DEL, c[0], NULL);
  n = epoll_wait(ep, &got, 1, 0);
  printf("hang-up: %d %s\n", n, n == 1 && got.events & EPOLLHUP ? "EPOLLHUP" : "-");
  // An item goes with the last descriptor of its description.
  close(a[0]);
  printf("after close: %d\n", ready(NULL));

  // timerfd: expires after 20 ms, then every 10 ms; epoll waits for it.
  int t = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK);
  struct itimerspec its = { .it_value = { 0, 20000000 }, .it_interval = { 0, 10000000 } };
  timerfd_settime(t, 0, &its, NULL);
  printf("timer not yet: %s\n", read(t, &v, 8) < 0 && errno == EAGAIN ? "EAGAIN" : "other");
  add(t, EPOLLIN, 444);
  n = epoll_wait(ep, &got, 1, 1000);
  printf("timer wait: %d (data %llu)\n", n, (unsigned long long)got.data.u64);
  usleep(25000);
  read(t, &v, 8);
  printf("expirations at least 2: %s\n", v >= 2 ? "yes" : "no");
  struct itimerspec cur;
  timerfd_gettime(t, &cur);
  printf("interval %ld ms, next within it: %s\n", cur.it_interval.tv_nsec / 1000000, cur.it_value.tv_nsec <= 10000000 ? "yes" : "no");
  memset(&its, 0, sizeof its);
  timerfd_settime(t, 0, &its, NULL);
  timerfd_gettime(t, &cur);
  printf("disarmed: %ld\n", cur.it_value.tv_sec + cur.it_value.tv_nsec);

  // signalfd: a blocked signal is read instead of delivered.
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  int s = signalfd(-1, &set, SFD_NONBLOCK);
  add(s, EPOLLIN, 555);
  epoll_ctl(ep, EPOLL_CTL_DEL, t, NULL);
  printf("signal not yet: %d\n", ready(NULL));
  raise(SIGUSR1);
  n = ready(&data);
  printf("signal ready: %d (data %llu)\n", n, (unsigned long long)data);
  struct signalfd_siginfo si;
  ssize_t got_bytes = read(s, &si, sizeof si);
  printf("read %zd bytes, signal %u, from me: %s\n", got_bytes, si.ssi_signo, si.ssi_pid == (uint32_t)getpid() ? "yes" : "no");
  printf("signal taken: %d\n", ready(NULL));

  // epoll_pwait with an eventfd, and an epoll inside an epoll.
  int inner = epoll_create1(0);
  struct epoll_event iev = { .events = EPOLLIN, .data.u64 = 7 };
  epoll_ctl(inner, EPOLL_CTL_ADD, e, &iev);
  add(inner, EPOLLIN, 666);
  v = 1; write(e, &v, 8);
  sigset_t none;
  sigemptyset(&none);
  n = epoll_pwait(ep, &got, 1, 100, &none);
  printf("nested: %d (data %llu)\n", n, (unsigned long long)got.data.u64);
  return 0;
}
