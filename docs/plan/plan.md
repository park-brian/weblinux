# Plan: from the reference interpreter to a shell in the browser

Last revised 2026-12-21. This plan implements the [implementation spec](../spec/implementation-spec.md)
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
  second). (Chromium's trap handler once crashed in the development
  container; the browser checks now run Chromium with default settings.)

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
| 3.8 Direct chaining | Regions call the next region without returning to JavaScript: one function table per address space, a lookup cache in the runtime area mapping `rip` to a table slot (filled by JavaScript when it instantiates a region), and a `return_call_indirect` at each exit whose target is cached, with the instruction budget passed along so a loop still returns | The shell loop benchmark at least 2x faster than in 3.4; budget and signals still honoured (bulk cases, `--async`) | done |
| 3.9 Translation in the page | The browser shell translates by default (`?translate=0` turns it off); translation stays on the engine worker. A short interactive session must not get slower: the lifter and the block counts are made cheap, and the threshold set from measurements | Browser shell check passes translated and interpreted, in CI; the page shows the share of translated instructions; a scripted shell session takes no longer translated than interpreted | done |
| 3.10 Load from a CDN | `web/embed.js`: `mount(element, options)` puts a terminal in any page and starts the engine in a worker from wherever the module is served (through a `blob:` module when that is another origin). The image defaults to the Pages site, which allows any origin. The development server sends `Access-Control-Allow-Origin` like Pages and jsDelivr do | `browser-shell --cross-origin` loads the engine and image from a second origin, in CI. The README documents the jsDelivr URL and what cdnjs needs | done |

### Notes from step 7.6 (2026-12-21)

- **Images.** The Pages workflow builds the Alpine and Debian images that
  CI runs the distribution cases from (`test/images`, with Python, git,
  perl and curl) and puts them beside BusyBox's. `tools/build-site.sh`
  takes the extra images, and the page offers what `build/images.json`
  lists. `tools/build-image.js` writes that file for images in `build/`,
  and `tools/build-site.sh` writes the site's own. Files are fetched as
  they are read, so a larger image costs a visitor only what its shell
  touches.
- **The shell.** `startShell` starts the image's bash when it has one
  (Debian), and `sh` otherwise. Debian's `sh` is dash, which has no line
  editing.
- **The relay.** GitHub Pages serves files only. The deployed page uses
  a relay on the visitor's machine:
  `?relay=ws://127.0.0.1:8080/relay` after `node tools/serve.js --relay`.
  Browsers treat 127.0.0.1 as secure, so an `https:` page may open it.
  The relay answers browsers only from its own pages and from the
  origins allowed: by default the Pages site, and more with
  `--relay-origin`. Otherwise any site open in the browser could use it.
  Programs other than browsers send no origin, and are let through as
  before.
- **Checks.** The Pages workflow checks each image in Chromium from the
  assembled site. CI's distribution jobs check each image's shell in
  Chromium, and Alpine's installs jq through the relay.
  `test/relay.test.js` checks the origin rule. The files check now
  changes `/etc/profile` instead of `/etc/hostname`, which Debian's
  image lacks.

### Notes from step 7.5 (2026-12-21)

- **apk needed nothing new.** `apk add jq` from the Alpine image matched
  Docker at the first run, and in the page, through the relay, the
  package is installed, kept by the overlay (7.4) and still there after
  a reload.
- **apt needed credentials.** apt's download methods drop root to the
  `_apt` user and check that the ids changed and that root cannot be
  taken back: every `set*id` call used to succeed and every `get*id` to
  say 0, so apt stopped with "Could not switch group". Processes now
  carry real, effective and saved user and group ids and supplementary
  groups (`src/linux/creds.js`), with Linux's rules for changing them,
  copied by fork and shown in `/proc/PID/status`. Files are still not
  checked against them, files are still made by root, and set-user-id
  programs run as whoever started them; none of the cases needs more.
  `sync_file_range` is accepted, as `fsync` is.
- **Speed.** `apt-get update && apt-get install jq` from Debian's full
  index ran 13.8 billion guest instructions, 98.5 percent translated,
  in 7 minutes in CI: usable, slow, and an open item.
- **Checks.** `test/packages.json` installs jq with the image's package
  manager and runs it, from both images against Docker in CI.
  `browser-shell --image build/alpine --install jq` boots the Alpine
  image in Chromium, installs jq through the relay, and checks it, with
  the other kept files, after a reload. The prompt the check waits for
  is any shell's now, not only BusyBox's `~ #`. `test/creds.test.js`
  covers the rules for changing ids.
- **The milestone's check (spec):** curl and `git clone` over HTTPS
  (7.3), package installation (here) and files kept across a reload
  (7.4) all pass, so milestone 7 is done. What remains for the public
  page is 7.6 and a hosted relay (open items).

### Notes from step 7.4 (2026-12-21)

- **A difference, not a log.** The writable filesystem (vfs.js) already
  keeps every change in memory over the read-only image, so the overlay
  is the difference between the two, taken when it is saved
  (`src/linux/overlay.js`): `changes(vfs)` walks only the entries
  programs touched and lists, parents first, each one that differs from
  the image and each image entry that is gone; `restore` puts them over
  a fresh tree before the shell starts. Nothing in the kernel or the
  filesystem changed, and there are no whiteout files: a removed entry
  is an entry of the index.
- **What is written.** An index (JSON) and one blob for each file whose
  contents are the session's own, written again only when its size or
  time changed; blobs no longer named are deleted after the index is
  written. A file renamed but never written is a reference to where it
  was in the image, not a copy, so moving a large file costs nothing.
  `/proc`, `/dev`, `/sys`, `/tmp` and `/run` are not kept.
- **When.** The worker saves at most every two seconds while the shell
  waits (`engine.waiting`), and only when the index differs from the
  last one: what is saved is taken before the first write, so the guest
  can run during it. A change made in the two seconds before the tab
  closes can be lost.
- **Where.** `web/overlay-store.js`: a directory of the origin-private
  file system for each image, since an overlay means nothing over
  another image's files. `?reset=1` (`reset` in `mount`) empties it
  first. Tabs of the same image do not share a session: the last to
  save wins.
- **Limits.** Contents are read back whole when the page starts, which
  is fine for the configuration and small packages of 7.5 but would not
  be for gigabytes; hard links between changed files come back as
  separate files.
- **Checks.** `test/overlay.test.js` saves a session's writes, new
  files, removals, renames of a file and of a whole directory,
  directories made and removed, symbolic links and mode changes, and
  compares the tree it puts back; a second save writes nothing, and a
  later one only the file that changed. The browser check makes,
  moves, removes and changes files, reloads, sees them, and sees them
  gone after `?reset=1`.

### Notes from step 7.3 (2026-12-21)

- **One function out.** The kernel takes `connect(address, events)`
  from its embedder, as it takes `resolve`. It resolves to the
  connection (`write`, `end`, `close`) or rejects with an errno, and
  calls `events.data`, `end` and `close` as bytes and the end arrive. A
  TCP connect to an address that is not the guest's own goes through
  it: the socket waits in `connecting` (a blocking connect blocks, a
  non-blocking one says `EINPROGRESS` and becomes writable, with the
  result in `SO_ERROR`), then has a `Remote` for its peer, which never
  fills. The socket's own address there is 10.0.2.15, as in QEMU's user
  networking. Datagrams out of the guest are still unreachable; DNS is
  answered inside it (7.2).
- **Pending work.** An open connection counts as pending, so the run
  loop waits for the network instead of calling a waiting program
  deadlocked, and a socket's state changes before the count drops, so
  the loop sees the result when it wakes.
- **Embedders.** Node's tools connect with TCP (`tools/lib/connect.js`)
  in their asynchronous runs. The page connects through a WebSocket relay
  (`src/linux/relay.js`, the browser's and Node's WebSocket), given as
  `?relay=URL`; without one, connections out fail as before. The
  development server is the relay with `--relay`: a small WebSocket
  server (`tools/lib/websocket.js`, no dependencies) that connects where
  the guest asked, says "open", and carries bytes both ways, closing
  with 4000 + errno when it cannot connect. 10.0.2.2 is the server's own
  machine, as in QEMU.
- **HTTPS.** The relay carries bytes, so TLS is the guest's: its
  libraries and certificates. The Debian image now installs
  `ca-certificates` and both images `curl`.
- **Checks.** `test/relay.test.js`: Python connects out (blocking,
  asyncio, refused) through the host directly and through the relay. CI
  runs `test/network.json` (names, HTTPS from Python and curl,
  `git ls-remote` and a shallow `git clone` of this repository) from
  the host and from both images, against native and Docker. The browser
  check fetches a page from its server through the relay with BusyBox
  `wget`.

### Notes from step 7.2 (2026-12-21)

- **A DNS server in the kernel.** `src/linux/dns.js`'s `DnsServer` is
  bound in the kernel's ports at 127.0.0.53:53 (systemd-resolved's stub
  address) like a datagram socket, and the kernel writes
  `nameserver 127.0.0.53` over the guest's `/etc/resolv.conf` when the
  embedder gives it `resolve(name, type)`. A query is parsed, A and
  AAAA are asked of `resolve`, and the answer goes back as a datagram;
  other types get an empty answer and other opcodes `NOTIMP`. glibc,
  musl, BusyBox's `nslookup` and Python all resolve through it.
- **Waiting for an answer.** An answer that comes later counts as
  pending work, like an image fetch, and the run loop no longer jumps
  the clock over a wait while the host has pending work: a resolver's
  2.5 s timeout ran out at once before.
- **Embedders.** The page resolves through DNS over HTTPS
  (`dohResolver`, Cloudflare's JSON form); the Node tools through the
  host's resolver in their asynchronous runs (`tools/lib/resolve.js`).
  The synchronous runner keeps the host's `/etc/resolv.conf`.
- **Calls.** `sendmmsg` and `recvmmsg`, which glibc's resolver uses to
  send its A and AAAA queries together.
- **Left out.** DNS over TCP, which resolvers use only after a
  truncated answer; answers here are small and never truncated.
- **Checks.** `test/dns.test.js` (messages, addresses, DNS over HTTPS
  against a stub `fetch`, and Python resolving through the kernel from a
  resolver that answers at once and one that answers later), and
  `test/network.json` in CI with the runner's resolver.

### Notes from step 7.1 (2026-12-21)

- **One socket, two kinds of name.** `UnixSocket` became `Socket` with
  a family; queues, backlogs, shutdown and readiness are unchanged. An
  internet socket's name is `{ family, ip, port }` with the ip as text
  in one canonical form, and `Ports` (sockets.js) holds the bound ones
  by protocol and port: ephemeral ports from 32768, `EADDRINUSE` where
  addresses overlap, and lookup that prefers an exact address to a
  wildcard and lets an IPv6 wildcard without `IPV6_V6ONLY` take IPv4,
  which it then sees as `::ffff:a.b.c.d`.
- **Linux's answers.** A non-blocking connect returns `EINPROGRESS` and
  is writable at once with `SO_ERROR` 0, as on Linux, so programs that
  print what connect returned match. A socket bound to a wildcard sends
  from loopback. A datagram to a port nobody bound is dropped. TCP, IP
  and UDP options are accepted and read as 0, but `IPV6_V6ONLY`;
  `FIONREAD` works on sockets. Connecting outside the loopback addresses
  fails with `ENETUNREACH` until 7.3.
- **Cases.** `test/programs/inet.c` (TCP over IPv4, IPv6 and dual stack,
  names on both ends, a port in use, a refused connection, a
  non-blocking connect, UDP with a sender bound on its first send and a
  truncated read), and in `test/distro.json` Python's `http.server` with
  `urllib`, an asyncio TCP echo and UDP. The development container has
  no IPv6, so the C test's IPv6 half is compared with native only in CI.

### Review of the milestone 7 plan (2026-12-21)

- **What is there.** Local sockets (6.4) already have connections,
  queues, backlogs, shutdown and readiness; only addressing is
  `AF_UNIX`'s. Internet sockets that stay inside the guest are the same
  objects with another kind of name, so 7.1 adds names and ports and
  nothing else, and the step after it plugs in what leaves the guest.
- **Order.** Loopback first (7.1): servers and clients inside the guest
  need nothing from outside, and 7.2 and 7.3 reuse its names. Names
  (7.2) come before the relay (7.3) because every client resolves
  before it connects. Both reach the outside through one function the
  embedder passes to the kernel, so the kernel stays the same in Node
  and the page and tests can pass stubs. The overlay (7.4) is apart
  from the network and could go first; it goes after it because package
  installation (7.5), which needs both, is the milestone's check.
- **TLS.** HTTPS works through the relay with no work here: the relay
  carries bytes, and the guest's own TLS libraries and certificates do
  the rest. Plain `fetch` without a relay (spec, optional) is left out
  until a page needs to run without one.
- **Checks.** Each step adds cases that run natively and in the
  emulator from the host and the images; the network ones in CI use the
  runner's network, and the page's ones use the development server.

### Notes from step 6.9 (2026-12-21)

- **Checked everywhere, one variant.** The spec planned an unchecked
  variant of every region and a switch to a checked one when a process
  installs a fault handler or maps writable code. Go and Java do both at
  start, so most programs that matter would switch, and the checks cost
  3 to 8 percent (below); every address space now runs checked code and
  there is no switch, no second variant and no unchecked limitations to
  keep (spec, "Switching an address space to checked code").
- **The table.** The runtime area's permission table, which held only
  code marks, now has a byte per page from the mappings: `READABLE` for
  a readable page, `WRITABLE` for a readable and writable one with no
  decoded instructions; an unmapped page's byte is 0. `WasmMemory`
  writes it at each mapping change and when an address space becomes
  resident in its slot, and clears `WRITABLE` where code is decoded.
- **The checks.** After the range check, a load tests `READABLE` in the
  bytes of its first and last page, a store `WRITABLE` (which also
  covers read-modify-write forms); `movs` and `stos` test every page of
  both ranges. A failed test exits to the interpreter before the
  instruction, which makes the access and raises the fault, as it did
  for code marks.
- **Elimination.** A block remembers the displacements it has checked
  for each address form (base, index and scale, or a constant address),
  as an interval no wider than a page, until one of its registers is
  set. An access inside such an interval is on one of the two pages its
  ends were checked on, so it needs no test. Only checks made on every
  path through the block count.
- **Cost.** Best of 8 runs against main: gzip 7 percent slower, the
  shell loop 5, sha256 and spawn within noise. Without elimination
  gzip was 20 percent slower.
- **Checks.** `test/programs/guard.c` faults on a guard page, a
  read-only page, an unmapped page and an access straddling into a guard,
  from hot loops, and resumes; it matches native interpreted, translated,
  with the region check, and with every block lifted at its second run,
  and fails translated on main. A unit test follows the table through
  mappings, code and slot swaps.

### Notes from step 6.8 (2026-12-21)

- **The survey found nothing missing.** A static Go program and the
  runner's OpenJDK ran as they were: what the earlier steps added
  (threads, futexes, signals with `sigaltstack` and `tgkill`, sparse
  reservations, `madvise`) is what both runtimes need. Go
  stops a goroutine that spins without calls by sending its thread
  SIGURG, and the JVM writes its own code as it runs,
  both of which already worked interpreted and translated.
- **The cases.** `test/runtimes.json`: `test/programs/goroutines.go`
  (goroutines over four threads, a channel, garbage collection with a
  goroutine that must be preempted), `java -version`, and
  `test/programs/Hello.java` (a thread, collections, streams and a
  caught `NullPointerException`). `build-test-programs.sh` builds them
  where Go and a JDK are installed, as on the CI runner, and CI runs them
  translated with the region check.
- **Dropping regions by page.** The JVM writes its code cache all the
  time, and each store to a page with code dropped regions by scanning
  every region of the address space: with 9,000 regions that was half
  of a Java hello world's time. Regions are now indexed by page, and the
  hello world takes 20 s instead of 42 (158M instructions; `java
  -version` 52M in 5 s).
- **Speed.** These programs run 3 to 8M instructions per second, slower
  than C programs, because control passes between JavaScript and
  WebAssembly often (about 200 instructions per region entry) and much
  of the code runs few times.

### Notes from step 6.7 (2026-12-21)

- **The instructions.** `src/x86/sse.js` gains SSE3 (`addsub`, horizontal
  adds and subtracts, `lddqu`, `movddup`, `movsldup`, `movshdup`), and the
  new `src/x86/sse4.js` holds SSSE3, SSE4.1 and SSE4.2, including
  `crc32` and the four string compares. CPUID leaf 1 now advertises SSE3,
  SSSE3, CX16, SSE4.1, SSE4.2 and POPCNT; AVX stays off, so libraries
  that dispatch at run time pick their v2 code.
- **Vectors.** `tools/gen-vectors.js` has an `sse4` group: 228 forms run
  on the real processor. They found one bug, the order in which `dpps`
  adds its products, which shows only in which NaN comes out.
- **Lifted.** The forms that Python runs most, by a profile of the
  distribution cases: `palignr` (as a shuffle), `pshufb` (as a swizzle),
  the lanewise min, max, compare, multiply and absolute forms, and the
  register forms of `pmovsx`/`pmovzx`. The string compares stay in the
  interpreter.
- **BusyBox from Ubuntu 26.04.** A CI step copies it out of the image and
  runs a shell with it. It has 5,355 instructions on `ymm` registers but
  reaches them only after asking CPUID, so it runs without AVX.

### Notes from step 6.6 (2026-12-21)

- **Images from Dockerfiles.** `test/images/` has an Alpine 3.21 and a
  Debian bookworm image with Python, git and perl. A CI job for each
  builds it with Docker, saves it, builds the emulator's image from that
  (`build-image.js --from`), and runs `test/distro.json` with
  `verify-run --image DIR --docker IMAGE`: the programs run from the image
  through the asynchronous loop, translated with the pool, and natively in
  containers of the same image, which is what they are compared with. The
  jobs run beside the main one, in about a minute and a half each, and
  replace the step that only ran a shell from Alpine.
- **What they found.** Three bugs that the host's programs had not shown:
  - Each region imported the table of regions, and V8 gives every instance
    its own copy of an imported table, resized with it. A Python import
    lifting 8,000 regions took 1.6 GB of heap (PR 33). Regions now
    tail-call through one small function per table.
  - A region taken over by the next address space in a slot kept its
    x87 import bound to the first one's CPU, so BusyBox `seq` crashed
    there. Translated code now finds its CPU in one variable set at entry.
  - Images carry no `/dev/shm`, where Python's multiprocessing makes its
    semaphores; the kernel now always provides it.

  It also showed that `membarrier` is needed, which now succeeds.
- **Reading the runner's report.** A case with no native result (an
  image without `--docker`) is judged on what the emulator did first, so
  a timeout or a crash still shows. The official Python images remove
  every `.pyc`, so each import compiles from source, about ten times the
  instructions; distribution packages ship them, as the cases assume.
