import type { AccountReplica, AccountTx } from '../../../../../../types/account';
import { deriveSameOrderbookPriceBandBounds } from '../../../../../../books/swap/price-band';
import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';

import type { EntityState } from '../../../../../types';
import {
  applyCommand,
  bookOrdersOutsidePriceRange,
  commitBookOverlay,
  deriveSide,
  getBestAsk,
  getBestBid,
  getSwapLotScaleForDecimals,
  type BookState,
  type BookOrderState,
  type OrderbookExtState,
} from '../../../../../../books/swap';
import { getAccountPerspective } from '../../../../../../account/state/perspective';
import { hasPendingSettlementTransition } from '../../../../../../account/tx/handlers/settlement/transition';
import { SWAP_CONSTANTS } from '../../../../../../config/constants';
import type { SwapPairPolicy } from '../../../../../../account/utils';
import { createStructuredLogger, shortId, shortOrder } from '../../../../../../support/logger';
import type {
  NormalizedOrderbookOffer,
  SameJurisdictionWorkingOrderbookOffer,
} from '../../../../../../books/swap/swap-execution';
import { normalizeSwapOfferForOrderbook, swapKey } from '../../../../../../books/swap/swap-execution';
import {
  hasQueuedSwapResolveForEntityState,
  queueUniqueSwapResolveForEntityState,
  type AccountTxTarget,
  type SwapResolveEnqueueData,
} from '../queue';
import { resolveStoredOfferEntityRefs } from '../offers';
import { parseNamespacedOrderId, resolvePairBandReference } from '../helpers';

const orderbookSameLog = createStructuredLogger('orderbook.same');

export type SameOrderbookProcessInput = {
  hubState: EntityState;
  ext: OrderbookExtState;
  sameAccountSwapOffers: SameJurisdictionWorkingOrderbookOffer[];
  tokenDecimals: ReadonlyMap<number, number>;
  /** Tokens with a reference row in the hub's committed config (`entityTokenUsdAnchors`). */
  anchoredTokenIds: ReadonlySet<number>;
  minTradeSize: bigint;
  swapTakerFeeBps: number;
  bookCache: Map<string, BookState>;
  bookUpdates: { pairId: string; book: BookState }[];
  accountTxs: AccountTxTarget[];
  queuedSwapResolutions: Set<string>;
  stagedAccountTxs: (accountId: string) => readonly AccountTx[];
};

export type SameOrderbookPass = SameOrderbookProcessInput & {
  orderbookOfferMeta: Map<string, NormalizedOrderbookOffer>;
  // Only the Account mempool and published resolves consume capacity across commands and
  // resumed pairs. Both are append-only and Account state stays fixed until matching ends.
  queuedDebits: Map<string, bigint>;
  nextDebitTx: number;
  suspendedSameOrderIds: Set<string>;
  // Makers the matcher already found waiting for an ACK. Account state is fixed and the resolve
  // and debit queues only grow until matching ends, so that verdict holds for every later taker.
  awaitingAckOrderIds: Set<string>;
  sweptPairs: Set<string>;
  pairSweepCount: number;
  zeroFillCancels: Map<string, number>;
};

export const createSameOrderbookPass = (input: SameOrderbookProcessInput): SameOrderbookPass => ({
  ...input,
  orderbookOfferMeta: new Map(),
  queuedDebits: new Map(),
  nextDebitTx: 0,
  suspendedSameOrderIds: new Set(),
  awaitingAckOrderIds: new Set(),
  sweptPairs: new Set(),
  pairSweepCount: 0,
  zeroFillCancels: new Map(),
});

/**
 * Count a committed offer that left the book without a fill.
 *
 * Self-trade prevention, a price band, an out-of-band sweep and a full book all
 * reach that outcome legitimately, so a real market produces them by design and
 * one log line per destroyed offer would drown the Hub log. Aggregate per
 * reason instead; the pass emits a single summary.
 *
 * Reasons carry order-specific detail after the first colon (a price, a lot
 * count). Only the prefix is a category, so the key is bounded and two passes
 * with the same failure mode aggregate into one counter.
 */
