import { useEffect, useLayoutEffect, useState } from 'react';
import { Link, useLocation, useNavigationType } from 'react-router-dom';
import { useApp } from '../runtime/store';
import type { ReactNode } from 'react';
import { ErrorText } from './ErrorText';
import { Icon, type IconName } from './Icons';
import { Toasts } from './Toasts';
import { Palette } from './Palette';
import { ChainSyncNotices, NetworkMenu } from './NetworkMenu';
import { ProtectionNotice } from './ProtectionNotice';
import { TowerNotices } from './NewerState';
import { Tour } from './Tour';
import { Guide } from './guide/Guide';
import { useExternalWalletSync } from '../runtime/financial/external';
import { useWallet } from '../runtime/views';
import { LedgerLayout } from '../Ledger';
import { boardDeviceStatus, walletScreen } from './wallet-screen';
import { BoardNotice } from './ownership/BoardNotice';
import { EntitySwitcher } from './EntitySwitcher';
import { isNumbered } from '../runtime/financial/ownership';
import { NetworkRpc } from './Networks';
import { getEmbeddedEnv } from '../runtime/adapter';
import { observeFundingBatches } from '../runtime/financial/funding-submission';
import { useRecoverySync } from '../runtime/recovery-sync';
import { Loading } from './Loading';
import { useChainRead } from '../runtime/hooks';
import { batchMark } from './PendingBatch';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';

type Place = { to: string; label: string; icon: IconName; match: (pathname: string) => boolean };

/**
 * The places of the bar on a phone. Pay, Receive and Swap are flows pushed over Home with a
 * back control, so no action is ever offered twice on one screen.
 */
const TABS: Place[] = [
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
  {
    to: '/manage',
    label: 'Accounts',
    icon: 'accounts',
    match: pathname =>
      pathname.startsWith('/manage') ||
      pathname.startsWith('/inspector') ||
      pathname.startsWith('/assets') ||
      pathname.startsWith('/lend') ||
      pathname.startsWith('/ownership') ||
      pathname.startsWith('/sovereignty') ||
      pathname.startsWith('/desk'),
  },
  { to: '/activity', label: 'Activity', icon: 'activity', match: pathname => pathname.startsWith('/activity') },
  { to: '/batch', label: 'J-batch', icon: 'batch', match: pathname => pathname === '/batch' },
  { to: '/settings', label: 'Settings', icon: 'settings', match: pathname => pathname.startsWith('/settings') },
];

const [HOME, , ACTIVITY, BATCH, SETTINGS] = TABS as [Place, Place, Place, Place, Place];
const place = (to: string, label: string, icon: IconName): Place => ({ to, label, icon, match: pathname => pathname === to });

/** A wide screen has room to name every section, so nothing hides behind Accounts there. */
const COLUMN: Place[][] = [
  [HOME, place('/manage', 'Accounts', 'accounts'), ACTIVITY, BATCH],
  [place('/assets', 'Assets', 'wallet'), place('/lend', 'Lending', 'bank'), place('/ownership', 'Companies', 'company')],
  [place('/sovereignty', 'Security', 'shield'), SETTINGS],
  [place('/desk', 'Trading desk', 'desk'), place('/inspector', 'Inspector', 'graph'), place('/manage/clauses', 'Clause lab', 'lab')],
];

