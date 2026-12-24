import { anchoredAmountToUsdMicros, resolveTokenUsdAnchor } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '@xln/core/protocol/units';
import { boardRule, type EntityRow } from '../runtime/entity-rows';
import { walletLendingBalance } from '../runtime/financial/lending-balance';
import { walletTokenTotals } from '../runtime/financial/token-totals';
import { useAdapterRead } from '../runtime/hooks';
import { projectAccountView, useEntityCore, type WalletAccountPage } from '../runtime/views';

const PAGE = { accountsLimit: 50 };

/** What the Entity is, who decides, and where the same wallet is found too. */
export function EntityNote({ row }: { row: EntityRow }) {
  const board = useEntityCore(row.entity.entityId)?.config;
  const kind = row.kind === 'Personal' && board && board.validators.length > 1 ? 'Shared' : row.kind;
  const rule = board ? boardRule(board) : null;
  return (
    <>
      {kind}
      {rule ? <span className="picker-also">{rule}</span> : null}
      {row.also.length > 0 ? (
        <span className="picker-also">Also on {row.also.length > 2 ? `${row.also.length.toLocaleString('en-US')} other networks` : row.also.join(', ')}</span>
      ) : null}
    </>
  );
}

/** Accounts and Reserve in dollars at the rates of the Entity's own network. External on-chain belongs to the signer. */
export function EntityBalance({ row }: { row: EntityRow }) {
  const { entityId } = row.entity;
  const core = useEntityCore(entityId);
  const page = useAdapterRead<WalletAccountPage>(`entity/${entityId}/accounts`, PAGE).data;
  if (!core?.debtTotals || !page) return null;
  // A sum of the first page alone would be a wrong balance.
  const total = page.totalItems ?? page.items.length;
  if (page.nextCursor != null || total !== page.items.length) {
    return <>{total > page.items.length ? total.toLocaleString('en-US') : `More than ${page.items.length}`} accounts</>;
  }
  const accounts = page.items.flatMap(doc => projectAccountView(doc, entityId.toLowerCase(), new Map(), new Set(), null) ?? []);
  if (accounts.length !== page.items.length) return null;
  const reserves = [...(core.reserves ?? [])].map(([tokenId, amount]) => ({ tokenId: Number(tokenId), amount, pending: 0n, jurisdiction: '' }));
  const sums = new Map(walletTokenTotals({ onchain: [], reserves, accounts, jurisdiction: '', debtTotals: core.debtTotals }).map(total => [total.tokenId, total.net]));
  for (const [tokenId, amount] of walletLendingBalance({ accounts })) sums.set(tokenId, (sums.get(tokenId) ?? 0n) + amount);
  let dollars = 0n;
  let without = 0;
  for (const [tokenId, amount] of sums) {
    const anchor = resolveTokenUsdAnchor(core.config.jurisdiction?.usdReferenceTokens, asTokenId(tokenId));
    if (anchor.kind !== 'anchored') without += amount === 0n ? 0 : 1;
    else dollars += amount < 0n ? -anchoredAmountToUsdMicros(anchor, -amount) : anchoredAmountToUsdMicros(anchor, amount);
  }
  // Whole cents: the row helps to choose, the exact amounts stand on Home.
  const cents = (dollars < 0n ? -dollars : dollars) / 10_000n;
  return (
    <>
      {dollars < 0n ? '−' : ''}${(cents / 100n).toLocaleString('en-US')}.{String(cents % 100n).padStart(2, '0')}
      {without > 0 ? <span className="picker-also">and {without} without a rate</span> : null}
    </>
  );
}
