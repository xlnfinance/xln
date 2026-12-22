import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { ladderHashForPull, routeLegOfRegistrySlot } from '../../protocol/htlc/registry-slot';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { toUnixMs, unixMsToUnixSFloor } from '../../protocol/units';
import type { RuntimeReplica } from '../types';
import type { GovernanceJTx } from './governance-submit-state';

/**
 * A Target publication has nothing left to do when its slot is closed, its route is over, or the finalized slot already
 * pays its ratio, whoever wrote it. One that is still scheduled also gives way to a higher one scheduled after it.
 * A receipt proves none of this: a one-confirmation inclusion can be orphaned, so the publication is sent until then.
 */
export const isTargetRevealRetired = (env: RuntimeReplica, jurisdictionName: string, jTx: GovernanceJTx): boolean => {
  if (jTx.type !== 'hashLadderReveal') return false;
  const now = env.state.timestamp;
  const { registration, signerId } = jTx.data;
  if (unixMsToUnixSFloor(toUnixMs(now)) > registration.deadline) return true;
  const state = env.state.eReplicas.get(`${jTx.entityId}:${signerId}`)?.state;
  const jurisdiction = state?.config.jurisdiction;
  if (!state || jurisdiction?.name !== jurisdictionName) return false;
  const stackId = getJurisdictionStackId(jurisdiction);
  const slot = { ladderHash: ladderHashForPull(registration), deadline: registration.deadline };
  const route = [...(state.crossJurisdictionSwaps?.values() ?? [])]
    .find(candidate => routeLegOfRegistrySlot(candidate, stackId, slot) === 'target');
  if (!route) return false;
  const { fillRatio } = registration.witness;
  return isCrossJurisdictionTerminalStatus(route.status)
    || (route.targetRegistryFillRatio ?? 0) >= fillRatio
    || (jTx.timestamp > now && (route.targetReveal?.fillRatio ?? 0) > fillRatio);
};
