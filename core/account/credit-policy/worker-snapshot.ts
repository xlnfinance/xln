import { type CreditState, validQuoteDecimals } from './valuation';
import type { AccountConsensusContext } from '../../account/consensus/context';
import { getSwapPairOrientation } from '../../account/utils';
import { getBookOrder, getBookSideLevels, type BookState } from '../../books/swap';
import {
  requireArray,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireString,
} from '../../protocol/boundary-validation';
import type { UsdReferenceAsset, UsdReferenceToken } from '../../protocol/config/jurisdiction-config';
import {
  creditorRiskTransitionError,
  resolveAccountMaxRebalanceFeeBps,
} from './evaluate';
import {
  MAX_REBALANCE_FEE_BPS_LIMIT,
  type AccountCreditorPolicyRecord,
  type ObservedMarketQuoteBookRecord,
  type ObservedMarketQuoteOrderRecord,
} from './types';

const MAX_QUOTE_DEPTH_LEVELS = 64;
const UINT_TEXT_RE = /^(?:0|[1-9]\d*)$/;
const CANONICAL_TOKEN_KEY_RE = /^(?:[1-9]\d*)$/;
const USD_REFERENCE_ASSETS: ReadonlySet<string> = new Set<UsdReferenceAsset>([
  'USDC',
  'WETH',
  'USDT',
  'TRX',
  'SUN',
]);

/**
 * Compact, structured-cloneable snapshot of an Entity's local creditor policy
 * inputs carried into the single-owner TS Account Worker pool.
 */
export type WorkerCreditorPolicySnapshot = Readonly<{
  policies: Readonly<Record<string, AccountCreditorPolicyRecord>>;
  usdReferenceTokens?: readonly UsdReferenceToken[];
  referenceTokenId?: number;
  quoteBooks?: Readonly<Record<string, ObservedMarketQuoteBookRecord>>;
}>;

const projectLocalBookSide = (
  book: BookState,
  pairPlacedAt: Readonly<Record<string, number>> | undefined,
  side: 0 | 1,
): ObservedMarketQuoteOrderRecord[] => {
  const orders: ObservedMarketQuoteOrderRecord[] = [];
  for (const level of getBookSideLevels(book, side, MAX_QUOTE_DEPTH_LEVELS)) {
    for (const orderId of level.orderIds) {
      const order = getBookOrder(book, orderId);
      if (!order || order.qtyLots <= 0n || level.priceTicks <= 0n) continue;
      orders.push({
        orderId: order.orderId,
        ownerId: order.ownerId,
        priceTicks: level.priceTicks.toString(),
        qtyLots: order.qtyLots.toString(),
        placedAt: pairPlacedAt?.[orderId] ?? 0,
      });
    }
  }
  return orders;
};

const projectLocalWorkerQuoteBooks = (
  entityState: CreditState,
): { valid: Record<string, ObservedMarketQuoteBookRecord>; shadowed: Set<string> } => {
  const valid: Record<string, ObservedMarketQuoteBookRecord> = {};
  const shadowed = new Set<string>();
  const localBooks = entityState.orderbookExt?.books;
  if (!localBooks) return { valid, shadowed };
  for (const [pairId, book] of localBooks.entries()) {
    if (pairId.startsWith('cross:')) continue;
    const parts = pairId.split('/');
    if (parts.length !== 2) continue;
    const [rawA, rawB] = parts.map(Number);
    if (!rawA || !rawB || !Number.isSafeInteger(rawA) || !Number.isSafeInteger(rawB)) continue;
    const pair = getSwapPairOrientation(rawA, rawB);
    const dimensions = entityState.orderbookExt?.pairDimensions.get(pairId);
    // An unusable local market still shadows any observed book at this key.
    shadowed.add(pairId);
    if (!dimensions || !validQuoteDecimals(
      entityState.config.jurisdiction, pair, dimensions.baseTokenDecimals, dimensions.quoteTokenDecimals,
    )) {
      continue;
    }
    const placedAt = entityState.orderQuotePlacedAt?.[pairId];
    valid[pairId] = {
      pairId,
      baseTokenDecimals: dimensions.baseTokenDecimals,
      quoteTokenDecimals: dimensions.quoteTokenDecimals,
      bids: projectLocalBookSide(book, placedAt, 0),
      asks: projectLocalBookSide(book, placedAt, 1),
    };
  }
  return { valid, shadowed };
};

