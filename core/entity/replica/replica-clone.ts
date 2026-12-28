import type { EntityReplica } from '../types';
import { cloneIsolatedProtocolValue } from '../../protocol/state/isolated-value-clone';

/** What one input attempt may change in place. Every other field is immutable or replaced as a whole. */
const ISOLATED_FIELDS = [
  'proposal',
  'lockedFrame',
  'bftRound',
  'lockedQC',
  'pendingPrepareQC',
  'commitQC',
  'bftVotedViews',
  'leaderVotes',
  'pendingLeaderCertificate',
  'jHistory',
  'jPrefixRound',
  'jSubmitState',
  'entityRegistryActionSubmitState',
] as const satisfies readonly (keyof EntityReplica)[];

const isolateField = <K extends keyof EntityReplica>(replica: EntityReplica, field: K): void => {
  if (replica[field] !== undefined) replica[field] = cloneIsolatedProtocolValue(replica[field], 'ENTITY_REPLICA_FORK');
};

/**
 * Fork only the bounded validator-private envelope for one input attempt.
 *
 * The certified Entity State and prepared frame candidate are immutable shared
 * roots. Copying either graph here would make ingress O(total Accounts/Book)
 * and would destroy Patricia node identity needed by O(dirty) persistence.
 */
export const forkEntityReplicaForInput = (
  replica: EntityReplica,
  shareMempool = false,
): EntityReplica => {
  if (replica.entityId !== replica.state.entityId) throw new Error('ENTITY_REPLICA_FORK_ID_MISMATCH');
  const forked: EntityReplica = {
    ...replica,
    // Plain AccountInput admission never mutates the inherited array: it
    // installs a new appended array before returning. Sharing that immutable
    // prefix avoids copying 1+2+...+N Hub transactions in one Runtime frame.
    // Every other lane keeps the fully isolated copy.
    mempool: Array.isArray(replica.mempool)
      ? (shareMempool ? replica.mempool : [...replica.mempool])
      : [],
  };
  if (forked.hankoWitness) forked.hankoWitness = new Map(forked.hankoWitness);
  for (const field of ISOLATED_FIELDS) isolateField(forked, field);
  return forked;
};
