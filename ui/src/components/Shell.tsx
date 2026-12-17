import { useEffect, useLayoutEffect, useState } from 'react';
import { Link, NavLink, useLocation, useNavigationType } from 'react-router-dom';
import { useApp } from '../runtime/store';
import type { ComponentType, ReactNode } from 'react';
import { ErrorText } from './ErrorText';
import { Icon, type IconName } from './Icons';
import { Toasts } from './Toasts';
import { Palette } from './Palette';
import { JurisdictionBanner } from './JurisdictionBanner';
import { WebSecurityBanner } from './WebSecurityBanner';
import { getJurisdictionBadgeInfo } from '@xln/frontend/lib/utils/identity/jurisdictionBadge';
import { Tour } from './Tour';
import { Guide } from './guide/Guide';
import { useExternalWalletSync } from '../runtime/financial/external';
import { useWallet, type WalletView } from '../runtime/views';
import { Logo } from './Logo';
import { EntitySwitcher } from './EntitySwitcher';
import { isNumbered } from '../runtime/financial/ownership';
import { ShellSwitcher } from './ShellSwitcher';
import { NetworkRpc } from './Networks';
import { getEmbeddedEnv } from '../runtime/adapter';
import { observeFundingBatches } from '../runtime/financial/funding-submission';
import { useRecoverySync } from '../runtime/recovery-sync';

/**
 * Destinations only. Pay, Receive and Swap are flows pushed over Home with a
 * back control, so no action is ever offered twice on one screen.
 */
const NAV: Array<{ to: string; label: string; icon: IconName; match: (pathname: string) => boolean }> = [
  {
    to: '/',
    label: 'Home',
    icon: 'home',
    match: pathname =>
      pathname === '/' ||
      pathname.startsWith('/accounts') ||
      pathname === '/pay' ||
      pathname === '/receive' ||
      pathname === '/swap' ||
      pathname === '/move',
  },
  { to: '/activity', label: 'Activity', icon: 'activity', match: pathname => pathname.startsWith('/activity') },
  {
    to: '/manage',
    label: 'Manage',
    icon: 'accounts',
    match: pathname =>
      pathname.startsWith('/manage') ||
      pathname.startsWith('/assets') ||
      pathname.startsWith('/lend') ||
      pathname.startsWith('/ownership') ||
      pathname.startsWith('/sovereignty') ||
      pathname.startsWith('/desk'),
  },
  { to: '/settings', label: 'Settings', icon: 'settings', match: pathname => pathname.startsWith('/settings') },
];

/** Screens with their own back control and one primary action; the tab bar would compete with them on a phone. */
const FLOW_ROUTES = new Set(['/pay', '/receive', '/swap', '/move']);

/** Keys, backups and RPC settings stay reachable even before the active board loads. */
const RECOVERY_ROUTES = new Set(['/settings', '/sovereignty']);
const OPEN_BEFORE_QUORUM = new Set([...RECOVERY_ROUTES, '/ownership', '/activity']);

export type WalletLayoutProps = { wallet: WalletView; children: ReactNode };

