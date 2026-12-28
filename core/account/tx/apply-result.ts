import type { AccountOutput, AccountTx } from '../../types/account';
import { AccountDeltaError } from '../state/delta';
import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import {
  ACCOUNT_TX_REJECTION_CODES,
  PLAIN_REJECTION_CODES,
  type AccountTxRejection,
  type ApplyAccountTxApplied,
  type ApplyAccountTxHtlcError,
  type ApplyAccountTxRejected,
  type ApplyAccountTxResult,
  type PlainRejectionKind,
} from './apply-types';

/** `candidateEffects` leave the Runtime only when the Entity frame around this transaction commits. */
export const accountTxApplied = (
  events: string[],
  candidateEffects: AccountOutput[] = [],
): ApplyAccountTxApplied => ({
  ok: true,
  outcome: 'applied',
  events,
  ...(candidateEffects.length > 0 ? { candidateEffects } : {}),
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

export const accountTxRejected = (
  rejection: AccountTxRejection,
  events: string[] = [],
): ApplyAccountTxRejected => ({ ok: false, events, rejection });

/** The state is as it was; the message says why. */
export const accountTxRefused = (
  kind: PlainRejectionKind,
  message: string,
  events: string[] = [],
): ApplyAccountTxRejected => accountTxRejected({ kind, code: PLAIN_REJECTION_CODES[kind], message }, events);

export const accountTxValidationRejected = (message: string): ApplyAccountTxRejected =>
  accountTxRefused('validation', message);

export const accountTxFailureMessage = (result: ApplyAccountTxResult): string =>
  result.ok ? 'ACCOUNT_TX_UNEXPECTED_OK' : result.rejection.message;

export const settlementFrozenRejection = (
  txType: AccountTx['type'],
  message: string,
): AccountTxRejection => ({
  kind: 'settlement_signed_account_frozen',
  code: ACCOUNT_TX_REJECTION_CODES.settlementSignedAccountFrozen,
  message,
  txType,
});

/**
 * The rejection for a fault that the transaction author caused, or undefined for a local one.
 *
 * The author chooses the token id and whether a new row is inserted, so an out-of-range id or a 129th
 * row is a typed reject wherever a handler drafts the row. A malformed row count is a local invariant.
 * Parity: Rust apply_to_candidate maps StateError::DeltaRowLimitExceeded{insert} to the same rejection.
 *
 * A handler that validates author input throws `rejectFailure`. Inside an Account transition that
 * disposition belongs to exactly this tx: the peer's frame (or our own queued tx) is rejected with a
 * typed reason and the Runtime keeps running. Every other disposition and every plain Error halts.
 * Parity: Rust `apply_to_candidate` maps the same sender-caused `TransitionError` variants to `Validation`.
 */
export const senderCausedRejection = (error: unknown): ApplyAccountTxRejected | undefined => {
  if (error instanceof FailureDispositionError && error.disposition === 'reject') {
    return accountTxRefused('validation', error.message, [error.message]);
  }
  if (!(error instanceof AccountDeltaError)) return undefined;
  const { code, message, tokenId } = error;
  if (code === ACCOUNT_TX_REJECTION_CODES.deltaRowLimitExceeded) {
    return accountTxRefused('delta_row_limit_exceeded', message, [message]);
  }
  return code === ACCOUNT_TX_REJECTION_CODES.deltaTokenInvalid && tokenId !== undefined
    ? accountTxRejected({ kind: 'delta_token_invalid', code, message, tokenId }, [message])
    : undefined;
};
