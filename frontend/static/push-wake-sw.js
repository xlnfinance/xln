self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title = typeof payload.title === 'string' && payload.title ? payload.title : 'XLN dispute wake';
  const body = typeof payload.body === 'string' && payload.body ? payload.body : 'Open XLN to sync and respond.';
  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
  event.waitUntil(self.registration.showNotification(title, {
    body,
    data,
    tag: typeof payload.collapseKey === 'string' ? payload.collapseKey : 'xln-dispute-wake',
  }));
});

function localUrl(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url : fallback;
  } catch {
    return fallback;
  }
}

function wakeTarget(clients, requested) {
  const worker = new URL(self.location.href);
  const wallet = localUrl(worker.searchParams.get('wallet'), new URL('/ui/', worker.origin));
  const destination = localUrl(requested, null);
  const { href } = destination ?? wallet;
  const exact = clients.find(client => client.url === href);
  if (exact || destination) return { client: exact, href };

  // A generic wake can reuse a nested wallet page without discarding its draft.
  const root = wallet.pathname.replace(/\/$/, '');
  const client = clients.find(candidate => {
    const url = localUrl(candidate.url, null);
    return url && (url.pathname === root || url.pathname.startsWith(root + '/'));
  });
  return { client, href };
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    const { client, href } = wakeTarget(clients, event.notification.data?.url);
    return client ? client.focus() : self.clients.openWindow(href);
  }));
});