export function Shell({ children, layout: Layout }: {
  children: ReactNode;
  layout?: ComponentType<WalletLayoutProps> | undefined;
}) {
  const { pathname, hash } = useLocation();
  const navigation = useNavigationType();
  useLayoutEffect(() => {
    // Preserve browser history restoration and links to a section such as #faucets.
    if (navigation !== 'POP' && !hash) window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [pathname, hash, navigation]);
  const entityId = useApp(s => s.activeEntityId);
  const wallet = useWallet(entityId);
  useRecoverySync();
  // During an entity switch the last frame can still describe the previous board.
  const board = wallet.frame?.activeEntity?.core;
  const config = board?.entityId?.toLowerCase() === wallet.entityId ? board.config : undefined;
  const boardReady = Boolean(config?.validators?.length && config.threshold > 0n && config.shares);
  const network = config?.jurisdiction;
  const assets = useExternalWalletSync(
    wallet.entityId,
    boardReady ? wallet.signerId : '',
    network?.depositoryAddress,
    network?.chainId,
  );
  const pendingBoard = boardReady && isNumbered(wallet.entityId) && (config?.validators.length ?? 0) > 1 && !board?.height;
  const pendingScreen = pendingBoard && !OPEN_BEFORE_QUORUM.has(pathname);
  const showContent = RECOVERY_ROUTES.has(pathname) || (boardReady && (pendingBoard || assets.ready || pathname === '/lend'));
  const [contentMounted, setContentMounted] = useState(false);
  useEffect(() => {
    if (showContent) setContentMounted(true);
  }, [showContent]);
  const batches = boardReady ? board?.jBatchState : undefined;
  useEffect(() => {
    observeFundingBatches(wallet.entityId, [
      batches?.batch,
      batches?.sentBatch?.batch,
      ...(batches?.recoveryBatches ?? []),
    ]);
  }, [wallet.entityId, batches]);
  const clearToasts = useApp(s => s.clearToasts);
  // A toast belongs to the screen that raised it.
  useEffect(() => clearToasts(), [pathname, clearToasts]);

  const content = (
    <>
      <WebSecurityBanner chainId={network?.chainId} />
      {config && <JurisdictionBanner wallet={wallet} />}
      {/* Asset refresh must not remount the guide and replay its chapter navigation. */}
      <Tour />
      {/* Preserve a flow's draft during refresh/entity changes without showing
          stale balances or allowing commands before the new snapshot is ready. */}
      <div hidden={!showContent} inert={!showContent} style={{ display: showContent ? 'contents' : 'none' }}>
        {pendingScreen ? (
          <section className="screen" data-testid="quorum-pending">
            <EntitySwitcher name={wallet.name} status="Waiting for quorum" />
            <div className="card">
              <h2>Waiting for quorum</h2>
              <p>The board has not certified its first frame. Payments, deposits and receiving are unavailable in this wallet.</p>
              <Link className="btn" to="/ownership">Review board</Link>
            </div>
          </section>
        ) : (boardReady && contentMounted) || showContent ? children : null}
      </div>
      {!assets.ready ? (
        <section
          className="stack"
          role={assets.error && !assets.sourceAdvance ? 'alert' : 'status'}
          data-testid="asset-snapshot-status"
        >
          <p>
            {assets.sourceAdvance
              ? 'The chain advanced during the balance read. Waiting for a consistent snapshot…'
              : assets.error
                ? 'Could not load your assets.'
                : 'Loading your assets…'}
          </p>
          {assets.error && (
            <>
              <div className="note"><ErrorText message={assets.error} /></div>
              <button className="btn" onClick={assets.retry}>
                Retry
              </button>
              <Link className="btn quiet" to="/sovereignty">Keys and backup</Link>
              <AssetRpcRecovery name={wallet.jurisdiction} onReplaced={assets.retry} />
            </>
          )}
        </section>
      ) : null}
    </>
  );

  if (Layout) {
    return (
      <>
        <Palette />
        <Layout wallet={wallet}>{content}</Layout>
        <Guide />
        <Toasts />
      </>
    );
  }

  return (
    <div
      className="app jurisdiction-surface"
      data-jurisdiction={
        getJurisdictionBadgeInfo(wallet.jurisdiction, network?.chainId)
          ?.className ?? 'generic'
      }
    >
      <a className="skip-link" href="#wallet-content">
        Skip to content
      </a>
      <Palette />
      <nav className="rail" aria-label="Primary">
        <div className="rail-brand" aria-hidden>
          <span className="rail-mark">
            <Logo size={17} />
          </span>
          <span className="rail-brand-name">xln</span>
        </div>
        {NAV.map(item => (
          <NavLink
            key={item.to}
            to={item.to}
            className={`rail-item${item.match(pathname) ? ' active' : ''}`}
            data-testid={`nav-${item.label.toLowerCase()}`}
            aria-label={item.label}
            title={item.label}
          >
            <Icon name={item.icon} size={18} />
            <span className="rail-label">{item.label}</span>
          </NavLink>
        ))}
        <div className="rail-spacer" />
        <div className="rail-foot">
          <ShellSwitcher current="react" compact />
          <span className="net-badge">{wallet.jurisdiction || 'Connecting…'}</span>
          <span>Frame #{wallet.frameHeight.toLocaleString('en-US')}</span>
        </div>
      </nav>

      <main className="main" id="wallet-content" tabIndex={-1}>
        {content}
      </main>

      <nav className={`tabbar${FLOW_ROUTES.has(pathname) ? ' flow' : ''}`} aria-label="Primary">
        {NAV.map(item => (
          <NavLink
            key={item.to}
            to={item.to}
            className={`tabbar-item${item.match(pathname) ? ' active' : ''}`}
            data-testid={`nav-${item.label.toLowerCase()}`}
          >
            <Icon name={item.icon} size={20} />
            <span>{item.label}</span>
          </NavLink>
        ))}
      </nav>

      <Guide />
      <Toasts />
    </div>
  );
}

/** The published RPC may be the stopped Hub's gateway: the owner must still reach the chain. */
function AssetRpcRecovery({ name, onReplaced }: { name: string; onReplaced: () => void }) {
  const published = getEmbeddedEnv()?.state.jReplicas.get(name)?.rpcs?.[0];
  return published ? <NetworkRpc name={name} published={published} onReplaced={onReplaced} /> : null;
}
