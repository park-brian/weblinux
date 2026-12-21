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
- **Region check** (from step 3.4): every translated region against the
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
| 2.3 Asynchronous run loop | `src/engine.js`: an `Engine` around the kernel that runs slices until 8 ms have passed, then yields to the event loop, sleeps until the next deadline or host event when every task waits, and stops when every task has ended. `Kernel.run` gains a wall-clock limit. A host stream device (`HostStream`) whose data arrives over time, for standard input. Deterministic mode keeps today's jumping clock. The filesystem stays synchronous: the whole image is loaded before the first process starts | `verify-run --async` passes every bulk case through the engine in Node. A test feeds standard input after the program has blocked on it, and one checks that a timer wakes a sleeping program in real time | done |
| 2.4 Page and worker | `src/linux/tar.js`: a ustar reader (with GNU long names and pax paths) and writer, and `tarFS`, an archive as a lower filesystem. `src/shell.js`: a shell on a terminal from an image, free of browser APIs. `tools/build-image.js`: `build/image.tar` from BusyBox with a link per applet and a minimal `/etc`. `web/`: `index.html`, `screen.js` (a VT100 screen model with no DOM, tested in Node), `terminal.js` (draws the screen, turns keys into bytes), `worker.js` (loads the image, runs `/bin/sh -i` on a pseudo-terminal through the engine, posts output, takes input and window size). `tools/serve.js`, a static server for the repository | `test/screen.test.js` covers the escape sequences BusyBox uses. A Playwright script (`tools/browser-shell.js`) opens the page, types `echo hi \| tr a-z A-Z`, `^C` of `sleep 100`, and `ls /bin \| wc -l`, and reads the screen. Runs in CI | done |
| 2.5 Browser runner and diagnostics | `tools/browser-run.js`: traces the files each case touches in a Node run, packs them into a tar, runs every case in Chromium through the engine and compares with the recorded native results. A system call log in `strace` form, and a crash report (registers, mappings, last system calls) for a fatal signal, in `verify-run` failures and on the terminal page | All recorded cases pass in Chromium in CI | done |

### Review of the milestone 2 plan (2026-12-21)

- The CPU record moved to milestone 3 (now 3.2). Nothing in milestone 2
  reads it, and the shell in a tab is milestone 2's goal, so the steps that
  get there come first.
- The record is copied at slice boundaries rather than being the
  interpreter's live storage. A view into a WebAssembly memory goes stale
  when the memory grows, and a slot's runtime area is swapped with its
  tenants (2.2), so live views would need re-pointing on both; a 1 KB copy
  per slice costs nothing measurable next to a slice.
- Milestone 2 runs interpreted only, so the asynchronous loop needs no host
  stack suspension: a slice always returns to JavaScript, and Node 22's
  lack of JSPI does not matter until milestone 4.
- The filesystem stays synchronous. Loading the image before the first
  process keeps every system call synchronous; lazy fetching waits for
  images in milestone 5.
- No terminal emulator dependency. The screen model is plain JavaScript
  with no DOM, so Node tests cover it; the page only draws it.
- Risks to watch: interpreter speed in Chromium (the page reports
  instructions per second; the shell should be at a prompt within a
  second), and Chromium's trap handler crashing in this container (tests
  launch with `--disable-features=WebAssemblyTrapHandler`).

## Milestone 3: baseline translator

