// Translations kept between visits (step 5.6): every region the translator
// compiles is appended to a file in the origin-private file system, and the
// next visit compiles them again from it before the shell starts, so its
// processes take them at their first run instead of interpreting and lifting.
//
// The file is named by the translator's version: a hash of the source of
// every module a region's code depends on (TRANSLATOR_FILES), so a change to
// any of them starts a new file and the old ones are deleted. A region is
// still used only where memory holds the bytes it was lifted from.
//
// Records: u32 header length, the header (JSON: rip, blocks, stops, the
// length of each block's bytes, the module's length), each block's bytes,
// the module. A record cut short at the end is dropped. Appends are
// serialized across tabs with a Web Lock.

import { preload, TRANSLATOR_FILES } from '../src/translate.js';

const LOCK = 'weblinux-translations';
const MAX_BYTES = 64 << 20; // past this the file starts over

/** The translator's version: a hash of its modules' source, fetched from wherever this module came from. */
export async function translatorVersion() {
  const base = new URL('../src/', import.meta.url);
  const texts = await Promise.all(TRANSLATOR_FILES.map(async (f) => {
    const res = await fetch(new URL(f, base));
    if (!res.ok) throw new Error(`${f}: ${res.status}`);
    return `${f}\n${await res.text()}\n`;
  }));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join(''))));
  return [...hash.subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Load the translations kept for this translator version, and keep those
 * compiled from now on: pass the returned `onLift` to the Translator.
 * Resolves to null where the browser has no origin-private file system.
 * @returns {Promise<{loaded: number, onLift(e: object): void, saved(): number} | null>}
 */
export async function openTranslationCache() {
  if (!navigator.storage?.getDirectory || !navigator.locks) return null;
  const version = await translatorVersion();
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('translations', { create: true });
  const file = await navigator.locks.request(LOCK, async () => {
    // Another tab may still be on an older version, writing to its file: that one goes next time.
    for await (const name of dir.keys()) if (name !== version) await dir.removeEntry(name).catch(() => {});
    return dir.getFileHandle(version, { create: true });
  });
  const records = decode(new Uint8Array(await (await file.getFile()).arrayBuffer()));
  // A record that does not compile is passed over, as one the translator never lifted.
  await Promise.all(records.map((r) => WebAssembly.compile(r.wasm).then((module) => preload({ ...r, module }), () => {})));

  let queue = [], saved = 0, writing = false;
  const flush = async () => {
    if (writing || !queue.length) return;
    writing = true;
    const batch = queue;
    queue = [];
    try {
      await navigator.locks.request(LOCK, async () => {
        const size = (await file.getFile()).size;
        const w = await file.createWritable({ keepExistingData: size < MAX_BYTES });
        if (size < MAX_BYTES) await w.seek(size);
        await w.write(concat(batch));
        await w.close();
      });
      saved += batch.length;
    } catch {
      // Storage full or unavailable: these are lost, and the shell is none the worse.
    } finally {
      writing = false;
    }
  };
  setInterval(flush, 2000); // idle enough: the write is asynchronous, off the run loop
  return { loaded: records.length, onLift: (e) => queue.push(encode(e)), saved: () => saved };
}

/** A region as onLift gives it, as a record. */
export function encode({ rip, bytes, blocks, code, stops }) {
  const header = new TextEncoder().encode(JSON.stringify({ rip, blocks, stops, code: code.map((c) => c.length), wasm: bytes.length }));
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, header.length, true);
  return concat([prefix, header, ...code, bytes]);
}

/** The records in `data`, up to the first one cut short. */
export function decode(data) {
  const out = [];
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let off = 0; off + 4 <= data.length;) {
    const n = dv.getUint32(off, true);
    if (off + 4 + n > data.length) break;
    let h;
    try { h = JSON.parse(new TextDecoder().decode(data.subarray(off + 4, off + 4 + n))); } catch { break; }
    let at = off + 4 + n;
    const end = at + h.code.reduce((a, b) => a + b, 0) + h.wasm;
    if (end > data.length) break;
    const code = h.code.map((len) => data.slice(at, at += len));
    out.push({ rip: h.rip, blocks: h.blocks, stops: h.stops, code, wasm: data.slice(at, end) });
    off = end;
  }
  return out;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
