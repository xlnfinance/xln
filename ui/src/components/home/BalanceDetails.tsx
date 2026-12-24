import { Bar } from '../Bars';
import { formatAmount, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { useApp } from '../../runtime/store';
import type { TokenTotals, WalletView } from '../../runtime/views';
import { dollarEstimate, tokenMoney, visibleNet } from './Balances';

export function BalanceDetails({ wallet, token, totals, lending }: {
  wallet: WalletView;
  token: TokenTotals | undefined;
  /** Every token over all places. The list below reads by Account, so the sums stand here. */
  totals: TokenTotals[];
  lending: ReadonlyMap<number, bigint>;
}) {
  const places = useApp(s => s.places);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const amount = (key: 'secured' | 'risk' | 'onchain' | 'reserve' | 'pending') =>
    token ? usdOf(token.tokenId, token[key]) : wallet.usd[key];
  const money = (key: 'secured' | 'risk' | 'onchain' | 'reserve' | 'pending') =>
    token && meta
      ? `${formatAmount(token[key], meta.decimals, meta.decimals)} ${meta.symbol}`
      : formatUsd(wallet.usd[key]);
  const loans = [...lending].filter(([id, value]) => value < 0n && (!token || id === token.tokenId));
  const owedToken = token ? -token.owed - loans.reduce((sum, [, value]) => sum + value, 0n) : 0n;
  const owed = token ? usdOf(token.tokenId, owedToken) : wallet.usd.owed - claimsUsd(loans);
  const parts = [
    {
      visible: places.accounts,
      kind: 'coll' as const,
      key: 'secured' as const,
      id: 'home-secured',
      label: 'Collateral-backed',
      description: 'Locked for you in the XLN contract',
    },
    {
      visible: places.accounts,
      kind: 'risk' as const,
      key: 'risk' as const,
      id: 'home-risk',
      /* Preserve exact label contract asserted by E2E (e2e-repeat-faucet.spec.ts). */
      label: 'At risk',
      description: 'Owed to you without collateral',
    },
    {
      visible: places.onchain,
      kind: 'onchain' as const,
      key: 'onchain' as const,
      id: 'home-onchain',
      label: 'Jurisdiction',
      description: 'In your own address',
    },
    {
      visible: places.reserve,
      kind: 'reserve' as const,
      key: 'reserve' as const,
      id: 'home-reserve',
      label: 'Reserve',
      description: 'Held for you in the XLN contract',
    },
  ].filter(part => part.visible);
  return (
    <section className="wallet-breakdown" aria-label="Balance breakdown" data-testid="home-balance-breakdown">
      <h3 className="caps">Where your money is</h3>
      <Bar segments={parts.map(part => ({ usd: amount(part.key), kind: part.kind }))} height={8} />
      <div className="balance-parts">
        {parts.map(part => (
          <div key={part.id} className={`balance-part${amount(part.key) === 0 ? ' empty' : ''}`}>
            <div data-testid={part.id}>
              <span className="stat-label">
                <i className={`sw c-${part.kind}`} />
                {part.label}
              </span>
              <strong className="num">{money(part.key)}</strong>
            </div>
            <p className="note">{part.description}</p>
          </div>
        ))}
      </div>
      {places.accounts && owed > 0 && (
        <p className="note">
          <i className="sw c-debt" />
          You owe{' '}
          <strong className="num">
            {token && meta
              ? `${formatAmount(owedToken, meta.decimals, meta.decimals)} ${meta.symbol}`
              : formatUsd(owed)}
          </strong>
          {' · already subtracted from your balance'}
        </p>
      )}
      {places.reserve && amount('pending') > 0 && (
        <p className="note">{money('pending')} depositing</p>
      )}
      <dl className="token-totals">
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
    </section>
  );
}
