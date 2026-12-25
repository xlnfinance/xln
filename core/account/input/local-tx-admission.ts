import { appendAccountMempoolTxs } from './mempool';
import { txFingerprint } from '../../protocol/state/tx-multiset';
import type { AccountTxBatch, AccountReplica, AccountTx } from '../../types/account';
import type {
  AccountAdmissionRejection,
  HandleAccountInputResult,
} from '../consensus/types';
import { accountInputApplied } from '../consensus/result';
import { assertAccountTxsAdmissible } from '../tx/admission-policy';
import { ACCOUNT_TX_REJECTION_CODES } from '../tx/apply-types';
import { canonicalAccountJClaimTx, planAccountJClaimLocalAdmission } from '../j-claims/pending';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import { crossJurisdictionLegPull } from '../../extensions/cross-j';

type LocalAdmissionPlan = {
  admitted: AccountTx[];
  rejections: AccountAdmissionRejection[];
};

/**
 * FX-3 (proofs/fixes.md, decision D4): enqueue-level j-claim admission.
 *
 * A claim enters the mempool in its one canonical spelling, so the proposer,
 * the signed frame and the peer all handle the same bytes. Exact duplicates —
 * committed or already queued — are skipped idempotently. A claim that
 * conflicts with committed or queued evidence is rejected for that row only,
 * as typed data on an applied input: an adversarial observation must never
 * halt the account. The claim handler repeats the check at proposal, covering
 * state that changed after admission.
 */
const crossPullLockConflict = (
  account: AccountReplica,
  queued: readonly AccountTx[],
  tx: Extract<AccountTx, { type: 'cross_pull_lock' }>,
): string | null => {
  const pull = crossJurisdictionLegPull(tx.data.route, tx.data.leg);
  if (!pull) return null;
  const pullId = pull.pullId.toLowerCase();
  if (account.state.pulls?.has(pull.pullId) || account.state.pulls?.has(pullId)) {
    return `Cross-j pull ${pullId} already exists`;
  }
  for (const existing of account.state.pulls?.values() ?? []) {
    if (existing.pullId.toLowerCase() === pullId) {
      return `Cross-j pull ${pullId} already exists`;
    }
    if (existing.fullHash === pull.fullHash || existing.partialRoot === pull.partialRoot) {
      return `Cross-j pull hash material collides with live pull ${existing.pullId}`;
    }
  }
  for (const candidate of queued) {
    if (candidate.type !== 'cross_pull_lock') continue;
    const other = crossJurisdictionLegPull(candidate.data.route, candidate.data.leg);
    if (!other) continue;
    if (other.pullId.toLowerCase() === pullId) {
      return `Cross-j pull ${pullId} conflicts with queued opening`;
    }
    if (other.fullHash === pull.fullHash || other.partialRoot === pull.partialRoot) {
      return `Cross-j pull hash material collides with queued pull ${other.pullId}`;
    }
  }
  return null;
};

export const planLocalAccountTxAdmission = (
  account: AccountReplica,
  txs: readonly AccountTx[],
): LocalAdmissionPlan => {
  const queued = [
    ...account.mempool,
    ...(account.pendingFrame?.accountTxs ?? []),
  ];
  const seenLifecycle = new Set(
    queued.filter(tx => tx.type !== 'direct_payment').map(txFingerprint),
  );
  const admitted: AccountTx[] = [];
  const rejections: AccountAdmissionRejection[] = [];
  for (const [index, submitted] of txs.entries()) {
    const tx = submitted.type === 'j_event_claim' ? canonicalAccountJClaimTx(submitted) : submitted;
    if (tx.type === 'direct_payment') {
      admitted.push(tx);
      continue;
    }
    const fingerprint = txFingerprint(tx);
    if (seenLifecycle.has(fingerprint)) continue;
    if (tx.type === 'j_event_claim') {
      const plan = planAccountJClaimLocalAdmission(
        account.state,
        [...queued, ...admitted],
        tx,
        isLeftEntity(account.proofHeader.fromEntity, account.proofHeader.toEntity),
      );
      if (plan.verdict === 'duplicate') continue;
      if (plan.verdict === 'conflict') {
        rejections.push({
          index,
          code: ACCOUNT_TX_REJECTION_CODES.validation,
          message: plan.message,
        });
        continue;
      }
    }
    if (tx.type === 'cross_pull_lock') {
      const conflict = crossPullLockConflict(account, [...queued, ...admitted], tx);
      if (conflict) {
        rejections.push({
          index,
          code: ACCOUNT_TX_REJECTION_CODES.validation,
          message: conflict,
        });
        continue;
      }
    }
    seenLifecycle.add(fingerprint);
    admitted.push(tx);
  }
  return { admitted, rejections };
};

/**
 * Apply the local-only branch of the canonical AccountInput boundary.
 *
 * Separately authorized payments retain multiplicity: identical payment bytes
 * still represent distinct money movement. Protocol lifecycle commands are
 * idempotent by exact payload across both queued and pending-frame work.
 */
export const applyAccountEnqueue = (
  account: AccountReplica,
  input: AccountTxBatch,
): HandleAccountInputResult => {
  // FX-1/FX-2 admission gate: an out-of-range policyVersion or an
  // out-of-profile kind is a loud typed error before any mempool write, so a
  // rejected batch admits nothing — the same whole-batch verdict as Rust
  // `AccountConsensus::admit_txs`.
  assertAccountTxsAdmissible(input.txs);
  const { admitted, rejections } = planLocalAccountTxAdmission(account, input.txs);
  appendAccountMempoolTxs(account, admitted, 'account:localInput');
  return accountInputApplied({
    events: [],
    admittedAccountTxCount: admitted.length,
    ...(rejections.length > 0 ? { admissionRejections: rejections } : {}),
  });
};