const mergeProjectedQuoteBooks = (
  base: Readonly<Record<string, ObservedMarketQuoteBookRecord>> | undefined,
  local: { valid: Record<string, ObservedMarketQuoteBookRecord>; shadowed: Set<string> },
): Record<string, ObservedMarketQuoteBookRecord> => {
  const merged: Record<string, ObservedMarketQuoteBookRecord> = {};
  if (base) {
    for (const [pairId, book] of Object.entries(base)) {
      if (!local.shadowed.has(pairId)) merged[pairId] = book;
    }
  }
  return { ...merged, ...local.valid };
};

export const buildWorkerCreditorPolicySnapshot = (
  entityState: CreditState,
): WorkerCreditorPolicySnapshot | undefined => {
  const rawPolicies = entityState.accountCreditPolicies;
  if (!rawPolicies || Object.keys(rawPolicies).length === 0) return undefined;
  const local = projectLocalWorkerQuoteBooks(entityState);
  const policies: Record<string, AccountCreditorPolicyRecord> = {};
  for (const [counterpartyId, policy] of Object.entries(rawPolicies)) {
    const normalizedId = counterpartyId.toLowerCase();
    if (policy.observedQuotes) {
      const { observedQuotes: peerObserved, ...rest } = policy;
      policies[normalizedId] = {
        ...rest,
        observedQuotes: mergeProjectedQuoteBooks(peerObserved, local),
      };
    } else {
      policies[normalizedId] = policy;
    }
  }
  const usdReferenceTokens = entityState.config.jurisdiction?.usdReferenceTokens;
  const referenceTokenId = entityState.orderbookExt?.hubProfile?.referenceTokenId ?? entityState.localReferenceTokenId;
  const mergedQuotes = mergeProjectedQuoteBooks(entityState.observedQuoteBooks, local);
  const quoteBooks = Object.keys(mergedQuotes).length > 0 ? mergedQuotes : undefined;
  return {
    policies,
    ...(usdReferenceTokens && usdReferenceTokens.length > 0 ? { usdReferenceTokens } : {}),
    ...(referenceTokenId !== undefined ? { referenceTokenId } : {}),
    ...(quoteBooks ? { quoteBooks } : {}),
  };
};

const decodePolicyRecord = (
  raw: unknown,
  code: string,
  usdReferenceTokens?: readonly UsdReferenceToken[],
): AccountCreditorPolicyRecord => {
  const row = requireBoundaryRecord(raw, code);
  const rawLimit = row['usdCreditLimitMinor'];
  if (rawLimit !== null && (typeof rawLimit !== 'string' || !UINT_TEXT_RE.test(rawLimit))) {
    throw new Error(`${code}_USD_LIMIT`);
  }
  let tokenHardLimits: Record<string, string> | undefined;
  if (row['tokenHardLimits'] !== undefined) {
    const rawCaps = requireBoundaryRecord(row['tokenHardLimits'], `${code}_TOKEN_CAPS`);
    tokenHardLimits = {};
    for (const [tokenKey, cap] of Object.entries(rawCaps)) {
      if (!CANONICAL_TOKEN_KEY_RE.test(tokenKey) || typeof cap !== 'string' || !UINT_TEXT_RE.test(cap)) {
        throw new Error(`${code}_TOKEN_CAP:${tokenKey}`);
      }
      tokenHardLimits[tokenKey] = cap;
    }
  }
  const maxQuoteAgeMs = row['maxQuoteAgeMs'] === undefined
    ? undefined
    : requireBoundaryInteger(row['maxQuoteAgeMs'], `${code}_MAX_QUOTE_AGE`, 1);
  const maxRebalanceFeeBps = row['maxRebalanceFeeBps'] === undefined
    ? undefined
    : requireBoundaryInteger(row['maxRebalanceFeeBps'], `${code}_REBALANCE_FEE_BPS`, 0);
  if (maxRebalanceFeeBps !== undefined && maxRebalanceFeeBps > MAX_REBALANCE_FEE_BPS_LIMIT) {
    throw new Error(`${code}_REBALANCE_FEE_BPS_RANGE:${maxRebalanceFeeBps}`);
  }
  const observedQuotes = row['observedQuotes'] === undefined
    ? undefined
    : decodeQuoteBooks(row['observedQuotes'], `${code}_OBSERVED_QUOTES`, usdReferenceTokens);
  return {
    usdCreditLimitMinor: rawLimit,
    ...(tokenHardLimits && Object.keys(tokenHardLimits).length > 0 ? { tokenHardLimits } : {}),
    ...(maxQuoteAgeMs !== undefined ? { maxQuoteAgeMs } : {}),
    ...(maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps } : {}),
    ...(observedQuotes !== undefined ? { observedQuotes } : {}),
    updatedAt: requireBoundaryInteger(row['updatedAt'], `${code}_UPDATED_AT`, 0),
  };
};

