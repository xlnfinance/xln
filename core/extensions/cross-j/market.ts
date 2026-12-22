import { haltRuntimeFailure } from "../../protocol/errors/failure-taxonomy";

import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { getTokenInfo, isLiquidSwapToken } from '../../account/utils';
import { isCanonicalOfferId, SWAP_OFFER_ID_REJECTION } from '../../books/swap/swap-keys';
import { computePriceTicksForBaseQuote, getSwapLotScaleForDecimals } from '../../books/swap/types';
import { parseJurisdictionStackIdentity } from '../../jurisdiction/machine/jurisdiction-stack';
import { normalizeEntityRef } from '../../support/boundary-guards';

const normalizeJurisdiction = (value: string): string => String(value || '').trim().toLowerCase();

const requireStackIdentity = (jurisdiction: string, errorCode: string) => {
  const stack = parseJurisdictionStackIdentity(jurisdiction);
  if (!stack) {
    throw new Error(`${errorCode}:${normalizeJurisdiction(jurisdiction)}`);
  }
  return stack;
};

const crossJurisdictionStackKey = (jurisdiction: string): string => {
  const stack = requireStackIdentity(jurisdiction, 'CROSS_J_MARKET_JURISDICTION_INVALID');
  return `stack:${stack.chainId}:${stack.depositoryAddress}`;
};

export const crossJurisdictionAssetKey = (jurisdiction: string, tokenId: number): string =>
  `${crossJurisdictionStackKey(jurisdiction)}:${Math.floor(Number(tokenId) || 0)}`;

const sourceLegIsCanonicalBase = (
  sourceJurisdiction: string,
  sourceTokenId: number,
  targetJurisdiction: string,
  targetTokenId: number,
): boolean => {
  const sourceKey = crossJurisdictionAssetKey(sourceJurisdiction, sourceTokenId);
  const targetKey = crossJurisdictionAssetKey(targetJurisdiction, targetTokenId);
  const sourceIsLiquid = isLiquidSwapToken(sourceTokenId);
  const targetIsLiquid = isLiquidSwapToken(targetTokenId);

  // Cross-j venue price is quote per base. Keep USD stables (USDC/USDT)
  // on the quote side across jurisdictions so WETH/USDT means USDT per WETH,
  // not the inverted jurisdiction-string ordering.
  if (sourceIsLiquid !== targetIsLiquid) {
    return !sourceIsLiquid;
  }

  return sourceKey <= targetKey;
};

export type CanonicalCrossJurisdictionMarket = {
  sourceKey: string;
  targetKey: string;
  baseKey: string;
  quoteKey: string;
  sourceIsBase: boolean;
  venueId: string;
};

export function deriveCanonicalCrossJurisdictionMarket(route: CrossJurisdictionSwapRoute): CanonicalCrossJurisdictionMarket {
  return deriveCanonicalCrossJurisdictionMarketForLegs(
    route.source.jurisdiction,
    route.source.tokenId,
    route.target.jurisdiction,
    route.target.tokenId,
  );
}

export function deriveCanonicalCrossJurisdictionMarketForLegs(
  sourceJurisdiction: string,
  sourceTokenId: number,
  targetJurisdiction: string,
  targetTokenId: number,
): CanonicalCrossJurisdictionMarket {
  const sourceKey = crossJurisdictionAssetKey(sourceJurisdiction, sourceTokenId);
  const targetKey = crossJurisdictionAssetKey(targetJurisdiction, targetTokenId);
  const sourceIsBase = sourceLegIsCanonicalBase(sourceJurisdiction, sourceTokenId, targetJurisdiction, targetTokenId);
  const baseKey = sourceIsBase ? sourceKey : targetKey;
  const quoteKey = sourceIsBase ? targetKey : sourceKey;
  return {
    sourceKey,
    targetKey,
    baseKey,
    quoteKey,
    sourceIsBase,
    venueId: `cross:${baseKey}/${quoteKey}`,
  };
}

