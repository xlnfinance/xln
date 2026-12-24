/** Everything that the shared wallet needs from Chrome, as `window.xlnExtension`: see ui/src/runtime/extension.ts. */
{
  const options = new URLSearchParams(location.search);
  if (options.has('panel')) sessionStorage.setItem('xln-panel', '1');
  const site = document.querySelector('meta[name="xln-site"]').content;
  const hidden = options.has('hidden');

  globalThis.xlnExtension = Object.freeze({
    site,
    hidden,
    panel: sessionStorage.getItem('xln-panel') === '1',
    checksum: async () => {
      const list = await (await fetch('/files.sha256')).arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', list));
      return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
    },
    // Chrome knows how this copy came here, so both copies can carry the same code.
    fromStore: () => chrome.management.getSelf().then(self => self.installType !== 'development'),
    openTab: async () => {
      await chrome.tabs.create({ url: chrome.runtime.getURL('ui/index.html') });
      window.close();
    },
    setUnreadCount: count => void chrome.runtime.sendMessage(count),
  });

  if (!hidden) {
    void chrome.runtime.sendMessage(0);
    // The file name is no screen of the wallet, which routes by path from here on.
    if (location.pathname === '/ui/index.html') history.replaceState(null, '', '/ui/' + location.hash);
  }

  // The wallet links to pages of its site by path. They are not in this package, and a panel has no way back.
  document.addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || !/^(?:https?|chrome-extension):$/.test(link.protocol) || link.hasAttribute('download')) return;
    const inside = link.origin === location.origin;
    if (inside && link.pathname.startsWith('/ui/')) return;
    event.preventDefault();
    void chrome.tabs.create({ url: inside ? site + link.pathname + link.search + link.hash : link.href });
  });
}
