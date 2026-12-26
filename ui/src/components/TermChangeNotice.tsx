import { useNavigate } from 'react-router-dom';
import type { AccountView } from '../runtime/views';
import { useApp } from '../runtime/store';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { amountInputText, formatMoment } from '../runtime/format';
import { formatDuration } from '../runtime/financial/sovereignty';

/**
 * Fees and dates come from the signed Account register, never a profile. The clock only ends a notice:
 * an Account without new frames would show it for ever, although its next frame applies the new terms.
 */
export function TermChangeNotice({
  accounts,
  onClose,
}: {
  accounts: readonly Pick<AccountView, 'counterpartyId' | 'label' | 'isLeft' | 'doc'>[];
  onClose?: () => void;
}) {
  const navigate = useNavigate();
  const externalWallet = useApp(s => s.externalWallet);
  const tokenCatalog = useApp(s => s.tokenCatalog);
  const keptTerms = useApp(s => s.keptTerms);
  const keepTerms = useApp(s => s.keepTerms);
  const notices = accounts.flatMap(account => {
    const { leftEntity, rightEntity, domain, rebalanceFeePolicies } = account.doc.state;
    const catalog = catalogForDepository(externalWallet, tokenCatalog, domain.depositoryAddress, domain.chainId);
    return [...(rebalanceFeePolicies ?? [])].flatMap(([tokenId, register]) => {
      const next = register[account.isLeft ? 'right' : 'left'];
      if (!next?.previous || Math.max(account.doc.currentFrame.timestamp, Date.now()) >= next.effectiveAt) return [];
      const key = `${leftEntity}:${rightEntity}:${tokenId}:${next.policyVersion}`;
      if (keptTerms.includes(key)) return [];
      const meta = getTokenMeta(tokenId, catalog);
      const symbol = meta.verified ? meta.symbol : `token #${tokenId}`;
      const money = (value: bigint): string => meta.verified ? `${amountInputText(value, meta.decimals)} ${symbol}` : `${value} base units of ${symbol}`;
      const old = next.previous;
      const changes = [
        ['the fixed fee for collateral', money(old.baseFee), money(next.baseFee)],
        ['the Jurisdiction fee for collateral', money(old.gasFee), money(next.gasFee)],
        [`the fee on the amount of collateral in ${symbol}`, `${Number(old.liquidityFeeBps) / 100}%`, `${Number(next.liquidityFeeBps) / 100}%`],
        ['the notice before new terms', formatDuration(old.noticePeriodSeconds), formatDuration(next.noticePeriodSeconds)],
      ].filter(([, from, to]) => from !== to);
      return [{ account, key, changes, effectiveAt: next.effectiveAt }];
    });
  });
  if (notices.length === 0) return null;
  return (
    <section className="notice" role="status" aria-label="New terms" data-testid="term-change-notice">
      {notices.map(({ account, key, changes, effectiveAt }) => (
        <div key={key}>
          {changes.map(([term, from, to]) => (
            <p key={term}>
              From {formatMoment(effectiveAt)} {account.label} changes {term} from {from} to {to}.
            </p>
          ))}
          <button className="btn sm" type="button" onClick={() => keepTerms(key)}>
            Keep the account
          </button>{' '}
          <button
            className="btn sm"
            type="button"
            onClick={() => navigate(`/move?from=account&to=reserve&account=${account.counterpartyId}`)}
          >
            Move the money out
          </button>{' '}
          <button
            className="btn sm"
            type="button"
            onClick={() => (onClose ? onClose() : navigate(`/accounts/${account.counterpartyId}?close=1`))}
          >
            Close the account
          </button>
          <p>
            The new terms apply if you keep the account. Closing it means a dispute; you see the costs before you confirm.
          </p>
        </div>
      ))}
    </section>
  );
}
