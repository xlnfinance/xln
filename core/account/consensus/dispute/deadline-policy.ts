import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import type { AccountFrame, AccountState, AccountTx, HtlcLock } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { isHtlcDeadlineExpired, isHtlcTimelockExpired } from '../../htlc-deadline';
import { resolveHtlcTimingProfile } from '../../../config/constants';
import { ACCOUNT_NETWORK_ALLOWANCE_MS } from '../constants';
import { announcedRebalancePolicy, DEFAULT_TERM_NOTICE_SECONDS, validTermNoticeSeconds } from '../../config/term-notice';
import type { RebalanceFeePolicySnapshot } from '../../../types/finance/rebalance';


export type AccountInputSecurityContext = {
  entityTimestamp: number;
  finalizedJHeight: number;
  owningEntityIsHub: boolean;
  chainId?: number | undefined;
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
  disposition: 'reject' | 'dispute';
  evidenceSecrets: Array<{ hashlock: string; secret: string }>;
};

const isValidNonNegativeSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function isHtlcSecretEnforcementWindowClosed(
  lock: Pick<HtlcLock, 'timelock' | 'revealBeforeHeight'>,
  securityContext: AccountInputSecurityContext,
): boolean {
  if (!isValidNonNegativeSafeInt(securityContext?.entityTimestamp) || typeof lock?.timelock !== 'bigint') {
    return true;
  }
  // Match `ClauseEvaluator.applyPayment`: on-chain reveal enforcement depends
  // strictly on the unix timestamp deadline, not J-block height.
  const { enforcementReserveMs } = resolveHtlcTimingProfile(securityContext.chainId);
  return isHtlcTimelockExpired(
    securityContext.entityTimestamp + enforcementReserveMs,
    lock.timelock,
  );
}

const rejectedDeadline = (reason: string): IncomingDeadlineViolation => ({
  reason,
  disposition: 'reject',
  evidenceSecrets: [],
});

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
    if (
      !isValidNonNegativeSafeInt(scan.context.entityTimestamp)
      || !isValidNonNegativeSafeInt(scan.context.finalizedJHeight)
      || !isValidNonNegativeSafeInt(scan.frame.timestamp)
      || !isValidNonNegativeSafeInt(scan.frame.jHeight)
      || !isValidNonNegativeSafeInt(tx.data.revealBeforeHeight)
      || typeof tx.data.timelock !== 'bigint'
    ) {
      return rejectedDeadline(
        `HTLC_LOCK_ENFORCEMENT_WINDOW_TOO_SHORT: lock=${tx.data.lockId} `
        + `localTimestamp=${scan.context.entityTimestamp} localJHeight=${scan.context.finalizedJHeight} `
        + `frameTimestamp=${scan.frame.timestamp} frameJHeight=${scan.frame.jHeight}`,
      );
    }
    const localTimestampUnsafe =
      tx.data.timelock <= BigInt(scan.context.entityTimestamp + enforcementReserveMs);
    const localHeightUnsafe = tx.data.revealBeforeHeight <= scan.context.finalizedJHeight;
    const frameTimestampUnsafe = isHtlcTimelockExpired(scan.frame.timestamp, tx.data.timelock);
    const frameHeightUnsafe = tx.data.revealBeforeHeight <= scan.frame.jHeight;
    if (localTimestampUnsafe || localHeightUnsafe || frameTimestampUnsafe || frameHeightUnsafe) {
      return rejectedDeadline(
        `HTLC_LOCK_ENFORCEMENT_WINDOW_TOO_SHORT: lock=${tx.data.lockId} `
        + `localTimestamp=${scan.context.entityTimestamp} localJHeight=${scan.context.finalizedJHeight} `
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
 *
 * Cross-j pulls have no sealed wall-clock reveal deadline: settlement is
 * dispute-relative seconds on L1. Payment HTLC timelocks still enforce here.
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

const inspectClockPricedTx = (
  tx: AccountTx,
  frame: AccountFrame,
  context: AccountInputSecurityContext,
  previousFrameTimestamp: number | undefined,
): IncomingDeadlineViolation | undefined => {
  if (!isClockPricedAccountTx(tx)) return undefined;
  if (
    !isValidNonNegativeSafeInt(frame.timestamp)
    || !isValidNonNegativeSafeInt(context.entityTimestamp)
    || (previousFrameTimestamp !== undefined && !isValidNonNegativeSafeInt(previousFrameTimestamp))
  ) {
    return rejectedDeadline(
      `ACCOUNT_CLOCK_INVALID_FOR_TERMS: type=${tx.type} frame=${frame.timestamp} receiver=${context.entityTimestamp}`,
    );
  }
  // Backdated peer timestamps cannot set lending openedAt/accruedAt in the past
  // (instant-maturity coupon drain or zero-interest repay) or select superseded
  // collateral fee policies. Certified duplicates bypass this new-frame guard.
  if (frame.timestamp + ACCOUNT_NETWORK_ALLOWANCE_MS < context.entityTimestamp) {
    return rejectedDeadline(
      `ACCOUNT_CLOCK_BACKDATED_FOR_TERMS: type=${tx.type} frame=${frame.timestamp} receiver=${context.entityTimestamp}`,
    );
  }
  if (previousFrameTimestamp !== undefined && frame.timestamp < previousFrameTimestamp) {
    return rejectedDeadline(
      `ACCOUNT_CLOCK_REGRESSED_FOR_TERMS: type=${tx.type} frame=${frame.timestamp} previous=${previousFrameTimestamp}`,
    );
  }
  // Borrower consent expiry must be enforced against receiver-local Entity time
  // before the first bilateral countersign, not only the bank's signed clock.
  if (
    tx.type === 'lending_disburse'
    && (!isValidNonNegativeSafeInt(tx.data.expiresAt) || context.entityTimestamp >= tx.data.expiresAt)
  ) {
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
  if (!isValidNonNegativeSafeInt(frame?.timestamp) || !isValidNonNegativeSafeInt(context?.entityTimestamp)) {
    return rejectedDeadline(
      `ACCOUNT_DEADLINE_CLOCK_INVALID: frame=${frame?.timestamp} receiver=${context?.entityTimestamp}`,
    );
  }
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
    const clockViolation = inspectClockPricedTx(tx, frame, context, previousFrameTimestamp);
    if (clockViolation) return clockViolation;
    const policyViolation = inspectPolicyNotice(scan, account, tx);
    if (policyViolation) return policyViolation;
    const htlcViolation = inspectHtlcDeadline(scan, tx);
    if (htlcViolation) return htlcViolation;
  }
  return undefined;
}
