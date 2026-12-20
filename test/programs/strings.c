// String and memory routines, sorting and formatting.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

static int cmp(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

int main(int argc, char **argv) {
  char buf[4096];
  const char *words[] = { "pear", "apple", "fig", "banana", "cherry", "date", "elderberry", "grape", "kiwi", "lemon" };
  const char *sorted[10];
  memcpy(sorted, words, sizeof words);
  qsort(sorted, 10, sizeof *sorted, cmp);
  for (int i = 0; i < 10; i++) printf("%d %s %zu\n", i, sorted[i], strlen(sorted[i]));
  memset(buf, 'x', sizeof buf);
  buf[sizeof buf - 1] = 0;
  printf("len %zu chr %td rchr %td\n", strlen(buf), strchr(buf, 'x') - buf, strrchr(buf, 'x') - buf);
  memmove(buf + 1, buf, 100);
  snprintf(buf, sizeof buf, "%5d|%-5d|%05x|%o|%c|%s|%10.3s|%%|%lld|%llu", 42, -42, 0xbeef, 8, 'z', "str", "truncate", -1LL << 62, ~0ULL);
  puts(buf);
  int n = 0;
  for (char *p = buf; *p; p++) if (isdigit((unsigned char)*p)) n++;
  printf("digits %d\n", n);
  char *dup = strdup("Hello, World");
  for (char *p = dup; *p; p++) *p = toupper((unsigned char)*p);
  printf("%s %d %d\n", dup, strncmp(dup, "HELLO", 5), memcmp("abc", "abd", 3) < 0);
  free(dup);
  long sum = 0;
  for (int i = 1; i < argc; i++) sum += strtol(argv[i], NULL, 0);
  printf("sum %ld\n", sum);
  return 0;
}
