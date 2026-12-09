import {
  FinancialDataCorruptionError,
  validateMapInstance,
  validateNumber,
  validateObject,
} from '../../protocol/boundary/validation-primitives';

const requireNonEmptyString = (value: unknown, message: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FinancialDataCorruptionError(message);
  }
  return value;
};

const requireNonNegativeSafeInt = (value: unknown, context: string): number => {
  const n = validateNumber(value, context);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new FinancialDataCorruptionError(`${context} must be a non-negative safe integer`);
  }
  return n;
};

const validateBalances = (value: unknown, context: string): void => {
  const balancesByOwner = validateMapInstance(value, context);
  for (const [owner, rawBalances] of balancesByOwner) {
    if (typeof owner !== 'string' || owner.trim().length === 0) {
      throw new FinancialDataCorruptionError(`${context} owner must be non-empty string`, {
        owner,
      });
    }
    const balances = validateMapInstance(rawBalances, `${context}[${owner}]`);
    for (const [tokenKey, rawRecord] of balances) {
      if (typeof tokenKey !== 'string' || tokenKey.trim().length === 0) {
        throw new FinancialDataCorruptionError(
          `${context} token key must be non-empty string`,
          { tokenKey },
        );
      }
      const item = `${context}[${owner}][${tokenKey}]`;
      const record = validateObject(rawRecord, item);
      requireNonEmptyString(record['tokenAddress'], `${item}.tokenAddress must be non-empty string`);
      if (typeof record['balance'] !== 'bigint' || record['balance'] < 0n) {
        throw new FinancialDataCorruptionError(`${item}.balance must be non-negative bigint`);
      }
      requireNonNegativeSafeInt(record['jHeight'], `${item}.jHeight`);
    }
  }
};

const validateAllowances = (value: unknown, context: string): void => {
  const allowancesByOwner = validateMapInstance(value, context);
  for (const [owner, rawAllowances] of allowancesByOwner) {
    if (typeof owner !== 'string' || owner.trim().length === 0) {
      throw new FinancialDataCorruptionError(`${context} owner must be non-empty string`, {
        owner,
      });
    }
    const allowances = validateMapInstance(rawAllowances, `${context}[${owner}]`);
    for (const [allowanceKey, rawRecord] of allowances) {
      if (typeof allowanceKey !== 'string' || allowanceKey.trim().length === 0) {
        throw new FinancialDataCorruptionError(
          `${context} key must be non-empty string`,
          { allowanceKey },
        );
      }
      const item = `${context}[${owner}][${allowanceKey}]`;
      const record = validateObject(rawRecord, item);
      requireNonEmptyString(record['tokenAddress'], `${item} addresses must be non-empty strings`);
      requireNonEmptyString(record['spender'], `${item} addresses must be non-empty strings`);
      if (typeof record['allowance'] !== 'bigint' || record['allowance'] < 0n) {
        throw new FinancialDataCorruptionError(`${item}.allowance must be non-negative bigint`);
      }
      requireNonNegativeSafeInt(record['jHeight'], `${item}.jHeight`);
    }
  }
};

export const validateExternalWalletState = (
  value: unknown,
  context: string,
): void => {
  if (value === undefined) return;
  const wallet = validateObject(value, `${context}.externalWallet`);
  validateBalances(wallet['balances'], `${context}.externalWallet.balances`);
  validateAllowances(wallet['allowances'], `${context}.externalWallet.allowances`);
};
