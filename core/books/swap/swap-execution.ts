import { haltRuntimeFailure } from "../../protocol/errors/failure-taxonomy";

import { compareCanonicalText, swapKey } from './swap-keys.ts';
import { computeSwapPriceTicksForDimensions, deriveSide } from './types.ts';
import type { AccountTx, SwapOffer } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { UINT16_MAX } from '../../config/constants.ts';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';

export const MAX_SWAP_FILL_RATIO = UINT16_MAX;

/** Canonical Account offdelta movement for one executed swap. */
export function deriveSwapOffdeltaChanges(
  makerIsLeft: boolean,
  filledGive: bigint,
  filledWant: bigint,
): { give: bigint; want: bigint } {
  if (filledGive < 0n || filledWant < 0n) {
    throw new Error(`SWAP_SETTLEMENT_AMOUNT_NEGATIVE:${filledGive}:${filledWant}`);
  }
  return {
    give: deriveTransferOffdeltaChange(makerIsLeft, filledGive),
    want: deriveTransferOffdeltaChange(!makerIsLeft, filledWant),
  };
}

export interface NormalizedOrderbookOffer {
  offerId: string;
  accountId: string;
  makerIsLeft: boolean;
  fromEntity: string;
  toEntity: string;
  giveTokenId: number;
  giveTokenDecimals: number;
  giveAmount: bigint;
  wantTokenId: number;
  wantTokenDecimals: number;
  wantAmount: bigint;
  maxFee: bigint;
  minNetReceive: bigint;
  priceTicks: bigint;
  timeInForce: 0 | 1 | 2;
  createdHeight: number;
  crossJurisdiction?: CrossJurisdictionSwapRoute;
  accountOutputVerified?: true;
}

type DefaultedOfferField = 'createdHeight' | 'priceTicks' | 'timeInForce' | 'crossJurisdiction' | 'accountOutputVerified';
export type OrderbookOfferInput = Omit<NormalizedOrderbookOffer, 'accountId' | DefaultedOfferField> & {
  [Field in DefaultedOfferField]?: NormalizedOrderbookOffer[Field] | undefined;
};

/** Convert an Account-owned committed offer event into the book's one shape. */
export const normalizeSwapOfferForOrderbook = (
  offer: OrderbookOfferInput,
  accountId: string,
): NormalizedOrderbookOffer => {
  const priceTicks = offer.priceTicks && offer.priceTicks > 0n
    ? offer.priceTicks
    : computeSwapPriceTicksForDimensions(
        offer.giveTokenId,
        offer.wantTokenId,
        offer.giveAmount,
        offer.wantAmount,
        offer,
      );
  if (priceTicks <= 0n) throw haltRuntimeFailure("ORDERBOOK_NORMALIZE_INVALID_PRICE", `ORDERBOOK_NORMALIZE_INVALID_PRICE: offer=${offer.offerId}`);
  return {
    offerId: offer.offerId,
    accountId,
    makerIsLeft: offer.makerIsLeft,
    fromEntity: offer.fromEntity,
    toEntity: offer.toEntity,
    createdHeight: offer.createdHeight ?? 0,
    giveTokenId: offer.giveTokenId,
    giveTokenDecimals: offer.giveTokenDecimals,
    giveAmount: offer.giveAmount,
    wantTokenId: offer.wantTokenId,
    wantTokenDecimals: offer.wantTokenDecimals,
    wantAmount: offer.wantAmount,
    maxFee: offer.maxFee,
    minNetReceive: offer.minNetReceive,
    priceTicks,
    timeInForce: offer.timeInForce ?? 0,
    ...(offer.crossJurisdiction ? { crossJurisdiction: offer.crossJurisdiction } : {}),
    ...(offer.accountOutputVerified ? { accountOutputVerified: true as const } : {}),
  };
};

export const sortSwapOffersForOrderbook = <T extends NormalizedOrderbookOffer>(offers: readonly T[]): T[] =>
  [...offers].sort((left, right) => left.createdHeight - right.createdHeight
    || compareCanonicalText(left.accountId, right.accountId)
    || compareCanonicalText(left.offerId, right.offerId));

const WORKING_ORDERBOOK_OFFER_BRAND: unique symbol = Symbol('WORKING_ORDERBOOK_OFFER_BRAND');

