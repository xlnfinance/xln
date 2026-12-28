import type { EntityTx } from '../../../types/entity-tx';
import { haltRuntimeFailure } from '../../../protocol/errors/failure-taxonomy';
import type { EntityOutput, EntityState } from '../../types';
import { isSelfRuntimeContinuationOutput, runtimeOutputRouteSigner } from '../../auth/authorization';
import { cloneIsolatedEntityTxs } from '../../state/input-clone';
import { getAccountOnlyEntityTx } from './envelope';

const isNonMutatingWake = (output: EntityOutput): boolean =>
  Array.isArray(output.entityTxs) &&
  output.entityTxs.length === 0 &&
  output.proposedFrame === undefined &&
  output.hashPrecommits === undefined &&
  output.hashPrecommitFrame === undefined &&
  output.jPrefixAttestations === undefined &&
  output.leaderTimeoutVote === undefined &&
  !('bftMessage' in output && output.bftMessage);

const requireRawAccountOutput = (
  sourceEntityId: string,
  output: EntityOutput,
  outputIndex: number,
): Extract<EntityTx, { type: 'accountInput' }> | null => {
  const tx = getAccountOnlyEntityTx(output.entityTxs);
  if (!tx) return null;
  if (
    output.proposedFrame ||
    output.hashPrecommits ||
    output.hashPrecommitFrame ||
    output.leaderTimeoutVote
  ) {
    throw new Error(`ACCOUNT_OUTPUT_PROTOCOL_FIELDS_FORBIDDEN:index=${outputIndex}`);
  }
  const source = sourceEntityId.trim().toLowerCase();
  const target = output.entityId.trim().toLowerCase();
  const claimedSource = tx.data.fromEntityId.trim().toLowerCase();
  const claimedTarget = tx.data.toEntityId.trim().toLowerCase();
  if (claimedSource !== source) {
    throw haltRuntimeFailure(
      'ACCOUNT_OUTPUT_SOURCE_MISMATCH',
      `ACCOUNT_OUTPUT_SOURCE_MISMATCH:index=${outputIndex}:source=${source}:claimed=${claimedSource}`,
    );
  }
  if (!target || claimedTarget !== target) {
    throw haltRuntimeFailure(
      'ACCOUNT_OUTPUT_TARGET_MISMATCH',
      `ACCOUNT_OUTPUT_TARGET_MISMATCH:index=${outputIndex}:route=${target || 'missing'}:claimed=${claimedTarget}`,
    );
  }
  return tx;
};

/**
 * Publish only outputs whose authority already exists at their native layer.
 * AccountInput carries Account Hankos. Every other mutating Entity output is
 * one canonical Runtime output: local targets are applied in this Runtime
 * transition; remote targets enter the committed flat Runtime outbox.
 */
export const materializeCommittedEntityOutputs = (
  outputs: EntityOutput[],
  sourceEntityId: string,
  sourceSignerId: string,
  emitOutputs: boolean,
): EntityOutput[] => outputs.flatMap((output, outputIndex): EntityOutput[] => {
  if (isNonMutatingWake(output)) return [structuredClone(output)];
  if (!emitOutputs) return [];
  if (requireRawAccountOutput(sourceEntityId, output, outputIndex)) {
    const entityTxs = output.entityTxs;
    if (!entityTxs) throw new Error(`ACCOUNT_OUTPUT_ENTITY_TXS_MISSING:index=${outputIndex}`);
    return [{ ...output, entityId: output.entityId.trim().toLowerCase(), entityTxs: cloneIsolatedEntityTxs(entityTxs) }];
  }
  const targetEntityId = output.entityId.trim().toLowerCase();
  const targetSignerId = output.signerId?.trim().toLowerCase() ?? '';
  const source = sourceEntityId.trim().toLowerCase();
  const sourceSigner = sourceSignerId.trim().toLowerCase();
  if (!targetEntityId || !targetSignerId || !source || !sourceSigner) {
    throw new Error(`RUNTIME_OUTPUT_ROUTE_MISSING:index=${outputIndex}`);
  }
  if (!output.entityTxs?.length) {
    throw new Error(`RUNTIME_OUTPUT_ENTITY_TXS_MISSING:index=${outputIndex}`);
  }
  return [{
    entityId: targetEntityId,
    signerId: targetSignerId,
    entityTxs: [{
      type: 'runtimeOutput',
      data: {
        protocol: 'cross-j',
        sourceEntityId: source,
        sourceSignerId: sourceSigner,
        targetEntityId,
        entityTxs: cloneIsolatedEntityTxs(output.entityTxs),
      },
    }],
  }];
});

/**
 * What one seat of a board sends after a commit. The emitter sends the Account inputs for all seats: another device may
 * not even know where the counterparty is, and the leader sends a retained Account frame again when it is needed.
 * What belongs to an order leaves from the seat that the order names, because the other Entity takes it from no other.
 * The Entity's next work for itself stays with every seat: a Runtime takes it from nobody but itself, and whoever leads
 * the next frame must have it.
 */
export const materializeSeatOutputs = (
  outputs: EntityOutput[],
  state: EntityState,
  seatId: string,
  emitterId: string,
): EntityOutput[] => {
  const { entityId, config: { validators } } = state;
  const seat = seatId.trim().toLowerCase();
  const emitter = emitterId.trim().toLowerCase();
  if (validators.length === 1) return materializeCommittedEntityOutputs(outputs, entityId, seat, seat === emitter);
  const onBoard = validators.some(validator => validator.toLowerCase() === seat);
  return outputs.flatMap((output): EntityOutput[] => {
    if (isSelfRuntimeContinuationOutput(entityId, output.entityId, output.entityTxs)) {
      // Every copy has the same bytes, so the frame that does the work takes it out of every queue.
      return onBoard ? materializeCommittedEntityOutputs([{ ...output, signerId: seat }], entityId, emitter, true) : [];
    }
    if (isNonMutatingWake(output) && output.entityId.trim().toLowerCase() === entityId.trim().toLowerCase()) {
      return onBoard
        ? materializeCommittedEntityOutputs([{ ...output, signerId: seat }], entityId, seat, seat === emitter)
        : [];
    }
    const { entityTxs } = output;
    if (!entityTxs?.length) return materializeCommittedEntityOutputs([output], entityId, seat, seat === emitter);
    const own = entityTxs.filter(tx => (runtimeOutputRouteSigner(state, tx) ?? emitter) === seat);
    return own.length === 0 ? [] : materializeCommittedEntityOutputs([{ ...output, entityTxs: own }], entityId, seat, true);
  });
};
