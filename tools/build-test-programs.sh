#!/bin/sh
# Build the test programs as static musl executables (needs musl-gcc, from
# the musl-tools package on Debian and Ubuntu), and as dynamic glibc ones for
# lockstep with -c. For test/runtimes.json, also the programs of the language
# toolchains installed, and links to the toolchains themselves. Output:
# build/programs/, build/glibc/ and build/runtimes/.
set -e
cd "$(dirname "$0")/.."
mkdir -p build/programs build/glibc build/runtimes
for src in test/programs/*.c; do
  name=$(basename "$src" .c)
  musl-gcc -static -O2 -o "build/programs/$name" "$src" -lm
  cc -O2 -Wno-unused-result -o "build/glibc/$name" "$src" -lm
done
cc -O2 -o build/stepper tools/native/stepper.c
if command -v go > /dev/null; then
  # The build cache makes the guest's own `go build` a link.
  CGO_ENABLED=0 GOCACHE=$PWD/build/runtimes/gocache go build -o build/runtimes/goroutines test/programs/goroutines.go
  ln -sfn "$(go env GOROOT)/bin/go" build/runtimes/go
fi
if command -v node > /dev/null; then ln -sfn "$(command -v node)" build/runtimes/node; fi
if command -v rustc > /dev/null; then
  rustc -O -o build/runtimes/threads-rs test/programs/threads.rs
  ln -sfn "$(rustc --print sysroot)/bin/rustc" build/runtimes/rustc
fi
if command -v javac > /dev/null; then javac --release 17 -d build/runtimes test/programs/Hello.java; fi
echo "built: $(ls build/programs build/runtimes | tr '\n' ' ')"