const decodeQuoteOrders = (raw: unknown, code: string): ObservedMarketQuoteOrderRecord[] =>
  requireArray(raw, code).map((item, index) => {
    const row = requireBoundaryRecord(item, `${code}_${index}`);
    const priceTicks = requireString(row['priceTicks'], `${code}_${index}_PRICE`);
    const qtyLots = requireString(row['qtyLots'], `${code}_${index}_QTY`);
    if (!UINT_TEXT_RE.test(priceTicks) || !UINT_TEXT_RE.test(qtyLots)) {
      throw new Error(`${code}_${index}_UINT`);
    }
    return {
      orderId: requireString(row['orderId'], `${code}_${index}_ID`),
      ownerId: requireString(row['ownerId'], `${code}_${index}_OWNER`),
      priceTicks,
      qtyLots,
      placedAt: requireBoundaryInteger(row['placedAt'], `${code}_${index}_PLACED_AT`, 0),
    };
  });

const CANONICAL_PAIR_KEY_RE = /^([1-9]\d*)\/([1-9]\d*)$/;

const decodeQuoteBooks = (
  raw: unknown,
  code: string,
  usdReferenceTokens?: readonly UsdReferenceToken[],
): Record<string, ObservedMarketQuoteBookRecord> => {
  const input = requireBoundaryRecord(raw, code);
  const books: Record<string, ObservedMarketQuoteBookRecord> = {};
  for (const [pairKey, entry] of Object.entries(input)) {
    const row = requireBoundaryRecord(entry, `${code}_${pairKey}`);
    const pairId = requireString(row['pairId'], `${code}_${pairKey}_ID`);
    if (pairId !== pairKey) throw new Error(`${code}_${pairKey}_MISMATCH`);
    const match = CANONICAL_PAIR_KEY_RE.exec(pairKey);
    if (!match?.[1] || !match[2]) throw new Error(`${code}_${pairKey}_PAIR_INVALID`);
    const firstId = Number(match[1]);
    const secondId = Number(match[2]);
    // Pair keys sort by ID, but decimal precision follows market orientation.
    const pair = getSwapPairOrientation(firstId, secondId);
    if (
      !Number.isSafeInteger(firstId) ||
      !Number.isSafeInteger(secondId) ||
      firstId === secondId ||
      pair.pairId !== pairKey
    ) {
      throw new Error(`${code}_${pairKey}_PAIR_NON_CANONICAL`);
    }
    const baseTokenDecimals = requireBoundaryInteger(row['baseTokenDecimals'], `${code}_${pairKey}_BASE`, 0);
    const quoteTokenDecimals = requireBoundaryInteger(row['quoteTokenDecimals'], `${code}_${pairKey}_QUOTE`, 0);
    if (baseTokenDecimals > 255 || quoteTokenDecimals > 255) {
      throw new Error(`${code}_${pairKey}_DECIMALS`);
    }
    if (!validQuoteDecimals(usdReferenceTokens ? { usdReferenceTokens } : undefined, pair, baseTokenDecimals, quoteTokenDecimals)) {
      throw new Error(`${code}_${pairKey}_DECIMALS_MISMATCH`);
    }
    const bids = decodeQuoteOrders(row['bids'], `${code}_${pairKey}_BIDS`);
    const asks = decodeQuoteOrders(row['asks'], `${code}_${pairKey}_ASKS`);
    const seenOrderIds = new Set<string>();
    for (const order of [...bids, ...asks]) {
      const normalizedOrderId = order.orderId.trim().toLowerCase();
      if (seenOrderIds.has(normalizedOrderId)) {
        throw new Error(`${code}_${pairKey}_DUPLICATE_ORDER:${normalizedOrderId}`);
      }
      seenOrderIds.add(normalizedOrderId);
    }
    books[pairKey] = {
      pairId,
      baseTokenDecimals,
      quoteTokenDecimals,
      bids,
      asks,
    };
  }
  return books;
};

