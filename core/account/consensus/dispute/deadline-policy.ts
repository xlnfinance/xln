import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import type { AccountFrame, AccountState, AccountTx, HtlcLock } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { isHtlcDeadlineExpired, isHtlcTimelockExpired } from '../../htlc-deadline';
import { resolveHtlcTimingProfile } from '../../../config/constants';
import { ACCOUNT_NETWORK_ALLOWANCE_MS } from '../constants';
import { isCrossJOpeningLate } from '../../../extensions/cross-j/deadlines';
import { announcedRebalancePolicy, DEFAULT_TERM_NOTICE_SECONDS, validTermNoticeSeconds } from '../../config/term-notice';
import type { RebalanceFeePolicySnapshot } from '../../../types/finance/rebalance';


export type AccountInputSecurityContext = {
  entityTimestamp: number;
  finalizedJHeight: number;
  owningEntityIsHub: boolean;
  chainId?: number | undefined;
  /** Why our own Entity never accepts this proposal. It is answered like a late frame. */
  refusalReason?: string;
  /** Exact counterparty authority from the consuming Entity's finalized registry. */
  counterpartyCertifiedBoard?: {
    boardHash: string;
    boardEpoch: number;
  };
  /** Parent-provided Hanko authority; Account never reads Runtime/Entity state. */
  verifyHanko(
    hanko: HankoString,
    hash: string,
    expectedEntityId: string,
    authority?: { registeredBoardHash?: string; allowPreviousBoard?: boolean },
  ): Promise<{ valid: boolean; entityId: string | null; usedPreviousBoard?: boolean }>;
};

export type IncomingDeadlineViolation = {
  reason: string;
  /**
   * `stale` can only get worse: our clock grows and the committed state does not change. A proposal that our own
   * Entity refuses counts as stale too: only our proof above it lets the peer take its frame back.
   */
  disposition: 'reject' | 'stale' | 'dispute';
  evidenceSecrets: Array<{ hashlock: string; secret: string }>;
};

export function isHtlcSecretEnforcementWindowClosed(
  lock: Pick<HtlcLock, 'timelock' | 'revealBeforeHeight'>,
  securityContext: AccountInputSecurityContext,
): boolean {
  // Match `ClauseEvaluator.applyPayment`: on-chain reveal enforcement depends
  // strictly on the unix timestamp deadline, not J-block height.
  const { enforcementReserveMs } = resolveHtlcTimingProfile(securityContext.chainId);
  return isHtlcTimelockExpired(
    securityContext.entityTimestamp + enforcementReserveMs,
    lock.timelock,
  );
}

const rejectedDeadline = (
  reason: string,
  disposition: 'reject' | 'stale' = 'reject',
): IncomingDeadlineViolation => ({ reason, disposition, evidenceSecrets: [] });

const frameClockExpired = (lock: Pick<HtlcLock, 'timelock' | 'revealBeforeHeight'>, frame: AccountFrame): boolean =>
  isHtlcDeadlineExpired(lock, { timestamp: frame.timestamp, jHeight: frame.jHeight });

const validHtlcSecret = (lock: HtlcLock, secret: string | undefined): boolean => {
  if (!secret) return false;
  try {
    return hashHtlcSecret(secret) === lock.hashlock;
  } catch {
    return false;
  }
};

type AccountFrameTx = AccountFrame['accountTxs'][number];
type DeadlineScan = {
  locks: Map<string, Readonly<HtlcLock>>;
  policies: Map<number, RebalanceFeePolicySnapshot>;
  proposerIsLeft: boolean;
  frame: AccountFrame;
  context: AccountInputSecurityContext;
};

const inspectPolicyNotice = (
  scan: DeadlineScan,
  account: AccountState,
  tx: AccountFrameTx,
): IncomingDeadlineViolation | undefined => {
  if (tx.type !== 'rebalance_policy') return undefined;
  const side = scan.proposerIsLeft ? 'left' : 'right';
  const current = scan.policies.get(tx.data.tokenId) ?? account.rebalanceFeePolicies?.get(tx.data.tokenId)?.[side];
  if (current && (tx.data.policyVersion <= current.policyVersion || scan.frame.timestamp < current.updatedAt)) return undefined;
  const noticePeriodSeconds = tx.data.noticePeriodSeconds ?? DEFAULT_TERM_NOTICE_SECONDS;
  if (!validTermNoticeSeconds(noticePeriodSeconds)) return undefined; // The transition issues the typed rejection.
  const next = announcedRebalancePolicy(current, {
    policyVersion: tx.data.policyVersion,
    baseFee: tx.data.baseFee,
    liquidityFeeBps: tx.data.liquidityFeeBps,
    gasFee: tx.data.gasFee,
    updatedAt: scan.frame.timestamp,
    noticePeriodSeconds,
  });
  if (!Number.isSafeInteger(next.effectiveAt)) return undefined; // Rejected by the transition, as in Rust.
  // A peer's signed clock cannot spend the receiver's notice on an idle
  // account. Active terms come from ordered frame execution, including a
  // prior announcement in this frame; no speculative state is published.
  if (next.previous && next.effectiveAt
    < scan.context.entityTimestamp + next.previous.noticePeriodSeconds * 1000) {
    return rejectedDeadline(
      `REBALANCE_POLICY_NOTICE_TOO_SHORT: token=${tx.data.tokenId} version=${tx.data.policyVersion}`,
      'stale',
    );
  }
  scan.policies.set(tx.data.tokenId, next);
  return undefined;
};

