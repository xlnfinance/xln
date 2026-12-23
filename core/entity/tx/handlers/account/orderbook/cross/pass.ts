import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';
import { buildCrossMarketOfferFromBookOrder } from '../helpers';
import { forkBookState, type BookState } from '../../../../../../books/swap';
import {
  buildCrossJurisdictionMarketOffer,
  crossJurisdictionBookAdmissionKeyFor,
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

export const getCrossMarketOffer = (
  pass: CrossOrderbookPass,
  offer: CrossJurisdictionWorkingOrderbookOffer,
): CrossMarketOffer | null => {
  const key = swapKey(offer.accountId, offer.offerId);
  const cached = pass.crossLiveOfferMeta.get(key);
  if (cached) return cached;
  // The admitted route (or the Hub route mirror) carries the progressed remainder the book row reflects.
  const progressedRoute =
    getCrossAdmission(pass, offer.accountId, offer.offerId)?.route ??
    pass.hubState.crossJurisdictionSwaps?.get(offer.offerId) ??
    offer.crossJurisdiction;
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
  if (!meta) throw haltRuntimeFailure('ORDERBOOK_CROSS_J_SNAPSHOT_MISSING', `ORDERBOOK_CROSS_J_SNAPSHOT_MISSING:order=${orderId}`);
  pass.crossLiveOfferMeta.set(orderId, meta);
  return meta;
};

const getCrossAdmission = (
  pass: CrossOrderbookPass,
  accountId: string,
  offerId: string,
) => pass.hubState.crossJurisdictionBookAdmissions?.get(
  crossJurisdictionBookAdmissionKeyFor(accountId, offerId),
);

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

export const committedCrossRouteStatus = (
  pass: CrossOrderbookPass,
  accountId: string,
  offerId: string,
): string | undefined => {
  const admission = getCrossAdmission(pass, accountId, offerId);
  if (admission && admission.status !== 'admitted') {
    return `admission:${admission.status}`;
  }
  return pass.hubState.crossJurisdictionSwaps?.get(offerId)?.status ?? admission?.route.status;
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
