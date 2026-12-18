import { resolveHtlcTimingProfile } from '../../config/constants';
import { paymentTimeoutHoldReason } from '../../books/pay/lifecycle';
/**
 * Per-payment deadlines are not crontab hooks. Every HTLC lock already
 * carries its `timelock` in Account state and every secret-ack wait carries
 * `secretAckDeadlineAt` on its paybook entry, so the scheduler derives the
 * due set from EntityState at the wake timestamp instead of mutating the
 * committed hook map four times per payment. The derived items keep the
 * historical hook ids and ordering keys (`triggerAt`, then id) so a wake
 * drains them in exactly the order the hook map used to.
 */
import { demandSavingsRenewals } from '../../books/lend/renewals';
import type { EntityState } from '../types';
import type { ScheduledHookBase } from './types';
import { isSecretAckPendingPayment, type SecretAckPendingPayment } from '../../books/pay/views';

import { compareStableText } from '../../protocol/serialization';
import { canProcessAccountTxForDisputeStatus } from '../../account/consensus/dispute/policy';
import type { HtlcLock, AccountReplica, AccountTx, PullCommitment } from '../../types/account';
import { getCrossJurisdictionCommittedProofRatio } from '../../extensions/cross-j';
import { crossJSourceClaimAt } from '../../extensions/cross-j/deadlines';
import { normalizeEntityRef } from '../tx/account-key';

type DerivedHtlcTimeout = ScheduledHookBase<'htlc_timeout', {
  accountId: string;
  lockId: string;
}>;

export type DerivedSecretAckTimeout = ScheduledHookBase<'htlc_secret_ack_timeout', {
  hashlock: string;
  counterpartyEntityId: string;
}>;

/**
 * A loan whose term passed without full repayment. `dueAt` is committed Entity
 * state, so the settlement wake is derived exactly like an HTLC timelock.
 */
type DerivedLendingOverdue = ScheduledHookBase<'lending_overdue', {
  loanId: string;
}>;

/** A filled order is still open. The Hub's reveal pays only if it is on the source chain by the pull's deadline. */
type DerivedCrossJSourceClaim = ScheduledHookBase<'cross_j_source_claim', { accountId: string }>;

type DerivedLendingRenewal = ScheduledHookBase<'lending_renewal', { positionId: string }>;
export type DerivedDeadline = DerivedHtlcTimeout | DerivedSecretAckTimeout | DerivedLendingOverdue | DerivedLendingRenewal
  | DerivedCrossJSourceClaim;

export const compareDeadlines = (
  left: Readonly<{ triggerAt: number; id: string }>,
  right: Readonly<{ triggerAt: number; id: string }>,
): number => left.triggerAt - right.triggerAt || compareStableText(left.id, right.id);

/** A peer withholding ACK cannot consume the signed lock's enforcement reserve. */
const secretAckTriggerAt = (state: EntityState, account: AccountReplica, entry: SecretAckPendingPayment): number => {
  const lock = account.state.locks.get(entry.hashlock);
  if (!lock) return entry.secretAckDeadlineAt;
  const enforcementReserveMs = resolveHtlcTimingProfile(state.config.jurisdiction?.chainId).enforcementReserveMs;
  const enforcementAt = lock.timelock - BigInt(enforcementReserveMs);
  const ackAt = BigInt(entry.secretAckDeadlineAt);
  const startedAt = BigInt(entry.secretAckStartedAt);
  return Number(enforcementAt < startedAt ? startedAt : enforcementAt < ackAt ? enforcementAt : ackAt);
};

const pullSourceClaimAt = (state: EntityState, { crossJurisdiction: { leg, orderId }, deadline }: PullCommitment): number | null => {
  const route = leg === 'source' ? state.crossJurisdictionSwaps?.get(orderId) : undefined;
  if (!route || normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(state.entityId)) return null;
  if (getCrossJurisdictionCommittedProofRatio(route) <= 0) return null;
  return crossJSourceClaimAt(deadline);
};

const hasQueuedResolve = (account: AccountReplica, lockId: string): boolean => {
  const resolvesLock = (tx: AccountTx): boolean => tx.type === 'htlc_resolve' && tx.data.lockId === lockId;
  return account.mempool.some(resolvesLock) || Boolean(account.pendingFrame?.accountTxs.some(resolvesLock));
};

/**
 * A payment owed to us in a disputed Account counts only if its secret is on chain before its deadline. It leaves this
 * set once it waits in the draft or in flight, so nothing polls for a new one. An aborted batch does not count:
 * it may keep reverting, so the secret moves from there to the draft.
 */
export const awaitsOnChainReveal = (state: EntityState, account: AccountReplica, entry: SecretAckPendingPayment): boolean => {
  const lock = account.state.locks.get(entry.hashlock);
  if (!account.activeDispute?.observedOnChain || entry.revealedOnChain) return false;
  if (!lock || lock.timelock <= 0n || Math.floor(state.timestamp / 1000) > Number((lock.timelock - 1n) / 1000n)) return false;
  const { batch, sentBatch } = state.jBatchState ?? {};
  return ![batch, sentBatch?.batch].some(queued =>
    queued?.revealSecrets.some(reveal => reveal.secret.toLowerCase() === entry.secret.toLowerCase()));
};

