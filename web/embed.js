// A terminal running the shell, for any page: the engine loads from wherever
// this module is served, the repository, the Pages site, or a CDN that
// serves the repository from GitHub, such as jsDelivr:
//
//   <div id="term" style="height: 400px"></div>
//   <script type="module">
//     import { mount } from 'https://cdn.jsdelivr.net/gh/park-brian/weblinux@main/web/embed.js';
//     mount(document.getElementById('term'));
//   </script>
//
// The image (a directory of the guest's files, src/linux/imagefs.js) is not
// in the repository; by default it comes from the Pages site, which allows
// any origin to fetch it.

import { Terminal } from './terminal.js';

/** The BusyBox image the Pages workflow publishes. */
export const DEFAULT_IMAGE = 'https://park-brian.github.io/weblinux/build/image/';

const STYLE = `
.term { font: 15px/1.25 ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace; white-space: pre; cursor: text;
  overflow: hidden; outline: none; background: #1e1e1e; color: #d4d4d4; padding: 4px 6px; box-sizing: border-box; }
.term .measure { position: absolute; visibility: hidden; }
.term div { height: 1.25em; }
.term .cursor { background: #d4d4d4; color: #1e1e1e; }
.term:not(:focus) .cursor { background: none; outline: 1px solid #d4d4d4; color: inherit; }`;

/**
 * Fill `element` with a terminal and start the shell in a worker.
 * @param {HTMLElement} element an empty element; its size sets the terminal's
 * @param {object} [opts]
 * @param {string|URL} [opts.image] the image's URL
 * @param {boolean} [opts.translate] run hot code as WebAssembly (default true)
 * @param {string|URL} [opts.relay] a WebSocket relay for connections out of the guest (tools/serve.js --relay); without one they fail
 * @param {boolean} [opts.reset] forget the files that earlier visits changed (they are kept in the browser, for each image)
 * @param {(text: string) => void} [opts.onStatus] progress and errors
 * @param {(stats: {instructions: number, translated: number, ms: number}) => void} [opts.onStats] every half second while it runs
 * @param {(report: object) => void} [opts.onCrash] a process was killed by a signal (src/linux/diagnostics.js)
 * @param {(result: object) => void} [opts.onExit] the shell exited
 * @param {() => void} [opts.onIsolate] the image has node, which runs many times faster in a page isolated from other origins, as this one is not (web/isolate.js)
 * @returns {{term: Terminal, worker: Worker, stop(): void}}
 */
export function mount(element, { image = DEFAULT_IMAGE, translate = true, relay = null, reset = false, onStatus = () => {}, onStats = () => {}, onCrash = (r) => console.error(r.text), onExit = () => {}, onIsolate = () => {} } = {}) {
  if (!document.getElementById('weblinux-style')) {
    const style = Object.assign(document.createElement('style'), { id: 'weblinux-style', textContent: STYLE });
    document.head.append(style);
  }
  const worker = moduleWorker(new URL('./worker.js', import.meta.url));
  const term = new Terminal(element, {
    send: (data) => worker.postMessage({ type: 'input', data }),
    onResize: (rows, cols) => worker.postMessage({ type: 'resize', rows, cols }),
  });
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'output') term.write(m.data);
    else if (m.type === 'status') onStatus(m.text);
    else if (m.type === 'stats') onStats(m);
    else if (m.type === 'crash') onCrash(m.report);
    else if (m.type === 'isolate') onIsolate();
    else if (m.type === 'exit') onExit(m.result);
  };
  worker.onerror = (e) => onStatus(`the engine failed to start: ${e.message ?? e}`);
  worker.postMessage({ type: 'start', image: new URL(image, location.href).href, translate, relay: relay && new URL(relay, location.href).href.replace(/^http/, 'ws'), reset, rows: term.screen.rows, cols: term.screen.cols });
  element.focus();
  return { term, worker, stop: () => worker.terminate() };
}

/**
 * A module worker running `url`. Browsers refuse a worker script from
 * another origin (a CDN), so then a same-origin blob imports it instead.
 */
function moduleWorker(url) {
  if (url.origin === location.origin) return new Worker(url, { type: 'module' });
  const src = URL.createObjectURL(new Blob([`import ${JSON.stringify(url.href)};`], { type: 'text/javascript' }));
  return new Worker(src, { type: 'module' });
}
