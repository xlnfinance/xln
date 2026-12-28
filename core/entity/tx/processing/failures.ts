import { haltRuntimeFailure, rejectFailure, type FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';

/** The message of a failure is its code and then its facts, so a caller writes the code once. */
const message = (code: string, facts: readonly unknown[]): string => [code, ...facts].map(String).join(':');

/** This input is refused alone. */
export const refuse = (code: string, ...facts: readonly unknown[]): FailureDispositionError =>
  rejectFailure(code, message(code, facts));

/** Committed state is broken, so this Runtime stops. */
export const halt = (code: string, ...facts: readonly unknown[]): FailureDispositionError =>
  haltRuntimeFailure(code, message(code, facts));
