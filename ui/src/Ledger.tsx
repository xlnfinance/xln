import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowDownLeft, ArrowUpRight, ChevronRight } from 'lucide-react';
import { offersTestMoney } from './runtime/financial/test-money';
import { HistoryError } from './components/history/HistoryError';
import { TestMoney } from './components/home/TestMoney';
import { useWalletSkin } from './components/home/useWalletSkin';
import { WalletActions } from './components/home/WalletActions';
import { ActivityHead, ActivityRow } from './components/history/ActivityRow';
import { Logo } from './components/Logo';
import { useApp } from './runtime/store';
import { useWallet, type WalletView } from './runtime/views';
import { formatAmount, formatUsdLimit } from './runtime/format';
import { getTokenMeta } from './runtime/token-meta';
import { USER_ACTIVITY_TYPES, useMovements } from './runtime/financial/movements';
import { Loading } from './components/Loading';

export function LedgerEntrance({ children }: { children: ReactNode }) {
  return <main className="ledger-wallet ledger-entrance">
    <section className="ledger-access">{children}</section>
  </main>;
}

import type { CSSProperties } from 'react';

export function LedgerLayout({
  children,
  navigation,
  wallet,
  network,
  foot,
  aside,
  copilotDocked,
  copilotWidth,
}: Record<'children' | 'navigation' | 'wallet' | 'network' | 'foot', ReactNode> & {
  aside?: ReactNode;
  copilotDocked?: boolean;
  copilotWidth?: number;
}) {
  const style = copilotDocked && copilotWidth
    ? ({ '--copilot-w': `${copilotWidth}px` } as CSSProperties)
    : undefined;
  return <div className="ledger-wallet ledger-live" data-copilot={copilotDocked ? 'docked' : undefined} style={style}>
    <a className="skip-link" href="#wallet-content">Skip to wallet</a>
    <header className="ledger-mast">
      <Link className="ledger-brand" to="/" aria-label="xln"><Logo size={28} /><span>xln</span></Link>
      {wallet}
      {network}
      {navigation}
      {foot}
    </header>
    <main id="wallet-content" tabIndex={-1} className="ledger-content">
      {children}
    </main>
    {aside}
  </div>;
}

const FILTERS = ['All', 'Received', 'Sent'] as const;

export function CompactOverview() {
  const skin = useWalletSkin();
  const entity = useApp(state => state.activeEntityId);
  const ready = useApp(state => state.commandReady);
  const wallet = useWallet(entity);
  const chainId = wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
  const navigate = useNavigate();
  const hasFrame = Boolean(wallet.frame?.activeEntity && !wallet.error);
  const assets = wallet.totals.filter(total => total.active);
  return <div className="screen ledger-dashboard" data-testid="compact-overview">
    <header className="ledger-page-title"><h1>Wallet overview</h1><Link to="/activity">Activity <ArrowUpRight size={15} /></Link></header>
    <div className="ledger-money-grid">
      <section className="ledger-liquidity" aria-label="Payment capacity">
        <div className="ledger-engraving" aria-hidden="true" />
        <div><h2>Available to pay</h2>{hasFrame ? <><strong>{formatUsdLimit(wallet.usd.sendCapacity)}</strong><p>USD estimate, including available credit</p></>
          : wallet.error ? <p>Balance unavailable</p> : <Loading size="amount" label="Loading balance…" />}</div>
        {skin ? <WalletActions skin={skin} blocked={!ready || !hasFrame} /> : (
          <div className="ledger-money-actions">
            <button disabled={!ready || !hasFrame} onClick={() => navigate('/pay')} data-testid="home-pay">Pay <ArrowUpRight size={17} /></button>
            <Link to="/receive" data-testid="home-receive">Receive <ArrowDownLeft size={17} /></Link>
          </div>
        )}
      </section>
      <section className="ledger-assets" aria-labelledby="ledger-assets-title">
        <header><h2 id="ledger-assets-title">Assets</h2><Link to="/assets" aria-label="Open assets"><ArrowUpRight size={18} /></Link></header>
        {hasFrame && assets.length > 0 ? <dl>{assets.slice(0, 4).map(total => {
          const meta = getTokenMeta(total.tokenId);
          return <div key={total.tokenId}><dt>{meta.symbol}</dt><dd>{formatAmount(total.net, meta.decimals, meta.decimals)}</dd></div>;
        })}</dl> : hasFrame || wallet.error ? <p className="ledger-note">{wallet.error || 'No money in this wallet yet.'}</p> : <Loading rows={3} label="Loading assets…" />}
        {!skin && <footer><Link to="/swap" data-testid="home-swap">Swap assets <ChevronRight size={15} /></Link><Link to="/lend">Lending <ChevronRight size={15} /></Link></footer>}
      </section>
    </div>
    {offersTestMoney(chainId) && (
      <details className="ledger-faucet"><summary data-testid="home-test-funds">Test funds</summary><TestMoney key={wallet.entityId} wallet={wallet} /></details>
    )}
    <LedgerJournal key={wallet.entityId} wallet={wallet} />
  </div>;
}

export function LedgerJournal({ wallet }: { wallet: WalletView }) {
  const navigate = useNavigate();
  const accounts = useMemo(() => wallet.accounts.map(a => a.counterpartyId), [wallet.accounts]);
  const journal = useMovements(wallet.entityId, USER_ACTIVITY_TYPES, 80, accounts);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('All');
  const entries = journal.movements.filter(row =>
    !row.technical && (filter === 'All' || row.direction === (filter === 'Received' ? 'in' : 'out'))
  ).slice(0, 10);
  return (
    <section className="ledger-journal" aria-labelledby="ledger-journal-title">
      <header><h2 id="ledger-journal-title">Recent activity</h2><div className="ledger-filters" role="group" aria-label="Filter recent activity">
        {FILTERS.map(f => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>{f}</button>)}
      </div></header>
      {journal.error ? <HistoryError message={journal.error} retry={journal.refresh} />
        : journal.loading && entries.length === 0 ? <Loading rows={10} label="Loading activity…" />
        : entries.length > 0 ? <div className="dtable"><ActivityHead />{entries.map(row =>
          <ActivityRow key={row.id} movement={row} names={wallet.names} onClick={() => navigate('/activity', { state: { movementId: row.id } })} />
        )}</div> : <p className="ledger-note">{journal.partial ? 'Earlier activity is unavailable on this device.' : journal.nextBeforeHeight !== null ? 'Nothing among the latest movements.' : filter === 'All' ? 'No activity yet.' : `Nothing ${filter.toLowerCase()} yet.`}</p>}
      <Link className="journal-more" to="/activity"><ChevronRight size={16} />More</Link>
    </section>
  );
}