| Step | Adds | Done when | Status |
| --- | --- | --- | --- |
| 3.1 WebAssembly encoder | `src/wasm/encode.js`: types, imports, functions, tables, element segments, memories, tail calls, `i64`, `v128` | Encoder tests pass `WebAssembly.validate` and run | done |
| 3.2 CPU record | `src/x86/record.js`: the record layout shared by the interpreter and translator (registers, `rip`, flags, `fs` and `gs` bases, `mxcsr`, XMM registers, x87 state, exit status and fault address) and the runtime area layout (task records, status words, lookup cache). The interpreter keeps its own state and copies it to and from the record when control passes between it and translated code | A round trip through the record leaves every register unchanged (unit test over random states). Bulk cases pass with every slice going through the record in the runtime area. Lockstep stays clean with a round trip every 1,000 instructions | done |
| 3.3 Eager WebAssembly memory | Translated code reads and writes the WebAssembly memory directly, so the page store must not depend on first touch there. The WebAssembly back end copies private file mappings in at `mmap` time and counts every page of an accessible mapping as present, so `fork`, slot swaps and release see what translated stores wrote. Inaccessible (`PROT_NONE`) ranges stay unallocated | A test writes a mapped page straight into the WebAssembly memory, then forks and swaps slots, and the child sees it. Bulk cases pass on `wasm` and `pool`. Fork cost of a BusyBox shell recorded | done |
| 3.4 Block translator | `src/x86/lift.js` and `src/translate.js`. The interpreter counts executions per block start; a block run 50 times is translated (on the engine thread in this milestone). A region is one basic block: `mov`, `lea`, `add`/`sub`/`and`/`or`/`xor`/`cmp`/`test`, `inc`/`dec`, `neg`/`not`, shifts by constants, `push`, `pop`, `jcc`, `jmp`, `call`, `ret`, `setcc`, `cmovcc`, `movzx`, `movsx`, `imul`. The block ends before the first instruction outside that list, and the interpreter runs it. Registers live in locals, loaded from the record on entry and stored on exit; flags are computed in full by each instruction that writes them. Every memory access checks its address against the bottom 64 KB and the 4 GB limit and exits with the faulting instruction's `rip` instead of trapping, so the interpreter raises the fault precisely. One module per region, instantiated per address space. The run loop calls regions back to back while the next `rip` has one, and copies the record back to the interpreter only when it falls back | Bulk cases pass with translation on (`verify-run --translate`), in Node and in the browser runner. `tools/bench.js` records instructions per second, interpreted and translated, on a loop-heavy program and the shell's start | done |
| 3.5 Region check | `Translator({ check })` and `verify-run --translate --check`: the first entries of every region (4 by default) also run in the interpreter from the same state, and the two must agree on registers, flags, `rip`, instruction count and the contents of every page the interpreter wrote; an exit before a faulting instruction must be followed by a fault in the interpreter. The interpreter's writes are undone from page snapshots taken at its first write to each page | Clean over the bulk cases, in CI. A deliberately broken lifting rule is caught | done |
| 3.6 Invalidation | Code-page marks in the runtime area (one byte per page; the permission table's first use): set when an instruction on the page is decoded, cleared when the page's decodings are dropped. Every translated store checks the marks of the pages it touches and exits before the store if one is marked, so the interpreter makes the store, which drops the page's decodings and regions as it does today | `test/programs/smc.c` (a function that patches its own immediate in a hot loop) and `test/programs/jit.c` (writes code to an RWX mapping, runs it hot, rewrites it, runs it again) match native, interpreted and translated, and pass the region check | done |
| 3.7 Lifting for the shell | The forms that stop the shell's blocks most, by the 3.4 profile: SSE2 integer moves and lane ops on `v128` (`movd`/`movq`, `movdqa`/`movdqu`/`movups`/`movaps` loads and stores, `pxor`/`por`/`pand`/`pandn`, `pcmpeqb/w/d`, `pminub`, `psubb`, `pmovmskb`), `bsf`/`bsr`/`tzcnt`, `bt` by register and immediate, shifts and rotates by `cl`, one-operand `mul`/`imul`, and `div`/`idiv` with an exit before a divide fault. XMM registers are copied between the CPU and the record on entry and exit (256 bytes each way); translated code reads and writes them in the record | Interpreted share of the shell loop benchmark under 3 percent, region check clean, bulk cases pass translated | done |
| 3.8 Direct chaining | Regions call the next region without returning to JavaScript: one function table per address space, a lookup cache in the runtime area mapping `rip` to a table slot (filled by JavaScript when it instantiates a region), and a `return_call_indirect` at each exit whose target is cached, with the instruction budget passed along so a loop still returns | The shell loop benchmark at least 2x faster than in 3.4; budget and signals still honoured (bulk cases, `--async`) | next |
| 3.9 Translation in the page | The browser shell and `run.html` translate by default (`?translate=0` turns it off); translation stays on the engine worker (it is synchronous and small: a region compiles in well under a millisecond), and moving it to its own worker waits until profiles show compile time matters. SSE floating point, x87 and string instructions follow in milestone 4's wider lifting | Browser shell check passes translated, in CI, and the page shows the share of translated instructions in its stats line | planned |

### Notes from steps 3.5 to 3.7 (2026-12-21)

- **Region check.** `verify-run --translate --check` passes all 49 cases and
  runs in CI. A planted bug in the AF rule, which no case's output shows,
  fails 45 of them with the region and instruction named. A unit test
  checks that a disagreeing region is caught.
- **Invalidation.** `smc` and `jit` fail without the store check (stale
  code runs) and pass with it, interpreted, translated, on `pool` and under
  the region check. Two things made the programs honest: the compiler turns
  a byte-copy loop into a call to `memcpy` (which is interpreted, and so
  invalidates anyway), and a loop entered by falling through has its first
  iteration in a cold block. The test programs write through volatile
  pointers from a function of their own.
- **Blocks after a stop.** A block also starts after an instruction that a
  block stopped before. Before, the interpreter ran on from such an
  instruction to the next control transfer, so one unhandled form cost the
  rest of its block. With the new forms, the shell loop went from 9 to 1.5
  percent interpreted.
- **Lifting.** 130 more forms, compared with the interpreter from random
  states in `test/lift.test.js` (305 forms in all). The XMM registers are
  copied into the record with the general registers. A 64-bit `div` whose
  dividend needs `rdx` falls back to the interpreter.
- **Benchmark** (Node 22, best of 3; 3.4 in brackets):

  | Workload | Interpreted | Translated | Speedup | Translated share |
  |---|---:|---:|---:|---:|
  | sha256sum of 256 KB | 5.7M/s | 87.4M/s | 15.2x (14.0x) | 100% |
  | gzip -1 of 128 KB | 3.8M/s | 56.3M/s | 14.8x (9.0x) | 100% |
  | shell loop, 2,000 iterations | 3.9M/s | 16.0M/s | 4.1x (2.3x) | 99% |
  | shell start | 2.5M/s | 6.3M/s | 2.6x (1.6x) | 86% |

  The store checks cost nothing measurable. The shell loop is now bound by
  the JavaScript call per block, which is 3.8.

### Review of the plan for 3.5 to 3.9 (2026-12-21)

- **Order.** The region check comes first because it guards everything
  after it: 3.6 and 3.7 change what translated code does, and the check
  compares it with the interpreter on real programs rather than on single
  instructions. Invalidation comes before wider lifting and before
  translation goes on in the page, since a stale region silently runs old
  code.
- **What the region check can miss.** It compares the pages the
  interpreter wrote. A region that writes a page the interpreter did not
  would go unseen; `test/lift.test.js` covers that per instruction, by
  comparing whole memory windows. It checks only the first few entries of
  each region, which is where the region's code is the same as every later
  entry; states that only appear later are left to the bulk cases' output
  comparison.
- **Why marks on decoded pages, not just translated ones.** The
  interpreter's decoded-instruction cache goes stale too if translated code
  writes the page, so the marks follow `mem.codePages`, which already
  tracks both. The cost is a load and a branch per translated store (two
  for a store that may cross a page); the benchmark records it.
- **Where the marks live.** In the runtime area's permission table (1 MB,
  one byte per 4 KB page of the address space's range). Milestone 6 adds
  permission bits to the same bytes; code is bit 7.
- **SSE without floats.** 3.7 takes only integer SSE forms, whose results
  are exact, so the region check applies unchanged. Floating point needs
  the x86 NaN rules and waits for milestone 4.
- **Chaining needs tail calls** (Chrome 112, Firefox 121, Safari 18.2, Node
  20). The encoder has `return_call_indirect`. Until 3.8 the JavaScript loop
  stays as the fallback, and it remains the path when the cache misses.
- **The translator worker is deferred.** A region compiles synchronously in
  well under a millisecond, and the engine already runs in a worker, so a
  second worker would add a copy and a round trip for nothing measurable
  yet. It returns when profiles show compile time.
- **Pull request 9** takes 3.5, 3.6 and 3.7; 3.8 and 3.9 follow.

### Notes from step 3.4 (2026-12-21)

- **Address check.** Each access checks against the address space's own
  range (its slot, from `layout.floor` to `layout.limit`, cut at the end of
  the memory) rather than only the bottom 64 KB and 4 GB, so a wild pointer
  in a process sharing a memory exits instead of writing a neighbour's
  pages. One subtract and compare per access, as planned.
- **More than the list.** Rotates by constants, `bswap`, `xchg`, `leave`,
  `cbw`/`cwde`/`cdqe`, `cwd`/`cdq`/`cqo`, `push r/m`, and indirect `call` and
  `jmp` were cheap and were where blocks stopped most (rotates alone in
  SHA-256). A `ret` or indirect jump to a non-user address (the vsyscall
  page, a bad pointer) exits before the instruction, so the interpreter
  handles it exactly.
- **Checks.** `test/lift.test.js` runs 175 instruction forms from 150 random
  states each, in the interpreter and as a region, and compares registers,
  flags, `rip` and memory, or that the region exits before an instruction
  the interpreter faults on. The bulk cases pass translated in Node (`wasm`
  and `pool`) and in Chromium; CI runs all three and the benchmark.
- **Benchmark** (`tools/bench.js`, Node 22, best of 3):

  | Workload | Instructions | Interpreted | Translated | Speedup | Translated share |
  |---|---:|---:|---:|---:|---:|
  | sha256sum of 256 KB | 18.1M | 6.3M/s | 87.6M/s | 14.0x | 100% |
  | gzip -1 of 128 KB | 27.7M | 5.0M/s | 44.5M/s | 9.0x | 99% |
  | shell loop, 2,000 iterations | 29.7M | 4.4M/s | 9.9M/s | 2.3x | 91% |
  | shell start | 0.3M | 4.4M/s | 7.0M/s | 1.6x | 86% |

  The shell gains least: about a quarter of its time goes to the 9 percent
  of instructions still interpreted (SSE forms in libc's string functions,
  which the interpreter runs slowly), and its blocks are short, so the
  JavaScript call per block costs as much as the block. Both are 3.7.
- **Not yet.** Translated stores to code pages do not drop regions or
  decoded instructions (3.6), and translation runs on the engine thread
  (3.8). The browser shell does not turn translation on yet.

### Review of the milestone 3 plan (2026-12-21)

- **A new step 3.3.** The WebAssembly back end inherited the sparse one's
  first-touch pages: file pages are copied when first read, and only touched
  pages are copied by `fork`, swapped between slot tenants and zeroed on
  release. Translated code bypasses that path, so it would read zeros from
  file mappings and its stores would be lost on `fork`. The spec already
  says the WebAssembly back end copies file mappings at `mmap` time; 3.3
  does that and counts every accessible page as present. The cost is that
  `fork` copies every mapped page (about 10 MB for the shell, around a
  millisecond); a smaller initial stack can cut it later.
- **No traps for faults.** A trap leaves no record of which instruction
  faulted, and the region's earlier stores have already happened, so
  re-running the block in the interpreter could repeat a read-modify-write.
  Each access instead compares its address and exits with the faulting
  instruction's `rip` and the registers as they were before it. One compare
  and branch per access; milestone 4 can trade it for trap metadata.
- **Unsupported instructions end the block** instead of calling an
  interpret-one helper, so regions never re-enter the interpreter and the
  record is the single source of truth while translated code runs.
- **Unchecked mode's limits stay as the spec states.** Stores to read-only
  mapped pages and accesses to unmapped pages inside the memory do not
  fault in translated code. The region check compares against the
  interpreter, which does fault, so a test that depends on such a fault is
  marked and runs interpreted.
- **Speed is the point of the milestone**, so 3.4 adds a benchmark and the
  results are recorded from then on. The interpreter's 3.6 million
  instructions a second in Chromium is the baseline.
- **Deployment.** The page deploys to GitHub Pages from `main`
  (`.github/workflows/static.yml`, site assembled by `tools/build-site.sh`).
  CI checks the same assembled site in Chromium, so a change that breaks the
  deployed page fails before it merges.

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
- The terminal has no input method support (IME composition, phone keyboards) and draws wide characters (CJK, emoji) in one cell.
- The deployed page ships Ubuntu's BusyBox binary (GPL-2.0). The page links to its source package; an image built from source here would remove the dependency on the distribution's build.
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
| 2026-12-21 | 2.3 | 6 | `src/engine.js` and `runProgramAsync`; standard input as a `Source` the host pushes to. All 47 bulk cases pass through the engine with standard input arriving in two parts after the start |
| 2026-12-21 | 2.4 | 6 | The BusyBox shell runs in a Chromium tab from a 2.3 MB image, at a prompt about 0.3 s after the page opens, at about 3.6 million instructions a second. `tools/browser-shell.js` types a pipeline, `^C`, and a line edit, and reads the screen; it runs in CI |
| 2026-12-21 | 2.5 | 6 | All 47 bulk cases pass in Chromium (3.4 MB archive of traced files, WebAssembly memories, the asynchronous loop). `wl.js --strace`; crash reports with registers, code, named mappings and the last system calls, in `verify-run` failures, `wl.js` and the page's console. Milestone 2 done |
| 2026-12-21 | 3.2, 3.3 | 8 | `src/x86/record.js`. All bulk cases pass with every slice going through the record (`verify-run --record-roundtrip`, sparse and pool), and lockstep stays clean with a round trip every 1,000 instructions (`-r`), x87 included. The WebAssembly back end is eager: file mappings copied at `mmap`, the memory covers every mapping, and fork, swaps and release work on non-zero mapped pages. A BusyBox shell (10.7 MB mapped, 528 pages held) forks and releases in 3.5 ms |
| 2026-12-21 | 3.4 | 8 | Block translator: `src/x86/lift.js` lifts a basic block to one WebAssembly function, `src/translate.js` counts block starts, translates at 50 runs and chains regions. All bulk cases pass translated in Node and Chromium; 175 instruction forms match the interpreter from random states. SHA-256 runs 14x faster than interpreted (88M instructions/s), gzip 9x, a shell loop 2.3x |
| 2026-12-21 | 3.5, 3.6, 3.7 | 9 | Region check (`verify-run --translate --check`) clean over all cases and in CI. Translated stores exit before writing a page with decoded instructions; self-modifying and JIT-style test programs match native. SSE2 integer forms, bit scans and tests, shifts by `cl`, `mul` and `div` lifted, and a block starts after every instruction a block stopped before: the shell loop runs 99% translated, 4.1x the interpreter, gzip 14.8x |
