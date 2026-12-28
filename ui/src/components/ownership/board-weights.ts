import type { BoardDirectorDraft } from '../../runtime/financial/boardroom-view';

/** For the preview while typing. The signed board still goes through parseBoardDraft. */
export function positiveWeight(raw: string): bigint {
  try {
    const value = BigInt(raw.trim() || '0');
    return value > 0n ? value : 0n;
  } catch {
    return 0n;
  }
}

export function boardWeights(directors: readonly BoardDirectorDraft[]) {
  const weights = directors.map(seat => positiveWeight(seat.weight));
  return { weights, total: weights.reduce((sum, weight) => sum + weight, 0n) };
}
