// PKG Shelf's service worker. It makes the app installable and lets it open
// when the server is slow or out of reach (away from home): pages come from
// the network first, with the last copy kept as a fallback.
//
// Not handled here, so always live: the API, its event stream, pictures and
// anything not GET. Build files (/assets/*) have hashed names and are cached
// for a year by the browser itself.
const CACHE = 'pkgshelf-v1';
const SHELL = ['/', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png'];
const NETWORK_WAIT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;
  if (new URL(request.url).pathname.startsWith('/api/')) return;
  event.respondWith(page(request));
});

// Every route is the same single page; it is kept under '/'.
async function page(request) {
  const network = fetch(request).then(async (response) => {
    if (response.ok) await (await caches.open(CACHE)).put('/', response.clone());
    return response;
  });
  network.catch(() => {}); // still awaited below; this only keeps a late failure quiet
  // A server that doesn't answer (another network) shouldn't keep the app blank.
  const late = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS, null));
  try {
    const first = await Promise.race([network, late]);
    if (first) return first;
  } catch {}
  const cached = await caches.match('/');
  if (cached) return cached;
  try {
    return await network;
  } catch {
    return new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>PKG Shelf</title>'
      + '<body style="font:16px system-ui;background:#0a0a0f;color:#ddd;padding:2rem">'
      + '<p>PKG Shelf can\'t reach its server. Check that you are on your home network, then reload.</p>', {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
}
