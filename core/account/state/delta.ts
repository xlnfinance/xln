import type { Delta } from '../../types/account';
import { LIMITS, TOKENS } from '../../config/constants';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';

export const ACCOUNT_DELTA_ERROR_CODES = {
  tokenInvalid: 'ACCOUNT_DELTA_TOKEN_INVALID',
  creditLimitInvalid: 'ACCOUNT_DELTA_CREDIT_LIMIT_INVALID',
  rowCountInvalid: 'ACCOUNT_DELTA_ROW_COUNT_INVALID',
  rowLimitExceeded: 'ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED',
} as const satisfies Record<string, string>;

export type AccountDeltaErrorCode =
  (typeof ACCOUNT_DELTA_ERROR_CODES)[keyof typeof ACCOUNT_DELTA_ERROR_CODES];

const formatSafe = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  return Object.prototype.toString.call(value);
};

export class AccountDeltaError extends Error {
  readonly code: AccountDeltaErrorCode;
  /** Present for `tokenInvalid`: the token id the transaction asked for. */
  readonly tokenId: number | undefined;

  constructor(code: AccountDeltaErrorCode, detail: string, tokenId?: number) {
    super(`${code}:${formatSafe(detail)}`);
    this.name = 'AccountDeltaError';
    this.code = code;
    this.tokenId = tokenId;
  }
}

type InitialCreditLimits = Readonly<{
  left?: bigint;
  right?: bigint;
}>;

const assertCreditLimit = (
  side: 'left' | 'right',
  raw: unknown,
  tokenId: number,
): bigint => {
  if (raw === undefined) return 0n;
  if (typeof raw !== 'bigint' || raw < 0n || raw > UINT256_MAX) {
    throw new AccountDeltaError(
      ACCOUNT_DELTA_ERROR_CODES.creditLimitInvalid,
      `${side}:${formatSafe(raw)}`,
      tokenId,
    );
  }
  return raw;
};

/**
 * The only constructor for a new token row in Account state.
 *
 * Every financial field is explicit in the resulting object. Callers may
 * provide committed credit policy, but absence always means zero credit—not a
 * product default inferred from UI, token metadata, or ambient Runtime state.
 */
export const createDefaultDelta = (
  tokenId: number,
  credit: InitialCreditLimits = {},
): Delta => {
  if (!Number.isSafeInteger(tokenId) || tokenId < 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
    throw new AccountDeltaError(
      ACCOUNT_DELTA_ERROR_CODES.tokenInvalid,
      formatSafe(tokenId),
      typeof tokenId === 'number' ? tokenId : undefined,
    );
  }
  if (typeof credit !== 'object' || credit === null || Array.isArray(credit)) {
    throw new AccountDeltaError(
      ACCOUNT_DELTA_ERROR_CODES.creditLimitInvalid,
      `credit:${formatSafe(credit)}`,
      tokenId,
    );
  }
  const leftCreditLimit = assertCreditLimit('left', credit.left, tokenId);
  const rightCreditLimit = assertCreditLimit('right', credit.right, tokenId);
  return {
    tokenId,
    collateral: 0n,
    ondelta: 0n,
    offdelta: 0n,
    leftCreditLimit,
    rightCreditLimit,
    leftAllowance: 0n,
    rightAllowance: 0n,
    leftHold: 0n,
    rightHold: 0n,
  };
};

/** Keep every live Account enforceable by Account.sol and bounded in memory. */
export const assertAccountDeltaCapacity = (
  rowCount: number,
  context: string,
): void => {
  if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
    throw new AccountDeltaError(
      ACCOUNT_DELTA_ERROR_CODES.rowCountInvalid,
      `${formatSafe(context)}:${formatSafe(rowCount)}`,
    );
  }
  if (rowCount > LIMITS.MAX_ACCOUNT_TOKEN_ROWS) {
    throw new AccountDeltaError(
      ACCOUNT_DELTA_ERROR_CODES.rowLimitExceeded,
      `${formatSafe(context)}:${rowCount}:${LIMITS.MAX_ACCOUNT_TOKEN_ROWS}`,
    );
  }
};
