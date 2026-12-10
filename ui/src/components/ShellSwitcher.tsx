import {
  WALLET_RUNTIME_BRIDGE,
  WALLET_SHELLS,
  resolveWalletShellUrl,
  savePreferredWalletShell,
  type WalletShellId,
} from '@xln/frontend/lib/wallet-shells/registry';

/**
 * Competitive shell switcher: lets a user jump between independent wallet UIs
 * running over the exact same canonical browser Runtime, watcher, and storage.
 */
export function ShellSwitcher({
  current,
  compact = false,
}: {
  current?: WalletShellId;
  compact?: boolean;
}) {
  const activeShell = current ?? document.documentElement.dataset['walletShell'] ?? 'react';
  const switchShell = (targetId: WalletShellId): void => {
    if (targetId === activeShell) return;
    savePreferredWalletShell(targetId);
    const url = resolveWalletShellUrl(targetId, window.location.origin);
    window.location.assign(url);
  };

  return (
    <div
      className={`shell-switcher${compact ? ' compact' : ''}`}
      role="group"
      aria-label="Wallet UI shell switcher"
      data-testid="wallet-shell-switcher"
      data-bridge-version={WALLET_RUNTIME_BRIDGE.version}
    >
      {!compact ? <span className="shell-switcher-meta">Shared Runtime · Switch UI</span> : null}
      <div className="shell-switcher-pills">
        {WALLET_SHELLS.map(shell => {
          const active = shell.id === activeShell;
          return (
            <button
              key={shell.id}
              type="button"
              className={`shell-pill${active ? ' active' : ''}`}
              aria-pressed={active}
              title={shell.summary}
              data-testid={`shell-switch-${shell.id}`}
              onClick={() => switchShell(shell.id)}
            >
              {shell.switchLabel}
            </button>
          );
        })}
      </div>
    </div>
  );
}
