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
  manualBroadcastInInput: boolean,
): EntityOutput[] => {
  const requests = new Set(candidates.filter(output => isPureSelfJBroadcast(output, entityId)));
  if (requests.size === 0) return [...candidates];
  if (jBatchState?.sentBatch && hasAutomaticWork(jBatchState)) jBatchState.autoBroadcastDraft = true;
  const owned = manualBroadcastInInput || jBatchState?.sentBatch !== undefined
    || accumulated.some(output => isPureSelfJBroadcast(output, entityId));
  const [continuation] = owned ? [] : requests;
  return candidates.filter(output => !requests.has(output) || output === continuation);
};
