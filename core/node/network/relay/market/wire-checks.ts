import { requireString } from '../../../../protocol/boundary-validation';
import { compareStableText } from '../../../../protocol/serialization';
import { isJurisdictionStackRef } from '../../../../jurisdiction/machine/jurisdiction-stack';

export const isCanonicalJurisdictionRef = (value: unknown): value is string =>
  typeof value === 'string' && isJurisdictionStackRef(value) && value.toLowerCase() === value;

export const requireCanonicalJurisdictionRef = (value: unknown, code: string): string => {
  if (!isCanonicalJurisdictionRef(value)) throw new Error(code);
  return value;
};

export const requireNullableStateHash = (value: unknown, code: string): void => {
  if (value !== null && !/^0x[0-9a-f]{64}$/.test(requireString(value, code))) throw new Error(code);
};

/** Strictly increasing order also rules out duplicates. */
export const requireStrictlySorted = (list: readonly string[], code: string): void => {
  const sorted = list.every((entry, index) => {
    const previous = list[index - 1];
    return previous === undefined || compareStableText(previous, entry) < 0;
  });
  if (!sorted) throw new Error(code);
};

export const requireMember = <T extends string>(members: readonly T[], value: unknown, code: string): T => {
  const member = members.find(candidate => candidate === value);
  if (member === undefined) throw new Error(code);
  return member;
};
