import {
  FinancialDataCorruptionError,
  validateMapInstance,
  validateNumber,
  validateObject,
} from '../../protocol/boundary/validation-primitives';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const getOwn = (obj: Record<string, unknown>, key: string): unknown =>
  hasOwn(obj, key) ? obj[key] : undefined;

const requireNonEmptyString = (value: unknown, message: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FinancialDataCorruptionError(message);
  }
  return value;
};

const requireUint256BigInt = (value: unknown, label: string): bigint => {
  if (typeof value !== 'bigint') {
    throw new FinancialDataCorruptionError(`${label} must be bigint`);
  }
  if (value < 0n || value > UINT256_MAX) {
    throw new FinancialDataCorruptionError(`${label} must be a valid uint256`);
  }
  return value;
};

const requireNonNegativeSafeInt = (value: unknown, label: string): number => {
  validateNumber(value, label);
  const num = value as number;
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new FinancialDataCorruptionError(`${label} must be a non-negative safe integer`);
  }
  return num;
};

const validateBalances = (value: unknown, context: string): void => {
  const balancesByOwner = validateMapInstance(value, context);
  for (const [owner, rawBalances] of balancesByOwner) {
    requireNonEmptyString(owner, `${context} owner must be non-empty string`);
    const balances = validateMapInstance(rawBalances, `${context}[${owner as string}]`);
    for (const [tokenKey, rawRecord] of balances) {
      requireNonEmptyString(tokenKey, `${context} token key must be non-empty string`);
      const item = `${context}[${owner as string}][${tokenKey as string}]`;
      const record = validateObject(rawRecord, item);
      requireNonEmptyString(getOwn(record, 'tokenAddress'), `${item}.tokenAddress must be non-empty string`);
      requireUint256BigInt(getOwn(record, 'balance'), `${item}.balance`);
      requireNonNegativeSafeInt(getOwn(record, 'jHeight'), `${item}.jHeight`);
    }
  }
};

const validateAllowances = (value: unknown, context: string): void => {
  const allowancesByOwner = validateMapInstance(value, context);
  for (const [owner, rawAllowances] of allowancesByOwner) {
    requireNonEmptyString(owner, `${context} owner must be non-empty string`);
    const allowances = validateMapInstance(rawAllowances, `${context}[${owner as string}]`);
    for (const [allowanceKey, rawRecord] of allowances) {
      requireNonEmptyString(allowanceKey, `${context} key must be non-empty string`);
      const item = `${context}[${owner as string}][${allowanceKey as string}]`;
      const record = validateObject(rawRecord, item);
      const tokenAddress = getOwn(record, 'tokenAddress');
      const spender = getOwn(record, 'spender');
      if (
        typeof tokenAddress !== 'string' ||
        tokenAddress.trim().length === 0 ||
        typeof spender !== 'string' ||
        spender.trim().length === 0
      ) {
        throw new FinancialDataCorruptionError(`${item} addresses must be non-empty strings`);
      }
      requireUint256BigInt(getOwn(record, 'allowance'), `${item}.allowance`);
      requireNonNegativeSafeInt(getOwn(record, 'jHeight'), `${item}.jHeight`);
    }
  }
};

export const validateExternalWalletState = (
  value: unknown,
  context: string,
): void => {
  if (value === undefined) return;
  const wallet = validateObject(value, `${context}.externalWallet`);
  validateBalances(getOwn(wallet, 'balances'), `${context}.externalWallet.balances`);
  validateAllowances(getOwn(wallet, 'allowances'), `${context}.externalWallet.allowances`);
};
