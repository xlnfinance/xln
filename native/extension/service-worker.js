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

const FORBIDDEN_PAY_QUERY_KEYS = new Set([
  'runtime',
  'ws',
  'adapter',
  'runtimews',
  'authkey',
  'key',
  'auth',
  'runtime-import',
  'runtime-import-src',
  'xlnpair',
  'xlnonboarding',
]);

const SINGLE_VALUE_PAY_QUERY_KEYS = new Set(['amount', 'token', 'u', 'jid', 'desc', 'every']);

/**
 * Validates and canonicalizes an external `#pay/<encodedUri>` hash (matching
 * `canonicalizePayHash` in `ui/src/native/shell.ts`) before opening a wallet tab.
 */
function normalizeExternalPayHash(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
  if (/[\u0000-\u001f\u007f\s\\]/.test(raw) || raw.indexOf('#', 1) !== -1) return null;
  if (!/^#pay\//i.test(raw)) return null;
  const payload = raw.slice(5);
  let targetPart;
  let queryPart;
  try {
    const onceDecoded = decodeURIComponent(payload);
    if (!onceDecoded || /[\u0000-\u001f\u007f]/.test(onceDecoded)) return null;
    if (payload.includes('?')) {
      // Reject unencoded query links carrying percent-encoded delimiters (`%26`/`%3D`/`%3F`/`%23`)
      // that downstream `decodeURIComponent` would turn into extra invoice parameters.
      if (/%(?:26|3[df]|23)/i.test(payload)) return null;
      const queryIndex = payload.indexOf('?');
      targetPart = decodeURIComponent(payload.slice(0, queryIndex)).trim();
      queryPart = payload.slice(queryIndex + 1);
    } else {
      const decoded = onceDecoded.trim();
      const queryIndex = decoded.indexOf('?');
      targetPart = (queryIndex === -1 ? decoded : decoded.slice(0, queryIndex)).trim();
      queryPart = queryIndex === -1 ? '' : decoded.slice(queryIndex + 1);
    }
  } catch {
    return null;
  }
  if (!targetPart || targetPart === '.' || targetPart === '..' || /[\u0000-\u001f\u007f?&#/\\\s]/.test(targetPart)) {
    return null;
  }
  if (queryPart.includes('?') || queryPart.includes('#')) return null;
  if (queryPart.length > 0) {
    const params = new URLSearchParams(queryPart);
    const seen = new Map();
    for (const [rawKey, rawValue] of params.entries()) {
      if (/[\u0000-\u001f\u007f]/.test(rawKey) || /[\u0000-\u001f\u007f]/.test(rawValue)) return null;
      const key = rawKey.toLowerCase();
      if (FORBIDDEN_PAY_QUERY_KEYS.has(key) || key === 'target') return null;
      if (key === 'token' && /^xlnra1\./i.test(rawValue.trim())) return null;
      const count = (seen.get(key) ?? 0) + 1;
      if (SINGLE_VALUE_PAY_QUERY_KEYS.has(key) && count > 1) return null;
      seen.set(key, count);
    }
  }
  const canonicalTarget =
    queryPart.length === 0 && !/^0x/i.test(targetPart) && !targetPart.startsWith('@')
      ? `@${targetPart}`
      : targetPart;
  const invoice = queryPart.length > 0 ? `${canonicalTarget}?${queryPart}` : canonicalTarget;
  const encoded = `#pay/${encodeURIComponent(invoice)}`;
  return encoded.length <= 4096 ? encoded : null;
}

/** The icon counts the payments that came while no window was open. A window that opens sets it back to 0. */
chrome.runtime.onMessage.addListener(count => {
  if (Number.isSafeInteger(count) && count >= 0) {
    void chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  }
});

/** Only the site in `externally_connectable` reaches this. It can open the Pay screen; the person confirms there. */
chrome.runtime.onMessageExternal.addListener((message, _sender, reply) => {
  if (message?.type === 'hello') return void reply({ version: chrome.runtime.getManifest().version });
  if (message?.type !== 'pay') return;
  const payHash = normalizeExternalPayHash(message.hash);
  if (!payHash) return;
  void chrome.tabs.create({ url: chrome.runtime.getURL(WALLET) + payHash });
  reply({ opened: true });
});
