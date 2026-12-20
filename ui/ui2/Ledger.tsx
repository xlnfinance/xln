import { useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, BookOpen, ChevronRight, LockKeyhole, SlidersHorizontal } from 'lucide-react';
import { VALUELESS_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
import { ShellSwitcher } from '../src/components/ShellSwitcher';
import { EntitySwitcher } from '../src/components/EntitySwitcher';
import { TestMoney } from '../src/components/home/TestMoney';
import { useWalletSkin } from '../src/components/home/useWalletSkin';
import { WalletActions } from '../src/components/home/WalletActions';
import { ActivityHead, ActivityRow } from '../src/components/history/ActivityRow';
import { Logo } from '../src/components/Logo';
import { useApp } from '../src/runtime/store';
import { useWallet } from '../src/runtime/views';
import { formatAmount, formatUsd } from '../src/runtime/format';
import { getTokenMeta } from '../src/runtime/token-meta';
import { USER_ACTIVITY_TYPES, useMovements } from '../src/runtime/financial/movements';
import type { WalletLayoutProps } from '../src/components/Shell';

const dateLabel = () => new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric', year: 'numeric' }).format(new Date());

function Masthead({ connected, navigation }: { connected: boolean; navigation?: ReactNode }) {
  return <header className="ledger-mast">
    <Link className="ledger-brand" to="/" aria-label="XLN"><Logo size={32} /></Link>
    {navigation ?? (connected && <nav aria-label="Wallet navigation">
      <NavLink end to="/">Overview</NavLink><NavLink to="/activity">Journal</NavLink>
      <NavLink to="/manage">Accounts</NavLink><NavLink to="/settings" aria-label="Wallet settings"><SlidersHorizontal size={17} /></NavLink>
    </nav>)}
    <time>{dateLabel()}</time>
  </header>;
}

export function LedgerEntrance({ children }: { children: ReactNode }) {
  return <div className="ledger-wallet ledger-entrance">
    <Masthead connected={false} />
    <main className="ledger-opening">
      <section className="ledger-cover" aria-labelledby="ledger-title">
        <div className="ledger-cover-text"><h1 id="ledger-title">Wallet<br /><i>ledger.</i></h1>
          <p>Payments, balances and signed receipts<br className="ledger-wide-break" /> in one account book.</p>
        </div>
        <div className="ledger-engraving" aria-hidden="true" />
        <div className="ledger-cover-foot"><BookOpen size={17} /><span>XLN Wallet</span></div>
      </section>
      <section className="ledger-access" aria-label="Wallet access">
        <div className="ledger-access-head"><LockKeyhole size={19} /><h2>Open your wallet</h2></div>
        {children}
      </section>
    </main>
  </div>;
}

export function LedgerLayout({ children, wallet, navigation }: WalletLayoutProps & { navigation?: ReactNode }) {
  return <div className="ledger-wallet ledger-live">
    <a className="skip-link" href="#wallet-content">Skip to wallet</a>
    <Masthead connected navigation={navigation} />
    <main id="wallet-content" tabIndex={-1} className="ledger-content">
      {!navigation && <div className="ledger-context"><EntitySwitcher name={wallet.name} status={null} /><span>{wallet.jurisdiction || 'Network pending'}</span></div>}
      {children}
      <footer className="ledger-shell-choice"><ShellSwitcher compact /></footer>
    </main>
  </div>;
}

const FILTERS = ['All', 'Received', 'Sent'] as const;

export function LedgerDashboard() {
  const skin = useWalletSkin();
  const entity = useApp(state => state.activeEntityId);
  const ready = useApp(state => state.commandReady);
  const wallet = useWallet(entity);
  const testWallet = useApp(state => state.vaults.some(vault => vault.id === state.activeVaultId && vault.kind === 'test'));
  const chainId = wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
  const navigate = useNavigate();
  const hasFrame = Boolean(wallet.frame?.activeEntity && !wallet.error);
  const assets = wallet.totals.filter(total => total.active);
  return <div className="ledger-dashboard">
    <header className="ledger-page-title"><h1>Wallet overview</h1><Link to="/activity">Open journal <ArrowUpRight size={15} /></Link></header>
    <div className="ledger-money-grid">
      <section className="ledger-liquidity" aria-label="Payment capacity">
        <div className="ledger-engraving" aria-hidden="true" />
        <div><h2>Available to pay</h2><strong>{hasFrame ? formatUsd(wallet.usd.sendCapacity) : '—'}</strong>
          <p>{hasFrame ? 'USD estimate, including available credit' : wallet.error ? 'Balance unavailable' : 'Waiting for a confirmed frame'}</p></div>
        {skin ? <WalletActions skin={skin} blocked={!ready || !hasFrame} /> : (
          <div className="ledger-money-actions">
            <button disabled={!ready || !hasFrame} onClick={() => navigate('/pay')}>Pay <ArrowUpRight size={17} /></button>
            <Link to="/receive">Receive <ArrowDownLeft size={17} /></Link>
          </div>
        )}
      </section>
      <section className="ledger-assets" aria-labelledby="ledger-assets-title">
        <header><h2 id="ledger-assets-title">Asset positions</h2><Link to="/assets" aria-label="Open assets"><ArrowUpRight size={18} /></Link></header>
        {hasFrame && assets.length > 0 ? <dl>{assets.slice(0, 4).map(total => {
          const meta = getTokenMeta(total.tokenId);
          return <div key={total.tokenId}><dt>{meta.symbol}</dt><dd>{formatAmount(total.net, meta.decimals, meta.decimals)}</dd></div>;
        })}</dl> : <p className="ledger-note">{hasFrame ? 'No active assets in this wallet.' : wallet.error || 'Waiting for asset positions…'}</p>}
        {!skin && <footer><Link to="/swap">Swap assets <ChevronRight size={15} /></Link><Link to="/lend">Lending <ChevronRight size={15} /></Link></footer>}
      </section>
    </div>
    {testWallet && typeof chainId === 'number' && VALUELESS_CHAIN_IDS.has(chainId) && (
      <details className="ledger-faucet"><summary>Test funds</summary><TestMoney key={wallet.entityId} wallet={wallet} /></details>
    )}
    <LedgerJournal key={wallet.entityId} wallet={wallet} />
  </div>;
}

export function LedgerJournal({ wallet }: Pick<WalletLayoutProps, 'wallet'>) {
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
      {journal.error ? <p role="alert" className="ledger-note">{journal.error}</p>
        : journal.loading && entries.length === 0 ? <p role="status" className="ledger-note">Reading committed activity…</p>
        : entries.length > 0 ? <div className="dtable"><ActivityHead />{entries.map((row, i) =>
          <ActivityRow key={row.id} movement={row} names={wallet.names} first={i === 0} onClick={() => navigate('/activity', { state: { movementId: row.id } })} />
        )}</div> : <p className="ledger-note">{journal.partial ? 'Earlier activity is unavailable on this device.' : journal.nextBeforeHeight !== null ? 'No matching entries in this window.' : 'No matching entries yet.'}</p>}
      <Link className="ledger-journal-link" to="/activity">Browse full journal <ArrowRight size={16} /></Link>
    </section>
  );
}
