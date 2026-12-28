import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
/**
 * HTLC Lock Handler
 * Creates conditional payment, holds capacity until reveal/timeout
 *
 * Reference:
 * - 2024 AddPayment.apply() (Transition.ts:45-78)
 * - 2024 processAddPayment() (User.ts:641-724)
 *
 * Security:
 * - Validates capacity INCLUDING existing holds (prevents double-spend)
 * - Enforces revealBeforeHeight for griefing protection
 */

import type { AccountReplica, AccountTx } from '../../../../types/account';
import type { AccountDraftReplica } from '../../../state/account-state-draft';
import { deriveDelta } from '../../../utils';
import { FINANCIAL, LIMITS } from '../../../../config/constants';
import { commitDeltaDraft, createDeltaDraft, getOffdeltaRepresentationError } from '../../delta-utils';
import { addHold } from '../../hold-utils';
import { isHtlcTimelockExpired, maxHtlcHorizonMs } from '../../../htlc-deadline';
import { assertOpaqueHtlcCiphertext, hashOpaqueHtlcCiphertext } from '../../../../protocol/htlc/multi-recipient';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxRefused, accountTxValidationRejected } from '../../apply-result';

type HtlcLockTx = Extract<AccountTx, { type: 'htlc_lock' }>;

const MIN_HTLC_TIMELOCK_MS = 1_001n;
const MAX_HTLC_TIMELOCK_MS = BigInt(Number.MAX_SAFE_INTEGER);

const validateHtlcLock = (
  account: AccountReplica,
  tx: HtlcLockTx,
  currentTimestamp: number,
  currentJHeight: number,
): string | undefined => {
  const { lockId, hashlock, timelock, revealBeforeHeight, amount, tokenId } = tx.data;
  if (lockId !== hashlock) return `Lock ID must equal hashlock (${lockId} != ${hashlock})`;
  if (account.state.locks.has(lockId)) return `Lock ${lockId} already exists`;
  if (isHtlcTimelockExpired(currentTimestamp, timelock)) {
    return `Timelock ${timelock} already expired (timestamp)`;
  }
  // The dispute ProofBody carries the deadline as a positive safe-integer unix second
  // (`(timelock - 1) / 1000 >= 1`). Rejecting out-of-range values here prevents the
  // receiver's proof build from throwing HTLC_LOCK_INVALID_TIMELOCK before signature check.
  // Parity: HtlcRejection::TimelockBelowMinimum / TimelockOutOfRange (Rust htlc/transition.rs).
  if (timelock < MIN_HTLC_TIMELOCK_MS) {
    return `Timelock ${timelock} below minimum ${MIN_HTLC_TIMELOCK_MS}`;
  }
  if (timelock > MAX_HTLC_TIMELOCK_MS) {
    return `Timelock ${timelock} exceeds maximum ${MAX_HTLC_TIMELOCK_MS}`;
  }
  // A valid peer signature cannot reserve hub capacity for an unbounded horizon.
  const maxHorizonMs = maxHtlcHorizonMs(account.state.domain?.chainId);
  const latest = BigInt(currentTimestamp) + BigInt(maxHorizonMs);
  if (timelock > latest) {
    return `Timelock ${timelock} exceeds maximum ${latest}`;
  }
  if (revealBeforeHeight <= currentJHeight) {
    return `revealBeforeHeight ${revealBeforeHeight} already passed (current J height: ${currentJHeight})`;
  }
  // Either sender uses the complete uint256 magnitude of SignedAmount.
  if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
    return `Invalid amount: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`;
  }
  // Credit may name token 0, a conditional claim may not: a restart refuses such a lock.
  // Parity: HtlcRejection::TokenInvalid.
  if (tokenId === 0) return `Invalid tokenId: ${tokenId}`;
  return undefined;
};

export async function handleHtlcLock(
  account: AccountDraftReplica,
  accountTx: HtlcLockTx,
  byLeft: boolean,
  currentJHeight: number,
  currentTimestamp: number,
): Promise<ApplyAccountTxResult> {
  const { lockId, hashlock, timelock, revealBeforeHeight, amount, tokenId, envelope } = accountTx.data;
  const { state } = account;
  const validationError = validateHtlcLock(account, accountTx, currentTimestamp, currentJHeight);
  if (validationError) return accountTxValidationRejected(validationError);
  if (state.locks.size >= LIMITS.MAX_ACCOUNT_HTLC_LOCKS) {
    // Not a bad lock: the account is full. Proposal keeps it queued and
    // retries once earlier locks resolve (a batched payer would otherwise lose
    // every payment past the 32nd).
    return accountTxRefused('htlc_lock_capacity', `Too many active HTLC locks: max ${LIMITS.MAX_ACCOUNT_HTLC_LOCKS}`);
  }
  const delta = createDeltaDraft(state, tokenId);
  // Account state retains only a compact commitment. The signed AccountTx is
  // the authority for the full encrypted onion during post-commit processing.
  const encryptedLayer = envelope === undefined ? null : assertOpaqueHtlcCiphertext(envelope);
  // The frame proposer is the payer. Its capacity already excludes what other locks hold.
  const { outCapacity } = deriveDelta(delta, byLeft);
  if (amount > outCapacity) {
    return accountTxValidationRejected(`Insufficient capacity: need ${amount}, available ${outCapacity}`);
  }
  // The hold and the lock are both in the frame root, so validation writes them too: that stops
  // an over-commit and a duplicate lockId inside one frame.
  const noRoom = getOffdeltaRepresentationError(state, delta, { addedLock: { senderIsLeft: byLeft, amount } })
    ?? addHold(delta, byLeft ? 'left' : 'right', amount);
  if (noRoom) return accountTxValidationRejected(noRoom);
  commitDeltaDraft(state, delta);
  state.locks.put(lockId, {
    lockId,
    hashlock,
    timelock,
    revealBeforeHeight,
    amount,
    tokenId,
    senderIsLeft: byLeft,
    createdHeight: account.currentHeight,
    // Signed-frame data: any local clock here would make honest skew fork roots.
    createdTimestamp: currentTimestamp,
    ...(encryptedLayer ? { envelopeHash: hashOpaqueHtlcCiphertext(encryptedLayer) } : {}),
  });
  return accountTxApplied([
    `🔒 HTLC locked: ${amount} token ${tokenId}, expires block ${revealBeforeHeight}, hash ${hashlock.slice(0, 16)}...`,
  ]);
}
