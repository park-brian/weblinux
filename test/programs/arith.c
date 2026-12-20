// Integer arithmetic across widths, with results printed so any difference shows.
#include <stdio.h>
#include <stdint.h>
#include <limits.h>

static volatile int64_t vals[] = { 0, 1, -1, 2, -2, 7, -7, 127, -128, 255, 32767, -32768, 65535,
  INT32_MAX, INT32_MIN, UINT32_MAX, INT64_MAX, INT64_MIN, 0x123456789abcdefLL, -0x123456789abcdefLL };
#define N (sizeof vals / sizeof vals[0])

int main(void) {
  uint64_t h = 1469598103934665603ULL;
  for (unsigned i = 0; i < N; i++) for (unsigned j = 0; j < N; j++) {
    int64_t a = vals[i], b = vals[j];
    uint64_t ua = a, ub = b;
    int32_t a32 = (int32_t)a, b32 = (int32_t)b;
    uint64_t r[] = { a + b, a - b, ua * ub, a & b, a | b, a ^ b, ua >> (b & 63), ua << (b & 63), (uint64_t)(a >> (b & 63)),
      (uint64_t)(a32 * b32), (uint64_t)(a32 >> (b32 & 31)), (uint64_t)((uint32_t)a32 >> (b32 & 31)), a < b, ua < ub,
      b ? ua / ub : 0, b ? ua % ub : 0, (b && !(a == INT64_MIN && b == -1)) ? (uint64_t)(a / b) : 0,
      (b32 && !(a32 == INT32_MIN && b32 == -1)) ? (uint64_t)(a32 % b32) : 0,
      (uint64_t)(unsigned __int128)((unsigned __int128)ua * ub >> 64), (uint64_t)((__int128)a * b >> 64),
      (uint64_t)__builtin_popcountll(ua), ua ? (uint64_t)__builtin_ctzll(ua) : 64, ua ? (uint64_t)__builtin_clzll(ua) : 64,
      __builtin_bswap64(ua), (uint64_t)(int8_t)a, (uint64_t)(uint16_t)b, (ua >> 7) | (ua << 57) };
    for (unsigned k = 0; k < sizeof r / sizeof r[0]; k++) h = (h ^ r[k]) * 1099511628211ULL;
    if (j == 0) printf("%u %016llx\n", i, (unsigned long long)h);
  }
  printf("hash %016llx\n", (unsigned long long)h);
  return 0;
}