const recordZeroFillCancel = (pass: SameOrderbookPass, reason: string): void => {
  const category = reason.split(':')[0] || 'unknown';
  pass.zeroFillCancels.set(category, (pass.zeroFillCancels.get(category) ?? 0) + 1);
};

/** Total offers this pass destroyed with a zero fill, across every reason. */
export const zeroFillCancelTotal = (pass: SameOrderbookPass): number => {
  let total = 0;
  for (const count of pass.zeroFillCancels.values()) total += count;
  return total;
};

/**
 * Same-j resolve admission and matcher visibility are one atomic invariant.
 * A resolving row may remain in the immutable book projection until its
 * Account frame commits, but it must never participate in another same-pass
 * trade. Always suspend even when an identical resolve was already queued.
 */
export const queueSameSwapResolve = (
  pass: SameOrderbookPass,
  accountId: string,
  data: SwapResolveEnqueueData,
): boolean => {
  const queued = queueUniqueSwapResolveForEntityState(
    pass.accountTxs,
    pass.hubState,
    pass.queuedSwapResolutions,
    accountId,
    data,
  );
  pass.suspendedSameOrderIds.add(swapKey(accountId, data.offerId));
  return queued;
};

/** Cancel a committed offer without a fill. `reason` names its telemetry category when the signed comment does not. */
export const cancelSameOffer = (
  pass: SameOrderbookPass,
  accountId: string,
  offerId: string,
  comment: string,
  reason = comment,
): boolean => {
  recordZeroFillCancel(pass, reason);
  return queueSameSwapResolve(pass, accountId, { offerId, fillRatio: 0, cancelRemainder: true, comment });
};

export const buildLiveSameOfferMeta = (
  pass: SameOrderbookPass,
  namespacedOrderId: string,
): NormalizedOrderbookOffer | null => {
  const { accountId, offerId } = parseNamespacedOrderId(namespacedOrderId, 'ORDERBOOK_MALFORMED_BOOK_ORDER');
  const account = pass.hubState.accounts.get(accountId);
  const liveOffer = account?.state.swapOffers?.get(offerId);
  if (!account || !liveOffer || liveOffer.crossJurisdiction) return null;
  const entityRefs = resolveStoredOfferEntityRefs(account.state);
  return normalizeSwapOfferForOrderbook(
    {
      offerId,
      makerIsLeft: liveOffer.makerIsLeft,
      fromEntity: entityRefs.fromEntity,
      toEntity: entityRefs.toEntity,
      createdHeight: liveOffer.createdHeight,
      giveTokenId: liveOffer.giveTokenId,
      giveTokenDecimals: liveOffer.giveTokenDecimals,
      giveAmount: liveOffer.giveAmount,
      wantTokenId: liveOffer.wantTokenId,
      wantTokenDecimals: liveOffer.wantTokenDecimals,
      wantAmount: liveOffer.wantAmount,
      maxFee: liveOffer.maxFee,
      minNetReceive: liveOffer.minNetReceive,
      priceTicks: liveOffer.priceTicks,
      timeInForce: liveOffer.timeInForce,
    },
    accountId,
  );
};

/**
 * Most our outbound tx can take from this Account's outCapacity. We pay unless it names the payer.
 * 'all' means its data bounds neither the token nor the amount.
 */
export const outboundDebit = (
  account: AccountReplica,
  tx: AccountTx,
): { tokenId: number; amount: bigint; payerIsLeft?: boolean } | 'all' | undefined => {
  switch (tx.type) {
    case 'direct_payment':
    case 'htlc_lock':
    case 'lending_fund':
    case 'lending_disburse':
    case 'lending_repay':
    case 'lending_close_payout':
      return { tokenId: tx.data.tokenId, amount: tx.data.amount };
    case 'cross_pull_lock': {
      const { tokenId, amount } = tx.data;
      return { tokenId, amount: amount < 0n ? -amount : amount, payerIsLeft: amount < 0n };
    }
    case 'request_collateral':
      return { tokenId: tx.data.tokenId, amount: tx.data.feeAmount };
    case 'set_credit_limit':
      return { tokenId: tx.data.tokenId, amount: 0n };
    case 'swap_offer':
      // The cross-j source lock already holds its offer's funds.
      return { tokenId: tx.data.giveTokenId, amount: tx.data.crossJurisdiction ? 0n : tx.data.giveAmount };
    case 'swap_resolve': {
      const queuedOffer = account.state.swapOffers.get(tx.data.offerId);
      const amount = tx.data.fillRatio === 0 ? 0n : tx.data.executionWantAmount;
      return queuedOffer === undefined || amount === undefined
        ? 'all'
        : { tokenId: queuedOffer.wantTokenId, amount };
    }
    case 'settle_transition':
      return 'all';
    default:
      return undefined;
  }
};

