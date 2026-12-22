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
  const { targetRole } = registration;
  const route = [...(state.crossJurisdictionSwaps?.values() ?? [])].find(({ source, target, sourcePull, targetPull }) => {
    const leg = targetRole ? target : source;
    const pull = targetRole ? targetPull : sourcePull;
    return leg.jurisdiction === stackId
      && (targetRole ? leg.counterpartyEntityId : leg.entityId).toLowerCase() === (targetRole ? self : peer)
      && (targetRole ? leg.entityId : leg.counterpartyEntityId).toLowerCase() === (targetRole ? peer : self)
      && pull?.fullHash === registration.fullHash
      && pull.partialRoot === registration.partialRoot;
  });
  // An Entity forgets an order only when no chain accepts its reveal any more.
  if (!route) return true;
  const record = targetRole ? route.targetRegistryRecord : route.sourceRegistryRecord;
  return record?.fillRatio === registration.witness.fillRatio;
};
