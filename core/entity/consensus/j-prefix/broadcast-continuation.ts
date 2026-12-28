import type { EntityOutput, EntityState } from '../../types';
import { hasAutomaticWork } from '../../../jurisdiction/machine/batch';

export const isPureSelfJBroadcast = (output: EntityOutput, selfEntityId: string): boolean =>
  output.entityId.toLowerCase() === selfEntityId.toLowerCase()
  && output.entityTxs?.length === 1
  && output.entityTxs[0]?.type === 'j_broadcast';

/**
 * Reduce handler-local broadcast requests to one durable continuation.
 *
 * Financial operations are accumulated in one jBatch, so multiple self
 * broadcasts from the same Entity frame are never independent work. The
 * first continuation submits all that needs no signature; another would collide
 * with its immutable sentBatch. An enclosing manual broadcast owns the same
 * submission. A request that meets a batch in flight is latched on the draft,
 * and the end of that batch sends it.
 */
export const filterEntityFrameBroadcastContinuations = (
  accumulated: readonly EntityOutput[],
  candidates: readonly EntityOutput[],
  { entityId, jBatchState }: Pick<EntityState, 'entityId' | 'jBatchState'>,
  broadcastOwned: boolean,
): EntityOutput[] => {
  const first = candidates.findIndex(output => isPureSelfJBroadcast(output, entityId));
  if (first < 0) return [...candidates];
  if (jBatchState?.sentBatch && hasAutomaticWork(jBatchState)) jBatchState.autoBroadcastDraft = true;
  const owned = broadcastOwned || jBatchState?.sentBatch !== undefined
    || accumulated.some(output => isPureSelfJBroadcast(output, entityId));
  return candidates.filter((output, index) => (!owned && index === first) || !isPureSelfJBroadcast(output, entityId));
};
