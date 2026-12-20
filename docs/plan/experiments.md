# Milestone 0 experiments: results and decisions

Measured on 2026-12-20 in an Ubuntu 24.04 container (4 cores of an Intel
Xeon at 2.3 GHz) with Node 22.23 (V8 12.4) and headless Chromium 158, using
`node experiments/run.js [--browser]`. Raw numbers are in
[experiments/results](../../experiments/results). Firefox and Safari were not
available here: open `experiments/page.html` from a static server and run each
experiment from the console to fill those columns.

Each number is one run on a shared machine, so differences under about 20
percent are noise.

## Results

| # | Measure | Node 22 | Chromium 158 |
| --- | --- | --- | --- |
| 1 | Direct tail call | 0.54 ns | 0.30 ns |
| 1 | Indirect tail call through a table, same instance | 4.8 ns | 0.83 ns |
| 1 | Indirect tail call, alternating between two instances | 4.8 ns | 5.0 ns |
| 1 | Compile 2,001 functions (301 KB), synchronous | 0.3 ms (lazy) | 1.1 ms (lazy) |
| 2 | Instantiate a 200-region module with its own memory and table, and fill the table | 87 µs | 302 µs |
| 2 | Instantiate into one shared table, per instance, at 100 / 300 / 1,000 instances | 0.8 / 3.1 / 13.8 ms | 53 / 53 / 68 µs |
| 2 | Largest table | 8M entries | 8M entries |
| 3 | Deepest recursion, small frame / 16 live i64 locals | 17,948 / 5,461 | 17,840 / 5,428 |
| 3 | Call and return / with a check of the returned value | 2.3 / 2.2 ns | 0.65 / 0.99 ns |
| 4 | 427 KB interpreter function, first call / steady state, per dispatched op | 176 / 129 ns | 191 / 130 ns |
| 4 | The same handlers as tail-calling functions | 185 / 127 ns | 191 / 128 ns |
| 4 | Time until steady speed | 12 ms | 12.5 ms |
| 5 | Out-of-bounds trap caught in JavaScript, then re-entry | works, 4.7 µs | works, 3.3 µs (trap handler off, see below) |
| 5 | Stack overflow / helper exception | `RangeError` / the helper's own error class | same |
| 6 | WebAssembly to WebAssembly call / to a JavaScript import (i32) / import with i64 (BigInt) | 1.0 / 3.8 / 12 ns | 0.28 / 4.7 / 10 ns |
| 6 | Summing guest memory per 64-bit word: in WebAssembly / BigUint64Array / Uint32 pairs as numbers / DataView | 0.68 / 5.2 / 1.8 / 11 ns | 0.78 / 3.4 / 1.8 / 3.4 ns |
| 7 | Memories with a 4 GB maximum alive at once | 13,087 | **124** |
| 7 | Memories with a 256 MB maximum alive at once | 13,081 | **124** |
| 7 | Create a memory / zero 1 MB / touch 1 MB | 6 µs / 0.10 ms / 0.30 ms | 86 µs / 0.11 ms / 0.33 ms |
| 7 | Capacity back after dropping and collecting | yes | yes |
| 8 | Region call with the CPU record in memory 0 / memory 1 / globals / hot registers as parameters and results | 2.1 / 2.3 / 2.1 / 1.8 ns | 0.76 / 1.41 / 0.81 / 0.33 ns |
| 9 | JSPI suspend and resume at depth 1 / 100 / 1,000 frames | not available in Node 22 | 0.75 / 0.85 / 1.6 µs |
| 9 | An `await` with no WebAssembly | | 0.25 µs |

In this container Chromium's signal-based WebAssembly trap handler crashes the
renderer on the first out-of-bounds access, while Node's works. Experiment 5
therefore ran Chromium with `--disable-features=WebAssemblyTrapHandler`
(explicit bounds checks). This is a property of the container's kernel to
check on a normal machine, not a finding about Chromium.

## Decisions

**Process limit (7).** Chromium allows about 124 live WebAssembly memories per
page, whatever their maximum, because each reserves the same large guard
region. A shell pipeline uses a few, but a build or a `make -j` can exceed
that. The memory pool stays small (8 slots), and the fallback the spec left
open is now required: small processes share one memory at different offsets.
It is designed in milestone 2 with the WebAssembly memory back end; until then
`fork` fails with `EAGAIN` at the limit.

**Linking scheme (1, 2).** Tail calls through a table are cheap within one
instance in Chromium (0.8 ns) and six times dearer across instances (5 ns).
Region modules therefore hold many regions each (batches per file), and
cross-module transfers go through the table as specified, accepting the cross
instance cost at module boundaries. Node 22's table import cost grows with
the table's size and the number of importers (0.8 to 14 ms per instance);
Chromium's does not. Node is a test host, not a performance target, so this
only means Node tests keep tables small.

**Call depth limit (3).** Real calls reach about 17,800 small frames and
5,400 frames with 16 live 64-bit locals. The limit is set to 2,000 region
frames, leaving room for larger frames and runtime calls. The return check
costs at most 0.3 ns per call.

**Region size and loops (4).** A 427 KB function reaches steady speed in
about 12 ms in both engines, and a big switch runs as fast as tail-calling
handlers. V8 has no on-stack replacement for WebAssembly: a call that runs a
long loop stays in baseline code, about 1.4 times slower, until it returns.
Regions with loops therefore keep the budget check, so a long loop returns to
the run loop at the end of a slice and re-enters optimised code. No region
size limit is needed for V8 below about 400 KB.

**Faults (5).** A memory trap is a catchable `WebAssembly.RuntimeError`, the
instance and its memory survive, and re-entry works. A stack overflow is a
`RangeError`, and an exception thrown by a JavaScript helper passes through
unchanged, so the three are told apart by class. A trap does not report the
faulting address, so checked mode stays the way to deliver `SIGSEGV` with an
address.

**Helper placement (6).** A call into JavaScript costs 4 to 5 ns with `i32`
arguments and 10 to 12 ns with `i64` (BigInt conversion), against 0.3 to 1 ns
inside WebAssembly. Helpers on hot paths (indirect lookup, flag
materialisation, string instructions) are generated as WebAssembly. JavaScript
helpers take and return `i32` values only, passing 64-bit values through the
CPU record. Kernel code that walks guest memory reads 32-bit halves as numbers
rather than BigInts (1.8 ns against 3.4 to 11 ns a word).

**Call sequence and the CPU record (8).** In Chromium, keeping the CPU record
in memory 1 costs 0.65 ns per region call more than memory 0, and passing hot
registers as parameters and results is the fastest variant (0.33 ns). The CPU
record therefore moves into a reserved range of guest memory 0 that the kernel
never maps, and regions pass the stack pointer and up to three hot registers
as parameters and results. The runtime memory (memory 1) is dropped from the
region module interface.

**Suspension (9).** Suspending and resuming a stack with JSPI costs 0.75 to
1.6 µs, about three times an empty `await`, and grows slowly with depth.
That is cheap next to a slice (about 1 ms), so both slice ends and blocking
calls suspend instead of unwinding wherever JSPI exists. Node 22 has no JSPI:
there, and in engines without it, the run loop unwinds, which is always
correct.
