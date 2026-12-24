import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ACCESS_ENDED } from '../../runtime/commands';
import { hasOpenDispute } from '../../runtime/financial/manage-accounts';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { formatAmount, formatLimit, formatUsd, formatUsdLimit } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { getTokenMeta } from '../../runtime/token-meta';
import type { TokenTotals, WalletView } from '../../runtime/views';
import { Icon } from '../Icons';
import { ValueBar } from '../value/VisualValue';
import { SimulateDispute } from '../value/DisputeSimulation';
import { CreditDetails } from './CreditDetails';
import { MoneyTerm } from '../MoneyTerm';
import { dollarEstimate, tokenMoney, useBalancePosition, visibleNet } from './money';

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

/** How the whole balance is held and what can be paid with it. A press opens the parts, token by token. */
export function BalanceCard({ wallet, token, totals, lending }: {
  wallet: WalletView;
  /** The one token the person chose at the total, or all of them. */
  token: TokenTotals | undefined;
  totals: TokenTotals[];
  lending: ReadonlyMap<number, bigint>;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const bar = useBalancePosition(wallet, lending, token?.tokenId);
  const pro = useApp(s => s.proMode);
  const places = useApp(s => s.places);
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const commandReadyReason = useApp(s => s.commandReadyReason);
  const adapterStatus = useApp(s => s.adapterStatus);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const exact = (amount: bigint | undefined, usd: number, dollars = formatUsd): string =>
    meta && amount !== undefined ? `${formatAmount(amount, meta.decimals, meta.decimals)} ${meta.symbol}` : dollars(usd);
  const upTo = (amount: bigint | undefined, usd: number) => exact(amount, usd, formatUsdLimit);
  const claims = [...lending].filter(([id]) => !token || id === token.tokenId);
  const loans = claims.filter(([, value]) => value < 0n);
  const owedToken = token ? -token.owed - loans.reduce((sum, [, value]) => sum + value, 0n) : undefined;
  const owedUsd = token ? usdOf(token.tokenId, owedToken ?? 0n) : wallet.usd.owed - claimsUsd(loans);
  // Savings are owed by the bank with nothing behind them, so the rows count them at risk and the total does too.
  const savings = claims.filter(([, value]) => value > 0n);
  const savedText = savings.length > 0 ? exact(token && savings.reduce((sum, [, value]) => sum + value, 0n), claimsUsd(savings)) : null;
  const loanText = loans.length > 0 ? exact(token && -loans.reduce((sum, [, value]) => sum + value, 0n), -claimsUsd(loans)) : null;
  const riskText = exact(token && savings.reduce((sum, [, value]) => sum + value, token.risk), wallet.usd.risk + claimsUsd(savings));
  const part = (key: 'secured' | 'onchain' | 'reserve'): boolean => places[key === 'secured' ? 'accounts' : key];
  // Money in the reserve and in the own address depends on nobody, so it counts as secured like collateral.
  const safe = (['secured', 'reserve', 'onchain'] as const).filter(part);
  const safeText = exact(token && safe.reduce((sum, key) => sum + token[key], 0n), safe.reduce((sum, key) => sum + wallet.usd[key], 0));
  const holds = wallet.accounts.filter(account => !account.disputed).flatMap(account => account.tokens)
    .filter(entry => !token || entry.tokenId === token.tokenId);
  const holdUsd = holds.reduce((sum, { tokenId, derived }) => sum + usdOf(tokenId, derived.outTotalHold + derived.inTotalHold), 0);
  const held = token
    ? wallet.accounts.flatMap(account => account.tokens).filter(entry => entry.tokenId === token.tokenId).reduce((sum, entry) => sum + entry.derived.outTotalHold, 0n)
    : 0n;
  const disputedCount = wallet.accounts.filter(hasOpenDispute).length;
  const figures = token ?? wallet.usd;
  const amount = (field: 'inDispute' | 'owedInDispute' | 'awaitingRepayment' | 'pending') => exact(token?.[field], wallet.usd[field]);
  const owesInDispute = figures.owedInDispute > 0;

  const copySummary = () => {
    const summary = {
      entityId: wallet.entityId,
      jurisdiction: wallet.jurisdiction,
      frameHeight: wallet.frameHeight,
      securedUsd: Number(wallet.usd.secured.toFixed(2)),
      riskUsd: Number(wallet.usd.risk.toFixed(2)),
      owedUsd: Number(wallet.usd.owed.toFixed(2)),
      accounts: wallet.accounts.map(account => ({
        counterpartyId: account.counterpartyId,
        frameHeight: account.frameHeight,
        disputed: account.disputed,
      })),
    };
    void navigator.clipboard?.writeText(JSON.stringify(summary, null, 2)).then(
      () => toast('Summary copied'),
      () => toast('Could not copy the summary'),
    );
  };

  return (
    <section className="hold-card balance-card" aria-label="Balance breakdown" data-testid="home-balance-breakdown">
      <details data-testid="unified-capacity-bar" onToggle={event => setOpen(event.currentTarget.open)}>
        <summary data-testid="home-balance-open">
          <span>Where your money is</span>
          <span className="hold-open"><Icon name="chevronDown" size={18} /></span>
        </summary>
        <div className="balance-state">
          {/* A browser gives closed details their width, so a bar that nobody sees would still squeeze all others. */}
          {open ? <ValueBar position={bar} size="total" /> : null}
          <p className="balance-legend">
            <span><i className="sw c-coll" /><MoneyTerm word="network" /> <strong className="num" data-testid="home-safe">{safeText}</strong></span>
            {places.accounts ? <span data-testid="home-risk"><i className="sw c-risk" /><MoneyTerm word="unsecured" /> <strong className="num">{riskText}</strong>{savedText ? ` with ${savedText} of savings` : null}</span> : null}
            {places.accounts && owedUsd > 0 ? <span><i className="sw c-debt" />You owe <strong className="num">{exact(owedToken, owedUsd)}</strong>{loanText ? ` with ${loanText} of loans` : null}</span> : null}
            {places.accounts && holdUsd > 0 ? <span><i className="sw c-hold" />{pro ? 'HTLC in flight' : 'In flight'} <strong className="num">{formatUsd(holdUsd)}</strong></span> : null}
            {places.reserve && figures.pending > 0 ? <span><i className="sw c-pend" />Depositing <strong className="num">{amount('pending')}</strong></span> : null}
          </p>
          {places.accounts ? (
            <p>
              <span data-testid="home-send-capacity">You can pay up to <strong className="num" data-testid="home-available">{upTo(token?.sendCapacity, wallet.usd.sendCapacity)}</strong></span>
              {' '}and receive up to{' '}
              <strong className="num" data-testid="home-receive-capacity">
                {token && meta ? `${formatLimit(token.receiveCapacity, meta.decimals)} ${meta.symbol}` : formatUsdLimit(wallet.usd.receiveCapacity)}
              </strong>
            </p>
          ) : null}
          {places.accounts ? (
            <>
              <dl className="balance-list">
                <div><dt>Own funds that you can pay with</dt><dd className="num" data-testid="home-own-funds">{upTo(token?.accountAvailable, wallet.usd.accountAvailable)}</dd></div>
                <div>
                  <dt>Unused credit</dt>
                  <dd className="num" data-testid="home-credit">{upTo(token && token.sendCapacity - token.accountAvailable, wallet.usd.sendCapacity - wallet.usd.accountAvailable)}</dd>
                </div>
                <div data-testid="home-secured"><dt><MoneyTerm word="collateralized" /></dt><dd className="num"><strong>{exact(token?.secured, wallet.usd.secured)}</strong></dd></div>
              </dl>
              <p className="note">Unused credit lets you borrow. Incoming payments share one credit limit per Account.</p>
            </>
          ) : null}
          {places.accounts ? <SimulateDispute scope={{ wallet, accounts: wallet.accounts, total: wallet.accountsPage?.totalItems, tokenId: token?.tokenId }} /> : null}
          <h3>All places together</h3>
          <dl className="balance-list token-totals">
            {totals.map(total => {
              const { tokenId } = total;
              const { symbol, verified } = getTokenMeta(tokenId);
              const net = visibleNet(total, lending.get(tokenId) ?? 0n, places);
              return (
                <div key={tokenId}>
                  <dt>{verified === true ? symbol : 'New asset'}</dt>
                  <dd className="note num">{dollarEstimate(tokenId, net)}</dd>
                  <dd className="num" data-testid={`token-net-${symbol}`}>{tokenMoney(tokenId)(net)}</dd>
                </div>
              );
            })}
          </dl>
          {pro ? <CreditDetails wallet={wallet} tokenId={token?.tokenId} /> : null}
          {pro ? (
            <p className="note balance-frame">
              Confirmed frame <strong className="num">#{wallet.frameHeight.toLocaleString('en-US')}</strong>
              <button type="button" className="btn" onClick={copySummary} data-testid="rcpan-copy-proof">Copy summary</button>
            </p>
          ) : null}
        </div>
      </details>
      {places.accounts && disputedCount > 0 && (
        <p className="note" data-testid="home-in-dispute">
          {owesInDispute && <>You owe <strong className="num">{amount('owedInDispute')}</strong> in dispute</>}
          {(!owesInDispute || figures.inDispute > 0) && (
            <>{owesInDispute && ' · '}In dispute <strong className="num">{amount('inDispute')}</strong></>
          )}
        </p>
      )}
      {places.accounts && figures.awaitingRepayment > 0 && (
        <p className="note" data-testid="home-awaiting-repayment">
          Awaiting repayment <b className="num">{amount('awaitingRepayment')}</b> · excluded from your balance
        </p>
      )}
      {places.accounts && <LendingNote claims={claims} money={token ? value => exact(value, 0) : null} />}
      {!commandReady && commandReadyReason !== 'HALTED_REQUIRES_OPERATOR' && (
        <p className="note" role="status">
          {adapterStatus === 'disconnected' || commandReadyReason === 'adapter-disconnected' || commandReadyReason === ACCESS_ENDED
            ? 'Wallet connection stopped. Reopen the wallet to continue.'
            : 'Syncing network state…'}
        </p>
      )}
      {places.accounts && held > 0n && (
        <button type="button" className="wallet-pending" onClick={() => navigate('/activity')}>
          {exact(held, 0)} pending · View activity <Icon name="chevronRight" size={14} />
        </button>
      )}
    </section>
  );
}