- **Checks.** Both jobs pass 30 of 30. Locally, the runner was tried on
  the official Python images (fetched through a registry mirror), where
  `docker` is not available.

### Notes from step 6.5 (2026-12-21)

- **Pages follow the running process.** A `MAP_SHARED` mapping points at
  a `SharedPages` (`src/shared.js`). Its pages live in the memory of the
  address space that last ran among those mapping it, the holder. Before
  a task runs, the kernel calls `syncShared()`, which saves the holder's
  pages to the store and copies them in. Both memory back ends, slot
  tenants included, do this through the page store methods, so neither
  needed more than a few lines. A mapping only one address space uses
  costs nothing; one used by several costs a copy of it at each switch
  between them, which is small for what programs share in practice
  (semaphores, counters, queues).
- **Stores.** Anonymous memory keeps a page map; a file is its own store,
  so the holder's writes reach it at `msync`, `munmap` and exit, and when
  another process mapping it runs. A `read` in between can see older
  bytes; POSIX only promises them after `msync`. A shared mapping
  through a read-only descriptor stays a private copy, since it cannot
  change the file. `memfd_create` gives a file in no directory.
  `MADV_DONTNEED` leaves shared pages alone, and `mremap` keeps a mapping
  shared.
- **Futexes** in shared pages are keyed by the pages and the offset,
  unless `FUTEX_PRIVATE_FLAG`, so one process wakes another. This was
  what Python's multiprocessing needed once its semaphores were really
  shared: it passed before only because each process had its own.
- **Checks.** `test/programs/shared.c` covers a counter incremented by
  three processes, private memory staying private, splits by `mprotect`,
  `MADV_DONTNEED`, a file mapping written back and seen by a second
  mapping, `memfd_create`, `mremap`, and a futex wait and wake across
  processes; its output matches native, interpreted and translated with
  the pool. Unit tests cover both back ends and slot tenants. All 30
  distribution cases pass.

### Notes from step 6.4 (2026-12-21)

