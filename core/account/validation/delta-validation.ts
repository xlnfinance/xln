import type { Delta } from '../../types/account';
import { assertAccountDeltaCapacity } from '../state/delta';
import { TypeSafetyViolationError, validateObject } from '../../protocol/boundary/validation-primitives';
import { INT512_MAX, INT512_MIN, UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { TOKENS } from '../../config/constants';

const UNSIGNED = [0n, UINT256_MAX] as const;
const SIGNED = [INT512_MIN, INT512_MAX] as const;
const DELTA_RANGES = {
  collateral: UNSIGNED,
  ondelta: SIGNED,
  offdelta: SIGNED,
  leftCreditLimit: UNSIGNED,
  rightCreditLimit: UNSIGNED,
  leftAllowance: UNSIGNED,
  rightAllowance: UNSIGNED,
  leftHold: UNSIGNED,
  rightHold: UNSIGNED,
} as const satisfies Readonly<Record<Exclude<keyof Delta, 'tokenId'>, readonly [min: bigint, max: bigint]>>;

// No numeric-string coercion: every decoder hands over real bigints, and
// converting here rewrote the caller's (possibly committed) Delta in place.
const amountError = (value: unknown, [min, max]: readonly [bigint, bigint]): string | undefined => {
  if (value === null || value === undefined) return `cannot be null/undefined, got: ${value}`;
  if (typeof value !== 'bigint') return `must be BigInt, got: ${typeof value} (${String(value)})`;
  if (min === 0n && value < 0n) return `must be non-negative, got: ${value}`;
  if (min === 0n && value > max) return `exceeds maximum ${max}, got: ${value}`;
  return value < min || value > max ? `must fit int512, got: ${value}` : undefined;
};

/** Decode one complete financial Delta. Missing capacity fields are corruption. */
export const validateDelta = (delta: unknown, source = 'unknown'): Delta => {
  const value = validateObject(delta, `Delta from ${source}`);
  const errors: string[] = [];
  const tokenId = value['tokenId'];
  if (typeof tokenId !== 'number' || !Number.isInteger(tokenId) || tokenId < 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
    errors.push(`tokenId must be integer in [0, ${TOKENS.MAX_TOKEN_ID}], got: ${String(tokenId)}`);
  }
  for (const [field, range] of Object.entries(DELTA_RANGES)) {
    const error = amountError(value[field], range);
    if (error) errors.push(`${field} ${error}`);
  }
  if (errors.length > 0) {
    throw new Error(`Delta validation failed from ${source}:\n${errors.join('\n')}`);
  }
  return {
    tokenId: value['tokenId'] as number,
    collateral: value['collateral'] as bigint,
    ondelta: value['ondelta'] as bigint,
    offdelta: value['offdelta'] as bigint,
    leftCreditLimit: value['leftCreditLimit'] as bigint,
    rightCreditLimit: value['rightCreditLimit'] as bigint,
    leftAllowance: value['leftAllowance'] as bigint,
    rightAllowance: value['rightAllowance'] as bigint,
    leftHold: value['leftHold'] as bigint,
    rightHold: value['rightHold'] as bigint,
  };
};

/** Decode the complete token-indexed Delta map; partial success is forbidden. */
export const validateAccountDeltas = (deltas: unknown, source = 'unknown'): Map<number, Delta> => {
  if (deltas === null || deltas === undefined) {
    throw new TypeSafetyViolationError(`ACCOUNT_DELTAS_MISSING: ${source} must provide account deltas`, deltas);
  }
  const result = new Map<number, Delta>();
  if (deltas instanceof Map) {
    assertAccountDeltaCapacity(deltas.size, source);
    for (const [tokenId, delta] of deltas.entries()) {
      if (!Number.isSafeInteger(tokenId) || tokenId < 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
        throw new TypeSafetyViolationError(
          `ACCOUNT_DELTAS_INVALID_TOKEN_ID: ${source}.Map key must be in [0, ${TOKENS.MAX_TOKEN_ID}]`,
          tokenId,
        );
      }
      result.set(tokenId, validateDelta(delta, `${source}.Map[${tokenId}]`));
    }
    return result;
  }
  const entries = validateObject(deltas, `AccountDeltas from ${source}`);
  assertAccountDeltaCapacity(Object.keys(entries).length, source);
  for (const [tokenIdText, delta] of Object.entries(entries)) {
    if (!/^(0|[1-9]\d*)$/.test(tokenIdText)) {
      throw new TypeSafetyViolationError(
        `ACCOUNT_DELTAS_INVALID_TOKEN_ID: ${source}.Object key must be a canonical non-negative integer`,
        tokenIdText,
      );
    }
    const tokenId = Number(tokenIdText);
    if (!Number.isSafeInteger(tokenId) || tokenId > TOKENS.MAX_TOKEN_ID) {
      throw new TypeSafetyViolationError(
        `ACCOUNT_DELTAS_INVALID_TOKEN_ID: ${source}.Object key must be in [0, ${TOKENS.MAX_TOKEN_ID}]`,
        tokenIdText,
      );
    }
    result.set(tokenId, validateDelta(delta, `${source}.Object[${tokenId}]`));
  }
  return result;
};
