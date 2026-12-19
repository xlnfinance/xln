import type { AccountOutput, AccountTx } from '../../types/account';
import { AccountDeltaError } from '../state/delta';
import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import {
  ACCOUNT_TX_REJECTION_CODES,
  type AccountTxRejection,
  type ApplyAccountTxApplied,
  type ApplyAccountTxHtlcError,
  type ApplyAccountTxHtlcSecret,
  type ApplyAccountTxRejected,
  type ApplyAccountTxResult,
  type ApplyAccountTxSwapCancelRequested,
  type ApplyAccountTxSwapCancelled,
  type ApplyAccountTxSwapOfferCreated,
  type SwapOfferEvent,
} from './apply-types';
import { toHashlock, toHtlcSecret, toTokenAmount } from './units';
import { asTokenId } from '../../protocol/units';

const eventsOf = (events: readonly string[]): string[] => [...events];

export const accountTxApplied = (
  events: readonly string[],
): ApplyAccountTxApplied => ({
  ok: true,
  outcome: 'applied',
  events: eventsOf(events),
});

export const accountTxHtlcSecret = (
  events: readonly string[],
  lockId: string,
  hashlock: string,
  secret: string,
  tokenId: number,
  amount: bigint,
): ApplyAccountTxHtlcSecret => ({
  ok: true,
  outcome: 'htlc_secret',
  events: eventsOf(events),
  lockId,
  hashlock: toHashlock(hashlock),
  secret: toHtlcSecret(secret),
  tokenId: asTokenId(tokenId),
  amount: toTokenAmount(amount),
});

export const accountTxHtlcError = (
  events: readonly string[],
  lockId: string,
  hashlock: string,
  tokenId: number,
  amount: bigint,
  senderIsLeft: boolean,
  reason?: string,
): ApplyAccountTxHtlcError => ({
  ok: true,
  outcome: 'htlc_error',
  events: eventsOf(events),
  lockId,
  hashlock: toHashlock(hashlock),
  tokenId: asTokenId(tokenId),
  amount: toTokenAmount(amount),
  senderIsLeft,
  ...(reason === undefined ? {} : { reason }),
});

/**
 * Only a failed lock this Entity sent is a downstream failure that may unwind
 * its Paybook route. Releasing a lock the counterparty sent (our own
 * `hashlock_already_active` rejection, an inbound expiry, or our upstream
 * `downstream_error`) never authorizes touching the route: a colliding peer
 * could otherwise cancel the honest upstream lock while our downstream lock
 * stays claimable.
 */
export const isLocallySentHtlcFailure = (
  account: { proofHeader: { fromEntity: string; toEntity: string } },
  result: ApplyAccountTxHtlcError,
): boolean => result.senderIsLeft === isLeftEntity(account.proofHeader.fromEntity, account.proofHeader.toEntity);

export const accountTxSwapOfferCreated = (
  events: readonly string[],
  swapOfferCreated: SwapOfferEvent,
): ApplyAccountTxSwapOfferCreated => ({
  ok: true,
  outcome: 'swap_offer_created',
  events: eventsOf(events),
  swapOfferCreated,
});

export const accountTxSwapCancelRequested = (
  events: readonly string[],
  offerId: string,
): ApplyAccountTxSwapCancelRequested => ({
  ok: true,
  outcome: 'swap_cancel_requested',
  events: eventsOf(events),
  swapOfferCancelRequested: { offerId },
});

export const accountTxSwapCancelled = (
  events: readonly string[],
  swapOfferCancelled: { offerId: string; accountId: string; makerId?: string },
): ApplyAccountTxSwapCancelled => ({
  ok: true,
  outcome: 'swap_cancelled',
  events: eventsOf(events),
  swapOfferCancelled,
});

export const accountTxRejected = (
  rejection: AccountTxRejection,
  events: readonly string[],
): ApplyAccountTxRejected => ({
  ok: false,
  events: eventsOf(events),
  rejection,
});

export const accountTxValidationRejected = (
  message: string,
  events: readonly string[],
): ApplyAccountTxRejected =>
  accountTxRejected(
    {
      kind: 'validation',
      code: ACCOUNT_TX_REJECTION_CODES.validation,
      message,
    },
    events,
  );

export const accountTxHtlcLockCapacityRejected = (
  message: string,
  events: readonly string[],
): ApplyAccountTxRejected =>
  accountTxRejected(
    { kind: 'htlc_lock_capacity', code: ACCOUNT_TX_REJECTION_CODES.htlcLockCapacity, message },
    events,
  );

