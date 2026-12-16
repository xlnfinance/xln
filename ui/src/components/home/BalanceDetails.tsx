import { Bar } from '../Bars';
import { formatAmount, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { useApp } from '../../runtime/store';
import type { TokenTotals, WalletView } from '../../runtime/views';

export function BalanceDetails({ wallet, token }: { wallet: WalletView; token: TokenTotals | undefined }) {
  const places = useApp(s => s.places);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const amount = (key: 'secured' | 'risk' | 'onchain' | 'reserve' | 'pending') =>
    token ? usdOf(token.tokenId, token[key]) : wallet.usd[key];
  const money = (key: 'secured' | 'risk' | 'onchain' | 'reserve' | 'pending') =>
    token && meta
      ? `${formatAmount(token[key], meta.decimals, meta.decimals)} ${meta.symbol}`
      : formatUsd(wallet.usd[key]);
  const loans = [...walletLendingBalance(wallet)].filter(([id, value]) => value < 0n && (!token || id === token.tokenId));
  const owedToken = token ? -token.owed - loans.reduce((sum, [, value]) => sum + value, 0n) : 0n;
  const owed = token ? usdOf(token.tokenId, owedToken) : wallet.usd.owed - claimsUsd(loans);
  const parts = [
    {
      visible: places.accounts,
      kind: 'coll' as const,
      key: 'secured' as const,
      id: 'home-secured',
      label: 'Collateral-backed',
      description: 'Locked on-chain',
    },
    {
      visible: places.accounts,
      kind: 'risk' as const,
      key: 'risk' as const,
      id: 'home-risk',
      /* Preserve exact label contract asserted by E2E (e2e-repeat-faucet.spec.ts). */
      label: 'At risk',
      description: 'Counterparty credit',
    },
    {
      visible: places.onchain,
      kind: 'onchain' as const,
      key: 'onchain' as const,
      id: 'home-onchain',
      label: 'On-chain wallet',
      description: 'Direct L1 balance',
    },
    {
      visible: places.reserve,
      kind: 'reserve' as const,
      key: 'reserve' as const,
      id: 'home-reserve',
      label: 'Contract reserve',
      description: 'Unallocated depository',
    },
  ].filter(part => part.visible);
  return (
    <section className="wallet-breakdown" aria-label="Balance breakdown" data-testid="home-balance-breakdown">
      <div className="field-head">
        <h3 className="caps">Collateral &amp; Custody</h3>
        <span className="credit-tag">Enforceable split</span>
      </div>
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
          {' · deducted from net balance'}
        </p>
      )}
      {places.reserve && amount('pending') > 0 && (
        <p className="note st-pending">{money('pending')} depositing</p>
      )}
    </section>
  );
}
