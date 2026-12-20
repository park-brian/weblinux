// Runs generated single-instruction tests on the real processor.
//
// build/vectors.S (written by tools/gen-vectors.js) defines one function per
// instruction form, t_0, t_1, ..., which load every general register, rflags,
// MXCSR and xmm0-15 from g_in, execute the instruction, and store the
// results to g_out. This driver reads input states from stdin, one record per
// case preceded by the test number, and writes output states to stdout.
//
//   vectors-driver addr     print the address of g_mem
//   vectors-driver bytes    print each test's instruction bytes in hex, one per line
//   vectors-driver          run cases: stdin u32 test, state in; stdout state out
//
// Built static and without PIE, so g_mem's address is fixed.
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

struct state {
  uint64_t r[16];
  uint64_t flags;
  uint64_t mxcsr;
  uint8_t xmm[16][16];
  uint8_t mem[512];
};

struct state g_in, g_out;
uint64_t g_saved_rsp;
_Alignas(4096) uint8_t g_mem[4096];

extern void (*const g_tests[])(void);
extern const uint32_t g_ntests;
extern const uint8_t *const g_bounds[]; // start and end of each test's instruction

static int readall(void *p, size_t n) {
  uint8_t *b = p;
  while (n) {
    ssize_t r = read(0, b, n);
    if (r <= 0) return 0;
    b += r;
    n -= r;
  }
  return 1;
}

int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "addr")) {
    printf("%lu\n", (unsigned long)g_mem);
    return 0;
  }
  if (argc > 1 && !strcmp(argv[1], "bytes")) {
    for (uint32_t i = 0; i < g_ntests; i++) {
      for (const uint8_t *p = g_bounds[2 * i]; p < g_bounds[2 * i + 1]; p++) printf("%02x", *p);
      printf("\n");
    }
    return 0;
  }
  uint32_t t;
  static struct state in;
  while (readall(&t, 4) && readall(&in, sizeof in)) {
    if (t >= g_ntests) return 2;
    g_in = in;
    memcpy(g_mem, in.mem, sizeof in.mem);
    g_tests[t]();
    memcpy(g_out.mem, g_mem, sizeof g_out.mem);
    fwrite(&g_out, sizeof g_out, 1, stdout);
  }
  return 0;
}
