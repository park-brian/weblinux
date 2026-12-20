#!/bin/sh
# Build the test programs as static musl executables (needs musl-gcc, from
# the musl-tools package on Debian and Ubuntu), and as dynamic glibc ones for
# lockstep with -c. Output: build/programs/ and build/glibc/.
set -e
cd "$(dirname "$0")/.."
mkdir -p build/programs build/glibc
for src in test/programs/*.c; do
  name=$(basename "$src" .c)
  musl-gcc -static -O2 -o "build/programs/$name" "$src" -lm
  cc -O2 -Wno-unused-result -o "build/glibc/$name" "$src" -lm
done
cc -O2 -o build/stepper tools/native/stepper.c
echo "built: $(ls build/programs | tr '\n' ' ')"
