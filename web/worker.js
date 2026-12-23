// The engine worker: loads the image, runs the shell on a terminal and
// passes bytes to and from the page.
//
// Messages in:  {type: 'start', image: URL, translate, relay (a ws: URL, or null), reset (forget the files kept), rows, cols},
//               {type: 'input', data: string},
//               {type: 'resize', rows, cols}
// Messages out: {type: 'output', data: Uint8Array}, {type: 'status', text},
//               {type: 'stats', instructions, translated, ms (spent running guest code),
//                 lifted (regions lifted in this visit), cached (loaded from earlier visits), saved (for later ones),
//                 prebuilt (loaded from the image), kept (files and directories that differ from the image, kept for
//                 later visits), stored (times they were written), hosted (node programs run on the browser's own engine)},
//               {type: 'isolate'} (the image's programs would gain from cross-origin isolation, which the page lacks),
//               {type: 'crash', report} (see src/linux/diagnostics.js), {type: 'exit', result}

import { startShell } from '../src/shell.js';
import { ImageFS } from '../src/linux/imagefs.js';
import { dohResolver } from '../src/linux/dns.js';
import { relayConnector } from '../src/linux/relay.js';
import { Overlay } from '../src/linux/overlay.js';
import { Translator } from '../src/translate.js';
import { translatorVersion, openTranslationCache, openPrebuilt } from './translation-cache.js';
import { openOverlayStore } from './overlay-store.js';
import { openNodeHost } from './node-host.js';

let shell = null, host = null;
const enc = new TextEncoder();

self.onmessage = async ({ data: m }) => {
  if (m.type === 'start') {
    self.postMessage({ type: 'status', text: `loading ${m.image}` });
    let cache = null, prebuilt = null, atPrompt = null, overlay = null;
    try {
      const fs = await ImageFS.fromURL(m.image);
      // Translations from earlier visits, and the image's own; the shell runs
      // without them if they cannot be had.
      const warn = (e) => { console.warn(`translations: ${e.message}`); return null; };
      const version = m.translate && await translatorVersion().catch(warn);
      if (version) {
        cache = await openTranslationCache(version).catch(warn);
        prebuilt = await openPrebuilt(m.image, version).catch(warn);
      }
      // The image's translations for each program and library as it is first
      // run, from the shell's prompt on: fetched and decoded during the
      // shell's start, they would delay it.
      let waiting = new Set(); // until then
      const onExecutable = (path) => (waiting ? waiting.add(path) : prebuilt.load(path).catch(warn));
      if (prebuilt) atPrompt = () => { const paths = waiting; waiting = null; paths.forEach(onExecutable); };
      const translate = m.translate && new Translator({ onLift: cache?.onLift });
      // The files changed in earlier visits (src/linux/overlay.js).
      const store = await openOverlayStore(m.image).catch(warn);
      overlay = store && new Overlay(store);
      if (m.reset) await overlay?.clear();
      host = openNodeHost(m.image, fs.manifest, () => self.postMessage({ type: 'isolate' }));
      // Names resolve through DNS over HTTPS (src/linux/dns.js); connections go out through the relay, if there is one.
      shell = await startShell({ fs, rows: m.rows, cols: m.cols, translate, resolve: dohResolver(), connect: m.relay ? relayConnector(m.relay) : null, overlay, host, onExecutable: prebuilt && onExecutable, output: (b) => self.postMessage({ type: 'output', data: b }) });
    } catch (e) {
      self.postMessage({ type: 'status', text: `cannot load ${m.image}: ${e.message}` });
      return;
    }
    shell.kernel.onCrash = (report) => self.postMessage({ type: 'crash', report });
    const prompt = atPrompt && setInterval(() => { if (shell.engine.waiting) { clearInterval(prompt); atPrompt(); } }, 20);
    // What the guest changed is written while it waits, at most every two seconds, if anything did.
    let stored = 0, storing = false;
    const keep = overlay && setInterval(async () => {
      if (storing || !shell.engine.waiting) return;
      storing = true;
      try { if (await overlay.save(shell.kernel.fs)) stored++; } catch (e) { console.warn(`files not kept: ${e.message}`); } finally { storing = false; }
    }, 2000);
    const tr = shell.kernel.translator;
    const stats = setInterval(() => self.postMessage({ type: 'stats', instructions: shell.kernel.insns, translated: tr?.stats.insns ?? 0,
      ms: shell.engine.busyMs, lifted: tr?.stats.compiled ?? 0, cached: cache?.loaded ?? 0, saved: cache?.saved() ?? 0, prebuilt: prebuilt?.loaded ?? 0,
      kept: overlay?.saved ?? 0, stored, hosted: host?.started ?? 0 }), 500);
    shell.done.then((result) => self.postMessage({ type: 'exit', result }),
      (e) => self.postMessage({ type: 'status', text: `engine error: ${e?.stack ?? e}` })).finally(() => { clearInterval(stats); clearInterval(keep); });
  } else if (m.type === 'input') shell?.input(enc.encode(m.data));
  else if (m.type === 'resize') shell?.resize(m.rows, m.cols);
};
