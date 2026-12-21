// Fork many live children at once. Each keeps its own copy of a global and
// of a heap block while every child is alive, then checks them after the
// parent lets them go. Usage: forks [N] [heap KB per child]
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/wait.h>

static volatile int mine;

int main(int argc, char **argv) {
  int n = argc > 1 ? atoi(argv[1]) : 100;
  int kb = argc > 2 ? atoi(argv[2]) : 0;
  int go[2];
  if (pipe(go)) return 2;
  for (int i = 0; i < n; i++) {
    pid_t pid = fork();
    if (pid < 0) { printf("fork %d failed\n", i); return 1; }
    if (pid == 0) {
      close(go[1]);
      mine = i;
      unsigned char *heap = kb ? malloc(kb * 1024) : 0;
      for (int j = 0; j < kb * 1024; j += 4096) heap[j] = i; // one byte a page
      char c;
      read(go[0], &c, 1); // blocks until the parent closes the pipe
      int bad = mine != i;
      for (int j = 0; j < kb * 1024; j += 4096) bad |= heap[j] != (unsigned char)i;
      _exit(bad);
    }
  }
  close(go[0]);
  close(go[1]);
  int ok = 0, status;
  while (wait(&status) > 0) ok += WIFEXITED(status) && WEXITSTATUS(status) == 0;
  printf("%d of %d children kept their memory\n", ok, n);
  return ok != n;
}
