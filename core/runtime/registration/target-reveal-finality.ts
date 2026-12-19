import { hashHashLadderReveal } from '../../protocol/htlc/target-reveal';
import { getJurisdictionStackId, requireJurisdictionChainId } from '../../jurisdiction/machine/jurisdiction-stack';
import type { RuntimeReplica } from '../types';
import type { GovernanceJTx } from './governance-submit-state';

/** Only the owning Entity's authenticated finalized registry projection retires
 * the signed witness. Receipt results, pending witnesses and foreign slots do not.
 * Bind the chain, Depository, ordered pair, role, ladder and immutable ratio;
 * otherwise another route/chain's reveal could strand this reveal after a reorg.
 */
export const finalizedTargetReveal = (
  env: RuntimeReplica,
  jurisdictionName: string,
  jTx: GovernanceJTx,
): boolean => {
  if (jTx.type !== 'hashLadderReveal') return false;
  const state = env.state.eReplicas.get(`${jTx.entityId}:${jTx.data.signerId}`)?.state;
  const config = state?.config.jurisdiction;
  if (!state || !config || config.name !== jurisdictionName) return false;
  const registration = jTx.data.registration;
  if (hashHashLadderReveal(requireJurisdictionChainId(config.chainId), config.depositoryAddress, jTx.entityId, registration) !== jTx.data.revealHash) return false;
  const stackId = getJurisdictionStackId(config);
  const self = jTx.entityId.toLowerCase();
  const peer = registration.counterpartyEntity.toLowerCase();
  return [...(state.crossJurisdictionSwaps?.values() ?? [])].some(route => {
    if (registration.targetRole) {
      return route.target.jurisdiction === stackId
        && route.target.counterpartyEntityId.toLowerCase() === self
        && route.target.entityId.toLowerCase() === peer
        && route.targetPull?.fullHash === registration.fullHash
        && route.targetPull.partialRoot === registration.partialRoot
        && route.targetRegistryFillRatio === registration.witness.fillRatio
        && route.targetRegistryRecord?.fillRatio === registration.witness.fillRatio;
    }
    return route.source.jurisdiction === stackId
      && route.source.counterpartyEntityId.toLowerCase() === self
      && route.source.entityId.toLowerCase() === peer
      && route.sourcePull?.fullHash === registration.fullHash
      && route.sourcePull.partialRoot === registration.partialRoot
      && route.sourceRegistryFillRatio === registration.witness.fillRatio
      && route.sourceRegistryRecord?.fillRatio === registration.witness.fillRatio;
  });
};
