import { halt } from '../../../../processing/failures';
import { buildCrossMarketOfferFromBookOrder } from '../helpers';
import { forkBookState, type BookState } from '../../../../../../books/swap';
import {
  buildCrossJurisdictionMarketOffer,
  type CrossMarketOffer,
} from '../../../../../../extensions/cross-j/orderbook';
import { swapKey, type CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import type {
  CrossOrderbookPass,
  CrossOrderbookProcessInput,
} from './types';

export const createCrossOrderbookPass = (
  input: CrossOrderbookProcessInput,
): CrossOrderbookPass => ({
  ...input,
  crossLiveOfferMeta: new Map(),
  aggregatedFills: new Map(),
  suspendedOrderIds: new Set(),
  workingBookCache: new Map(),
  speculativeTradePairs: new Set(),
});

/** The book row is never refreshed from route data, so an admitted route that does not match it is a broken state. */
export const crossProjectionFailure = (
  { accountId, offerId }: CrossJurisdictionWorkingOrderbookOffer,
  reason: string,
): Error => halt('ORDERBOOK_LIVE_PROJECTION_REJECT', ` account=${accountId} offer=${offerId} reason=${reason}`);

export const getCrossMarketOffer = (
  pass: CrossOrderbookPass,
  offer: CrossJurisdictionWorkingOrderbookOffer,
): CrossMarketOffer | null => {
  const key = swapKey(offer.accountId, offer.offerId);
  const cached = pass.crossLiveOfferMeta.get(key);
  if (cached) return cached;
  // This Hub's own route carries the progressed remainder that the book row reflects.
  const progressedRoute = pass.hubState.crossJurisdictionSwaps?.get(offer.offerId) ?? offer.crossJurisdiction;
  const marketOffer = buildCrossJurisdictionMarketOffer(
    progressedRoute === offer.crossJurisdiction ? offer : { ...offer, crossJurisdiction: progressedRoute },
    pass.hubState.entityId,
  );
  if (marketOffer) pass.crossLiveOfferMeta.set(key, marketOffer);
  return marketOffer;
};

/** Market terms of an order that this pass has just seen or that already rests in the book. */
export const requireCrossMarketOffer = (pass: CrossOrderbookPass, orderId: string): CrossMarketOffer => {
  const meta = pass.crossLiveOfferMeta.get(orderId) ?? buildCrossMarketOfferFromBookOrder(pass.hubState, orderId);
  if (!meta) throw halt('ORDERBOOK_CROSS_J_SNAPSHOT_MISSING', `order=${orderId}`);
  pass.crossLiveOfferMeta.set(orderId, meta);
  return meta;
};

export const getWorkingCrossBook = (
  pass: CrossOrderbookPass,
  pairId: string,
  committedBook: BookState,
): BookState => {
  const cached = pass.workingBookCache.get(pairId);
  if (cached) return cached;
  const working = forkBookState(committedBook);
  pass.workingBookCache.set(pairId, working);
  return working;
};

/**
 * A cross offer the venue cannot hold (an expected lifecycle reject, an
 * executable remainder of 0 lots, a full book) is cancelled through the pull
 * clearing path: never a plain SwapResolve on a Pull-bearing offer, never a
 * live projection halt.
 */
export const queueCrossOfferCancellation = (pass: CrossOrderbookPass, orderId: string): void => {
  pass.suspendedOrderIds.add(orderId);
  // Queued beside the fills, so a cancel keeps the position of its offer (RJEA positional-output invariant).
  const filled = pass.aggregatedFills.get(orderId) ?? { filledLots: 0n, weightedCost: 0n };
  pass.aggregatedFills.set(orderId, { ...filled, cancelRemainder: true });
};
