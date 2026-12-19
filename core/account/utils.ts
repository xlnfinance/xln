import { asTokenId } from '../protocol/units';
import type { TokenDecimals } from './tx/units';
/**
 * Account utilities for calculating balances and derived states
 * Based on old_src/app/Channel.ts deriveDelta logic
 */

import type { Delta, DerivedDelta } from '../types/account';
import { PERFORMANCE } from '../config/constants';
import { validateDelta } from './validation/delta-validation';
// Re-exported under its own name so callers that already reach for account
// utilities do not need a second import path for the LEFT tie-break.
export { isLeftEntity } from '../protocol/identity/entity-id';
import { CATALOG_TOKENS, defaultTokensForJurisdiction } from '../jurisdiction/machine/config/default-tokens';
import { getTokenUsdMicros } from '../jurisdiction/machine/config/usd-reference-rate';
import { logDebug } from '../support/logger';

// CRITICAL: Default credit is 0 - credit must be explicitly extended via set_credit_limit
const BASE_CREDIT_LIMIT = 0n;
export const nonNegative = (value: bigint): bigint => (value < 0n ? 0n : value);

type DeltaPerspective = Omit<DerivedDelta, 'delta' | 'collateral' | 'totalCapacity' | 'ascii'>;

type LeftDeltaDerivation = DeltaPerspective & {
  effectiveOwnCreditWindow: bigint;
  totalCapacity: bigint;
};

const deriveLeftPerspective = (delta: Delta, totalDelta: bigint, collateral: bigint): LeftDeltaDerivation => {
  const ownCreditLimit = delta.leftCreditLimit;
  const peerCreditLimit = delta.rightCreditLimit;
  const inCollateral = totalDelta > 0n ? nonNegative(collateral - totalDelta) : collateral;
  const outCollateral = totalDelta > 0n ? (totalDelta > collateral ? collateral : totalDelta) : 0n;
  // Drawn debt is historical exposure. A later limit reduction may block new
  // risk, but must never erase a signed receivable or repayment capacity.
  const inOwnCredit = nonNegative(-totalDelta);
  const outPeerCredit = nonNegative(totalDelta - collateral);
  const outOwnCredit = nonNegative(ownCreditLimit - inOwnCredit);
  const inPeerCredit = nonNegative(peerCreditLimit - outPeerCredit);
  const effectiveOwnCreditWindow = ownCreditLimit > inOwnCredit ? ownCreditLimit : inOwnCredit;
  const effectivePeerCreditWindow = peerCreditLimit > outPeerCredit ? peerCreditLimit : outPeerCredit;
  const leftHold = delta.leftHold;
  const rightHold = delta.rightHold;
  return {
    inCollateral,
    outCollateral,
    inOwnCredit,
    outPeerCredit,
    inAllowance: delta.rightAllowance,
    outAllowance: delta.leftAllowance,
    ownCreditLimit,
    peerCreditLimit,
    inCapacity: nonNegative(inOwnCredit + inCollateral + inPeerCredit - delta.rightAllowance - rightHold),
    outCapacity: nonNegative(outPeerCredit + outCollateral + outOwnCredit - delta.leftAllowance - leftHold),
    outOwnCredit,
    inPeerCredit,
    peerCreditUsed: inOwnCredit,
    ownCreditUsed: outPeerCredit,
    outTotalHold: leftHold,
    inTotalHold: rightHold,
    effectiveOwnCreditWindow,
    totalCapacity: collateral + effectiveOwnCreditWindow + effectivePeerCreditWindow,
  };
};

const flipDeltaPerspective = (left: DeltaPerspective): DeltaPerspective => ({
  inCollateral: left.outCollateral,
  outCollateral: left.inCollateral,
  inOwnCredit: left.outPeerCredit,
  outPeerCredit: left.inOwnCredit,
  inAllowance: left.outAllowance,
  outAllowance: left.inAllowance,
  ownCreditLimit: left.peerCreditLimit,
  peerCreditLimit: left.ownCreditLimit,
  inCapacity: left.outCapacity,
  outCapacity: left.inCapacity,
  outOwnCredit: left.inPeerCredit,
  inPeerCredit: left.outOwnCredit,
  peerCreditUsed: left.ownCreditUsed,
  ownCreditUsed: left.peerCreditUsed,
  outTotalHold: left.inTotalHold,
  inTotalHold: left.outTotalHold,
});

