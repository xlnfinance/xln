import { halt } from '../processing/failures';

import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityInput, EntityState } from '../../types';
import { addMessage } from '../../frame-events';
import {
  buildCrossJurisdictionPullReveal,
  CROSS_J_MAX_FILL_RATIO,
  deriveCrossJurisdictionPrivateSeed,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../extensions/cross-j';
import { isCrossJSourceRevealLate } from '../../../extensions/cross-j/deadlines';
import { revealWitness } from '../../../protocol/htlc/registry-slot';
import { createStructuredLogger, shortHash } from '../../../support/logger';
import { sourceAccountOf } from './cross-jurisdiction-helpers';
import { awaitsCrossJurisdictionBookRemoval, buildCrossJurisdictionEntityOutput } from './cross-j-outputs';
import { batchAddHashLadderRegistration, initJBatch } from '../../../jurisdiction/machine/batch';
import type { AccountTxTarget } from '../handlers/account';
import { compareStableText } from '../../../protocol/serialization';
import type { ProofBodyStruct } from '../../../protocol/dispute/proof-body';
import { findExactSignedProofBodyPull } from '../../../account/pull-registry-settlement';
import { htlcSecret, settleRevealedPayment } from '../handlers/account/committed-htlc-followups';
import { toUnixMs, unixMsToUnixSFloor } from '../../../protocol/units';
import { getEntityCollectionValueForWrite } from '../../state/persistent-collection-map';
import type { BookIntentSlotWriter } from '../../books/book-intents';

const jEventHtlcLog = createStructuredLogger('j.event.htlc');

const isSourceWindowOver = (state: EntityState, route: CrossJurisdictionSwapRoute): boolean =>
  isCrossJSourceRevealLate(sourceAccountOf(state, route), unixMsToUnixSFloor(toUnixMs(state.timestamp)));

/** The Source Hub's witness is on chain or in a batch. */
export const isSourceRevealUnderway = (state: EntityState, route: CrossJurisdictionSwapRoute): boolean => {
  const { sourceReveal, sourcePull } = route;
  if (!sourceReveal || !sourcePull) return false;
  if ((route.sourceRegistryFillRatio ?? 0) >= sourceReveal.fillRatio) return true;
  const { batch, sentBatch, recoveryBatches } = state.jBatchState ?? {};
  return [batch, sentBatch?.batch, ...(recoveryBatches ?? [])].some(queued => queued?.hashLadderRegistrations.some(registration => (
    registration.fullHash === sourcePull.fullHash
    && registration.partialRoot === sourcePull.partialRoot
  )));
};

export type SourceRevealQueueResult = 'queued' | 'already-queued' | 'source-window-expired';

/**
 * The Source Hub discloses one ratio per ladder, ever: the digits of two witnesses combine into a third, larger ratio.
 * So the route keeps the first witness this Entity decided to publish, and a later fill never replaces it. A reveal
 * that someone else already carried here needs no second transaction.
 */
export const queueSourceReveal = (
  state: EntityState,
  routeId: string,
  decoded: Parameters<typeof revealWitness>[0],
): SourceRevealQueueResult => {
  if (!Number.isInteger(decoded.fillRatio) || decoded.fillRatio <= 0 || decoded.fillRatio > CROSS_J_MAX_FILL_RATIO) {
    throw new Error(`J_HASH_LADDER_FILL_RATIO_INVALID:${String(decoded.fillRatio)}`);
  }
  const routes = state.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, routeId);
  if (!route?.sourcePull) {
    throw halt('CROSS_J_SOURCE_REVEAL_ROUTE_MISSING', routeId);
  }
  const { fullHash, partialRoot } = route.sourcePull;
  if (isSourceWindowOver(state, route)) return 'source-window-expired';
  const witness = (route.sourceReveal ??= revealWitness(decoded));
  if (isSourceRevealUnderway(state, route)) return 'already-queued';

  // The sent batch is immutable, but the next draft remains writable, and the
  // ACK of the sent one owns the next broadcast: latch the draft for it.
  const jBatchState = (state.jBatchState ??= initJBatch());
  batchAddHashLadderRegistration(jBatchState, { fullHash, partialRoot, witness });
  if (jBatchState.sentBatch) jBatchState.autoBroadcastDraft = true;
  return 'queued';
};

