// Pseudo-terminals: a program holds one end, as tmux and script do, and a
// session runs on the other.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static int master, ready[2];
static pid_t child;

// Run `body` in a new session on a new terminal.
static void start(void (*body)(void)) {
  master = posix_openpt(O_RDWR | O_NOCTTY);
  grantpt(master);
  unlockpt(master);
  struct winsize size = {33, 77, 0, 0};
  ioctl(master, TIOCSWINSZ, &size);
  pipe(ready);
  if ((child = fork())) { char c; read(ready[0], &c, 1); return; }
  setsid();
  int fd = open(ptsname(master), O_RDWR);
  close(master);
  for (int i = 0; i < 3; i++) dup2(fd, i);
  close(fd);
  body();
  fflush(stdout);
  _exit(0);
}

// Read until the terminal is closed, and how the session ended.
static void finish(void) {
  static char got[300000];
  size_t n = 0;
  ssize_t r;
  int status;
  while ((r = read(master, got + n, sizeof got - n)) > 0) n += r;
  printf("%zu bytes then %s\n", n, r < 0 ? strerror(errno) : "end");
  if (n < 1000) fwrite(got, 1, n, stdout);
  close(master);
  waitpid(child, &status, 0);
  printf("status %#x\n", status);
}

static void go(void) { write(ready[1], "", 1); }

static void session(void) {
  struct winsize size;
  struct stat st, by_name;
  char line[80];
  ioctl(0, TIOCGWINSZ, &size);
  fstat(0, &st);
  printf("%d by %d, terminal %d, foreground %d\n", size.ws_row, size.ws_col, isatty(0), tcgetpgrp(0) == getpid());
  printf("name %d, /dev/tty %d\n", !stat(ttyname(0), &by_name) && st.st_ino == by_name.st_ino && S_ISCHR(st.st_mode), open("/dev/tty", O_RDWR) > 0);
  fflush(stdout);
  go();
  printf("line: %s", fgets(line, sizeof line, stdin));
}
static void waits(void) { go(); for (;;) pause(); }
static void floods(void) { static char x[200000]; memset(x, 'x', sizeof x); go(); write(1, x, sizeof x); }

int main(void) {
  int status;
  start(session); write(master, "typex\177d\n", 8); finish();
  start(waits); write(master, "\003", 1); finish();
  start(floods); finish();
  start(waits); close(master); waitpid(child, &status, 0); printf("hung up: %#x\n", status);
  master = posix_openpt(O_RDWR);
  struct pollfd p = {master, POLLIN, 0};
  printf("quiet: %d\n", poll(&p, 1, 0));
  return 0;
}