// Only entity-level admission may create WorkingOrderbookOffer. The shared
// book matcher must never receive raw UI/account events or uncommitted locks.
export type SameJurisdictionWorkingOrderbookOffer = NormalizedOrderbookOffer & {
  readonly [WORKING_ORDERBOOK_OFFER_BRAND]: true;
  readonly orderbookKind: 'same-jurisdiction';
  readonly crossJurisdiction?: undefined;
};

export type CrossJurisdictionWorkingOrderbookOffer = NormalizedOrderbookOffer & {
  readonly [WORKING_ORDERBOOK_OFFER_BRAND]: true;
  readonly orderbookKind: 'cross-jurisdiction';
  readonly crossJurisdiction: CrossJurisdictionSwapRoute;
};

export type WorkingOrderbookOffer = SameJurisdictionWorkingOrderbookOffer | CrossJurisdictionWorkingOrderbookOffer;

export function isWorkingOrderbookOffer(offer: unknown): offer is WorkingOrderbookOffer {
  return Boolean(
    offer &&
      typeof offer === 'object' &&
      (offer as { [WORKING_ORDERBOOK_OFFER_BRAND]?: unknown })[WORKING_ORDERBOOK_OFFER_BRAND] === true,
  );
}

export function markWorkingOrderbookOffer(offer: NormalizedOrderbookOffer): WorkingOrderbookOffer {
  if (offer.crossJurisdiction) {
    return {
      ...offer,
      [WORKING_ORDERBOOK_OFFER_BRAND]: true,
      orderbookKind: 'cross-jurisdiction',
    } as CrossJurisdictionWorkingOrderbookOffer;
  }
  const { crossJurisdiction: _crossJurisdiction, ...sameOffer } = offer;
  return {
    ...sameOffer,
    [WORKING_ORDERBOOK_OFFER_BRAND]: true,
    orderbookKind: 'same-jurisdiction',
  } as SameJurisdictionWorkingOrderbookOffer;
}

export { compareCanonicalText, swapKey };

export interface ExactFillRatio {
  numerator: bigint;
  denominator: bigint;
}

/** The smallest uint16 ratio whose floored share of the denominator still reaches the numerator. */
export function exactFillRatioToUint16({ numerator, denominator }: ExactFillRatio): number {
  if (denominator <= 0n) throw new Error(`EXACT_FILL_RATIO_INVALID_DENOMINATOR:${denominator.toString()}`);
  if (numerator <= 0n) return 0;
  if (numerator >= denominator) return MAX_SWAP_FILL_RATIO;
  return Number((numerator * BigInt(MAX_SWAP_FILL_RATIO) + denominator - 1n) / denominator);
}

export const deriveCanonicalSwapFillRatio = (effectiveGive: bigint, filledGive: bigint): number =>
  effectiveGive <= 0n ? 0 : exactFillRatioToUint16({ numerator: filledGive, denominator: effectiveGive });

type SwapResolveData = Extract<AccountTx, { type: 'swap_resolve' }>['data'];
type RestingSwapTerms = Pick<SwapOffer, 'offerId' | 'giveTokenId' | 'wantTokenId' | 'giveAmount'>;

/** A fill in the maker's direction, before the taker fee. */
export function buildSwapResolveDataFromOrderbookFill(
  offer: RestingSwapTerms,
  executionBaseWei: bigint,
  executionQuoteWei: bigint,
  cancelRemainder: boolean,
): SwapResolveData {
  const givesBase = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1;
  return {
    offerId: offer.offerId,
    giveTokenId: offer.giveTokenId,
    wantTokenId: offer.wantTokenId,
    expectedRestingGiveAmount: offer.giveAmount,
    giveAmount: givesBase ? executionBaseWei : executionQuoteWei,
    wantAmount: givesBase ? executionQuoteWei : executionBaseWei,
    feeAmount: 0n,
    cancelRemainder,
  };
}

/** Close an offer without a fill. */
export const buildSwapCancellation = (offer: RestingSwapTerms, comment: string): SwapResolveData => ({
  ...buildSwapResolveDataFromOrderbookFill(offer, 0n, 0n, true),
  comment,
});
