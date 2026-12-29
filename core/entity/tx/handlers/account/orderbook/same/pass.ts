import type { AccountLendingCovenant, AccountReplica, AccountTx } from '../../../../../../types/account';
import { lendingCovenantHash, lendingMaximumAmount } from '../../../../../../protocol/dispute/lending-covenant';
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
import { accountMempoolHeadroom } from '../../../../../../account/input/mempool';
import { hasPendingSettlementTransition } from '../../../../../../account/tx/handlers/settlement/transition';
import { SWAP_CONSTANTS } from '../../../../../../config/constants';
import { crossJurisdictionLegPull } from '../../../../../../extensions/cross-j';
import type { SwapPairPolicy } from '../../../../../../account/utils';
import { createStructuredLogger, shortId, shortOrder } from '../../../../../../support/logger';
import type {
  NormalizedOrderbookOffer,
  SameJurisdictionWorkingOrderbookOffer,
} from '../../../../../../books/swap/swap-execution';
import { buildSwapCancellation, normalizeSwapOfferForOrderbook, swapKey } from '../../../../../../books/swap/swap-execution';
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

export type SameAccountSubcontractObligations = {
  nonOfferQueued: bigint;
  offerObligations: Map<string, bigint>;
  offersTotal: bigint;
};

export type SameOrderbookPass = SameOrderbookProcessInput & {
  orderbookOfferMeta: Map<string, NormalizedOrderbookOffer>;
  // Only the Account mempool and published resolves consume capacity across commands and
  // resumed pairs. Both are append-only and Account state stays fixed until matching ends.
  queuedDebits: Map<string, bigint>;
  subcontractObligations: Map<string, SameAccountSubcontractObligations>;
  nextDebitTx: number;
  suspendedSameOrderIds: Set<string>;
  // Makers the matcher already found waiting for an ACK. Account state is fixed and the resolve
  // and debit queues only grow until matching ends, so that verdict holds for every later taker.
  awaitingAckOrderIds: Set<string>;
  sweptPairs: Set<string>;
  pairSweepCount: number;
  zeroFillCancels: Map<string, number>;
  queuedResolveCount: Map<string, number>;
};

export const createSameOrderbookPass = (input: SameOrderbookProcessInput): SameOrderbookPass => ({
  ...input,
  orderbookOfferMeta: new Map(),
  queuedDebits: new Map(),
  subcontractObligations: new Map(),
  nextDebitTx: 0,
  suspendedSameOrderIds: new Set(),
  awaitingAckOrderIds: new Set(),
  sweptPairs: new Set(),
  pairSweepCount: 0,
  zeroFillCancels: new Map(),
  queuedResolveCount: new Map(),
});

export const remainingSameAccountHeadroom = (
  pass: SameOrderbookPass,
  accountId: string,
  commandPendingResolves?: ReadonlyMap<string, ReadonlySet<string>>,
): number => {
  const account = pass.hubState.accounts.get(accountId);
  if (!account) return 0;
  return Math.max(
    0,
    accountMempoolHeadroom(account)
      - pass.stagedAccountTxs(accountId).length
      - (pass.queuedResolveCount.get(accountId) ?? 0)
      - (commandPendingResolves?.get(accountId)?.size ?? 0),
  );
};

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
  if (queued) pass.queuedResolveCount.set(accountId, (pass.queuedResolveCount.get(accountId) ?? 0) + 1);
  pass.suspendedSameOrderIds.add(swapKey(accountId, data.offerId));
  return queued;
};

/** Cancel a committed offer without a fill. `reason` names its telemetry category when the signed comment does not. */
export const cancelSameOffer = (
  pass: SameOrderbookPass,
  offer: NormalizedOrderbookOffer,
  comment: string,
  reason = comment,
): boolean => {
  recordZeroFillCancel(pass, reason);
  return queueSameSwapResolve(pass, offer.accountId, buildSwapCancellation(offer, comment));
};

