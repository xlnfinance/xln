// Keeps one complete release of this wallet in the browser. While the server answers, it decides
// everything; only when it does not, the page opens from this copy with the state saved beside it.
const FILES = __FILES__;
const PREFIX = `xln-offline:${registration.scope}:`;
const url = name => new URL(name, registration.scope).href;
const digests = new Map(Object.entries(FILES).map(([name, digest]) => [url(name), `sha256-${digest}`]));
const release = PREFIX + FILES['index.html'] + FILES[Object.keys(FILES).find(name => name.startsWith('runtime.js'))];

// The digests refuse a half-deployed server: the copy is one whole release or none.
addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(release);
  await cache.addAll([...digests].map(([href, integrity]) => new Request(href, { integrity, cache: 'no-cache' })));
  await skipWaiting();
})()));

addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== release) await caches.delete(name);
  await clients.claim();
})()));

const fromServer = async (request, limitMs) => {
  const limit = new Promise((_, reject) => limitMs && setTimeout(reject, limitMs, new Error('SERVER_SILENT')));
  const response = await Promise.race([fetch(request), limit]);
  if (!response.ok && response.type !== 'opaqueredirect') throw new Error(`SERVER_ANSWERED_${response.status}`);
  return response;
};

addEventListener('fetch', event => {
  const { request } = event;
  const page = request.mode === 'navigate';
  const href = page ? url('index.html') : request.url;
  if (request.method !== 'GET' || !digests.has(href)) return;
  event.respondWith(fromServer(request, page ? 10_000 : 0).catch(async error => {
    const saved = await caches.match(href, { cacheName: release });
    if (!saved) throw error;
    console.warn(`[xln] opened from the copy in this browser: ${error.message}`);
    return saved;
  }));
});