/**
 * Queue every committed Source claim frozen by one Account dispute, at its exact committed ratio.
 *
 * A local starter must call this after installing its draft activeDispute. The registration leaves in the batch
 * before the start, and the contract counts one that is mined before its dispute.
 */
export const queueSourceHubClaimRegistrationsForAccount = (
  state: EntityState,
  counterpartyId: string,
  runtimeSeed: string | undefined,
  signedProofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): { routeId: string; fillRatio: number; result: SourceRevealQueueResult }[] => {
  const self = String(state.entityId).toLowerCase();
  const counterparty = counterpartyId.toLowerCase();
  const claims: ReturnType<typeof queueSourceHubClaimRegistrationsForAccount> = [];
  const routes = [...(state.crossJurisdictionSwaps?.values() ?? [])]
    .sort((left, right) => compareStableText(left.orderId, right.orderId));
  for (const route of routes) {
    if (
      isCrossJurisdictionTerminalStatus(route.status)
      || awaitsCrossJurisdictionBookRemoval(state.entityId, route)
      || !route.sourcePull
      || route.source.counterpartyEntityId.toLowerCase() !== self
      || route.source.entityId.toLowerCase() !== counterparty
      || !findExactSignedProofBodyPull(signedProofbody, route.sourcePull, 'source', canonicalClauseEvaluatorAddress)
    ) continue;
    const fillRatio = getCrossJurisdictionCommittedProofRatio(route);
    if (fillRatio <= 0) continue;
    const reveal = buildCrossJurisdictionPullReveal(
      route,
      fillRatio,
      deriveCrossJurisdictionPrivateSeed(runtimeSeed, route),
    );
    claims.push({ routeId: route.orderId, fillRatio, result: queueSourceReveal(state, route.orderId, reveal) });
  }
  return claims;
};

/**
 * The other leg of this order that must start its own dispute clock when this Entity's Account with `counterparty`
 * is disputed. Users fan out user↔user; hubs fan out hub↔hub. Undefined when the route does not use that Account.
 */
const siblingOfDisputedLeg = (
  route: CrossJurisdictionSwapRoute,
  self: string,
  counterparty: string,
): { entityId: string; signerId: string | undefined } | undefined => {
  const { source, target } = route;
  const parties = [
    { id: source.entityId, peer: source.counterpartyEntityId, sibling: target.counterpartyEntityId, signerId: route.targetSignerId },
    { id: target.counterpartyEntityId, peer: target.entityId, sibling: source.entityId, signerId: route.sourceSignerId },
    { id: source.counterpartyEntityId, peer: source.entityId, sibling: target.entityId, signerId: route.targetHubSignerId },
    { id: target.entityId, peer: target.counterpartyEntityId, sibling: source.counterpartyEntityId, signerId: route.sourceHubSignerId },
  ];
  const own = parties.filter(({ id }) => id.toLowerCase() === self);
  if (!own.some(({ peer }) => peer.toLowerCase() === counterparty)) return undefined;
  return own.map(({ sibling, signerId }) => ({ entityId: sibling.toLowerCase(), signerId: signerId?.toLowerCase() }))[0];
};

/**
 * Must-close sibling clock fanout.
 *
 * Different wall-clock T across chains is fine; equal bilateral delay *config*
 * is the prepare rule. What is not fine: soft-skipping a live route that lacks
 * a signer binder — that left one leg's dispute unstarted while the other
 * finalized (economic residual). Missing binder → throw SIGNER_MISSING.
 *
 * This must-close fanout targets a route sibling on the same Runtime cohort.
 * Runtime drains it inside the same candidate and one WAL commit. Topology
 * validation rejects a split sibling cohort before either leg can settle.
 */