const inspectHtlcDeadline = (
  scan: DeadlineScan,
  tx: AccountFrameTx,
): IncomingDeadlineViolation | undefined => {
  const { enforcementReserveMs } = resolveHtlcTimingProfile(scan.context.chainId);
  if (tx.type === 'htlc_lock') {
    if (scan.locks.has(tx.data.lockId)) return undefined;
    // Only the payer's signed frame clock may refuse a lock. Counterexample:
    // the payer signs F at H+1, the peer returns 20s later and refuses F by its
    // own clock. No ACK exists, the payer cannot withdraw F, and both
    // directions freeze. A lock costs its beneficiary nothing, so one that is
    // late here commits and is cancelled unrevealed with `deadline_unsafe`.
    if (isHtlcTimelockExpired(scan.frame.timestamp, tx.data.timelock)
      || tx.data.revealBeforeHeight <= scan.frame.jHeight) {
      return rejectedDeadline(
        `HTLC_LOCK_FRAME_CLOCK_EXPIRED: lock=${tx.data.lockId} `
        + `frameTimestamp=${scan.frame.timestamp} frameJHeight=${scan.frame.jHeight}`,
      );
    }
    scan.locks.set(tx.data.lockId, {
      lockId: tx.data.lockId,
      hashlock: tx.data.hashlock,
      timelock: tx.data.timelock,
      revealBeforeHeight: tx.data.revealBeforeHeight,
      amount: tx.data.amount,
      tokenId: tx.data.tokenId,
      senderIsLeft: scan.proposerIsLeft,
      createdHeight: scan.frame.height,
      createdTimestamp: scan.frame.timestamp,
      // This speculative scan needs only deadline/authority fields. The real
      // transition validates and hashes the encrypted envelope into
      // `envelopeHash`; copying raw ciphertext into a synthetic HtlcLock would
      // invent a non-canonical durable-state field.
    });
    return undefined;
  }
  if (tx.type !== 'htlc_resolve') return undefined;

  const lock = scan.locks.get(tx.data.lockId);
  if (!lock) return undefined;
  if (tx.data.outcome === 'secret') {
    const rawSecret = tx.data.secret;
    const verifiedSecret = validHtlcSecret(lock, rawSecret);
    if (verifiedSecret && isHtlcSecretEnforcementWindowClosed(lock, scan.context)) {
      // Only the beneficiary's late reveal threatens us: we owe that lock and
      // must enforce it on chain. The payer of a lock can only give its own
      // money away, so refusing costs nobody. Counterexample: the payer signs
      // [htlc_lock, htlc_resolve(secret)]; a dispute would need evidence for a
      // lock that the last signed state does not hold.
      if (scan.proposerIsLeft === lock.senderIsLeft) {
        return rejectedDeadline(`HTLC_SECRET_REVEALED_BY_PAYER: lock=${tx.data.lockId}`);
      }
      return {
        reason: `HTLC_SECRET_ENFORCEMENT_WINDOW_TOO_SHORT: lock=${tx.data.lockId} reserve=${enforcementReserveMs}ms localTimestamp=${scan.context.entityTimestamp}`,
        disposition: 'dispute',
        evidenceSecrets: rawSecret ? [{ hashlock: lock.hashlock, secret: rawSecret }] : [],
      };
    }
    if (verifiedSecret && frameClockExpired(lock, scan.frame)) {
      return rejectedDeadline(
        `HTLC_SECRET_FRAME_CLOCK_EXPIRED: lock=${tx.data.lockId} `
        + `frameTimestamp=${scan.frame.timestamp} frameJHeight=${scan.frame.jHeight}`,
      );
    }
    if (verifiedSecret) scan.locks.delete(tx.data.lockId);
    return undefined;
  }

  const proposerIsPayer = scan.proposerIsLeft === lock.senderIsLeft;
  const requiresExpiry = proposerIsPayer || tx.data.reason === 'timeout';
  const locallyExpired = isHtlcDeadlineExpired(lock, {
    timestamp: scan.context.entityTimestamp,
    jHeight: scan.context.finalizedJHeight,
  });
  if (requiresExpiry && !locallyExpired) {
    const reason = proposerIsPayer ? 'HTLC_PAYER_CANCEL_BEFORE_LOCAL_EXPIRY' : 'HTLC_TIMEOUT_BEFORE_LOCAL_EXPIRY';
    return rejectedDeadline(
      `${reason}: lock=${tx.data.lockId} localTimestamp=${scan.context.entityTimestamp} localJHeight=${scan.context.finalizedJHeight}`,
    );
  }
  if (requiresExpiry && !frameClockExpired(lock, scan.frame)) {
    return rejectedDeadline(
      `HTLC_TIMEOUT_FRAME_CLOCK_NOT_EXPIRED: lock=${tx.data.lockId} `
      + `frameTimestamp=${scan.frame.timestamp} frameJHeight=${scan.frame.jHeight}`,
    );
  }
  scan.locks.delete(tx.data.lockId);
  return undefined;
};