const formatDeltaAscii = (
  totalDelta: bigint,
  collateral: bigint,
  totalCapacity: bigint,
  effectiveOwnCreditWindow: bigint,
): string => {
  const totalWidth = Number(totalCapacity);
  const width = Number.isFinite(totalWidth) && totalWidth > 0 ? totalWidth : 1;
  const leftCreditWidth = Math.floor((Number(effectiveOwnCreditWindow) / width) * 50);
  const collateralWidth = Math.floor((Number(collateral) / width) * 50);
  const rightCreditWidth = 50 - leftCreditWidth - collateralWidth;
  const marker = Math.floor(((Number(totalDelta) + Number(effectiveOwnCreditWindow)) / width) * 50);
  const bar = '-'.repeat(leftCreditWidth) + '='.repeat(collateralWidth) + '-'.repeat(rightCreditWidth);
  const position = Math.max(0, Math.min(marker, bar.length));
  return `[${bar.substring(0, position)}|${bar.substring(position)}]`;
};

/**
 * Derive account balance information for a specific token
 *
 * [---.*∆--][FOUNDATIONAL-MEMORY]
 * deriveDelta() is the single source of truth for bilateral account math.
 * All core/business logic (rebalance, routing, UI, tests) must interpret
 * balances through this function instead of ad-hoc formulas.
 *
 * [---.*∆--][CORE-IDENTITY]
 * delta == ondelta + offdelta
 *
 * [---.*∆--][PERSPECTIVE-RULE]
 * This function computes values in LEFT perspective first, then flips to RIGHT
 * perspective when isLeft=false.
 *
 * [---.*∆--][CAPACITY-DECOMPOSITION]
 * outCapacity == outOwnCredit + outCollateral + outPeerCredit - outAllowance - outHolds
 * inCapacity  == inOwnCredit  + inCollateral  + inPeerCredit  - inAllowance  - inHolds
 *
 * [---.*∆--][INTUITION]
 * out* => what "we" can send now from current perspective
 * in*  => what "we" can receive now from current perspective
 *
 * [---.*∆--][NO-ALTERNATE-MATH]
 * If you need new semantics, add a helper that wraps deriveDelta fields.
 * Do not introduce parallel balance models. Never hand-read
 * leftCreditLimit/rightCreditLimit for viewer semantics.
 *
 * Credit (Channel.ts): left writes rightCreditLimit, right writes leftCreditLimit.
 * From viewer isLeft: ownCreditLimit = peer granted us; peerCreditLimit = we granted peer.
 * Credit granted *by* an entity = that entity's peerCreditLimit.
 *
 * @param delta - The delta structure for this token
 * @param isLeft - Whether we are the left party in this account
 * @returns Derived balance information including capacities and credits
 */
export function deriveDelta(delta: Delta, isLeft: boolean, signedProgramMovement = 0n): DerivedDelta {
  validateDelta(delta, 'deriveDelta');
  // Executable signed programs may project beyond an individual Int512 stored
  // component; Solidity combines them in Int768. Keep the projection ephemeral
  // and use the same bilateral derivation, never a fabricated stored Delta.
  const totalDelta = delta.ondelta + delta.offdelta + signedProgramMovement;
  const collateral = nonNegative(delta.collateral);
  const left = deriveLeftPerspective(delta, totalDelta, collateral);
  const { effectiveOwnCreditWindow, totalCapacity, ...leftPerspective } = left;
  const perspective = isLeft ? leftPerspective : flipDeltaPerspective(leftPerspective);

  if (PERFORMANCE.DEBUG_ACCOUNTS) {
    logDebug('ACCOUNT_STATE', 'deriveDelta.return', {
      isLeft,
      inCapacity: perspective.inCapacity,
      outCapacity: perspective.outCapacity,
      capacitySum: perspective.inCapacity + perspective.outCapacity,
    });
  }

  return {
    delta: totalDelta,
    collateral,
    ...perspective,
    totalCapacity,
    // Display-only bar; built on first read so hot capacity math never pays for it.
    get ascii(): string {
      return formatDeltaAscii(totalDelta, collateral, totalCapacity, effectiveOwnCreditWindow);
    },
  };
}

/**
 * Get token information for display
 * USDC is primary token (1), ETH is secondary (2)
 */
const TOKEN_COLORS = ['#2775ca', '#627eea', '#26a17b', '#ef0027', '#f59e0b'] as const;
const TOKEN_REGISTRY: Record<number, { symbol: string; name: string; decimals: TokenDecimals; color: string }> =
  Object.fromEntries(
    CATALOG_TOKENS.map(({ symbol, name, decimals }, index) => [
      index + 1,
      { symbol, name, decimals, color: TOKEN_COLORS[index] ?? TOKEN_COLORS[0] },
    ]),
  );

const TOKEN_ID_BY_SYMBOL = new Map(
  Object.entries(TOKEN_REGISTRY).map(([tokenId, info]) => [info.symbol.toUpperCase(), Number(tokenId)] as const),
);

