// x87 through long double: arithmetic, rounding modes, conversions, remainders,
// special values and formatting.
#include <fenv.h>
#include <float.h>
#include <math.h>
#include <stdio.h>

static volatile long double vals[] = { 0.0L, -0.0L, 1.0L, -1.0L, 3.0L, 0.1L, -2.5L, 1e300L, 1e-300L,
  1e4000L, 1e-4000L, LDBL_MAX, LDBL_MIN, LDBL_TRUE_MIN, 123456789012345678.0L, 1.0L / 3.0L };
#define N (sizeof vals / sizeof vals[0])

static void show(const char *what, long double x) {
  union { long double x; struct { unsigned long long m; unsigned short se; } b; } u = { x };
  printf("%s %04x:%016llx\n", what, u.b.se, u.b.m);
}

int main(void) {
  const int modes[] = { FE_TONEAREST, FE_DOWNWARD, FE_UPWARD, FE_TOWARDZERO };
  for (int r = 0; r < 4; r++) {
    fesetround(modes[r]);
    printf("mode %d\n", r);
    for (unsigned i = 0; i < N; i++) for (unsigned j = 0; j < N; j += 3) {
      long double a = vals[i], b = vals[j];
      show("+", a + b); show("-", a - b); show("*", a * b); show("/", a / b);
    }
    for (unsigned i = 0; i < N; i++) {
      long double a = vals[i];
      show("sqrt", sqrtl(fabsl(a)));
      show("rint", rintl(a));
      printf("llrint %lld\n", llrintl(a));
      printf("d %.17g f %.9g\n", (double)a, (double)(float)a);
    }
  }
  fesetround(FE_TONEAREST);
  for (unsigned i = 2; i < N; i++) {
    show("fmod", fmodl(vals[i], 0.7L));
    show("rem", remainderl(vals[i], 0.7L));
    int e;
    show("frexp", frexpl(vals[i], &e));
    printf("exp %d\n", e);
    show("ldexp", ldexpl(vals[i], -20));
  }
  long double nan = NAN, inf = INFINITY;
  printf("%d %d %d %d\n", nan < 1.0L, nan == nan, inf > LDBL_MAX, -inf < -LDBL_MAX);
  show("inf-inf", inf - inf);
  show("0/0", (vals[0] / vals[0]));
  printf("%Lf %Le %Lg %La\n", 1234.5678L, 0.000123L, 1e20L, 1.0L / 3.0L);
  printf("%.30Lf\n", 1.0L / 7.0L);
  return 0;
}
