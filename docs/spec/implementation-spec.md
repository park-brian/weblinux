# x86 to WebAssembly shell: implementation spec

Status: revised for a plain JavaScript engine after milestone 1's interpreter, decoder and verification tools were built and measured. Reviewed twice before that. Last revised 2026-12-20.

The step-by-step plan that implements this spec, with what is done, is in [docs/plan/plan.md](../plan/plan.md).

## Scope

This spec defines every component needed to run unmodified x86-64 Linux programs in a browser tab by translating user-mode code to WebAssembly and answering system calls from a kernel written for the browser. It turns the [design](https://claude.ai/artifact/17FBJNkDMkBeiw5o3nHUPo) and the [plan](https://claude.ai/artifact/5r2gXhEgG5R8RgjFvp2E7F) into interfaces and rules precise enough to build from. Where this spec differs from either, this spec wins. The last section records what the reviews and the move to JavaScript changed.

### Goals

- Run stock x86-64 container images: static and dynamic binaries, glibc and musl.
- Hot code within 4 times native speed. Process creation, pipes and file access near browser speed.
- A cold start that downloads little and reaches a prompt fast, with common programs starting in translated code.
- Production served entirely from static files, with one exception: guest networking to the outside needs a relay server.

### Non-goals

- Emulating a kernel, devices or privileged instructions.
- 32-bit x86 programs, AVX, images built for the x86-64-v3 level or above, and kernel features with no user-visible use in a shell: namespaces, cgroups, eBPF, `io_uring`.
- Parallel execution of guest threads in the first release. Threads work, on one host thread.
- Mobile browsers as a supported target. They are best effort.
- Saving and restoring running processes across a page reload. Files persist. Processes do not.
- Floating-point exception flags, and a fixed sign and payload for generated NaN values. See accepted limitations.

### Browser floor

The design needs WebAssembly tail calls, multiple memories and, if experiment 9 selects it, JavaScript Promise Integration. It no longer needs shared memory or cross-origin isolation: the kernel is JavaScript, every guest thread runs on one worker, and no memory is shared between threads. Multiple memories arrived in Safari only in version 27.3, so the floor is recent. If experiment 8 moves the CPU record into guest memory, multiple memories are no longer needed either and the Safari floor drops.

| Browser | Minimum | Set by |
| --- | --- | --- |
| Chrome and Edge | 137 | Promise integration. 120 if it is not used |
| Firefox | 153 | Promise integration. 125 if it is not used |
| Safari | 27.3 | Multiple memories |

These versions come from caniuse and must be confirmed by running the experiments on them.

### Decisions carried in

| Decision | Value |
| --- | --- |
| Guest | User-mode x86-64, SSE2 baseline, x86-64-v2 later |
| Memory per process | 4 GB address space by default |
| Memory faults | Programs that catch them must work |
| Hosting | Static files. The page may set headers but needs none: cross-origin isolation is not required |
| Translations | Prebuilt and static in production. A translation server in development |
| Language | Plain JavaScript ES modules for the engine, kernel, translator, host and tools. No build step and no run-time dependencies |
| Platforms | The same `src/` runs in Node and in browsers. Node runs the tests and the verification tools. `src/` may not import Node built-ins, and a test enforces it |
| Numbers | The reference interpreter uses BigInt for 64-bit values and exact BigInt arithmetic for x87. Translated code uses WebAssembly `i64` and floats |
| Native tools | Verification only: `objdump`, a C compiler, `musl-gcc` and a `ptrace` stepper in C. None are needed to run the system |
| Repository | `park-brian/weblinux` |

The first draft chose Rust. The change to JavaScript was made when building started, and was kept after the results under milestone 1 below. It removes the hardest part of the runtime structure, a Rust module instantiated once per address space with guest accesses lowered to a second memory, and it lets the translator, image builder, development server and engine share one code base with no toolchain.

## Runtime structure

One Web Worker, the engine worker, runs the kernel and all guest processes. A second worker translates code. The page holds only the terminal and a small host API. In Node, the same modules run in one process for tests and tools.

```mermaid
flowchart TB
  page["Page, main thread<br/>terminal and host API"]
  subgraph engine["Engine worker"]
    k["Kernel and interpreter, JavaScript<br/>process table, files, pipes, scheduler"]
    subgraph proc["For each address space"]
      gm["Guest memory<br/>up to 4 GB, with a runtime area:<br/>CPU state records, permission table, lookup caches"]
      rg["Region instances<br/>translated code, own function table"]
    end
  end
  tr["Translator worker<br/>lifts, optimises, returns module bytes"]
  sf["Static files<br/>files by hash, sidecars, bundles"]
  page <--> engine
  engine <--> tr
  sf --> engine
```

Kernel state is ordinary JavaScript objects. Each guest memory begins with a runtime area that the kernel never maps for the guest. It holds the CPU state records, the permission table and the lookup caches. The kernel views it as typed arrays, so translated code and JavaScript share them without copying. An earlier version kept these in a separate runtime memory; experiment 8 showed that memory 1 costs Chromium 0.65 ns more per region call than memory 0, so they moved.

### Why instances are per process

A WebAssembly instance is bound to its memories when it is created and cannot be re-pointed. Each process has its own guest memory, so translated code needs an instance per address space. Compiled code belongs to the module, not the instance, so the browser compiles each module once and every instance shares the machine code. JavaScript has no such binding: the kernel and interpreter reach any process's memory through a typed-array view of it.

| Object | Count | Bound to | Notes |
| --- | --- | --- | --- |
| Kernel and interpreter | 1, JavaScript | Nothing | Reads and writes any guest memory through its `Memory` object |
| Guest memory | 1 per address space |  | Threads and `vfork` children share their parent's. Its first 2 MB are the runtime area |
| Function table | 1 per address space |  | Holds translated regions and stubs |
| Region module | 1 per batch of regions or per sidecar |  | Compiled once per session |
| Region instance | 1 per region module per address space that uses it | Guest memory, the function table | Created lazily on first use in that process |

### Guest memory back ends

The kernel, loader and interpreter use guest memory only through the `Memory` interface: mapping records, `pageData`, typed reads and writes, `readBytes`, `writeBytes`, `readCString`, and permission checks. Two back ends implement it.

| Back end | Addresses | Used by |
| --- | --- | --- |
| Sparse | Any 64-bit address. 4 KB pages allocated on first touch, file pages copied on first touch | Lockstep, which must run a process at the addresses Linux chose, and bulk verification in Node |
| WebAssembly | Below 4 GB, biased by 64 KB, in one `WebAssembly.Memory`, laid out bottom-up | The browser, translated code, and in Node every test that involves translation |

Every kernel and interpreter test runs against both back ends. The loader asks the back end for its layout, so the same program loads at Linux's addresses on the sparse back end and bottom-up on the WebAssembly one.

### Blocking and crossing address spaces

The JavaScript kernel can read and write any process's memory, so the cross-address-space restriction of the first draft is gone: `fork` copies memory directly, a pipe writer could copy straight into a blocked reader, and `process_vm_readv` is a copy between two views. Two rules remain.

- **A blocked system call is completed by retrying it.** When a call must wait, the kernel records the wait queue, moves `rip` back over the `syscall` instruction, and leaves `rax` holding the call number. When the task is woken it executes the instruction again from its saved arguments. Every blocking call is written to be restartable from its arguments, which is also what signal restart needs.
- **Data for a blocked task is kept in kernel objects**, such as the pipe buffer or the child's exit status, and copied out by the retried call. A task never finds its memory changed by another task's system call, which keeps lockstep's model of a system call as one step true.

| Operation | How it crosses |
| --- | --- |
| A write to a pipe wakes a blocked reader | The data sits in the pipe buffer. The reader's call is retried when it is next scheduled |
| A child exits and the parent is in `wait4` | The status is kept in the child's process record. The parent's call is retried and copies it out |
| A host operation completes | The handler writes the result into kernel state only. The waiting task copies it to guest memory when it runs |
| A signal is sent to another process | Marked pending. The frame is built when the target is next scheduled |
| `execve` | The kernel reads the path, arguments and environment from the old memory, builds the new address space, and drops the old one unless a `vfork` parent shares it |
| `fork` | The kernel copies each mapped range into the child's memory |

### Rules for imports called from translated code

Kernel and interpreter functions that regions call, such as the interpret-one helper, bulk copy, x87 and lookup helpers, are JavaScript imports. They may throw a guest fault on a bad address. They leave no partly updated kernel state at any point where they touch guest memory, so the run loop can catch the fault and deliver a signal.

### Host API

The page-side API follows the shape WebVM's engine exposes, which is known to be workable: storage devices, a mount table chosen by the host, a network object, a byte-oriented console, and `run(command, args, options)` resolving to an exit status. Two additions: direct read and write of guest files from the page without spawning a process, and activity callbacks for CPU and storage. The same API is used from Node, where the tools use it with a host filesystem.

## Address space and memory

A guest address is an offset into the process’s WebAssembly memory after subtracting a 64 KB bias. The kernel assigns every address, bottom-up, so the memory stays as small as the process.

### Address translation

`host = wrap32(guest - 0x10000)`. The memory’s maximum size is 4 GB minus 64 KB. Guest addresses in the first 64 KB wrap to the top of the 32-bit range, which is past the end of memory, and trap. Addresses at or above 4 GB are truncated without a trap in unchecked code. Checked code tests the high 32 bits. The kernel never creates a mapping at or above 4 GB: a request for a fixed address there fails with `ENOMEM`.

Experiment 7 found that a browser page holds only about 124 WebAssembly memories, so small processes share them. A shared memory is cut into slots (64 MB by default), and each small process owns one slot at its own guest addresses: its runtime area and mappings stay inside the slot, so the formula above is unchanged. Slot 0 is the only one that can hold an executable linked at a fixed low address, so it is handed out last. A `fork` child must keep its parent's addresses, so it takes the same slot in another memory; when none is free it becomes a second tenant of the parent's slot. Only one task runs at a time, so the slot holds the pages of whichever tenant ran last, and the others keep theirs in JavaScript until the scheduler activates them. Most children call `execve` soon after `fork` and move to a fresh slot, so this lasts only that long. A process whose mappings outgrow its slot moves, at the same addresses, to a memory of its own.

### Layout

The layout grows upward from low addresses. A conventional layout with the stack at the top would force every memory to its full 4 GB, which some systems charge against memory limits immediately.

| Guest range | Use |
| --- | --- |
| `0x0` to `0xFFFF` | Never mapped. Access traps |
| `0x10000` to `0x1FFFFF` | Runtime area: CPU state records, permission table, lookup and inline caches. Never mapped for the guest. Unchecked code does not stop a stray guest store from reaching it, which is among unchecked mode's accepted limitations |
| `0x200000` up | Main thread stack, 8 MB by default, with a recorded lower limit |
| Above the stack | Reserved, unmapped |
| Next | Executable, placed at its preferred address if it has one below 4 GB, otherwise by hash |
| Next | Program break, growing up |
| Remainder | `mmap` area, allocated bottom-up with file mappings placed by file hash where free |

The memory is created at 16 MB and grown in steps as the highest mapped address rises. It never shrinks, which WebAssembly does not allow.

### Mapping records

The kernel keeps a sorted list of mappings per address space: range, protection, flags, backing file and offset, and whether the pages still equal the file’s contents. From it the kernel maintains two derived tables in runtime memory.

| Table | Granularity | Used by |
| --- | --- | --- |
| Permission table | 1 byte per 4 KB page: read, write, execute, contains-translated-code | Checked translations, kernel pointer validation, the interpreter |
| Region lookup cache | Direct-mapped, guest address to table slot and block | The run loop and indirect jumps |

The kernel never touches guest memory through an unvalidated pointer. Every system call argument that is a pointer is checked against the mapping list first and fails with `EFAULT` if invalid, including writes to read-only pages. A fault inside kernel code is therefore a kernel bug, and is reported as one rather than as a guest signal.

### Mapping rules

- **Fresh pages are zero.** A range is zeroed when it is mapped over a previously used range, and by `MADV_DONTNEED`, which memory allocators and the Go runtime rely on.
- **Reservations.** Large inaccessible mappings, which the Go runtime, the Java VM and glibc thread arenas create to reserve address space, are recorded but do not grow the memory. The memory grows only when part of a reservation is made accessible. Reservations are placed above ordinary mappings so that small processes stay small.
- **Reported limits.** `/proc/meminfo`, `sysinfo` and the address-space resource limit report a machine with 2 GB of memory and a 4 GB address space, so runtimes size their heaps to fit.

### File mappings

Private file mappings are copied in from the file cache: on first touch of each page in the sparse back end, and at `mmap` time in the WebAssembly back end, which has no page faults. Shared writable file mappings are copied in and written back at `msync`, `munmap` and exit. Two processes mapping the same file shared and writable do not see each other’s writes until then. This is a known gap that affects few programs in a shell.

Three more consequences follow and are accepted for the first release. A file mapping is read in full at `mmap` time, so mapping a very large file, as git does with pack files, waits for the whole file. Within one process, a shared file mapping and `read` or `write` on the same file do not see each other until `msync`. And mapping one object twice in a process, once writable and once executable, as some JIT compilers do, is refused with an error and logged, because the two views would not alias.

### Shared anonymous memory

Memory mapped shared and anonymous, or through a shared memory object, must stay shared across `fork`. Process-shared locks, Python's multiprocessing and databases depend on it. Each such mapping is backed by a kernel object holding the current contents. When the scheduler switches from one task to a task in a different address space that maps the same object, it copies the object's pages out of the first memory and into the second. Only one task runs at a time, so this is exact, not approximate. The cost is proportional to the mapping's size, so mappings above a limit, 16 MB to start, are refused with `ENOMEM` and logged.

### `fork`, `exec` and exit

- **`fork`** creates a memory and copies each mapped range with one typed-array copy per range. The child gets a new function table and instantiates region modules lazily. It inherits the parent's checked or unchecked mode.
- **`vfork` and `clone` with shared memory** create a task that shares the address space, its table and its region instances.
- **`exec`** discards the address space and builds a new one.
- **Exit** returns the memory to a pool.

### Memory pool

Browsers reserve a large virtual range per WebAssembly memory and release it only at garbage collection, so a shell loop that creates thousands of processes could exhaust the reservation before any is freed. Exited memories are therefore kept in a pool and reused. The kernel zeroes only the ranges that were mapped. Memories above a size threshold are dropped instead of pooled.

A pooled slot also keeps its function table and region instances. A slot that last ran `busybox` can run `busybox` again with no instantiation, which is the common case in shell scripts. Process creation and program loading prefer a pooled slot that last ran the same executable. A pooled slot holds a browser memory reservation for as long as it is pooled, so the pool is small and its size is set from experiment 7.

Reusing a slot has conditions. A region instance is reusable only if its file is mapped at the same address as before, since the load base is fixed per instance. Otherwise a new instance is created. Slots that invalidation overwrote with stubs are restored by a re-arm function that each region module exports, which refills its slots from a passive element segment.

The number of live memories a browser allows is measured in experiment 7 and sets the process limit. Published evidence suggests Chrome may allow on the order of 100 memories of this kind per tab. If the measured limit is that low, the fallback is to place several small processes in one memory at different offsets, which this spec does not yet design.

Result: Chromium 158 allows 124 such memories per page, and the same number with a 256 MB maximum, since each reserves the same guard region. Node allows about 13,000. The pool is therefore 8 slots, and sharing one memory between small processes is designed in milestone 2. Until it exists, `fork` fails with `EAGAIN` at the limit.

## CPU state and flags

Each task has a CPU state record at a fixed address in its address space's runtime area. Translated code and the interpreter both read and write it. The address is an immutable global of each region instance. The interpreter's register file is a `BigUint64Array` view of the record, so the interpreter and translated code share registers with no copying. Writes through the view wrap to 64 bits as the hardware does.

### Record layout

| Field | Size | Notes |
| --- | --- | --- |
| `rax` to `r15` | 16 x 8 bytes | In x86 encoding order |
| `rip` | 8 | Valid at every exit |
| Lazy flag record | 5 x 8 | Operation kind and width, two operands, result, and the carry coming in |
| Materialised flags | 8 | Used when flags are loaded explicitly, for example by `popf` or `sigreturn` |
| Direction flag | 1 | Kept apart, since it changes rarely and string instructions read it |
| `fs_base`, `gs_base` | 2 x 8 | Thread pointer |
| `xmm0` to `xmm15` | 16 x 16 |  |
| `mxcsr` | 4 | Rounding mode and masks |
| x87 stack, control and status words | 8 x 10, plus 6 | Software floating point |
| Exit status, exit argument | 4, 8 | Why the region returned, and a value such as a fault address |
| Slice budget | 4 | Decremented at loop back-edges |
| Call depth | 4 | Bounds host stack use |

### Threads

Threads in one address space share that address space’s record and region instances. The scheduler copies a thread’s saved state into the record when it starts running and out when it stops. The copy is a few hundred bytes. This keeps the record’s address constant in translated code and avoids a set of region instances per thread.

### Lazy flags

The reference interpreter computes flags eagerly and keeps them materialised in the record, which makes it simple to check. Translated code keeps them lazily. At every exit, translated code leaves the flags in one of two forms, chosen by a tag in the record: materialised, or a lazy record. The interpreter materialises a lazy record on entry. The baseline translator of milestone 3 always materialises. The lazy record arrives with the flag passes of milestone 4.

An arithmetic instruction whose flags may be read later stores its operation kind, operands and result. A later reader computes only the flag it needs. The flag record's meaning is fixed by a table shared by the interpreter, the translator and the tests, with one entry per operation kind and width. Each entry also lists the flags the instruction leaves undefined, which differ between processor vendors and are masked out of every comparison.

Some instructions change only some flags: increment and decrement keep the carry flag, rotates change only carry and overflow, and a shift by zero changes nothing. Before such an instruction, the flags it preserves are computed from the previous record and carried into the new one. Add-with-carry and subtract-with-borrow store the incoming carry in the record.

The translator applies three rules, in order:

1. A compare or test followed by a conditional jump, set or move in the same block is fused into one WebAssembly comparison.
2. A flag write that every path overwrites before any read is removed. A call to the interpret-one helper counts as a read of all flags. A possible fault does not, so the flags a signal handler sees after a fault may be stale. This is an accepted limitation.
3. Flags that may be live at a region exit are stored as a lazy record.

At a call or return, flags are stored like any other exit by default. A setting treats them as dead there, which is true of compiled code following the standard calling convention and saves the stores. The setting is off until the benchmarks show what it is worth.

### Floating point

SSE scalar and packed operations use WebAssembly floats and 128-bit SIMD directly. Operations with no exact equivalent get a short fix-up sequence, each covered by generated tests. The record holds one bit meaning `mxcsr` is not in its default state: a rounding mode other than nearest, or the denormals-are-zero or flush-to-zero bits. `ldmxcsr` and `fxrstor` maintain it. A region that contains floating-point operations tests the bit on entry and exits to the interpreter when it is set, and the interpreter uses software helpers.

`fxsave` and `fxrstor` are implemented from milestone 1. Signal frames need them, and glibc uses them when binding functions lazily.

x87 is implemented in software from the first milestone, as helper calls with no inline translation. It cannot be deferred: the musl C library formats floating-point numbers using 80-bit arithmetic, so BusyBox needs it to print a float. The interpreter keeps each register as its raw 80-bit pattern and computes exactly with BigInt, rounding once under the control word, so results match hardware bit for bit. Transcendental instructions are computed in double precision, and lockstep compares them after rounding to double. Translated code calls the same JavaScript functions: each x87 instruction is a call to one imported helper that runs it on the interpreter's x87 state, which translated code never holds. The helper does not throw: on a fault it puts the x87 state back and returns -1, and the region exits before the instruction for the interpreter to raise it.

## Interpreter

The interpreter is the reference implementation of every instruction. It runs all code that has no translation, executes single instructions the translator declines, and is what the translator is tested against.

### Operation

1. On first reaching an address, decode with the project's own decoder (`src/x86/decode.js`, which covers legacy, REX, VEX, EVEX and XOP encodings and is checked against `objdump` over every binary on a Linux system) up to the next branch, call, return, system call, or a length limit.
2. Store the decoded block in a cache. For pages that still equal their file's contents, the cache is keyed by file hash and offset and shared by every process. Other pages use a per-address-space cache keyed by address.
3. Execute each instruction. Registers and flags are read and written in the CPU state record. Memory goes through the `Memory` interface, with permission checks always on.
4. At the block's end, record the successor actually taken and add one to the block's counter.

The interpreter built in milestone 1 decodes one instruction at a time with no block cache and no records. The cache and the records are added in milestone 3, when the translator needs them. It runs 1 to 6 million instructions per second in Node, which is enough to verify with. If cold code turns out to matter for start-up time, a second interpreter using Number arithmetic and lazy flags can be written and checked against this one.

### What it records

| Record | Used for |
| --- | --- |
| Block start addresses and lengths | Region formation |
| Execution counts | Hotness. A block crossing the threshold is queued as a region seed |
| Call targets | Function entry points |
| Targets seen at each indirect jump | Jump table confirmation and inline cache seeding |
| Addresses the run loop resumed at after an exit | Candidates for additional region entries |
| Files opened before the first read from standard input or first long wait | Start-up bundles |

In development these records are also sent to the translation server as the profile.

### Rules

- **Always checked.** The interpreter enforces page permissions on every access and reports exact faults. A process running only interpreted code behaves like checked mode.
- **Single-step mode.** One instruction per call, for lockstep testing.
- **Stores check for code.** Every interpreted store tests the page's contains-code bit, which covers both translated regions and cached decoded blocks. A hit invalidates that page's decoded blocks and translations before the next instruction runs.
- **System call side effects.** The `syscall` instruction overwrites `rcx` with the return address and `r11` with the flags, as on a real processor.
- **`pause` ends the slice**, so a thread spinning on a lock yields to the thread that holds it.
- **Undecodable bytes** end the block with a fault exit. They are never an internal error, because region formation can run into padding after a call that does not return.
- **Complete.** Every instruction the project supports is implemented here first. The translator may lag behind, as described next.

## Translator

The translator turns a region of x86 into one WebAssembly function. The same code runs in the translator worker, the development server and the image builder.

### Regions

A region has exactly one entry address and is identified by it. It contains the blocks reachable from the entry through direct jumps and fall-through, within one function, up to a size limit set by the experiments. Code after a call instruction is part of the region and is reached when the call returns. Regions may overlap: a hot address inside an existing region, such as a point the run loop often resumes at, gets its own region starting there.

Single-entry regions keep the generated function well structured, which is what lets the browser optimise it. v86’s multi-entry functions with a dispatch switch at the top are the pattern this avoids.

### Pipeline

| Stage | Input to output | Notes |
| --- | --- | --- |
| Select | Seed address and profile to block list | Uses interpreter records at run time, static discovery in the builder |
| Lift | x86 instructions to intermediate form | One lifting rule per instruction form. An instruction with no rule becomes an interpret-one helper call |
| Optimise | Intermediate form to intermediate form | Passes below |
| Structure | Block graph to nested blocks and loops | Falls back to a loop around a switch for irreducible graphs |
| Emit | Intermediate form to WebAssembly bytes | Unchecked and checked variants |

### Passes

| Pass | Effect | Milestone |
| --- | --- | --- |
| Flag liveness and compare fusion | Removes most flag computation | 4 |
| Constant and address folding | Folds instruction-pointer-relative addresses and the address bias into one constant | 4 |
| Stub devirtualisation | A call to a procedure linkage stub, which is a single indirect jump through a table entry, is replaced by that indirect jump at the call site, with its own inline cache. This is all a sidecar can do, because the entry's value depends on the process. The run-time translator goes further: where the entry sits in a mapping that is read-only at translation time, it links the target directly and records the dependency | 4 |
| Jump table recovery | An indirect jump through a constant table becomes a switch inside the region. The switch is on the loaded target address, with a default case that takes the general indirect path, which is correct whatever the table holds. It is on the table index only when the bounds check is recognised and the table is in a read-only page that still equals its file and has no relocations. That page is recorded as a dependency and the region is invalidated if it changes | 4 |
| Native shortcuts | `rep movs` and `rep stos` become bulk memory operations. Known C library routines are replaced by symbol | 4, then 6 |
| Check elimination | Removes permission checks proven redundant, checked variant only | 6 |
| Stack slot promotion | Treats non-escaping stack slots as locals. Builder only | After 6 |

### Generated code

A region function takes no parameters and returns nothing. All communication is through the CPU state record.

- **Registers.** Each guest register the region uses is a 64-bit local. Registers read before written are loaded at entry. Modified registers are written back before every exit and every call. After a call returns, every register the region goes on to use is reloaded from the record. The calling convention's callee-saved registers are not trusted to survive.
- **Memory access.** Address arithmetic in 64 bits, bias folded in, truncate, then one load or store on the guest memory.
- **Slice budget.** Held in a local. Each loop back-edge decrements it and exits when it is exhausted.
- **Unsupported instruction.** Write back, call the interpret-one helper, reload, and continue. The helper executes the one instruction in the interpreter. If the instruction transfers control, faults or blocks, the helper says so and the region exits. This lets the translator cover instructions in order of frequency while the system stays complete, without leaving translated code.
- **Division.** An explicit test for a zero divisor and for overflow, exiting with a fault status.

### Exits

Every exit writes back registers, sets `rip`, sets the exit status and returns.

| Status | Meaning | Run loop action |
| --- | --- | --- |
| 0, normal | A `ret` | Look up `rip` and continue |
| Slice end | Budget exhausted | Schedule |
| System call | The kernel could not complete the call at once | Block or deliver as the kernel directs |
| Exec pending, exit | The process image is being replaced or ended | The host switches or frees the slot |
| Fault | A checked access failed, a division fault, an undefined instruction | Deliver the signal |

### Leaving a region

| Guest instruction | Generated code |
| --- | --- |
| Direct jump to another region | Write back, store the target address in rip, then a tail call: direct if the target is in the same module, through its table slot otherwise |
| Direct call | Write back, push the return address on the guest stack, add one to the call depth. If the depth is under the limit, call the target and on return subtract one, then continue only if the exit status is normal and `rip` equals the return address. Otherwise return. At the limit, exit with `rip` at the target |
| Return | Pop the return address into `rip`, write back, return |
| Indirect jump or call | Compare the target with the site’s cached target. On a hit, tail call or call the cached slot. On a miss, call the lookup helper, update the cache, and proceed or exit |
| System call | Write back and call the kernel. If it reports completion, reload the registers the call may change, including `rcx` and `r11`, and continue. Otherwise suspend or return as described under keeping the host stack. `execve`, `exit`, `vfork` and `rt_sigreturn` always take the slow path |

Installing a translation overwrites its table slot, which links every jump to it at once.

### Untranslated targets

A table slot with no translation holds a stub. The stub does not return to its caller. It calls the nested dispatcher, a re-entrant form of the run loop's inner loop, which interprets and enters regions starting at `rip` and returns in two cases: the guest executes a return at the nesting level it started at, or an exit status other than normal is raised. The stub then returns that outcome.

From the calling region's point of view, a call to untranslated code behaves like any call: it comes back with `rip` at the return address and execution continues inline. Without this, one cold callee inside a hot loop would force the rest of the calling function into the interpreter on every iteration, because a region can be entered only at its entry address.

### Keeping the host stack across waits

Two exits remain that would unwind every region frame: the end of a slice and a blocking system call. After such an unwind the guest's return addresses all point into the middle of regions, and execution is interpreted until it next reaches a region entry. For a program that blocks often or runs deep in calls, that is a large cost.

The preferred design therefore suspends the host stack instead of unwinding it, using JavaScript Promise Integration. Each task's slice runs as a suspendable call. A blocking system call or an exhausted budget calls a suspending import, the scheduler runs other tasks, and the suspended task later continues exactly where it stopped, inside its regions. Each task's suspended stack is held by the engine as a promise, so no stack switching is written by hand.

Unwinding stays as the fallback and remains correct at all times, because no guest state lives on the host stack. It is what happens at the call depth limit, when a suspended task is killed, and for the child of a `fork`, which starts with an empty stack. Experiment 9 measures suspension cost in each engine and decides whether it is used for slice ends, for blocking calls, or for both.

Result: a suspend and resume costs 0.75 to 1.6 µs in Chromium, little more than an empty `await` and small next to a slice, so both slice ends and blocking calls suspend wherever JSPI exists. Node 22 has no JSPI and unwinds.

The depth limit keeps guest recursion from overflowing the browser’s stack, which would lose register values held in locals. At the limit the code falls back to the run loop, which starts again with an empty stack. The limit is set from the measured stack depth of each browser engine. The run loop resets the depth to zero whenever it regains control, since no region frames remain by then. The depth and the slice budget are written to the CPU record before each call and read back after it. The limit is measured in the browser's baseline compiler tier, whose frames are larger, with the largest region frame, and leaves headroom for runtime frames.

### Cost of a call

A guest call and return costs, as specified: a store per modified register, the push, depth and budget updates, the call, two loads and two comparisons on return, and a reload per register used afterwards. That is tens of operations where native code has two. Programs that make a call every few dozen instructions, as Python does, will be limited by this sequence more than by anything else in the design.

Experiment 8 therefore measures the whole sequence in four variants: all state in memory as specified; the stack pointer and a few hot registers passed as parameters and results; depth, budget and status held in shared mutable globals instead of memory; and typed function references to skip the signature check on indirect calls. It also measures loads and stores on memory 1 against memory 0 in each engine. If memory 1 is slower, the CPU record moves into a reserved range of the guest memory that the kernel never maps.

Result: in Chromium, memory 1 costs 0.65 ns more per call than memory 0, and passing hot registers as parameters and results is the fastest variant (0.33 ns against 0.76 ns with everything in memory). The CPU record is therefore in the runtime area of guest memory, and regions take the stack pointer and up to three hot registers as parameters and return them with the next address. See [experiments.md](../plan/experiments.md).

## Region modules

A region module is a WebAssembly module holding translated regions for one file. Sidecars and run-time batches use the same format, so the runtime has one loading path.

### Interface

| Kind | Name | Purpose |
| --- | --- | --- |
| Import, memory 0 | Guest memory | Index 0, so guest accesses use the shortest encoding |
| Import, table | Function table | Shared by all region instances of the address space |
| Import, globals | CPU record address, file load base, slot base, cache area base | All immutable. An instance therefore serves one file mapped at one address. The same file mapped at a different address, or twice, gets another instance, and a region never spans two mappings |
| Import, functions | Fast system call, indirect lookup, x87 and rounding helpers, bulk copy helpers | JavaScript imports from the kernel and interpreter |
| Export | `resolve(offset)` | Returns the region index for a file offset, or none. Implemented as code, so it needs no per-process data |
| Element segment | All region functions, passive | A region’s slot is slot base plus region index |
| Export | `arm()` | Fills the instance's slots from the element segment. Called after instantiation and when a pooled slot is reused |
| Custom section | Metadata | Translator version, file hash, variant, region offsets and lengths, recorded dependencies |

### Loading

1. When a file with executable pages is mapped, the kernel notes which region modules exist for its hash: a sidecar, cached run-time batches, or none.
2. Nothing is instantiated yet. Many mapped libraries are never executed by a given process.
3. On the first lookup miss for an address inside that mapping, the runtime grows the function table by the module’s region count, instantiates the module, and retries.
4. Modules are compiled once per session and kept by file hash. Later processes only instantiate.

### Lookup

The run loop and the indirect jump helper find code for an address in three steps: the direct-mapped cache in the runtime area, then the mapping list to find the file and its modules, then each module’s `resolve`. A miss on all three means interpret.

### Invalidation

A translation is valid only while the bytes it was made from are unchanged. The kernel invalidates on four events: a mapping gaining write permission, an unmapping, a new mapping over the range, and a store that hits a page with the contains-code bit in an address space running checked stores.

- Slots of affected regions are overwritten with the stub, so a stale inline cache lands on the stub and stays correct. A slot range is reused only after its whole module instance is dropped and the address space's inline caches are cleared, which keeps the table from growing without bound in programs that load and unload code.
- The lookup cache is cleared for the range.
- A file-backed page that has ever been writable is marked as no longer equal to its file. Sidecar regions are not used for it again. Once it is non-writable, the run-time translator may translate it, keyed by the page’s current contents.
- A dependency recorded by stub devirtualisation or jump table recovery, on data in a read-only mapping, is invalidated the same way if that mapping changes.
- A file that does not come from the image, such as a freshly compiled program in the overlay, has no known hash. The kernel hashes it when it is first mapped executable and caches the result by file identity and modification time.

### Writable code

Pages that are writable and executable at once, which older JIT compilers and the Java VM use, cannot be protected by the permission events above, because the write itself is not a system call. An address space that has any such page runs checked stores: every store in translated code tests the contains-code bit of its page, as the interpreter always does. A store that hits exits the region before the next instruction, invalidates the page's translations and decoded blocks, and continues. Code that modifies itself in the middle of a region is therefore handled correctly.

An address space with no such page pays nothing. In unchecked mode, a stray write into a read-only code page is not detected. That is one of the accepted limitations of unchecked mode.

### Switching an address space to checked code

> **As built (step 6.9): every address space is checked, and there is no switch.** Each translated load and store tests its pages' bytes in the permission table (readable; writable and holding no decoded instructions) and exits for the interpreter to make the access and raise the fault, and a block skips the tests that earlier accesses in it proved. That costs 3 to 8 percent on the benchmarks, less than one more variant of every region, the switch below and the unchecked limitations would cost to keep. The rest of this section, and the unchecked rows of "Accepted limitations", describe the design that was not built.

The switch happens when a process installs a fault handler or creates a writable and executable mapping. The system call ends the slice by unwinding, so no unchecked frame remains. The kernel then overwrites every slot with the stub, clears the inline caches and lookup cache, and marks the address space checked. Lookups from then on resolve to checked region modules, and the interpreter covers the gap until they are loaded.

### Limits

Region size, regions per module and the call depth limit are parameters set per browser engine from the experiments. A module is never partly freed. When an address space exits, its instances and table are dropped or pooled together.

## Run loop, scheduling, threads and signals

The engine worker runs one task at a time for a slice, then returns to the browser’s event loop. Everything asynchronous in the browser, including input, timers, network and module compilation, is handled between slices.

### The loop

1. The host picks the next runnable task and calls `run_slice` inside a `try` block.
2. `run_slice`, in JavaScript, loads the task’s state into the CPU record if the previous task in that address space was different, sets the slice budget, and repeats: look up `rip`, call the region or interpret a block, act on the exit status.
3. It returns when the budget is spent, the task blocks, or the task exits. Where host stack suspension is in use, described under the translator, the first two suspend the call instead of returning from it.
4. After about 8 ms of accumulated work the host yields to the event loop through a message channel, which costs microseconds, then continues. With nothing runnable it waits for the next event.

The host tells three failures apart in its `catch`. A memory access trap from a region, or a `Fault` thrown by a helper or the interpreter, is a guest fault, handled as follows. A host stack overflow (`RangeError` in JavaScript) should not occur given the depth limit, and is treated as a guest fault with a logged warning. Any other exception from kernel code is a kernel bug: kernel state can no longer be trusted, and the whole system stops with a diagnostic.

A WebAssembly trap inside a region reaches the host’s `catch`. The host terminates the process with `SIGSEGV`, or delivers it if a handler is installed and the address space runs checked code. `run_slice` holds no locks and no cleanup obligations across region calls, so skipping its remaining frames is safe.

### Tasks

A task is a thread of control with saved CPU state, a signal mask and a pointer to its address space and process. States are runnable, blocked on a wait queue, stopped by job control, and exited awaiting collection. Wait queues exist for pipes, terminals, child exit, futex addresses, timers and host operations.

### Threads

Guest threads are tasks sharing an address space, scheduled on the one engine worker. They are preemptive, since a slice can end at any loop back-edge or call, but never run in parallel.

This removes the memory-ordering problem between x86 and ARM hosts, because no two host threads ever touch the same guest memory. No memory needs to be shared. The price is that multi-threaded guests get no speed-up from multiple cores. Running address spaces on additional workers is a later extension, and the kernel interface is kept free of assumptions that would block it.

`futex` wait and wake are scheduler operations. Thread-local storage is the `fs_base` field.

### Signals

- Pending signals are checked whenever `run_slice` regains control from a region or the interpreter, and after every system call.
- Delivery builds the standard x86-64 signal frame on the guest stack, or the alternate stack: saved registers, the floating-point save area, signal information and the return trampoline address the C library supplied. `rip` is set to the handler.
- `rt_sigreturn` loads the frame back, including any changes the handler made.
- The frame includes the 512-byte floating-point save image from milestone 1, in the format used when extended state saving is reported absent. Compilers use the SSE registers in ordinary integer code, so a handler that ran without saving them would corrupt whatever it interrupted.
- A signal that interrupts a blocking system call follows Linux restart rules: the call returns `EINTR`, or, where the handler was installed with the restart flag and the call is restartable, `rip` is moved back over the `syscall` instruction so the call runs again after the handler.
- Faults from checked code and the interpreter carry the exact instruction address and fault address.
- Terminal interrupt characters are turned into signals by the terminal’s line discipline when the input message is processed, so `Ctrl-C` reaches a busy process within one yield interval.

### Host operations

A system call that needs an asynchronous browser API starts the operation through an import, records an operation number, and blocks the task. The completion handler, running between slices, writes the result into kernel state and makes the task runnable.

### Deterministic mode

Slices end on budget alone, time is virtual, random bytes come from a seed, and host operations complete in a recorded order. Tests and bug reproduction use this mode.

## Kernel

The kernel implements the x86-64 Linux system call interface: the same numbers, argument conventions, structure layouts and error codes. It is JavaScript in `src/linux/` and runs unchanged in Node for tests and tools.

### Subsystems

| Subsystem | Contents |
| --- | --- |
| Tasks and processes | Process and thread identifiers, parent and child links, process groups, sessions, exit and wait, credentials fixed to one user |
| Address spaces | Mapping list, permission table, program loading, memory pool |
| Files | Descriptor tables, open file descriptions shared across `fork` and `dup`, flags, positions |
| Virtual filesystem | Mount table chosen by the host. Back ends: image (read-only, content-addressed), overlay (writable), memory, process information, devices, pseudo-terminals, host data |
| Pipes and local sockets | In-kernel buffers with wait queues |
| Terminal | Pseudo-terminal pairs, line discipline, `termios`, window size, foreground process group, job control signals |
| Signals | Actions, masks, pending sets, frames, default actions, alternate stacks |
| Time | Clocks, sleeps, interval timers, timeouts for polling calls |
| Polling | `poll`, `select`, `epoll` over one readiness interface that every file type implements |
| Futex | Wait queues keyed by address space and address |
| Network | Socket layer with routing per socket: loopback in the kernel, external through a host network object |
| Program loader | ELF executables, interpreter loading for dynamic binaries, script `#!` lines, the initial stack and auxiliary vector |

### Rules

- **Structure layouts are defined once**, with size and offset assertions, for every structure that crosses the system call boundary.
- **An unimplemented system call returns `ENOSYS`** and is logged once by name. The log is the to-do list for compatibility work.
- **CPU identification is consistent everywhere.** The `cpuid` instruction, the auxiliary vector’s capability bits and `/proc/cpuinfo` all report the same feature set, with AVX absent.
- **The legacy vsyscall page is emulated.** Old binaries and some Java launchers call fixed addresses at `0xffffffffff600000`, `...400` and `...800` for `gettimeofday`, `time` and `getcpu`. Those addresses cannot be mapped in a 4 GB memory, so the run loop recognises `rip` in that page and performs the call and a return, as Linux does.
- **There is no vDSO.** The auxiliary vector omits it, and C libraries fall back to system calls for time. C libraries and the Go runtime parse a vDSO as a full ELF object, so a page of stubs would not do. Time calls are on the kernel's fast path, which is a direct call from translated code.
- **CPU identification has a defined table**, in `src/x86/cpu.js`: vendor GenuineIntel, family 6, highest leaf 4, cache descriptors in leaves 2 and 4, since glibc sizes its copy routines from them and refuses to run on an unknown vendor, SSE2 as the highest vector extension, and extended state saving reported absent.

### System calls by milestone

| Milestone | Added | Approximate count |
| --- | --- | --- |
| 1 | File I/O and metadata including the vectored forms, which musl's standard I/O uses, directories, `mmap` family with `mremap` and `madvise`, `brk`, signals setup and return, terminal `ioctl`s, pipes, `dup` family, `fcntl`, identity and process group calls, `fork`, `vfork`, `clone` with the fork-like and vfork-like flag sets that musl's process spawning uses, `execve`, exit, `wait4`, `kill`, `uname`, working directory, `arch_prctl`, `set_tid_address`, clocks, sleep, `getrandom`, `poll`, resource limits | 65 |
| 2 | File modification: unlink, rename, links, modes, ownership, times, truncate, sync. `select` variants, alternate signal stack, usage and times | 85 |
| 6 | Threads: `clone` with thread flags, `futex`, robust lists, scheduling calls. `epoll`, `eventfd`, `timerfd`, `signalfd`, positional I/O, `statx`, `statfs`, `msync`, `memfd_create`, `prctl`, extended attributes as empty, local sockets | 150 |
| 7 | Internet sockets: connect, bind, listen, accept, send and receive families, options, shutdown, names | 170 |

The first milestone's count is higher than the 40 in the plan. Forty covers a single static program. A shell with job control and pipelines needs about 65. At this revision about 60 calls are implemented for a single process; the process, signal and terminal calls are the remaining milestone 1 work.

### Network

Sockets are routed individually by address and port.

| Destination | Path | Milestone |
| --- | --- | --- |
| Loopback | In-kernel streams. Servers and clients inside the guest work with no network | 6 |
| Name resolution | Queries to the guest’s configured resolver address are answered by the kernel using DNS over HTTPS | 7 |
| External TCP | A WebSocket relay carrying byte streams. The development server includes one | 7 |
| Plain HTTP to hosts that allow cross-origin requests | `fetch`, with no relay | 7, optional |
| HTTPS through `fetch` | Not in the first release. The guest’s TLS would have to be terminated by the runtime with a certificate authority the guest trusts, which is how WebVM does it | Later |

## Images, sidecars and tools

An image is a directory of static files: a manifest, content-addressed blobs, packs of small files, and sidecars. The image builder, a Node program sharing `src/` with the engine, produces it from a container image, and the runtime consumes it with plain HTTP requests.

### Image layout

| Path | Contents |
| --- | --- |
| `manifest.json` | Every path with type, mode, owner, times, size, content hash and link target. Also the image’s command, environment and working directory, taken from the container configuration |
| `blobs/<hash>` | File contents for files above a size threshold. Very large files are split into fixed-size chunk files, so hosts without range requests work. Gzipped, each chunk on its own |
| `packs/<hash>` | Many small files concatenated, kept small enough to fetch whole. The manifest maps each small file to a pack, offset and length in the unpacked contents. Gzipped |
| `bundles/<program hash>` | One pack of the files that program reads at start-up |
| `translations/<translator version>.gz` | Regions lifted while commands ran in the image's shell when it was built, in the translation cache's records; the page preloads them once its shell is at its prompt |
| `sidecars/<translator version>/<file hash>.u` and `.c` | Unchecked and checked region modules for one executable or library, from static discovery (not built yet) |

Packs exist because a file per request is slow when a program opens hundreds of small files. Small files are grouped by directory, so reading one Python package fetches one pack.

### Storage at run time

| Layer | Backing | Notes |
| --- | --- | --- |
| Image | HTTP, cached by the browser and in origin-private storage | Read-only |
| Overlay | Origin-private file system | Copy-up on first write, whiteouts for deletions. Clearing it resets the system |
| Translation cache | Origin-private file system | Run-time translations, one file per translator version, written when idle; a region is used where memory holds the bytes it was lifted from |

### Image builder

1. Read a container image from an OCI layout or archive, without needing Docker at build time.
2. Flatten the layers and write the manifest, blobs and packs.
3. For every ELF file with executable code, discover functions and translate.
4. Apply recorded profiles: add regions for hot resume addresses, write start-up bundles, and order regions by heat.
5. Write sidecars, both variants.

### Static discovery

The builder finds code from the entry point, exported and local symbols, the unwind tables, initialisation arrays and linkage stubs, then follows direct jumps and calls and recovers jump tables.

A wrong guess cannot cause wrong execution. A sidecar region is used only when execution arrives at exactly its entry address, in a page still equal to the file. Decoding from that address is what a real processor would do. A guessed region that is never reached this way is unused bytes and nothing more.

### Size budget

Translated code is larger than the x86 it came from, and there are two variants. The expansion factor is measured at milestone 3. Until then the working rules are:

- The checked variant is a separate file, fetched only when a process installs a fault handler. That system call ends the current slice so no unchecked code remains on the stack, and the process runs in the interpreter, which is always checked, until the checked variant is installed.
- Small binaries get full coverage. Large ones get the functions profiles show are used, and the rest is translated at run time or interpreted.
- Sidecars are served compressed.

### Before the image format exists

Milestones 1 to 4 run from a tar archive unpacked into the in-memory filesystem. The image format replaced it in step 5.4 (`src/linux/imagefs.js`, `tools/lib/image.js`).

### Development server

| Function | Behaviour |
| --- | --- |
| Static files | Serves the repository and an image directory. A Node program with no dependencies |
| Sidecar on demand | A request for a missing sidecar translates the file, stores the result and returns it |
| Profile intake | Accepts interpreter records and merges them per file hash |
| Relay | WebSocket to TCP for guest networking |

### Versioning

The translator version is a hash of the translator’s code generation rules and the CPU record layout: in practice, of the source of every module translated code depends on (`TRANSLATOR_FILES` in `src/translate.js`, which a test keeps equal to its imports). It is part of every sidecar path and names the translation cache's file. The runtime refuses a region module whose version differs from its own.

## Testing

Every layer is compared automatically against something already trusted. The harnesses are built in the first milestone and gate every merge.

Built so far, and run in CI:

| Tool | Compares | Reference |
| --- | --- | --- |
| `tools/verify-decode.js` | Instruction boundaries over every executable section of a directory of binaries | `objdump -d`, with its known presentation differences classified |
| `tools/verify-run.js` | Exit status or signal, standard output and standard error, for a list of cases or a directory of programs | The same program run natively, or results recorded with `--record` |
| `tools/lockstep.js` with `tools/native/stepper.c` | General registers, defined flags, xmm, MXCSR and x87 after every instruction | The processor, single-stepped under `ptrace` |
| `npm test` | Decoder fields, instruction semantics, memory, x87 | Hand-checked values |

| Layer | Reference | Method |
| --- | --- | --- |
| Interpreter, whole programs | A real processor | Lockstep. Start a static, single-process test binary natively under `ptrace` and stop at its first instruction. Copy its registers and all mapped memory into the interpreter. Single-step both and compare registers and defined flags after each instruction |
| Interpreter, per instruction | A real processor | For each instruction form, generate random operands, flags and memory, execute natively and interpreted, compare all defined state. Includes x87 and SSE. x87 transcendental results are compared within a tolerance, since real processors do not round them identically |
| Translator | Interpreter | Run a region from the same starting state both ways and compare registers, flags, written memory and exit status. The sign and payload of generated NaN values are masked |
| Address translation | Expected values | Direct tests of the bias, truncation and trap behaviour, since lockstep does not exercise them |
| Each pass | Translator with the pass off | Same comparison, one pass enabled at a time |
| Checked variant | Unchecked variant and the interpreter | Same results on valid accesses. An exact fault record on each invalid one |
| Kernel | Linux | A conformance suite of small programs run natively and on the kernel, comparing return values, error codes and structure contents |
| System | Expected output | BusyBox’s test suite, then subsets of the CPython and git suites, in all three browser engines through an automated browser runner |
| Soak | Itself | Long random shell workloads in deterministic mode, run twice, compared for identical output and process trees |

### Lockstep details

- Starting from a snapshot of the native process makes addresses, stack contents and the auxiliary vector match.
- A native process has its stack and mappings far above 4 GB. Lockstep therefore uses the sparse memory back end. Lockstep tests instruction semantics. It does not test address translation, which has its own row above.
- The vDSO entry is removed from the native process's auxiliary vector at the first stop, so neither side runs vDSO code.
- Instructions whose results depend on the machine are not compared. After the native side executes `cpuid`, `rdtsc`, `rdrand` or `xgetbv`, its results are copied to the interpreter.
- Lockstep programs run with asynchronous signals blocked and do not fork. Signals, process creation and pipelines are tested by the conformance suite and by output comparison.
- At a system call, the native result and any memory the kernel wrote are copied to the interpreter. Written memory is found with the kernel's soft-dirty page tracking. Lockstep therefore tests instructions, and the conformance suite tests the kernel.
- Test binaries are static and built against musl, which has no code paths selected by processor features, so the native run never enters AVX code.
- GitHub’s standard Linux runners are x86-64 and allow `ptrace`, so no special machine is needed.

### Performance tracking

The benchmark set runs on every merge to the main branch in one pinned browser version, and results are stored per commit: time to first prompt, `ls` cold and warm, a 1,000-iteration process-spawning loop, gzip, a CoreMark-style loop, the Python script, and memory per idle shell. Translated code size per x86 byte is tracked alongside.

## Accepted limitations

These are behaviours that differ from real Linux on a real processor and that the first release accepts. Each is a deliberate trade, and tests that expect the Linux behaviour are marked as expected failures. The four rows for unchecked address spaces do not apply as built: every address space is checked (step 6.9).

| Limitation | Applies to | Why accepted |
| --- | --- | --- |
| A bad memory access faults only in the first 64 KB or beyond the end of the memory. Writes to read-only data, accesses to inaccessible guard ranges and to unmapped holes succeed silently | Unchecked address spaces, which are those with no fault handler and no writable code | Enforcing it costs every program the checked-mode overhead. The strict setting enforces it everywhere |
| A thread stack overflow can overwrite a neighbouring mapping instead of crashing | Unchecked address spaces | Same |
| A stray write into a read-only code page is not noticed, and translations of that page go stale | Unchecked address spaces | Same. Only an already faulty program is affected |
| When an unchecked process is killed by a trap, the fault address and register state are not exact | Unchecked address spaces | Nothing runs to inspect them |
| Flags seen by a signal handler after a fault may be stale | All | Keeping them exact would defeat flag elimination |
| The sign and payload of a NaN produced by an invalid operation depend on the host processor | All | WebAssembly leaves them unspecified. Results are repeatable on one host architecture, not across them |
| Floating-point exception flags are not recorded, and unmasked floating-point exceptions do not trap | All | WebAssembly does not expose them |
| Shared file mappings are not live between processes, nor against `read` and `write` in one process, until `msync` | All | Needs write tracking |
| A file mapping is read in full when mapped | WebAssembly back end | There are no page faults to fill it lazily |
| One object cannot be mapped both writable and executable at two addresses | All | The views would not alias |
| Shared anonymous mappings above 16 MB are refused | All | Synchronising them costs time proportional to size |
| Guest threads do not run in parallel | All | Parallel threads would break x86 memory ordering on ARM hosts |
| Each process is limited to 4 GB of address space, and the number of processes to what the browser allows in memories | All | Decided. See experiment 7 |

## Milestones

The milestones keep the plan's order with one change: the experiments of milestone 0 now run after milestone 1, just before the work they decide, because milestone 1 needed none of them. Durations are engineer-weeks and are estimates. Each milestone is broken into pull-request-sized steps in [the plan](../plan/plan.md).

| # | Milestone | Scope | Done when | Weeks | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | Interpreter and kernel, in Node | Decoder. Integer, SSE2 and x87 interpreter with `fxsave` and `fxrstor`. About 65 system calls. Processes, pipes, signals with floating-point frames and restart rules. Writable in-memory filesystem. Terminal and job control. Lockstep, bulk run and decoder harnesses. Per-instruction vectors | Static BusyBox runs shell pipelines and scripts with output identical to native. The lockstep set shows no divergence | 7 to 10 | Done |
| 0 | Experiments | Nine experiments, listed below, in Node and Chromium here, and in Firefox and Safari by hand | Each has a number and a decision | 1.5 to 2.5 | Done in Node and Chromium, see experiments.md. Firefox and Safari remain, by hand |
| 2 | Shell in a browser tab | WebAssembly memory back end with its runtime area. Run loop with slices and yields in a worker. Host API. A terminal page. Development server. Browser test runner. System call tracing and a crash report format | Interactive session with pipelines, job control and `Ctrl-C` in Chromium. The bulk run cases pass in the browser runner. First-prompt time and download size recorded | 3 to 4 | Done: prompt 0.3 s after the page opens in Chromium, 2.3 MB image, all 47 bulk cases pass in the browser runner |
| 3 | Baseline translator | WebAssembly encoder, region module format, lazy instantiation, lookup, invalidation, interpret-one helper, nested dispatcher, translator worker. One block per region. Region against interpreter harness | Every bulk run case passes with translation on, and the region harness is clean. Dynamically linked programs run translated. Code expansion factor measured | 4 to 6 | Not started |
| 4 | Fast translator | Multi-block regions, passes marked 4, tail-call linking, call mapping with depth limit, inline caches, host stack suspension if experiment 9 selects it, the call sequence experiment 8 selects | gzip and the CoreMark-style loop within 4 times native. In the Python benchmark, under 2 percent of guest instructions are interpreted after warm-up | 6 to 9 | Steps done (plan); the Python benchmark waits for milestone 6's distributions |
| 5 | Images and prebuilt translations | Image format with packs and bundles, image builder with static discovery, translation cache, warm process slots | The Python benchmark meets its target with image files already in the browser's HTTP cache and no run-time translation. The spawn benchmark meets its target | 4 to 6 | Steps done, with translations from runs instead of static discovery and bundles left open (plan); the Python benchmark waits for milestone 6's distributions |
| 6 | Real distributions | Threads on one worker, `futex`, `epoll`, shared anonymous memory, checked variant with check elimination, checked stores for writable code, x86-64-v2 instructions, reservations, overlay storage | Stock Alpine and Debian images run Python, git and a Go program at checked-mode speed that is measured and reported. A Java hello-world program starts and finishes, with no speed target | 7 to 12 | Steps done (plan), with every address space checked instead of an unchecked and a checked variant; overlay storage is milestone 7's persistent overlay |
| 7 | Network and persistence | Loopback, name resolution, relay, persistent overlay | `curl`, `git clone` over HTTPS through the relay, and package installation work. Files written in one session are present after a reload | 3 to 5 | Done (plan): the deployed page offers Alpine and Debian and installs packages through a relay on the visitor's machine |

The total was 36 to 56 engineer-weeks. JavaScript removes the runtime module work from milestone 2 and shortens milestone 6's kernel work, and milestone 1 is about half done, so about 31 to 49 weeks remain.

### Benchmarks with targets

| Benchmark | Definition | Target |
| --- | --- | --- |
| Python | A script that computes the 30th Fibonacci number by naive recursion, run with the image's stock Python. Native time N is measured on the same machine | At most 4 times N, plus 0.3 seconds for start-up |
| Spawn | A shell loop that runs `/bin/true` 1,000 times | At most 5 times native time |
| Compute | gzip of a fixed 10 MB file, and a CoreMark-style loop | At most 4 times native |
| First prompt | Cold tab, empty cache, on a fixed network profile | Budget set at milestone 2 |

The 4 times figure for Python is a target the design does not yet justify. It depends on the call sequence chosen in experiment 8 and on how browsers optimise an interpreter loop, which experiment 4 measures. If those results are poor, this target is revised before milestone 4, not after. Measured in step 8.2 (`tools/bench.js`): one cold run of `fib(30)` is about 60 times native and a warm one about 45, nearly all of the rest in translated code, so 4 times is not reachable with code translated an instruction at a time as it is now. The target is now to keep the benchmark in CI's output and lower it step by step; a new figure is set when a design for faster translated code (register allocation across regions, fewer flag computations) is planned.

### Experiments in milestone 0

Experiment 7 runs first, because its result can change the memory design.

| # | Question | Decides |
| --- | --- | --- |
| 1 | Cost of an indirect tail call through a table, within one instance and across instances, and time to compile modules that use it, per engine | Linking scheme |
| 2 | Cost to compile a module once and instantiate it in many address spaces, with a passive element segment and an imported table. How many instances and tables can exist, and table size limits. In Safari, whether code is still shared when memories differ in kind | Regions per module, warm slot policy |
| 3 | Stack depth available for real calls in the baseline tier, and cost of the return check | Call depth limit |
| 4 | A realistic interpreter loop of several hundred kilobytes: as one function with a loop around a switch, and as one region per handler linked by tail calls. Time until optimised code runs and steady-state speed, per engine, given that engines may not replace a running frame | Region size limit, handling of interpreter loops |
| 5 | Catching a memory trap and re-entering the same instances. Telling it apart from stack overflow and from a kernel panic. A trap inside a helper | Fault handling in unchecked code |
| 6 | Cost of a call from a region into a JavaScript import and back, and of JavaScript reading and writing guest memory through typed-array views, against the same work inside WebAssembly | Which helpers stay in JavaScript and which are generated as WebAssembly |
| 7 | How many memories with a 4 GB maximum can exist at once in each engine, what happens at the limit, the cost to create and zero them, and when they are released | Process limit, pool size, whether small processes must share a memory |
| 8 | The full call and return sequence in four variants, and the cost of memory 1 against memory 0 | Region function signature, where the CPU record lives |
| 9 | Cost of suspending and resuming a deep stack with JavaScript Promise Integration, and the share of instructions interpreted after an unwind in a prototype | Whether slice ends and blocking calls suspend or unwind |

### Decision points

- **After milestone 0:** linking scheme, helper placement, process limit, call sequence and suspension are fixed, or the affected sections of this spec are revised. The Python target is confirmed or revised.
- **After milestone 3:** the code expansion factor sets the sidecar coverage policy.
- **After milestone 4:** the first real speed numbers.
- **After milestone 6:** checked-mode speed is the real speed for every Go and Java program, since their runtimes install fault handlers. If it is far from unchecked speed, check elimination gets another round before anything else.

## Review record

The spec has been reviewed twice and then revised once for the move to JavaScript. The two reviews were made before anything was built, so their findings come from reasoning and published sources.

### Third revision, plain JavaScript

Made after the decoder, the reference interpreter, a single-process kernel and the three verification harnesses were built in JavaScript and measured. Results on that date: the decoder agrees with `objdump` on 178.6 million instructions in 1,886 binaries; all 272 BusyBox applets and 765 of 871 programs in `/usr/bin` give output identical to native, through Ubuntu's own dynamic loader and glibc; and lockstep matches the processor on every instruction of the five test programs, 4 million instructions in all, including x87 in all rounding modes.

| Change | Sections |
| --- | --- |
| Rust replaced by plain JavaScript for every component. The runtime module, guest-access lowering and the threads-style build are removed. Experiment 6 now measures import call cost instead | Decisions, Runtime structure, Experiments |
| Shared memory and cross-origin isolation are no longer required | Browser floor, Hosting |
| The kernel may touch any address space. Blocking calls are retried by moving `rip` back over `syscall` | Blocking and crossing address spaces |
| Two guest memory back ends behind one interface: sparse 64-bit for lockstep, biased 32-bit WebAssembly for the browser | Guest memory back ends |
| The interpreter's registers are a view of the CPU record. Flags are eager in the interpreter and lazy only in translated code | CPU state and flags |
| The project's own decoder replaces `iced-x86`. x87 is exact BigInt arithmetic | Interpreter, Floating point |
| The vsyscall page is emulated. The `cpuid` table is defined | Kernel |
| Milestone 0 moves after milestone 1. Milestone status and estimates updated | Milestones |

### Second review, independent

A separate reviewer read the spec without the first review's conclusions and returned eighteen findings. All were accepted. Sixteen changed the text and two are recorded as risks.

| # | Finding | Severity | Change |
| --- | --- | --- | --- |
| 1 | Every non-normal exit unwound the whole host stack, and single-entry regions cannot be resumed mid-function, so one cold callee or one blocking call left the calling functions interpreted | Blocker for speed | Interpret-one is a helper call. Untranslated targets run in a nested dispatcher. Slice ends and blocking calls suspend the host stack where experiment 9 supports it |
| 2 | Lockstep could not work as written: native addresses are above 4 GB, the vDSO diverges, undefined flags differ by vendor, and system call side effects were unspecified | High | Sparse memory back end for lockstep, a separate address translation test, vDSO removed, undefined-flag masks, `rcx` and `r11` handling, soft-dirty tracking, signals excluded from lockstep, tolerance for x87 transcendentals |
| 3 | Self-modifying code was unsound: writes to writable code went unnoticed, the interpreter cache had no invalidation, entry guards miss changes mid-region, and jump table data was not tracked | High | Checked stores for any address space with writable code, store checks in the interpreter, jump table dependencies, and dual mappings refused |
| 4 | Chrome may allow only about 100 large memories per tab, and pooled slots use them up | High, open | Experiment 7 runs first and measures the failure mode. Small pool. A shared-memory fallback is named but not designed |
| 5 | Kernel operations that cross address spaces were undefined, and the stack model was stated two ways | High | The current-address-space rule with a table of crossings, the exec handoff, and one stack model |
| 6 | Milestone exit tests could not be met: vectored I/O, `clone`, `mremap` and `madvise` were too late, Python needed dynamic loading before it arrived, targets had no numbers, milestone 1 was too short, Java was unrealistic, session restore had no design | High | System calls moved to milestone 1, dynamic loading to milestone 3, benchmarks defined, estimates raised, Java reduced to starting, session restore made a non-goal |
| 7 | The 4 times goal is doubtful for call-heavy code given the cost of the call sequence | High, open | The cost is stated, register reload is made explicit, and experiment 8 measures four variants. The Python target is marked as unjustified until then |
| 8 | Direct linking of linkage stubs cannot be done in a prebuilt sidecar | Medium | Sidecars use an inline cache. Direct linking is for run-time translations only |
| 9 | Mapping semantics had silent gaps: shared anonymous memory across `fork`, zeroing, reservations, large file mappings, fixed addresses above 4 GB | Medium | Shared anonymous memory synchronised at task switches, mapping rules added, the rest listed as accepted limitations |
| 10 | Signal frames lacked floating-point state until milestone 6, and system call restart was missing | Medium | Both in milestone 1 |
| 11 | SSE through WebAssembly is not bit-exact: NaN sign and payload, exception flags, and modes beyond rounding | Medium | One non-default `mxcsr` bit that forces the interpreter, and the rest listed as accepted limitations and masked in tests |
| 12 | Unchecked mode differs from Linux in more ways than stated, and the switch to checked mode was unspecified | Medium | The accepted limitations table and the switching procedure |
| 13 | Slot reuse and immutable globals left cases undefined: a file at a different address, restoring stubbed slots, a file mapped twice, table growth, hashes for new files | Medium | Each case specified under region modules and the memory pool |
| 14 | Trap handling did not separate guest faults from stack overflow and kernel panics, or cover traps in helpers | Medium | Three cases in the run loop, a rule for imports, and depth measured in the baseline tier |
| 15 | Python's loop as one function depends on browser tiering that was not examined | Medium | Experiment 4 widened, with a per-handler alternative. The milestone 4 test now measures interpreted share instead of function count |
| 16 | A vDSO made of stubs would not parse, and CPU identification needed real values | Medium | No vDSO. A defined `cpuid` table |
| 17 | Static-only hosting contradicted the relay, shared buffers are rejected by some browser APIs, and no browser floor was given | Low | Relay named as the exception, a host copy rule, and the browser floor table |
| 18 | Partial flag updates, flag elimination against faults, `pause`, system calls that must take the slow path, undecodable bytes | Low | Each specified in the CPU state, interpreter and translator sections |

The reviewer could not verify several browser behaviours, and they remain assumptions until milestone 0: the current limit on live memories in each engine, whether memories other than the first get guard-page bounds checks, whether Safari compiles code separately per kind of memory, whether engines can replace a running baseline frame with optimised code, and table size limits.

### First review, by the author

The review found sixteen problems in the earlier design and in the first draft of this spec. Thirteen are corrected in the text above and three remain open. The review was done by the spec’s author against the design, the plan and the WebVM research notes in the repository. Nothing has been built or measured, so every finding is from reasoning, and a second reviewer would be worthwhile before milestone 1 starts.

#### Corrected in this spec

| # | Problem | Severity | Correction | Section |
| --- | --- | --- | --- | --- |
| 1 | The design treated one translation as usable by every process. An instance is bound to one memory, so each process needs its own instances | High | Modules are compiled once and instantiated lazily per address space, with warm slots to avoid repeat instantiation | Runtime structure, Region modules |
| 2 | Rust code cannot address a second memory, so the interpreter and kernel had no way to reach guest memory | High | A post-link step lowers guest access functions to loads and stores on memory 1 | Runtime structure |
| 3 | A second instance of the runtime module would re-initialise shared data and erase kernel state | High | The runtime is built as multi-threaded WebAssembly is, with one-time initialisation and a stack per instance | Runtime structure |
| 4 | Mapping guest calls to real calls could overflow the browser’s stack under deep recursion and lose register values | High | A call depth limit, with fallback to the run loop | Translator |
| 5 | The return check compared only the return address. A slice-end exit in a recursive callee could be mistaken for a return | Medium | The check also requires normal exit status | Translator |
| 6 | The design did not say how one worker stays responsive to input, timers and network while it runs guest code | High | A slice-and-yield loop, with host operations completing between slices | Run loop |
| 7 | Guest threads on separate workers would break x86 memory ordering on ARM hosts | High | Threads run on one worker in the first release | Run loop |
| 8 | x87 was deferred, but musl needs it to format floating-point numbers | Medium | Software x87 in milestone 1 | CPU state, Milestones |
| 9 | A stack at the top of the address space would force every memory to full size, and rapid process creation could exhaust the browser’s memory reservations | Medium | Bottom-up layout and a memory pool | Address space |
| 10 | Jump tables turned into switches on the index were unsound if the pattern was misread | Medium | Switch on the index only with a recognised bounds check, otherwise on the target address with a general default | Translator |
| 11 | Procedure linkage stubs were treated as ordinary indirect jumps. WebVM’s authors name removing them as a key optimisation | Medium | Stub devirtualisation pass | Translator |
| 12 | One request per file is slow for programs that open hundreds of small files, and some static hosts lack range requests | Medium | Packs for small files, chunk files for large ones | Images |
| 13 | The plan’s estimate and system call counts were too low, and its Python target ignored download time | Medium | 31 to 48 engineer-weeks, about 60 calls in milestone 1, and the Python test is stated with a warm HTTP cache | Kernel, Milestones |

#### Open after the first review

| # | Problem | Why it is open | When it is settled |
| --- | --- | --- | --- |
| 14 | Sidecar size. Two variants of translated code for every library could be many megabytes | The expansion factor is unknown until code is generated | Milestone 3 measurement, then the coverage policy |
| 15 | A process with no fault handler does not crash on a bad access outside the null page, and its translations go stale if it overwrites its own code by accident | Enforcing this everywhere costs the checked-mode overhead for every program | Accepted for now. The strict setting exists for those who need exact behaviour |
| 16 | Shared writable file mappings between processes are not live, which affects programs such as SQLite when several processes share a database | A correct version needs either shared guest memory regions or write tracking | Revisit when a target program needs it |

#### Assumptions the experiments must confirm

Findings 1 to 4 and 9 rest on browser and toolchain behaviour that has not been tested here: instantiation cost, the multi-threaded build mode combined with guest access lowering, stack depth, and how many large memories can exist. Experiments 2, 3, 6 and 7 cover them. If experiment 6 fails, the runtime structure section needs redesign before anything else proceeds.

#### Gaps in coverage

- **Download budget.** The goal says a cold start downloads little, with no number. A target for compressed bytes to first prompt should be set once the engine's size is known at milestone 2.
- **Diagnostics.** The spec defines a missing-system-call log and deterministic replay, but no tracing of guest system calls or a crash report format. Both are small and belong in milestone 2.
- **Earlier documents.** The design and plan still describe processes on separate workers, shared-buffer pipes and a 40-call first milestone. This spec replaces those parts.
