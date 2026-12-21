// The engine worker: loads the image, runs the shell on a terminal and
// passes bytes to and from the page.
//
// Messages in:  {type: 'start', image: URL, translate, rows, cols}, {type: 'input', data: string},
//               {type: 'resize', rows, cols}
// Messages out: {type: 'output', data: Uint8Array}, {type: 'status', text},
//               {type: 'stats', instructions, translated, ms (spent running guest code),
//                 lifted (regions lifted in this visit), cached (loaded from earlier visits), saved (for later ones)},
//               {type: 'crash', report} (see src/linux/diagnostics.js), {type: 'exit', result}

import { startShell } from '../src/shell.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { Translator } from '../src/translate.js';
import { openTranslationCache } from './translation-cache.js';

let shell = null;
const enc = new TextEncoder();

self.onmessage = async ({ data: m }) => {
  if (m.type === 'start') {
    self.postMessage({ type: 'status', text: `loading ${m.image}` });
    let cache = null;
    try {
      const fs = await ImageFS.fromURL(m.image);
      // Translations from earlier visits; the shell runs without them if they cannot be had.
      if (m.translate) cache = await openTranslationCache().catch((e) => { console.warn(`translation cache: ${e.message}`); return null; });
      const translate = m.translate && new Translator({ onLift: cache?.onLift });
      shell = await startShell({ fs, rows: m.rows, cols: m.cols, translate, output: (b) => self.postMessage({ type: 'output', data: b }) });
    } catch (e) {
      self.postMessage({ type: 'status', text: `cannot load ${m.image}: ${e.message}` });
      return;
    }
    shell.kernel.onCrash = (report) => self.postMessage({ type: 'crash', report });
    const tr = shell.kernel.translator;
    const stats = setInterval(() => self.postMessage({ type: 'stats', instructions: shell.kernel.insns, translated: tr?.stats.insns ?? 0,
      ms: shell.engine.busyMs, lifted: tr?.stats.compiled ?? 0, cached: cache?.loaded ?? 0, saved: cache?.saved() ?? 0 }), 500);
    shell.done.then((result) => self.postMessage({ type: 'exit', result }),
      (e) => self.postMessage({ type: 'status', text: `engine error: ${e?.stack ?? e}` })).finally(() => clearInterval(stats));
  } else if (m.type === 'input') shell?.input(enc.encode(m.data));
  else if (m.type === 'resize') shell?.resize(m.rows, m.cols);
};