export function queueCrossJurisdictionSiblingDisputeFanout(
  state: EntityState,
  outputs: EntityInput[],
  counterpartyId: string,
): number {
  const self = state.entityId.toLowerCase();
  const counterparty = counterpartyId.toLowerCase();
  const batches = new Map<string, { entityId: string; signerId: string; txs: EntityTx[] }>();
  const routes = state.crossJurisdictionSwaps;
  for (const route of routes?.values() ?? []) {
    if (isCrossJurisdictionTerminalStatus(route.status)) continue;
    const sibling = siblingOfDisputedLeg(route, self, counterparty);
    if (!sibling) continue;
    if (!route.sourcePull || !route.targetPull) {
      if (route.status !== 'intent' || route.sourcePull || route.targetPull) {
        throw halt('CROSS_J_SIBLING_DISPUTE_PULLS_MISSING', route.orderId);
      }
      // A persisted raw intent has no bilateral lock and therefore no sibling
      // clock to start. Authoritative Account dispute start cancels that
      // zero-exposure preparation instead of wedging J-event ingestion.
      // The committed leaf is sealed: claim the candidate's writable fork
      // before transitioning.
      const writable = Object.isFrozen(route) && routes
        ? getEntityCollectionValueForWrite(routes, route.orderId)
        : route;
      if (!writable) throw halt('CROSS_J_SIBLING_DISPUTE_ROUTE_FORK_MISSING', route.orderId);
      transitionCrossJurisdictionRouteStatus(writable, 'cancelled', state.timestamp);
      continue;
    }
    const { entityId, signerId } = sibling;
    // Must-close: a live non-terminal route with pulls that touches this
    // disputed Account must always resolve a sibling binder. Soft-skip left
    // the other leg's clock unstarted (silence→0 residual). Auth admission
    // already requires four signers — absence here is state corruption.
    if (!entityId || !signerId) throw halt('CROSS_J_SIBLING_DISPUTE_SIGNER_MISSING', `${route.orderId}:self=${self}`);
    const key = `${entityId}\0${signerId}`;
    const batch = batches.get(key) ?? { entityId, signerId, txs: [] };
    batch.txs.push({
      type: 'crossJurisdictionForceSiblingDispute',
      data: { routeId: route.orderId, observedCounterpartyEntityId: counterparty },
    });
    batches.set(key, batch);
  }
  for (const [, { entityId, signerId, txs }] of [...batches].sort(([left], [right]) => compareStableText(left, right))) {
    outputs.push(buildCrossJurisdictionEntityOutput(entityId, signerId, txs));
  }
  if (batches.size > 0) {
    addMessage(
      state,
      `⚔️ Cross-j dispute observed vs ${counterparty.slice(-4)}: fanning out to ${batches.size} sibling lane(s)`,
    );
  }
  return batches.size;
}

/** The secret pays every lock of a peer that waits for it, also when no payment record is left here. */
const resolvesOfInboundLocks = (state: EntityState, hashlock: string, secret: string): AccountTxTarget[] => {
  const resolves: AccountTxTarget[] = [];
  for (const [counterpartyId, { state: account }] of state.accounts.entries()) {
    const weAreLeft = account.leftEntity === state.entityId;
    for (const lock of account.locks.values()) {
      if (lock.hashlock.toLowerCase() !== hashlock || lock.senderIsLeft === weAreLeft) continue;
      resolves.push(htlcSecret(counterpartyId, lock.lockId, secret));
    }
  }
  return resolves;
};

export function applyKnownHtlcSecret(
  newState: EntityState,
  accountTxs: AccountTxTarget[],
  hashlockRaw: string,
  secretRaw: string,
  blockNumber: number,
  bookIntentSlot: BookIntentSlotWriter,
): boolean {
  const hashlock = hashlockRaw.toLowerCase();
  const secret = secretRaw.toLowerCase();
  if (!bookIntentSlot.getPaybookEntry(newState, hashlock)) {
    const recovered = resolvesOfInboundLocks(newState, hashlock, secret);
    if (recovered.length === 0) {
      jEventHtlcLog.debug('htlc.secret_unknown', { hashlock: shortHash(hashlock) });
      return false;
    }
    accountTxs.push(...recovered);
  } else {
    const route = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
    if (!route) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
    route.revealedOnChain = true;
    if (!route.secret) settleRevealedPayment(newState, accountTxs, route, hashlock, secret, bookIntentSlot);
  }
  addMessage(newState, `🔓 HTLC reveal observed: ${hashlock.slice(0, 10)}... | Block ${blockNumber}`);
  return true;
}