/** When a known secret must act: its peer withholds the ACK, or the Account is in a dispute. */
const secretDueAt = (state: EntityState, entry: SecretAckPendingPayment): number | null => {
  const account = state.accounts.get(entry.inboundEntity);
  if (!account) return null;
  if (canProcessAccountTxForDisputeStatus(account.status) && !account.activeDispute) {
    return secretAckTriggerAt(state, account, entry);
  }
  return awaitsOnChainReveal(state, account, entry) ? entry.secretAckStartedAt : null;
};

const htlcTimeoutAt = (_state: EntityState, lock: HtlcLock): number | null => {
  const timelock = lock.timelock;
  if (timelock === undefined || timelock === null) return null;
  const value = Number(timelock);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  // HTLC expiry follows `timelock` only (matching `ClauseEvaluator.applyPayment`).
  // Waking earlier on fast-chain J-height would queue a timeout that Account rejects.
  return value;
};

/**
 * Every derived deadline of the Entity, optionally only those due by `now`.
 * Sorted by (`triggerAt`, id) — the same key the hook map drained by.
 *
 * A non-active Account (dispute preparing/disputed) has no Account tx
 * consumer: its `htlc_resolve` would be suppressed after the wake, so the
 * same past timelock would re-arm every Runtime frame for the whole dispute
 * window. Its locks contribute no deadline until on-chain finality owns them.
 */
export const collectDerivedDeadlines = (state: EntityState, now?: number): DerivedDeadline[] => {
  const due: DerivedDeadline[] = [];
  for (const [accountId, account] of state.accounts.entries()) {
    const active = canProcessAccountTxForDisputeStatus(account.status);
    if (active) {
      for (const lock of account.state.locks.values()) {
        if (hasQueuedResolve(account, lock.lockId) || paymentTimeoutHoldReason(state, accountId, lock.hashlock)) continue;
        const triggerAt = htlcTimeoutAt(state, lock);
        if (triggerAt === null || (now !== undefined && triggerAt > now)) continue;
        due.push({
          id: `htlc-timeout:${lock.lockId}`,
          triggerAt,
          type: 'htlc_timeout',
          data: { accountId, lockId: lock.lockId },
        });
      }
    }
    if (!active && account.status !== 'disputed') continue;
    for (const pull of account.state.pulls?.values() ?? []) {
      const triggerAt = pullSourceClaimAt(state, pull);
      if (triggerAt === null || (now !== undefined && triggerAt > now)) continue;
      due.push({ id: `cross-j-source-claim:${pull.pullId}`, triggerAt, type: 'cross_j_source_claim', data: { accountId } });
    }
  }
  for (const entry of state.paybook.entries.values()) {
    if (!isSecretAckPendingPayment(entry)) continue;
    const triggerAt = secretDueAt(state, entry);
    if (triggerAt === null || (now !== undefined && triggerAt > now)) continue;
    due.push({
      id: `htlc-secret-ack:${entry.hashlock}`,
      triggerAt,
      type: 'htlc_secret_ack_timeout',
      data: { hashlock: entry.hashlock, counterpartyEntityId: entry.inboundEntity },
    });
  }
  for (const loan of state.lending?.loans.values() ?? []) {
    if (loan.status !== 'active') continue;
    if (now !== undefined && loan.dueAt > now) continue;
    due.push({
      id: `lending-overdue:${loan.loanId}`,
      triggerAt: loan.dueAt,
      type: 'lending_overdue',
      data: { loanId: loan.loanId },
    });
  }
  for (const work of demandSavingsRenewals(state)) {
    if (now !== undefined && work.triggerAt > now) continue;
    if (work.tx.type !== 'lending_rate') throw new Error('LENDING_RENEWAL_TYPE');
    due.push({ id: 'lending-renewal:' + work.tx.data.positionId, triggerAt: work.triggerAt,
      type: 'lending_renewal', data: { positionId: work.tx.data.positionId } });
  }
  return due.sort(compareDeadlines);
};

/** Earliest derived deadline, or null when no payment is waiting on time. */
export const earliestDerivedDeadline = (state: EntityState): number | null => {
  let earliest = Infinity;
  for (const [accountId, account] of state.accounts.entries()) {
    const active = canProcessAccountTxForDisputeStatus(account.status);
    if (active) {
      for (const lock of account.state.locks.values()) {
        if (hasQueuedResolve(account, lock.lockId) || paymentTimeoutHoldReason(state, accountId, lock.hashlock)) continue;
        const triggerAt = htlcTimeoutAt(state, lock);
        if (triggerAt !== null && triggerAt < earliest) earliest = triggerAt;
      }
    }
    if (!active && account.status !== 'disputed') continue;
    for (const pull of account.state.pulls?.values() ?? []) {
      earliest = Math.min(earliest, pullSourceClaimAt(state, pull) ?? Infinity);
    }
  }
  for (const entry of state.paybook.entries.values()) {
    if (isSecretAckPendingPayment(entry)) earliest = Math.min(earliest, secretDueAt(state, entry) ?? Infinity);
  }
  for (const loan of state.lending?.loans.values() ?? []) {
    if (loan.status === 'active' && loan.dueAt < earliest) earliest = loan.dueAt;
  }
  for (const work of demandSavingsRenewals(state)) earliest = Math.min(earliest, work.triggerAt);
  return Number.isFinite(earliest) ? earliest : null;
};
