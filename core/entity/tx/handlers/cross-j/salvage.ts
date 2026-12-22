import { haltRuntimeFailure } from "../../../../protocol/errors/failure-taxonomy";

import {
  decodeHashLadderBinary,
  verifyHashLadderBinary,
} from '../../../../protocol/htlc/hash-ladder';
import { getJurisdictionConfigName } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import type { EntityTxReducerResult } from '../../apply';
import type { HashLadderRegistration } from '../../../../jurisdiction/machine/batch';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { getEntityLeaderState } from '../../../consensus/leader';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { normalizeEntityRef } from '../../account-key';
import { toUnixMs, unixMsToUnixSFloor } from '../../../../protocol/units';
import { isCrossJurisdictionTerminalStatus } from '../../../../extensions/cross-j';
import { revealWitness } from '../../../../protocol/htlc/registry-slot';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';

type CrossJurisdictionSalvageTx = Extract<EntityTx, { type: 'crossJurisdictionSalvage' }>;

/**
 * Verify the ported reveal against the route's target-leg ladder commitment.
 *
 * The hash-ladder reveal is the single settlement authority for BOTH
 * jurisdictions. Off-chain fill progress is informational only (the hub saying
 * "matched X%" without secrets), so it may lag the actual fill and must never
 * veto a cryptographically verified reveal. The source chain verified this
 * material at registration time; this check is the local integrity assertion,
 * not a second authority.
 */
const verifySalvageFillRatio = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  routeId: string,
  binary: string,
  claimedFillRatio: number,
): number | null => {
  if (binary === '0x') {
    addMessage(state, `🌉 Cross-j reveal port ignored for ${routeId}: empty result`);
    return null;
  }
  const { targetPull } = route;
  if (!targetPull) {
    addMessage(state, `❌ Cross-j reveal port ${routeId} missing target pull`);
    return null;
  }
  let verifiedFillRatio: number;
  try {
    verifiedFillRatio = verifyHashLadderBinary({
      fullHash: targetPull.fullHash,
      partialRoot: targetPull.partialRoot,
    }, binary).fillRatio;
  } catch (error) {
    addMessage(state, `❌ Cross-j reveal port ${routeId} invalid pull binary: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  if (verifiedFillRatio <= 0) {
    addMessage(state, `🌉 Cross-j reveal port ignored for ${routeId}: zero fill`);
    return null;
  }
  if (verifiedFillRatio !== claimedFillRatio) {
    addMessage(state, `❌ Cross-j reveal port ${routeId} fill mismatch: claimed ${claimedFillRatio}, verified ${verifiedFillRatio}`);
    return null;
  }
  return verifiedFillRatio;
};

/**
 * Target-side reveal port. The hub cannot claim the Source leg on chain without publishing a portable proof there, and
 * this handler publishes the same proof for the Target leg. The registry takes it from anyone, so this Entity signs
 * nothing: a wallet, a watchtower and this Runtime may all send it, and the highest ratio wins.
 *
 * The first witness goes out at once. A hub that discloses higher ones step by step cannot make this Entity pay for
 * each step: a raise waits until the Source slot is closed, and only the highest one is sent.
 */
export const handleCrossJurisdictionSalvageEntityTx = async (
  entityState: EntityState,
  entityTx: CrossJurisdictionSalvageTx,
  mutableFrameState = false,
): Promise<EntityTxReducerResult> => {
  const { routeId, binary, fillRatio } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const claimedFillRatio = Math.floor(Number(fillRatio) || 0);
  if (!binary || claimedFillRatio <= 0) {
    addMessage(newState, `🌉 Cross-j reveal port ignored for ${routeId}: invalid result`);
    return { newState, outputs };
  }

  // This handler serves exactly one role: the target user of the named route.
  const self = normalizeEntityRef(newState.entityId);
  const routes = newState.crossJurisdictionSwaps;
  const route = routes?.get(routeId);
  if (!routes || !route || normalizeEntityRef(route.target?.counterpartyEntityId) !== self) {
    addMessage(newState, `🌉 Cross-j reveal port ${routeId} skipped: route not owned here`);
    return { newState, outputs };
  }
  const { sourcePull, targetPull } = route;
  if (!sourcePull || !targetPull) {
    // A route this entity owns without its pull commitments is mirror
    // corruption; porting against it would register garbage. Stay loud.
    throw haltRuntimeFailure("CROSS_J_REVEAL_PORT_PULLS_MISSING", `CROSS_J_REVEAL_PORT_PULLS_MISSING:${routeId}:${newState.entityId}`);
  }
  // Reliable delivery may outlive the route it was created for, and the registry refuses a reveal after the deadline.
  if (
    isCrossJurisdictionTerminalStatus(route.status)
    || unixMsToUnixSFloor(toUnixMs(newState.timestamp)) > targetPull.deadline
  ) return { newState, outputs };
  const verifiedFillRatio = verifySalvageFillRatio(newState, route, routeId, binary, claimedFillRatio);
  if (verifiedFillRatio === null) return { newState, outputs };
  if (verifiedFillRatio <= Math.max(route.targetRegistryFillRatio ?? 0, route.targetReveal?.fillRatio ?? 0)) {
    return { newState, outputs };
  }

  const jurisdictionName = getJurisdictionConfigName(newState.config.jurisdiction);
  const signerId = getEntityLeaderState(newState).activeValidatorId;
  if (!jurisdictionName || !signerId) throw new Error('CROSS_J_REVEAL_PORT_DOMAIN_MISSING');
  const writableRoute = getEntityCollectionValueForWrite(routes, routeId);
  if (!writableRoute) throw new Error('CROSS_J_REVEAL_PORT_ROUTE_MISSING');
  const witness = revealWitness(decodeHashLadderBinary(binary));
  const timestamp = writableRoute.targetReveal === undefined
    ? newState.timestamp
    : Math.max(newState.timestamp, (sourcePull.deadline + 1) * 1000);
  writableRoute.targetReveal = witness;
  const registration: HashLadderRegistration = {
    fullHash: targetPull.fullHash,
    partialRoot: targetPull.partialRoot,
    deadline: targetPull.deadline,
    witness,
  };
  return {
    newState,
    outputs,
    jOutputs: [{ jurisdictionName, jTxs: [{ type: 'hashLadderReveal', entityId: self, data: { registration, signerId }, timestamp }] }],
  };
};