export const buildLiveSameOfferMeta = (
  pass: SameOrderbookPass,
  namespacedOrderId: string,
): NormalizedOrderbookOffer | null => {
  const { accountId, offerId } = parseNamespacedOrderId(namespacedOrderId, 'ORDERBOOK_MALFORMED_BOOK_ORDER');
  const account = pass.hubState.accounts.get(accountId);
  const liveOffer = account?.state.swapOffers?.get(offerId);
  if (!account || !liveOffer) return null;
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

export const requireSameOfferMeta = (pass: SameOrderbookPass, namespacedOrderId: string): NormalizedOrderbookOffer => {
  const meta = pass.orderbookOfferMeta.get(namespacedOrderId) ?? buildLiveSameOfferMeta(pass, namespacedOrderId);
  if (meta) return meta;
  throw haltRuntimeFailure('ORDERBOOK_SAME_SNAPSHOT_MISSING', `ORDERBOOK_SAME_SNAPSHOT_MISSING: order=${namespacedOrderId}`);
};

/**
 * Most our outbound tx can take from this Account's outCapacity. We pay unless it names the payer.
 * 'all' means its data bounds neither the token nor the amount.
 */
export const outboundDebit = (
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
    case 'rebalance_refund':
      // request-collateral.ts guarantees feeTokenId === tokenId, so the refund debits requestTokenId.
      return { tokenId: tx.data.requestTokenId, amount: tx.data.amount };
    case 'cross_pull_lock': {
      const pull = crossJurisdictionLegPull(tx.data.route, tx.data.leg);
      return pull && { tokenId: pull.tokenId, amount: pull.amount, payerIsLeft: pull.signedAmount < 0n };
    }
    case 'request_collateral':
      return { tokenId: tx.data.tokenId, amount: tx.data.feeAmount };
    case 'set_credit_limit':
    case 'lending_rate':
      return { tokenId: tx.data.tokenId, amount: 0n };
    case 'swap_offer':
      return { tokenId: tx.data.giveTokenId, amount: tx.data.giveAmount };
    case 'swap_resolve':
      return { tokenId: tx.data.wantTokenId, amount: tx.data.wantAmount };
    case 'settle_transition':
      return 'all';
    default:
      return undefined;
  }
};

/** True when an un-ACKed outbound frame on this Account may reduce outCapacity for tokenId. */
export const hasPendingFrameTokenDebit = (account: AccountReplica, tokenId: number): boolean =>
  Boolean(account.pendingFrame?.accountTxs.some(tx => {
    const debit = outboundDebit(tx);
    return debit === 'all' || debit?.tokenId === tokenId;
  }));

/**
 * Matches an uncommitted debtor lending payout/repay against the exact active
 * covenant revision it settles, on the matching perspective and token only.
 */
export const matchingDebtorLendingClaim = (
  account: AccountReplica,
  tx: AccountTx,
  tokenId: number,
  payerIsLeft: boolean,
  iAmLeft: boolean,
): AccountLendingCovenant | undefined => {
  if (iAmLeft !== payerIsLeft) return undefined;
  if (tx.type !== 'lending_repay' && tx.type !== 'lending_close_payout') return undefined;
  if (tx.data.tokenId !== tokenId) return undefined;
  const claimId = tx.type === 'lending_close_payout' ? tx.data.positionId : tx.data.loanId;
  const claim = account.state.subcontracts?.get(claimId);
  if (!claim || !('kind' in claim) || claim.tokenId !== tokenId || claim.creditorIsLeft === payerIsLeft) {
    return undefined;
  }
  if (tx.type === 'lending_repay') {
    return claim.kind === 'loan' && tx.data.claimHash === lendingCovenantHash(claim) ? claim : undefined;
  }
  return claim.kind === 'savings' || claim.kind === 'demand' ? claim : undefined;
};

/** What these uncommitted txs can still take from one side's outCapacity in tokenId. */
export const queuedTokenDebit = (
  account: AccountReplica,
  txs: readonly AccountTx[],
  tokenId: number,
  payerIsLeft: boolean,
): bigint => {
  const { iAmLeft } = getAccountPerspective(account.state, account.proofHeader.fromEntity);
  const seenClaimMax = new Map<string, bigint>();
  let total = 0n;
  for (const tx of txs) {
    const claim = matchingDebtorLendingClaim(account, tx, tokenId, payerIsLeft, iAmLeft);
    if (claim && (tx.type === 'lending_repay' || tx.type === 'lending_close_payout')) {
      const claimKey = tx.type === 'lending_repay'
        ? `repay:${tx.data.loanId}:${tx.data.claimHash}`
        : `payout:${tx.data.positionId}`;
      const maxClaim = lendingMaximumAmount(claim);
      const clamped = tx.data.amount < maxClaim ? tx.data.amount : maxClaim;
      if (clamped <= 0n) continue;
      // Reserve the maximum clamped debit seen for this covenant revision so an invalid
      // smaller tx preceding a valid larger tx can never under-reserve cash.
      const prev = seenClaimMax.get(claimKey) ?? 0n;
      if (clamped > prev) {
        total += clamped - prev;
        seenClaimMax.set(claimKey, clamped);
      }
      continue;
    }
    const debit = outboundDebit(tx);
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
  commandPendingResolves?: ReadonlyMap<string, ReadonlySet<string>>,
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
  if (remainingSameAccountHeadroom(pass, accountId, commandPendingResolves) <= 0) {
    if (remainingSameAccountHeadroom(pass, accountId) <= 0) {
      pass.awaitingAckOrderIds.add(order.orderId);
    }
    return 'suspended';
  }
  const meta = requireSameOfferMeta(pass, order.orderId);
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
  const baseAmount = side === 1 ? meta.giveAmount : meta.wantAmount;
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
    if (liveOffer) cancelSameOffer(pass, liveOffer, `outside-anchor-band:${order.priceTicks.toString()}`);
    else recordZeroFillCancel(pass, 'outside-anchor-band');
  }
  if (removed === 0) return { book: currentBook, removed: 0 };
  pass.pairSweepCount += 1;
  return { book: nextBook, removed };
};
