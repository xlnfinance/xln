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
    <aside
      className="web-sec-banner"
      aria-label="Web wallet security notice"
      data-testid="web-security-banner"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '8px 12px',
        marginBottom: '12px',
        borderRadius: '10px',
        border: '1px solid rgba(251, 191, 36, 0.28)',
        background: 'rgba(251, 191, 36, 0.08)',
        fontSize: '12px',
        lineHeight: 1.4,
      }}
    >
      <span>
        <strong>Web preview:</strong> browser wallets share attack surface with extensions and web origins.
        For real funds, use the native{' '}
        <a href="/status#desktop" style={{ color: '#6ee7b7', fontWeight: 600, textDecoration: 'underline' }}>
          xln Desktop app (macOS / Windows / Linux)
        </a>
        .
      </span>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss web security notice"
        data-testid="web-security-banner-dismiss"
        style={{
          background: 'transparent',
          border: '1px solid rgba(255,255,255,0.16)',
          borderRadius: '6px',
          color: 'inherit',
          cursor: 'pointer',
          padding: '2px 8px',
          fontSize: '12px',
          flexShrink: 0,
        }}
      >
        ✕
      </button>
    </aside>
  );
}
