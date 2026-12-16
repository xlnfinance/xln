// Keeps the whole wallet in this browser. The page comes from the server while the server answers;
// every file named by its digest comes from the copy, so no release ever runs another one's code.
const FILES = __FILES__;
const PREFIX = `xln-offline:${registration.scope}:`;
const RELEASE = `${PREFIX}__RELEASE__`;
const NAMED_BY_DIGEST = /^(assets\/|(runtime|account-worker)\.js\?v=)/;
const url = name => new URL(name, registration.scope).href;

// The digests refuse a half-deployed server: the copy is one whole release or none.
addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(RELEASE);
  await cache.addAll(Object.entries(FILES).map(([name, digest]) =>
    new Request(url(name), { integrity: `sha256-${digest}`, cache: 'no-cache' })));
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
  const { scope } = registration;
  if (request.mode === 'navigate') event.respondWith(page(request));
  else if (request.url.startsWith(scope) && NAMED_BY_DIGEST.test(request.url.slice(scope.length)))
    event.respondWith(caches.match(request.url).then(saved => saved ?? fetch(request)));
});