/** True when an un-ACKed outbound frame on this Account may reduce outCapacity for tokenId. */
export const hasPendingFrameTokenDebit = (account: AccountReplica, tokenId: number): boolean =>
  Boolean(account.pendingFrame?.accountTxs.some(tx => {
    const debit = outboundDebit(account, tx);
    return debit === 'all' || debit?.tokenId === tokenId;
  }));

/** What these uncommitted txs can still take from one side's outCapacity in tokenId. */
export const queuedTokenDebit = (
  account: AccountReplica,
  txs: readonly AccountTx[],
  tokenId: number,
  payerIsLeft: boolean,
): bigint => {
  const { iAmLeft } = getAccountPerspective(account.state, account.proofHeader.fromEntity);
  let total = 0n;
  for (const tx of txs) {
    const debit = outboundDebit(account, tx);
    if (debit && debit !== 'all' && debit.tokenId === tokenId && (debit.payerIsLeft ?? iAmLeft) === payerIsLeft) {
      total += debit.amount;
    }
  }
  return total;
};

/** Only an ACK can tell how much of tokenId is left; a settlement has no fixed debit even while queued. */
export const awaitsTokenDebit = (pass: SameOrderbookPass, accountId: string, account: AccountReplica, tokenId: number): boolean =>
  hasPendingSettlementTransition(account)
  || pass.stagedAccountTxs(accountId).some(tx => tx.type === 'settle_transition')
  || hasPendingFrameTokenDebit(account, tokenId);

export const classifySameBookMaker = (
  pass: SameOrderbookPass,
  pairId: string,
  order: Readonly<BookOrderState>,
): 'eligible' | 'suspended' | 'cancel' => {
  if (pass.awaitingAckOrderIds.has(order.orderId)) return 'suspended';
  const { accountId } = parseNamespacedOrderId(order.orderId, 'ORDERBOOK_MALFORMED_BOOK_ORDER');
  const account = pass.hubState.accounts.get(accountId);
  if (!account) {
    throw haltRuntimeFailure(
      'ORDERBOOK_SAME_SNAPSHOT_MISSING',
      `ORDERBOOK_SAME_SNAPSHOT_MISSING: pair=${pairId} order=${order.orderId}`,
    );
  }
  if (account.status !== undefined && account.status !== 'active') return 'cancel';
  const meta = pass.orderbookOfferMeta.get(order.orderId) ?? buildLiveSameOfferMeta(pass, order.orderId);
  if (!meta) {
    throw haltRuntimeFailure(
      'ORDERBOOK_SAME_SNAPSHOT_MISSING',
      `ORDERBOOK_SAME_SNAPSHOT_MISSING: pair=${pairId} order=${order.orderId}`,
    );
  }
  if (
    hasQueuedSwapResolveForEntityState(pass.hubState, pass.queuedSwapResolutions, meta.accountId, meta.offerId)
    || awaitsTokenDebit(pass, accountId, account, meta.wantTokenId)
  ) {
    pass.awaitingAckOrderIds.add(order.orderId);
    return 'suspended';
  }
  pass.orderbookOfferMeta.set(order.orderId, meta);
  const side = deriveSide(meta.giveTokenId, meta.wantTokenId);
  const baseTokenDecimals = side === 1 ? meta.giveTokenDecimals : meta.wantTokenDecimals;
  const baseAmount = side === 1 ? (meta.quantizedGive ?? meta.giveAmount) : meta.wantAmount;
  const canonicalOwner = meta.makerIsLeft ? meta.fromEntity : meta.toEntity;
  const canonicalQtyLots = baseAmount / getSwapLotScaleForDecimals(baseTokenDecimals);
  if (
    order.side !== side ||
    order.priceTicks !== meta.priceTicks ||
    order.ownerId !== canonicalOwner ||
    order.qtyLots !== canonicalQtyLots
  ) {
    throw haltRuntimeFailure(
      'ORDERBOOK_CACHE_MISMATCH',
      `ORDERBOOK_CACHE_MISMATCH: pair=${pairId} order=${order.orderId} ` +
        `storedOwner=${order.ownerId} canonicalOwner=${canonicalOwner} ` +
        `storedSide=${order.side} canonicalSide=${side} ` +
        `storedPrice=${order.priceTicks.toString()} canonicalPrice=${meta.priceTicks.toString()} ` +
        `storedQtyLots=${order.qtyLots.toString()} canonicalQtyLots=${canonicalQtyLots.toString()}`,
    );
  }
  return 'eligible';
};