export function getKnownTokenIds(): number[] {
  return Object.keys(TOKEN_REGISTRY)
    .map(tokenId => Number(tokenId))
    .filter(tokenId => Number.isFinite(tokenId) && tokenId > 0)
    .sort((a, b) => a - b);
}

export function getTokenIdsForJurisdiction(
  input?: { name?: string | null; chainId?: number | null } | string | null,
): number[] {
  return defaultTokensForJurisdiction(input)
    .map(token => TOKEN_ID_BY_SYMBOL.get(String(token.symbol || '').toUpperCase()) ?? 0)
    .filter(tokenId => Number.isFinite(tokenId) && tokenId > 0);
}

// Canonical USD reference stables used for quote-side orientation in swap pairs.
// Prices for volatile/non-reference assets are displayed and quoted as stable per 1 asset.
const REFERENCE_STABLE_TOKEN_IDS = new Set<number>([1, 3]); // USDC, USDT
const DEFAULT_ENTITY_SWAP_PAIR_TOKENS = [1, 2, 3] as const;
export type EntitySwapPairConfig = {
  baseTokenId: number;
  quoteTokenId: number;
  pairId: string;
};

export function getTokenInfo(tokenId: number) {
  const token = TOKEN_REGISTRY[tokenId];
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0 || !token) {
    throw new Error(`TOKEN_METADATA_UNAVAILABLE:${String(tokenId)}`);
  }
  return token;
}

export function getTokenDecimalsOrNull(tokenId: number): number | null {
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0) return null;
  return TOKEN_REGISTRY[tokenId]?.decimals ?? null;
}

export function isLiquidSwapToken(tokenId: number): boolean {
  return REFERENCE_STABLE_TOKEN_IDS.has(tokenId);
}

export function getSwapPairOrientation(
  tokenA: number,
  tokenB: number,
): { baseTokenId: number; quoteTokenId: number; pairId: string } {
  const left = Math.min(tokenA, tokenB);
  const right = Math.max(tokenA, tokenB);
  const pairId = `${left}/${right}`;

  const aLiquid = isLiquidSwapToken(tokenA);
  const bLiquid = isLiquidSwapToken(tokenB);

  if (aLiquid && !bLiquid) {
    return { baseTokenId: tokenB, quoteTokenId: tokenA, pairId };
  }
  if (!aLiquid && bLiquid) {
    return { baseTokenId: tokenA, quoteTokenId: tokenB, pairId };
  }

  return { baseTokenId: left, quoteTokenId: right, pairId };
}

export type SwapPairPolicy = {
  // Price step in ORDERBOOK_PRICE_SCALE ticks (ORDERBOOK_PRICE_SCALE=10_000 => 0.0001 precision).
  priceStepTicks: number;
  // Outer bucket width for orderbook indexing (exact prices still remain exact inside buckets).
  bookBucketWidthTicks: number;
  // MM mid price in ORDERBOOK_PRICE_SCALE ticks (quote per 1 base).
  mmMidPriceTicks: bigint;
};

// One price unit in ORDERBOOK_PRICE_SCALE ticks (swapbook/types imports this module).
const ONE_PRICE_TICKS = 10_000n;

const DEFAULT_SWAP_PAIR_POLICY: SwapPairPolicy = {
  priceStepTicks: 1, // 0.0001
  bookBucketWidthTicks: 10_000, // 1.0000
  mmMidPriceTicks: ONE_PRICE_TICKS,
};

type SwapPairGrid = Omit<SwapPairPolicy, 'mmMidPriceTicks'>;

// Book grid per built-in pair. The MM mid is never listed here: it is
// rate(base) / rate(quote) from the committed catalog USD reference rate.
const SWAP_PAIR_GRID_BY_BASE_QUOTE: Record<string, SwapPairGrid> = {
  '2/1': { priceStepTicks: 1, bookBucketWidthTicks: 10_000 }, // WETH/USDC
  '2/3': { priceStepTicks: 1, bookBucketWidthTicks: 10_000 }, // WETH/USDT
  '1/3': { priceStepTicks: 1, bookBucketWidthTicks: 10_000 }, // USDC/USDT
  '4/1': { priceStepTicks: 1, bookBucketWidthTicks: 100 }, // TRX/USDC
  '4/3': { priceStepTicks: 1, bookBucketWidthTicks: 100 }, // TRX/USDT
  '5/1': { priceStepTicks: 1, bookBucketWidthTicks: 10 }, // SUN/USDC
  '5/3': { priceStepTicks: 1, bookBucketWidthTicks: 10 }, // SUN/USDT
};

