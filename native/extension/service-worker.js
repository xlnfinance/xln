/**
 * The shell around the shared wallet of `ui/`. It opens the panel, keeps one hidden wallet page alive for payments that
 * arrive while no window is open, and answers a payment link that a person sent here from the site.
 */
const WALLET = 'ui/index.html';
// `gate=1` keeps the entrance of the hidden page from opening a wallet: ui/src/runtime/standby.ts decides that.
const HIDDEN = `${WALLET}?gate=1&hidden`;

let starting = null;

/** Chrome allows one hidden page and stops this worker at will, so the alarm asks again. */
function keepHiddenPage() {
  starting ??= (async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.some(context => context.documentUrl === chrome.runtime.getURL(HIDDEN))) return;
    // A full reset of this wallet leaves an empty page behind.
    if (contexts.length > 0) await chrome.offscreen.closeDocument();
    await chrome.offscreen.createDocument({
      url: HIDDEN,
      reasons: ['WORKERS'],
      justification: 'Runs the wallet and its workers, so that payments arrive while its window is closed.',
    });
  })().finally(() => { starting = null; });
  return starting;
}

/** Chrome may drop alarms when it quits, so every start sets this one again. */
function start() {
  void chrome.alarms.create('hidden-page', { periodInMinutes: 1 });
  void keepHiddenPage();
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  start();
});
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener(() => void keepHiddenPage());

/** The wallet routes by path. Only its first page is a file, so a reload on any other screen gets that one. */
self.addEventListener('fetch', event => {
  const { origin, pathname } = new URL(event.request.url);
  if (event.request.mode === 'navigate' && origin === location.origin && pathname.startsWith('/ui/') && !pathname.endsWith('.html')) {
    event.respondWith(fetch(chrome.runtime.getURL(WALLET)));
  }
});

/** The icon counts the payments that came while no window was open. A window that opens sets it back to 0. */
chrome.runtime.onMessage.addListener(count => {
  if (Number.isSafeInteger(count)) void chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
});

/** Only the site in `externally_connectable` reaches this. It can open the Pay screen; the person confirms there. */
chrome.runtime.onMessageExternal.addListener((message, _sender, reply) => {
  if (message?.type === 'hello') return void reply({ version: chrome.runtime.getManifest().version });
  if (message?.type !== 'pay' || typeof message.hash !== 'string' || !/^#pay\/[^\s#]{1,4096}$/i.test(message.hash)) return;
  void chrome.tabs.create({ url: chrome.runtime.getURL(WALLET) + message.hash });
  reply({ opened: true });
});
