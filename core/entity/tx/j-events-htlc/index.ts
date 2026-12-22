import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import { ethers } from 'ethers';
import type {
  CrossJurisdictionRevealWitness,
  CrossJurisdictionSwapRoute,
} from '../../../types/cross-jurisdiction';
import type {
  AccountReplica,
  CrossJurisdictionDisputeRecovery,
} from '../../../types/account';
import type { EntityInput, EntityState } from '../../types';
import { addMessage } from '../../frame-events';
import { encodeHashLadderPartialBinary } from '../../../protocol/htlc/hash-ladder';
import {
  buildCrossJurisdictionPullReveal,
  CROSS_J_MAX_FILL_RATIO,
  deriveCrossJurisdictionPrivateSeed,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../extensions/cross-j';
import { revealWitness } from '../../../protocol/htlc/registry-slot';
import { createStructuredLogger, shortHash } from '../../../support/logger';
import { buildCrossJurisdictionEntityOutput, pushCrossJurisdictionEntityOutput } from './cross-j-outputs';
import { batchAddHashLadderRegistration, initJBatch } from '../../../jurisdiction/machine/batch';
import type { JEventAccountTx } from '../j-events-types';
import { compareStableText } from '../../../protocol/serialization';
import type { ProofBodyStruct } from '../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { findExactSignedProofBodyPull } from '../../../account/pull-registry-settlement';
import { hasInboundPayment } from '../../../books/pay/views';
import { armPaymentSecretAckTimeout } from '../../../books/pay/lifecycle';
import { toUnixMs, unixMsToUnixSFloor } from '../../../protocol/units';
import { getEntityCollectionValueForWrite } from '../../state/persistent-collection-map';
import {
  buildCurrentDisputeArgumentPlan,
  CLAUSE_EVALUATOR_ARGS_ABI_TYPE,
} from '../../../protocol/dispute/arguments';
import type { BookIntentSlotWriter } from '../../books/book-intents';

const jEventHtlcLog = createStructuredLogger('j.event.htlc');

type DisputeTransformerArgs = {
  secrets?: Array<string>;
};

const decodeStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return undefined;
  return [...value];
};

type TransformerSlotRef = string | { readonly transformerAddress: ethers.AddressLike };

function decodeClauseEvaluatorArgs(
  starterInitialArgumentsRaw: unknown,
  options?: {
    transformers?: readonly TransformerSlotRef[];
    canonicalClauseEvaluatorAddress?: string;
  },
): DisputeTransformerArgs | undefined {
  const starterInitialArguments = String(starterInitialArgumentsRaw || '0x');
  if (starterInitialArguments === '0x') return undefined;
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  let argArray: string[];
  try {
    const value = abiCoder.decode(['bytes[]'], starterInitialArguments)[0];
    const decoded = decodeStringArray(value);
    if (!decoded) return undefined;
    argArray = decoded;
  } catch {
    return undefined;
  }
  // When ProofBody.transformers + canonical ClauseEvaluator address are supplied,
  // inspect every ClauseEvaluator slot (multi-batch payment proofs put later
  // clauses in slots 1..N) while skipping subcontract slots. Without transformers,
  // only slot 0 can safely be assumed to belong to ClauseEvaluator.
  const evaluatorAddr = options?.canonicalClauseEvaluatorAddress?.toLowerCase();
  const transformers = options?.transformers;
  const indices: number[] = [];
  if (transformers && evaluatorAddr) {
    const count = Math.min(argArray.length, transformers.length);
    for (let index = 0; index < count; index += 1) {
      const entry = transformers[index];
      const rawAddr = typeof entry === 'string' ? entry : entry?.transformerAddress;
      if (typeof rawAddr === 'string' && rawAddr.toLowerCase() === evaluatorAddr) {
        indices.push(index);
      }
    }
  } else if (argArray.length > 0) {
    indices.push(0);
  }
  const collectedSecrets: string[] = [];
  for (const index of indices) {
    const deltaArgs = argArray[index];
    if (!deltaArgs || deltaArgs === '0x') continue;
    try {
      const decoded = abiCoder.decode(
        [CLAUSE_EVALUATOR_ARGS_ABI_TYPE],
        deltaArgs,
      )[0];
      if (typeof decoded !== 'object' || decoded === null) continue;
      const secrets = decodeStringArray(Reflect.get(decoded, 'secrets'));
      if (secrets) collectedSecrets.push(...secrets);
    } catch {
      // Optional dispute evidence is adversarial. Solidity treats malformed
      // arguments as empty, so the observer must reach the same result.
    }
  }
  return collectedSecrets.length > 0 ? { secrets: collectedSecrets } : undefined;
}

