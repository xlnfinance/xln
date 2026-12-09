/**
 * N1/N2: adverse effectiveAt = announcement + activeNoticeMs + networkAllowanceMs; admit iff effectiveAt >= receiverTime + activeNoticeMs.
 * N3: Both sides execute the signed frame identically; receiver time gates
 * admission only and never changes committed terms, deadlines or state roots.
 */
import type { RebalanceFeePolicySnapshot, RebalanceFeeTerms } from '../../types/finance/rebalance';
import { ACCOUNT_NETWORK_ALLOWANCE_MS } from '../consensus/constants';

export const DEFAULT_TERM_NOTICE_SECONDS = 30 * 24 * 60 * 60;

export const validTermNoticeSeconds = (value: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && Number.isSafeInteger(value * 1000);

const assertValidTimestamp = (value: number, code: string): void => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(code);
  }
};

const assertValidRebalanceFeeTerms = (terms: RebalanceFeeTerms): void => {
  if (
    !terms ||
    typeof terms !== 'object' ||
    typeof terms.baseFee !== 'bigint' ||
    typeof terms.gasFee !== 'bigint' ||
    typeof terms.liquidityFeeBps !== 'number' ||
    !Number.isFinite(terms.liquidityFeeBps) ||
    terms.baseFee < 0n ||
    terms.gasFee < 0n ||
    terms.liquidityFeeBps < 0
  ) {
    throw new Error('TERM_NOTICE_TERMS_INVALID');
  }
};

/** Any increased component can hurt a customer, even if another fee falls. */
export const worseRebalanceTerms = (previous: RebalanceFeeTerms, next: RebalanceFeeTerms): boolean => {
  assertValidRebalanceFeeTerms(previous);
  assertValidRebalanceFeeTerms(next);
  return next.baseFee > previous.baseFee || next.gasFee > previous.gasFee || next.liquidityFeeBps > previous.liquidityFeeBps;
};

/** Accepted signed frame time selects terms identically on both sides and after recovery. */
export const effectiveRebalanceTerms = (policy: RebalanceFeePolicySnapshot, timestamp: number) => {
  assertValidTimestamp(timestamp, 'TERM_NOTICE_TIMESTAMP_INVALID');
  assertValidTimestamp(policy.effectiveAt, 'TERM_NOTICE_EFFECTIVE_AT_INVALID');
  return policy.previous && timestamp < policy.effectiveAt ? policy.previous : policy;
};

/** Shared by the transition and speculative receiver admission; never reads a local clock. */
export const announcedRebalancePolicy = (
  current: RebalanceFeePolicySnapshot | undefined,
  terms: RebalanceFeeTerms & { noticePeriodSeconds: number },
): RebalanceFeePolicySnapshot => {
  assertValidRebalanceFeeTerms(terms);
  assertValidTimestamp(terms.updatedAt, 'TERM_NOTICE_UPDATED_AT_INVALID');
  if (!validTermNoticeSeconds(terms.noticePeriodSeconds)) {
    throw new Error('TERM_NOTICE_PERIOD_INVALID');
  }
  const active = current && effectiveRebalanceTerms(current, terms.updatedAt);
  const worse = active && (worseRebalanceTerms(active, terms) || terms.noticePeriodSeconds < active.noticePeriodSeconds);
  return {
    ...terms,
    effectiveAt: terms.updatedAt + (worse ? active.noticePeriodSeconds * 1000 + ACCOUNT_NETWORK_ALLOWANCE_MS : 0),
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
