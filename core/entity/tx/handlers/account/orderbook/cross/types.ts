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

export type CrossOrderbookPass = CrossOrderbookProcessInput & {
  crossLiveOfferMeta: Map<string, CrossMarketOffer>;
  seenOrderIds: Set<string>;
};

export type PreparedCrossOffer = {
  rawOffer: CrossJurisdictionWorkingOrderbookOffer;
  namespacedOrderId: string;
  marketOffer: CrossMarketOffer;
  qtyLots: bigint;
  committedBook: BookState;
};
