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
import { canProcessAccountTxForDisputeStatus, isFrozenForDispute } from '../../account/consensus/dispute/policy';
import { accountMempoolHeadroom, uncommittedAccountTxs } from '../../account/input/mempool';
import type { HtlcLock, AccountReplica } from '../../types/account';
import { isSecretRevealUnderway } from '../../jurisdiction/machine/batch';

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

type DerivedLendingRenewal = ScheduledHookBase<'lending_renewal', { positionId: string }>;
export type DerivedDeadline = DerivedHtlcTimeout | DerivedSecretAckTimeout | DerivedLendingOverdue | DerivedLendingRenewal;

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

// Only inspect queued transactions and downstream obligations for a lock that
// can be due now or improve the earliest known wake. A full Account takes no timeout: its lock is due again once a
// slot is free, and until then it must not wake the Entity for nothing.
const isHtlcTimeoutHeld = (state: EntityState, accountId: string, account: AccountReplica, lock: HtlcLock): boolean =>
  accountMempoolHeadroom(account) <= 0
    || uncommittedAccountTxs(account).some(tx => tx.type === 'htlc_resolve' && tx.data.lockId === lock.lockId)
    || Boolean(paymentTimeoutHoldReason(state, accountId, lock.hashlock));

/**
 * A payment owed to us in an Account frozen for a dispute counts only if its secret is on chain before its deadline.
 * The start need not be observed or even sent: the registry keeps the reveal for it. The payment leaves this set once
 * its reveal is underway, so nothing polls for a new one.
 */
export const awaitsOnChainReveal = (state: EntityState, account: AccountReplica, entry: SecretAckPendingPayment): boolean => {
  const lock = account.state.locks.get(entry.hashlock);
  if (!lock || entry.revealedOnChain || lock.timelock <= 0n || Math.floor(state.timestamp / 1000) > Number((lock.timelock - 1n) / 1000n)) return false;
  return !isSecretRevealUnderway(state.jBatchState, entry.secret);
};

/** When a known secret must act: its peer withholds the ACK, or the Account is frozen for a dispute. */
const secretDueAt = (state: EntityState, entry: SecretAckPendingPayment): number | null => {
  const account = state.accounts.get(entry.inboundEntity);
  if (!account) return null;
  if (!isFrozenForDispute(account)) return secretAckTriggerAt(state, account, entry);
  // A frozen account must reveal immediately even if an earlier stale-Hanko deferral pushed startedAt forward.
  return awaitsOnChainReveal(state, account, entry) ? Math.min(entry.secretAckStartedAt, state.timestamp) : null;
};

const htlcTimeoutAt = (lock: HtlcLock): number | null => {
  const timelock = lock.timelock;
  if (timelock === undefined || timelock === null) return null;
  const value = Number(timelock);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  // HTLC expiry follows `timelock` only (matching `ClauseEvaluator.applyPayment`).
  // Waking earlier on fast-chain J-height would queue a timeout that Account rejects.
  return value;
};

/**
 * Walk the derived deadlines whose time `isWanted` accepts. The time is asked first, because finding out whether an
 * HTLC timeout is held reads the queue of its Account.
 *
 * A non-active Account (dispute preparing/disputed) has no Account tx
 * consumer: its `htlc_resolve` would be suppressed after the wake, so the
 * same past timelock would re-arm every Runtime frame for the whole dispute
 * window. Its locks contribute no deadline until on-chain finality owns them.
 */
const visitDerivedDeadlines = (
  state: EntityState,
  isWanted: (triggerAt: number) => boolean,
  visit: (deadline: DerivedDeadline) => void,
): void => {
  for (const [accountId, account] of state.accounts.entries()) {
    if (!canProcessAccountTxForDisputeStatus(account.status)) continue;
    for (const lock of account.state.locks.values()) {
      const triggerAt = htlcTimeoutAt(lock);
      if (triggerAt === null || !isWanted(triggerAt) || isHtlcTimeoutHeld(state, accountId, account, lock)) continue;
      visit({
        id: `htlc-timeout:${lock.lockId}`,
        triggerAt,
        type: 'htlc_timeout',
        data: { accountId, lockId: lock.lockId },
      });
    }
  }
  for (const entry of state.paybook.entries.values()) {
    if (!isSecretAckPendingPayment(entry)) continue;
    const triggerAt = secretDueAt(state, entry);
    if (triggerAt === null || !isWanted(triggerAt)) continue;
    visit({
      id: `htlc-secret-ack:${entry.hashlock}`,
      triggerAt,
      type: 'htlc_secret_ack_timeout',
      data: { hashlock: entry.hashlock, counterpartyEntityId: entry.inboundEntity },
    });
  }
  for (const { status, dueAt: triggerAt, loanId } of state.lending?.loans.values() ?? []) {
    if (status !== 'active' || !isWanted(triggerAt)) continue;
    visit({ id: `lending-overdue:${loanId}`, triggerAt, type: 'lending_overdue', data: { loanId } });
  }
  for (const { triggerAt, tx } of demandSavingsRenewals(state)) {
    if (!isWanted(triggerAt)) continue;
    if (tx.type !== 'lending_rate') throw new Error('LENDING_RENEWAL_TYPE');
    const { positionId } = tx.data;
    visit({ id: `lending-renewal:${positionId}`, triggerAt, type: 'lending_renewal', data: { positionId } });
  }
};

/**
 * Every derived deadline of the Entity, optionally only those due by `now`.
 * Sorted by (`triggerAt`, id) — the same key the hook map drained by.
 */
export const collectDerivedDeadlines = (state: EntityState, now = Infinity): DerivedDeadline[] => {
  const due: DerivedDeadline[] = [];
  visitDerivedDeadlines(state, triggerAt => triggerAt <= now, deadline => due.push(deadline));
  return due.sort(compareDeadlines);
};

/** Earliest derived deadline, or null when no payment is waiting on time. */
export const earliestDerivedDeadline = (state: EntityState): number | null => {
  let earliest = Infinity;
  visitDerivedDeadlines(state, triggerAt => triggerAt < earliest, ({ triggerAt }) => { earliest = triggerAt; });
  return Number.isFinite(earliest) ? earliest : null;
};
