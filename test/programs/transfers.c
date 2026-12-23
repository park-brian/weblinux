// Writes larger than a pipe or a socket holds: a blocking one returns when
// all of it went, a signal's handler ends it at what went so far, and one
// that does not block takes what fits. Also reads that wait for all they asked
// for, and calls that give up after a time.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

static char data[1000000], got[sizeof data + 1];
static int fds[2], in, out;

static void nothing(int sig) { (void)sig; }

// A child that reads `limit` bytes slowly, checks them and exits.
static void reader(size_t limit, int signals) {
  if (fork()) { close(in); return; }
  close(out);
  size_t n = 0;
  ssize_t r;
  while (n < limit && (r = read(in, got + n, limit - n < 20000 ? limit - n : 20000)) > 0) n += r;
  if (signals) { usleep(50000); kill(getppid(), SIGUSR1); while ((r = read(in, got + n, sizeof got - n)) > 0) n += r; }
  _exit(memcmp(got, data, n) ? 1 : 0);
}

static void check(const char *what, int ok) {
  int status;
  close(out);
  wait(&status);
  printf("%s: %s, data %s\n", what, ok ? "as expected" : "wrong", status ? "wrong" : "right");
}

int main(void) {
  for (size_t i = 0; i < sizeof data; i++) data[i] = i * 7 + (i >> 8);
  for (int sock = 0; sock < 2; sock++) {
#define OPEN() (sock ? socketpair(AF_UNIX, SOCK_STREAM, 0, fds) : pipe(fds), in = fds[0], out = fds[1])
    printf("%s\n", sock ? "socket" : "pipe");
    OPEN(); reader(sizeof data, 0);
    check("write", write(out, data, sizeof data) == sizeof data);

    OPEN(); reader(sizeof data, 0);
    struct iovec v[2] = {{data, 300000}, {data + 300000, 700000}};
    check("writev", writev(out, v, 2) == sizeof data);

    struct sigaction sa = {.sa_handler = nothing, .sa_flags = SA_RESTART};
    sigaction(SIGUSR1, &sa, NULL);
    OPEN(); reader(100000, 1);
    ssize_t n = write(out, data, sizeof data);
    check("interrupted", n >= 100000 && n < (ssize_t)sizeof data);

    signal(SIGPIPE, SIG_IGN);
    OPEN(); reader(100000, 0);
    n = write(out, data, sizeof data);
    check("reader leaves", n >= 100000 && n < (ssize_t)sizeof data);

    OPEN();
    fcntl(out, F_SETFL, O_NONBLOCK);
    n = write(out, data, sizeof data);
    printf("full: %d\n", n > 0 && n < (ssize_t)sizeof data);
    while (write(out, data, 1) == 1) {}
    printf("then: %s\n", strerror(errno));
    close(in); close(out);
  }
  socketpair(AF_UNIX, SOCK_STREAM, 0, fds);
  if (!fork()) {
    for (int i = 0; i < 4; i++) { usleep(1000); write(fds[1], data + i * 1000, 1000); }
    _exit(0);
  }
  printf("nothing: %zd\n", write(fds[1], "", 0));
  printf("all: %zd", recv(fds[0], got, 4000, MSG_WAITALL));
  printf(" %s\n", memcmp(got, data, 4000) ? "wrong" : "right");
  struct timeval soon = {0, 20000};
  setsockopt(fds[0], SOL_SOCKET, SO_RCVTIMEO, &soon, sizeof soon);
  setsockopt(fds[1], SOL_SOCKET, SO_SNDTIMEO, &soon, sizeof soon);
  printf("late: %zd %s\n", read(fds[0], got, 1), strerror(errno));
  while (write(fds[1], data, sizeof data) > 0) {}
  printf("stuck: %s\n", strerror(errno));
  return 0;
}
