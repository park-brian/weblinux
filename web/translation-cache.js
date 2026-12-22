// Translations kept between visits (step 5.6): every region the translator
// compiles is appended to a file in the origin-private file system, and the
// next visit preloads them before the shell starts, so its processes take
// them at their first run instead of interpreting and lifting. An image can
// also come with translations, made by running commands in it when it was
// built (step 5.7, tools/build-translations.js), in the same records, a file
// of them for each program and library, fetched when it is first run.
//
// The file is named by the translator's version: a hash of the source of
// every module a region's code depends on (TRANSLATOR_FILES), so a change to
// any of them starts a new file and the old ones are deleted; an image's
// translations are found by it too. A region is
// still used only where memory holds the bytes it was lifted from.
//
// Records: u32 header length, the header (JSON: rip, blocks, stops, the
// length of each block's bytes, the module's length), each block's bytes,
// the module. A record cut short at the end is dropped. Appends are
// serialized across tabs with a Web Lock.

import { preload, TRANSLATOR_FILES } from '../src/translate.js';

const LOCK = 'weblinux-translations';
const MAX_BYTES = 64 << 20; // past this the file starts over

/**
 * The translator's version: a hash of its modules' source, by default
 * fetched from wherever this module came from.
 * @param {(file: string) => Promise<string>} [read] a file of src/ (TRANSLATOR_FILES) as text
 */
export async function translatorVersion(read = fetchSource) {
  const texts = await Promise.all(TRANSLATOR_FILES.map(async (f) => `${f}\n${await read(f)}\n`));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join(''))));
  return [...hash.subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchSource(f) {
  const res = await fetch(new URL(`../src/${f}`, import.meta.url));
  if (!res.ok) throw new Error(`${f}: ${res.status}`);
  return res.text();
}

/** Preload the records in `data`; returns how many. */
function preloadAll(data) {
  const records = decode(data);
  for (const r of records) preload(r);
  return records.length;
}

/**
 * The translations an image was built with (tools/build-translations.js)
 * for this translator version, or null if it has none: `load(path)`
 * preloads those of a program or library, by its real path, the first time
 * it is asked, and resolves to how many; `loaded` counts them all.
 * translations/<version>/index.json maps each path to its file of records.
 * @param {string|URL} image the image's URL, ending in a slash
 * @param {string} version translatorVersion()
 */
export async function openPrebuilt(image, version) {
  const base = new URL(`translations/${version}/`, image);
  const res = await fetch(new URL('index.json', base));
  if (!res.ok) return null;
  const index = await res.json(), asked = new Map();
  let loaded = 0;
  const fetchRecords = async (file) => {
    const res = await fetch(new URL(file, base));
    if (!res.ok) throw new Error(`${file}: ${res.status}`);
    const n = preloadAll(new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()));
    loaded += n;
    return n;
  };
  return {
    get loaded() { return loaded; },
    load(path) {
      if (!Object.hasOwn(index, path)) return Promise.resolve(0);
      if (!asked.has(path)) asked.set(path, fetchRecords(index[path]));
      return asked.get(path);
    },
  };
}

/**
 * Load the translations kept for this translator version, and keep those
 * compiled from now on: pass the returned `onLift` to the Translator.
 * Resolves to null where the browser has no origin-private file system.
 * @param {string} version translatorVersion()
 * @returns {Promise<{loaded: number, onLift(e: object): void, saved(): number} | null>}
 */
export async function openTranslationCache(version) {
  if (!navigator.storage?.getDirectory || !navigator.locks) return null;
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('translations', { create: true });
  const file = await navigator.locks.request(LOCK, async () => {
    // Another tab may still be on an older version, writing to its file: that one goes next time.
    for await (const name of dir.keys()) if (name !== version) await dir.removeEntry(name).catch(() => {});
    return dir.getFileHandle(version, { create: true });
  });
  const loaded = preloadAll(new Uint8Array(await (await file.getFile()).arrayBuffer()));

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
  return { loaded, onLift: (e) => queue.push(encode(e)), saved: () => saved };
}

/** A region as onLift gives it, as a record. */
export function encode({ rip, bytes, blocks, code, stops }) {
  const header = new TextEncoder().encode(JSON.stringify({ rip, blocks, stops, code: code.map((c) => c.length), wasm: bytes.length }));
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, header.length, true);
  return concat([prefix, header, ...code, bytes]);
}

/** The records in `data` (as encode() was given them), up to the first one cut short. */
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
    out.push({ rip: h.rip, blocks: h.blocks, stops: h.stops, code, bytes: data.slice(at, end) });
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