export function decodeDisputeStarterInitialSecrets(
  starterInitialArgumentsRaw: unknown,
  options?: {
    transformers?: readonly TransformerSlotRef[];
    canonicalClauseEvaluatorAddress?: string;
  },
): string[] {
  const secrets = new Set<string>();
  const decoded = decodeClauseEvaluatorArgs(starterInitialArgumentsRaw, options);
  for (const secret of decoded?.secrets || []) {
    if (ethers.isHexString(secret, 32)) {
      secrets.add(String(secret).toLowerCase());
    }
  }
  return Array.from(secrets);
}


export const isSourceRevealWindowExpired = (
  runtimeTimestampMs: number,
  deadlineSec: number,
): boolean => unixMsToUnixSFloor(toUnixMs(runtimeTimestampMs)) > deadlineSec;

/** The Source Hub's witness is on chain or in a batch. An operator who cleared the draft must see it queued again. */
export const isSourceRevealUnderway = (state: EntityState, route: CrossJurisdictionSwapRoute): boolean => {
  const { sourceReveal, sourcePull } = route;
  if (!sourceReveal || !sourcePull) return false;
  if ((route.sourceRegistryFillRatio ?? 0) >= sourceReveal.fillRatio) return true;
  const { batch, sentBatch } = state.jBatchState ?? {};
  return [batch, sentBatch?.batch].some(queued => queued?.hashLadderRegistrations.some(registration => (
    registration.fullHash === sourcePull.fullHash
    && registration.partialRoot === sourcePull.partialRoot
    && registration.deadline === sourcePull.deadline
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
    throw haltRuntimeFailure('CROSS_J_SOURCE_REVEAL_ROUTE_MISSING', `CROSS_J_SOURCE_REVEAL_ROUTE_MISSING:${routeId}`);
  }
  const { fullHash, partialRoot, deadline } = route.sourcePull;
  if (isSourceRevealWindowExpired(Number(state.timestamp), deadline)) return 'source-window-expired';
  const witness = (route.sourceReveal ??= revealWitness(decoded));
  if (isSourceRevealUnderway(state, route)) return 'already-queued';

  // The sent batch is immutable, but the next draft remains writable, and the
  // ACK of the sent one owns the next broadcast: latch the draft for it.
  const jBatchState = (state.jBatchState ??= initJBatch());
  batchAddHashLadderRegistration(jBatchState, { fullHash, partialRoot, deadline, witness });
  if (jBatchState.sentBatch) jBatchState.autoBroadcastDraft = true;
  return 'queued';
};

export type SourceHubClaimRegistration = {
  routeId: string;
  fillRatio: number;
  result: SourceRevealQueueResult;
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
): SourceHubClaimRegistration[] => {
  const self = String(state.entityId).toLowerCase();
  const counterparty = counterpartyId.toLowerCase();
  const claims: SourceHubClaimRegistration[] = [];
  const routes = [...(state.crossJurisdictionSwaps?.values() ?? [])]
    .sort((left, right) => compareStableText(left.orderId, right.orderId));
  for (const route of routes) {
    if (
      isCrossJurisdictionTerminalStatus(route.status)
      || !route.sourcePull
      || route.source.counterpartyEntityId.toLowerCase() !== self
      || route.source.entityId.toLowerCase() !== counterparty
      || !findExactSignedProofBodyPull(signedProofbody, route.sourcePull, canonicalClauseEvaluatorAddress)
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
 * Registry-event driven cross-j recovery. The hub cannot claim the source pull
 * on-chain without making the reveal publicly portable, so the source user hands
 * the same material to the target user, who registers it for the Target leg.
 * `routes` are the ones whose Source slot this event raised: a repeated or
 * smaller reveal emits nothing.
 */
export function queueCrossJurisdictionRevealPorts(
  state: EntityState,
  outputs: EntityInput[],
  routes: readonly CrossJurisdictionSwapRoute[],
  witness: CrossJurisdictionRevealWitness,
  blockNumber: number,
): number {
  const self = String(state.entityId || '').toLowerCase();
  const { fillRatio } = witness;
  const binary = fillRatio === CROSS_J_MAX_FILL_RATIO
    ? witness.fullSecret.toLowerCase()
    : encodeHashLadderPartialBinary(fillRatio, witness.reveals).toLowerCase();
  const batches = new Map<string, {
    entityId: string;
    signerId: string;
    txs: NonNullable<EntityInput['entityTxs']>;
  }>();
  for (const route of routes) {
    if (route.source.entityId.toLowerCase() !== self || isCrossJurisdictionTerminalStatus(route.status)) continue;
    const entityId = String(route.target.counterpartyEntityId || '').toLowerCase();
    const signerId = String(route.targetSignerId || '').toLowerCase();
    if (!entityId || !signerId) {
      throw haltRuntimeFailure("CROSS_J_REVEAL_PORT_LANE_MISSING", `CROSS_J_REVEAL_PORT_LANE_MISSING:${route.orderId}`);
    }
    const key = `${entityId}\0${signerId}`;
    const batch = batches.get(key) ?? { entityId, signerId, txs: [] };
    batch.txs.push({
      type: 'crossJurisdictionSalvage',
      data: {
        routeId: route.orderId,
        binary,
        fillRatio,
        sourceEntityId: route.source.entityId,
        sourceCounterpartyEntityId: route.source.counterpartyEntityId,
        observedAt: blockNumber,
      },
    });
    batches.set(key, batch);
  }
  for (const batch of [...batches.values()].sort((left, right) =>
    compareStableText(`${left.entityId}\0${left.signerId}`, `${right.entityId}\0${right.signerId}`),
  )) {
    outputs.push(buildCrossJurisdictionEntityOutput(batch.entityId, batch.signerId, batch.txs));
  }
  if (batches.size > 0) {
    addMessage(state, `🌉 Cross-j reveal observed: porting ratio ${fillRatio} to ${batches.size} target lane(s)`);
  }
  return batches.size;
}

type TargetRecoveryRoute = CrossJurisdictionSwapRoute & {
  targetPull: NonNullable<CrossJurisdictionSwapRoute['targetPull']>;
};

function findCrossJurisdictionRoutesForTargetDispute(
  state: EntityState,
  counterpartyId: string,
): TargetRecoveryRoute[] {
  const self = String(state.entityId || '').toLowerCase();
  const counterparty = String(counterpartyId || '').toLowerCase();
  return Array.from(state.crossJurisdictionSwaps?.values() ?? [])
    .filter((route): route is TargetRecoveryRoute =>
      String(route.target.counterpartyEntityId || '').toLowerCase() === self &&
      String(route.target.entityId || '').toLowerCase() === counterparty &&
      Boolean(route.targetPull) &&
      // Informational fill progress must not gate dispute recovery: a valid
      // on-chain reveal governs even when no local fill info ever arrived.
      !isCrossJurisdictionTerminalStatus(route.status),
    )
    .sort((left, right) => {
      const leftId = String(left.orderId || '');
      const rightId = String(right.orderId || '');
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    });
}

const targetUserFrozenPullIds = (
  state: EntityState,
  account: AccountReplica,
): string[] => {
  const self = String(state.entityId || '').toLowerCase();
  const side = self === String(account.state.leftEntity || '').toLowerCase()
    ? 'left'
    : self === String(account.state.rightEntity || '').toLowerCase()
      ? 'right'
      : null;
  if (!side) throw haltRuntimeFailure("CROSS_J_TARGET_ACCOUNT_ROLE_MISMATCH", `CROSS_J_TARGET_ACCOUNT_ROLE_MISMATCH:${state.entityId}`);
  const pullIds: string[] = [];
  const seen = new Set<string>();
  const plan = buildCurrentDisputeArgumentPlan(account);
  const sidePullIds = side === 'left' ? plan.leftPullIds : plan.rightPullIds;
  for (const pullId of sidePullIds) {
    if (!seen.has(pullId)) {
      seen.add(pullId);
      pullIds.push(pullId);
    }
  }
  return pullIds;
};

export type CrossJurisdictionTargetRecoveryPlan = {
  recovery: CrossJurisdictionDisputeRecovery;
  representativeRouteId: string;
};

const selectTargetRecoveryRoutes = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
): { routes: TargetRecoveryRoute[]; frozenPullIds: string[] } => {
  const candidates = findCrossJurisdictionRoutesForTargetDispute(state, counterpartyId);
  if (candidates.length === 0) return { routes: [], frozenPullIds: [] };
  const frozenPullIds = targetUserFrozenPullIds(state, account);
  const frozenSet = new Set(frozenPullIds);
  const routes = candidates
    .filter((route) => frozenSet.has(route.targetPull.pullId));
  return { routes, frozenPullIds };
};

export function planCrossJurisdictionTargetRecovery(
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  suppliedResults: Readonly<Record<string, string>>,
): CrossJurisdictionTargetRecoveryPlan | null {
  const { routes, frozenPullIds } = selectTargetRecoveryRoutes(
    state,
    account,
    counterpartyId,
  );
  const [firstRoute] = routes;
  if (!firstRoute) return null;
  const requiredSet = new Set(routes.map((route) => route.targetPull.pullId));
  const resultsByPullId: Record<string, string> = {};
  for (const [pullId, result] of Object.entries(suppliedResults)) {
    if (!requiredSet.has(pullId)) {
      throw haltRuntimeFailure("CROSS_J_TARGET_RECOVERY_RESULT_UNBOUND", `CROSS_J_TARGET_RECOVERY_RESULT_UNBOUND:${pullId}`);
    }
    resultsByPullId[pullId] = String(result || '0').toLowerCase();
  }
  // Port-wait recovery stays local. Sibling dispute fanout is a separate
  // EntityTx path (`crossJurisdictionForceSiblingDispute`): observing any
  // DisputeStarted on a route leg asks every sibling to start its own clock
  // (must-close — missing signer binder throws). A missing port holds the
  // finalization until the local disputeTimeout and no longer.
  return {
    representativeRouteId: firstRoute.orderId,
    recovery: {
      requiredPullIds: frozenPullIds.filter((pullId) => requiredSet.has(pullId)),
      resultsByPullId,
    },
  };
}

type SiblingDisputeTarget = {
  entityId: string;
  signerId: string;
  routeId: string;
};

/**
 * Map this entity's role on a route to the intra-runtime sibling that must
 * start its own dispute clock. Users fan out user↔user; hubs fan out hub↔hub.
 */
const siblingDisputeTargetForRoute = (
  route: CrossJurisdictionSwapRoute,
  self: string,
): SiblingDisputeTarget | null => {
  const sourceUser = String(route.source?.entityId || '').toLowerCase();
  const sourceHub = String(route.source?.counterpartyEntityId || '').toLowerCase();
  const targetHub = String(route.target?.entityId || '').toLowerCase();
  const targetUser = String(route.target?.counterpartyEntityId || '').toLowerCase();
  if (self === sourceUser) {
    const signerId = String(route.targetSignerId || '').toLowerCase();
    return signerId && targetUser ? { entityId: targetUser, signerId, routeId: route.orderId } : null;
  }
  if (self === targetUser) {
    const signerId = String(route.sourceSignerId || '').toLowerCase();
    return signerId && sourceUser ? { entityId: sourceUser, signerId, routeId: route.orderId } : null;
  }
  if (self === sourceHub) {
    const signerId = String(route.targetHubSignerId || '').toLowerCase();
    return signerId && targetHub ? { entityId: targetHub, signerId, routeId: route.orderId } : null;
  }
  if (self === targetHub) {
    const signerId = String(route.sourceHubSignerId || '').toLowerCase();
    return signerId && sourceHub ? { entityId: sourceHub, signerId, routeId: route.orderId } : null;
  }
  return null;
};

const routeTouchesDisputedAccount = (
  route: CrossJurisdictionSwapRoute,
  self: string,
  counterparty: string,
): boolean => {
  const sourceUser = String(route.source?.entityId || '').toLowerCase();
  const sourceHub = String(route.source?.counterpartyEntityId || '').toLowerCase();
  const targetHub = String(route.target?.entityId || '').toLowerCase();
  const targetUser = String(route.target?.counterpartyEntityId || '').toLowerCase();
  const sourceLeg =
    (self === sourceUser && counterparty === sourceHub) ||
    (self === sourceHub && counterparty === sourceUser);
  const targetLeg =
    (self === targetUser && counterparty === targetHub) ||
    (self === targetHub && counterparty === targetUser);
  return sourceLeg || targetLeg;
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
  observedAt?: number,
): number {
  const self = String(state.entityId || '').toLowerCase();
  const counterparty = String(counterpartyId || '').toLowerCase();
  if (!self || !counterparty) return 0;
  const batches = new Map<string, {
    entityId: string;
    signerId: string;
    txs: NonNullable<EntityInput['entityTxs']>;
  }>();
  const routes = state.crossJurisdictionSwaps;
  for (const route of routes?.values?.() ?? []) {
    if (isCrossJurisdictionTerminalStatus(route.status)) continue;
    if (!routeTouchesDisputedAccount(route, self, counterparty)) continue;
    if (!route.sourcePull || !route.targetPull) {
      if (route.status === 'intent' && !route.sourcePull && !route.targetPull) {
        // A persisted raw intent has no bilateral lock and therefore no sibling
        // clock to start. Authoritative Account dispute start cancels that
        // zero-exposure preparation instead of wedging J-event ingestion.
        // The committed leaf is sealed: claim the candidate's writable fork
        // before transitioning.
        const writable = Object.isFrozen(route) && routes
          ? getEntityCollectionValueForWrite(routes, route.orderId)
          : route;
        if (!writable) {
          throw haltRuntimeFailure(
            'CROSS_J_SIBLING_DISPUTE_ROUTE_FORK_MISSING',
            `CROSS_J_SIBLING_DISPUTE_ROUTE_FORK_MISSING:${route.orderId}`,
          );
        }
        transitionCrossJurisdictionRouteStatus(
          writable,
          'cancelled',
          Number(state.timestamp || 0),
        );
        continue;
      }
      throw haltRuntimeFailure("CROSS_J_SIBLING_DISPUTE_PULLS_MISSING", `CROSS_J_SIBLING_DISPUTE_PULLS_MISSING:${route.orderId}`);
    }
    const sibling = siblingDisputeTargetForRoute(route, self);
    if (!sibling) {
      // Must-close: a live non-terminal route with pulls that touches this
      // disputed Account must always resolve a sibling binder. Soft-skip left
      // the other leg's clock unstarted (silence→0 residual). Auth admission
      // already requires four signers — absence here is state corruption.
      throw haltRuntimeFailure("CROSS_J_SIBLING_DISPUTE_SIGNER_MISSING", `CROSS_J_SIBLING_DISPUTE_SIGNER_MISSING:${route.orderId}:self=${self}`);
    }
    const key = `${sibling.entityId}\0${sibling.signerId}`;
    const batch = batches.get(key) ?? {
      entityId: sibling.entityId,
      signerId: sibling.signerId,
      txs: [],
    };
    batch.txs.push({
      type: 'crossJurisdictionForceSiblingDispute',
      data: {
        routeId: sibling.routeId,
        observedCounterpartyEntityId: counterparty,
        ...(observedAt !== undefined ? { observedAt } : {}),
      },
    });
    batches.set(key, batch);
  }
  for (const batch of [...batches.values()].sort((left, right) =>
    compareStableText(`${left.entityId}\0${left.signerId}`, `${right.entityId}\0${right.signerId}`),
  )) {
    outputs.push(buildCrossJurisdictionEntityOutput(batch.entityId, batch.signerId, batch.txs));
  }
  if (batches.size > 0) {
    addMessage(
      state,
      `⚔️ Cross-j dispute observed vs ${counterparty.slice(-4)}: fanning out to ${batches.size} sibling lane(s)`,
    );
  }
  return batches.size;
}

export function refreshCrossJurisdictionTargetRecovery(
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  current: CrossJurisdictionDisputeRecovery,
): CrossJurisdictionTargetRecoveryPlan | null {
  const { routes } = selectTargetRecoveryRoutes(
    state,
    account,
    counterpartyId,
  );
  const required = new Set(routes.map((route) => route.targetPull.pullId));
  const retainedResults = Object.fromEntries(
    Object.entries(current.resultsByPullId)
      .filter(([pullId]) => required.has(pullId)),
  );
  return planCrossJurisdictionTargetRecovery(
    state,
    account,
    counterpartyId,
    retainedResults,
  );
}

function queueInboundResolvesByHashlock(
  newState: EntityState,
  accountTxs: JEventAccountTx[],
  hashlock: string,
  secret: string,
): number {
  let queued = 0;
  for (const [counterpartyId, account] of newState.accounts.entries()) {
    const weAreLeft = account.state.leftEntity === newState.entityId;
    for (const lock of account.state.locks.values()) {
      if (String(lock.hashlock).toLowerCase() !== hashlock) continue;
      const senderIsUs = (lock.senderIsLeft && weAreLeft) || (!lock.senderIsLeft && !weAreLeft);
      if (senderIsUs) continue;
      accountTxs.push({
        accountId: counterpartyId,
        tx: {
          type: 'htlc_resolve',
          data: {
            lockId: lock.lockId,
            outcome: 'secret' as const,
            secret,
          },
        },
      });
      queued++;
    }
  }
  return queued;
}

export function applyKnownHtlcSecret(
  newState: EntityState,
  accountTxs: JEventAccountTx[],
  outputs: EntityInput[],
  hashlockRaw: string,
  secretRaw: string,
  blockNumber: number,
  source: 'SecretRevealed' | 'DisputeStarted' | 'CounterDisputeRegistered' | 'DisputeFinalized',
  bookIntentSlot?: BookIntentSlotWriter,
): boolean {
  const hashlock = String(hashlockRaw).toLowerCase();
  const secret = String(secretRaw).toLowerCase();

  if (!bookIntentSlot) throw new Error('J_EVENT_BOOK_INTENT_SLOT_REQUIRED');
  const route = bookIntentSlot.getPaybookEntry(newState, hashlock);

  if (!route) {
    const recovered = queueInboundResolvesByHashlock(newState, accountTxs, hashlock, secret);
    if (recovered > 0) {
      addMessage(newState, `🔓 HTLC reveal observed: ${hashlock.slice(0, 10)}... | Block ${blockNumber}`);
      return true;
    }
    jEventHtlcLog.debug('htlc.secret_unknown', { source, hashlock: shortHash(hashlock) });
    return false;
  }

  const writableRoute = bookIntentSlot.getPaybookEntryForWrite(newState, hashlock);
  if (!writableRoute) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
  if (source === 'SecretRevealed') writableRoute.revealedOnChain = true;
  if (writableRoute.secret) {
    addMessage(newState, `🔓 HTLC reveal observed: ${hashlock.slice(0, 10)}... | Block ${blockNumber}`);
    return true;
  }
  writableRoute.secret = secret;

  if (writableRoute.pendingFee) {
    bookIntentSlot.addPaybookFees(newState, writableRoute.pendingFee);
    delete writableRoute.pendingFee;
  }

  if (hasInboundPayment(writableRoute)) {
    accountTxs.push({
      accountId: writableRoute.inboundEntity,
      tx: {
        type: 'htlc_resolve',
        data: {
          lockId: hashlock,
          outcome: 'secret' as const,
          secret,
        },
      },
    });
    armPaymentSecretAckTimeout(newState, writableRoute);
  } else if (writableRoute.crossJurisdictionRelay) {
    const relay = writableRoute.crossJurisdictionRelay;
    pushCrossJurisdictionEntityOutput(outputs, relay.targetEntityId, [{
        type: 'resolveHtlcLock',
        data: {
          counterpartyEntityId: relay.targetCounterpartyEntityId,
          lockId: relay.targetLockId,
          secret,
          crossJurisdictionRouteId: relay.routeId,
          description: `Cross-j ${relay.routeId} target claim ${relay.fillRatio}/${CROSS_J_MAX_FILL_RATIO}`,
        },
      }], relay.targetSignerId);
  }

  addMessage(newState, `🔓 HTLC reveal observed: ${hashlock.slice(0, 10)}... | Block ${blockNumber}`);
  return true;
}
