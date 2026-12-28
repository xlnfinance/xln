import { FinancialDataCorruptionError, validateNumber } from '../protocol/boundary/validation-primitives';

/** A stored counter: a finite number first, then a safe integer of at least `minimum`, else `problem`. */
export const validateCounter = (value: unknown, field: string, minimum: number, problem: string): number => {
  const counter = validateNumber(value, field);
  if (!Number.isSafeInteger(counter) || counter < minimum) throw new FinancialDataCorruptionError(problem);
  return counter;
};
