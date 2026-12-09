import type { AccountTx } from '../../../../types/account';
import type { AccountDraftState } from '../../../state/account-state-draft';
import type { RebalanceFeePolicySnapshot } from '../../../../types/finance/rebalance';
import { TOKENS } from '../../../../config/constants';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';
import {
  DEFAULT_TERM_NOTICE_SECONDS,
  announcedRebalancePolicy,
  validTermNoticeSeconds,
} from '../../../config/term-notice';

type RebalancePolicyTx = Extract<AccountTx, { type: 'rebalance_policy' }>;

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

const sameTerms = (
  current: RebalanceFeePolicySnapshot,
  next: RebalancePolicyTx['data'],
  noticePeriodSeconds: number,
): boolean =>
  current.baseFee === next.baseFee &&
  current.liquidityFeeBps === next.liquidityFeeBps &&
  current.noticePeriodSeconds === noticePeriodSeconds &&
  current.gasFee === next.gasFee;

export const handleRebalancePolicy = (
  account: AccountDraftState,
  tx: RebalancePolicyTx,
  byLeft: boolean,
  committedTimestamp: number,
): ApplyAccountTxResult => {
  if (typeof byLeft !== 'boolean') {
    return accountTxValidationRejected(
      `rebalance_policy: invalid byLeft ${formatSafe(byLeft)}`,
      [],
    );
  }
  const rawData = tx && typeof tx === 'object' ? (tx as { data?: unknown }).data : undefined;
  if (typeof rawData !== 'object' || rawData === null || Array.isArray(rawData)) {
    return accountTxValidationRejected('rebalance_policy: invalid tx data', []);
  }
  const data = rawData as RebalancePolicyTx['data'];
  const { tokenId, policyVersion, baseFee, liquidityFeeBps, gasFee } = data;
  const noticePeriodSeconds =
    data.noticePeriodSeconds === undefined
      ? DEFAULT_TERM_NOTICE_SECONDS
      : data.noticePeriodSeconds;
  if (!validTermNoticeSeconds(noticePeriodSeconds)) {
    return accountTxValidationRejected('rebalance_policy: invalid notice period', []);
  }
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
    return accountTxValidationRejected(
      `rebalance_policy: invalid tokenId ${formatSafe(tokenId)}`,
      [],
    );
  }
  if (!Number.isSafeInteger(policyVersion) || policyVersion <= 0) {
    return accountTxValidationRejected(
      `rebalance_policy: invalid policyVersion ${formatSafe(policyVersion)}`,
      [],
    );
  }
  if (typeof baseFee !== 'bigint' || typeof liquidityFeeBps !== 'bigint' || typeof gasFee !== 'bigint') {
    return accountTxValidationRejected(`rebalance_policy: invalid fee types for token ${tokenId}`, []);
  }
  if (!Number.isSafeInteger(committedTimestamp) || committedTimestamp <= 0) {
    return accountTxValidationRejected(
      `rebalance_policy: invalid committed timestamp ${formatSafe(committedTimestamp)}`,
      [],
    );
  }
  // The peer chooses both fees. Unbounded bigints committed here reached the
  // Account leaf encoder as ACCOUNT_STATE_LEAF_TOO_LARGE and halted the commit;
  // a fee is a token amount, so it shares the uint256 domain of every amount.
  if (
    baseFee < 0n ||
    baseFee > UINT256_MAX ||
    liquidityFeeBps < 0n ||
    liquidityFeeBps > 10_000n ||
    gasFee < 0n ||
    gasFee > UINT256_MAX
  ) {
    return accountTxValidationRejected(`rebalance_policy: invalid fee terms for token ${tokenId}`, []);
  }
  if (!account.deltas.has(tokenId)) {
    return accountTxValidationRejected(`rebalance_policy: no delta for token ${tokenId}`, []);
  }

  const side = byLeft ? 'left' : 'right';
  const current = account.rebalanceFeePolicies?.get(tokenId)?.[side];
  if (current && policyVersion < current.policyVersion) {
    return accountTxApplied([`rebalance_policy: stale v${policyVersion} ignored`]);
  }
  if (current && policyVersion === current.policyVersion) {
    if (!sameTerms(current, data, noticePeriodSeconds)) {
      return accountTxValidationRejected(
        `REBALANCE_POLICY_EQUIVOCATION: side=${side} token=[REDACTED] version=${policyVersion}`,
        [],
      );
    }
    return accountTxApplied([`rebalance_policy: exact v${policyVersion} retry`]);
  }

  // The signing side owns its version, not the clock: backdating v2 before
  // v1 could exhaust notice immediately and create unrestorable policy state.
  // Certified/exact retries above retain their original timestamp and bytes.
  if (current && committedTimestamp < current.updatedAt) {
    return accountTxValidationRejected(
      `REBALANCE_POLICY_TIMESTAMP_REGRESSION: side=${side} token=${tokenId} version=${policyVersion}`,
      [],
    );
  }
  const next = announcedRebalancePolicy(current, {
    policyVersion,
    baseFee,
    liquidityFeeBps,
    gasFee,
    updatedAt: committedTimestamp,
    noticePeriodSeconds,
  });
  if (!Number.isSafeInteger(next.effectiveAt))
    return accountTxValidationRejected('rebalance_policy: invalid effectiveAt', []);
  account.rebalanceFeePolicies.put(tokenId, {
    ...account.rebalanceFeePolicies.get(tokenId),
    [side]: next,
  });
  return accountTxApplied([`rebalance_policy: ${side} published v${policyVersion} token=${tokenId}`]);
};
