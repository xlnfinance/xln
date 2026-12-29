/**
 * Unified HTLC Resolve Handler
 * Resolves a lock with either preimage (success) or error reason (failure)
 *
 * outcome='secret': Payment succeeded — verify preimage, apply delta, release hold
 * outcome='error':  Payment failed — release hold, propagate reason backward
 *
 * Replaces: htlc_reveal, htlc_timeout, htlc_cancel
 * Pattern: 2019 DeleteLockNew with outcomeType (secret/NoCapacity/invalid/fail)
 */

import type { AccountTx, HtlcLock } from '../../../../types/account';
import type { AccountDraftState } from '../../../state/account-state-draft';
import { commitDeltaDraft, createDeltaDraft, getOffdeltaRepresentationError } from '../../delta-utils';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import { createStructuredLogger, shortHash } from '../../../../support/logger';
import { releaseHold } from '../../hold-utils';
import { isHtlcDeadlineExpired } from '../../../htlc-deadline';
import { deriveTransferOffdeltaChange } from '../../../../protocol/transform/delta-movement';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxValidationRejected } from '../../apply-result';
import { toHashlock, toHtlcSecret, toTokenAmount } from '../../units';
import { asTokenId } from '../../../../protocol/units';

const htlcResolveLog = createStructuredLogger('account.htlc');

type HtlcResolveTx = Extract<AccountTx, { type: 'htlc_resolve' }>;

/** Why this outcome may not end the lock now. */
const htlcResolveError = (
  lock: HtlcLock,
  data: HtlcResolveTx['data'],
  byLeft: boolean,
  jHeight: number,
  timestamp: number,
): string | undefined => {
  const expired = isHtlcDeadlineExpired(lock, { timestamp, jHeight });
  if (data.outcome === 'error') {
    // Before expiry only the beneficiary may cancel. Letting the payer submit an
    // arbitrary error would make the conditional payment revocable on demand.
    if (byLeft === lock.senderIsLeft && !expired) {
      return 'Only beneficiary can release an active HTLC; payer can cancel only after expiry';
    }
    return data.reason === 'timeout' && !expired ? 'Lock not expired yet' : undefined;
  }
  if (expired) {
    return `Lock expired: timestamp=${timestamp}/${lock.timelock} jHeight=${jHeight}/${lock.revealBeforeHeight}`;
  }
  let computedHash: string;
  try {
    computedHash = hashHtlcSecret(data.secret);
  } catch (error) {
    return `Invalid secret: ${error instanceof Error ? error.message : String(error)}`;
  }
  return computedHash === lock.hashlock
    ? undefined
    : `Hash mismatch: expected ${lock.hashlock.slice(0, 8)}..., got ${computedHash.slice(0, 8)}...`;
};

export async function handleHtlcResolve(
  account: AccountDraftState,
  { data }: HtlcResolveTx,
  byLeft: boolean,
  currentJHeight: number,
  currentTimestamp: number,
): Promise<ApplyAccountTxResult> {
  const lock = account.locks.get(data.lockId);
  if (!lock) return accountTxValidationRejected(`Lock ${data.lockId} not found`);
  const { lockId, tokenId, amount, senderIsLeft } = lock;
  if (!account.deltas.has(tokenId)) return accountTxValidationRejected(`Delta ${tokenId} not found`);
  const validationError = htlcResolveError(lock, data, byLeft, currentJHeight, currentTimestamp);
  if (validationError) return accountTxValidationRejected(validationError);

  const delta = createDeltaDraft(account, tokenId);
  const side = senderIsLeft ? 'left' : 'right';
  const releaseError = releaseHold(delta, side, amount, (hold, released) =>
    `HTLC_RESOLVE_HOLD_UNDERFLOW:${side} hold=${hold} amount=${released}`);
  if (releaseError) return accountTxValidationRejected(releaseError);
  if (data.outcome === 'secret') {
    delta.offdelta += deriveTransferOffdeltaChange(senderIsLeft, amount);
    const representationError = getOffdeltaRepresentationError(account, delta, { removedLockId: lockId });
    if (representationError) return accountTxValidationRejected(representationError);
  }
  commitDeltaDraft(account, delta);
  account.locks.del(lockId);

  const released = {
    ok: true as const,
    lockId,
    hashlock: toHashlock(lock.hashlock),
    tokenId: asTokenId(tokenId),
    amount: toTokenAmount(amount),
    senderIsLeft,
  };
  if (data.outcome === 'secret') {
    return {
      ...released,
      outcome: 'htlc_secret',
      events: [`🔓 HTLC resolved (secret): ${amount} token ${tokenId}`],
      secret: toHtlcSecret(data.secret),
    };
  }
  const reason = data.reason || 'unknown';
  htlcResolveLog.debug('resolve.error_outcome', { lock: shortHash(lockId), reason });
  return {
    ...released,
    outcome: 'htlc_error',
    events: [`❌ HTLC resolved (error): ${amount} token ${tokenId} returned — ${reason}`],
    ...(data.reason === undefined ? {} : { reason: data.reason }),
  };
}
