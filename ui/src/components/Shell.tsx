import { useEffect, useLayoutEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useApp } from '../runtime/store';
import type { ReactNode } from 'react';
import { ErrorText } from './ErrorText';
import { Icon, type IconName } from './Icons';
import { Toasts } from './Toasts';
import { Palette } from './Palette';
import { ChainSyncNotices, NetworkMenu, moneyKind } from './NetworkMenu';
import { TutorialButton } from './TutorialButton';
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
import { useBatchMark } from './PendingBatch';
import type { TranslationKey } from '../i18n';
import { useI18n } from '../i18n/useI18n';
import { CopilotDock } from '../copilot/CopilotDock';
import { SpotlightLayer } from '../copilot/SpotlightLayer';
import { useCopilotStore } from '../copilot/store';

type Place = { to: string; labelKey: TranslationKey; icon: IconName; match: (pathname: string) => boolean };

const place = (to: string, labelKey: TranslationKey, icon: IconName, ...under: string[]): Place =>
  ({ to, labelKey, icon, match: pathname => pathname === to || under.some(path => pathname.startsWith(path)) });
// Pay, Receive and Swap are flows pushed over Home with a back control, so no action is offered twice on one screen.
const HOME = place('/', 'nav.home', 'home', '/pay', '/receive', '/swap', '/move');
const ACCOUNTS = place('/manage', 'nav.accounts', 'accounts', '/accounts');
const ACTIVITY = place('/activity', 'nav.activity', 'activity');
const SECURITY = place('/sovereignty', 'nav.security', 'shield');

/** The bar of a phone holds five places. More names every other one. */
const TABS: Place[] = [HOME, ACCOUNTS, ACTIVITY, SECURITY,
  place('/more', 'nav.more', 'more', '/batch', '/assets', '/lend', '/ownership', '/settings', '/desk', '/inspector', '/graph3d', '/manage/clauses', '/copilot')];

/** A wide screen has room to name every section. */
const COLUMN: Place[][] = [
  [HOME, ACCOUNTS, ACTIVITY, place('/batch', 'nav.jBatch', 'batch')],
  [place('/assets', 'nav.assets', 'wallet'), place('/lend', 'nav.lending', 'bank'), place('/ownership', 'nav.companies', 'company')],
  [SECURITY, place('/settings', 'nav.settings', 'settings')],
  [place('/desk', 'nav.tradingDesk', 'desk'), place('/inspector', 'nav.inspector', 'graph'), place('/graph3d', 'nav.graph3d', 'graph'), place('/manage/clauses', 'nav.clauseLab', 'lab'), place('/copilot', 'nav.copilot', 'bolt')],
];

export function Shell({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const navigation = useNavigationType();
  const copilotMode = useCopilotStore(s => s.mode);
  const copilotWidth = useCopilotStore(s => s.dockWidth);
  const hasSpotlight = useCopilotStore(s => s.activeSpotlight !== null);
  const copilotDocked = copilotMode === 'docked' && pathname !== '/copilot';

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'j') return;
      event.preventDefault();
      const store = useCopilotStore.getState();
      if (event.shiftKey) {
        if (pathname === '/copilot') {
          store.setMode('docked');
          navigate(store.returnTo || '/');
        } else {
          store.setReturnTo(`${pathname}${search}${hash}`);
          store.setMode('full');
          navigate('/copilot');
        }
        return;
      }
      if (pathname === '/copilot') {
        store.setMode('docked');
        navigate(store.returnTo || '/');
      } else {
        store.setMode(store.mode === 'docked' ? 'closed' : 'docked');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pathname, search, hash, navigate]);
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
  const waiting = useBatchMark(wallet);
  /** The entry of the J-batch says on every screen that one is there. */
  const entry = ({ to, labelKey, icon, match }: Place, className: string, size: number): ReactNode => {
    const mark = to === '/batch' ? waiting : null;
    return (
      <Link key={to} to={to} className={`${className}${match(pathname) ? ' active' : ''}`} aria-current={match(pathname) ? 'page' : undefined}
        data-testid={`nav-${to.split('/').pop() || 'home'}`}>
        <Icon name={icon} size={size} />
        <span>{t(labelKey)}</span>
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
            <div className="card">
              <h2>{pending.title}</h2>
              <p>{pending.note}</p>
              <Link className="btn" to="/ownership">{creator ? t('nav.connectDevices') : t('nav.viewGovernance')}</Link>
            </div>
          </section>
        ) : contentMounted || showContent ? children : null}
      </div>
      {!assets.ready || (assets.error && !assets.sourceAdvance) ? (
        <section
          className="screen"
          role={assets.error && !assets.sourceAdvance ? 'alert' : undefined}
          data-testid="asset-snapshot-status"
        >
          {(!assets.error || assets.sourceAdvance) && (
            <Loading size="page" rows={6} label={assets.sourceAdvance ? t('common.newBlockReloading') : t('common.loadingAssets')} />
          )}
          {assets.error && (
            <>
              {!assets.sourceAdvance && <h1>{navigator.onLine === false ? t('common.youAreOffline') : t('errors.loadAssetsFailed')}</h1>}
              {navigator.onLine === false && (
                <p>{t('common.offlinePaymentNote')}</p>
              )}
              <div className="note"><ErrorText message={assets.error} /></div>
              <button className="btn" onClick={assets.retry}>
                {t('common.retry')}
              </button>
              <Link className="btn quiet" to="/sovereignty">{t('nav.securityAndRecovery')}</Link>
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
      <LedgerLayout
        wallet={
          <EntitySwitcher name={wallet.name} status={<span className="note">{moneyKind(network?.chainId)}</span>} />
        }
        network={<NetworkMenu wallet={wallet} />}
        foot={<TutorialButton className="place" />}
        navigation={
          <nav className="ledger-primary" aria-label={t('nav.primary')}>
            {COLUMN.map(group => <div key={group[0]?.to}>{group.map(item => entry(item, 'place', 18))}</div>)}
          </nav>
        }
        copilotDocked={copilotDocked}
        copilotWidth={copilotWidth}
        aside={copilotDocked ? <CopilotDock /> : null}
      >
        {content}
      </LedgerLayout>

      {waiting && pathname !== '/batch' ? (
        <Link className="batch-bar phone-only" to="/batch" data-testid="batch-strip"><Icon name="batch" size={18} />{t('nav.jBatch')} <b className={`nav-count${waiting.acts ? ' acts' : ''}`}>{waiting.text}</b><Icon name="chevronRight" size={16} /></Link>
      ) : null}
      <nav className="tabbar" aria-label={t('nav.primary')}>
        {TABS.map(item => entry(item, 'tabbar-item', 20))}
      </nav>

      {hasSpotlight ? <SpotlightLayer /> : null}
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