export function deriveCanonicalCrossJurisdictionVenueId(route: CrossJurisdictionSwapRoute): string {
  return deriveCanonicalCrossJurisdictionMarket(route).venueId;
}

export function deriveCanonicalCrossJurisdictionVenueIdForLegs(
  sourceJurisdiction: string,
  sourceTokenId: number,
  targetJurisdiction: string,
  targetTokenId: number,
): string {
  return deriveCanonicalCrossJurisdictionMarketForLegs(
    sourceJurisdiction,
    sourceTokenId,
    targetJurisdiction,
    targetTokenId,
  ).venueId;
}

export function deriveCanonicalCrossJurisdictionBookOwner(route: CrossJurisdictionSwapRoute): string {
  return deriveCanonicalCrossJurisdictionBookOwnerForLegs(
    route.source.jurisdiction,
    route.source.counterpartyEntityId,
    route.target.jurisdiction,
    route.target.entityId,
  );
}

export function deriveCanonicalCrossJurisdictionBookOwnerForLegs(
  sourceJurisdiction: string,
  sourceHubEntityId: string,
  targetJurisdiction: string,
  targetHubEntityId: string,
): string {
  const sourceStack = requireStackIdentity(sourceJurisdiction, 'CROSS_J_BOOK_JURISDICTION_INVALID');
  const targetStack = requireStackIdentity(targetJurisdiction, 'CROSS_J_BOOK_JURISDICTION_INVALID');
  if (
    sourceStack.chainId === targetStack.chainId &&
    sourceStack.depositoryAddress === targetStack.depositoryAddress
  ) {
    throw haltRuntimeFailure("CROSS_J_REQUIRES_DISTINCT_STACKS", `CROSS_J_REQUIRES_DISTINCT_STACKS:stack:${sourceStack.chainId}:${sourceStack.depositoryAddress}`);
  }
  // Book ownership is a sequencing/storage decision and must stay independent
  // from display price orientation and token selection. Every token market for
  // the same pair of stacks therefore lives in the same hub Entity orderbook.
  const sourceKey = [sourceStack.chainId, sourceStack.depositoryAddress] as const;
  const targetKey = [targetStack.chainId, targetStack.depositoryAddress] as const;
  const sourceOwnsBook = sourceKey[0] < targetKey[0] || (
    sourceKey[0] === targetKey[0] && sourceKey[1] < targetKey[1]
  );
  return normalizeEntityRef(
    sourceOwnsBook
      ? sourceHubEntityId
      : targetHubEntityId,
  );
}

/**
 * Why no book ever accepts this order, whatever its state, or null. The Hub asks before it stores the intent,
 * and each Account asks again before it locks money for the order.
 */
export const crossJurisdictionOrderTermsError = (route: CrossJurisdictionSwapRoute): string | null => {
  if (!isCanonicalOfferId(route.orderId)) return SWAP_OFFER_ID_REJECTION;
  if (normalizeEntityRef(route.makerEntityId) !== normalizeEntityRef(route.source.entityId)) {
    return 'Cross-j swap maker must be the source user';
  }
  const { sourceIsBase } = deriveCanonicalCrossJurisdictionMarket(route);
  const [base, quote] = sourceIsBase ? [route.source, route.target] : [route.target, route.source];
  const lotScale = getSwapLotScaleForDecimals(getTokenInfo(base.tokenId).decimals);
  if (base.amount < lotScale) return `Order too small for lot size (${lotScale} base units)`;
  if (base.amount % lotScale !== 0n) return `Cross-j base amount must align to lot size (${lotScale} base units)`;
  return computePriceTicksForBaseQuote(sourceIsBase ? 1 : 0, base.tokenId, quote.tokenId, base.amount, quote.amount) > 0n
    ? null
    : 'Invalid cross-j price ratio or order too small after canonical quantization';
};
