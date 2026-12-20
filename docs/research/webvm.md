# WebVM: what it has and what it teaches

Source: [leaningtech/webvm](https://github.com/leaningtech/webvm), shallow clone of
`main` at commit `2786589` (2026-12-18). Read on 2026-12-20.

This note looks at WebVM as prior art for the weblinux plan
([implementation plan](https://claude.ai/artifact/5r2gXhEgG5R8RgjFvp2E7F)). It is
not vendored into this repo.

## Summary

WebVM is a thin open-source front end (Apache 2.0) around **CheerpX**, Leaning
Technologies' x86-to-WebAssembly engine. **CheerpX itself is closed source.** The
repository contains no interpreter, JIT, kernel or filesystem code. What it does
show is:

- the public API surface of a working engine of this kind (devices, mounts,
  networks, console, callbacks), which is a useful reference for our `web` host
  layer;
- a complete pipeline from a Dockerfile to a streamable disk image;
- how browser constraints were handled in practice: cross-origin isolation,
  networking without sockets, persistence in IndexedDB.

For the engine itself, Leaning's blog posts are the only public material, and they
are summarised below.

## What is in the repository

| Path | What it is |
|---|---|
| `src/lib/WebVM.svelte` | The whole VM bring-up: devices, mounts, `CheerpX.Linux.create`, console wiring, run loop (≈380 lines) |
| `src/lib/network.js` | Network backends: loopback, Tailscale, BrowserPod, socket deferral until the user connects (≈560 lines) |
| `src/lib/workspace.js` | Moving files in and out of the VM from JavaScript |
| `src/lib/anthropic.js` | Claude integration: a `bash` tool and a computer-use tool driving the VM (≈840 lines) |
| `src/lib/*.svelte` | Sidebar UI: CPU/disk activity, networking, workspace, posts |
| `config_public_terminal.js`, `config_public_alpine.js`, `config_github_terminal.js` | Per-deployment config: disk URL and type, command, args, env, cwd, uid/gid, whether a display is needed |
| `dockerfiles/debian_mini`, `debian_large` | `i386/debian:bookworm` images used to build disks |
| `.github/workflows/deploy.yml` | Dockerfile → ext2 image → chunked static files → GitHub Pages |
| `serviceWorker.js` | Adds COOP/COEP headers when the host cannot |
| `nginx.conf` | Local serving with the same headers |
| `examples/` | Small C, Python, Node, Ruby, Lua programs copied into the image |
| `xterm/` | Vendored xterm.js |

The front end is SvelteKit with the static adapter, built with Vite. The npm
package `@leaningtech/cheerpx` (v1.5.4, 44 KB) contains no engine: its `index.js`
dynamically imports `https://cxrtnc.leaningtech.com/1.5.4/cx.esm.js` from
Leaning's CDN. Self-hosting that build needs a commercial licence.

## The CheerpX API as WebVM uses it

From `index.d.ts` in the npm package and `WebVM.svelte`:

```js
const block   = await CheerpX.CloudDevice.create("wss://disks.webvm.io/debian_….ext2"); // or HttpBytesDevice, GitHubDevice
const cache   = await CheerpX.IDBDevice.create(cacheId);
const root    = await CheerpX.OverlayDevice.create(block, cache);   // read-only image + writable IndexedDB layer
const web     = await CheerpX.WebDevice.create("");                 // files on the web server
const data    = await CheerpX.DataDevice.create();                  // in-memory, written from JS

const cx = await CheerpX.Linux.create({
  mounts: [
    { type: "ext2",   dev: root, path: "/" },
    { type: "dir",    dev: web,  path: "/web" },
    { type: "dir",    dev: data, path: "/data" },
    { type: "devs",   path: "/dev" },
    { type: "devpts", path: "/dev/pts" },
    { type: "proc",   path: "/proc" },
    { type: "sys",    path: "/sys" },
  ],
  networkInterface: routingNetwork,
});

const sendKey = cx.setCustomConsole((bytes, vt) => term.write(bytes), cols, rows);
cx.registerCallback("cpuActivity" | "diskActivity" | "diskLatency" | "processCreated", cb);
cx.setKmsCanvas(canvas, w, h);           // framebuffer for Xorg
while (true) await cx.run("/bin/bash", ["--login"], { env, cwd, uid, gid }); // returns { status }
```

Points worth copying or noting:

- **The kernel lives in the engine and the host is small.** JavaScript only
  supplies devices, a network object and a console. That matches our plan's
  "browser glue: TypeScript, kept thin".
- **The mount table is chosen by the host.** Pseudo filesystems (`proc`, `sys`,
  `devpts`, `devs`) are mount types, and storage back ends are devices. That is a
  clean split for our `kernel` virtual filesystem and the `web` storage back ends.
- **Console input is one key code per call** (`cxReadFunc(charCode)`), and output
  carries a virtual terminal number. VT 1 is the text console and VT 7 is the
  graphical display, and the host raises the canvas when VT 7 becomes active.
- **`run()` resolves with an exit status**, so the host restarts the shell in a
  loop and also runs helper commands (`cp`, `tar`, `chmod`) to move files.
- **There is no JavaScript access to the ext2 root.** To import a file, WebVM writes
  it to the `DataDevice` and runs `/bin/cp` inside the VM. To export one, it copies
  it into an `IDBDevice` mount and reads that from JS. Our kernel should expose
  read and write of the root filesystem to the host directly, because this
  workaround costs a process spawn per file.
- **Activity callbacks** (CPU busy/idle, disk latency) are cheap to provide and
  make the UI feel alive. They are worth having from milestone 2.

## Disk images

The `deploy.yml` workflow is the most reusable part of the repository:

1. `docker build --platform=i386` from a Dockerfile.
2. `docker inspect` to extract `Cmd`/`Entrypoint`, `Env` and `WorkingDir`. These are
   substituted into the JS config, so the image's own metadata decides what runs.
3. `fallocate` an image (750 MB default, 950 MB maximum for Pages), `mkfs.ext2 -r 0`,
   loop mount, `docker cp -a container:/ /mnt`.
4. `split -b 128k` into chunks named `….c000000.txt`, plus a `.meta` file holding
   the total size. The `.txt` suffix is there to get HTTP compression from GitHub
   Pages for free.
5. Write an `index.list` in every directory so the web file device can list
   directories over plain HTTP.

At run time there are three block back ends: `CloudDevice` (WebSocket to Leaning's
disk server, with fallback to HTTPS), `HttpBytesDevice` (byte-range requests on a
single file) and `GitHubDevice` (the 128 KB chunks). Blocks are fetched on
demand, and writes go to IndexedDB through `OverlayDevice`. Reset means clearing
that IndexedDB store.

For our design:

- Lazy block fetching with a writable IndexedDB overlay is proven to work at
  multi-GB scale. It is the fallback if content-addressed per-file fetching from
  `tools/imgbuild` turns out to be harder than planned.
- A block image cannot carry per-file sidecars such as prebuilt translations.
  Our plan's content-addressed files can: a translation is keyed by file hash.
  This is the main reason to keep our own image format rather than copy ext2.
- Taking command, env and cwd from the container's config is a small detail
  that `tools/imgbuild` should copy.
- The 128 KB chunk size plus `.meta` file is a known-good layout for static hosts
  with no range-request support.

## Browser requirements

- **Cross-origin isolation is required** (for `SharedArrayBuffer`). WebVM sets
  `COOP: same-origin`, `COEP: require-corp` and `CORP: cross-origin` in nginx, and
  for hosts like GitHub Pages it registers a service worker that rewrites every
  response with those headers and reloads the page once. The service worker has
  a workaround for redirected responses, which lose their URL when re-wrapped.
  We need the same thing from milestone 2, since the plan uses shared memory.
- Build target is ES2022.

## Networking

Browsers have no raw sockets, so CheerpX takes a network object composed from
parts the engine provides:

- `StreamNetwork` handles loopback, so servers on `127.0.0.0/8` work offline.
- `RoutingNetwork` picks a network per socket by protocol, address and port.
- `TailscaleNetwork` runs a userspace Tailscale client over WebSockets. The
  TCP/IP stack is lwIP compiled to the web with Cheerp.
- `PortalNetwork` (BrowserPod) is a hosted relay with a GitHub login.
- `FetchNetwork` turns HTTP/HTTPS connections to certain addresses into `fetch()`
  calls. To do this for HTTPS it terminates TLS itself, so WebVM installs a fresh
  CA certificate into the guest's `/etc/ssl/certs` (bundle plus hash symlink) on
  each connection.
- `DirectSocketsNetwork` uses the Direct Sockets API, available only to isolated
  web apps. `DummyNetwork` is a no-op.

Until a backend connects, a placeholder network **defers** socket creation: the
guest's `connect()` blocks while the UI asks the user, and fails only if they
decline. ICMP (`ping`) does not work.

For milestone 7 this confirms the plan's split: HTTP through `fetch`, and a relay
for raw TCP. It adds three details: route per socket rather than per process,
keep loopback local so servers work with no network, and if `fetch` is used for
HTTPS the guest must trust a CA the runtime controls.

## The engine, from public sources

No CheerpX source is available, but Leaning has published these facts:

- **Tiers:** a fast interpreter runs cold code and records the structure of hot
  code, and a JIT turns hot x86 into new WebAssembly modules at run time. It
  handles self-modifying code, threads and multiple processes.
  ([WebVM launch post](https://labs.leaningtech.com/blog/webvm-server-less-x86-virtual-machines-in-the-browser),
  [CheerpX 1.0](https://labs.leaningtech.com/blog/cx-10))
- **The kernel is not Linux.** CheerpX implements Linux syscalls itself, in C++,
  compiled with Cheerp to JS and Wasm. That is the same choice as our plan, which
  puts the kernel in Rust in the same module.
- **32-bit only.** All images are `i386`. 64-bit and ARM are listed as future
  work, and the 1.0 post notes that most Docker Hub images are 64-bit. Our plan
  targets x86-64 from the start, which is a real difference. It also means
  CheerpX's speed numbers do not carry over directly: on x86-64, more registers
  and 64-bit arithmetic change the cost of translation.
- **Speed:** about 5 to 10 times slower than native for complex programs, and 2
  to 3 times for some optimised binaries. Integer code is better optimised than
  floating point and SIMD. Our milestone 4 target of within 4 times native on gzip
  and a CoreMark-style loop is ambitious, but consistent with their best case.
- **Indirect jumps and the stack.** Leaning found that chains of a few thousand
  indirect jumps overflow the browser stack if each one is a call. Their answers:
  turn jumps that always reach one target (for example PLT stubs) into direct
  control flow, call compiled targets directly and resolve the rest through a
  helper, and tune for well-behaved call stacks while still allowing `ret` to an
  arbitrary address. They concluded that **Wasm tail calls are required**.
  ([Extreme WebAssembly 1](https://labs.leaningtech.com/blog/extreme-webassembly-1-pushing-browsers-to-their-absolute-limits),
  [Extreme WebAssembly 2](https://labs.leaningtech.com/blog/extreme-webassembly-2-the-sad-state-of-webassembly-tail-calls))
- **Engine quirks they hit (2020):** V8's baseline compiler did not support tail
  calls and silently fell back to the optimising compiler, adding latency.
  Firefox and Safari had no tail calls at the time. Tail calls have since shipped
  in all three engines, but the baseline-compiler behaviour is a reason to measure
  compile latency per engine, not only run speed.
- **Disk:** ext2 images up to 2 GB, loaded on demand and cached in IndexedDB.

## What this means for the weblinux plan

1. **Experiments 1 and 3 are confirmed as the right questions.** Tail calls through
   a table and the stack depth of real calls are exactly what Leaning ran into.
   Experiment 1 should also record the time to compile a module that uses
   `return_call_indirect` on each engine, not just the speed of the chain.
2. **Add devirtualisation of fixed-target indirect jumps** (PLT stubs, GOT loads
   that never change) to the `opt` passes. Leaning names it as a key optimisation,
   and it is not in our list.
3. **Keep the host API close to CheerpX's shape**: devices, a mount table, a
   network object, a byte-oriented console with VT numbers, `run()` returning a
   status, activity callbacks. It is a known-workable boundary. Add direct root
   filesystem read and write for the host, which CheerpX lacks.
4. **Cross-origin isolation from milestone 2**, with a service worker fallback
   like `serviceWorker.js` so the demo can be hosted on GitHub Pages.
5. **Image builder:** follow `deploy.yml` for the Docker side (platform build,
   `docker cp -a`, extracting `Cmd`/`Env`/`WorkingDir`), but output
   content-addressed files instead of a block image, so translations can sit
   beside the binaries they belong to. Keep a block-image path as a fallback.
6. **Networking (milestone 7):** a routing network, loopback that works offline,
   sockets that wait for the user to connect, and a guest CA if HTTPS goes through
   `fetch`.
7. **The 64-bit target is where weblinux differs.** CheerpX does not run x86-64
   binaries. Other projects that do (for example container2wasm, which runs a
   full emulator such as Bochs compiled to Wasm) emulate a whole machine rather
   than translating user code, and this note did not measure them. That is both
   the risk and the point.

## Not checked

- The engine's behaviour was not measured. Nothing was built or run here.
- The Alpine/Xorg image is built from a separate repository
  ([leaningtech/alpine-image](https://github.com/leaningtech/alpine-image)),
  which this note did not read.
- The CheerpX licence (in the npm package's `LICENSE.txt`) forbids hosting a copy
  of the engine without a commercial licence. It places no limit on reading
  WebVM's Apache-licensed front end.
