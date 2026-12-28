import {
  FinancialDataCorruptionError,
  validateMapInstance,
  validateNumber,
  validateObject,
} from '../../protocol/boundary/validation-primitives';

/** The wallet rows of every owner. A row differs only by its own fields, which `validateRow` checks before the height. */
const validateOwnerRows = (
  value: unknown,
  context: string,
  keyName: 'token key' | 'key',
  validateRow: (row: Record<string, unknown>, item: string) => void,
): void => {
  for (const [owner, rawRows] of validateMapInstance(value, context)) {
    if (typeof owner !== 'string') {
      throw new FinancialDataCorruptionError(`${context} owner must be string`, { owner });
    }
    for (const [rowKey, rawRow] of validateMapInstance(rawRows, `${context}[${owner}]`)) {
      if (typeof rowKey !== 'string') {
        throw new FinancialDataCorruptionError(`${context} ${keyName} must be string`, { rowKey });
      }
      const item = `${context}[${owner}][${rowKey}]`;
      const row = validateObject(rawRow, item);
      validateRow(row, item);
      validateNumber(row['jHeight'], `${item}.jHeight`);
    }
  }
};

export const validateExternalWalletState = (
  value: unknown,
  context: string,
): void => {
  if (value === undefined) return;
  const wallet = validateObject(value, `${context}.externalWallet`);
  validateOwnerRows(wallet['balances'], `${context}.externalWallet.balances`, 'token key', (row, item) => {
    if (typeof row['tokenAddress'] !== 'string') {
      throw new FinancialDataCorruptionError(`${item}.tokenAddress must be string`);
    }
    if (typeof row['balance'] !== 'bigint') throw new FinancialDataCorruptionError(`${item}.balance must be bigint`);
  });
  validateOwnerRows(wallet['allowances'], `${context}.externalWallet.allowances`, 'key', (row, item) => {
    if (typeof row['tokenAddress'] !== 'string' || typeof row['spender'] !== 'string') {
      throw new FinancialDataCorruptionError(`${item} addresses must be strings`);
    }
    if (typeof row['allowance'] !== 'bigint') throw new FinancialDataCorruptionError(`${item}.allowance must be bigint`);
  });
};
