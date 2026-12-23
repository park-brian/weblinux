# weblinux

Run unmodified x86-64 Linux programs in a browser tab by interpreting them and,
later, translating hot code to WebAssembly. Plain JavaScript modules, no
dependencies, the same code in Node and the browser.

Status: decoder, reference interpreter, a multi-process Linux kernel, the
verification tools, a BusyBox shell in a browser tab, and a first translator:
hot blocks of integer and SSE code run as WebAssembly modules that call each
other directly (4x to 17x the interpreter on the benchmarks). See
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
| `src/linux/` | System calls (by kind in `calls/`), processes, signals, terminals, ELF loader, filesystems, images (`imagefs.js`), `/proc` (`procfs.js`) |
| `src/engine.js`, `src/shell.js` | The asynchronous run loop, and a shell on a terminal from an image |
| `src/translate.js`, `src/x86/lift.js`, `src/wasm/` | The translator: hot blocks to WebAssembly |
| `src/node/` | Node on the browser's own JavaScript engine: node's library, with its native bindings remade on this kernel's system calls |
| `web/` | The browser page: terminal screen model, terminal, engine worker, translations kept between visits, `embed.js` for other pages |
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
node tools/verify-run.js --translate --check --threshold 2 test/cases.json  # with nearly every block lifted
node tools/verify-run.js --translate --memory pool test/distro.json  # Python, git and perl from the host's distribution
node tools/verify-run.js --translate --memory pool test/runtimes.json    # Go, Java, Rust, Node and PHP programs
node tools/verify-run.js --translate --memory wasm test/compilers.json   # gcc, g++, rustc and go build (minutes)
node tools/lockstep.js -x build/programs/arith    # first instruction whose result differs from the CPU
node tools/bench.js                               # instructions per second, interpreted and translated
node tools/profile-run.js --interpreted -- CMD...  # where one program's run goes
```

The shell in a browser tab:

```sh
node tools/build-image.js        # build/image/ from /usr/bin/busybox (busybox-static)
node tools/build-image.js --from alpine.tar --out build/alpine   # or from a container (docker save, OCI layout)
node tools/wl.js --image build/alpine /bin/sh -c 'cat /etc/os-release'   # run from an image
node tools/build-translations.js build/image   # optional: translations made by typing commands, for first visits
node tools/build-node-lib.js build/node       # an image with node: run it on the browser's own engine
node tools/serve.js              # then open http://127.0.0.1:8080/
node tools/browser-shell.js      # the automated check: types into the page in Chromium (needs Playwright)
node tools/browser-shell.js --url https://park-brian.github.io/weblinux/web/   # the same against the deployed page
node tools/browser-node.js       # programs in Node in the page, against this machine's node
node tools/browser-run.js test/cases.json   # the bulk cases in Chromium, against native runs
```

The page lists the images in `build/` (the deployed one has BusyBox, Alpine,
Debian, Go and Node) under the terminal. Files you change are kept in the browser for
each image (`?reset=1` forgets them). To let the guest reach the network, for
`apk add`, `apt-get install`, `curl` or `git clone`, run the relay and pass it
to the page, the local one or the deployed one:

```sh
node tools/serve.js --relay      # then open http://127.0.0.1:8080/web/?relay=/relay
# or https://park-brian.github.io/weblinux/web/?relay=ws://127.0.0.1:8080/relay
```

In the Node image, `node` and npm run on the browser's own JavaScript engine,
in a worker for each process, with files, pipes, children and sockets from the
guest's kernel, and with HTTP requests to the outside made by the browser, so
`npm install` needs no relay. This takes a page isolated from other origins,
which `tools/serve.js` and `web/isolate.js` see to. A program that needs what
is still missing there (ciphers, key pairs, Brotli, addons that use V8's own API)
is started again with the guest's own node, translated, as is one run with
`WEBLINUX_NODE=guest`.

As a library, import `src/index.js` and call `runProgram({ path, argv, fs })` (or
`runProgramAsync`) with a `MemFS`, or `await startShell({ fs, output })` with
`fs = await ImageFS.fromURL(url)`.

## Use from a CDN

The engine is plain modules with relative imports, so any CDN that serves the
repository's files from GitHub can load it. With
[jsDelivr](https://www.jsdelivr.com/github):

```html
<div id="term" style="height: 400px"></div>
<script type="module">
  import { mount } from 'https://cdn.jsdelivr.net/gh/park-brian/weblinux@main/web/embed.js';
  mount(document.getElementById('term'));  // options: image, translate, onStatus, onStats, onCrash, onExit
</script>
```

`mount()` starts the engine in a worker (through a small `blob:` module, since
a page cannot start a worker straight from another origin) and loads the
BusyBox image from the Pages site, which serves it to any origin. Pass
`image` to use your own, the URL of an image directory (`tools/build-image.js`
makes one: a manifest, blobs and packs, fetched as files are read); it must be
served with CORS. `web/embed.html?from=<base URL>` is a page that does just this,
and `node tools/browser-shell.js --cross-origin` checks it from a second
origin. A branch URL such as `@main` is cached by the CDN for a while, so
pin a tag or commit (`@v0.1.0`, `@<sha>`) for a page others rely on.

[cdnjs](https://cdnjs.com) does not serve GitHub repositories directly: a
library is added by a pull request to
[cdnjs/packages](https://github.com/cdnjs/packages) with an auto-update
configuration that follows npm releases or git tags. It asks for an open
source license (MIT here), tagged releases or an npm package, and some
popularity (about 800 npm downloads a month or 200 GitHub stars, at the
maintainers' discretion).

## License

MIT, see [LICENSE](LICENSE). The BusyBox image the page loads is built from
Ubuntu's BusyBox binary, which is GPL-2.0.