/** Quote per one base in ticks, floored; a pair the rates cannot express fails closed. */
function getReferenceMidPriceTicks(baseTokenId: number, quoteTokenId: number): bigint {
  const mid = (getTokenUsdMicros(asTokenId(baseTokenId)) * ONE_PRICE_TICKS) / getTokenUsdMicros(asTokenId(quoteTokenId));
  if (mid <= 0n) throw new Error(`SWAP_REFERENCE_MID_UNREPRESENTABLE:${baseTokenId}/${quoteTokenId}`);
  return mid;
}

export function getSwapPairPolicyByBaseQuote(baseTokenId: number, quoteTokenId: number): SwapPairPolicy {
  const grid = SWAP_PAIR_GRID_BY_BASE_QUOTE[`${baseTokenId}/${quoteTokenId}`];
  return grid
    ? { ...grid, mmMidPriceTicks: getReferenceMidPriceTicks(baseTokenId, quoteTokenId) }
    : DEFAULT_SWAP_PAIR_POLICY;
}

function hasSwapPairPolicyByBaseQuote(baseTokenId: number, quoteTokenId: number): boolean {
  const key = `${baseTokenId}/${quoteTokenId}`;
  return Object.prototype.hasOwnProperty.call(SWAP_PAIR_GRID_BY_BASE_QUOTE, key);
}

/**
 * Internal token IDs are jurisdiction-local registry slots. A newly registered
 * ERC1155 can therefore reuse the number of a built-in token on another stack.
 * Static price policy is authority only when both signed token dimensions also
 * match that built-in pair; otherwise the arbitrary asset starts unanchored.
 */
export function hasSwapPairPolicyForDimensions(
  baseTokenId: number,
  quoteTokenId: number,
  baseTokenDecimals: number,
  quoteTokenDecimals: number,
): boolean {
  if (!hasSwapPairPolicyByBaseQuote(baseTokenId, quoteTokenId)) return false;
  return getTokenInfo(baseTokenId).decimals === baseTokenDecimals &&
    getTokenInfo(quoteTokenId).decimals === quoteTokenDecimals;
}

export function getSwapPairPolicyForDimensions(
  baseTokenId: number,
  quoteTokenId: number,
  baseTokenDecimals: number,
  quoteTokenDecimals: number,
): SwapPairPolicy {
  return hasSwapPairPolicyForDimensions(
    baseTokenId,
    quoteTokenId,
    baseTokenDecimals,
    quoteTokenDecimals,
  )
    ? getSwapPairPolicyByBaseQuote(baseTokenId, quoteTokenId)
    : DEFAULT_SWAP_PAIR_POLICY;
}

export const compareEntitySwapPairs = (a: EntitySwapPairConfig, b: EntitySwapPairConfig): number => {
  const primary = getSwapPairOrientation(1, 2);
  const isPrimary = (pair: EntitySwapPairConfig): boolean =>
    pair.baseTokenId === primary.baseTokenId && pair.quoteTokenId === primary.quoteTokenId;
  return Number(isPrimary(b)) - Number(isPrimary(a)) ||
    a.quoteTokenId - b.quoteTokenId || a.baseTokenId - b.baseTokenId;
};

export function buildDefaultEntitySwapPairs(
  tokenIds: readonly number[] = DEFAULT_ENTITY_SWAP_PAIR_TOKENS,
): EntitySwapPairConfig[] {
  const pairs: EntitySwapPairConfig[] = [];
  const seen = new Set<string>();
  const uniqueTokenIds = Array.from(new Set(tokenIds.filter(id => Number.isFinite(id) && id > 0)));

  for (let i = 0; i < uniqueTokenIds.length; i++) {
    const left = uniqueTokenIds[i];
    if (left === undefined) continue;
    for (let j = i + 1; j < uniqueTokenIds.length; j++) {
      const right = uniqueTokenIds[j];
      if (right === undefined || left === right) continue;
      const oriented = getSwapPairOrientation(left, right);
      const key = `${oriented.baseTokenId}/${oriented.quoteTokenId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({
        baseTokenId: oriented.baseTokenId,
        quoteTokenId: oriented.quoteTokenId,
        pairId: oriented.pairId,
      });
    }
  }

  return pairs.sort(compareEntitySwapPairs);
}

export function getDefaultSwapTradingPairs(): EntitySwapPairConfig[] {
  return buildDefaultEntitySwapPairs(DEFAULT_ENTITY_SWAP_PAIR_TOKENS);
}

/**
 * Default per-token credit limit
 */
export function getDefaultCreditLimit(tokenId: number): bigint {
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
    throw new Error(`TOKEN_ID_INVALID:${String(tokenId)}`);
  }
  return BASE_CREDIT_LIMIT;
}
