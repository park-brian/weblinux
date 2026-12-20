// Floating point through SSE2 and printf (which uses x87 long double in musl).
#include <stdio.h>
#include <math.h>

int main(void) {
  volatile double xs[] = { 0.0, -0.0, 1.0, -1.5, 3.141592653589793, 1e300, 1e-300, 2.5, -2.5, 1.0 / 3.0 };
  double acc = 0;
  for (int i = 0; i < 10; i++) {
    double x = xs[i];
    acc += x * 0.5 - x / 3.0;
    printf("%d %.17g %.17g %lld %d\n", i, x * x, sqrt(fabs(x)), (long long)x, x < 1.0);
  }
  float f = 1.0f;
  for (int i = 0; i < 20; i++) f = f * 1.1f + 0.3f;
  printf("acc %.17g f %.9g\n", acc, (double)f);
  printf("%f %e %g %a\n", 1234.5678, 0.000123, 1e20, 1.0);
  return 0;
}
