import type { HandleAccountInputRejected } from '../../account/consensus/types';
import { assertNeverAccountResult } from '../../account/consensus/result';
import { createStructuredLogger, shortId } from '../../support/logger';
import { countOp } from '../../support/performance/op-counters';
import { MalformedEntityFrameInputError } from '../tx/processing/invariant-errors';

const refusedInputLog = createStructuredLogger('account.handler');

/**
 * A counterparty's Account frame failed inside the Account transition (a tx
 * rejected on replay, a state-root or Hanko mismatch, or no consensus action at
 * all). The refusal is typed here, without reading process env; the Runtime
 * loop alone applies the reject policy once it evicts the exact parent Entity
 * transaction (docs/reject-policy.md).
 */
export class AccountFrameRejectionError extends MalformedEntityFrameInputError {
  constructor(rejection: string) {
    super('accountInput', rejection);
    this.name = 'AccountFrameRejectionError';
  }
}

/** A peer can never take the Runtime down: its refused input leaves the frame, and a frame that has it is invalid. */
export const refusedAccountInput = (
  fromEntityId: string,
  { rejection }: HandleAccountInputRejected,
): MalformedEntityFrameInputError => {
  const { kind, message } = rejection;
  if (kind === 'input') {
    refusedInputLog.debug('frame.input_rejected', { from: shortId(fromEntityId), code: rejection.code, error: message });
    countOp(`account.input.rejected.${rejection.code}`);
    return new MalformedEntityFrameInputError('accountInput', `ACCOUNT_INPUT_INPUT_REJECTED:${rejection.code}:${message}`);
  }
  if (kind === 'tx' || kind === 'validation') {
    refusedInputLog.error('frame.consensus_failed', { from: shortId(fromEntityId), error: message });
    return new AccountFrameRejectionError(`ACCOUNT_INPUT_FRAME_REJECTED:${kind}:${message || 'unknown'}`);
  }
  return assertNeverAccountResult(rejection);
};
