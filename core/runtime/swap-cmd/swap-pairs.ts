import {
  buildDefaultEntitySwapPairs,
  compareEntitySwapPairs,
  getTokenIdsForJurisdiction,
  getSwapPairOrientation,
} from '../../account/utils';
import type { JurisdictionConfig } from '../../entity/types';

type RuntimeSwapTradingPairsState = {
  config?: {
    jurisdiction?: JurisdictionConfig;
  };
  swapTradingPairs?: Array<{ baseTokenId: number; quoteTokenId: number; pairId?: string }>;
};

function defaultSwapTradingPairsForState(state: RuntimeSwapTradingPairsState): Array<{ baseTokenId: number; quoteTokenId: number; pairId: string }> {
  const tokenIds = getTokenIdsForJurisdiction(state.config?.jurisdiction);
  return buildDefaultEntitySwapPairs(tokenIds.length > 0 ? tokenIds : undefined);
}

export function normalizeEntitySwapTradingPairs(
  state: RuntimeSwapTradingPairsState,
  registeredTokenIds?: readonly number[],
): void {
  const inputPairs = Array.isArray(state.swapTradingPairs) ? state.swapTradingPairs : [];
  const normalized: Array<{ baseTokenId: number; quoteTokenId: number; pairId: string }> = [];
  const defaultPairs = defaultSwapTradingPairsForState(state);
  const allowedKeys = new Set(defaultPairs.map((pair) => `${pair.baseTokenId}/${pair.quoteTokenId}`));
  const allowedTokenIds = new Set<number>([
    ...getTokenIdsForJurisdiction(state.config?.jurisdiction),
    ...(registeredTokenIds ?? []).filter((id) => Number.isSafeInteger(id) && id > 0),
  ]);
  const seen = new Set<string>();

  for (const pair of inputPairs) {
    const left = Number(pair?.baseTokenId);
    const right = Number(pair?.quoteTokenId);
    if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0 || left === right) continue;
    const oriented = getSwapPairOrientation(left, right);
    const key = `${oriented.baseTokenId}/${oriented.quoteTokenId}`;
    // Owner Ruling #2: allow explicit pairs for any token registered in the Jurisdiction Depository
    // (including auto-registered CONTROL/DIVIDEND company share tokens for instant IPO markets).
    const registeredPair = allowedTokenIds.has(oriented.baseTokenId) && allowedTokenIds.has(oriented.quoteTokenId);
    if (!allowedKeys.has(key) && !registeredPair) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      baseTokenId: oriented.baseTokenId,
      quoteTokenId: oriented.quoteTokenId,
      pairId: oriented.pairId,
    });
  }

  const basePairs = normalized.length > 0 ? [...normalized] : [...defaultPairs];
  for (const pair of defaultPairs) {
    const key = `${pair.baseTokenId}/${pair.quoteTokenId}`;
    if (basePairs.some((candidate) => `${candidate.baseTokenId}/${candidate.quoteTokenId}` === key)) continue;
    basePairs.push(pair);
  }

  state.swapTradingPairs = basePairs.sort(compareEntitySwapPairs);

}
