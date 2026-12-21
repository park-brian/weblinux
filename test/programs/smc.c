// Self-modifying code: a hot loop patches the immediate of a function in
// its own text section, so translated code and decoded instructions must be
// dropped when the page they came from is written.
#include <stdio.h>
#include <stdint.h>
#include <sys/mman.h>

int patchme(void);
__asm__(".text\n.globl patchme\npatchme:\n  movl $1, %eax\n  ret\n");

int main(void) {
  uintptr_t page = (uintptr_t)patchme & ~(uintptr_t)4095;
  if (mprotect((void *)page, 8192, PROT_READ | PROT_WRITE | PROT_EXEC)) { perror("mprotect"); return 1; }
  // The store runs every iteration, so it is hot (translated) too; the value changes every 100.
  volatile int *imm = (volatile int *)((char *)patchme + 1);
  long sum = 0;
  for (int i = 0; i < 3000; i++) {
    *imm = i / 100 + 2;
    sum += patchme();
  }
  printf("sum %ld\n", sum);
  return 0;
}
