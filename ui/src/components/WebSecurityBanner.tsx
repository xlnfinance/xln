import { useState } from 'react';

const DISMISS_KEY = 'xln-web-security-banner-dismissed';

const isDesktopShell = (): boolean =>
  typeof window !== 'undefined' && 'xlnDesktop' in window;

const readDismissed = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
};

/** Dismissible notice shown only in regular web browsers; hidden inside native Desktop. */
export function WebSecurityBanner() {
  const [dismissed, setDismissed] = useState<boolean>(() => isDesktopShell() || readDismissed());

  if (dismissed) return null;

  const dismiss = (): void => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // Ignore storage quota / private-mode restrictions.
    }
  };

  return (
    <aside className="web-sec-banner" aria-label="Web wallet security notice" data-testid="web-security-banner">
      <span>
        <strong>Web preview:</strong> browser wallets share attack surface with extensions and web origins. For real
        funds, use the native{' '}
        <a href="/status#desktop" className="web-sec-link">
          xln Desktop app (macOS / Windows / Linux)
        </a>
        .
      </span>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss web security notice"
        data-testid="web-security-banner-dismiss"
        className="web-sec-dismiss"
      >
        ✕
      </button>
    </aside>
  );
}