/**
 * Peer frame time/J-height is consensus data, not a trusted local clock.
 * This pure admission guard prevents stale/future frames from creating an
 * unenforceable obligation or exercising a payer timeout prematurely.
 */
const isClockPricedAccountTx = (tx: AccountTx): boolean =>
  tx.type === 'request_collateral'
  || tx.type === 'lending_rate'
  || tx.type === 'lending_fund'
  || tx.type === 'lending_borrow_request'
  || tx.type === 'lending_disburse'
  || tx.type === 'lending_repay'
  || tx.type === 'lending_close_request'
  || tx.type === 'lending_close_payout';

/**
 * A receiver clock can refuse these for good, and the proposer then withdraws
 * the whole frame. They never share one with other work. Counterexample:
 * [settle_transition(hanko), request_collateral] is withdrawn, but the peer
 * keeps the settlement Hanko and the next frame signs a second one.
 */
export const isClockRefusableAccountTx = (tx: AccountTx): boolean =>
  isClockPricedAccountTx(tx) || tx.type === 'rebalance_policy';

/**
 * Pure risk-increasing proposals a peer may refuse under its local USD credit
 * policy without starting a dispute. Eviction removes `direct_payment` (via
 * `failedDirectPayments`), `htlc_lock` (via `failedHtlcLocks`),
 * `swap_offer` (zero pre-commit Entity book state), and `settle_transition`
 * `upsert` (`selectSettlementContinuation` discards any pending continuation
 * once `hasPendingSettlementTransition` clears).
 */
export const isCreditRefusableAccountTx = (tx: AccountTx): boolean =>
  tx.type === 'direct_payment'
  || tx.type === 'htlc_lock'
  || tx.type === 'swap_offer'
  || (tx.type === 'settle_transition' && tx.data.kind === 'upsert');

/**
 * An opening that nobody may sign any more. The receiver judges it by its own clock, because the Hub chooses the frame
 * clock. Both halves of a pair name one creation time, so a user that refuses one half refuses the other too.
 */
export const isLateOpeningAccountTx = (tx: AccountTx, now: number): boolean =>
  tx.type === 'cross_pull_lock' && isCrossJOpeningLate(tx.data.route, now);

/**
 * Clock-priced risk-increasing proposals that follow the clock-refusable path
 * (one rollback for possible clock skew, then eviction on the second refusal).
 */
export const isClockCreditRefusableAccountTx = (tx: AccountTx): boolean =>
  tx.type === 'request_collateral' || tx.type === 'lending_fund';

/**
 * Cross-jurisdiction proposals whose pre-commit Entity book state cannot be
 * evicted from a peer's frame via the refusal proof path. They are still gated
 * by local creditor risk policy on receive. An isolated target can attest
 * its unchanged state without evicting either signed opening.
 */
export const isNonEvictableCrossJCreditAccountTx = (tx: AccountTx): boolean =>
  tx.type === 'cross_pull_lock';

/** Only the target hub's isolated pull can wait behind a repayment. */
export const isolatedTargetPull = (frame: AccountFrame): { orderId: string; routeHash?: string; tokenId: number } | undefined => {
  const [tx, extra] = frame.accountTxs;
  if (extra || tx?.type !== 'cross_pull_lock' || tx.data.leg !== 'target') return undefined;
  const { orderId, routeHash, targetPull } = tx.data.route;
  return targetPull && targetPull.signedAmount < 0n
    ? { orderId, ...(routeHash ? { routeHash } : {}), tokenId: targetPull.tokenId }
    : undefined;
};

