#!/bin/sh
# Build the test programs as static musl executables (needs musl-gcc, from
# the musl-tools package on Debian and Ubuntu), and as dynamic glibc ones for
# lockstep with -c. Where Go and a JDK are installed, also the runtime
# programs (test/runtimes.json). Output: build/programs/, build/glibc/ and
# build/runtimes/.
set -e
cd "$(dirname "$0")/.."
mkdir -p build/programs build/glibc build/runtimes
for src in test/programs/*.c; do
  name=$(basename "$src" .c)
  musl-gcc -static -O2 -o "build/programs/$name" "$src" -lm
  cc -O2 -Wno-unused-result -o "build/glibc/$name" "$src" -lm
done
cc -O2 -o build/stepper tools/native/stepper.c
if command -v go > /dev/null; then CGO_ENABLED=0 go build -o build/runtimes/goroutines test/programs/goroutines.go; fi
if command -v javac > /dev/null; then javac --release 17 -d build/runtimes test/programs/Hello.java; fi
echo "built: $(ls build/programs build/runtimes | tr '\n' ' ')"
