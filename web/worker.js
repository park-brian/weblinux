// The engine worker: loads the image, runs the shell on a terminal and
// passes bytes to and from the page.
//
// Messages in:  {type: 'start', image: URL, translate, rows, cols}, {type: 'input', data: string},
//               {type: 'resize', rows, cols}
// Messages out: {type: 'output', data: Uint8Array}, {type: 'status', text},
//               {type: 'stats', instructions, translated, ms (spent running guest code)},
//               {type: 'crash', report} (see src/linux/diagnostics.js), {type: 'exit', result}

import { startShell } from '../src/shell.js';

let shell = null;
const enc = new TextEncoder();

self.onmessage = async ({ data: m }) => {
  if (m.type === 'start') {
    self.postMessage({ type: 'status', text: `loading ${m.image}` });
    const res = await fetch(m.image);
    if (!res.ok) { self.postMessage({ type: 'status', text: `cannot load ${m.image}: ${res.status}` }); return; }
    const image = new Uint8Array(await res.arrayBuffer());
    self.postMessage({ type: 'status', text: `image ${(image.length / 1e6).toFixed(1)} MB` });
    shell = startShell({ image, rows: m.rows, cols: m.cols, translate: m.translate, output: (b) => self.postMessage({ type: 'output', data: b }) });
    shell.kernel.onCrash = (report) => self.postMessage({ type: 'crash', report });
    const stats = setInterval(() => self.postMessage({ type: 'stats', instructions: shell.kernel.insns,
      translated: shell.kernel.translator?.stats.insns ?? 0, ms: shell.engine.busyMs }), 500);
    shell.done.then((result) => self.postMessage({ type: 'exit', result }),
      (e) => self.postMessage({ type: 'status', text: `engine error: ${e?.stack ?? e}` })).finally(() => clearInterval(stats));
  } else if (m.type === 'input') shell?.input(enc.encode(m.data));
  else if (m.type === 'resize') shell?.resize(m.rows, m.cols);
};
