import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { CopyId } from '../CopyId';
import { Icon } from '../Icons';
import { KineticNumber } from '../KineticNumber';
import { TokenIcon } from '../TokenPicker';
import { useApp } from '../../runtime/store';
import { formatAmount, formatLimit, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { useBackupState } from '../../runtime/backup-state';
import type { TokenTotals, WalletView } from '../../runtime/views';
import { UnifiedCapacityBar } from './UnifiedCapacityBar';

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
 * and the actions. The five-column split and the frame counter are Pro only.
 */
export function BalancePanel({
  wallet,
  token,
  onAddMoney,
  assetSelector,
}: {
  wallet: WalletView;
  token: TokenTotals | undefined;
  onAddMoney: () => void;
  assetSelector?: ReactNode;
}) {
  const navigate = useNavigate();
  const commandReady = useApp(s => s.commandReady);
  const commandReadyReason = useApp(s => s.commandReadyReason);
  const adapterStatus = useApp(s => s.adapterStatus);
  const places = useApp(s => s.places);
  const proMode = useApp(s => s.proMode);
  const lending = walletLendingBalance(wallet);
  const visibleUsd =
    (places.onchain ? wallet.usd.onchain : 0) +
    (places.reserve ? wallet.usd.reserve : 0) +
    (places.accounts ? wallet.usd.receivable - wallet.usd.owed + claimsUsd(lending) : 0);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const visibleNet = token
    ? (places.onchain ? token.onchain : 0n) +
      (places.reserve ? token.reserve : 0n) +
      (places.accounts ? token.receivable + token.owed + (lending.get(token.tokenId) ?? 0n) : 0n)
    : 0n;
  const money = (amount: bigint): string =>
    meta ? `${formatAmount(amount, meta.decimals, meta.decimals)} ${meta.symbol}` : '0';
  const compactMoney = (amount: bigint | undefined, usdValue: number): string =>
    meta && amount !== undefined ? `${formatLimit(amount, meta.decimals)} ${meta.symbol}` : formatUsd(usdValue);
  const held = wallet.accounts.reduce(
    (sum, account) =>
      sum +
      account.tokens
        .filter(entry => entry.tokenId === token?.tokenId)
        .reduce((amount, entry) => amount + entry.derived.outTotalHold, 0n),
    0n,
  );
  const blocked = !commandReady || !wallet.frame || Boolean(wallet.error);
  const all = places.onchain && places.reserve && places.accounts;
  const disputedCount = wallet.accounts.filter(account => account.disputed).length;
  const backup = useBackupState();
  const protectionTone = disputedCount > 0 ? 'danger' : backup && backup.state !== 'current' ? 'warn' : '';

  return (
    <section className="panel wallet-overview" aria-label="Your balance">
      <div className="panel-card">
        <div className="panel-head-row">
          <div className="panel-token">
            {token ? <TokenIcon tokenId={token.tokenId} size="sm" /> : null}
            {meta ? meta.symbol : all ? 'Total balance' : 'Selected balances'}
            {meta ? <span className="faint">· {all ? 'Net balance' : 'Selected'}</span> : null}
          </div>
          {assetSelector}
        </div>
        {wallet.frame && !wallet.error ? (
          <div className="panel-amount">
            <HeroAmount text={meta ? formatAmount(visibleNet, meta.decimals, meta.decimals) : formatUsd(visibleUsd)} />
            {meta ? <span className="sym">{meta.symbol}</span> : null}
          </div>
        ) : (
          <p className="hero-label" role="status">
            {wallet.error ? 'Balance unavailable' : 'Loading balance…'}
          </p>
        )}
        {places.accounts && <LendingNote claims={[...lending].filter(([id]) => !token || id === token.tokenId)} money={token ? money : null} />}
        {wallet.frame && !wallet.error && proMode && (
          <div className="balance-sheet-strip" aria-label="Balance summary">
            <div className="bs-cell">
              <span className="bs-k">
                <i className="sw c-coll" /> Can pay (incl. credit)
              </span>
              <strong className="bs-v num">{compactMoney(token?.sendCapacity, wallet.usd.sendCapacity)}</strong>
            </div>
            <div className="bs-cell">
              <span className="bs-k">
                <i className="sw c-coll" /> Secured
              </span>
              <strong className="bs-v num">
                {compactMoney(token?.secured, token ? usdOf(token.tokenId, token.secured) : wallet.usd.secured)}
              </strong>
            </div>
            <div className="bs-cell">
              <span className="bs-k">
                <i className="sw c-room" /> Receive room
              </span>
              <strong className="bs-v num">{compactMoney(token?.receiveCapacity, wallet.usd.receiveCapacity)}</strong>
            </div>
            <div className="bs-cell">
              <span className="bs-k">
                <i className="sw c-reserve" /> Reserves
              </span>
              <strong className="bs-v num">
                {compactMoney(token?.reserve, token ? usdOf(token.tokenId, token.reserve) : wallet.usd.reserve)}
              </strong>
            </div>
            <div className="bs-cell">
              <span className="bs-k">
                <i className="sw c-onchain" /> On-chain
              </span>
              <strong className="bs-v num">
                {compactMoney(token?.onchain, token ? usdOf(token.tokenId, token.onchain) : wallet.usd.onchain)}
              </strong>
            </div>
          </div>
        )}
        {wallet.frame && places.accounts && (
          <>
            <UnifiedCapacityBar wallet={wallet} token={token} />
            <p className="note mobile-only" data-testid="home-send-capacity">
              {!commandReady
                ? adapterStatus === 'disconnected' || commandReadyReason === 'adapter-disconnected'
                  ? 'Wallet connection stopped. Reopen the wallet to continue.'
                  : 'Syncing network state…'
                : `Payment capacity: ${token ? money(token.sendCapacity) : formatUsd(wallet.usd.sendCapacity)} · includes available credit`}
            </p>
          </>
        )}
        {held > 0n && (
          <button type="button" className="wallet-pending" onClick={() => navigate('/activity')}>
            {money(held)} pending · View activity <Icon name="chevronRight" size={14} />
          </button>
        )}
        <div className="actions pills wallet-actions">
          <button
            type="button"
            className="btn primary"
            disabled={blocked}
            onClick={() => navigate('/pay')}
            data-testid="home-pay"
          >
            <Icon name="pay" size={16} />
            Pay
          </button>
          <button type="button" className="btn" onClick={() => navigate('/receive')} data-testid="home-receive">
            <Icon name="receive" size={16} />
            Receive
          </button>
          <button
            type="button"
            className="btn"
            disabled={blocked}
            onClick={() => navigate('/swap')}
            data-testid="home-swap"
          >
            <Icon name="swap" size={16} />
            Swap
          </button>
          <button type="button" className="btn" onClick={() => navigate('/move')} data-testid="home-move">
            <Icon name="arrow" size={16} />
            Move
          </button>
          <button type="button" className="btn" onClick={() => navigate('/lend')} data-testid="home-lend">
            <Icon name="bank" size={16} />
            Lend
          </button>
          <button type="button" className="btn" onClick={onAddMoney} data-testid="home-add-money">
            <Icon name="plus" size={16} />
            <span className="desktop-only">Add money</span>
            <span className="mobile-only">Add</span>
          </button>
        </div>
      </div>
      <div className="panel-foot">
        <span>
          <Icon name="eye" size={14} />
          Payment address <CopyId value={wallet.entityId} label="Entity ID" head={6} tail={4} />
        </span>
        <i className="dot" />
        {proMode ? (
          <>
            <span className="frame-live-pill">
              <i className="frame-live-dot" aria-hidden />
              Confirmed frame <strong className="num">#{wallet.frameHeight.toLocaleString('en-US')}</strong>
            </span>
            <i className="dot" />
          </>
        ) : null}
        <button
          type="button"
          className={`foot-watchtower-pill ${protectionTone}`}
          onClick={() => navigate('/sovereignty')}
        >
          <Icon name="shield" size={12} />
          {disputedCount > 0
            ? `${disputedCount} disputed`
            : (backup?.label ?? 'Security')}
        </button>
      </div>
    </section>
  );
}