export function Shell({ children }: { children: ReactNode }) {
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
  // Without a signed frame there is nothing to show yet, unless this signer is the whole board and starts it alone.
  const pendingBoard = boardReady && isNumbered(wallet.entityId) && !board?.height &&
    (config?.validators.some(validator => validator.toLowerCase() !== wallet.signerId) ?? false);
  // Nothing is read for a wallet that only watches.
  const assetsState = assets.ready ? 'ready' : assets.error || !wallet.signerId ? 'unavailable' : 'reading';
  const screen = walletScreen(pathname, boardReady, pendingBoard, assetsState);
  const creator = Boolean(wallet.signerId) && config?.validators?.[0]?.toLowerCase() === wallet.signerId;
  const pending = pendingBoard ? boardDeviceStatus(board?.height, creator) : null;
  const showContent = screen !== 'loading';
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
  const sending = useChainRead<JGasCheck>('j-gas', batches?.sentBatch ? wallet.entityId : null).data;
  const waiting = batchMark(batches, sending?.failure);
  /** The entry of the J-batch says on every screen that one is there. */
  const entry = ({ to, label, icon, match }: Place, className: string, size: number): ReactNode => {
    const mark = to === '/batch' ? waiting : null;
    return (
      <Link key={to} to={to} className={`${className}${match(pathname) ? ' active' : ''}`} aria-current={match(pathname) ? 'page' : undefined}
        data-testid={`nav-${to.split('/').pop() || 'home'}`}>
        <Icon name={icon} size={size} />
        <span>{label}</span>
        {mark ? <b className={`nav-count${mark.acts ? ' acts' : ''}`} data-testid="nav-batch-mark">{mark.text}</b> : null}
      </Link>
    );
  };
  const clearScreenToasts = useApp(s => s.clearScreenToasts);
  useEffect(() => clearScreenToasts(), [pathname, clearScreenToasts]);

  const content = (
    <>
      <ChainSyncNotices />
      {/* The balance below is an old one and a payment from it is not answered, so this stands before both. */}
      <TowerNotices />
      <ProtectionNotice />
      {config && board && <BoardNotice wallet={wallet} board={board} />}
      {/* Asset refresh must not remount the guide and replay its chapter navigation. */}
      <Tour />
      {/* Preserve a flow's draft during refresh/entity changes without showing
          stale balances or allowing commands before the new snapshot is ready. */}
      <div hidden={!showContent} inert={!showContent} style={{ display: showContent ? 'contents' : 'none' }}>
        {screen === 'quorum' && pending ? (
          <section className="screen" data-testid="quorum-pending">
            <EntitySwitcher name={wallet.name} status={pending.title} />
            <div className="card">
              <h2>{pending.title}</h2>
              <p>{pending.note}</p>
              <Link className="btn" to="/ownership">{creator ? 'Connect devices' : 'View governance'}</Link>
            </div>
          </section>
        ) : contentMounted || showContent ? children : null}
      </div>
      {!assets.ready ? (
        <section
          className="screen"
          role={assets.error && !assets.sourceAdvance ? 'alert' : undefined}
          data-testid="asset-snapshot-status"
        >
          {(!assets.error || assets.sourceAdvance) && (
            <Loading size="page" rows={6} label={assets.sourceAdvance ? 'A new block arrived during the read. Reading your assets again…' : 'Loading your assets…'} />
          )}
          {assets.error && (
            <>
              {!assets.sourceAdvance && <h1>{navigator.onLine === false ? 'You are offline' : 'Could not load your assets'}</h1>}
              {navigator.onLine === false && (
                <p>
                  A payment that you already sent is saved on this device. It goes through or comes back by itself once you
                  are online again, so do not send it a second time.
                </p>
              )}
              <div className="note"><ErrorText message={assets.error} /></div>
              <button className="btn" onClick={assets.retry}>
                Retry
              </button>
              <Link className="btn quiet" to="/sovereignty">Security and recovery</Link>
              <AssetRpcRecovery name={wallet.jurisdiction} onReplaced={assets.retry} />
            </>
          )}
        </section>
      ) : null}
    </>
  );

  return (
    <div className="app ledger-app">
      <Palette />
      <LedgerLayout network={<NetworkMenu wallet={wallet} />} navigation={
        <nav className="ledger-primary" aria-label="Primary">
          {COLUMN.map(group => <div key={group[0]?.to}>{group.map(item => entry(item, 'place', 18))}</div>)}
        </nav>
      }>
        {content}
      </LedgerLayout>

      {waiting && pathname !== '/batch' ? (
        <Link className="batch-strip phone-only" to="/batch" data-testid="batch-strip">J-batch: {waiting.text}<Icon name="chevronRight" size={16} /></Link>
      ) : null}
      <nav className="tabbar" aria-label="Primary">
        {TABS.map(item => entry(item, 'tabbar-item', 20))}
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
