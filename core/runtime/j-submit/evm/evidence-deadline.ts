import type { EntityState } from '../../../entity/types';
import { sourceAccountOf } from '../../../entity/tx/j-events-htlc/cross-jurisdiction-helpers';
import { crossJPullWindowEnd } from '../../../extensions/cross-j/deadlines';
import type { JBatch } from '../../../jurisdiction/machine/batch';
import { ladderHashForPull } from '../../../protocol/htlc/registry-slot';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { toUnixMs, toUnixS, unixSToUnixMs, type UnixMs } from '../../../protocol/units';

/**
 * When each payment secret and each Source reveal of the batch stops paying. A secret counts until its lock ends, and
 * a Source reveal until the Source window of its dispute closes. Without a lock or a running dispute there is none.
 */
export const evidenceDeadlines = (state: EntityState, batch: JBatch): UnixMs[] => {
  const secrets = batch.revealSecrets.flatMap(({ secret }) => {
    const hashlock = hashHtlcSecret(secret);
    const peer = state.paybook.entries.get(hashlock)?.inboundEntity?.toLowerCase();
    const lock = peer ? state.accounts.get(peer)?.state.locks.get(hashlock) : undefined;
    return lock ? [toUnixMs(Number(lock.timelock))] : [];
  });
  if (batch.hashLadderRegistrations.length === 0) return secrets;
  const routes = [...(state.crossJurisdictionSwaps?.values() ?? [])];
  const reveals = batch.hashLadderRegistrations.flatMap(registration => {
    const ladderHash = ladderHashForPull(registration);
    return routes.flatMap(route => {
      if (!route.sourcePull || ladderHashForPull(route.sourcePull) !== ladderHash) return [];
      const start = sourceAccountOf(state, route)?.activeDispute?.disputeStartTimestamp;
      return start ? [unixSToUnixMs(toUnixS(crossJPullWindowEnd(true, start)))] : [];
    });
  });
  return [...secrets, ...reveals];
};
