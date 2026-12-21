# weblinux

Run unmodified x86-64 Linux programs in a browser tab by interpreting them and,
later, translating hot code to WebAssembly. Plain JavaScript modules, no
dependencies, the same code in Node and the browser.

Status: decoder, reference interpreter, a multi-process Linux kernel, the
verification tools, and a BusyBox shell in a browser tab (interpreted). No
translator yet. See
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
| `src/memory.js`, `src/wasm-memory.js` | Guest memory: sparse 64-bit, or WebAssembly memories shared by small processes |
| `src/linux/` | System calls, processes, signals, terminals, ELF loader, filesystems, tar images |
| `src/engine.js`, `src/shell.js` | The asynchronous run loop, and a shell on a terminal from an image |
| `web/` | The browser page: terminal screen model, terminal, engine worker |
| `tools/` | Node command-line tools: run a program, and the three bulk verifiers |
| `test/` | Unit tests (`node --test`), C test programs, run cases |

## Use

```sh
node tools/wl.js /usr/bin/busybox echo hello      # run a program (host filesystem, read-only)
node tools/wl.js --strace /usr/bin/busybox true   # with every system call; faults print a crash report
npm test                                          # unit tests
./tools/build-test-programs.sh                    # static musl test programs + stepper (needs musl-tools)

node tools/verify-decode.js /usr/bin              # decoder vs objdump over every binary found
node tools/verify-run.js test/cases.json          # native vs interpreter: exit status, stdout, stderr
node tools/verify-run.js --busybox /usr/bin/busybox --dir /usr/bin --args --version
node tools/verify-run.js --translate test/cases.json  # the same with hot blocks translated to WebAssembly
node tools/verify-run.js --translate --check test/cases.json  # and each region compared with the interpreter
node tools/lockstep.js -x build/programs/arith    # first instruction whose result differs from the CPU
node tools/bench.js                               # instructions per second, interpreted and translated
```

The shell in a browser tab:

```sh
node tools/build-image.js        # build/image.tar from /usr/bin/busybox (busybox-static)
node tools/serve.js              # then open http://127.0.0.1:8080/
node tools/browser-shell.js      # the automated check: types into the page in Chromium (needs Playwright)
node tools/browser-run.js test/cases.json   # the bulk cases in Chromium, against native runs
```

As a library, import `src/index.js` and call `runProgram({ path, argv, fs })` (or
`runProgramAsync`) with a `MemFS`, or `startShell({ image, output })`.
