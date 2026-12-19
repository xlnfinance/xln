// Keeps the whole wallet in this browser. The page comes from the server while the server answers;
// files in assets/ carry their digest in the name, so they come from the copy.
const FILES = __FILES__;
const PREFIX = `xln-offline:${registration.scope}:`;
const RELEASE = `${PREFIX}__RELEASE__`;
const url = name => new URL(name, registration.scope).href;

// The digests refuse a half-deployed server: the copy is one whole release or none.
addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(RELEASE);
  try {
    await cache.addAll(Object.entries(FILES).map(([name, digest]) =>
      new Request(url(name), {
        integrity: `sha256-${digest}`,
        // Content-hashed assets are immutable and verified by SRI; reuse warmXLN() cache hits.
        cache: name.startsWith('assets/') ? 'force-cache' : 'no-cache',
      })));
  } catch (error) {
    await caches.delete(RELEASE);
    throw error;
  }
  await skipWaiting();
})()));

// A tab opened on the release before this one still loads its own files.
addEventListener('activate', event => event.waitUntil((async () => {
  const older = (await caches.keys()).filter(name => name.startsWith(PREFIX) && name !== RELEASE);
  await Promise.all(older.slice(0, -1).map(name => caches.delete(name)));
  await clients.claim();
})()));

const page = async request => {
  const silence = new Promise((_, reject) => setTimeout(reject, 10_000, new Error('SERVER_SILENT')));
  try {
    const response = await Promise.race([fetch(request), silence]);
    if (!response.ok && response.type !== 'opaqueredirect') throw new Error(`SERVER_ANSWERED_${response.status}`);
    return response;
  } catch (error) {
    console.warn(`[xln] opened from the copy in this browser: ${error.message}`);
    return caches.match(url('index.html'), { cacheName: RELEASE });
  }
};

addEventListener('fetch', event => {
  const { request } = event;
  if (request.mode === 'navigate') event.respondWith(page(request));
  else if (request.url.startsWith(url('assets/')))
    event.respondWith(caches.match(request.url).then(saved => saved ?? fetch(request)));
});
