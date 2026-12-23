// Cross-origin isolation where the server cannot set headers, as on GitHub
// Pages. Hosted node (node-host.js) shares memory between workers, which
// browsers allow only to pages that ask to be apart from other origins with
// two response headers. This file is both the page's half and a service worker
// that adds them to everything the page loads: the first visit reloads once,
// under the worker.

const HEADERS = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'cross-origin' };

if (typeof document === 'undefined') {
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
  self.addEventListener('fetch', (e) => {
    const { request } = e;
    if (new URL(request.url).origin !== self.location.origin || (request.cache === 'only-if-cached' && request.mode !== 'same-origin')) return;
    e.respondWith(fetch(request).then((r) => {
      if (!r.status) return r; // an opaque redirect: the browser follows it
      const headers = new Headers(r.headers);
      for (const [k, v] of Object.entries(HEADERS)) headers.set(k, v);
      return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
    }));
  });
}

/** Isolate the page, which reloads it once; without a service worker it stays as it is. */
export async function isolate() {
  const TRIED = 'weblinux-isolated';
  if (self.crossOriginIsolated || !navigator.serviceWorker || sessionStorage.getItem(TRIED)) return;
  sessionStorage.setItem(TRIED, '1'); // not again in this tab, should the browser not allow it
  try {
    await navigator.serviceWorker.register(new URL('./isolate.js', import.meta.url), { type: 'module' });
    await navigator.serviceWorker.ready;
    location.reload();
  } catch (e) { console.warn(`no cross-origin isolation: ${e.message}`); }
}