export const accountTxExposureCapacityRejected = (
  message: string,
  events: readonly string[],
): ApplyAccountTxRejected =>
  accountTxRejected({ kind: 'exposure_capacity', code: ACCOUNT_TX_REJECTION_CODES.exposureCapacity, message }, events);

export const accountTxDisputeGasBudgetRejected = (
  message: string,
  events: readonly string[],
): ApplyAccountTxRejected =>
  accountTxRejected(
    { kind: 'dispute_gas_budget_exceeded', code: ACCOUNT_TX_REJECTION_CODES.disputeGasBudgetExceeded, message },
    events,
  );

export const withAccountTxCandidateEffects = (
  result: ApplyAccountTxResult,
  candidateEffects: AccountOutput[],
): ApplyAccountTxResult =>
  candidateEffects.length > 0 ? { ...result, candidateEffects } : result;

export const accountTxRejectionMessage = (rejection: AccountTxRejection): string =>
  rejection.message;

export const accountTxFailureMessage = (result: ApplyAccountTxResult): string =>
  result.ok ? 'ACCOUNT_TX_UNEXPECTED_OK' : result.rejection.message;

export const closedForDisputeRejection = (
  status: string,
  txType: AccountTx['type'],
): AccountTxRejection => {
  const message = `ACCOUNT_CLOSED_FOR_DISPUTE:status=${status};tx=${txType}`;
  return {
    kind: 'account_closed_for_dispute',
    code: ACCOUNT_TX_REJECTION_CODES.closedForDispute,
    message,
    status,
    txType,
  };
};

export const settlementFrozenRejection = (
  txType: AccountTx['type'],
  message: string,
): AccountTxRejection => ({
  kind: 'settlement_signed_account_frozen',
  code: ACCOUNT_TX_REJECTION_CODES.settlementSignedAccountFrozen,
  message,
  txType,
});

export const settlementHankoNonceRejection = (
  message: string,
  suppliedNonce: number,
  requiredNonce: number,
  basis: 'workspace' | 'account',
): Extract<AccountTxRejection, { kind: 'settlement_hanko_nonce_mismatch' }> => ({
  kind: 'settlement_hanko_nonce_mismatch',
  code: ACCOUNT_TX_REJECTION_CODES.settlementHankoNonceMismatch,
  message,
  suppliedNonce,
  requiredNonce,
  basis,
});

/**
 * The transaction author chooses the token id and whether a new row is
 * inserted, so an out-of-range id or a 129th row is a typed reject wherever a
 * handler drafts the row. A malformed row count is a local invariant and
 * returns null so the caller rethrows. Parity: Rust apply_to_candidate maps
 * StateError::DeltaRowLimitExceeded{insert} to the same rejection.
 */
export const senderDeltaRejection = (error: unknown): AccountTxRejection | null => {
  if (!(error instanceof AccountDeltaError)) return null;
  if (error.code === ACCOUNT_TX_REJECTION_CODES.deltaTokenInvalid && error.tokenId !== undefined) {
    return {
      kind: 'delta_token_invalid',
      code: ACCOUNT_TX_REJECTION_CODES.deltaTokenInvalid,
      message: error.message,
      tokenId: error.tokenId,
    };
  }
  if (error.code === ACCOUNT_TX_REJECTION_CODES.deltaRowLimitExceeded) {
    return {
      kind: 'delta_row_limit_exceeded',
      code: ACCOUNT_TX_REJECTION_CODES.deltaRowLimitExceeded,
      message: error.message,
    };
  }
  return null;
};

/**
 * A handler that validates transaction-author input throws `rejectFailure`.
 * Inside an Account transition that disposition belongs to exactly this tx:
 * the peer's frame (or our own queued tx) is rejected with a typed reason and
 * the Runtime keeps running. Every other disposition and every plain Error
 * remains a local invariant and halts. Parity: Rust `apply_to_candidate` maps
 * the same sender-caused `TransitionError` variants to `Validation`.
 */
export const senderFailureRejection = (error: unknown): AccountTxRejection | null => {
  if (!(error instanceof FailureDispositionError) || error.disposition !== 'reject') return null;
  return { kind: 'validation', code: ACCOUNT_TX_REJECTION_CODES.validation, message: error.message };
};

export const assertNever = (value: never): never => {
  throw new Error(`ACCOUNT_TX_OUTCOME_UNHANDLED:${String(value)}`);
};
