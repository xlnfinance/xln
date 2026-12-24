import { useEffect, useRef, useState } from 'react';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import { getJurisdictionBadgeInfo } from '@xln/frontend/lib/utils/identity/jurisdictionBadge';
import { chainSyncText } from '../runtime/chain-catchup';
import { useApp } from '../runtime/store';
import type { WalletView } from '../runtime/views';
import { setTourActive, useTour } from '../tour/progress';
import { Icon } from './Icons';
import { Loading } from './Loading';

/** What a person must know before a key enters this page. The desktop app has no browser around it. */
export function BrowserSafety({ demo }: { demo: boolean }) {
  if ('xlnDesktop' in window) return null;
  return (
    <p className="note" data-testid="web-security-banner">
      {demo ? (
        <><b>Test funds only.</b> Never import a real wallet here.</>
      ) : (
        <><b>Web preview.</b> Browser extensions can access wallet data. <a href="/install#wallet-guide">Compare wallet setups</a></>
      )}
    </p>
  );
}

/** The one place for the network: its name in the top bar, everything else about it one press away. */
export function NetworkMenu({ wallet }: { wallet: WalletView }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const touring = useTour(s => s.active);
  const troubled = useApp(s => s.chainSync).length > 0;
  const network = wallet.frame?.activeEntity?.core?.config.jurisdiction;
  const badge = getJurisdictionBadgeInfo(network?.name ?? wallet.jurisdiction, network?.chainId);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('mousedown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <div className="network" ref={root}>
      <button type="button" className="network-button" aria-expanded={open} aria-label={`Network ${badge?.name ?? 'loading'}`}
        onClick={() => setOpen(value => !value)} data-testid="jurisdiction-banner">
        <i className={troubled ? 'late' : ''} />
        <span>{badge?.name ?? <Loading size="line" label="Loading the network…" />}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open ? (
        <div className="network-menu">
          <BrowserSafety demo={isDemoNetwork([network?.chainId])} />
          <button type="button" className="btn" data-testid="wallet-tutorial" onClick={() => { setOpen(false); setTourActive(!touring); }}>
            {touring ? 'Close tutorial' : 'Tutorial'}
          </button>
          <div data-testid="jurisdiction-stack">
            <p className="note">This network enforces the rules. Every network has its own XLN contracts and its own people in charge of them.</p>
            <dl>
              <dt>Chain</dt><dd data-testid="jurisdiction-chain">{network?.chainId ?? 'Not loaded'}</dd>
              <dt>Depository</dt><dd>{network?.depositoryAddress || 'Not loaded'}</dd>
              <dt>Entity Provider</dt><dd>{network?.entityRegistryAddress || 'Not loaded'}</dd>
            </dl>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A network that is late or silent makes balances old, so this stands on the page itself and not in the menu. */
export function ChainSyncNotices() {
  return useApp(s => s.chainSync).map((view, index) => (
    <p key={index} className="notice" role="status" data-testid="chain-sync" data-state={view.state}>{chainSyncText(view)}</p>
  ));
}
