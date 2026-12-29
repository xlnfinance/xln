import type { AccountReplica, AccountTx } from '../../../../../../types/account';
import { accountMempoolHeadroom } from '../../../../../../account/input/mempool';
import { normalizeEntityRef } from '../../../../../../support/boundary-guards';
import type { EntityState } from '../../../../../types';
import { getBestAsk, getBestBid, type OrderbookExtState } from '../../../../../../books/swap';
import { swapKey } from '../../../../../../books/swap/swap-execution';
import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';
import { resolveStoredOfferEntityRefs, type SwapOfferEvent } from '../offers';
import { outboundDebit } from './pass';
import { hasPendingSettlementTransition } from '../../../../../../account/tx/handlers/settlement/transition';

const pendingDebits = (account: AccountReplica): Set<number | 'all'> => {
  const debits = new Set<number | 'all'>();
  if (!account.pendingFrame) return debits;
  for (const tx of account.pendingFrame.accountTxs) {
    const debit = outboundDebit(tx);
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

const collectResolvingOfferIds = (
  account: AccountReplica,
  staged: readonly AccountTx[],
): Set<string> => {
  const resolving = new Set<string>();
  const record = (tx: AccountTx): void => {
    if (tx.type === 'swap_resolve' || tx.type === 'swap_cancel_request') {
      resolving.add(tx.data.offerId);
    }
  };
  for (const tx of account.mempool) record(tx);
  for (const tx of account.pendingFrame?.accountTxs ?? []) record(tx);
  for (const tx of staged) record(tx);
  return resolving;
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
  stagedAccountTxs: (accountId: string) => readonly AccountTx[] = () => [],
): readonly string[] => {
  const ext = after.orderbookExt;
  if (!ext || !acknowledged.size) return scheduled;
  const pairs = new Set(scheduled);
  const quotes = new Map<string, Quotes>();
  for (const [id, hash] of acknowledged) {
    const previous = before.accounts.get(id);
    const current = after.accounts.get(id);
    if (!current) continue;
    const staged = stagedAccountTxs(id);
    const effectiveHeadroom = accountMempoolHeadroom(current) - staged.length;
    if (effectiveHeadroom <= 0) continue;
    const ackClearedPending = Boolean(
      previous?.pendingFrame
      && (previous.pendingFrame.stateHash === hash || (hash === '' && !current.pendingFrame)),
    );
    const headroomFreed = Boolean(previous && accountMempoolHeadroom(previous) <= 0 && effectiveHeadroom > 0);
    if (!ackClearedPending && !headroomFreed) continue;
    if (current.status !== undefined && current.status !== 'active') continue;
    if (hasPendingSettlementTransition(current) || staged.some(tx => tx.type === 'settle_transition')) continue;
    const blocked = current.pendingFrame ? pendingDebits(current) : undefined;
    const resolving = collectResolvingOfferIds(current, staged);
    for (const [offerId, offer] of current.state.swapOffers) {
      if (!previous?.state.swapOffers.has(offerId) || resolving.has(offerId)) continue;
      if (blocked?.has('all') || blocked?.has(offer.wantTokenId)) continue;
      collectCrossedOrder(ext, swapKey(id, offerId), quotes, pairs);
    }
  }
  return pairs.size === scheduled.length ? scheduled : [...pairs];
};

/**
 * Re-emit committed same-j offers that are absent from the canonical orderbook
 * (e.g. deferred while headroom was 0) on the next ACK for that Account once
 * it has effective headroom and no queued cancel/resolve.
 */
export const releasedDeferredSameOffers = (
  before: EntityState,
  after: EntityState,
  acknowledged: ReadonlyMap<string, string>,
  stagedAccountTxs: (accountId: string) => readonly AccountTx[] = () => [],
): SwapOfferEvent[] => {
  const ext = after.orderbookExt;
  if (!ext || !acknowledged.size) return [];
  const hubEntity = normalizeEntityRef(after.entityId);
  const released: SwapOfferEvent[] = [];
  for (const id of acknowledged.keys()) {
    const previous = before.accounts.get(id);
    const current = after.accounts.get(id);
    if (!previous || !current) continue;
    const staged = stagedAccountTxs(id);
    const effectiveHeadroom = accountMempoolHeadroom(current) - staged.length;
    if (effectiveHeadroom <= 0) continue;
    if (current.status !== undefined && current.status !== 'active') continue;
    if (hasPendingSettlementTransition(current) || staged.some(tx => tx.type === 'settle_transition')) continue;
    const blocked = current.pendingFrame ? pendingDebits(current) : undefined;
    const resolving = collectResolvingOfferIds(current, staged);
    const refs = resolveStoredOfferEntityRefs(current.state);
    for (const [offerId, offer] of current.state.swapOffers) {
      if (!previous.state.swapOffers.has(offerId) || resolving.has(offerId)) continue;
      if (blocked?.has('all') || blocked?.has(offer.wantTokenId)) continue;
      const makerEntityId = offer.makerIsLeft ? refs.fromEntity : refs.toEntity;
      if (normalizeEntityRef(makerEntityId) === hubEntity) continue;
      if (ext.orderPairs.has(swapKey(id, offerId))) continue;
      released.push({
        offerId,
        fromEntity: refs.fromEntity,
        toEntity: refs.toEntity,
        makerIsLeft: offer.makerIsLeft,
        createdHeight: offer.createdHeight,
        giveTokenId: offer.giveTokenId,
        giveTokenDecimals: offer.giveTokenDecimals,
        giveAmount: offer.giveAmount,
        wantTokenId: offer.wantTokenId,
        wantTokenDecimals: offer.wantTokenDecimals,
        wantAmount: offer.wantAmount,
        maxFee: offer.maxFee,
        minNetReceive: offer.minNetReceive,
        priceTicks: offer.priceTicks,
        timeInForce: offer.timeInForce,
      });
    }
  }
  return released;
};