export const decodeWorkerCreditorPolicySnapshot = (
  raw: unknown,
  code: string,
): WorkerCreditorPolicySnapshot | undefined => {
  if (raw === undefined) return undefined;
  const input = requireBoundaryRecord(raw, code);
  const usdReferenceTokens = input['usdReferenceTokens'] === undefined
    ? undefined
    : requireArray(input['usdReferenceTokens'], `${code}_USD_TOKENS`).map((item, index) => {
        const row = requireBoundaryRecord(item, `${code}_USD_TOKEN_${index}`);
        const asset = requireString(row['asset'], `${code}_USD_TOKEN_${index}_ASSET`);
        if (!USD_REFERENCE_ASSETS.has(asset)) throw new Error(`${code}_USD_TOKEN_${index}_ASSET_INVALID`);
        return {
          asset: asset as UsdReferenceAsset,
          tokenId: requireBoundaryInteger(row['tokenId'], `${code}_USD_TOKEN_${index}_ID`, 1),
          address: requireString(row['address'], `${code}_USD_TOKEN_${index}_ADDRESS`),
        };
      });
  const rawPolicies = requireBoundaryRecord(input['policies'], `${code}_POLICIES`);
  const policies: Record<string, AccountCreditorPolicyRecord> = {};
  for (const [counterpartyId, policy] of Object.entries(rawPolicies)) {
    const normalizedId = requireString(counterpartyId, `${code}_POLICY_KEY`).toLowerCase();
    policies[normalizedId] = decodePolicyRecord(policy, `${code}_POLICY_${normalizedId}`, usdReferenceTokens);
  }
  if (Object.keys(policies).length === 0) throw new Error(`${code}_POLICIES_EMPTY`);
  const referenceTokenId = input['referenceTokenId'] === undefined
    ? undefined
    : requireBoundaryInteger(input['referenceTokenId'], `${code}_REF_TOKEN`, 1);
  const quoteBooks = input['quoteBooks'] === undefined
    ? undefined
    : decodeQuoteBooks(input['quoteBooks'], `${code}_QUOTE_BOOKS`, usdReferenceTokens);
  return {
    policies,
    ...(usdReferenceTokens ? { usdReferenceTokens } : {}),
    ...(referenceTokenId !== undefined ? { referenceTokenId } : {}),
    ...(quoteBooks ? { quoteBooks } : {}),
  };
};

export const createWorkerCreditorPolicyHooks = (
  ownerEntityId: string,
  timestamp: number,
  snapshot: WorkerCreditorPolicySnapshot,
): Pick<AccountConsensusContext, 'validateLocalCreditorRisk' | 'resolveMaxRebalanceFeeBps'> => {
  const view: CreditState = {
    entityId: ownerEntityId,
    timestamp,
    config: snapshot.usdReferenceTokens ? { jurisdiction: { usdReferenceTokens: snapshot.usdReferenceTokens } } : {},
    accountCreditPolicies: snapshot.policies,
    ...(snapshot.quoteBooks ? { observedQuoteBooks: snapshot.quoteBooks } : {}),
    ...(snapshot.referenceTokenId !== undefined ? { localReferenceTokenId: snapshot.referenceTokenId } : {}),
  };
  const owner = ownerEntityId.toLowerCase();
  return {
    validateLocalCreditorRisk: (before, after) => {
      const left = before.state.leftEntity.toLowerCase();
      const right = before.state.rightEntity.toLowerCase();
      const counterpartyId = owner === left
        ? right
        : owner === right
          ? left
          : before.proofHeader.toEntity.toLowerCase();
      return creditorRiskTransitionError(view, counterpartyId, before, after);
    },
    resolveMaxRebalanceFeeBps: counterpartyId =>
      resolveAccountMaxRebalanceFeeBps(view, counterpartyId),
  };
};
