# weblinux

Run unmodified x86-64 Linux programs in a browser tab by interpreting them and,
later, translating hot code to WebAssembly. Plain JavaScript modules, no
dependencies, the same code in Node and the browser.

Status: decoder, reference interpreter, minimal Linux kernel and the
verification tools. No translator yet. See
[docs/spec/implementation-spec.md](docs/spec/implementation-spec.md) for the design,
[docs/plan/plan.md](docs/plan/plan.md) for the steps and their status,
[docs/plan/getting-started.md](docs/plan/getting-started.md) for the measured results, and [docs/research/webvm.md](docs/research/webvm.md) for
prior art.

## Layout

| Path | What |
| --- | --- |
| `src/` | The engine. Isomorphic: no Node built-ins, checked by a test |
| `src/x86/decode.js` | x86-64 decoder: every user-mode encoding, including VEX, EVEX and XOP |
| `src/x86/cpu.js`, `src/x86/sse.js`, `src/x86/x87.js` | Reference interpreter: integer, SSE, SSE2 and x87 (exact 80-bit) |
| `src/memory.js` | Sparse 64-bit guest memory with lazy pages and lazy file mappings |
| `src/linux/` | System calls, ELF loader (static and dynamic), in-memory filesystem |
| `tools/` | Node command-line tools: run a program, and the three bulk verifiers |
| `test/` | Unit tests (`node --test`), C test programs, run cases |

## Use

```sh
node tools/wl.js /usr/bin/busybox echo hello      # run a program (host filesystem, read-only)
npm test                                          # unit tests
./tools/build-test-programs.sh                    # static musl test programs + stepper (needs musl-tools)

node tools/verify-decode.js /usr/bin              # decoder vs objdump over every binary found
node tools/verify-run.js test/cases.json          # native vs interpreter: exit status, stdout, stderr
node tools/verify-run.js --busybox /usr/bin/busybox --dir /usr/bin --args --version
node tools/lockstep.js -x build/programs/arith    # first instruction whose result differs from the CPU
```

In the browser, import `src/index.js` and call `runProgram({ bytes, path, argv, fs })`
with a `MemFS`.
