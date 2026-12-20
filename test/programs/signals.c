// Signal delivery, masks, restart rules, faults and the floating-point state
// a handler must not disturb. Output must match native Linux exactly.
#define _GNU_SOURCE
#include <errno.h>
#include <setjmp.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t hits, last, depth, maxdepth;
static sigjmp_buf jb;

static void count(int sig) { hits++; last = sig; }

static void info(int sig, siginfo_t *si, void *uc) {
  (void)uc;
  printf("info: sig %d code %d from self %d\n", sig, si->si_code, si->si_pid == getpid());
}

static void nested(int sig) {
  depth++;
  if (depth > maxdepth) maxdepth = depth;
  if (sig == SIGUSR1) raise(SIGUSR2);
  depth--;
}

static void fault(int sig, siginfo_t *si, void *uc) {
  (void)uc;
  printf("fault: sig %d addr %s\n", sig, si->si_addr == (void *)16 ? "16" : "other");
  siglongjmp(jb, 1);
}

static void clobber(int sig) {
  (void)sig;
  volatile double x = 1.5;
  for (int i = 0; i < 10; i++) x = x * 3.25 + 1;
  volatile long double y = x;
  y *= 7;
}

static void on_alt(int sig) {
  char here;
  stack_t ss;
  sigaltstack(NULL, &ss);
  printf("altstack: sig %d on %d inside %d\n", sig, (ss.ss_flags & SS_ONSTACK) != 0,
         (char *)&here > (char *)ss.ss_sp && (char *)&here < (char *)ss.ss_sp + ss.ss_size);
}

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  struct sigaction sa;

  // A plain handler and raise.
  signal(SIGUSR1, count);
  raise(SIGUSR1);
  printf("handler: hits %d last %d\n", hits, last);

  // SA_SIGINFO with kill.
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = info;
  sa.sa_flags = SA_SIGINFO;
  sigaction(SIGUSR2, &sa, NULL);
  kill(getpid(), SIGUSR2);

  // Blocked signals stay pending until unblocked.
  sigset_t set, old, pend;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, &old);
  hits = 0;
  raise(SIGUSR1);
  sigpending(&pend);
  printf("blocked: hits %d pending %d\n", hits, sigismember(&pend, SIGUSR1));
  sigprocmask(SIG_SETMASK, &old, NULL);
  printf("unblocked: hits %d\n", hits);

  // Nested delivery: SIGUSR2 raised inside the SIGUSR1 handler.
  signal(SIGUSR1, nested);
  signal(SIGUSR2, nested);
  raise(SIGUSR1);
  printf("nested: max depth %d\n", maxdepth);

  // SA_NODEFER lets the same signal interrupt its own handler; without it
  // the second one waits.
  // Faults: a handler for SIGSEGV that jumps out.
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = fault;
  sa.sa_flags = SA_SIGINFO | SA_NODEFER;
  sigaction(SIGSEGV, &sa, NULL);
  if (!sigsetjmp(jb, 1)) { volatile int *p = (int *)16; *p = 1; }
  if (!sigsetjmp(jb, 1)) { volatile int *p = (int *)16; printf("%d\n", *p); }
  printf("after faults\n");

  // Floating-point state survives a handler that uses it.
  signal(SIGUSR1, clobber);
  volatile double a = 2.0 / 3.0;
  volatile long double b = 1.0L / 3.0L;
  raise(SIGUSR1);
  printf("fp: %.17g %.21Lg\n", a, b);

  // An alternate stack.
  stack_t ss = { .ss_sp = malloc(65536), .ss_size = 65536 };
  sigaltstack(&ss, NULL);
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_alt;
  sa.sa_flags = SA_ONSTACK;
  sigaction(SIGUSR2, &sa, NULL);
  raise(SIGUSR2);

  // A blocking read interrupted by alarm: EINTR without SA_RESTART,
  // restarted with it (the writer then supplies data).
  int p[2];
  pipe(p);
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = count;
  sigaction(SIGALRM, &sa, NULL);
  alarm(1);
  char c;
  ssize_t n = read(p[0], &c, 1);
  printf("read: %zd %s\n", n, n < 0 && errno == EINTR ? "EINTR" : "?");
  sa.sa_flags = SA_RESTART;
  sigaction(SIGALRM, &sa, NULL);
  pid_t kid = fork();
  if (kid == 0) { usleep(300000); write(p[1], "x", 1); _exit(0); }
  hits = 0;
  struct itimerval it = { .it_value = { 0, 100000 } };
  setitimer(ITIMER_REAL, &it, NULL);
  n = read(p[0], &c, 1);
  printf("restarted: %zd %c hits %d\n", n, c, hits);
  waitpid(kid, NULL, 0);

  // nanosleep is never restarted.
  alarm(1);
  struct timespec req = { 5, 0 }, rem;
  int r = nanosleep(&req, &rem);
  printf("nanosleep: %d %s rem>3 %d\n", r, errno == EINTR ? "EINTR" : "?", rem.tv_sec >= 3);

  // sigsuspend waits with a temporary mask; sigtimedwait takes a blocked signal.
  sigprocmask(SIG_BLOCK, &set, &old);
  kid = fork();
  if (kid == 0) { usleep(100000); kill(getppid(), SIGUSR1); _exit(0); }
  signal(SIGUSR1, count);
  hits = 0;
  sigset_t none;
  sigemptyset(&none);
  sigsuspend(&none);
  printf("sigsuspend: hits %d\n", hits);
  waitpid(kid, NULL, 0);
  kid = fork();
  if (kid == 0) { kill(getppid(), SIGUSR1); _exit(0); }
  siginfo_t si;
  int got = sigwaitinfo(&set, &si);
  printf("sigwaitinfo: %d from child %d\n", got, si.si_pid == kid);
  waitpid(kid, NULL, 0);
  struct timespec ts = { 0, 50000000 };
  got = sigtimedwait(&set, &si, &ts);
  printf("sigtimedwait: %d %s\n", got, errno == EAGAIN ? "EAGAIN" : "?");
  sigprocmask(SIG_SETMASK, &old, NULL);

  // SIGCHLD, and the statuses wait reports.
  signal(SIGCHLD, count);
  hits = 0;
  int st;
  kid = fork();
  if (kid == 0) _exit(42);
  waitpid(kid, &st, 0);
  printf("exit: %d status %d sigchld %d\n", WIFEXITED(st), WEXITSTATUS(st), hits);
  kid = fork();
  if (kid == 0) { pause(); _exit(1); }
  kill(kid, SIGTERM);
  waitpid(kid, &st, 0);
  printf("killed: %d sig %d\n", WIFSIGNALED(st), WTERMSIG(st));
  kid = fork();
  // No core dump wherever this runs, so the core flag means the same everywhere. A core
  // limit of 0 is not enough where core_pattern pipes to a handler (as on CI): also not dumpable.
  if (kid == 0) { struct rlimit no = { 0, 0 }; setrlimit(RLIMIT_CORE, &no); prctl(PR_SET_DUMPABLE, 0); signal(SIGSEGV, SIG_DFL); volatile int *q = 0; return *q; }
  waitpid(kid, &st, 0);
  printf("segv: sig %d core %d\n", WTERMSIG(st), WCOREDUMP(st) != 0);

  // SIGPIPE: ignored gives EPIPE.
  signal(SIGPIPE, SIG_IGN);
  pipe(p);
  close(p[0]);
  errno = 0;
  n = write(p[1], "x", 1);
  printf("sigpipe ignored: %zd %s\n", n, errno == EPIPE ? "EPIPE" : "?");
  signal(SIGPIPE, SIG_DFL);
  kid = fork();
  if (kid == 0) { write(p[1], "x", 1); _exit(0); }
  waitpid(kid, &st, 0);
  printf("sigpipe default: sig %d\n", WTERMSIG(st));

  // abort ends with SIGABRT.
  kid = fork();
  if (kid == 0) abort();
  waitpid(kid, &st, 0);
  printf("abort: sig %d\n", WTERMSIG(st));
  return 0;
}
