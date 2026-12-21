// A JIT in miniature: write machine code into an executable mapping, run it
// hot, rewrite it in place (byte by byte, from a hot loop), and run it again.
#include <stdio.h>
#include <sys/mman.h>

typedef int (*fn)(int);

// Byte by byte through a volatile pointer, so the compiler keeps the loop (not a call to memcpy),
// in a function of its own, so its first store is in a hot block too.
__attribute__((noinline)) static void emit(volatile unsigned char *at, const unsigned char *code, int n) {
  for (int i = 0; i < n; i++) at[i] = code[i];
}

static long run(fn f, int n) {
  long sum = 0;
  for (int i = 0; i < n; i++) sum += f(i);
  return sum;
}

int main(void) {
  unsigned char *buf = mmap(0, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (buf == MAP_FAILED) { perror("mmap"); return 1; }
  fn f = (fn)buf;
  for (int round = 0; round < 20; round++) {
    // mov eax, edi; add eax, round; ret     then, on odd rounds,
    // lea eax, [rdi + rdi*2]; sub eax, round; ret
    unsigned char add[] = { 0x89, 0xf8, 0x05, round, 0, 0, 0, 0xc3 };
    unsigned char lea[] = { 0x8d, 0x04, 0x7f, 0x2d, round, 0, 0, 0, 0xc3 };
    // Written 60 times over, so the writing loop is hot from the first round on.
    for (int k = 0; k < 60; k++) { if (round & 1) emit(buf, lea, sizeof lea); else emit(buf, add, sizeof add); }
    printf("round %d: %ld\n", round, run(f, 500));
  }
  // Code written into a second function next to the first, while the first stays hot.
  unsigned char ret7[] = { 0xb8, 7, 0, 0, 0, 0xc3 };
  for (int k = 0; k < 60; k++) emit(buf + 64, ret7, sizeof ret7);
  printf("neighbour: %ld %ld\n", run((fn)(buf + 64), 300), run(f, 300));
  return 0;
}
