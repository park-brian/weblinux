// Writes, then dies on a load from address 16: for crash reports.
#include <stdio.h>
#include <unistd.h>
int main(void) {
  write(1, "about to crash\n", 15);
  volatile int *p = (int *)16;
  return *p;
}
