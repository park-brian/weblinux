# Getting started: plain JavaScript and bulk verification

Last revised 2026-12-20. This note records how the engine is being started and
what was measured. It amends the [implementation spec](https://github.com/park-brian/weblinux/blob/claude/implementation-spec/docs/spec/implementation-spec.md)
 where they differ.

## Decisions

| Decision | Value | Spec said |
| --- | --- | --- |
| Language | Plain JavaScript, ES modules (`"type": "module"`) | Rust for engine, kernel and tools |
| Dependencies | None at run time. Node 22 for the tools. `objdump`, `musl-gcc` and a C compiler only for verification | `iced-x86`, Rust toolchain |
| Platforms | The same `src/` runs in Node and the browser. A test fails if `src/` uses a Node built-in | Native builds for tests, Wasm in the browser |
| Interpreter values | BigInt for 64-bit values, flags computed eagerly, x87 as exact BigInt arithmetic | Lazy flags in the interpreter too |
| Guest memory in the reference interpreter | Sparse 64-bit pages, allocated on first touch | Biased 32-bit WebAssembly memory |

What the language change does to the spec:

- **The runtime module problem disappears.** The spec needed a Rust module
  instantiated once per address space, with guest-access lowering to memory 1.
  In JavaScript the kernel holds a typed-array view of each process's
  `WebAssembly.Memory` and reads it directly. Translated regions import the
  memory and call kernel functions as JavaScript imports.
- **The translator emits WebAssembly bytes from JavaScript.** Nothing changes in
  the region design, the exits or the linking scheme. A small module encoder
  replaces `wasm-encoder`.
- **The reference interpreter is slow and does not need to be fast.** It runs at
  1 to 6 million instructions per second in Node, which is plenty to verify with.
  Cold code in production will run in an interpreter tuned separately (Number
  arithmetic for 8 to 32-bit operations, lazy flags), checked against this one.
- **The sparse memory is for verification.** It runs a process at the addresses
  Linux would use, which lockstep needs. The browser runtime will use the biased
  32-bit WebAssembly memory from the spec behind the same interface.

## Verifying many binaries quickly

Every layer is compared with something already trusted, by tools that take a
directory of binaries and report what blocks the most cases first.

| Tool | Compares | Reference | Speed here (4 cores) |
| --- | --- | --- | --- |
| `tools/verify-decode.js` | Instruction boundaries over every executable section | `objdump -d` | 179M instructions in 90 s |
| `tools/verify-run.js` | Exit status or signal, stdout and stderr | The same program run natively | 272 BusyBox applets in 55 s |
| `tools/lockstep.js` | Registers, defined flags, xmm and MXCSR after every instruction | The processor, through `ptrace` single-stepping | About 100K instructions per second |
| `npm test` | Hand-checked instruction semantics, memory, decoder fields | Expected values | Under a second |

How they fit together: `verify-run` finds which programs differ; its report
names the most common unimplemented instruction and unknown system call. When a
program runs everything but prints something different, `lockstep` on that
program names the first instruction that computed a different result.

Details that make this work:

- **Decoder.** `objdump` disagrees with the hardware on purpose in a few places:
  it splits redundant REX prefixes, merges `fwait` into the next x87
  instruction, and shows some code as data. The tool classifies those and data
  bytes inside code sections separately from real mismatches.
- **Run.** Workers are child processes, recycled when they pass 1.5 GB, because
  a process that ran clang keeps its memory otherwise. Output is capped at
  16 MB per stream and each case has an instruction budget. `--record` saves the
  native results and `--expect` compares against them, so a browser runner can
  check the same cases without running anything natively. Cases can be marked
  `xfail` with a reason.
- **Lockstep.** `tools/native/stepper.c` starts the program with address
  randomisation off, hides the vDSO, snapshots its memory at the first
  instruction and streams registers after each step. The interpreter starts from
  the snapshot. System calls are not run by the interpreter: the stepper sends
  the new memory map and the pages the call wrote (found with soft-dirty
  tracking), and the interpreter takes them. `rep` string instructions, which
  single-step one iteration at a time natively, are matched as one step.
  Flags an instruction leaves undefined are masked and then copied from the
  native side.

## Results on 2026-12-20

Measured in an Ubuntu 24.04 container on x86-64, after x87 support was added.

- **Decoder:** every x86-64 ELF file under `/usr/bin`, `/usr/sbin` and
  `/usr/lib/x86_64-linux-gnu`: 1,886 files, 734 MB of code, 178.6 million
  instructions. One disagreement remains, in data inside pandoc's code section.
  1,054 more were classified as data in code or `objdump` presentation.
- **Run, BusyBox:** all 272 applets of Ubuntu's static glibc BusyBox print the same
  `--help` output and exit status as native.
- **Run, `/usr/bin`:** 765 of 871 programs give byte-identical
  `--version` output and status, statically and dynamically linked, through
  Ubuntu's own `ld.so` and glibc. No program stops at an unimplemented
  instruction any more. Clang's `--version` runs 30 million instructions in 5 s.
- **Lockstep:** the static musl test programs `hello`, `arith`, `strings`,
  `float` and `longdouble` match the processor for every instruction (7.7K,
  137K, 43K, 72K and 3.8M instructions), including xmm and x87 registers. `longdouble`
  covers arithmetic in all four rounding modes, denormals, overflow,
  `fmodl` and `remainderl` (partial remainders included), conversions and
  formatting.
- **Browser:** `src/index.js` runs the `strings` test program unchanged in
  Chromium, in 32 ms.

The 106 `/usr/bin` programs that differ, by cause:

| Cause | Programs | Fix |
| --- | --- | --- |
| Missing system calls: `pipe2`, `vfork`, `clock_nanosleep`, `socket`, `fstatfs`, `times`, `getcpu` and others | 37 | Kernel work, milestones 2 and 7 |
| Java launchers call the legacy vsyscall page at `0xffffffffff600800` | 29 | Emulate the three vsyscall entries, as Linux does |
| Go and other threaded programs: `clone`, `clone3` | 12 | Threads on one host thread, milestone 6 |
| The tool's worker was killed for memory while running a large program | 10 | Fewer parallel jobs for large binaries, or a smaller page footprint |
| Instruction budget of 100 million reached (ffmpeg, gdb) | 8 | A faster interpreter, or a larger budget |
| Different output with no missing call or instruction | 10 | Not yet investigated: `lockstep` and the system call trace are the tools for it |

About 130 programs called `statfs`, which returns `ENOSYS`. Most of them still passed.

## x87

`src/x86/x87.js` keeps each register as its raw 80-bit pattern. Arithmetic
unpacks a value to an exact `m * 2^e`, computes exactly with BigInt and rounds
once under the control word's precision and rounding fields, so results match
hardware bit for bit. Status bits follow the processor rather than the manual
where the two differ (lockstep found that `fcomi` leaves C1 alone), and partial
remainders reduce by the same number of bits the processor does. Transcendental
instructions (`fsin`, `fyl2x`, `f2xm1` and others) are computed in double
precision. Lockstep compares them after rounding to double, then continues
from the processor's exact value. Exact 64-bit transcendentals are left for
later.

## Next steps, in order

1. **Generated per-instruction tests.** For each opcode form, random operands
   and flags, run natively once (a small C harness, like the stepper) and saved
   as test vectors in the repository, so `npm test` and a browser can run them
   without a native machine. This is the spec's "interpreter, per instruction" row.
2. **The kernel calls the bulk run names:** `statfs`, `pipe2`, `clock_nanosleep`, the vsyscall page,
   then `fork`, `execve`, `wait4` and pipes, so that `busybox sh -c` pipelines can
   be compared too. Add shell-pipeline cases to `test/cases.json`.
3. **A wider corpus.** Alpine's static and dynamic packages, which use musl
   and so make no processor-dependent choices. They can be fetched as a
   minirootfs in CI. The domain was blocked from this container.
4. **The translator.** A WebAssembly module encoder, single-block regions,
   then the region pipeline from the spec. It is verified the way the spec
   says: run a region and the interpreter from the same state and compare. The
   lockstep tool's snapshot-and-compare loop is reused, with the interpreter in
   the reference role.

## Not done or not checked

- Firefox and Safari were not tried. Only Chromium ran `src/`.
- Lockstep was run only on static musl programs. A glibc program would choose
  AVX code from the real processor's `cpuid`. That could be fixed with CPUID
  faulting (`arch_prctl(ARCH_SET_CPUID, 0)`) in the stepper, which this note did not try.
- The GitHub Actions workflow passed on its first run: unit tests, run cases, lockstep and the decoder sample on ubuntu-24.04.
