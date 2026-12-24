import { useNavigate } from 'react-router-dom';
import type { AccountView } from '../runtime/views';
import { useApp } from '../runtime/store';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { amountInputText } from '../runtime/format';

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
      const unit = meta.verified ? symbol : `base units of ${symbol}`;
      const money = (value: bigint): string => meta.verified ? amountInputText(value, meta.decimals) : value.toString();
      const old = next.previous;
      const changes = [
        ['collateral base fee', money(old.baseFee), money(next.baseFee), unit],
        ['collateral gas fee', money(old.gasFee), money(next.gasFee), unit],
        [`collateral liquidity fee (${symbol})`, String(old.liquidityFeeBps), String(next.liquidityFeeBps), 'bps'],
        ['term notice period', String(old.noticePeriodSeconds), String(next.noticePeriodSeconds), 'seconds'],
      ].filter(([, from, to]) => from !== to);
      return [{ account, key, changes, effectiveAt: next.effectiveAt }];
    });
  });
  if (notices.length === 0) return null;
  return (
    <section className="notice" role="status" aria-label="Bank term changes" data-testid="term-change-notice">
      {notices.map(({ account, key, changes, effectiveAt }) => (
        <div key={key}>
          {changes.map(([term, from, to, unit]) => (
            <p key={term}>
              {account.label} changes {term} from {from} to {to} {unit} on {new Date(effectiveAt).toISOString()}.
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
            Move funds
          </button>{' '}
          <button
            className="btn sm"
            type="button"
            onClick={() => (onClose ? onClose() : navigate(`/accounts/${account.counterpartyId}?close=1`))}
          >
            Close the account
          </button>
          <p>
            The scheduled terms apply if you keep the account. Closure opens the existing dispute and withdrawal
            controls; review the costs before confirming.
          </p>
        </div>
      ))}
    </section>
  );
}
