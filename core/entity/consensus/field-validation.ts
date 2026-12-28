import { FinancialDataCorruptionError, validateNumber, validateString } from '../../protocol/boundary/validation-primitives';

export const validateNonNegativeInteger = (value: unknown, context: string): number => {
  const number = validateNumber(value, context);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new FinancialDataCorruptionError(`${context} must be a non-negative safe integer`);
  }
  return number;
};

export const validateStringFields = (
  value: Readonly<Record<string, unknown>>,
  fields: readonly string[],
  context: string,
): void => {
  for (const field of fields) validateString(value[field], `${context}.${field}`);
};
