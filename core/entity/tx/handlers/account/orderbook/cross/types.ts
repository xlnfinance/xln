import type { EntityState } from '../../../../../types';
import type { BookState, OrderbookExtState } from '../../../../../../books/swap';
import type {
  CrossJurisdictionFillInstruction,
  CrossMarketOffer,
} from '../../../../../../extensions/cross-j/orderbook';
import type { CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';

export type CrossOrderbookProcessInput = {
  hubState: EntityState;
  ext: OrderbookExtState;
  crossJurisdictionSwapOffers: CrossJurisdictionWorkingOrderbookOffer[];
  bookCache: Map<string, BookState>;
  bookUpdates: { pairId: string; book: BookState }[];
  crossJurisdictionFills: CrossJurisdictionFillInstruction[];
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
  namespacedOrderId: string;
  marketOffer: CrossMarketOffer;
  qtyLots: bigint;
  committedBook: BookState;
};
