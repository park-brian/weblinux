// Internet sockets inside the guest (step 7.1): TCP and UDP over IPv4 and
// IPv6 loopback, a dual-stack listener, ephemeral ports, a non-blocking
// connect, refused and unreachable connections, and the names each side sees.
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static const char *show(struct sockaddr_storage *ss) {
  static char out[80];
  char ip[INET6_ADDRSTRLEN];
  if (ss->ss_family == AF_INET) {
    struct sockaddr_in *a = (struct sockaddr_in *)ss;
    inet_ntop(AF_INET, &a->sin_addr, ip, sizeof ip);
    snprintf(out, sizeof out, "%s:%s", ip, ntohs(a->sin_port) ? "port" : "0");
  } else {
    struct sockaddr_in6 *a = (struct sockaddr_in6 *)ss;
    inet_ntop(AF_INET6, &a->sin6_addr, ip, sizeof ip);
    snprintf(out, sizeof out, "[%s]:%s", ip, ntohs(a->sin6_port) ? "port" : "0");
  }
  return out;
}

static int port_of(int fd) {
  struct sockaddr_storage ss; socklen_t n = sizeof ss;
  getsockname(fd, (struct sockaddr *)&ss, &n);
  return ntohs(ss.ss_family == AF_INET ? ((struct sockaddr_in *)&ss)->sin_port : ((struct sockaddr_in6 *)&ss)->sin6_port);
}

static void names(const char *who, int fd) {
  struct sockaddr_storage a, b; socklen_t n = sizeof a, m = sizeof b;
  getsockname(fd, (struct sockaddr *)&a, &n);
  printf("%s: local %s", who, show(&a));
  if (getpeername(fd, (struct sockaddr *)&b, &m) == 0) printf(", peer %s", show(&b));
  printf("\n");
}

// A TCP round trip: the child connects to `to` and sends, the parent accepts and answers.
static void tcp(const char *label, int lfd, struct sockaddr *to, socklen_t len, int family) {
  pid_t pid = fork();
  if (pid == 0) {
    int c = socket(family, SOCK_STREAM, 0), one = 1;
    setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    if (connect(c, to, len) < 0) { perror("connect"); _exit(1); }
    write(c, "ping", 4);
    char buf[16] = {0};
    read(c, buf, sizeof buf - 1);
    printf("%s client got %s\n", label, buf);
    _exit(0);
  }
  struct sockaddr_storage peer; socklen_t n = sizeof peer;
  int s = accept(lfd, (struct sockaddr *)&peer, &n);
  printf("%s accepted from %s\n", label, show(&peer));
  names(label, s);
  char buf[16] = {0};
  read(s, buf, sizeof buf - 1);
  write(s, "pong", 4);
  close(s);
  waitpid(pid, 0, 0);
  fflush(stdout);
}

int main(void) {
  setvbuf(stdout, 0, _IOLBF, 0);
  // IPv4: bind to 127.0.0.1 with port 0, listen, connect.
  int l4 = socket(AF_INET, SOCK_STREAM, 0), one = 1;
  setsockopt(l4, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in a4 = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  bind(l4, (struct sockaddr *)&a4, sizeof a4);
  listen(l4, 4);
  a4.sin_port = htons(port_of(l4));
  printf("ephemeral: %d\n", port_of(l4) >= 32768);
  tcp("v4", l4, (struct sockaddr *)&a4, sizeof a4, AF_INET);

  // A second bind to the same port fails; connecting to a closed port is refused.
  int dup = socket(AF_INET, SOCK_STREAM, 0);
  int rc = bind(dup, (struct sockaddr *)&a4, sizeof a4);
  printf("same port: %d %s\n", rc, strerror(errno));
  close(l4);
  int r = socket(AF_INET, SOCK_STREAM, 0);
  rc = connect(r, (struct sockaddr *)&a4, sizeof a4);
  printf("closed port: %d %s\n", rc, strerror(errno));

  // IPv6 wildcard listener, reached over ::1 and over IPv4 (dual stack).
  int l6 = socket(AF_INET6, SOCK_STREAM, 0), v6only = -1; socklen_t ol = sizeof v6only;
  getsockopt(l6, IPPROTO_IPV6, IPV6_V6ONLY, &v6only, &ol);
  printf("v6only: %d\n", v6only);
  struct sockaddr_in6 a6 = { .sin6_family = AF_INET6, .sin6_addr = in6addr_any };
  bind(l6, (struct sockaddr *)&a6, sizeof a6);
  listen(l6, 4);
  a6.sin6_addr = in6addr_loopback;
  a6.sin6_port = htons(port_of(l6));
  tcp("v6", l6, (struct sockaddr *)&a6, sizeof a6, AF_INET6);
  a4.sin_port = a6.sin6_port;
  tcp("dual", l6, (struct sockaddr *)&a4, sizeof a4, AF_INET);

  // Non-blocking connect: EINPROGRESS, then writable with SO_ERROR 0.
  int nb = socket(AF_INET6, SOCK_STREAM | SOCK_NONBLOCK, 0);
  rc = connect(nb, (struct sockaddr *)&a6, sizeof a6);
  printf("non-blocking: %d %s\n", rc, rc ? strerror(errno) : "");
  struct pollfd p = { nb, POLLOUT, 0 };
  int err = -1; ol = sizeof err;
  printf("writable %d, ", poll(&p, 1, 1000));
  getsockopt(nb, SOL_SOCKET, SO_ERROR, &err, &ol);
  printf("SO_ERROR %d\n", err);
  int acc = accept(l6, 0, 0);
  write(nb, "x", 1);
  char c = 0;
  read(acc, &c, 1);
  printf("got %c\n", c);
  close(acc); close(nb); close(l6);

  // UDP: an echo between two sockets, the sender bound on its first send.
  int u = socket(AF_INET, SOCK_DGRAM, 0), v = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in ua = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  bind(u, (struct sockaddr *)&ua, sizeof ua);
  ua.sin_port = htons(port_of(u));
  sendto(v, "one", 3, 0, (struct sockaddr *)&ua, sizeof ua);
  sendto(v, "two!", 4, 0, (struct sockaddr *)&ua, sizeof ua);
  char buf[16];
  struct sockaddr_storage from; socklen_t fl = sizeof from;
  ssize_t got = recvfrom(u, buf, sizeof buf, 0, (struct sockaddr *)&from, &fl);
  printf("udp %zd from %s, sender bound %d\n", got, show(&from), port_of(v) == ntohs(((struct sockaddr_in *)&from)->sin_port));
  got = recv(u, buf, 2, 0);
  printf("udp truncated to %zd\n", got);

  return 0;
}
