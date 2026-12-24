import type { CrossJurisdictionOpeningRefusal, CrossJurisdictionSwapStatus } from '../../types/cross-jurisdiction';
import { CROSS_J_OPENING_REFUSALS, CROSS_JURISDICTION_SWAP_STATUSES } from '../../types/hash-coverage/cross-j-nested';

const matchCatalog = <T extends string>(
  value: unknown,
  catalog: readonly T[],
  code: string,
): T => {
  for (const entry of catalog) {
    if (value === entry) return entry;
  }
  throw new Error(`${code}:${String(value)}`);
};

export const requireCrossJurisdictionSwapStatus = (
  value: unknown,
  code = 'CROSS_J_ROUTE_STATUS_INVALID',
): CrossJurisdictionSwapStatus => matchCatalog(value, CROSS_JURISDICTION_SWAP_STATUSES, code);

export const requireCrossJurisdictionOpeningRefusal = (
  value: unknown,
  code = 'CROSS_J_OPENING_REFUSAL_INVALID',
): CrossJurisdictionOpeningRefusal => matchCatalog(value, CROSS_J_OPENING_REFUSALS, code);