/** The peer may return only the LEFT debt already drawn on the opening token. */
export const isTargetRepayment = (state: AccountState, tokenId: number, frame: AccountFrame): boolean => {
  const [payment] = frame.accountTxs;
  if (frame.accountTxs.length !== 1 || payment?.type !== 'direct_payment') return false;
  const { amount, deliveryMode, fromEntityId, toEntityId, route } = payment.data;
  const delta = state.deltas.get(tokenId);
  return payment.data.tokenId === tokenId && deliveryMode === 'direct'
    && fromEntityId === state.rightEntity && toEntityId === state.leftEntity
    && route.length === 1 && route[0] === toEntityId
    && delta !== undefined && amount > 0n && amount <= -(delta.ondelta + delta.offdelta);
};

/**
 * Unsolicited incoming proposals gated by the receiver's local creditor risk
 * policy. Pre-authorized bilateral completions (`swap_resolve`, `htlc_resolve`,
 * `settle_transition{kind:'hanko'|'clear'}`, `lending_disburse`,
 * `lending_close_payout`) are intentionally excluded so a limit never blocks
 * work that both sides already committed to. Cross-jurisdiction proposals
 * (`cross_pull_lock`) are gated here but cannot be
 * evicted via refusal proofs (`isNonEvictableCrossJCreditAccountTx`).
 */
export const isIncomingCreditGatedAccountTx = (tx: AccountTx): boolean =>
  isCreditRefusableAccountTx(tx)
  || isClockCreditRefusableAccountTx(tx)
  || isNonEvictableCrossJCreditAccountTx(tx);

const inspectClockPricedTx = (
  tx: AccountTx,
  frame: AccountFrame,
  context: AccountInputSecurityContext,
  previousFrameTimestamp: number | undefined,
): IncomingDeadlineViolation | undefined => {
  if (!isClockPricedAccountTx(tx)) return undefined;
  // Backdated peer timestamps cannot set lending openedAt/accruedAt in the past
  // (instant-maturity coupon drain or zero-interest repay) or select superseded
  // collateral fee policies. Certified duplicates bypass this new-frame guard.
  if (frame.timestamp + ACCOUNT_NETWORK_ALLOWANCE_MS < context.entityTimestamp) {
    return rejectedDeadline(
      `ACCOUNT_CLOCK_BACKDATED_FOR_TERMS: type=${tx.type} frame=${frame.timestamp} receiver=${context.entityTimestamp}`,
      'stale',
    );
  }
  if (previousFrameTimestamp !== undefined && frame.timestamp < previousFrameTimestamp) {
    return rejectedDeadline(
      `ACCOUNT_CLOCK_REGRESSED_FOR_TERMS: type=${tx.type} frame=${frame.timestamp} previous=${previousFrameTimestamp}`,
    );
  }
  // Borrower consent expiry must be enforced against receiver-local Entity time
  // before the first bilateral countersign, not only the bank's signed clock.
  if (tx.type === 'lending_disburse' && context.entityTimestamp >= tx.data.expiresAt) {
    return rejectedDeadline(
      `LENDING_BORROW_AUTHORIZATION_EXPIRED_AT_RECEIVER: receiver=${context.entityTimestamp} expiresAt=${tx.data.expiresAt}`,
    );
  }
  return undefined;
};

export function getIncomingAccountDeadlineViolation(
  account: AccountState,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  context: AccountInputSecurityContext,
  previousFrameTimestamp?: number,
): IncomingDeadlineViolation | undefined {
  // A signed future clock must not activate either side's pending terms, even
  // on an unrelated frame: v3 could otherwise erase v1 as an "improvement" on
  // v2 before the customer's receiver clock has reached v2's notice deadline.
  // Certified duplicate proposals are handled before this new-frame guard.
  for (const policy of account.rebalanceFeePolicies?.values() ?? []) {
    for (const side of ['left', 'right'] as const) {
      const pending = policy[side];
      if (pending?.previous && context.entityTimestamp < pending.effectiveAt && pending.effectiveAt <= frame.timestamp) {
        return rejectedDeadline(`REBALANCE_POLICY_ACTIVATION_BEFORE_RECEIVER: side=${side} version=${pending.policyVersion}`);
      }
    }
  }
  const scan: DeadlineScan = {
    locks: new Map(account.locks),
    policies: new Map(),
    proposerIsLeft,
    frame,
    context,
  };
  for (const tx of frame.accountTxs) {
    if (isLateOpeningAccountTx(tx, context.entityTimestamp)) {
      return rejectedDeadline(`CROSS_J_OPENING_LATE: receiver=${context.entityTimestamp}`, 'stale');
    }
    const clockViolation = inspectClockPricedTx(tx, frame, context, previousFrameTimestamp);
    if (clockViolation) return clockViolation;
    const policyViolation = inspectPolicyNotice(scan, account, tx);
    if (policyViolation) return policyViolation;
    const htlcViolation = inspectHtlcDeadline(scan, tx);
    if (htlcViolation) return htlcViolation;
  }
  return context.refusalReason === undefined ? undefined : rejectedDeadline(context.refusalReason, 'stale');
}
