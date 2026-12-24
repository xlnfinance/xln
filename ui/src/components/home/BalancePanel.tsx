import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { CopyId } from '../CopyId';
import { Icon } from '../Icons';
import { KineticNumber } from '../KineticNumber';
import { TokenIcon } from '../TokenPicker';
import { ACCESS_ENDED } from '../../runtime/commands';
import { useApp } from '../../runtime/store';
import { formatAmount, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { hasOpenDispute } from '../../runtime/financial/manage-accounts';
import { claimsUsd } from '../../runtime/financial/prices';
import { useBackupState } from '../../runtime/backup-state';
import { usePartialBalance, type TokenTotals, type WalletView } from '../../runtime/views';
import { UnifiedCapacityBar } from './UnifiedCapacityBar';
import { useWalletSkin } from './useWalletSkin';
import { WalletActions } from './WalletActions';
import { Loading } from '../Loading';

/** Loans and savings sit outside the account balance; each changes the total, so each is named. */
function LendingNote({ claims, money }: { claims: ReadonlyArray<[number, bigint]>; money: ((amount: bigint) => string) | null }) {
  const total = (rows: typeof claims): string => {
    const sum = money ? money(rows.reduce((value, [, amount]) => value + amount, 0n)) : formatUsd(claimsUsd(rows));
    return sum.replace(/^[-−]/, '');
  };
  const loans = claims.filter(([, amount]) => amount < 0n);
  const savings = claims.filter(([, amount]) => amount > 0n);
  return (
    <>
      {loans.length > 0 && <p className="note" data-testid="home-loan-debt"><b>You owe {total(loans)}</b> on loans. It is already subtracted from this balance.</p>}
      {savings.length > 0 && <p className="note" data-testid="home-savings">{total(savings)} of this is in savings. The bank owes it to you; only collateral secures it.</p>}
    </>
  );
}

/** The exact committed amount; digits past the cent are dimmed, never rounded away. */
function HeroAmount({ text }: { text: string }) {
  return <KineticNumber value={text} className="display num" dimAfterCents testId="home-total" />;
}

/**
 * Net balance with what is owed already taken off, what can be sent and received,
 * and the actions. Credit only increases payment capacity.
 */
export function BalancePanel({
  wallet,
  lending,
  token,
  onAddMoney,
  assetSelector,
}: {
  wallet: WalletView;
  lending: ReadonlyMap<number, bigint>;
  token: TokenTotals | undefined;
  onAddMoney: () => void;
  assetSelector?: ReactNode;
}) {
  const navigate = useNavigate();
  const skin = useWalletSkin();
  const commandReady = useApp(s => s.commandReady);
  const commandReadyReason = useApp(s => s.commandReadyReason);
  const adapterStatus = useApp(s => s.adapterStatus);
  const places = useApp(s => s.places);
  const proMode = useApp(s => s.proMode);
  const cashUsd = (places.onchain ? wallet.usd.onchain : 0) + (places.reserve ? wallet.usd.reserve : 0);
  const visibleUsd = cashUsd + (places.accounts ? wallet.usd.receivable - wallet.usd.owed + claimsUsd(lending) : 0);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const cash = (places.onchain && token ? token.onchain : 0n) + (places.reserve && token ? token.reserve : 0n);
  const visibleNet = cash + (places.accounts && token ? token.receivable + token.owed + (lending.get(token.tokenId) ?? 0n) : 0n);
  const money = (amount: bigint): string =>
    meta ? `${formatAmount(amount, meta.decimals, meta.decimals)} ${meta.symbol}` : '0';
  const amount = (field: 'inDispute' | 'owedInDispute' | 'awaitingRepayment') =>
    token ? money(token[field]) : formatUsd(wallet.usd[field]);
  const owesInDispute = (token ?? wallet.usd).owedInDispute > 0;
  const partial = usePartialBalance(wallet, places, token?.tokenId);
  const held = wallet.accounts.reduce(
    (sum, account) =>
      sum +
      account.tokens
        .filter(entry => entry.tokenId === token?.tokenId)
        .reduce((amount, entry) => amount + entry.derived.outTotalHold, 0n),
    0n,
  );
  const loaded = wallet.frame?.activeEntity && !wallet.error;
  const blocked = !commandReady || !loaded;
  const all = places.onchain && places.reserve && places.accounts;
  const disputedCount = wallet.accounts.filter(hasOpenDispute).length;
  const backup = useBackupState();

  return (
    <section className="panel wallet-overview" aria-label="Your balance">
      <div className="panel-card">
        <div className="ledger-engraving" aria-hidden="true" />
        <div className="panel-head-row">
          <div className="panel-token">
            {token ? <TokenIcon tokenId={token.tokenId} size="sm" /> : null}
            {meta && <span>{meta.symbol} · </span>}
            {partial ? 'Partial balance · loaded data only' : all ? 'Total balance' : 'Selected balances'}
          </div>
          {assetSelector}
        </div>
        {loaded ? (
          <>
            <div className="panel-amount">
              <HeroAmount text={meta ? formatAmount(visibleNet, meta.decimals, meta.decimals) : formatUsd(visibleUsd)} />
              {meta ? <span className="sym">{meta.symbol}</span> : null}
            </div>
            {places.accounts && <UnifiedCapacityBar wallet={wallet} token={token} />}
            {places.accounts && disputedCount > 0 && (
              <p className="note st-dispute" data-testid="home-in-dispute">
                {owesInDispute && <>You owe <strong className="num">{amount('owedInDispute')}</strong> in dispute</>}
                {(!owesInDispute || (token ?? wallet.usd).inDispute > 0) && (
                  <>{owesInDispute && ' · '}In dispute <strong className="num">{amount('inDispute')}</strong></>
                )}
              </p>
            )}
            {places.accounts && (token ?? wallet.usd).awaitingRepayment > 0 && (
              <p className="note" data-testid="home-awaiting-repayment">
                Awaiting repayment <b className="num">{amount('awaitingRepayment')}</b> · excluded from your balance
              </p>
            )}
          </>
        ) : wallet.error ? <p className="hero-label" role="status">Balance unavailable</p> : <Loading size="amount" label="Loading balance…" />}
        {loaded && places.accounts && <LendingNote claims={[...lending].filter(([id]) => !token || id === token.tokenId)} money={token ? money : null} />}
        {loaded && !commandReady && commandReadyReason !== 'HALTED_REQUIRES_OPERATOR' && (
          <p className="note" role="status">
            {adapterStatus === 'disconnected' || commandReadyReason === 'adapter-disconnected' || commandReadyReason === ACCESS_ENDED
              ? 'Wallet connection stopped. Reopen the wallet to continue.'
              : 'Syncing network state…'}
          </p>
        )}
        {loaded && places.accounts && held > 0n && (
          <button type="button" className="wallet-pending" onClick={() => navigate('/activity')}>
            {money(held)} pending · View activity <Icon name="chevronRight" size={14} />
          </button>
        )}
        <WalletActions skin={skin} blocked={blocked}>
          <button type="button" className="btn" onClick={onAddMoney} data-testid="home-add-money">
            <Icon name="plus" size={16} />
            <span className="desktop-only">Add money</span>
            <span className="mobile-only">Add</span>
          </button>
        </WalletActions>
      </div>
      <div className="panel-foot">
        <span>
          <Icon name="eye" size={14} />
          Payment address <CopyId value={wallet.entityId} label="Entity ID" head={6} tail={4} />
        </span>
        <i className="dot" />
        {proMode ? (
          <>
            <span>
              Confirmed frame <strong className="num">#{wallet.frameHeight.toLocaleString('en-US')}</strong>
            </span>
            <i className="dot" />
          </>
        ) : null}
        <button
          type="button"
          aria-label={disputedCount ? undefined : backup?.label}
          className={disputedCount > 0 ? 'st-dispute' : undefined}
          onClick={() => navigate('/sovereignty')}
        >
          <Icon name="shield" size={12} />
          {disputedCount > 0
            ? `${disputedCount} disputed`
            : backup?.state === 'none' ? 'Not backed up' : 'Security'}
        </button>
      </div>
    </section>
  );
}
