import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, ChevronRight } from 'lucide-react';
import { offersTestMoney } from './runtime/financial/test-money';
import { HistoryError } from './components/history/HistoryError';
import { EntitySwitcher } from './components/EntitySwitcher';
import { TestMoney } from './components/home/TestMoney';
import { useWalletSkin } from './components/home/useWalletSkin';
import { WalletActions } from './components/home/WalletActions';
import { ActivityHead, ActivityRow } from './components/history/ActivityRow';
import { Logo } from './components/Logo';
import { PendingBatch } from './components/PendingBatch';
import { useApp } from './runtime/store';
import { useWallet, type WalletView } from './runtime/views';
import { formatAmount, formatUsd } from './runtime/format';
import { getTokenMeta } from './runtime/token-meta';
import { USER_ACTIVITY_TYPES, useMovements } from './runtime/financial/movements';
import { Loading } from './components/Loading';

const dateLabel = () => new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric', year: 'numeric' }).format(new Date());

function Masthead({ navigation }: { navigation?: ReactNode }) {
  return <header className="ledger-mast">
    <Link className="ledger-brand" to="/" aria-label="XLN"><Logo size={32} /></Link>
    {navigation}
    <time>{dateLabel()}</time>
  </header>;
}

export function LedgerEntrance({ children }: { children: ReactNode }) {
  return <main className="ledger-wallet ledger-entrance">
    <section className="ledger-access" aria-labelledby="wallet-access">
      <h1 id="wallet-access">Open your wallet</h1>
      {children}
    </section>
  </main>;
}

export function LedgerLayout({ children, navigation }: { children: ReactNode; navigation: ReactNode }) {
  return <div className="ledger-wallet ledger-live">
    <a className="skip-link" href="#wallet-content">Skip to wallet</a>
    <Masthead navigation={navigation} />
    <main id="wallet-content" tabIndex={-1} className="ledger-content">
      {children}
    </main>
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
    <EntitySwitcher name={wallet.name} status={null} />
    <header className="ledger-page-title"><h1>Wallet overview</h1><Link to="/activity">Open journal <ArrowUpRight size={15} /></Link></header>
    <PendingBatch wallet={wallet} compact />
    <div className="ledger-money-grid">
      <section className="ledger-liquidity" aria-label="Payment capacity">
        <div className="ledger-engraving" aria-hidden="true" />
        <div><h2>Available to pay</h2>{hasFrame ? <><strong>{formatUsd(wallet.usd.sendCapacity)}</strong><p>USD estimate, including available credit</p></>
          : wallet.error ? <p>Balance unavailable</p> : <Loading size="amount" label="Loading balance…" />}</div>
        {skin ? <WalletActions skin={skin} blocked={!ready || !hasFrame} /> : (
          <div className="ledger-money-actions">
            <button disabled={!ready || !hasFrame} onClick={() => navigate('/pay')}>Pay <ArrowUpRight size={17} /></button>
            <Link to="/receive">Receive <ArrowDownLeft size={17} /></Link>
          </div>
        )}
      </section>
      <section className="ledger-assets" aria-labelledby="ledger-assets-title">
        <header><h2 id="ledger-assets-title">Assets</h2><Link to="/assets" aria-label="Open assets"><ArrowUpRight size={18} /></Link></header>
        {hasFrame && assets.length > 0 ? <dl>{assets.slice(0, 4).map(total => {
          const meta = getTokenMeta(total.tokenId);
          return <div key={total.tokenId}><dt>{meta.symbol}</dt><dd>{formatAmount(total.net, meta.decimals, meta.decimals)}</dd></div>;
        })}</dl> : hasFrame || wallet.error ? <p className="ledger-note">{wallet.error || 'No active assets in this wallet.'}</p> : <Loading rows={3} label="Loading assets…" />}
        {!skin && <footer><Link to="/swap">Swap assets <ChevronRight size={15} /></Link><Link to="/lend">Lending <ChevronRight size={15} /></Link></footer>}
      </section>
    </div>
    {offersTestMoney(chainId) && (
      <details className="ledger-faucet"><summary>Test funds</summary><TestMoney key={wallet.entityId} wallet={wallet} /></details>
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
  ).slice(0, 6);
  return (
    <section className="ledger-journal" aria-labelledby="ledger-journal-title">
      <header><h2 id="ledger-journal-title">Transaction journal</h2><div className="ledger-filters" role="group" aria-label="Filter recent entries">
        {FILTERS.map(f => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>{f}</button>)}
      </div></header>
      {journal.error ? <HistoryError message={journal.error} retry={journal.refresh} />
        : journal.loading && entries.length === 0 ? <Loading rows={6} label="Loading activity…" />
        : entries.length > 0 ? <div className="dtable"><ActivityHead />{entries.map(row =>
          <ActivityRow key={row.id} movement={row} names={wallet.names} onClick={() => navigate('/activity', { state: { movementId: row.id } })} />
        )}</div> : <p className="ledger-note">{journal.partial ? 'Earlier activity is unavailable on this device.' : journal.nextBeforeHeight !== null ? 'No matching entries in this window.' : 'No matching entries yet.'}</p>}
      <Link className="ledger-journal-link" to="/activity">All activity <ArrowRight size={16} /></Link>
    </section>
  );
}
