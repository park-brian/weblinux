// Unix domain sockets: checks whose output must match native.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static const char *err(long r) { return r < 0 ? strerror(errno) : "ok"; }

static short revents(int fd) {
  struct pollfd p = { .fd = fd, .events = POLLIN | POLLOUT | POLLRDHUP };
  poll(&p, 1, 0);
  return p.revents;
}

static void stream_pair(void) {
  int sv[2];
  char buf[64];
  socketpair(AF_UNIX, SOCK_STREAM, 0, sv);
  write(sv[0], "abc", 3);
  write(sv[0], "def", 3);
  long n = recv(sv[1], buf, 2, MSG_PEEK);
  printf("stream peek %ld %.2s\n", n, buf);
  n = read(sv[1], buf, sizeof buf);
  printf("stream read %ld %.*s\n", n, (int)n, buf);
  n = recv(sv[1], buf, sizeof buf, MSG_DONTWAIT);
  printf("stream empty: %s\n", err(n));
  printf("stream poll %#x\n", revents(sv[1]));
  shutdown(sv[0], SHUT_WR);
  n = read(sv[1], buf, sizeof buf);
  printf("after shutdown: read %ld, poll %#x\n", n, revents(sv[1]));
  write(sv[1], "back", 4);
  n = read(sv[0], buf, sizeof buf);
  printf("other way still open: %ld %.*s\n", n, (int)n, buf);
  close(sv[1]);
  printf("peer closed: poll %#x\n", revents(sv[0]));
  n = send(sv[0], "x", 1, MSG_NOSIGNAL);
  printf("send to closed: %s\n", err(n));
  close(sv[0]);
}

static void dgram_pair(int type, const char *name) {
  int sv[2];
  char buf[64];
  socketpair(AF_UNIX, type, 0, sv);
  send(sv[0], "first", 5, 0);
  send(sv[0], "second", 6, 0);
  send(sv[0], "", 0, 0);
  long n = recv(sv[1], buf, sizeof buf, 0);
  printf("%s one message: %ld %.*s\n", name, n, (int)n, buf);
  struct iovec iov = { buf, 3 };
  struct msghdr m = { .msg_iov = &iov, .msg_iovlen = 1 };
  n = recvmsg(sv[1], &m, 0);
  printf("%s truncated: %ld %.3s, MSG_TRUNC %d\n", name, n, buf, !!(m.msg_flags & MSG_TRUNC));
  n = recv(sv[1], buf, sizeof buf, MSG_DONTWAIT);
  printf("%s empty message: %ld\n", name, n);
  n = recv(sv[1], buf, sizeof buf, MSG_DONTWAIT);
  printf("%s nothing left: %s\n", name, err(n));
  int t; socklen_t len = sizeof t;
  getsockopt(sv[0], SOL_SOCKET, SO_TYPE, &t, &len);
  printf("%s SO_TYPE %d\n", name, t);
  close(sv[0]);
  close(sv[1]);
}

/** A listening socket at addr, a client connected to it, and the accepted end. */
static void named(struct sockaddr_un *addr, socklen_t alen, const char *name) {
  char buf[64];
  int srv = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  int c = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("%s connect before bind: %s\n", name, err(connect(c, (void *)addr, alen)));
  printf("%s bind: %s\n", name, err(bind(srv, (void *)addr, alen)));
  int again = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("%s bind again: %s\n", name, err(bind(again, (void *)addr, alen)));
  close(again);
  printf("%s connect before listen: %s\n", name, err(connect(c, (void *)addr, alen)));
  listen(srv, 4);
  fcntl(srv, F_SETFL, O_NONBLOCK);
  int acc = accept(srv, NULL, NULL);
  printf("%s accept with none waiting: %s\n", name, err(acc));
  fcntl(srv, F_SETFL, 0);
  printf("%s listener poll %#x\n", name, revents(srv));
  printf("%s connect: %s\n", name, err(connect(c, (void *)addr, alen)));
  printf("%s listener poll %#x\n", name, revents(srv));
  struct sockaddr_un got;
  socklen_t glen = sizeof got;
  acc = accept4(srv, (void *)&got, &glen, SOCK_NONBLOCK);
  printf("%s accepted, peer address length %d, nonblocking %d\n", name, glen, !!(fcntl(acc, F_GETFL) & O_NONBLOCK));
  glen = sizeof got;
  getpeername(c, (void *)&got, &glen);
  printf("%s client's peer name matches: %d\n", name, glen == alen && !memcmp(&got, addr, alen));
  glen = sizeof got;
  getsockname(acc, (void *)&got, &glen);
  printf("%s accepted socket's name matches: %d\n", name, glen == alen && !memcmp(&got, addr, alen));
  struct ucred cred; socklen_t clen = sizeof cred;
  getsockopt(acc, SOL_SOCKET, SO_PEERCRED, &cred, &clen);
  printf("%s peer pid is ours: %d\n", name, cred.pid == getpid());
  write(c, "ping", 4);
  long n = read(acc, buf, sizeof buf);
  printf("%s server got %ld %.*s\n", name, n, (int)n, buf);
  close(c);
  printf("%s read after client close: %ld\n", name, read(acc, buf, sizeof buf));
  close(acc);
  close(srv);
}

