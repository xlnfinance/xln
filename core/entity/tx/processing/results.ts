import type { AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityInput, EntityState } from '../../types';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { MalformedEntityFrameInputError } from './invariant-errors';
import { addMessage } from '../../frame-events';
import type { EntityTxReducerResult } from '../apply';

/** An input for the default proposer. An empty one lets the next Entity frame send what this transaction queued. */
export const wakeLocalProposer = (state: EntityState, entityTxs: EntityTx[] = []): EntityInput[] => {
  const signerId = state.config.validators[0];
  return signerId ? [{ entityId: state.entityId, signerId, entityTxs }] : [];
};

/** The whole effect of the transaction is this Account transaction. */
export const queueAccountTx = (newState: EntityState, accountId: string, tx: AccountTx): EntityTxReducerResult =>
  ({ newState, outputs: wakeLocalProposer(newState), accountTxs: [{ accountId, tx }] });

/** The transaction applies and sends nothing; the message tells the Entity what became of it. */
export const noteOnly = (newState: EntityState, message: string): EntityTxReducerResult => {
  addMessage(newState, message);
  return { newState, outputs: [], accountTxs: [] };
};

/**
 * Only the default proposer holds the secrets of a materialization. Another board member's command is rejected, as Rust
 * validate_materialize_proposer does, instead of halting every validator.
 */
export const requireDefaultProposer = (state: EntityState, txType: string, code: string, claimed: string): void => {
  const expected = normalizeEntityRef(state.config.validators[0] || '');
  const claimedProposer = normalizeEntityRef(claimed);
  if (!expected || claimedProposer !== expected) {
    throw new MalformedEntityFrameInputError(txType, `${code}:${claimedProposer || 'missing'}:${expected || 'missing'}`);
  }
};