export const containSamePairFailure = (pairId: string, accountId: string, offerId: string, message: string): void => {
  orderbookSameLog.debug('pair.command_failed', {
    pair: pairId,
    offer: shortOrder(offerId, 8),
    account: shortId(accountId, 8),
    error: message,
  });
  throw haltRuntimeFailure(
    'ORDERBOOK_PAIR_COMMAND_FAILED',
    `ORDERBOOK_PAIR_COMMAND_FAILED: pair=${pairId} account=${accountId} ` + `offer=${offerId} error=${message}`,
  );
};

export const sweepSamePairOutOfBandOffers = (
  pass: SameOrderbookPass,
  pairId: string,
  pairPolicy: SwapPairPolicy,
  hasExplicitPairPolicy: boolean,
  currentBook: BookState,
): { book: BookState; removed: number } => {
  const makerOptions = {
    suspendedOrderIds: pass.suspendedSameOrderIds,
    makerDisposition: (order: Readonly<BookOrderState>) => classifySameBookMaker(pass, pairId, order),
  };
  const bestBid = getBestBid(currentBook, makerOptions);
  const bestAsk = getBestAsk(currentBook, makerOptions);
  const { anchor, label } = resolvePairBandReference(pairPolicy, hasExplicitPairPolicy, bestBid, bestAsk);
  if (anchor === null) return { book: currentBook, removed: 0 };
  const { minAllowed, maxAllowed } = deriveSameOrderbookPriceBandBounds(anchor);
  let nextBook = currentBook;
  let removed = 0;
  for (const order of bookOrdersOutsidePriceRange(currentBook, minAllowed, maxAllowed)) {
    const disposition = classifySameBookMaker(pass, pairId, order);
    if (disposition === 'suspended') continue;
    const liveOffer = disposition === 'eligible' ? buildLiveSameOfferMeta(pass, order.orderId) : null;
    removed += 1;
    recordZeroFillCancel(pass, 'outside-anchor-band');
    orderbookSameLog.debug('sweep.out_of_band', {
      offer: shortOrder(liveOffer?.offerId ?? order.orderId, 8),
      pair: pairId,
      price: order.priceTicks.toString(),
      rejectPct: SWAP_CONSTANTS.PRICE_REJECT_BPS / 100,
      bandLabel: label,
      bandAnchor: anchor.toString(),
    });
    nextBook = commitBookOverlay(
      applyCommand(nextBook, {
        kind: 1,
        ownerId: order.ownerId,
        orderId: order.orderId,
      }).state,
    );
    if (liveOffer)
      queueSameSwapResolve(pass, liveOffer.accountId, {
        offerId: liveOffer.offerId,
        fillRatio: 0,
        cancelRemainder: true,
        comment: `outside-anchor-band:${order.priceTicks.toString()}`,
      });
  }
  if (removed === 0) return { book: currentBook, removed: 0 };
  pass.pairSweepCount += 1;
  return { book: nextBook, removed };
};
