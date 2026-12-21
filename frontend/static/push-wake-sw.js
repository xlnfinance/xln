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

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const worker = new URL(self.location.href);
  const wallet = new URL(worker.searchParams.get('wallet') || '/app', worker.origin);
  const fallback = wallet.origin === worker.origin ? wallet.href : worker.origin + '/app';
  const target = event.notification.data?.url;
  const destination = typeof target === 'string' && target && URL.canParse(target, worker.origin)
    ? new URL(target, worker.origin) : null;
  const href = destination?.origin === worker.origin ? destination.href : fallback;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    // Leave open drafts alone. Only focus the window already showing this exact destination.
    const match = clients.find(client => client.url === href);
    return match ? match.focus() : self.clients.openWindow(href);
  }));
});
