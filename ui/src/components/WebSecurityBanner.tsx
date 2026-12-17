import { useState } from 'react';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';

const DISMISS_KEY = 'xln-web-security-banner-dismissed';

const isDesktopShell = (): boolean => typeof window !== 'undefined' && 'xlnDesktop' in window;

const readDismissed = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
};

/** Dismissible notice shown only in regular web browsers; hidden inside native Desktop. */
export function WebSecurityBanner({ chainId }: { chainId: number | undefined }) {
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
      {isDemoNetwork([chainId]) ? (
        <span>
          <strong>Test funds only.</strong> Never import a real wallet here.
        </span>
      ) : (
        <span>
          <strong>Web preview.</strong> Browser extensions can access wallet data.{' '}
          <a href="/install#wallet-guide" className="web-sec-link">
            Compare wallet setups
          </a>
        </span>
      )}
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