- **One queue per socket.** `src/linux/sockets.js` gives each socket a
  queue of messages (data, descriptors in flight, the sender's name) that
  its peer writes into. A stream reads across messages, except that a
  message carrying descriptors starts a read of its own, as on Linux;
  datagram and seqpacket sockets read one message and report truncation.
  Readiness is the socket's `poll()`, so poll, select and epoll need
  nothing new, and blocking is the kernel's usual retry.
- **Names.** A path binds a socket inode in the filesystem, which stays
  after close as on Linux; an abstract name lives in a map on the kernel
  and goes with its socket. `connect` queues a new socket on the
  listener's backlog for `accept` to return, so `SO_PEERCRED` and
  `getpeername` need no extra state.
- **Descriptors in flight** hold a reference until received, or are
  closed with the socket that holds them, so a descriptor sent and never
  received is not leaked or closed early.
- **Budget.** Importing asyncio runs about 230M instructions (it loads
  ssl), so the two asyncio cases get `maxInstructions`, a new per-case
  field of the cases file. `pidfd_open` now fails with ENOSYS knowingly;
  asyncio falls back to waiting for the child.
- **Checks.** `test/programs/sockets.c` covers stream, datagram and
  seqpacket pairs, peeking, truncation, shutdown, EPIPE, poll bits, path
  and abstract names with their errors, nonblocking accept, peer
  credentials, `SCM_RIGHTS` and a pair across fork; its output matches
  native. All 30 distribution cases but the shared mmap one (6.5) pass.

### Notes from step 6.3 (2026-12-21)

- **On poll's readiness.** `src/linux/events.js` builds epoll, eventfd,
  timerfd and signalfd on what poll already used: each description's
  `poll()` and blocking until anything changes. Timers add `wakeAt()`,
  the next time their readiness changes with no event, which `poll`,
  `select` and `epoll_wait` now take as a deadline, so a timerfd wakes
  any of them.
- **Edge triggering** is reported again when an item is ready for
  something new, or after anything at all changed (the kernel's event
  counter). Linux reports again at each write to a pipe, drained or not;
  a program using EPOLLET reads until EAGAIN, so a report too many costs
  it one read, where one too few would hang it. One-shot items are
  disabled after a report until `EPOLL_CTL_MOD`. An item goes when its
  description's last descriptor closes.
- **signalfd** takes signals with the same code as `rt_sigtimedwait`
  (`takeSignal`), and its record carries the sender's pid.
- **Checks.** `test/programs/events.c` covers eventfd (counter,
  semaphore, EAGAIN), level, edge and one-shot epoll, errors, hang-up,
  removal on close, timerfd expirations and epoll waiting for one,
  signalfd, `epoll_pwait` and an epoll inside an epoll; its output
  matches native. The selectors case passes; asyncio now waits on
  `socketpair` (6.4).

### Notes from step 6.2 (2026-12-21)

- **Generated, not stored.** `src/linux/procfs.js` gives directories,
  files and links that the kernel makes at each lookup, set over `/proc`
  in the root of the kernel's filesystem, so the lower filesystem's
  (the host's in Node) is never seen. A file's text is made when it is
  opened, as Linux's seq files are. Inode numbers come from a hash of the
  path, so they stay the same across lookups.
- **Contents.** `/proc/self`, `/proc/thread-self` and `/proc/<pid>` with
  `stat` (all 52 fields), `status`, `cmdline`, `environ`, `comm`, `maps`,
  `exe`, `cwd`, `root`, `mounts`, `fd/` and `task/<tid>/`; and `meminfo`,
  `cpuinfo`, `stat`, `uptime`, `loadavg`, `version`, `mounts` and
  `filesystems`. Processes now keep their argv and environment for
  `cmdline` and `environ`. Times and fault counts are 0. Opening
  `/proc/<own pid>/fd/N` reopens the descriptor, as `/proc/self/fd/N`
  did.
- **Cases.** Four BusyBox cases check what can be compared with native
  (field counts, the process's own pid, descriptor and exe links,
  `cmdline`, the system files' shape); the Python fork case passes, as
  Python now counts one thread. `ps` and `top -bn1` show the process
  table.

### Notes from step 6.1 (2026-12-21)

- **30 cases**, 24 passing and 6 marked `xfail` with the step that
  fixes them (6.2 /proc, 6.3 epoll, 6.4 socketpair, 6.5 shared memory).
  `close_range` let Python's subprocess, and so the shell pipeline and
  `check_output` cases, pass: without it the child closed descriptors
  one at a time up to the limit. `creat` let tar pass. `openat2` and
  `fchmodat2` now answer ENOSYS quietly, as their callers fall back.
- **CPython costs about 1,800 guest instructions an iteration** of
  `s += i * i % 7` and 41 million to start; the loop case runs 20,000
  iterations to stay inside the bulk runner's budget. A Python
  benchmark (the spec's) belongs with the images (6.6).
- The run takes about 2.5 minutes on 4 cores, translated.

### Review of the milestone 6 plan (2026-12-21)

- **Driven by real programs.** The spec lists what milestone 6 adds; a
  survey of 31 programs from the host's Ubuntu (`test/distro.json`)
  found that threads, futexes and dynamic loading already work: Python
  starts, runs threads, thread pools and sqlite, git commits, branches,
  merges and packs, and perl runs, all matching native. 21 of the 31
  pass. The rest fail for six reasons, which order the steps: no
  `close_range`, so Python's subprocess falls back to closing every
  possible descriptor and runs out of budget; no `epoll` (asyncio,
  selectors); no `socketpair` (asyncio's self-pipe); `MAP_SHARED`
  memory not shared after fork; the host's `/proc` showing through
  (Python reads its thread count from `/proc/self/stat` and sees Node's
  threads); `creat`.
- **Order.** The small calls go with the cases (6.1) so subprocess works
  from the start. /proc (6.2) comes before readiness because many
  programs read it at start-up, and wrong answers from the host are
  worse than none. Readiness (6.3) and local sockets (6.4) together
  unblock asyncio. Shared memory (6.5) is the one design change: it
  rests on there being one running task at a time (spec, "Threads"), so
  copying shared pages at a switch gives exact sharing without shared
  WebAssembly memories. Images in CI (6.6) come once Python and git pass
  from the host, so a failure there is about the image, not the kernel.
  x86-64-v2 (6.7), Go and Java (6.8) and checked code (6.9) serve newer
  distributions and other runtimes, and are planned again with what the
  earlier steps find.
- **Checks.** Each step turns its `xfail` cases into passes, which CI
  enforces in both directions. The host's programs differ between the
  development container (Python 3.13) and CI (Ubuntu 24.04, 3.12); every
  case compares against the same machine's native run, so both are
  valid, and cases avoid output that depends on time, process ids or
  the Python version.
- **Not in this milestone:** sockets beyond the local ones, the network
  relay and persistent storage (milestone 7).

### Notes from step 4.8 (2026-12-21)

- **One helper, the interpreter's code.** Every region imports `m.x87`.
  An x87 instruction becomes a call to it with the instruction's rip,
  its memory operand's address and the flags. The call runs the
  instruction with x87.js on the CPU's x87 state, which only the
  interpreter holds: translated code never loads or stores it, so
  nothing is copied on entry or exit. It returns the flags (fcomi
  writes them and fcmov reads them), or the status word for
  `fnstsw ax`. The region still does what it does for its own memory
  accesses: it checks the operand's range (exiting with FAULT before
  the instruction) and, for a store, the pages' code marks (exiting with
  FALLBACK). The helper returns -1 with nothing changed on a page fault
  (it restores the x87 state if the instruction was part way through)
  or a form x87.js does not implement, and the region exits for the
  interpreter to raise it. `fwait` is lifted as nothing.
- **Checks.** The lifting test runs 41 x87 forms from random stacks, tags
  and control words, translated and interpreted. A test covers a store
  that faults after setting the status word. The region check now
  compares the x87 state too, and CI runs it over the bulk cases with
  `--threshold 2`, so nearly every block is lifted and checked. Lockstep
  steps one instruction at a time and cannot run translated code, so it
  was not used as the plan's first draft said. Planted mistakes in the
  helper's address, flags and restore were caught.
- **Measured.** A long double loop (`x = x * 1.0000001L + 1.0L / i`
  with a comparison) went from 39 to 99.9 percent translated, and from
  2.28 s to 1.41 s. Before, it was slower translated than interpreted
  (1.45 s), because each x87 instruction ended a block and every one
  cost an exit and an entry. Now it runs as fast as the interpreter's
  80-bit BigInt arithmetic, which is nearly all its time (open items).

### Notes from step 5.7 (2026-12-21)

- **Measured first.** Each of six BusyBox workloads, run cold, against
  the same run with every region it lifts already compiled (the most any
  prebuilt translations can give): a first run takes 2 to 3 times as
  long cold (`ls -la /usr/bin` 720 ms against 260). Lifting is most of
  the difference, about 0.5 ms a region in JavaScript; compiling is
  0.15 ms and instantiating 0.1. So the image should carry lifted
  regions, and compiling can wait for a region's first use.
- **Translations from runs, not static discovery.** A region the
  translator lifts at run time holds the blocks that ran and is entered
  where the lookup cache misses; regions found statically would start at
  function entries, take in blocks that never run, and miss the return
  sites and loop heads that runs enter at. The translation cache's
  records (5.6) already are what the page needs, checked against memory
  before use, so the image carries them: `tools/build-translations.js`
  starts the image's shell as the page does (`startShell`, the same
  kernel, so the same addresses), types a list of commands, and writes
  what the translator lifts, gzipped, under the translator version. The
  Pages site is built with them; the repository's `build/image` is not,
  so the plain browser check still covers the translation cache alone.
- **Lazy modules.** `preload` now keeps a region's module as its bytes,
  compiled at its first instantiation (and passed over if they do not
  compile), so neither the translation cache nor the image's
  translations compile anything ahead of use.
- **After the prompt.** Fetching and decoding the image's translations
  while the shell starts delayed its prompt by about a third (90 ms), so
  the page fetches them once the engine first waits (`Engine.waiting`).
  The prompt's own code is then lifted as before (46 regions), and kept by
  the translation cache for the next visit.
- **Result.** 1,850 regions from 11 commands, 0.9 MB gzipped (8 MB
  unpacked). Commands of the same kind as the trained ones, typed in a
  fresh shell, take about 25 percent less time (2.0 s to 1.5 s in Node
  for sort, ls, awk and gzip), all of it lifting not done; the regions
  are taken at their first run, so code that runs a few times pays an
  instantiation it would not have, which is why the gain is less than
  the bound above.

### Notes from step 5.6 (2026-12-21)

- **What is kept.** Each region the translator compiles for the first
  time goes to `onLift` with its module's bytes, its blocks, each block's
  bytes and the instructions it stopped before. `web/translation-cache.js`
  appends these as records to one file in the origin-private file system
  every 2 seconds, off the run loop and under a Web Lock, so two tabs do
  not interleave their writes. The file starts over past 64 MB; a record
  cut short (a tab closed mid-write) ends the file's use there.
- **The next visit** compiles every record before the shell starts and
  hands it to `preload`, which keeps it as if lifted in this session:
  any address space takes it at the entry's first run where its memory
  holds the same bytes, through the same check as regions lifted from
  other processes (5.3). Nothing about the file or its path is trusted
  beyond that, so a library loaded at another address, or changed, simply
  misses.
- **The version** names the file: a hash of the source of every module
  translated code depends on (`TRANSLATOR_FILES`, fetched from the
  engine's own URL, so it works from a CDN too). A test keeps that list
  equal to `src/translate.js`'s transitive imports. Files of other
  versions are deleted when the cache opens.
- **Measured** in the browser check: the first visit lifts 238 regions;
  the reload loads 238 and lifts none, and is at its prompt about 15
  percent sooner (250 ms against 300). The prompt is mostly start-up
  code that runs too few times to lift, so the larger gain is in
  workloads after it: they start translated. Static discovery (5.7) is
  what reaches the code that runs only a few times.

### Notes from step 5.5 (2026-12-21)

- **Input.** An OCI image layout, as a directory or a tar archive, or what
  `docker save` writes (its `manifest.json`, for older Docker): the
  linux/amd64 manifest is found through any index, layers are gunzipped
  when they are compressed, and flattened lowest first. A layer's
  whiteouts (`.wh.<name>`, and `.wh..wh..opq` for an opaque directory)
  are applied to the layers below before its own entries go in; a hard
  link takes its target's contents. The configuration's entrypoint and
  command, environment and working directory go into the manifest as
  `config`. No Docker or registry client is needed to build; CI uses
  `docker save` to get the image.
- **Running from an image.** `wl.js --image DIR` runs a program from an
  image directory with its configured environment, through the
  asynchronous loop; `Kernel.spawnAsync` waits for the program's files
  (and its dynamic linker's) before starting, as `startShell` now does.
- **The check** is Alpine 3.21 in CI: its BusyBox, dynamically linked to
  musl, runs `sh -c` with `cat`, `sed` and `ls` from the image. The
  development container cannot fetch it (the registries it reaches
  rate-limit anonymous pulls), so the test here is a synthetic two-layer
  OCI layout with whiteouts, an opaque directory and a hard link, run with
  the host's static BusyBox.
- **Bundles are left out** until a measured start shows many small
  fetches: BusyBox's shell reads three small files, which come in one
  pack. They are an open item now, not a step.

### Notes from step 5.4 (2026-12-21)

- **The format.** `manifest.json` (every path's type, mode, size, link
  target, and its blob or its pack and offset), `blobs/<sha256>` for files
  of 64 KB or more (chunks of 8 MB past that, for hosts without range
  requests), and `packs/<sha256>` for smaller files, a directory's at a
  time, closed at 256 KB. Names by content, so a host can cache them
  forever. JSON, as the page fetches it compressed anyway; a binary
  manifest waits until an image's manifest is large enough to matter.
- **Read lazily.** `ImageFS` answers `stat`, `readdir` and `readlink` from
  the manifest. `readFile` of contents not yet fetched starts the fetch and
  throws `Pending`; a system call that meets it waits like a blocked one
  (the kernel counts such fetches, so the engine knows the host can still
  wake it) and runs again when they arrive. Every call that reads contents
  does so before it changes anything, which restarting needs. A pack's
  arrival fills in all of its files. A fetch that fails is `EIO`.
- **The shell** prefetches its program before it starts (`spawn` runs
  outside a system call), and everything after waits where it is read:
  `/etc/profile` and the other small files come in one pack.
- **Size and start.** The BusyBox image is a 16 KB manifest, one 2.1 MB
  blob and one pack of 400 bytes, against a 2.3 MB tar archive. The
  browser check reached the prompt in 235 to 321 ms over its four runs,
  against 341 to 362 before: no slower, though the manifest is a second
  request before the program.
- **Bundles** (one pack of the files a program reads at start) are moved
  to 5.5: they need the start-up traces of a distribution's programs, and
  BusyBox reads three small files.
- **The tar archive** stays for the browser runner's cases (`run.html`),
  and as `tarFS`; the image builder no longer writes one.

### Notes from step 5.3 (2026-12-21)

- **Where a spawn went after 5.2**, measured after the loop had run six
  times (lifting goes on for the first few): the interpreter ran under 1
  percent of the instructions but took 29 percent of the time, all of it
  around exits. Each process left its regions about 1,100 times: 840 to
  reach a region taken over from the slot (each one's first run went
  through enter(), as the lookup cache starts empty), the rest to the
  interpreter, a quarter of those for system calls.
- **Blocks that run once a process are lifted too.** 5.2 lifted on the
  shared count only on a block's later runs in a process; it now lifts on
  any run below the local threshold, and the first run takes the region at
  once. A taken-over region costs less than its exit to the interpreter.
  About 25 percent less CPU time.
- **A slot's regions are all taken over when the process first enters
  translated code**, each checked against its bytes, and put in the
  lookup cache, so they chain to each other from the start. Regions whose
  bytes are not mapped yet (a library before the dynamic linker maps it)
  wait for their first run as before. About 15 percent less.
- **`drop()` skips** mapping changes outside the range its regions cover:
  with 900 regions an address space, every `brk` and `mprotect` scanned
  them all (10 percent of the profile).
- **Tried and dropped: knowing the pages in use without scanning.** Pages
  nothing had touched were marked like code pages, so a translated store's
  first write to one went through the interpreter, which noted it; fork,
  release and swaps then needed no scan. It removed the scan (15 percent
  of the profile) but the first-store exits cost as much, measured
  alternating builds.
- **Instruction counts** now include the slice that ends in `execve`
  (the old image's CPU counted it, but the kernel dropped it), so the
  translated share no longer passes 100 percent.
- **Result**, once warm: 4.4 ms a process for the 100-process spawn loop
  (wall time, best of 7), against 1.0 ms natively: within the spec's 5
  times. Interpreted it takes 33 ms. Shell start 6.3 ms. The benchmark's
  spawn row, best of 3 from the first run, still includes the lifting.

### Notes from step 5.2 (2026-12-21)

- **Counted twice.** A block start's runs are still counted per address
  space (a region is instantiated where it reaches the threshold, or at
  the first run where one was lifted before), and now also on its
  decoding, which every address space with the same bytes at that address
  shares. When that count reaches the threshold the region is lifted and
  compiled but not instantiated: the processes after take it at their
  first run, from the slot's regions (5.1) or the lifted ones (4.3). An
  earlier try in 4.4 also instantiated on the shared count, which made
  shell start slower; lifting alone does not.
- **Blocks that run once a process** are never lifted this way: the count
  reaches the threshold only on a first run, which does not lift. Taking
  over a region costs about as much as interpreting such a block once.
- **Results**, least CPU time over 8 runs, alternating builds: the
  100-process spawn loop 0.70 to 0.87 s instead of 1.07 to 1.27 (about 30
  percent less, 7 to 9 ms a process); shell start unchanged within noise
  (8 to 13 ms). The spawn's translated share went from 92 to 99 percent.

### Notes from step 5.1 (2026-12-21)

- **The spawn workload.** A shell loop running `busybox true` 100 times
  (natively 1.0 ms a process) took 47 ms a process translated and 64 ms
  interpreted. The profile: interpreter 37 percent, memory 25, garbage
  collection 15 (the interpreter's BigInts), translation 6.
- **The largest cost was not instantiation.** The pool dropped every empty
  shared memory but one, so nearly every process created a WebAssembly
  memory, grew it and had its pages committed again. Keeping up to `keep`
  (8) empty shared memories, as it already did for memories of one slot,
  brought a process to 11 ms translated and 38 ms interpreted.
- **Regions taken over** from the slot's last address space, instead of
  instantiated from the lifted ones: 10 to 30 percent less CPU time on
  top of that (9 ms a process), and shell start 12 ms instead of 15. Each
  region's blocks are compared with the bytes they were lifted from before
  it runs, so another program at the same addresses never runs a stale
  one; regions that fail stay unused in the table, and a table past 4,096
  slots is not passed on. `exec` asks the pool for a slot that last ran
  the same file, and a fork's copy for one in the same slot position.
- **The region check now runs with the pool** in CI (the shell's
  configuration), so taken-over regions are checked too; the plain
  translated run uses a memory of its own instead.
- **What a spawn spends now:** interpreter 35 percent, kernel 26, memory
  24. The interpreter runs 22,000 instructions a process, and three
  quarters of them are in blocks that run 2 to 99 times in each process:
  never hot in one, hot over many (step 5.2).

### Review of the milestone 5 plan (2026-12-21)

- **Order.** The spec lists images first and warm slots last. Process
  start is what the shell spends most of its time on now, and needs no
  image format, so the steps start there. The image format follows, then
  the translation cache in origin-private storage, then sidecars.
- **The milestone's target** is the spec's spawn benchmark (at most 5
  times native) and the Python benchmark. Python needs a distribution
  image with dynamic linking, so its number is taken in milestone 6 with
  the Alpine image; here the image builder is checked with BusyBox from
  that image.

### Notes from step 4.9 (2026-12-21)

- **Done before 4.8**, as it is small and guards everything after it.
  CI's benchmark step runs each workload once, cold, so its speedups
  include lifting and compiling: sha256 26x, gzip 23 to 25x, the shell
  loop 11 to 12x on recent runs. The floors are about a third of that,
  so a runner's noise does not trip them but losing translation does
  (a run with translation off fails all three at 0.8 to 1.1x). The shell
  start has no floor: one cold run is mostly lifting, from 1.1x to 4x.
- **A stored baseline per run** (the plan's first idea) needs somewhere to
  keep results between runs; floors in the workload list need nothing.

### Review of the plan after 4.9 (2026-12-21)

- **4.8 x87 helpers** is the last step of milestone 4. Its value for the
  shell is small: BusyBox's hot code has no x87, and the x87 programs
  already pass interpreted. It is kept, as the long double code of
  milestone 6's programs needs it, but after a look at what the shell
  start spends: 38 percent interpreting code that runs too few times to
  translate, and 19 percent instantiating regions reused from earlier
  processes. Milestone 5's warm process slots and translation cache are
  aimed at exactly those, so milestone 5 may come before 4.8.

### Notes from step 4.7 (2026-12-21)

- **What is lifted.** The scalar forms only: `addsd`, `subsd`, `mulsd`,
  `divsd`, `sqrtsd`, `minsd`, `maxsd` and their single-precision forms,
  `ucomisd`/`comisd`/`ucomiss`/`comiss`, `cvtsi2sd`/`cvtsi2ss`, and
  `cvt(t)sd2si`/`cvt(t)ss2si`. WebAssembly's `f64` and `f32` arithmetic is
  IEEE round to nearest, as SSE is by default, so only NaNs need care: a
  NaN operand comes back quiet (the first one's, else the second's), and
  an invalid operation gives the default NaN, as `sse.js` does.
  `min`/`max` return the second operand unless the first compares less
  (greater), which covers NaNs and signed zeros. A conversion out of
  range or of a NaN gives the indefinite integer; `cvt` without `t`
  rounds to even first (`f64.nearest`).
- **MXCSR.** The rounding mode, flush to zero and denormals as zero are
  checked at run time (`MXCSR & 0xe040`), and anything other than the
  default falls back to the interpreter. The lifting test's trials with
  another MXCSR found that `writeRegisters` never copied MXCSR into the
  record (the regions read the zero there as the default); it does now.
- **The lifting test** puts special values (zeros of both signs,
  infinities, quiet, signalling and negative NaNs, denormals, ties, the
  edges of the integer conversions) in every XMM register's low lane and
  in memory in three trials of four. Planted bugs in the default NaN, the
  first operand's NaN and the rounding of `cvt` are caught; moving the
  conversion's lower bound for 32 bits to -2^31 is not, and cannot be:
  every value it changes converts to -2^31, which is the indefinite
  integer.
- **Effect.** BusyBox has little floating point in its hot code: an `awk`
  loop over `sqrt` is 78 percent translated before and after, the rest
  being code that ran too few times. These forms are for the programs of
  milestone 6.

### Notes from step 4.6 (2026-12-21)

- **The lazy flags from 4.2, brought back.** The code built then and set
  aside applied to the current lifter with only offsets changed: add,
  sub, cmp and the logic instructions keep their kind, size, operands and
  result in locals (FK, FA, FB, FR) instead of computing F; `jcc`,
  `setcc` and `cmov` after them test the operands directly where there is
  a short form (e, s, b, be, l, le, and o and b after logic); anything
  else that reads or merges into F, and every exit, computes F first with
  a helper function in the module.
- **Measured by CPU time.** Wall times on this machine vary by a fifth
  or more between runs of the same code, more than the change, so the
  comparison takes the least CPU time of nine runs per workload, with the
  two builds alternating four times. sha256: 23.9 ms against 26.9 (11
  percent less); gzip: 62.2 against 64.6 (4 percent); the shell loop
  within the noise. That is the gain that was missing in 4.2, when
  translated code was a fifth of the time or less.
- **Checks.** The flag reader test (every condition and flag reader after
  each flag writer) and the region check pass, and a planted fused
  condition (`b` as `le_u`) fails the lifting test.

### Notes from step 4.5 (2026-12-21)

- **How regions end.** Counting in the lifted code (a temporary counter
  per region call, block run and kind of exit) over three runs: the shell
  loop makes 2.5 million region calls for 91 million instructions (one per
  36), running 8 blocks per call; 68 percent of the exits are `ret`, 17
  percent indirect jumps, 13 percent branches out of the region. gzip: 53
  percent `ret`, 43 percent branches. Only one exit in 1,000 instructions
  goes back to JavaScript; the rest tail-call the next region through the
  lookup cache.
- **Exits are cheap.** Raising the region limits to 64 blocks and 2,048
  instructions cut the shell loop's region calls by 46 percent and gzip's
  by 95 percent, and neither got faster (best of nine runs, within this
  machine's noise of about a tenth). So inline caches across regions,
  which would replace a hash and a table call with a compare and a table
  call, are not worth their code; the limits stay at 16 and 512, since
  bigger regions cost more to lift and compile.
- **Returns inside a region.** A call's block now queues the block after
  it, if it has run, and a block ending in `ret` or an indirect `jmp` or
  `call` lists every block of the region as where it may go on: the
  dispatch compares `rip` with each. A function called from a loop then
  runs in the loop's region (a test builds one and checks one entry
  runs all 1,000 iterations; a planted wrong dispatch is caught). Region
  calls fall 9 percent in the shell loop and 20 percent in gzip; times
  are unchanged within the noise.
- **Benchmark** (Node 22, best of 3, memories from a pool): sha256 623M
  instructions/s, gzip 385M/s, shell loop 208M/s, shell start 16.5M/s;
  translated code is now 49 to 64 percent of the long workloads' time.
  The bulk cases take 4.3 s in Chromium.

### Review of the plan after 4.5 (2026-12-21)

- **Flag liveness is 4.6.** The 4.2 notes dropped lazy flags because
  translated code was 7 to 23 percent of the time and said they come back
  once it is the largest share. It is now: 49 percent of sha256, 64 of
  gzip, 54 of the shell loop. SSE floating point, x87 helpers and the
  benchmark check move to 4.7 to 4.9.
- **The shell start** is the interpreter (38 percent) and instantiating
  reused regions (19 percent). Neither changes with 4.6; they wait for
  milestone 5's warm process slots and translation cache.

### Notes from step 4.4 (2026-12-21)

- **Where the garbage was.** An allocation profile (the inspector's
  sampling heap profiler) put a shell start at 15.7 MB a run: decoding
  (the instruction objects and their bytes) was a third of it, and every
  process decoded the same BusyBox code again. gzip made 91 MB a run, four
  fifths of it in the interpreted `rep movs` of its overlapping match
  copies (a closure and BigInts per byte, and a page lookup per byte as
  source and destination took turns in the one-page cache).
- **Shared decodings.** `cpu.js` keeps the last decoding at each address
  for every address space, and takes it at a first fetch when the bytes
  in memory start with its bytes. What the translator keeps on a decoding
  is either about its bytes (where a block ends, that lifting failed) or
  checked against its owner (the region). Block counts moved to a map per
  address space: shared counts made code that ran a few times in each of
  many processes hot, and an instance per process for it cost more than
  interpreting it (shell start 30 percent slower). A count kept on the
  decoding with its owner did not work either: a parent and child taking
  turns reset each other's counts, which a test now checks. A store to
  code sets its counts to zero rather than removing them, so the next run
  is not a first run that takes the region lifted before: `smc.c` patches
  its code every iteration and would otherwise instantiate a region on
  each (1.3 s instead of 0.08 s).
- **The region check** marks the region's pages as code again after it
  undoes the interpreter's stores: a store to code clears the marks, and
  the region then ran without its exit before the store. Shared decodings
  exposed it (`smc.c` lifted right as its immediate changed); it was
  there before.
- **`rep movs` and `rep stos`** going up run a page at a time in the
  interpreter: as many elements as fit before the next page end of the
  source or destination, in the same order, so overlapping copies repeat
  bytes as on hardware. A test compares every size, overlap either way,
  page crossings and a fault part way with the same instruction run one
  element at a time.
- **The scan for pages in use** (release, fork, slot swaps, unmapping)
  is a small WebAssembly function, 64 bytes a step with `v128`: six times
  faster than the JavaScript loop. A shell start's 8 MB stack is most of
  what it scans. Module encoding gained a name section so profiles show
  it by name.
- **Left as they are.** BigInt values in the interpreter (now the largest
  allocations: arithmetic, operands, the stack) would need its registers
  as numbers, a rewrite of the specification the translator is checked
  against; a page view (`subarray`) per page-cache miss is 12 percent of
  a shell start's 9 MB. File contents are still copied in at `mmap` (2 MB
  per BusyBox `exec`). The shared decodings are not bounded: they grow
  with the code that has run.
- **Benchmark** (Node 22, best of 3). The benchmark now takes its memories
  from a pool, as the shell does: a new WebAssembly memory per run made
  garbage collection a fifth of a shell start. With the pool, before
  (after 4.3) and after:

  | Workload | Translated, before | Translated, after |
  |---|---:|---:|
  | sha256sum of 256 KB | 608M/s | 666M/s |
  | gzip -1 of 128 KB | 256M/s | 439M/s |
  | shell loop, 2,000 iterations | 248M/s | 211M/s |
  | shell start | 10.1M/s | 12.4M/s |

  | Workload | translated | interpreter | translation | kernel | memory | gc | other |
  |---|---:|---:|---:|---:|---:|---:|---:|
  | sha256sum of 256 KB | 55% (44%) | 21% (28%) | 4% | 3% | 8% (10%) | 6% (6%) | 3% |
  | gzip -1 of 128 KB | 65% (40%) | 15% (38%) | 6% | 4% | 5% (11%) | 1% (3%) | 3% |
  | shell loop, 2,000 iterations | 64% (59%) | 10% (11%) | 15% | 4% | 2% (3%) | 1% (2%) | 4% |
  | shell start | 6% (7%) | 41% (39%) | 19% | 13% | 14% (27%) | 2% (0%) | 5% |

  The shell loop's runs vary by a fifth from one run to the next on this
  machine; it does not touch what changed. Measured the 4.3 way, with a
  memory per run, gc and memory together fell from 44 to 25 percent of a
  shell start, and from 22 to 12 percent of gzip. In Chromium
  the bulk cases take 4.1 s translated (6.7 s after 4.3) and 6.2 s
  interpreted (8.0 s).

### Review of the plan after 4.4 (2026-12-21)

- **4.5 indirect jumps and returns** is next. The shell start is now
  mostly the interpreter (41 percent) and instantiating reused regions
  (19 percent); both fall when regions end at fewer `ret`s and indirect
  jumps, so fewer and longer regions cover the same code.
- **Instances per process** are the cost of reuse that is left. Batching
  regions into fewer modules, or one instance per process for every
  region reused from an earlier one, would cut it; it needs measuring
  against 4.5.
- **The interpreter's BigInts** stay until the interpreter is rewritten
  with numbers for registers, which is not planned: the translator covers
  hot code, and the interpreter is the specification.

### Notes from step 4.3 (2026-12-21)

- **The split.** One extra translated run per workload under the
  inspector's sampling profiler (0.1 ms), with each sample's function put
  in one part by its file. The profiler's own calls are left out. Before
  reuse, translated code was 19 to 26 percent of each workload's time;
  the interpreter (18 to 34 percent) and translation (10 to 27 percent)
  were the largest shares, then memory and garbage collection.
- **Reuse.** Every process runs much of the same BusyBox code, but each
  one counted every block to the threshold in the interpreter, then
  lifted it again (only the compiled module was shared). Now each lifted
  region keeps its blocks' bytes; at the first run of a block start, a
  region lifted from the same bytes at the same address is instantiated
  at once. The bytes are compared through the page store with execute
  permission, so a page that is not executable, or code that changed,
  is never reused. The region's pages are noted as code
  (`addCodeRange`), so a store to them still exits to the interpreter
  and drops it. At most four regions are kept per entry address.
- **Benchmark** (Node 22, best of 3, so the later runs reuse the first
  run's regions; after 4.2 in brackets):

  | Workload | Translated | Speedup |
  |---|---:|---:|
  | sha256sum of 256 KB | 468.9M/s (275.6M/s) | 53.8x |
  | gzip -1 of 128 KB | 236.9M/s (121.5M/s) | 43.9x |
  | shell loop, 2,000 iterations | 207.0M/s (68.9M/s) | 49.0x |
  | shell start | 11.0M/s (7.7M/s) | 2.3x |

  | Workload | translated | interpreter | translation | kernel | memory | gc | other |
  |---|---:|---:|---:|---:|---:|---:|---:|
  | sha256sum of 256 KB | 38% | 25% | 3% | 2% | 15% | 13% | 4% |
  | gzip -1 of 128 KB | 36% | 34% | 4% | 2% | 12% | 10% | 3% |
  | shell loop, 2,000 iterations | 53% | 16% | 16% | 3% | 3% | 3% | 5% |
  | shell start | 4% | 30% | 6% | 12% | 24% | 20% | 6% |

  In Chromium the bulk cases take 6.7 s translated and 8.0 s interpreted.
  The scripted interactive session takes about as long either way: it is
  mostly first runs of code no earlier process ran.

### Review of the plan after 4.3 (2026-12-21)

- **4.4 is now garbage and guest memory**, the next largest shares in
  every workload, and the largest in the shell's start (44 percent
  together). Batching compiles moves later: with reuse, translation is 3
  to 6 percent except in the shell loop.
- **The interpreter share** that is left is code that runs fewer than 100
  times per process and was never lifted. A lower threshold for code that
  has run in earlier processes is the next lever there, once 4.4 has made
  the interpreter's own cost smaller.

### Notes from step 4.2 (2026-12-21)

- **Flag liveness was tried first and dropped.** Lazy flags (the last
  add, sub, cmp or logic instruction's operands kept in locals, F computed
  by a helper only when read, at an exit, or merged into, and `jcc`,
  `setcc` and `cmov` fused with the comparison) passed every test and the
  region check, and planted bugs in the fused conditions and the helper
  were caught. But no benchmark moved, with WebAssembly's baseline
  compiler or its optimizing one. A CPU profile showed why: translated
  code was 7 percent of sha256's time and 23 percent of gzip's. The rest
  was the kernel and memory (about 30 percent), the interpreter, the
  interpreted `rep movs` and `rep stos`, translation and garbage
  collection. Lazy flags added about 100 lines for nothing measurable, so
  they are not in the code; the test of every condition and flag reader
  after a flag writer, written for them, stays. Flag liveness comes back
  if translated code becomes the largest share.
- **String instructions.** One `memory.copy` or `memory.fill` per
  instruction, after range and code-mark checks over every destination
  page. Overlapping copies from above (`dst` in `(src, src + n)`), which
  repeat bytes, fall back; gzip's match copies are mostly of that kind,
  which is why gzip did not move.
- **Benchmark** (Node 22, best of 3; after 4.1 in brackets):

  | Workload | Translated | Speedup |
  |---|---:|---:|
  | sha256sum of 256 KB | 275.6M/s (100.2M/s) | 40.7x |
  | gzip -1 of 128 KB | 121.5M/s (116.3M/s) | 30.8x |
  | shell loop, 2,000 iterations | 68.9M/s (48.8M/s) | 19.9x |
  | shell start | 7.7M/s (7.3M/s) | 2.2x |

### Review of the plan for 4.3 to 4.8 (2026-12-21)

- **Measure before optimizing.** 4.2's first attempt was a full
  implementation that gained nothing, because the benchmark's instructions per
  second hid where the time went. 4.3 makes the split part of every
  benchmark run, so each later step names the share it attacks.
- **Order.** The kernel and memory start-up costs (4.3) and compile cost
  (4.4) are what short-lived processes, and so the interactive shell,
  pay; they come before more lifting. Indirect jumps and returns (4.5)
  keep the shell's interpreter loops in translated code. Floating point
  and x87 (4.6, 4.7) matter for programs the bulk cases barely have yet.
- **Benchmarks in CI** were 4.8; with the split in 4.3 the benchmark
  already runs in CI on every pull request, and a regression check waits
  until the numbers on CI runners are known to be steady.

### Notes from step 4.1 (2026-12-21)

- **Shape.** Each block is lifted alone into code that runs two levels
  inside the function's exit block (an `if` on the block number, inside
  the dispatch loop), so a block's code does not depend on how many blocks
  the region has or where it sits, and blocks are lifted once, in the
  order they are found. After a block, its instructions are added to the
  chain's count; if the next `rip` is one of the region's blocks that this
  block can reach and the budget allows, the loop goes round, else the
  region exits as before (and may chain to another region).
- **Which blocks.** Only direct branch targets whose first instruction has
  been counted as a block start, so a region holds code that has run, not
  every path. A block that has not run when its predecessor became hot is
  left out; it gets a region of its own when it gets hot, which then takes
  in the blocks it goes back to. The test with a two-block loop shows it:
  the loop ends up inside the second block's region.
- **Registers.** `G(n)` records each register the lifted code touches; the
  entry loads and the exit stores only those. Storing an unchanged register
  is harmless, so no write analysis is needed.
- **Region check.** The interpreter follows the region's blocks with the
  same rule and budget (100 instructions), so loops are checked over a few
  iterations, and the check leaves the lookup cache empty instead of
  passing a budget of 0. A planted bug that sends every internal branch to
  the entry block is caught on the first case that loops.
- **Benchmark** (Node 22, best of 3; after 3.8 in brackets):

  | Workload | Translated | Speedup |
  |---|---:|---:|
  | sha256sum of 256 KB | 100.2M/s (104.2M/s) | 15.2x |
  | gzip -1 of 128 KB | 116.3M/s (97.3M/s) | 30.2x |
  | shell loop, 2,000 iterations | 48.8M/s (21.6M/s) | 14.1x |
  | shell start | 7.3M/s (7.7M/s) | 2.0x |

  The shell loop's loops now stay in WebAssembly. sha256 and gzip already
  ran in long blocks; their time is in the instructions themselves, mostly
  the full flag computation after every arithmetic instruction, which is
  4.2. The short shell session lifts 128 regions instead of 300 and takes
  as long as interpreted, as after 3.9.

### Review of the plan for 4.2 to 4.8 (2026-12-21)

(Superseded by the review after 4.2: its premise, that flags were the
largest cost per instruction, did not survive a profile.)

- **4.2 first.** With loops inside regions, every arithmetic instruction's
  flags (six of them, computed in full) are the largest cost per
  instruction on sha256 and gzip. Liveness within a region is a backward
  pass over each block; at a block's end the flags are live unless every
  next block overwrites them before reading, and at an exit they are
  always live. The region check covers it unchanged, since it compares
  flags at every exit.
- **4.3 before wider lifting.** Compile cost is what limits short
  sessions, and both batching and smaller modules (4.1 and 4.2 already
  shrink them) cut it; the page's interactive feel depends on it more than
  on peak speed.
- **4.4 to 4.7** each add forms that stop blocks today; the order follows
  how often each stops the shell's and the benchmarks' blocks, measured
  with `verify-run --translate` stop counts before each step.
- **Nothing in 4.1 to 4.8 needs threads or a second worker**, so the
  engine stays one worker until milestone 6.

### Notes from steps 3.8 to 3.10 (2026-12-21)

- **Chaining.** Each address space has a function table, and a lookup cache
  of 32,768 entries (`rip`, slot + 1) in its runtime area. A region that
  exits normally within its budget and finds the next `rip` in the cache
  tail-calls it; otherwise it returns to the JavaScript loop, which
  translates or looks up the next region and fills the cache. The cache is
  only a hint: a new `Regions`, a tenant moving into a slot and a dropped
  region clear entries. The region check passes a budget of 0, so it still
  runs one region at a time. The shell loop went from 16 to about 22
  million instructions a second; the JavaScript loop was cheaper than
  expected after 3.7, and the remaining cost is the code inside the blocks
  (every block loads and stores all 16 registers), which is milestone 4.
- **Translation was slower in the page.** With translation on, the
  browser shell check ran a scripted session (about 1.2 million
  instructions) in 440 to 500 ms of engine time against 370 to 410
  interpreted. Profiles in Node and Chromium put the cost in three places:
  - Counting block starts in two `Map`s, about 70 ms. Counts and regions
    now live on the block's first decoded instruction, which the
    interpreter looks up anyway: about 12 ms.
  - Lifting, 70 µs a block warm and more cold: the encoder went through
    `BigInt` for every LEB128 number, a stopped block threw an `Error`
    with a stack trace, the cache key was built from hex strings, and each
    block rebuilt the same imports and types. With a 32-bit fast path, a
    stackless sentinel, a byte-string key and one shared module template,
    lifting takes 27 µs a block warm (2.5x faster).
  - Compiling and instantiating: 0.1 to 0.2 ms per region including the
    first call, which is worth a few hundred interpreted instructions. At
    50 runs most of the session's 740 regions never repaid it. At 100 runs
    there are 300, the session takes as long as interpreted, and the
    benchmarks lose nothing (sha256 12.3x, gzip 16.0x, shell loop 4.4x on
    a cold module cache); at 200 they lose 5 to 10 percent. The threshold
    is now 100.
  - The page's speed figure is the rate over the last busy stretch, which
    after a new command is mostly lifting; compare total engine time.
- **Benchmark** (Node 22, best of 3, so mostly a warm module cache; 3.7 in
  brackets). The interpreted figures vary by 20 percent between runs on
  this machine; the translated ones are steadier.

  | Workload | Interpreted | Translated | Speedup | Translated share |
  |---|---:|---:|---:|---:|
  | sha256sum of 256 KB | 6.8M/s | 104.2M/s | 15.3x (15.2x) | 100% |
  | gzip -1 of 128 KB | 4.0M/s | 97.3M/s | 24.5x (14.8x) | 100% |
  | shell loop, 2,000 iterations | 3.5M/s | 21.6M/s | 6.2x (4.1x) | 98% |
  | shell start | 3.7M/s | 7.7M/s | 2.1x (2.6x) | 84% |

  In Chromium the bulk cases take 7.6 s translated and 9.2 s interpreted
  (translated was the slower before these changes).
- **CDN.** jsDelivr serves the repository at
  `https://cdn.jsdelivr.net/gh/park-brian/weblinux@<ref>/`, with CORS, and
  the modules' relative imports resolve there. A worker cannot be started
  straight from another origin, so `embed.js` starts a `blob:` module that
  imports the worker. The image is not in the repository; it comes from the
  Pages site. cdnjs only takes libraries through a pull request to
  `cdnjs/packages`, and asks for an open source license, tagged releases or
  an npm package, and some popularity. The repository is now MIT licensed.
  Neither CDN can be reached from the development container, so the check
  uses a second local origin.

### Review of the milestone 4 plan (2026-12-21)

- **Where the time goes now.** On the benchmarks translated code runs at
  18 to 80 million instructions a second; per block, the 16 register loads
  and stores and the full flag computation dominate, not the calls between
  blocks. In short sessions, per-region compile cost dominates. Milestone 4
  attacks both: bigger regions with less code per instruction, and fewer,
  cheaper compiles.
- **Order.** Multi-block regions first, because flag liveness, register
  allocation across blocks and loops all need a region bigger than a block.
  Wider lifting (string instructions, SSE floating point, x87) comes after,
  since each form is cheaper to add once the region shape is settled, and
  the region check covers each.
- **Compile cost.** Batching several regions in one module, and compiling
  asynchronously (`WebAssembly.compile`) while the interpreter carries on,
  both cut the cost per region; the first is simpler and helps Node too.
  A translator worker stays deferred.
- **Pull request 10** takes 3.8, 3.9 and 3.10; 4.1 is next.
- **Pull request 11** takes 4.1; 4.2 is next.
- **Pull request 12** takes 4.2 (string instructions); 4.3 is next.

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

Milestones 4 to 7 are split into steps below, each when the one before
it was done.

| Step | What | Check | Status |
| --- | --- | --- | --- |
| 4.1 Multi-block regions | A region is its entry block and the blocks reachable from it by direct branches that have already run, up to 16 blocks and 512 instructions. The blocks run in a loop that dispatches on a block number; after each block the region goes on to one of its blocks while the budget allows, else exits. Registers stay in locals across blocks, and only the registers the region uses are loaded and stored. The region check follows the same blocks in the interpreter, with a budget of 100 instructions | Region check and bulk cases clean, and a planted dispatch bug caught; the shell loop and gzip at least 1.5x faster than after 3.8 | done (shell loop 2.3x, gzip 1.2x: see the notes) |
| 4.2 String instructions | `movs` and `stos`, once or with `rep`, as one `memory.copy` or `memory.fill` (a loop of stores for `stos` wider than a byte), after checking that both ranges are in the address space, the destination's pages have no code marks, and a copy does not overlap its source from above; otherwise, or with DF set, the interpreter runs it. `cmps`, `scas` and `lods` stay interpreted | Lifting test covers them from random states, including overlapping copies; bulk cases and region check clean | done |
| 4.3 Where the time goes | `tools/bench.js` reports where each workload's translated run spends its time (translated code, interpreter, translation, kernel, memory, garbage collection, other), from a CPU profile. Then the largest shares it showed, the interpreter and translation in every new process: a lifted region is kept with its blocks' bytes, and a later process running the same bytes at the same address instantiates it at its entry's first run, without counting or lifting | The split in the benchmark output, in CI; a test of reuse across address spaces; bulk cases and region check clean | done |
| 4.4 Garbage and guest memory | The next largest shares after 4.3 (10 to 24 percent each), by allocation and CPU profiles per function: decoded instructions shared by every address space (checked against the bytes at each first fetch), with block counts kept per address space; interpreted `rep movs` and `rep stos` a page at a time; the scan for pages in use (release, fork, swaps) in WebAssembly | Each workload's gc and memory shares down by half; bulk cases and region check clean | done (see the notes) |
| 4.5 Indirect jumps and returns | A region takes in the block after each of its calls that has run, and a `ret` or an indirect `jmp`/`call` goes on to whichever of the region's blocks its target is (the return-address shortcut). Inline caches across regions were measured first and left out: a chained exit is already cheap (see the notes) | Shell start and the shell loop benchmarks recorded; region check clean; a planted dispatch bug caught | done |
| 4.6 Flag liveness | Retry lazy flags (the last flag writer's operands kept in locals, flags computed only where read, `jcc`/`setcc`/`cmov` fused with the comparison), now that translated code is the largest share of every long workload | The flag reader test and region check clean; sha256, gzip and the shell loop faster, or dropped again | done (sha256 11 percent less CPU time, gzip 4; the shell loop unchanged) |
| 4.7 SSE floating point | Scalar `float`/`double` arithmetic (add, sub, mul, div, sqrt, min, max), `ucomis`/`comis`, and conversions to and from integers, with the x86 NaN rules; an MXCSR other than the default (round to nearest, no flush to zero, no denormals as zero) falls back. Packed forms wait for a workload that needs them | Lifting test with NaN, infinity, denormal and conversion-edge inputs and non-default MXCSR; vectors clean | done |
| 4.8 x87 helpers | x87 instructions call into exact 80-bit helpers instead of stopping the block | Every x87 form matches the interpreter from random states in the lifting test; the region check clean over the bulk cases with every block lifted at its second run, in CI | done |
| 4.9 Benchmarks in CI | A failing check when a long workload's speedup in one cold run falls below a floor, about a third of what CI runners reach (sha256 and gzip 10x, the shell loop 5x); `--json` keeps a run's numbers | Runs in CI; fails with translation off | done (before 4.8) |

Milestone 5, split after milestone 4's fast translator steps:

| Step | What | Check | Status |
| --- | --- | --- | --- |
| 5.1 Warm process slots | The pool keeps a few empty shared memories instead of dropping them, and a released slot keeps its regions: the next address space there running the same program takes each one over at its entry's first run, once its bytes are checked, without instantiating. `exec` asks for a slot that last ran the same file. A spawn workload (a shell loop running `busybox true`) joins the benchmark | Spawn benchmark with a floor, in CI; tests of the pool's choice and of the takeover; region check clean with the pool | done |
| 5.2 Counts across processes | A block's runs are also counted on its decoding, which every address space with the same bytes shares; at the threshold it is lifted, so later processes take it at their first run. Code that runs a few times in each of many processes is translated once | Spawn and shell start faster; region check clean | done (spawn about 30 percent less CPU time) |
| 5.3 Spawn costs | The next largest shares of the spawn profile, by function: `exec` copying the whole file in, the scans for pages in use at fork and release, the interpreter's first fetch of each instruction in a process | Spawn within 5 times native (the spec's target), or what stands in the way measured | done (4.4 times, warm) |
| 5.4 Image format | `manifest`, `blobs` and `packs` as in the spec, read lazily over HTTP by a filesystem in the kernel (a system call waits for contents still on their way); the browser shell starts from it instead of the tar archive | Browser shell from an image in CI, also from the assembled site and another origin; first prompt no slower; download size recorded | done |
| 5.5 Image builder | `tools/build-image.js --from` an OCI layout or archive, or `docker save` output, without Docker, flattening the layers (whiteouts, hard links, the container configuration's command, environment and working directory) | An Alpine image built in CI runs its BusyBox | done |
| 5.6 Translation cache | Lifted regions kept in origin-private storage, keyed by translator version and their bytes, written when idle, so a reload starts warm | A reload's shell start lifts nothing anew, in the browser check | done |
| 5.7 Translations with the image | `tools/build-translations.js` starts the image's shell as the page does, types commands into it, and writes the regions lifted to `translations/<version>.gz` in the image; the page preloads them once its shell is at its prompt, as it does the translation cache's. Static discovery is left for later (notes) | The browser check on the assembled site loads them and lifts few itself; the first prompt no slower; a first run of the trained commands' kind faster | done |

Milestone 6, split after a survey of real programs (notes below):

| Step | What | Check | Status |
| --- | --- | --- | --- |
| 6.1 Distribution cases | `test/distro.json`: Python (start-up, json, zlib, decimal, float formatting, threads, sqlite, files, subprocess, fork, sockets, selectors, asyncio, multiprocessing, shared mmap, signals), git (init, commit, branch, merge, gc, fsck), perl, coreutils, tar and gzip, from the host distribution, against native. Cases that need a later step are marked `xfail` with it, so CI fails when one starts passing too. `close_range`, `creat` and `mincore` | Runs in CI, translated, with the pool | done |
| 6.2 /proc | A process filesystem generated by the kernel: `/proc/self` and `/proc/<pid>` (`stat`, `status`, `cmdline`, `maps`, `fd/`, `task/`, `exe`, `cwd`), `/proc/meminfo`, `/proc/cpuinfo`, `/proc/stat`, `/proc/uptime`; the host's `/proc` is no longer visible | Python's fork no longer warns of threads; `ps` and `top -bn1` in BusyBox; cases for each file | done |
| 6.3 Readiness | `epoll` (`epoll_create1`, `epoll_ctl`, `epoll_wait`, `epoll_pwait`), `eventfd2`, `timerfd_*`, `signalfd4`, on the wait queues `poll` uses | asyncio and selectors cases pass; a C test of level and edge triggering, oneshot, timerfd expiry counts | done |
| 6.4 Local sockets | `socketpair` and `AF_UNIX` stream and datagram sockets, bound in the filesystem or the abstract namespace: `socket`, `bind`, `listen`, `accept4`, `connect`, `send`/`recv` families with `SCM_RIGHTS`, `shutdown`, `getsockname`, `getpeername`, socket options as needed | socketpair, asyncio subprocess and multiprocessing cases; a C test passing a descriptor | done |
| 6.5 Shared memory across processes | `MAP_SHARED` anonymous and file mappings (and so `/dev/shm`, `memfd_create`) seen by every process that maps them: as only one task runs at a time, shared pages are copied out of the memory of the process that last ran and into the next one's when the scheduler switches between them, and written to the file at `msync` and `munmap` | The shared mmap case; a C test of a counter shared by a parent and two children | done |
| 6.6 Distribution images in CI | Alpine and Debian images with Python and git (`docker build` in CI, `docker save`, `build-image.js --from`), running the distribution cases from the image through the asynchronous loop | Those cases pass from both images in CI | done |
| 6.7 x86-64-v2 | SSE3, SSSE3, SSE4.1, SSE4.2 and POPCNT in the interpreter (then the lifter for the hot ones), advertised by CPUID; AVX stays unadvertised, and CPUID and XGETBV agree on it. Programs built for newer distribution baselines run | Lockstep vectors for every new form; BusyBox 1.37 (the page crash) runs | done |
| 6.8 Go and Java | What their runtimes need: reservations (large inaccessible mappings that do not grow the memory), `sigaltstack`, `tgkill`, `sched_*`, `madvise` forms, and whatever else the survey finds | A Go program with goroutines and a channel; `java -version` and a Java hello world start and finish | done |
| 6.9 Checked code | The checked variant: translated loads and stores check page permissions (with check elimination where a block proves an access safe), and stores to writable code pages are checked, so JIT compilers and programs that rely on SIGSEGV work translated | Region check clean with permission faults; a JIT test program and a guard-page test translated | done |
| 6.10 Toolchains | Language runtimes and compilers from the host run against native: Node, Bun, PHP, Ruby, Rust, gcc, g++, clang, rustc, `go build`, javac, cmake | `test/runtimes.json` and `test/compilers.json` in CI | done (see the notes) |

Milestone 7, split after milestone 6 (review below):

| Step | What | Check | Status |
| --- | --- | --- | --- |
| 7.1 Loopback sockets | `AF_INET` and `AF_INET6` stream and datagram sockets inside the kernel, on the socket of 6.4: ports with ephemeral ones, `127.0.0.0/8`, `::1` and the wildcard addresses, an IPv6 wildcard listener taking IPv4 connections unless `IPV6_V6ONLY`, `sockaddr_in` and `sockaddr_in6` in every call, a non-blocking connect that reports `EINPROGRESS`, and the TCP and IP socket options programs set. A connection anywhere else fails with `ENETUNREACH` until 7.3 | A C test (TCP and UDP over IPv4 and IPv6, dual stack, refused connections, names); Python's `http.server` with `urllib`, and an asyncio TCP echo, from the host and both images | done |
| 7.2 Name resolution | The kernel answers DNS queries sent to the resolver address it puts in the guest's `/etc/resolv.conf` (UDP and TCP), from a `resolve(name, type)` the embedder gives: DNS over HTTPS in the page, the host's resolver in Node | `getent hosts`, Python's `getaddrinfo` and BusyBox `nslookup` against a resolver stub in tests, and against the real one in CI | done |
| 7.3 Relay | A connection to any other address goes through a `connect(host, port)` the embedder gives, as a byte stream: a WebSocket to the relay in the page (the development server has one, with an allow list), a TCP socket in Node. Connecting blocks in the asynchronous loop | `curl` and `git clone` over HTTPS from the images in CI through the development server's relay; the browser check fetches a page through it | done |
| 7.4 Persistent overlay | What the session changed in an image's files (contents, new and removed entries, renames, metadata) is kept in origin-private storage, written while the shell waits, and put back over the image after a reload; `?reset=1` forgets it | The browser check writes, moves, removes and changes files, reloads, and sees the changes; a reset clears them | done |
| 7.5 Package installation | What `apk add` and `apt-get install` need on top of 7.1 to 7.4, found by running them | `apk add` of a small package in the browser check through the relay, and in the Alpine image in CI; then the milestone's check (spec) | done |
| 7.6 Distribution images in the page | The Pages workflow builds the Alpine and Debian images beside BusyBox's, and the page offers them; package installation there needs a relay, which `?relay=` points at, such as the development server's on the visitor's machine | The browser check boots each image from the assembled site; CI installs a package in Alpine's through the relay | done |

### Notes from step 6.10 (2026-12-22)

What stood in the way, found by running about 40 commands against native:

- lld links executables that are not position independent (Node's, Bun's) at
  2 MB, 64 KB below the runtime area's end, so loading one overwrote part
  of the permission table. The runtime area now ends at 2 MB.
- An executable too large for its slot was written past the slot's end, over
  another process's memory, before it failed. It is now checked first, and
  loaded in a memory of its own; with no memory left, `exec` and a process
  that outgrows its slot share the least crowded one.
- V8 aborts, and the tab with it, at about 32,000 compiled modules, as each
  takes two of the 65,530 memory mappings Linux gives a process. rustc,
  g++, javac and tsc all got there. Past 16,384 every module is dropped and hot code
  is translated again. Several regions to a module would raise the limit
  and is the next step if the retranslation shows in a profile.
- Missing: `mov` with an absolute address (V8's generated code), `rcpps`
  and `rsqrtps` (Java's logarithm), `fallocate` (the Go linker).
- Compilers are slow, as they are nearly all warm-up: about 10 million
  instructions a second. A small C file takes about half a minute, Rust 2.5
  minutes and C++ 5 (measured with other work on the machine). javac and
  tsc take 6 to 7 with a simpler JIT (`-J-XX:TieredStopAtLevel=1`, `node
  --jitless`). With its own, javac takes 13 and tsc did not finish in 10:
  code generated and thrown away in the guest is translated anew each time.
- Node's `fetch`, and `import` of `node:http`, need
  `NODE_OPTIONS=--disable-wasm-trap-handler`: V8 otherwise reserves about
  10 GB for each WebAssembly memory, and a guest has 4 GB. Node fails the
  same way natively under `ulimit -v`. It is not a default because older
  versions refuse to start with an option they do not know.

## Milestone 8: large programs

Milestones 4 and 5 left the Python benchmark (spec) for real distributions,
and milestone 7 made installing packages work, slowly. Both are large
programs whose run is mostly warm-up: Python's `fib(28)` from the host,
run translated in Node, takes 9.1 s against 0.043 s natively, 587 million
instructions of which 99.2 percent run translated. Its CPU profile:

| Share | Where |
| --- | --- |
| 25 percent | The interpreter: 4.6 million instructions, nearly all of them the first 100 runs of each of about 10,000 blocks before they are lifted |
| 22 percent | Translation: lifting and encoding (17), V8 compiling the modules (5) |
| 29 percent | Translated code (21) and entering it from JavaScript (8) |
| 9 percent | The kernel |

2,866 regions, 13.7 MB of WebAssembly (85 bytes an instruction); most hit
16 blocks, and the 10,366 different blocks were lifted 34,273 times. A
lower threshold costs more lifting than it saves interpreting (100, 30, 10
and 3 runs: 9.1, 9.3, 9.4 and 12.8 s), so lifting has to get cheaper first.

| Step | What | Check | Status |
| --- | --- | --- | --- |
| 8.1 Cheaper lifting | Each block lifted once: a block's code does not depend on its region, so it is kept by address and taken again where fetching gives the same decoded instructions (the decoder's objects, kept by address and bytes). Modules are encoded as lists of byte arrays put together once, and a region takes its blocks' code without copying it | The same bytes for every region of the Python run; tests, bulk cases and region check clean; the Python run faster | done (9.1 s to 7.6 s) |
| 8.2 Threshold and Python benchmark | The lift threshold measured again with 8.1, and the spec's Python benchmark (`fib(30)`, against native) in `tools/bench.js` from the host's Python, with its time split | The benchmark in CI's output; the threshold kept or changed by the numbers | done (threshold kept; see the notes) |
| 8.3 Prebuilt translations for distributions | `build-translations.js` runs `test/images/<image>.commands` (the shell's tools, Python, git, perl and the package manager without a network) in the Alpine and Debian page images, so the page starts them warm (5.7) | CI builds them from each image and the browser check there preloads them; their size recorded | dropped (see the notes) |
| 8.4 Smaller translated code | Find what the 85 bytes of WebAssembly an instruction are (per instruction kind, from the Python run's regions: address computation, flag updates, memory checks, the dispatch after each block) and shrink the largest, such as shared helpers in place of repeated sequences | Bytes an instruction and the Python run's time recorded before and after; region check and bulk cases clean | done (85 to 66 bytes; see the notes) |
| 8.5 Translations by program | An image's translations split by the file each region's code is in, with an index by real path (`translations/<version>/index.json`); the kernel reports each file mapped to be run (`onExecutable`: programs, interpreters, libraries) and the page fetches that file's translations then, from the prompt on. Then 8.3's commands for Alpine and Debian | The browser check runs Python in each distribution image and sees its translations arrive; the download for a visit that runs only the shell recorded | done (see the notes) |
| 8.6 apt-get update | `tools/profile-run.js`: one program's run, from the host or an image, split as the benchmark splits it, with the hottest functions and the instructions the interpreter runs most, by form and by file and offset. Then what it showed for `apt-get update` in CI: the packed shifts, `pmuludq`, the half-register moves, and addresses with an address-size prefix, translated | The install case in CI (`apt-get update` and `install jq` from the Debian image) faster; lifting tests with planted bugs | done (6 min 50 s to 1 min 34 s; see the notes) |
| 8.7 Entry at any block | A region is entered at any of its blocks, not only the one it was lifted from: the block's number is a parameter of the region's function and is kept in the lookup cache beside the table slot. A block that a region here already has is neither counted nor lifted again | gcc, rustc and Python before and after; region check, bulk cases and runtimes clean | done (a third of the time off rustc; see the notes) |
| 8.8 String compares | `pcmpistri` of bytes translated, but for ranges: glibc's `strcspn`, `strspn`, `strcmp` and `strstr` run it, and each left translated code for the interpreter. The work is one WebAssembly function that every region imports. `xchg r8, rax` too | The shell loop faster; every control byte against the interpreter, with planted bugs | done (the shell loop twice as fast; see the notes) |
| 8.9 Compilers in the page | Node, npm, Java, PHP, Go, gcc and rustc run in Chromium from Alpine, Debian and Ubuntu images. Guest memories kept near what is used: slots of 64 MB, not 256, and growth by at most 64 MB more than needed | Each in Chromium before and after; the benchmarks no slower; CI installs PHP with `apk` in the page and runs it | done (rustc from no result in 10 minutes to 62 s; see the notes) |
| 8.10 Go builds in the page | A process with threads gives its memory back (each thread counted as another user of it, so it never was); a decoded instruction half the size, with one shape for all; memories kept for the program that ran in each; reserved addresses not scanned; unused code removed | `go run` finishes in Chromium; a test that every memory comes back; the check modes and runtimes clean; gcc no slower | done (10 min 22 s for a first `go run`, then 8 s; see the notes) |
| 8.11 The kernel in parts | `kernel.js` was 2,600 lines. The system calls move, unchanged, to `calls/` by kind (processes, files, events, sockets, memory, information), each a class whose methods are Kernel's; Linux's numbers and byte layouts to `abi.js`. The processes, scheduler, signals and dispatch stay | All checks clean and the benchmarks no slower; no undefined or unused name by `eslint` | done |
| 8.12 A Go image | `test/images/go.Dockerfile`: Go 1.25 on Alpine with the standard library compiled in its own tree, and translations of a first `go run`. The page offers it beside Alpine and Debian | CI runs `go run` from it in Chromium and sees its translations arrive | done (a first `go run` from over 10 minutes to 22 s; see the notes) |
| 8.13 A Node image | `test/images/node.Dockerfile`: Node 22 and npm on Alpine, with translations of `node`, `fetch` and npm commands; and what it showed broken: npm crashed, and `fetch` failed | CI fetches from a server in Node in Chromium; a test of how a new process's strings are laid out | done (see the notes) |
| 8.14 Faster npm | What an npm command's time goes to once translated: instructions left to the interpreter (`cmpxchg`, `xadd`, `ret imm16`, `cld`, `shufps`), blocks found by comparing, and a module for every region. Saved translations share modules | npm commands a third faster in Chromium; every case the same, with the region check | done (see the notes) |
| 8.15 Regions past 16,000 | Regions translated in the page move into shared modules, a thousand at a time, so a visit no longer drops every translation at 16,384 modules, V8's limit being near | A test of a thousand regions lifted one by one; `npm ls` over and over in Chromium without saved translations | done (see the notes) |
| 8.16 Out of stack | The live page stopped with `Maximum call stack size exceeded` where one region hands over to the next, in a module of 11 saved regions. The hand-over is a module of its own again, as before 8.14, and running out of stack there ends the time slice instead of the shell | A test of a chain that runs out of stack; not reproduced in Chromium 159 on x86-64 | done (see the notes) |
| 8.17 Smaller images | Blobs and packs are gzipped, each chunk on its own, and unpacked by the page as they are read. The site was 735 MB of the 1 GB GitHub Pages allows | An image is read back as written, and one cut short is an I/O error; the browser check on every image | done (see the notes) |
| 8.18 A C and C++ image | `test/images/gcc.Dockerfile`: gcc, g++ and make on Alpine, with translations of the compilers, assembler and linker | CI builds and runs a C program with gcc and a C++ one with make in Chromium | done (see the notes) |
| 8.19 Rust, Java and PHP images | `test/images/rust.Dockerfile`, `java.Dockerfile` and `php.Dockerfile`, each with translations of its language's programs | CI builds and runs a program in each in Chromium | done (see the notes) |
| 8.20 More saved translations | An image's translations take in code that ran 10 times while they were made, not 100. A compiler's cold code was left to the interpreter: 40% of a second `rustc` | The same commands in Chromium with both, taking turns; every image's browser check | done (see the notes) |
| 8.21 System calls against Linux | The corner cases of files, paths, locks and limits compared with Linux, and what differed fixed; the page's random numbers from the browser | `test/programs/files.c` and a shell test | done (see the notes) |
| 8.22 Node on the browser's engine | `node` in the guest is a JavaScript engine translated to WebAssembly inside a JavaScript engine. A hosted process (`src/node/`) leaves the inner one out: a worker runs node's own library, taken from the image's binary, over bindings that make system calls to this kernel. Programs that need what is missing start again with the guest's node | `tools/browser-node.js`: programs in the page against the machine's node; npm and popular packages by hand | done (npm commands 23 to 37 times faster; see the notes) |
| 8.23 Pipes and sockets against Linux | Socket, process, signal and event calls compared with Linux; writes finish, timeouts and `MSG_WAITALL` work | `test/programs/transfers.c` | done (see the notes) |
| 8.24 Pseudo-terminals | `/dev/ptmx` and `/dev/pts`, for `tmux`, `script` and `expect` | `test/programs/pty.c` | done (see the notes) |
| 8.25 Programs at work | The development machine's programs, and 21 scripts of real work, compared with native | `test/programs/locks.c` and a shell case | done (see the notes) |

### Notes from step 8.2 (2026-12-21)

- `fib(30)` is 1.47 billion guest instructions. In one cold run it takes
  9.4 s here against 0.10 s natively (59 times, with start-up in both);
  run again in the same process, with the pool's warm slots and the regions
  lifted before, 5.4 s and then 4.4 s.
- Its time: translated code 47 percent, translation 16, the interpreter 13,
  other 18 (the run loop and host files, not split further yet).
- The threshold, again with 8.1 and `fib(30)`: 200, 100, 50 and 25 runs
  gave 9.4, 10.6, 9.5 and 9.9 s, inside this machine's noise. It stays at
  100.
- The spec's target (4 times native plus 0.3 s) is revised there: the
  translated code alone is about 45 times native.

### Notes from step 8.3 (2026-12-21)

Tried and dropped. Built in CI from each image with its own commands (the
BusyBox set, Python start-up, json and re, `fib(20)`, imports of urllib,
sqlite3, asyncio and ssl, a git commit, perl, and the package manager
without a network):

| Image | Regions | Download | Unpacked |
| --- | ---: | ---: | ---: |
| BusyBox (default commands, for comparison) | 1,906 | 0.96 MB | 9.2 MB |
| Alpine | 15,449 | 8.4 MB | 75.6 MB |
| Debian | 19,188 | 10.3 MB | 89.2 MB |

The page preloads an image's whole file when it opens, so this would add
8 to 10 MB to every visit's download and about 80 MB to its memory, for
commands most visits never run; the shell's own start used about a fifth
of them. Two changes would make it worth doing again, and the first is the
next step:

- Smaller code: 85 bytes of WebAssembly an instruction (8.1's numbers) is
  what makes these files, the compile time and the warm slots' memory
  large.
- Translations fetched by program (with the file they were lifted from, on
  its first `exec`) instead of all at once.

### Notes from step 8.4 (2026-12-21)

- Each lifted instruction's bytes by opcode, over the Python run's 46,792
  different instructions: 59 bytes an instruction in blocks, and the
  region's own code (entry, dispatch, exit) a quarter of every module. A
  `mov` load was 102 bytes, a store 48, a `pop` 109: nearly all of it the
  memory check, inline at every access that its block had not proven
  already, with two exits of 20 bytes each (a 64-bit `rip` and the status).
- The check is now one function in each module, `check(addr, span, size,
  access)`, which returns 0, FAULT or FALLBACK, and each access calls it and
  exits with what it returns. Block code went from 59 to 39 bytes an
  instruction, and the whole region from 85 to 66 (Python `fib(28)`: 13.7
  to 10.6 MB). Run time is unchanged within this machine's noise (an
  alternating comparison with main, three runs each, cold and warm); V8's
  optimizing tier inlines a function this small.
- What is left is the region's own code, now a third of its bytes: the
  dispatch compares the next `rip` with each target as a 64-bit constant,
  and a block ending in a return or an indirect jump with all 16 of the
  region's blocks. That is the next thing to shrink, with the exits.
- Measured, then left alone (2026-12-22): of the Python run's 9.5 MB of
  function bodies, the dispatch after blocks is 2.0 MB (41 bytes after a
  block that ends in a direct branch, 220 after one that ends in a return
  or an indirect jump), the exit 0.64 MB and the entry 0.31 MB. Skipping
  the compare for a direct branch's last target saved 1.5 percent; one
  shared search for indirect branches, as selects at the top of the loop,
  3 percent more, but it runs all 16 compares where the chain stops at the
  first match. Neither changed the run time measurably, so neither was
  kept. Code is now mostly the blocks' own (39 bytes an instruction).

### Notes from step 8.5 (2026-12-22)

From CI, the translations each image's commands made, by file (the
largest):

| Image | All | Python | A visit that runs only the shell |
| --- | ---: | ---: | ---: |
| Alpine | 7.4 MB in 13 files | `libpython3.12.so`: 5.2 MB | `busybox` and musl's loader: 1.6 MB |
| Debian | 8.9 MB in 35 files | `python3.11`: 4.5 MB | `bash`, glibc, its loader and the tools the shell's start runs: about 2.7 MB |

- The browser check now runs `python3` in each image, and its first run
  fetches Python's translations (10,682 regions in Alpine, 10,241 in
  Debian); with 8.3's single file, the shell's start alone took them all.
- Alpine's first prompt came after 421 ms, against 734 ms with 8.3's file;
  the page fetches nothing for a program before the prompt, and the shell's
  own files right after it.
- A file's translations come after its first run has started, so the first
  run of a short program still interprets; a later one, or a long one,
  runs them.

### Notes from step 8.6 (2026-12-22)

`apt-get update -q; apt-get install jq` from the Debian image in CI,
13.6 billion instructions, profiled by `tools/profile-run.js`:

| | Before | Packed shifts, `pmuludq`, half moves | Address-size prefix |
| --- | ---: | ---: | ---: |
| Time (profiled) | 428 s | 143 s | 114 s |
| Entries into translated code from JavaScript | 161.6M | 64.6M | 1.9M |
| Share of time in the interpreter | 61% | 38% | 15% (most of it the profiler's own counting) |

- 98.5 percent of its instructions ran translated from the start, yet the
  interpreter took 61 percent of the time: translated code left for it
  about every 83 instructions, for one instruction, and each round trip
  copies the registers out and back (`writeRegisters`, `readRegisters`:
  22 percent). The count of instructions translated hides this; the count
  of entries shows it.
- The instructions: packed shifts by an immediate or a register (`psrld`,
  `pslld` and the rest, in glibc and libgcrypt), `pmuludq` (apt's hash
  table), `movhps`/`movlps`, and a `lea` with an address-size prefix once
  every 35 instructions of libgcrypt's SHA-256 (gpgv), found with the new
  list by file and offset. Rebuilding apt's cache from the host's lists
  (`apt-cache gencaches`) reproduces the first ones without a network.
- CI's install case went from 6 min 50 s to 1 min 34 s.

### Notes from step 8.7 (2026-12-22)

Compilers showed the cost: a small `gcc -O1` ran 0.19 billion instructions
and spent 33 percent of its time in the interpreter and 24 in translation,
and `rustc` compiled 48,776 regions, past the limit of 16,384 modules
twice. No instruction stood out in what the interpreter ran: it was the
first 100 runs of each block, many of them blocks that a compiled region
already had, which then got a region of their own.

| Run | Regions before | after | Time before | after |
| --- | --- | --- | --- | --- |
| `gcc -O1` of `float.c` | 8,791 | 4,109 | 21.3 s | 17.5 s |
| `rustc` of `threads.rs` | 48,776 | 11,811 | 134 s | 91 s |
| Python `fib(29)` | 2,920 | 1,304 | 11.2 s | 8.6 s |
| Python, JSON and regular expressions | 4,615 | 1,925 | 13.8 s | 10.3 s |
| Shell loop, 20,000 iterations | 405 | 161 | 6.9 s | 6.7 s |

- The medians of three runs for `gcc`, `fib` and the loop, one run each for
  the others.
- A block entered in the middle of a region has fewer of the blocks after
  it there than in a region of its own, so hot code could have become
  slower. None of these did.
- The lift threshold stays at 100: at 50, 30 and 15 runs `gcc` takes 19.9,
  21.4 and 22.9 s against 19.4 s, three programs at once.
- What is left for `gcc`: 37 percent in the interpreter, 20 in translation
  and 18 in translated code. A block's first runs and the entries from
  JavaScript (427,000) are the next things to make cheaper.

### Notes from step 8.8 (2026-12-22)

- The shell loop entered translated code 732,000 times in 20,000
  iterations, 36 each: `pcmpistri` ended 33 of them and `xchg r8, rax` 3.
  Without them it enters 12,500 times, and takes 3.0 s where it took 6.7 s.
- `gcc` and `rustc` run no instruction often that is not translated: what
  the interpreter runs there (15.8 and 49.5 million instructions) is the
  first runs of each block. The next step for them is a faster
  interpreter, or fewer runs before a block is translated once lifting is
  cheaper.

### Notes from step 8.9 (2026-12-22)

In the page, `rustc` had run a third of its instructions after 10 minutes.
The worker's profile showed 62 percent garbage collection, against 7 in
Node, with Chromium giving `external memory pressure` as the reason. It
counts a WebAssembly memory at its whole size, and the page's added up to
11 GB, nearly all untouched: slots of 256 MB put a second or third process
high in its memory, and each growth doubled it. With both changed the sum
is 2.8 GB, and `rustc` causes 12 full collections in its first 40 seconds
where it caused 312.

| In Chromium | Before | After |
| --- | --- | --- |
| `rustc` of `threads.rs` | over 600 s | 62 s |
| `gcc -O1` of `float.c` | 59 s (another run beside it) | 14 s, then 8 s |
| `node -e` | 12.8 s | 6.6 s |
| `npm --version` | 37.6 s | 21 s |

- Before, `java` ran a class in 40 s or less and `php -r` in 4 to 7 s. `go
  version` and `gofmt` took 2 s; `go run` was stopped at 23 minutes with
  10.7 billion instructions run, as Go's image has no compiled standard
  library and builds it first.
- In Node nothing changed: 50 processes start in as long as before.
- The images were Docker's own for Node (Debian), Java, PHP and Go
  (Alpine), and Ubuntu's gcc with rustup's rustc.
- Next: the decoded instructions, kept for good, reach 1.3 GB of heap in a
  `rustc` run in Node. Each holds its bytes in a typed array and some 40
  fields, and could be a fraction of that.

### Notes from step 8.10 (2026-12-22)

`go run` of a program that prints a number now finishes in Chromium: 10
min 22 s the first time, with other checks running beside it, as Go's
image has no compiled standard library and builds it first (24.5 billion
instructions with the second run; the same build takes 6.9 s of CPU time
natively). The second run takes 7.9 s. In Node both take 450 s.

- `clone` counted every thread as a user of its process's memory, and only
  processes gave theirs up. Every Go, Java, Node and `rustc` process left
  its memory behind: 47 of them after 2.5 billion instructions of a build.
- With memories coming back, each of Go's compiler runs can take over the
  regions of the last. They mostly could not: a spare memory went to
  whichever program asked next, a program that needs a memory of its own
  started in a slot and moved, and regions past 4,096 table slots were
  dropped. Now a spare waits for its program (4 are kept, not 8, as
  Chromium counts them whole), a program that once outgrew a slot starts in
  a memory of its own, and the limit is 16,384. Go reserves over a gigabyte
  of addresses below its heap, and each exit scanned them for pages to
  clear: 17 percent of the time. A mapping that was never accessible is now
  skipped.
- A decoded instruction took 596 bytes of heap and takes 291: its bytes
  are a string, not a typed array, and fields nothing read are gone. With
  every field set from the start, all have one shape, which also makes the
  interpreter faster.

| In Node | Before | After |
| --- | --- | --- |
| First 2.5 billion instructions of a Go build | 84 to 85 s | 69 to 74 s |
| Regions instantiated in it | 117,863 | 5,904 |
| `gcc -O1` of `float.c`, runs taking turns | 17.9 to 19.0 s | 15.9 to 16.1 s |


### Notes from step 8.12 (2026-12-22)

| First `go run` in Chromium | Time |
| --- | --- |
| Go's own image, with `println` (8.10) | 10 min 22 s |
| Standard library compiled, with `fmt` | 28 s |
| And translations from the image, a program that also uses `strings` | 22 s |

- The library is in the Go tree (`GODEBUG=installgoroot=all go install
  std`), not the build cache: Go deletes cache entries unused for five
  days, so a page deployed longer ago would lose them at the first build.
  The setting must also be in the environment of each build, or Go ignores
  the compiled packages; the image and `/etc/profile.d/go.sh` have it.
- The image is 274 MB in 836 files, of which a visit fetches those it
  reads. Translations add 3.5 MB. After an edit, the next run took 12 s
  without the translations.

### Notes from step 8.13 (2026-12-22)

| In Chromium, the Node image | Time |
| --- | --- |
| `node -e`, first and second | 5.2 s, 1.7 s |
| `npm --version` | 10.2 s |
| `npm init -y` | 27.7 s |
| `npm ls` in an empty package | 21 s |

- npm crashed: it renames its process, which writes over the arguments,
  and libuv takes them to lie in order from the first. They were in
  reverse. They now lie as on Linux, with the environment above them.
- `fetch` failed: Node parses HTTP in WebAssembly, and V8 reserves more
  addresses around each memory than a guest's 4 GB. The image sets
  `NODE_OPTIONS=--disable-wasm-trap-handler`; Node installed another way
  needs the same.
- An npm command runs over a billion instructions, most of them seldom run
  code. Node's compile cache, filled while the image is built, took a
  quarter off once linked to the directory name Node looks for in a guest,
  which differs (probably by the processor's features). Left out until the
  image's own commands can leave files in it.
- The browser check could reload before its files were written, if a write
  was under way when it began. It now waits until none follows.

### Notes from step 8.14 (2026-12-22)

| In Chromium, the Node image | Before | After |
| --- | --- | --- |
| `node -e`, first and second | 5.0 s, 1.6 s | 3.6 s, 1.2 s |
| `npm --version` | 9.3 s | 6.2 s |
| `npm init -y` | 26 s | 18 s |
| `npm ls` in an empty package | 21 s | 14.5 s |

- `npm ls` left translated code 1.8 million times, three quarters of them
  at five instructions the lifter did not know, `lock cmpxchg` first. With
  those lifted, 0.46 million.
- A region found each next block by comparing its number with every
  block's, 6 comparisons on average for blocks of 5 instructions. Blocks now
  follow each other by address and branch forward directly, a block that
  repeats is a loop of its own, and only other backward branches go through
  a jump table. A region stores back only the registers it changes.
- The most came from what no profile names. Going from one region to the
  next takes 23 ns among a few regions, but 550 ns among a thousand, each a
  module with its own instance and pages of code. In one module it is 125 ns.
  Preloaded regions are now compiled 512 to a module. `npm ls` in Node: 31 s
  with a module each, 19 s shared.
- Regions lifted in the page keep a module each. Compiling them again,
  together, once there were 64, 256 or 1,024 gained nothing: V8 starts over
  with its fast compiler.
- Records hold a function's body, not a module, so an image's translations
  are 5% smaller too.

### Notes from step 8.15 (2026-12-22)

- Without saved translations, `npm init` and two `npm ls` in one visit make
  about 16,000 regions. Every one was then dropped, and the third `npm ls`
  took over 80 s, or crashed with `SIGSEGV`, or never came back.
- 1,024 regions with a module each are now compiled again as one module and
  run from it wherever they run. `npm ls` again and again: 22 s falling to
  13 s, past 20,000 regions. Only at 65,536 regions is everything dropped.
- Of six visits to Chromium that dropped 16,000 modules at once, two crashed
  the command and four had not finished it after 80 to 110 s. Dropping 5,000
  at a time (18 times) was only slow, as was 16,000 in Node, and 18,000 with
  none dropped was fine. That points at V8 freeing so many modules together,
  but is not proved. Nothing frees more than about a thousand now.
- The Node compile cache of npm's own modules gives only 6% in Chromium, so it
  stays out of the image.

### Notes from step 8.16 (2026-12-22)

- The report: `RangeError` at the `return_call_indirect` of `chain()` in a
  module whose offsets are those of exactly 11 regions, with nothing but
  `enter()` below it. Tail calls should not use stack.
- Not reproduced in Chromium 159 on x86-64: rings of regions in one, two and
  three modules, 6 s each, with small stacks and with each of V8's compilers
  alone; the shell, `node` and npm with a stack of 120 KB.
- What step 8.14 changed there: `chain()` and the regions it calls were in
  one instance, where V8 inlines the usual targets of an indirect call. That
  is a guess at the cause. The hand-over is now where it was before.
- A region marks the record while it runs, so `enter()` knows whether an
  overflow came between two regions. Then the record is complete and the
  shell goes on; inside one it still stops with the error.

### Notes from step 8.17 (2026-12-22)

| Image, without its translations | Before | After |
| --- | --- | --- |
| Go | 284 MB | 84 MB |
| Node | 155 MB | 59 MB |

- The files are programs and libraries, a third their size gzipped. Level 9
  makes Node's 0.3% smaller in nearly three times the time, so the default is
  kept.
- Unpacking costs a first `node -e` at most 0.6 s with the server on the same
  machine (3.6 and 3.7 s before, 4.2 and 3.8 s after).
- Images get version 2; one built before is refused, and is built again.

### Notes from step 8.18 (2026-12-23)

| In Chromium, with gcc 15.2 | Time |
| --- | --- |
| `gcc` of a small program, first and second | 2.8 s, 1.7 s |
| `gcc -O2` of one with three headers | 1.9 s |

- Measured with the gcc of the Rust image on Alpine 3.25, as packages could
  not be fetched where this was written: 45 MB, without g++. CI builds the
  image itself, from Alpine 3.21, and is where g++ and make are run.
- What serves only link-time optimization, plugins and sanitizers is left
  out.

### Notes from step 8.19 (2026-12-23)

| Image, without its translations | Size |
| --- | --- |
| Rust: rustc, cargo and gcc to link | 224 MB |
| Java: java, javac, jar and jshell | 55 MB |
| PHP | 17 MB |

| In Chromium, a program that prints a number | First | Second |
| --- | --- | --- |
| `php a.php` | 1.2 s | 0.7 s |
| `rustc a.rs` | 9.5 s | 7.3 s |
| `cargo new` and `cargo run` | 12.1 s | |
| `javac A.java` | 15.4 s | 16.8 s |
| `java A` | 2.6 s | 2.1 s |
| `6 * 7` in `jshell` | 51.5 s | |

- Java compiles what runs often to code that is new to the page, which has
  to lift it. With only the quick compiler, `javac` took 26 and 31 s, and
  17 to 23 s with none. Compiling a twentieth as eagerly
  (`CompileThresholdScaling=20`) beats both, and a recursive `fib(30)` too:
  3.3 s, against 4.8 s and 4.4 s.
- The archive of classes ready to use holds those of `javac` and `jshell` as
  well; natively `javac` takes 0.18 s with it and 0.32 s without.
- The browser check counts prompts on the screen, and lost count once two
  programs had filled it; its window is taller.

### Notes from step 8.20 (2026-12-23)

| In Chromium, runs taking turns, twice each | At 100 | At 10 |
| --- | --- | --- |
| `rustc`, first, second, third | 10.7, 7.9, 6.2 s | 10.9, 6.8, 4.3 s |
| `gcc`, first, second, third | 2.8, 1.5, 1.5 s | 2.8, 1.1, 0.9 s |
| `javac`, first, second | 15.6, 17.0 s | 15.7, 15.6 s |
| `node -e`, first, second | 4.1, 1.3 s | 4.5, 1.2 s |
| `npm --version`, first, second | 7.5, 5.0 s | 7.2, 4.9 s |
| `php`, first, second, third | 1.4, 0.8, 0.6 s | 1.4, 0.9, 0.5 s |

- A first run gains nothing: V8 compiles each function as it is first
  called, which costs about as much as interpreting code that runs a few
  times. At 3 runs, `rustc` has 105,000 regions, more than are kept.
- Rust's translations grow from 11 to 28 MB, Node's from 11 to 18, Java's
  from 10 to 15, gcc's (C only) from 2 to 5.
- Left out: mapping files page by page and fetching only the chunks used.
  `rustc` touches 57 MB of the 296 MB of its library, but all over it: the
  8 MB chunks with a page in use are 84 of its 110 MB gzipped, and 1 MB
  chunks 75.
- Java's options for its heap, its counters and when it compiles made no
  difference beyond that between runs.

### Notes from step 8.21 (2026-12-23)

- A Python script of 95 calls, mostly errors, was run on Linux and here.
- `sendfile` into a full pipe lost data: it moved the input's position
  before the write, which could then block or take only part.
- The guest's random numbers were the same on every visit to the page, and
  so were keys made from them. They now come from the browser. Elsewhere
  runs stay repeatable: `Kernel`'s `random` option is off by default.
- `rmdir d/.` removed `d`; `a/..` went to `a`'s parent even when `a` is a
  link; a trailing slash was ignored on files; a file could not be created
  through a dangling link.
- `F_GETLK` said that another process had the lock. Raising the limit on
  open files was accepted and did nothing. `/dev/fd/3` shared the position
  of descriptor 3 where Linux opens the file anew.
- A `getrandom` of a huge length, or renaming `/`, stopped the engine.
- Left as they are, as programs manage without: `O_TMPFILE`, `splice`,
  `copy_file_range`, `pwrite` on a file opened to append (Linux appends),
  `fsync` of a pipe, and times finer than a microsecond.

### Notes from step 8.22 (2026-12-23)

| In Chromium | Translated | Hosted |
| --- | --- | --- |
| `node -e`, first, then again | 3.8, 1.1 s | 0.05 s |
| `npm --version` | 6.4 s | 0.26 s |
| `npm install is-odd` | 19.5 s | 0.6 s |
| `npm install express` | 64.7 s | 1.75 s |
| `npm ls` | 13.4 s | 0.57 s |

The registry was a mirror on the same machine in both columns.

- Everything above the bindings is node's own code, so what is left to be
  wrong is what the bindings do. Rewriting node's modules, as browser
  bundles of them do, would have been less work at first and never done.
- The process's memory, as the kernel sees it, is a 2 MB shared buffer that
  system calls' pointers point into. A call the program waits for blocks the
  worker with `Atomics.wait`; a second channel holds `epoll_wait`.
- JavaScript cannot run its own microtasks, which node does between
  callbacks. Each callback is a task of the worker, and where node's library
  runs several timers in a loop, an exception ends the loop early and it
  goes on in the next task. The order matches node's in
  `tools/node-programs/event-order.js`.
- ES modules are turned into generator functions, as the browser's own can
  neither be linked by hand nor loaded synchronously.
- The page cannot open TCP connections, but the registry lets any origin
  read it. Names outside the guest get made-up addresses, and connections to
  them reach a small HTTP server in the worker that answers with `fetch()`.
  TLS inside the guest is therefore not encrypted.
- What is missing calls `unsupported`, and if the program has not printed,
  read input, listened or started a child, it is started again with the guest's
  own node.
- A worker thread is a worker with a memory of its own for its system calls,
  and a task of the same process. Messages between threads go through queues in
  the kernel, in V8's serialization format.
- A native addon runs in the guest, translated, in a program made for it
  (`src/node/stub.js`): an ELF file whose only code is Node-API's functions,
  each of which asks the hosted process by a system call and waits. The two
  share no memory; an ArrayBuffer the addon has the address of is copied
  across when control passes, if it changed. Addons written to V8's own API,
  not Node-API, need the guest's node.
- Such addons are how today's build tools ship. In Chromium: `vite build` 4 s
  (24 s on the guest's node), Vitest 3.6 s, Jest 2.4 s (34 s), Rollup 1.4 s,
  Tailwind 1.9 s; a webpack build takes 2.8 s, and did not end in 60 s.
- The programs are no longer inside the emulator but in the page's origin.
  What a worker has of the browser is hidden from them, which keeps programs
  from tripping over it, but is no wall against one that looks for a way
  out: it could reach what the origin stores. A page that runs packages nobody
  has vetted should be on an origin of its own.
- `AsyncLocalStorage` loses its value across an `await`, there being no
  promise hooks. Stacks name files of node's library by URL.
- Prettier, ESLint, Mocha, TypeScript 5, React's server renderer, axios,
  Express, esbuild, webpack, Rollup, Vite 8, Vitest 5, Jest, SWC, Tailwind,
  Lightning CSS, sharp, bcrypt and argon2 ran as they should.

### Notes from step 8.23 (2026-12-23)

- Another 79 calls were compared: sockets, processes, signals, events and
  shared memory. Processes, signals and memory matched.
- A blocking write to a pipe or a stream socket returned after the 64 KB
  that fit, where Linux writes all of it, so a program that does not check
  the count lost the rest. `Kernel.transfer` keeps how far a call got while
  it blocks. A signal's handler ends the call at that count.
- `SO_RCVTIMEO` and `SO_SNDTIMEO` were ignored, and the call waited for ever;
  `MSG_WAITALL` returned what was there. Socket options read back as 0.
- A connected UDP socket took datagrams from any sender.
- Left as they are: closing a socket with unread data does not reset the
  connection, and a non-blocking connect fails at once, not through
  `SO_ERROR`.

### Notes from step 8.24 (2026-12-23)

- Opening `/dev/ptmx` makes a `Tty` whose host is the descriptor,
  `PtyMaster`, in place of the page. A program that writes faster than the
  master reads waits at 64 KB, and closing the master hangs the session up.
- `/dev/pts/N` are nodes in the filesystem, so `tty` and `ttyname` find a
  terminal's name, which they could not before.
- Tried with the host's programs: `script` records a session, and `tmux`
  splits a window, detaches and attaches again. Packet mode (`TIOCPKT`),
  which `rlogind` and `telnetd` use, is left out.
- An empty write to a stream socket is no longer taken for the end of the
  input by its reader.

### Notes from step 8.25 (2026-12-23)

- 867 programs from `/usr/bin` were run with `--version`: 812 matched. Of
  the rest, 40 needed more than the 100 million instructions they had, and
  9 print what the processor can do. None but `ffmpeg`, at work, met an
  instruction that is not implemented.
- Of eight slow ones tried again with more, six match. The seventh takes
  14 s natively. The eighth, `pandoc`, cannot run: Haskell's runtime asks
  for memory until it gets some above 8 GB, and a guest has 4 GB of
  addresses.
- Of 21 scripts with encryption, compression, git, builds, editors and
  Python, 18 match. The others trace programs (`gdb`, `strace`) or count
  the machine's processes.
- `diff <(a) <(b)` failed: `stat` of `/dev/fd/63` followed the link to
  `pipe:[7]`, which is no path. Named pipes could be made but not opened.
- `flock` and `fcntl` locks were always granted. Now the description or the
  process holds them, and another has to wait.
- `emms`, which `ffmpeg` runs, and `mlock`, which `gpg` asks for, were
  missing, and `nice` had no effect that a program could read back.
- Left: `ptrace`, `timer_create` (`timeout` rounds up to a second without
  it), `/proc/net` and `inotify`.

### Review of the milestone 8 plan (2026-12-21)

- Even with no warm-up, the translated code alone (2 s with its entries)
  is about 45 times native, so the spec's 4 times target is out of reach
  for this design; 8.2 records the number and the spec's target is revised
  then, with the reasons, as the spec says it would be.
- The block cache must not hand back stale code: self-modifying and
  reloaded code changes the decoded instructions, which the decoder
  replaces on a first fetch after a write. Comparing the objects a block
  was lifted from, at each use, covers both, and costs about a tenth of
  lifting.
- 8.3 depends on how much of Python's start-up is the same in each run; if
  the reload test shows little reuse, it is dropped for a note.

## Open items outside the steps

- Static discovery and sidecars (spec, "Image layout"): regions found from entry points, symbols, unwind tables and init arrays instead of from runs. Left out of 5.7 (notes) until a workload shows code the image's commands miss.
- Start-up bundles (spec, "Image layout"): one pack of the files a program reads at start. Left out of 5.5 until a measured start shows many small fetches; BusyBox's shell reads three small files, all in one pack.
- Run the milestone 0 experiments in Firefox and Safari by hand (`experiments/page.html`).
- AVX. The deployed page crashed with SIGILL on a VEX `vmovdqa` in `sh`'s start-up: the Pages job built its image on Ubuntu 26.04 (BusyBox 1.37) while CI tested Ubuntu 24.04's BusyBox 1.36. The Pages job now runs on 24.04 and deploys only after the browser check passes on the assembled site, then checks the live page. Whether 1.37 uses AVX unconditionally or after a CPUID check the interpreter answers wrongly is not known yet (the package could not be fetched from the development container); AVX in the interpreter is milestone 6's x86-64-v2 and later work, and the image should move to a BusyBox built here (below) so the runner's release no longer matters.
- x87 per-instruction vectors (the driver must carry x87 state).
- Faster x87: with 4.8, x87 code runs translated but no faster than interpreted, as the exact BigInt arithmetic is nearly all its time. Fast paths in doubles where the result is exact or the precision control is 53 bits would be the next step, for a workload that needs it.
- The terminal has no input method support (IME composition, phone keyboards) and draws wide characters (CJK, emoji) in one cell.
- The deployed page ships Ubuntu's BusyBox binary (GPL-2.0). The page links to its source package; an image built from source here would remove the dependency on the distribution's build.
- A hosted relay for the deployed page. Without `?relay=` its guest cannot connect out (names still resolve); with 7.6 a visitor can run `node tools/serve.js --relay` and point the page at it. A relay anyone can use is an open proxy; hosting one, with an allow list such as package mirrors and GitHub, is a decision about running a service, not code.
- `apt-get update` from Debian's full index takes about 14 billion guest instructions: 1.5 minutes in CI after 8.6 (7 before), at 120M/s.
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
| 2026-12-21 | 3.8, 3.9, 3.10 | 10 | Regions tail-call each other through a per-address-space table and lookup cache. The page translates by default: lifting 2.5x faster, block counts on decoded instructions, threshold 100, so a short shell session takes as long as interpreted and long workloads keep their speedups. `web/embed.js` mounts the shell in any page, loadable from jsDelivr; checked from a second origin in CI. Milestone 3 done |
| 2026-12-21 | 4.1 | 11 | Regions of up to 16 blocks that have run, looping inside WebAssembly within the budget, loading and storing only the registers they use; the region check follows the same blocks. Shell loop 48.8M instructions/s (2.3x after 3.8), gzip 116M/s (1.2x), sha256 unchanged |
| 2026-12-21 | 4.2 | 12 | `rep movs` and `rep stos` as `memory.copy` and `memory.fill`: sha256 275M instructions/s (2.75x after 4.1), shell loop 69M/s (1.4x). Lazy flags were built and dropped: translated code is a small share of every benchmark's time, so they gained nothing |
| 2026-12-21 | Page fix | 13 | The deployed page crashed: the Pages job built its image on Ubuntu 26.04, whose BusyBox uses AVX, while CI tested 24.04's. The Pages job now runs on 24.04, deploys only after the browser check passes on the exact site, and checks the live page after deploying; the browser checks run Chromium with default settings and take `--url` |
| 2026-12-21 | 4.3 | 14 | The benchmark shows where each workload's time goes. Regions are reused across processes from matching bytes, instantiated at first run: sha256 469M instructions/s, gzip 237M/s, shell loop 207M/s on repeated runs |
| 2026-12-21 | 4.4 | 15 | Decodings shared by every address space, block counts per address space, `rep movs` and `rep stos` interpreted a page at a time, and the scan for pages in use in WebAssembly: a shell start makes 9 MB of garbage instead of 16, gzip 17 MB instead of 91, and gzip runs at 439M instructions/s (1.7x). The bulk cases take 4.1 s in Chromium (6.7 s) |
| 2026-12-21 | 4.5 | 16 | Returns and indirect jumps go on inside their region when the target is one of its blocks, and a call's region takes in the block after it. Counting region exits showed chained exits are cheap, so inline caches across regions were left out. Flag liveness is next |
| 2026-12-21 | 4.6 | 17 | Lazy flags: add, sub, cmp and logic leave their operands for a fused condition or a helper that computes the flags where they are read. sha256 takes 11 percent less CPU time, gzip 4 percent |
| 2026-12-21 | 4.7 | 18 | Scalar SSE floating point lifted with the x86 NaN rules, falling back under a non-default MXCSR; the record now carries MXCSR to translated code |
| 2026-12-21 | 4.9 | 19 | The benchmark fails CI when a long workload's cold speedup falls below a floor (sha256 and gzip 10x, the shell loop 5x) |
| 2026-12-21 | 5.1 | 20 | Warm process slots: the pool keeps empty memories, and a slot's regions are taken over by its next process running the same program. A spawn takes 9 ms instead of 47 |
| 2026-12-21 | 5.2 | 21 | Block runs are also counted over every address space with the same bytes, and lift a block hot only over many processes; a spawn takes about 30 percent less CPU time |
| 2026-12-21 | 5.3 | 22 | Blocks that run once a process are lifted on the shared count, and a slot's regions are taken over and chained when a process starts: a warm spawn takes 4.4 ms, 4.4 times native |
| 2026-12-21 | 5.4 | 23 | The image format: a manifest, blobs and packs, read as files are read; the browser shell starts from it instead of a tar archive |
| 2026-12-21 | 5.5 | 24 | `build-image.js --from` builds an image from an OCI layout or `docker save` archive; Alpine 3.21 runs from one in CI |
| 2026-12-21 | 5.6 | 25 | Translations kept in origin-private storage between visits: a reload of the page loads the 238 regions the first visit lifted and lifts none |
| 2026-12-21 | 5.7 | 26 | The image carries translations made by typing commands into its shell (1,850 regions, 0.9 MB); a first visit's commands run about 25 percent faster, and the page lifts 46 regions instead of 238 |
| 2026-12-21 | 4.8 | 27 | x87 instructions run inside translated blocks through one imported helper, the interpreter's exact code: a long double loop goes from 39 to 99.9 percent translated and 1.6 times faster, no longer slower than interpreting it |
| 2026-12-21 | Milestone 6 plan, 6.1 | 28 | Milestone 6 planned from 30 real programs from the host's Ubuntu; 24 pass after `close_range` and `creat`, the rest are marked for the steps that fix them |
| 2026-12-21 | 6.2 | 29 | `/proc` generated by the kernel instead of the host's: Python sees one thread, `ps` and `top` show the process table |
| 2026-12-21 | 6.3 | 30 | epoll, eventfd, timerfd and signalfd on poll's readiness, with timers waking pollers; a C test of each matches native |
| 2026-12-21 | 6.4 | 31 | Local sockets: pairs, path and abstract names, and descriptors passed with SCM_RIGHTS; Python's socketpair and both asyncio cases pass, so 29 of 30 distribution cases do |
| 2026-12-21 | 6.5 | 32 | Shared mappings seen by every process that maps them, copied to whichever runs; futexes in them work across processes; all 30 distribution cases pass |
| 2026-12-21 | 6.6 (first part) | 33 | Regions chain through one small function per table instead of each importing the table, which in V8 gave every instance its own copy of it: translating a Python import of 8,000 regions took 1.6 GB of heap, now 0.2 GB, and runs twice as fast |
| 2026-12-21 | 6.6 | 34 | The distribution cases run from Alpine and Debian images in CI, against the same images in Docker: 30 of 30 on each, after fixing x87 in regions passed between address spaces and adding /dev/shm |
| 2026-12-21 | 6.7 | 35 | SSE3, SSSE3, SSE4.1 and SSE4.2 in the interpreter, checked against 924 vectors from the processor, with the forms Python uses most lifted; CPUID advertises x86-64-v2, and BusyBox from Ubuntu 26.04 runs |
| 2026-12-21 | 6.8 | 36 | Go and Java run as they were; their cases join CI, translated with the region check. Regions are dropped by page, which halves a Java hello world's time |
| 2026-12-21 | 6.9 | 37 | Translated loads and stores check page permissions in every address space, with checks a block has proved skipped: gzip 7 percent slower, and guard pages, read-only pages and unmapped holes fault translated as natively. Milestone 6 is done |
| 2026-12-21 | 7.1 | 38 | Internet sockets inside the guest: TCP and UDP over IPv4 and IPv6 loopback, with dual stack; Python's http.server, asyncio TCP and UDP run from the host and the images |
| 2026-12-21 | 7.2 | 39 | A DNS server in the kernel answers the guest from DNS over HTTPS in the page and the host's resolver in Node; `sendmmsg` and `recvmmsg` |
| 2026-12-21 | 7.3 | 40 | TCP out of the guest through the embedder: the host's network in Node, a WebSocket relay in the development server for the page; HTTPS, curl and git clone from the host and both images in CI |
| 2026-12-21 | 7.4 | 41 | The files a session changes are kept in the browser for each image and put back after a reload, written while the shell waits; `?reset=1` forgets them |
| 2026-12-21 | 7.5 | 42 | `apk add` and `apt-get install` from the Alpine and Debian images match Docker, after the kernel gained user and group ids; the page installs a package from Alpine through the relay and keeps it after a reload. Milestone 7 is done |
| 2026-12-21 | 7.6 | 43 | The site has Alpine and Debian images beside BusyBox, picked under the terminal; the deployed page installs packages through a relay on the visitor's machine, which answers only its own pages and the Pages site |
| 2026-12-21 | 8.1 | 45 | Each block lifted once, modules encoded in one copy: Python `fib(28)` 9.1 s to 7.6 s, with the same module bytes |
| 2026-12-21 | 8.2 | 46 | The Python benchmark in `tools/bench.js` and CI, and every workload's time against native: `fib(30)` 59 times native cold; the lift threshold stays at 100; the spec's Python target revised |
| 2026-12-21 | 8.4 | 48 | Memory checks out of line in one function per module: 85 to 66 bytes of WebAssembly an instruction, run time unchanged |
| 2026-12-22 | 8.5 | 49 | An image's translations fetched per program as it first runs; Alpine and Debian ship Python's, git's and the package manager's, and a visit that runs only the shell fetches 1.6 to 2.7 MB of them |
| 2026-12-22 | 6.10 | 51 | Node, Bun, PHP, Ruby, Rust, gcc, g++, rustc and `go build` match native; compiled modules are limited, which kept large compilers from crashing the engine |
| 2026-12-22 | 8.6 | 50 | `tools/profile-run.js`; packed shifts, `pmuludq`, half-register moves and 32-bit addresses translated: `apt-get update` and an install in CI 6 min 50 s to 1 min 34 s |
| 2026-12-22 | 8.7 | 53 | Regions are entered at any of their blocks, so code is translated once instead of about three times: `rustc` 134 s to 91 s, `gcc` 21.3 s to 17.5 s, Python `fib(29)` 11.2 s to 8.6 s |
| 2026-12-22 | 8.8 | 54 | `pcmpistri` and `xchg r8, rax` translated: the shell loop 6.7 s to 3.0 s |
| 2026-12-22 | 8.9 | 55 | Compilers and runtimes run in the page; guest memories stay near what they use, which ends Chromium's constant garbage collection: `gcc` 59 s to 14 s, `rustc` from no result to 62 s |
| 2026-12-22 | 8.10 | 57 | `go run` finishes in the page: processes with threads give their memory back, and each run of a program starts with the translated code of the last. Decoded instructions half the size, `gcc` a seventh faster |
| 2026-12-22 | 8.11 | 58 | `kernel.js` split: system calls by kind in `src/linux/calls/`, moved unchanged |
| 2026-12-22 | 8.12 | 59 | A Go image for the page, its standard library compiled: a first `go run` in 22 s, not 10 minutes |
| 2026-12-22 | 8.13 | 60 | A Node image for the page; npm no longer crashes when it renames its process, and `fetch` works |
| 2026-12-22 | 8.14 | 61 | npm a third faster in the page: saved translations share modules, blocks branch straight to each other, and the instructions that kept leaving translated code are lifted |
| 2026-12-22 | 8.15 | 62 | A long visit keeps its translations: past 16,000 regions they were all dropped, and npm slowed four times over, crashed or froze |
| 2026-12-22 | 8.16 | 63 | The page no longer stops when Chrome runs out of stack between two translated regions, as it did for a user after 8.14 |
| 2026-12-22 | 8.17 | 64 | Images 30 to 40% of their size: their files are gzipped, which leaves the site room for more |
| 2026-12-23 | 8.18 | 65 | A C and C++ image for the page: a small program compiles in 2 to 3 s |
| 2026-12-23 | 8.19 | 66 | Rust, Java and PHP images for the page; Java set to compile less of its own code, which takes `javac` from 26 to 15 s |
| 2026-12-23 | 8.20 | 67 | Images save translations of code that runs seldom too: a second `gcc` takes a quarter less, a third `rustc` 30% less |
| 2026-12-23 | 8.21 | 68 | System calls compared with Linux: `sendfile` into a full pipe no longer loses data, the page's random numbers come from the browser, and paths, locks and limits follow Linux |
| 2026-12-23 | 8.22 | 69 | Node and npm in the page run on the browser's own JavaScript engine, with node's own library over this kernel's system calls: `npm install express` 65 s to 1.75 s, `node -e` 1.1 s to 0.05 s |
| 2026-12-23 | 8.23 | 70 | Pipes and sockets compared with Linux: a large blocking write finishes, and socket timeouts, `MSG_WAITALL` and options work |
| 2026-12-23 | 8.24 | 71 | Pseudo-terminals: `tmux` and `script` work |
| 2026-12-23 | 8.25 | 72 | More real programs compared with native: named pipes, `diff <(a) <(b)`, file locks, ffmpeg and gpg work |