static void pass_descriptor(void) {
  int sv[2], p[2];
  char buf[64];
  socketpair(AF_UNIX, SOCK_STREAM, 0, sv);
  pipe(p);
  union { struct cmsghdr h; char space[CMSG_SPACE(sizeof(int))]; } ctl;
  struct iovec iov = { "fd", 2 };
  struct msghdr m = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = &ctl, .msg_controllen = sizeof ctl };
  struct cmsghdr *h = CMSG_FIRSTHDR(&m);
  h->cmsg_level = SOL_SOCKET;
  h->cmsg_type = SCM_RIGHTS;
  h->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(h), &p[0], sizeof(int));
  printf("sendmsg: %ld\n", (long)sendmsg(sv[0], &m, 0));
  close(p[0]);
  write(p[1], "through the pipe", 16);
  close(p[1]);
  memset(&ctl, 0, sizeof ctl);
  iov = (struct iovec){ buf, sizeof buf };
  m = (struct msghdr){ .msg_iov = &iov, .msg_iovlen = 1, .msg_control = &ctl, .msg_controllen = sizeof ctl };
  long n = recvmsg(sv[1], &m, MSG_CMSG_CLOEXEC);
  h = CMSG_FIRSTHDR(&m);
  printf("recvmsg %ld %.*s, control level %d type %d len %zu\n", n, (int)n, buf, h->cmsg_level, h->cmsg_type, (size_t)h->cmsg_len);
  int fd;
  memcpy(&fd, CMSG_DATA(h), sizeof fd);
  printf("received descriptor is close-on-exec: %d\n", fcntl(fd, F_GETFD) & FD_CLOEXEC);
  n = read(fd, buf, sizeof buf);
  printf("read through it: %ld %.*s\n", n, (int)n, buf);
  close(fd);
  close(sv[0]);
  close(sv[1]);
}

static void across_fork(void) {
  int sv[2];
  char buf[64];
  socketpair(AF_UNIX, SOCK_STREAM, 0, sv);
  if (fork() == 0) {
    close(sv[0]);
    read(sv[1], buf, 4);
    write(sv[1], "pong", 4);
    _exit(0);
  }
  close(sv[1]);
  write(sv[0], "ping", 4);
  long n = read(sv[0], buf, sizeof buf);
  printf("child answered %ld %.*s\n", n, (int)n, buf);
  wait(NULL);
  printf("after child exit: read %ld\n", read(sv[0], buf, sizeof buf));
  close(sv[0]);
}

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  stream_pair();
  dgram_pair(SOCK_DGRAM, "dgram");
  dgram_pair(SOCK_SEQPACKET, "seqpacket");
  struct sockaddr_un a = { .sun_family = AF_UNIX };
  snprintf(a.sun_path, sizeof a.sun_path, "/tmp/wl-sockets-%d", getpid());
  unlink(a.sun_path);
  named(&a, offsetof(struct sockaddr_un, sun_path) + strlen(a.sun_path) + 1, "path");
  printf("path still there after close: %d\n", access(a.sun_path, F_OK) == 0);
  unlink(a.sun_path);
  int len = snprintf(a.sun_path + 1, sizeof a.sun_path - 1, "wl-sockets-%d", getpid());
  a.sun_path[0] = 0;
  named(&a, offsetof(struct sockaddr_un, sun_path) + 1 + len, "abstract");
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("abstract name freed: %s\n", err(connect(s, (void *)&a, offsetof(struct sockaddr_un, sun_path) + 1 + len)));
  close(s);
  int p[2];
  pipe(p);
  printf("socket call on a pipe: %s\n", err(shutdown(p[0], SHUT_RD)));
  close(p[0]);
  close(p[1]);
  pass_descriptor();
  across_fork();
  return 0;
}
