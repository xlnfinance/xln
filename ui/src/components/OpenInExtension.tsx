import { useEffect, useState } from 'react';
import { XLN_EXTENSION_ORIGIN } from '@xln/core/support/site-origin';
import { invoiceLink } from '../screens/invoice-checkout';

type Send = (id: string, message: object, reply: (answer: unknown) => void) => void;
type ChromeRuntime = { sendMessage?: Send; lastError?: unknown };

/** Chrome gives a page this only when an installed extension named the site in its manifest. */
const chromeRuntime = (): ChromeRuntime | undefined =>
  (window as { chrome?: { runtime?: ChromeRuntime } }).chrome?.runtime;

const ask = (message: object): Promise<unknown> => new Promise(resolve => {
  const runtime = chromeRuntime();
  if (!runtime?.sendMessage) return resolve(undefined);
  runtime.sendMessage(new URL(XLN_EXTENSION_ORIGIN).hostname, message, answer => {
    // Reading the error tells Chrome that a missing extension is expected here.
    void runtime.lastError;
    resolve(answer);
  });
});

// App replaces the address once a wallet is open.
const opened = typeof window === 'undefined' ? '' : window.location.hash;

/** A payment link opens on the site. The person decides whether their extension should pay it. */
export function OpenInExtension() {
  const [installed, setInstalled] = useState(false);
  const isPayment = typeof window !== 'undefined' && window.location.protocol !== 'chrome-extension:'
    && invoiceLink(opened, window.location.href) !== null;
  useEffect(() => {
    if (isPayment) void ask({ type: 'hello' }).then(answer => setInstalled(Boolean(answer)));
  }, [isPayment]);
  if (!installed) return null;
  return (
    <button type="button" className="btn ghost sm" onClick={() => void ask({ type: 'pay', hash: opened })} data-testid="open-in-extension">
      Pay from the xln extension
    </button>
  );
}
