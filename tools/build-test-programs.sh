#!/bin/sh
# Build the test programs as static musl executables (needs musl-gcc, from
# the musl-tools package on Debian and Ubuntu). Output: build/programs/.
set -e
cd "$(dirname "$0")/.."
mkdir -p build/programs
for src in test/programs/*.c; do
  name=$(basename "$src" .c)
  musl-gcc -static -O2 -o "build/programs/$name" "$src" -lm
done
cc -O2 -o build/stepper tools/native/stepper.c
echo "built: $(ls build/programs | tr '\n' ' ')"
