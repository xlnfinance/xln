/**
 * N1/N2: adverse effectiveAt = announcement + activeNoticeMs + networkAllowanceMs; admit iff effectiveAt >= receiverTime + activeNoticeMs.
 * N3: Both sides execute the signed frame identically; receiver time gates
 * admission only and never changes committed terms, deadlines or state roots.
 */
import type { RebalanceFeePolicySnapshot, RebalanceFeeTerms } from '../../types/finance/rebalance';
import { ACCOUNT_NETWORK_ALLOWANCE_MS } from '../consensus/constants';

export const DEFAULT_TERM_NOTICE_SECONDS = 30 * 24 * 60 * 60;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const assertValidFeeTerms = (terms: unknown, context: string): RebalanceFeeTerms => {
  if (!isPlainObject(terms)) {
    throw new Error(`TERM_NOTICE_${context}_INVALID`);
  }
  for (const field of ['baseFee', 'gasFee', 'liquidityFeeBps'] as const) {
    if (!Object.hasOwn(terms, field) || typeof terms[field] !== 'bigint' || terms[field] < 0n) {
      throw new Error(`TERM_NOTICE_${context}_${field.toUpperCase()}_INVALID`);
    }
  }
  return terms as unknown as RebalanceFeeTerms;
};

const assertSafeNonNegativeTimestamp = (value: unknown, code: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(code);
  }
  return value;
};

export const validTermNoticeSeconds = (value: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && Number.isSafeInteger(value * 1000);

/** Any increased component can hurt a customer, even if another fee falls. */
export const worseRebalanceTerms = (previous: RebalanceFeeTerms, next: RebalanceFeeTerms): boolean => {
  const safePrev = assertValidFeeTerms(previous, 'PREVIOUS');
  const safeNext = assertValidFeeTerms(next, 'NEXT');
  return (
    safeNext.baseFee > safePrev.baseFee ||
    safeNext.gasFee > safePrev.gasFee ||
    safeNext.liquidityFeeBps > safePrev.liquidityFeeBps
  );
};

/** Accepted signed frame time selects terms identically on both sides and after recovery. */
export const effectiveRebalanceTerms = (policy: RebalanceFeePolicySnapshot, timestamp: number) => {
  if (!isPlainObject(policy)) {
    throw new Error('TERM_NOTICE_POLICY_INVALID');
  }
  const safeTimestamp = assertSafeNonNegativeTimestamp(timestamp, 'TERM_NOTICE_TIMESTAMP_INVALID');
  const effectiveAt = Object.hasOwn(policy, 'effectiveAt')
    ? assertSafeNonNegativeTimestamp(policy.effectiveAt, 'TERM_NOTICE_EFFECTIVE_AT_INVALID')
    : assertSafeNonNegativeTimestamp(undefined, 'TERM_NOTICE_EFFECTIVE_AT_INVALID');
  const previous = Object.hasOwn(policy, 'previous') ? policy.previous : undefined;
  return previous !== undefined && safeTimestamp < effectiveAt ? previous : policy;
};

/** Shared by the transition and speculative receiver admission; never reads a local clock. */
export const announcedRebalancePolicy = (
  current: RebalanceFeePolicySnapshot | undefined,
  terms: RebalanceFeeTerms & { noticePeriodSeconds: number },
): RebalanceFeePolicySnapshot => {
  assertValidFeeTerms(terms, 'TERMS');
  const updatedAt = Object.hasOwn(terms, 'updatedAt')
    ? assertSafeNonNegativeTimestamp(terms.updatedAt, 'TERM_NOTICE_UPDATED_AT_INVALID')
    : assertSafeNonNegativeTimestamp(undefined, 'TERM_NOTICE_UPDATED_AT_INVALID');
  if (!Object.hasOwn(terms, 'noticePeriodSeconds') || !validTermNoticeSeconds(terms.noticePeriodSeconds)) {
    throw new Error('TERM_NOTICE_PERIOD_INVALID');
  }
  const active = current === undefined ? undefined : effectiveRebalanceTerms(current, updatedAt);
  if (active !== undefined) {
    assertValidFeeTerms(active, 'ACTIVE');
    if (!Object.hasOwn(active, 'noticePeriodSeconds') || !validTermNoticeSeconds(active.noticePeriodSeconds)) {
      throw new Error('TERM_NOTICE_ACTIVE_PERIOD_INVALID');
    }
  }
  const worse =
    active !== undefined &&
    (worseRebalanceTerms(active, terms) || terms.noticePeriodSeconds < active.noticePeriodSeconds);
  const delayMs = worse ? active.noticePeriodSeconds * 1000 + ACCOUNT_NETWORK_ALLOWANCE_MS : 0;
  const effectiveAt = updatedAt + delayMs;
  if (!Number.isSafeInteger(effectiveAt)) {
    throw new Error('TERM_NOTICE_EFFECTIVE_AT_OVERFLOW');
  }
  return {
    ...terms,
    effectiveAt,
    ...(worse ? { previous: {
      policyVersion: active.policyVersion,
      baseFee: active.baseFee,
      liquidityFeeBps: active.liquidityFeeBps,
      gasFee: active.gasFee,
      updatedAt: active.updatedAt,
      noticePeriodSeconds: active.noticePeriodSeconds,
    } } : {}),
  };
};
