import type { AccountReplica } from '../../../../../../types/account';
import type { EntityState } from '../../../../../types';
import { getBestAsk, getBestBid, type OrderbookExtState } from '../../../../../../books/swap';
import { swapKey } from '../../../../../../books/swap/swap-execution';
import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';
import { outboundDebit } from './pass';

const pendingDebits = (account: AccountReplica): Set<number | 'all'> => {
  const debits = new Set<number | 'all'>();
  if (!account.pendingFrame) return debits;
  for (const tx of account.pendingFrame.accountTxs) {
    const debit = outboundDebit(account, tx);
    if (debit) debits.add(debit === 'all' ? debit : debit.tokenId);
  }
  return debits;
};

type Quotes = { bid: bigint | null; ask: bigint | null };
const collectCrossedOrder = (
  ext: OrderbookExtState,
  orderId: string,
  quotes: Map<string, Quotes>,
  pairs: Set<string>,
): void => {
  const indexed = ext.orderPairs.get(orderId);
  if (!indexed) return;
  for (const pair of indexed) {
    if (pair.startsWith('cross:') || pairs.has(pair)) continue;
    const book = ext.books.get(pair);
    const order = book?.orders.get(orderId);
    if (!book || !order) {
      throw haltRuntimeFailure('ORDERBOOK_CACHE_MISMATCH', `ORDERBOOK_CACHE_MISMATCH: pair=${pair} order=${orderId}`);
    }
    let top = quotes.get(pair);
    if (!top) {
      top = { bid: getBestBid(book), ask: getBestAsk(book) };
      quotes.set(pair, top);
    }
    if (
      order.side === 1
        ? top.bid !== null && order.priceTicks <= top.bid
        : top.ask !== null && order.priceTicks >= top.ask
    )
      pairs.add(pair);
  }
};

/**
 * Only an ACK for our suspended proposal can release these resting rows.
 * Newly admitted offers have their own path. Matching still owns both legs'
 * eligibility, capacity and settlement, including any same-pass resolves.
 */
export const releasedSamePairs = (
  before: EntityState,
  after: EntityState,
  acknowledged: ReadonlyMap<string, string>,
  scheduled: readonly string[] = [],
): readonly string[] => {
  const ext = after.orderbookExt;
  if (!ext || !acknowledged.size) return scheduled;
  const pairs = new Set(scheduled);
  const quotes = new Map<string, Quotes>();
  for (const [id, hash] of acknowledged) {
    const previous = before.accounts.get(id);
    const current = after.accounts.get(id);
    if (!previous?.pendingFrame || previous.pendingFrame.stateHash !== hash || !current) continue;
    if (current.status !== undefined && current.status !== 'active') continue;
    const released = pendingDebits(previous);
    if (!released.size) continue;
    const blocked = current.pendingFrame ? pendingDebits(current) : undefined;
    const resolving = new Set<string>();
    for (const tx of current.mempool) if (tx.type === 'swap_resolve') resolving.add(tx.data.offerId);
    for (const [offerId, offer] of current.state.swapOffers) {
      if (offer.crossJurisdiction || !previous.state.swapOffers.has(offerId) || resolving.has(offerId)) continue;
      if (!released.has('all') && !released.has(offer.wantTokenId)) continue;
      if (blocked?.has('all') || blocked?.has(offer.wantTokenId)) continue;
      collectCrossedOrder(ext, swapKey(id, offerId), quotes, pairs);
    }
  }
  return pairs.size === scheduled.length ? scheduled : [...pairs];
};
