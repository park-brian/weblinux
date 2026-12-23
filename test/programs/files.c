// File system calls whose corner cases programs meet: paths that end in a
// slash, `..` after a link, sendfile into a full pipe, locks and limits.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define SHOW(call) do { errno = 0; long r = (call); printf("%s: %ld %s\n", #call, r, r < 0 ? strerror(errno) : ""); } while (0)

static char data[300000];

// Send the file into a pipe that a child reads slowly, and check what it got.
static void send(int nonblocking, int with_offset) {
  int p[2], f = open("big", O_RDONLY), status;
  pipe(p);
  if (!fork()) {
    static char got[sizeof data + 1];
    size_t n = 0;
    ssize_t r;
    close(p[1]);
    while ((r = read(p[0], got + n, 5000)) > 0) { n += r; usleep(100); }
    _exit(n == sizeof data && !memcmp(got, data, n) ? 0 : 1);
  }
  close(p[0]);
  if (nonblocking) fcntl(p[1], F_SETFL, O_NONBLOCK);
  off_t off = 0;
  for (size_t sent = 0; sent < sizeof data;) {
    ssize_t r = sendfile(p[1], f, with_offset ? &off : NULL, sizeof data - sent);
    if (r > 0) sent += r;
    else if (r < 0 && errno == EAGAIN) usleep(100);
    else break;
  }
  close(p[1]);
  wait(&status);
  printf("sendfile %d %d: %s, at %ld and %ld\n", nonblocking, with_offset, status ? "wrong" : "right", (long)off, (long)lseek(f, 0, SEEK_CUR));
  close(f);
}

int main(void) {
  char dir[] = "/tmp/filesXXXXXX", name[32];
  struct stat st;
  chdir(mkdtemp(dir));
  for (size_t i = 0; i < sizeof data; i++) data[i] = i * 7 + (i >> 8);
  int big = open("big", O_CREAT | O_RDWR, 0644);
  write(big, data, sizeof data);
  for (int i = 0; i < 4; i++) send(i & 1, i >> 1);

  mkdir("d", 0755); mkdir("d/sub", 0755); mkdir("e", 0755);
  symlink("d/sub", "link"); symlink("big", "biglink"); symlink("e/new", "dangling");
  SHOW(open("big/", O_RDONLY));
  SHOW(stat("biglink/", &st));
  SHOW((lstat("link/", &st), S_ISDIR(st.st_mode)));
  SHOW(stat("link/../sub", &st));
  SHOW(stat("nowhere/../d", &st));
  SHOW(open("dangling", O_CREAT | O_EXCL | O_RDWR, 0644));
  SHOW(close(open("dangling", O_CREAT | O_RDWR, 0644)));
  SHOW(access("e/new", F_OK));
  SHOW(rmdir("e/."));
  SHOW(rename("d", "link/x"));
  SHOW(rename("/", "x"));

  struct flock l = { .l_type = F_WRLCK, .l_whence = SEEK_SET };
  SHOW(fcntl(big, F_GETLK, &l));
  SHOW(l.l_type == F_UNLCK);
  SHOW(getrandom((void *)1, 1UL << 62, 0));
  int p[2];
  pipe(p);
  SHOW(fcntl(p[0], F_GETPIPE_SZ));

  snprintf(name, sizeof name, "/dev/fd/%d", big);
  int again = open(name, O_RDONLY);
  SHOW(lseek(again, 0, SEEK_CUR));
  struct rlimit lim = { 50, 60 };
  SHOW(setrlimit(RLIMIT_NOFILE, &lim));
  SHOW(fcntl(big, F_DUPFD, 49));
  SHOW(fcntl(big, F_DUPFD, 49));
  SHOW(fcntl(big, F_DUPFD, 50));

  mkdir("gone", 0755); chdir("gone"); rmdir("../gone");
  SHOW(getcwd(name, sizeof name) ? 0 : -1);
  chdir(dir);
  return system("rm -r \"$PWD\"");
}
