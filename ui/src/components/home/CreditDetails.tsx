import { USD_CREDIT_MINOR_DECIMALS } from '@xln/core/account/credit-policy/types';
import { formatAmount, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { usdOf } from '../../runtime/financial/prices';
import { hasDollarValue } from '../../runtime/financial/receive-capacity';
import type { AccountView, WalletView } from '../../runtime/views';

const LINES = [
  { label: 'What others may owe you', used: 'outPeerCredit', limit: 'peerCreditLimit', kind: 'risk', note: 'Used, unsecured' },
  { label: 'What you may owe others', used: 'inOwnCredit', limit: 'ownCreditLimit', kind: 'debt', note: 'Used, you owe' },
] as const;

/** What the other side of one Account may owe in dollars. Its tokens share one limit, so their lines may not be added up. */
export function peerLimitUsd({ tokens, creditorPolicy: policy }: Pick<AccountView, 'tokens' | 'creditorPolicy'>): number {
  const sum = (shared: boolean) => tokens.filter(token => hasDollarValue(policy, token.tokenId) === shared)
    .reduce((value, token) => value + usdOf(token.tokenId, token.derived.peerCreditLimit), 0);
  const together = policy?.usdCreditLimitMinor ?? null;
  return sum(false) + (together === null ? sum(true) : Math.min(sum(true), Number(together) / 10 ** USD_CREDIT_MINOR_DECIMALS));
}

/** Signed credit limits are risk permissions, never an addition to the wallet balance. */
export function CreditDetails({ wallet, tokenId }: { wallet: WalletView; tokenId: number | undefined }) {
  const accounts = wallet.accounts.filter(account => account.dispute !== 'closed');
  const tokens = accounts.flatMap(account => account.tokens).filter(token => tokenId === undefined || token.tokenId === tokenId);
  if (!tokens.length) return null;
  const meta = tokenId === undefined ? null : getTokenMeta(tokenId);
  const text = (amount: bigint, usd: number): string =>
    meta ? `${formatAmount(amount, meta.decimals, meta.decimals)} ${meta.symbol}` : formatUsd(usd);
  return (
    <section className="wallet-credit" aria-label="Credit limits" data-testid="home-credit-limits">
      <h3 className="caps">Credit limits</h3>
      <p className="note">Signed limits, not money in your balance.</p>
      {LINES.map(line => {
        const sum = (key: typeof line.used | typeof line.limit) => tokens.reduce((value, token) => value + token.derived[key], 0n);
        const sumUsd = (key: typeof line.used | typeof line.limit) =>
          tokens.reduce((value, token) => value + usdOf(token.tokenId, token.derived[key]), 0);
        const [used, limit] = [sum(line.used), sum(line.limit)];
        const usedUsd = sumUsd(line.used);
        const limitUsd = line.limit === 'peerCreditLimit' && !meta
          ? accounts.reduce((value, account) => value + peerLimitUsd(account), 0) : sumUsd(line.limit);
        const share = meta ? (limit > 0n ? Number((used * 10_000n) / limit) / 10_000 : 0) : limitUsd > 0 ? usedUsd / limitUsd : 0;
        return (
          <div className="credit-line" key={line.used}>
            <div className="credit-line-head">
              <span>{line.label}</span>
              <strong className="num">{text(limit, limitUsd)}</strong>
            </div>
            {/* A share of a permission and no money, so it does not use the ruler of the screen. */}
            <span className="credit-share" aria-hidden="true"><i className={`c-${line.kind}`} style={{ width: `${Math.min(1, share) * 100}%` }} /></span>
            <div className="credit-line-caption">
              <span>
                {line.note} <b className="num">{text(used, usedUsd)}</b>
              </span>
              <span>
                Unused limit <b className="num">{text(limit > used ? limit - used : 0n, Math.max(0, limitUsd - usedUsd))}</b>
              </span>
            </div>
          </div>
        );
      })}
    </section>
  );
}
