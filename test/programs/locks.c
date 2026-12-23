// File locks between processes: fcntl's on part of a file, and flock's.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/wait.h>
#include <unistd.h>

static int file, go[2];

static struct flock part(int type, long start, long len) {
  return (struct flock){.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = len};
}

static void lock(const char *who, int cmd, int type, long start, long len) {
  struct flock l = part(type, start, len);
  int r = fcntl(file, cmd, &l);
  printf("%s: %s", who, r ? strerror(errno) : "ok");
  if (cmd == F_GETLK) printf(", type %d from %ld for %ld, held by %s", l.l_type, (long)l.l_start, (long)l.l_len, l.l_type == F_UNLCK ? "nobody" : l.l_pid == getppid() ? "parent" : "other");
  printf("\n");
  fflush(stdout);
}

static void child(void (*body)(void)) {
  int status;
  fflush(stdout);
  if (!fork()) { body(); fflush(stdout); _exit(0); }
  wait(&status);
}

static void tries(void) {
  lock("overlap", F_SETLK, F_RDLCK, 15, 10);
  lock("beside", F_SETLK, F_WRLCK, 20, 10);
  lock("hole", F_SETLK, F_WRLCK, 13, 1);
  lock("who", F_GETLK, F_WRLCK, 0, 0);
  lock("read shared", F_SETLK, F_RDLCK, 100, 1);
  lock("write shared", F_SETLK, F_WRLCK, 100, 1);
}
static void after(void) { lock("after close", F_SETLK, F_WRLCK, 0, 0); }
static void flocks(void) {
  int again = open("/proc/self/fd/9", O_RDWR);
  printf("flock: %s\n", flock(again, LOCK_EX | LOCK_NB) ? strerror(errno) : "ok");
  printf("inherited: %s\n", flock(file, LOCK_EX | LOCK_NB) ? strerror(errno) : "ok");
}

int main(void) {
  char name[] = "/tmp/locksXXXXXX", c;
  FILE *quiet = fdopen(mkstemp(name), "r+");
  dup2(fileno(quiet), file = 9);
  lock("take", F_SETLK, F_WRLCK, 10, 10);
  lock("give back a middle", F_SETLK, F_UNLCK, 12, 3);
  lock("share", F_SETLK, F_RDLCK, 100, 0);
  child(tries);

  // A waiting process gets the lock when it is given back.
  pipe(go);
  fflush(stdout);
  if (!fork()) { write(go[1], "", 1); lock("waited", F_SETLKW, F_WRLCK, 0, 0); _exit(0); }
  read(go[0], &c, 1);
  usleep(20000);
  printf("giving back\n");
  fflush(stdout);
  close(open(name, O_RDONLY)); // closing any descriptor of the file ends a process's locks
  wait(NULL);
  child(after);

  flock(file, LOCK_EX);
  child(flocks);
  unlink(name);
  return 0;
}
