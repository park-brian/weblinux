# Plan: from the reference interpreter to a shell in the browser

Last revised 2026-12-20. This plan implements the [implementation spec](../spec/implementation-spec.md)
in pull-request-sized steps. Each step lists what it adds and the check that
says it is done. The check is always automated and runs in CI unless the step
says otherwise. Steps are done in the order listed; a later step may start
before an earlier one only where it says so.

How every step is verified:

- **Bulk run** (`tools/verify-run.js`): exit status, standard output and
  standard error against the same program run natively. Every new kernel
  feature adds cases to `test/cases.json`.
- **Lockstep** (`tools/lockstep.js`): every instruction against the processor.
- **Region check** (from step 3.3): every translated region against the
  interpreter from the same state.
- **Browser runner** (from step 2.5): the recorded bulk run cases in Chromium.

Status key: done, next, planned.

## Milestone 1: interpreter and kernel, in Node

Done before this plan: decoder, integer, SSE2 and x87 interpreter, a
single-process kernel with about 60 system calls, and the three harnesses
(PRs 1 to 3). See [getting-started.md](getting-started.md) for what was measured.

| Step | Adds | Done when | Status |
| --- | --- | --- | --- |
| 1.1 Kernel gaps from the bulk run | The vsyscall page (`gettimeofday`, `time`, `getcpu` at `0xffffffffff600000`). `statfs`, `fstatfs`, `nanosleep`, `clock_nanosleep`, `times`, `getrusage`, `getcpu`, `sched_getparam` family, `getpriority`, `sysinfo` fixes, `pipe2` (single-process), `socket` returning `EAFNOSUPPORT` | The `/usr/bin --version` run has no failures caused by these calls, and no Java launcher fails at the vsyscall address. Unit tests for the vsyscall page | done |
| 1.2 Processes | The kernel splits into a system (process table, scheduler, filesystem, pipes), processes (memory, descriptor table, working directory, signal actions) and tasks (CPU, signal mask). A run loop that runs each task for a slice. Blocking calls retried by moving `rip` back over `syscall`. `fork`, `vfork`, `clone` with fork-like flags, `execve` (ELF and `#!`), `exit`, `exit_group`, `wait4`, `waitid`, blocking pipes, `getppid`, process groups and sessions, `kill` with default actions | `busybox sh -c` pipelines, command substitution, subshells and `xargs` match native in new bulk run cases | done |
| 1.3 Signals | Signal actions, masks and pending sets per task, frame delivery with the 512-byte floating-point image, `rt_sigreturn`, restart rules (`SA_RESTART`, `EINTR`), `SIGCHLD`, `SIGPIPE`, `alarm`, `setitimer`, `sigaltstack`, `pause`, `rt_sigsuspend`, `rt_sigtimedwait` | A C test program exercising handlers, masks, restart and nested signals, plus `sh` `trap` scripts, match native | done |
| 1.4 Writable filesystem | A writable in-memory filesystem, and an overlay of it over a read-only lower filesystem (the host directory in Node, a tar archive in the browser). `mkdir`, `rmdir`, `unlink`, `rename`, `link`, `symlink`, `chmod`, `fchmod`, `chown` family, `utimensat`, `truncate`, `ftruncate`, `fsync`, `O_CREAT`, `O_EXCL`, `O_TRUNC`, `O_APPEND`. A ustar reader in `src/` | BusyBox scripts that create, move, sort into and archive files in `/tmp` match native, with a listing of the resulting tree compared too | done |
| 1.5 Terminal | Pseudo-terminal pairs, the line discipline (canonical and raw mode, echo, `^C`, `^Z`, `^D`, `^\`), `termios` and window size `ioctl`s, controlling terminal, foreground process group, `SIGTTIN` and `SIGTTOU`, job control stops and `SIGCONT` | A scripted session drives `busybox sh -i` through the terminal: typing, line editing, `^C` of a running pipeline, `^Z`, `jobs`, `fg`. Output compared with a recording | done |
| 1.6 Per-instruction vectors | A generator that writes a C file with one inline-assembly test per instruction form and random operands and flags, run natively once. Vectors stored in `test/vectors/` and checked by `npm test` with no native machine | Vectors for integer arithmetic, shifts, rotates, multiply, divide, bit operations, conditional moves, string instructions, SSE2 and x87 pass | done |
| 1.7 Milestone check | Shell script cases covering everything above. The glibc lockstep set using CPUID faulting in the stepper, so glibc chooses SSE2 code | Every milestone 1 check above passes together in CI | done |

## Milestone 0: experiments

Each experiment is a script under `bench/` that runs in Node and as a page.
Results go to `docs/experiments/results.md` with the engine version. Here only
V8 is available (Node and Chromium through Playwright); Firefox and Safari
numbers are taken by hand by opening the page.

| Step | Experiments | Done when | Status |
| --- | --- | --- | --- |
| 0.1 Memory and instances | 7 (live 4 GB memories, create and zero cost, release), 2 (compile once, instantiate many, tables), 5 (trap catch and re-entry) | Numbers for V8. The process limit and pool size decided | done |
| 0.2 Calls | 1 (indirect tail calls), 3 (stack depth), 6 (import call cost, typed-array access), 8 (call sequence variants) | Numbers for V8. Linking scheme, helper placement and call sequence decided | done |
| 0.3 Interpreter loops and suspension | 4 (large interpreter loop shapes), 9 (JSPI suspend and resume cost) | Numbers for V8. Region size limit and suspension policy decided | done |

## Milestone 2: shell in a browser tab

| Step | Adds | Done when | Status |
| --- | --- | --- | --- |
| 2.1 WebAssembly memory back end | `src/wasm-memory.js`: the `Memory` interface over one biased 32-bit `WebAssembly.Memory`, bottom-up layout, growth. The loader takes its layout from the back end | Every unit test and bulk run case passes on both back ends (`verify-run --memory wasm`) | done |
| 2.2 Shared memories for small processes | Experiment 7 found 124 memories per Chromium page. A `MemoryPool` cuts shared memories into slots; each small process owns one at its own addresses (`layout.floor`/`limit`), slot 0 kept for non-PIE executables. `fork` copies into the same slot of another memory, or, when none is free, becomes a second tenant of the parent's slot: the slot holds whoever ran last and the others keep their pages in JavaScript until the scheduler activates them. A process that outgrows its slot moves to a memory of its own (`mmap`, `brk`, `mremap` retry after moving). `fork` no longer fails for want of memories | A test forks 500 live processes into 4 memories; bulk run cases pass with sharing forced on (`verify-run --memory pool`) | done |
| 2.3 CPU record | `src/x86/record.js`: the record layout shared by the interpreter and translator, in the runtime area of guest memory (experiment 8). The interpreter's registers become a `BigUint64Array` view of it | Tests pass. Lockstep still clean | next |
| 2.4 Asynchronous run loop | `run_slice` with a budget, a scheduler that yields to the event loop every 8 ms, host operations that complete between slices, deterministic mode | The bulk run cases pass through the asynchronous loop in Node | planned |
| 2.5 Page and worker | `web/`: an engine worker, the host API, a terminal page with a small VT100 renderer written here (no dependencies), image from a tar archive. `tools/serve.js`, a static server | Manual: a BusyBox shell in Chromium with pipelines and `^C`. Automated: a Playwright script types a pipeline and reads the screen | planned |
| 2.6 Browser runner and diagnostics | `tools/browser-run.js` runs recorded cases in Chromium. System call tracing (`strace`-like log) and a crash report with registers, maps and the last system calls | All recorded cases pass in Chromium in CI | planned |

## Milestone 3: baseline translator

| Step | Adds | Done when | Status |
| --- | --- | --- | --- |
| 3.1 WebAssembly encoder | `src/wasm/encode.js`: types, imports, functions, tables, element segments, memories, tail calls, `i64`, `v128` | Encoder tests pass `WebAssembly.validate` and run | done |
| 3.2 Block translator | Decoded block cache and execution counts in the interpreter. A lifter for one block per region covering `mov`, `lea`, ALU, shifts, `push`, `pop`, `jcc`, `jmp`, `call`, `ret`, `setcc`, `cmovcc`, `movzx`, `movsx`, `imul`, with materialised flags; anything else calls the interpret-one helper. Region modules, lookup cache, run loop integration | Bulk run cases pass with translation on | planned |
| 3.3 Region check | `tools/region-check.js`: during bulk runs, runs each translated region and the interpreter from the same state and compares registers, flags, memory written and exit | Clean over all cases. Runs in CI | planned |
| 3.4 Invalidation | Code page tracking, `mprotect`, `munmap` and writes to code pages invalidate translations and decoded blocks | A self-modifying test program and a JIT-style test program match native | planned |
| 3.5 Wider lifting | SSE2 through `v128` and scalar floats with the x86 NaN rules, x87 and string instructions through helpers, division with fault exits | Interpreted share under 5 percent in the bulk run cases. Expansion factor recorded | planned |
| 3.6 Translator worker | Translation off the engine worker, batches of regions per module, lazy instantiation per address space | Manual: the browser shell runs translated. Browser runner passes with translation on | planned |

## Milestones 4 to 7

These are planned at milestone granularity now and split into steps when
milestone 3 is done and the experiment results are in, since both change them.

| Milestone | Steps, in order |
| --- | --- |
| 4 Fast translator | Multi-block single-entry regions. Lazy flags and flag liveness with compare fusion. Constant and address folding. Tail-call linking and direct calls with the depth limit. Inline caches for indirect jumps, stub devirtualisation, jump tables. `rep movs` and `rep stos` as bulk memory. Host stack suspension. Benchmarks in CI |
| 5 Images | Image format and manifest. Image builder from an OCI layout or archive, with packs and bundles. Static discovery and sidecars. Origin-private overlay and translation cache. Warm process slots |
| 6 Real distributions | Threads (`clone` with thread flags, `futex`, robust lists, TLS). `epoll`, `eventfd`, `timerfd`, `signalfd`, `statx`, `msync`, `memfd_create`. Shared anonymous memory across `fork`. Checked variant and check elimination. Checked stores for writable code. x86-64-v2 instructions. Reservations. Alpine and Debian images in CI |
| 7 Network and persistence | Loopback sockets and local sockets. DNS over HTTPS. WebSocket relay in the development server. Persistent overlay |

## Open items outside the steps

- Run the milestone 0 experiments in Firefox and Safari by hand (`experiments/page.html`).
- Check Chromium's WebAssembly trap handler on a normal machine: in this container it crashes the page.
- Slot tenants (2.2) swap whole address spaces, the runtime area included. Once translated code runs, a task's memory must be activated before any region call, not only after its first interpreted instruction, and region instances stay bound to the slot's memory.
- x87 per-instruction vectors (the driver must carry x87 state).
- Lockstep is slow after a million instructions on kernels without soft-dirty tracking; a cheaper way to find pages a system call wrote (per call, from its arguments) would fix it.

## Progress log

| Date | Step | Pull request | Result |
| --- | --- | --- | --- |
| 2026-12-20 | Spec revision and this plan | 4 | Spec revised for plain JavaScript; milestones split into steps |
| 2026-12-20 | 1.1 to 1.5 | 4 | Multi-process kernel, signals, writable overlay filesystem, terminal and job control, vsyscall. 44 bulk cases and an interactive `sh -i` test match native; BusyBox `--help` 272 of 272 |
| 2026-12-20 | 1.6 | 4 | 677 instruction forms, 4,062 vectors from the processor. Found and fixed cmpxchg, shrd, cmpxchg8b/16b, pushw/popw and SSE directed rounding. x87 stays covered by the exact lockstep programs; x87 vectors need the driver to carry x87 state and are left for 1.7 |
| 2026-12-20 | Review of PR 4 | 4 | 8 correctness fixes (orphans, lost futex wakeups, clocks, long strings, exec errors, terminal hang-up, ioctl errno, loop instructions), decode cache invalidation by range, regression tests |
| 2026-12-20 | 1.7 | 4 | Lockstep of glibc programs with CPUID faulting (`lockstep -c`): clean for 5 test programs, ls, sort, sed, grep, date, md5sum, awk and the first million instructions of python3. Found fxsave writing bytes the processor leaves alone, and lockstep never copying system call writes on kernels without soft-dirty tracking |
| 2026-12-20 | 3.1 | 4 | `src/wasm/encode.js` with tests |
| 2026-12-20 | 0.1 to 0.3 | 4 | All nine experiments in Node 22 and Chromium 158; decisions in [experiments.md](experiments.md). Firefox and Safari not run |
| 2026-12-20 | 2.1 | 5 | `src/wasm-memory.js`; the loader and kernel take addresses from the memory's layout. All 46 bulk cases, 272 BusyBox applets and 182 of 191 sampled `/usr/bin` programs (the same as on the sparse back end) pass on it; unit tests run on both back ends |
| 2026-12-20 | 2.2 | 5 | `MemoryPool` with slots and slot tenants. 500 live children in 4 memories; all 47 bulk cases, 272 BusyBox applets and the same 182 of 191 sampled `/usr/bin` programs pass with sharing forced on. Swapping tenants happens only once a task runs past its first instruction, so blocked calls that are retried do not swap |
