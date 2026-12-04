import type { RuntimeReplica } from '../../../../runtime/types';
import {
  findReserveUpdatedEvidence,
  type ReserveUpdatedEvidence,
} from '../../../../jurisdiction/machine/events/event-evidence';
import { parsePositiveDecimalUnits } from '../../../../protocol/boundary/positive-decimal';
import { getPerfMs } from '../../../../support/time';

export type TokenCatalogEntry = {
  tokenId?: number | string | null;
  symbol?: string | null;
  decimals?: number | null;
};

/** Null for a caller amount that is not a positive decimal within the token precision. */
export const parseReserveFaucetAmount = (
  amount: string,
  tokenMeta: Pick<TokenCatalogEntry, 'tokenId' | 'decimals'>,
): bigint | null => {
  const decimals = tokenMeta.decimals;
  if (typeof decimals !== 'number' || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error(`FAUCET_TOKEN_DECIMALS_INVALID:${String(tokenMeta.tokenId)}:${String(tokenMeta.decimals)}`);
  }
  return parsePositiveDecimalUnits(amount, decimals);
};

export const waitForReserveUpdatedEvidence = async (
  env: RuntimeReplica,
  entityId: string,
  tokenId: number,
  expectedMin: bigint,
  timeoutMs = 5000,
  pollMs = 50,
): Promise<ReserveUpdatedEvidence | null> => {
  const started = getPerfMs();
  while (getPerfMs() - started < timeoutMs) {
    const event = findReserveUpdatedEvidence(env, entityId, tokenId, expectedMin);
    if (event) return event;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return findReserveUpdatedEvidence(env, entityId, tokenId, expectedMin);
};
