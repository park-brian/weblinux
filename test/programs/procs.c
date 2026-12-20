// Processes: fork, exec, wait, pipes, dup2, vfork, posix_spawn, process
// groups and descriptor inheritance. Output must match native Linux.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void reap(pid_t pid, const char *what) {
  int st;
  pid_t r = waitpid(pid, &st, 0);
  printf("%s: reaped %d exited %d status %d\n", what, r == pid, WIFEXITED(st), WEXITSTATUS(st));
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc > 1 && !strcmp(argv[1], "child")) {
    printf("child: argv %s %s cloexec-closed %d\n", argv[1], argc > 2 ? argv[2] : "-", fcntl(5, F_GETFD) < 0);
    return 9;
  }
  if (argc > 1 && !strcmp(argv[1], "upper")) {
    int c;
    while ((c = getchar()) != EOF) putchar(c >= 'a' && c <= 'z' ? c - 32 : c);
    return 0;
  }

  // fork and exit status; memory is copied, not shared.
  int shared = 1;
  pid_t pid = fork();
  if (pid == 0) { shared = 2; _exit(shared + 3); }
  int st;
  waitpid(pid, &st, 0);
  printf("fork: parent sees %d, child status %d\n", shared, WEXITSTATUS(st));

  // A pipeline: parent writes, child upper-cases, parent reads.
  int to[2], from[2];
  pipe(to);
  pipe(from);
  pid = fork();
  if (pid == 0) {
    dup2(to[0], 0); dup2(from[1], 1);
    close(to[0]); close(to[1]); close(from[0]); close(from[1]);
    execl(argv[0], argv[0], "upper", (char *)0);
    _exit(127);
  }
  close(to[0]); close(from[1]);
  write(to[1], "pipes work\n", 11);
  close(to[1]);
  char buf[64];
  ssize_t n, total = 0;
  while ((n = read(from[0], buf + total, sizeof buf - 1 - total)) > 0) total += n;
  buf[total] = 0;
  printf("pipeline: %s", buf);
  close(from[0]);
  reap(pid, "pipeline");

  // exec closes O_CLOEXEC descriptors and passes argv.
  int fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
  dup3(fd, 5, O_CLOEXEC);
  pid = fork();
  if (pid == 0) { execl(argv[0], argv[0], "child", "arg", (char *)0); _exit(127); }
  reap(pid, "exec");
  close(5);
  close(fd);

  // exec failure reports errno.
  pid = fork();
  if (pid == 0) { execl("/nonexistent", "x", (char *)0); _exit(errno == ENOENT ? 50 : 51); }
  reap(pid, "exec missing");

  // vfork: the parent waits until the child execs or exits.
  volatile int marker = 0;
  pid = vfork();
  if (pid == 0) { marker = 1; _exit(4); }
  printf("vfork: marker %d\n", marker);
  reap(pid, "vfork");

  // posix_spawn with file actions.
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
  char *args[] = { argv[0], "child", "spawned", 0 };
  if (posix_spawn(&pid, argv[0], &fa, NULL, args, environ) == 0) reap(pid, "posix_spawn");
  posix_spawn_file_actions_destroy(&fa);

  // wait for any child, WNOHANG, and ECHILD.
  pid_t a = fork();
  if (a == 0) { usleep(50000); _exit(1); }
  printf("wnohang: %d\n", waitpid(-1, NULL, WNOHANG));
  pid_t b = wait(&st);
  printf("wait any: got first %d status %d\n", b == a, WEXITSTATUS(st));
  printf("echild: %d %s\n", wait(NULL), errno == ECHILD ? "ECHILD" : "?");

  // Process groups.
  pid = fork();
  if (pid == 0) {
    setpgid(0, 0);
    printf("pgrp: child leads %d\n", getpgrp() == getpid());
    _exit(0);
  }
  reap(pid, "pgrp");
  pid = fork();
  if (pid == 0) {
    pid_t s1 = setsid();
    printf("setsid: new session %d, again %d\n", s1 == getpid(), setsid() < 0 ? errno : 0);
    _exit(0);
  }
  reap(pid, "setsid");

  // A pipe read end sees EOF once every writer, including in children, closes.
  int p[2];
  pipe(p);
  pid = fork();
  if (pid == 0) { close(p[0]); write(p[1], "abc", 3); _exit(0); }
  close(p[1]);
  total = 0;
  while ((n = read(p[0], buf, sizeof buf)) > 0) total += n;
  printf("eof: read %zd then %zd\n", total, n);
  reap(pid, "eof");

  // poll and select on a pipe.
  pipe(p);
  struct pollfd pf = { .fd = p[0], .events = POLLIN };
  printf("poll empty: %d\n", poll(&pf, 1, 0));
  write(p[1], "z", 1);
  printf("poll ready: %d revents %d\n", poll(&pf, 1, 100), pf.revents);
  fd_set rs;
  FD_ZERO(&rs);
  FD_SET(p[0], &rs);
  struct timeval tv = { 0, 1000 };
  printf("select: %d %d\n", select(p[0] + 1, &rs, NULL, NULL, &tv), FD_ISSET(p[0], &rs) != 0);
  close(p[1]);
  read(p[0], buf, 1);
  printf("poll hup: %d revents %d\n", poll(&pf, 1, 0), pf.revents);

  // A blocking write into a full pipe waits for the reader.
  pipe(p);
  pid = fork();
  if (pid == 0) {
    close(p[0]);
    static char big[200000];
    memset(big, 'q', sizeof big);
    size_t done = 0;
    while (done < sizeof big) { n = write(p[1], big + done, sizeof big - done); if (n <= 0) _exit(2); done += n; }
    _exit(0);
  }
  close(p[1]);
  total = 0;
  while ((n = read(p[0], buf, sizeof buf)) > 0) total += n;
  printf("big: %zd\n", total);
  reap(pid, "big");
  return 0;
}
