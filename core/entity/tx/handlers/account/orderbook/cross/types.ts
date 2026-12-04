import type { EntityCandidateEffect, EntityState } from '../../../../../types';
import type { BookState, OrderbookExtState } from '../../../../../../books/swap';
import type {
  CrossJurisdictionFillInstruction,
  CrossMarketOffer,
} from '../../../../../../extensions/cross-j/orderbook';
import type { CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import type { AccountTxTarget } from '../queue';

type RejectInvalidCrossOffer = (
  accountId: string,
  offerId: string,
  reason: string,
) => never;

export type CrossOrderbookProcessInput = {
  candidateEffects?: EntityCandidateEffect[];
  hubState: EntityState;
  ext: OrderbookExtState;
  crossJurisdictionSwapOffers: CrossJurisdictionWorkingOrderbookOffer[];
  bookCache: Map<string, BookState>;
  bookUpdates: { pairId: string; book: BookState }[];
  accountTxs: AccountTxTarget[];
  crossJurisdictionFills: CrossJurisdictionFillInstruction[];
  queuedSwapResolutions: Set<string>;
  rejectInvalidCrossOffer: RejectInvalidCrossOffer;
};

type CrossAggregatedFill = {
  filledLots: bigint;
  weightedCost: bigint;
  cancelRemainder: boolean;
};

export type CrossOrderbookPass = CrossOrderbookProcessInput & {
  crossLiveOfferMeta: Map<string, CrossMarketOffer>;
  aggregatedFills: Map<string, CrossAggregatedFill>;
  suspendedOrderIds: Set<string>;
  workingBookCache: Map<string, BookState>;
  speculativeTradePairs: Set<string>;
};

export type PreparedCrossOffer = {
  rawOffer: CrossJurisdictionWorkingOrderbookOffer;
  accountId: string;
  namespacedOrderId: string;
  marketOffer: CrossMarketOffer;
  qtyLots: bigint;
  committedBook: BookState;
};
