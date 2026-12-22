import {
  buildStartedExitSwapArguments,
  captureDisputeStartedPreFreezeSwapFills,
  collectKnownProofBodyPaymentRevealSecrets,
  refreshDisputeSecretArguments,
  type PreFreezeSwapCandidate,
} from '../dispute-secret-arguments';
import type { EntityCandidateEffect, EntityInput, EntityState, HashToSign } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type { AccountReplica, RuntimeOverlayRecord } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { AccountConsensusContext } from '../../account/consensus/context';
import type { DisputeFinalizationEvidence, JurisdictionEvent, JurisdictionEventData } from '../../types/jurisdiction-events';
import type { ProofBodyStruct } from '../../protocol/dispute/proof-body';
import { prepareEntityTxState } from '../state-clone';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { getEntityCollectionValueForWrite } from '../state/persistent-collection-map';
import { addMessage } from '../frame-events';
import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { FailureDispositionError, haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import { cancelHook, scheduleHook } from '../scheduler';
import {
  releaseSubmittedDeposits,
  scrubDisputeFinalizationsForCounterparty,
  scrubDisputeStartsForCounterparty,
  scrubCounterDisputesForActiveStart,
  scrubCounterDisputesForCounterparty,
  scrubOpsSupersededByObservedCounter,
  scrubSettlementOpsForCounterparty,
  scrubSourceHashLadderRegistrationsForCounterparty,
} from './dispute-finalize-guards';
import { getJEventJurisdictionRef } from '../../jurisdiction/machine/event-observation';
import { verifyAccountSignature } from '../../account/crypto';
import { createDisputeProofHashWithNonce, hashProofBodyStruct } from '../../protocol/dispute/proof-builder';
import { requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import {
  assertDisputeProofBodyWithinContractLimits,
  batchAddCounterDispute,
  batchAddRevealSecret,
  cloneJBatch,
  editRecoveryBatches,
  initJBatch,
  supersedeSentBatch,
} from '../../jurisdiction/machine/batch';
import { canonicalizeProofBodyStruct, removeDisputedAccountOrdersFromBook } from './handlers/dispute';
import { replaceDisputeRecovery } from './handlers/dispute/shared';
import { createStructuredLogger, shortHash, shortId } from '../../support/logger';
import {
  applyKnownHtlcSecret,
  decodeDisputeStarterInitialSecrets,
  flushDeferredHashLadderReveals,
  ladderHashForPull,
  planCrossJurisdictionTargetRecovery,
  queueCrossJurisdictionRevealPorts,
  queueCrossJurisdictionSiblingDisputeFanout,
  queueSourceHubClaimRegistrationsForAccount,
  refreshCrossJurisdictionTargetRecovery,
} from './j-events-htlc';
import {
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../extensions/cross-j';
import { transitionTargetLegTerminal } from './handlers/account-cross-j-followups';
import { mergeJEventClaimOps } from './j-events-account';
import type { JEventApplyResult, JEventAccountTx } from './j-events-types';
import { adoptMinedBatch, applyHankoBatchProcessedEvent, queueLocalJBatchBroadcast } from './j-events-batch';
import {
  applyEntityRegistryActionCancelled,
  applyEntityRegistryActionExecuted,
} from './j-events-entity-registry-action';
import { foldJHistoryRoot } from '../../jurisdiction/machine/history-consensus';
import {
  finalizedJHistoryRoot,
  reconcileJEventRangeWithFinalizedState,
  type ReconciledJEventRange,
} from '../../jurisdiction/machine/local-history';
import { assertEntityFrameJRangeBudget } from '../../jurisdiction/machine/range-budget';
import { getEntityLeaderState } from '../consensus/leader';
import { advanceCertifiedBoardFinality } from '../../jurisdiction/machine/board-registry';
import { validateJEventRangeEnvelope } from '../../jurisdiction/machine/j-event-range-validation';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import type { AccountDisputeFinalityResult } from '../../account/settlement/j-finality';
import { createAccountDisputeFinalityInput, createAccountDisputeStartedInput } from '../../account/input';
import { applyCertifiedBoardJEvent } from './j-events-board';
import { applyAccountSettledJEvent } from './j-events-account-settled';
import {
  applyDebtJEvent,
  applyExternalWalletJEvent,
  applyReserveUpdatedJEvent,
  applySecretRevealedJEvent,
} from './j-events-observations';
import { requireBoundaryUint } from '../../protocol/boundary-validation';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS } from '../../protocol/units';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-runtime';
import {
  findExactSignedProofBodyPull,
  resolveFinalizedCrossJurisdictionRouteLeg,
  resolveFinalizedPullFillRatio,
  type HashLadderRegistryRecord,
} from '../../account/pull-registry-settlement';
import { selectFinalProof, verifyCounterProofIdentity } from './handlers/dispute/finalize-proof';
import { proofBodyRevealDeadline } from './handlers/dispute/start-admission';
import type { BookIntentSlotWriter } from '../books/book-intents';
import { retireDisputedLendingClaims } from '../../books/lend/lifecycle';

const jEventLog = createStructuredLogger('j.event');

// Mirror of Depository._disputeFinalizeInternal: finalization moves the Account
// nonce to the next dispute epoch base (ACCOUNT_NONCE_EPOCH_BITS = 40), saturating
// at the safe bound, so no proof signed before it can open another dispute.
const ACCOUNT_NONCE_EPOCH = 2 ** 40;
const nextAccountNonceEpoch = (settledNonce: number): number =>
  Math.min((Math.floor(settledNonce / ACCOUNT_NONCE_EPOCH) + 1) * ACCOUNT_NONCE_EPOCH, Number.MAX_SAFE_INTEGER);

const invalidateSettlementIntentAfterDisputeFinality = (
  state: EntityState,
  counterpartyId: string,
  accountResult: AccountDisputeFinalityResult,
): void => {
  const removedDeferred = state.deferredAccountProposals?.delete(counterpartyId) ?? false;
  if (
    accountResult.hadSettlementWorkspace ||
    removedDeferred ||
    accountResult.removedSettlementTxs > 0
  ) {
    addMessage(
      state,
      `🧹 Invalidated stale settlement intent after dispute finality with ${counterpartyId.slice(-4)}`,
    );
  }
};

const syncJBatchEntityNonceFromEvent = (
  state: EntityState,
  eventEntityId: string,
  localEntityId: string,
  batchNonce: number | undefined,
): void => {
  if (String(eventEntityId || '').toLowerCase() !== String(localEntityId || '').toLowerCase()) return;
  if (batchNonce === undefined || batchNonce <= 0 || !state.jBatchState) return;
  const current = state.jBatchState.entityNonce || 0;
  if (batchNonce > current) {
    state.jBatchState.entityNonce = batchNonce;
    addMessage(state, `↻ Synced J batch nonce from event (${current} → ${batchNonce})`);
  }
};

const retireSentBatchInvalidatedByDisputeFinality = (
  state: EntityState,
  counterpartyId: string,
  postEpochNonce: number,
): number => {
  const jBatchState = state.jBatchState;
  const sentBatch = jBatchState?.sentBatch;
  if (!jBatchState || !sentBatch) return 0;
  const remainingBatch = cloneJBatch(sentBatch.batch);
  const removed = scrubDisputeFinalizationsForCounterparty(remainingBatch, counterpartyId)
    + scrubCounterDisputesForCounterparty(remainingBatch, counterpartyId)
    + scrubSourceHashLadderRegistrationsForCounterparty(remainingBatch, counterpartyId)
    + scrubSettlementOpsForCounterparty(remainingBatch, state.entityId, counterpartyId, {
      maxNonce: postEpochNonce,
    }).removed;
  if (removed === 0) return 0;

  // The editable draft and recovered sent remainder are independently valid
  // batches. Keep them separate: blindly merging can exceed contract limits
  // and reject the authoritative finality event itself.
  supersedeSentBatch(jBatchState, remainingBatch);
  return removed;
};

export const sentBatchOwnsDisputeFinalityAck = (
  state: EntityState,
  counterpartyId: string,
  initialProofbodyHash: string,
  batchNonce: number | undefined,
): boolean => {
  const sent = state.jBatchState?.sentBatch;
  if (
    !sent || batchNonce === undefined || !Number.isSafeInteger(batchNonce)
    || batchNonce <= 0 || sent.entityNonce !== batchNonce
  ) return false;
  const counterparty = normalizeEntityId(counterpartyId);
  const initialHash = String(initialProofbodyHash || '').toLowerCase();
  return sent.batch.disputeFinalizations.some(finalization =>
    normalizeEntityId(finalization.counterentity) === counterparty
    && String(finalization.initialProofbodyHash || '').toLowerCase() === initialHash
  );
};

const retireSentBatchInvalidatedByDisputeStart = (
  env: EntityRuntimeContext,
  state: EntityState,
  counterpartyId: string,
  initialProofbodyHash: string,
): number => {
  const jBatchState = state.jBatchState;
  const sentBatch = jBatchState?.sentBatch;
  if (!jBatchState || !sentBatch) return 0;
  const remainingBatch = cloneJBatch(sentBatch.batch);
  const settlementScrub = scrubSettlementOpsForCounterparty(
    remainingBatch,
    state.entityId,
    counterpartyId,
    { includeDeposits: true },
  );
  const removed = scrubDisputeStartsForCounterparty(remainingBatch, counterpartyId)
    + scrubCounterDisputesForActiveStart(remainingBatch, counterpartyId, initialProofbodyHash)
    + settlementScrub.removed;
  if (removed === 0) return 0;

  // The competing start is already final, so this sealed transaction can only
  // revert with E6. Requeue every still-valid operation, especially the Target
  // registration whose lazy authority is the newly active exact ProofBody.
  supersedeSentBatch(jBatchState, remainingBatch);
  releaseSubmittedDeposits(env, state, settlementScrub.droppedDeposits);
  return removed;
};

const retireSentBatchSupersededByCounterDispute = (
  state: EntityState,
  counterpartyId: string,
  observedNonce: number,
  observedProposerIsLeft: boolean,
  observedProofbodyHash: string,
): number => {
  const jBatchState = state.jBatchState;
  const sentBatch = jBatchState?.sentBatch;
  if (!jBatchState || !sentBatch) return 0;
  const remainingBatch = cloneJBatch(sentBatch.batch);
  const removed = scrubOpsSupersededByObservedCounter(
    remainingBatch,
    counterpartyId,
    observedNonce,
    observedProposerIsLeft,
    observedProofbodyHash,
    true,
  );
  if (removed === 0) return 0;
  supersedeSentBatch(jBatchState, remainingBatch);
  return removed;
};

type AppliedJRange = {
  state: EntityState;
  accountTxs: JEventAccountTx[];
  outputs: EntityInput[];
  hashesToSign: HashToSign[];
  dirtyAccounts: Set<string>;
  storageChanges: RuntimeOverlayRecord[];
  certifiedPrefixRoot: string;
};

const applyJRangeBlocks = async (
  entityState: EntityState,
  range: Extract<ReconciledJEventRange, { kind: 'suffix' }>,
  jurisdictionRef: string,
  env: EntityRuntimeContext,
  accountConsensusContext: AccountConsensusContext,
  candidateEffects: EntityCandidateEffect[],
  mutableFrameState: boolean,
  bookIntentSlot?: BookIntentSlotWriter,
): Promise<AppliedJRange> => {
  let state = prepareEntityTxState(entityState, mutableFrameState);
  const applied: AppliedJRange = {
    state,
    accountTxs: [],
    outputs: [],
    hashesToSign: [],
    dirtyAccounts: new Set(),
    storageChanges: [],
    certifiedPrefixRoot: finalizedJHistoryRoot(entityState),
  };
  for (const block of range.blocks) {
    applied.certifiedPrefixRoot = foldJHistoryRoot(applied.certifiedPrefixRoot, [{
      jurisdictionRef,
      jHeight: block.blockNumber,
      jBlockHash: block.blockHash,
      eventsHash: block.eventsHash,
      ...(block.disputeFinalizationEvidenceHash
        ? { disputeFinalizationEvidenceHash: block.disputeFinalizationEvidenceHash }
        : {}),
    }]);
    state.lastFinalizedJHeight = block.blockNumber;
    // Every event of a transaction is judged against the batch that was mined, not against its replacement.
    for (const event of block.events) adoptMinedBatch(state, event);
    const pendingSent = state.jBatchState?.sentBatch;
    const ownSentBatchWillAck = Boolean(pendingSent && block.events.some(ev =>
      ev.type === 'HankoBatchProcessed'
      && String(ev.data.entityId).toLowerCase() === state.entityId.toLowerCase()
      && Number(ev.data.nonce) === Number(pendingSent.entityNonce)
      && String(ev.data.batchHash).toLowerCase() === pendingSent.batchHash.toLowerCase(),
    ));
    for (const event of block.events) {
      const result = await applyFinalizedJEvent(
        state,
        event,
        env,
        accountConsensusContext,
        block.disputeFinalizationEvidence ?? [],
        candidateEffects,
        true,
        bookIntentSlot,
        ownSentBatchWillAck,
      );
      state = applied.state = result.newState;
      applied.accountTxs.push(...result.accountTxs);
      applied.outputs.push(...result.outputs);
      if (result.hashesToSign) applied.hashesToSign.push(...result.hashesToSign);
      if (result.storageChanges) applied.storageChanges.push(...result.storageChanges);
      for (const accountId of result.dirtyAccounts) applied.dirtyAccounts.add(accountId);
    }
  }
  return applied;
};

const commitJRangeFinality = (
  entityState: EntityState,
  state: EntityState,
  range: Extract<ReconciledJEventRange, { kind: 'suffix' }>,
  jurisdictionRef: string,
  signerId: string,
  signature: string,
): EntityState => {
  state.lastFinalizedJHeight = range.scannedThroughHeight;
  state.jHistoryFinality = {
    jurisdictionRef,
    baseHeight: range.baseHeight,
    finalizedThroughHeight: range.scannedThroughHeight,
    tipBlockHash: range.tipBlockHash,
    eventHistoryRoot: range.eventHistoryRoot,
    proposerSignerId: signerId,
    proposerSignature: signature,
    entityHeight: entityState.height + 1,
  };
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new Error('CERTIFIED_BOARD_ENTITY_JURISDICTION_MISSING');
  state.certifiedBoardState = advanceCertifiedBoardFinality(
    state.certifiedBoardState,
    jurisdiction,
    range.scannedThroughHeight,
    range.tipBlockHash,
    range.eventHistoryRoot,
  );
  return state;
};

export const applyJEvent = async (
  entityState: EntityState,
  data: JurisdictionEventData,
  env: EntityRuntimeContext,
  accountConsensusContext: AccountConsensusContext,
  candidateEffects: EntityCandidateEffect[] = [],
  mutableFrameState = false,
  bookIntentSlot?: BookIntentSlotWriter,
  authorizedBoardHandoverConfig?: EntityState['config'],
  authorizedBoardHandoverLeaderState?: NonNullable<EntityState['leaderState']>,
): Promise<JEventApplyResult> => {
  if (Boolean(authorizedBoardHandoverConfig) !== Boolean(authorizedBoardHandoverLeaderState)) {
    throw new Error('BOARD_HANDOVER_LEADER_STATE_REQUIRED');
  }
  const leaderViewState =
    authorizedBoardHandoverConfig && authorizedBoardHandoverLeaderState
      ? {
          ...entityState,
          config: authorizedBoardHandoverConfig,
          leaderState: authorizedBoardHandoverLeaderState,
        }
      : entityState;
  const activeProposerId = normalizeEntityRef(getEntityLeaderState(leaderViewState).activeValidatorId);
  // Reject unauthorized senders before canonicalizing attacker-controlled bytes.
  // Active proposers still pass the exact same aggregate frame budget below.
  assertEntityFrameJRangeBudget([{ type: 'j_event', data }]);
  const expectedJurisdictionRef = getJEventJurisdictionRef(entityState.config.jurisdiction);
  const validated = validateJEventRangeEnvelope({
    entityId: entityState.entityId,
    expectedJurisdictionRef,
    activeProposerId,
    data,
    verifySignature: (signerId, digest, signature) =>
      verifyAccountSignature(env, signerId, digest, signature),
  });
  if (!validated.ok) {
    if (validated.code === 'J_RANGE_PROPOSER_SIGNATURE_INVALID') {
      throw haltRuntimeFailure(
        'J_EVENT_PROPOSER_SIGNATURE_INVALID',
        `j_event rejected: invalid proposer signature for ${normalizeEntityRef(data.from)}`,
      );
    }
    throw haltRuntimeFailure('J_EVENT_RANGE_REJECTED', `j_event rejected: ${validated.code}`);
  }
  const { signerId, jurisdictionRef, data: canonicalData } = validated.range;
  const { signature } = canonicalData;
  // Authenticate before classifying a fully stale delivery as a no-op. The
  // current Entity head is sufficient: already-applied linked-list history is
  // never replayed or consulted as authority.
  const reconciled = reconcileJEventRangeWithFinalizedState(entityState, canonicalData);

  if (reconciled.kind === 'noop') {
    return { newState: entityState, accountTxs: [], outputs: [], dirtyAccounts: [] };
  }
  const applied = await applyJRangeBlocks(
    entityState,
    reconciled,
    jurisdictionRef,
    env,
    accountConsensusContext,
    candidateEffects,
    mutableFrameState,
    bookIntentSlot,
  );
  if (applied.certifiedPrefixRoot !== reconciled.eventHistoryRoot) {
    throw new Error(
      `J_HISTORY_FINALITY_ROOT_CORRUPTION:` +
      `expected=${applied.certifiedPrefixRoot}:certified=${reconciled.eventHistoryRoot}`,
    );
  }
  const state = commitJRangeFinality(
    entityState,
    applied.state,
    reconciled,
    jurisdictionRef,
    signerId,
    signature,
  );
  mergeJEventClaimOps(applied.accountTxs);
  jEventLog.info('history.finalized_by_entity', {
    range: `${reconciled.baseHeight + 1}-${reconciled.scannedThroughHeight}`,
    eventBlocks: reconciled.blocks.length,
    root: shortHash(reconciled.eventHistoryRoot),
    proposer: shortId(signerId),
  });
  return {
    newState: state,
    accountTxs: applied.accountTxs,
    outputs: applied.outputs,
    dirtyAccounts: [...applied.dirtyAccounts],
    ...(applied.hashesToSign.length > 0 ? { hashesToSign: applied.hashesToSign } : {}),
    ...(applied.storageChanges.length > 0 ? { storageChanges: applied.storageChanges } : {}),
  };
};

export type FinalizedJEventContext = {
  entityState: EntityState;
  newState: EntityState;
  event: JurisdictionEvent;
  env: EntityRuntimeContext;
  accountConsensusContext: AccountConsensusContext;
  blockNumber: number;
  transactionHash: string;
  accountTxs: JEventAccountTx[];
  outputs: EntityInput[];
  dirtyAccounts: Set<string>;
  storageChanges: RuntimeOverlayRecord[];
  bookIntentSlot?: BookIntentSlotWriter;
};

type DisputeAccountContext = {
  senderStr: string;
  counterentityStr: string;
  entityIdNorm: string;
  candidateCounterpartyId: string;
  counterpartyId: string;
  account: AccountReplica | undefined;
};

const normalizeEntityId = (id: unknown): string => String(id).toLowerCase();

function resolveDisputeAccountContext(
  state: EntityState,
  sender: string,
  counterentity: string,
): DisputeAccountContext {
  const senderStr = normalizeEntityId(sender);
  const counterentityStr = normalizeEntityId(counterentity);
  const entityIdNorm = normalizeEntityId(state.entityId);
  const candidateCounterpartyId = senderStr === entityIdNorm ? counterentityStr : senderStr;
  const counterpartyId = candidateCounterpartyId;
  const account = getEntityAccountForWrite(state.accounts, counterpartyId);
  return {
    senderStr,
    counterentityStr,
    entityIdNorm,
    candidateCounterpartyId,
    counterpartyId,
    account,
  };
}

const normalizeFinalProofbodyHash = (value: unknown, counterpartyId: string): string => {
  const hash = String(value || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) {
    throw haltRuntimeFailure("J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH_INVALID", `J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH_INVALID:${counterpartyId}:${hash || 'missing'}`);
  }
  return hash;
};

const requireOnchainProofBodyEvidence = (
  account: AccountReplica,
  rawProofbody: ProofBodyStruct,
  finalProofbodyHashRaw: unknown,
  counterpartyId: string,
  context: string,
): { finalProofbodyHash: string; proofbody: ProofBodyStruct; tokenIds: number[] } => {
  const finalProofbodyHash = normalizeFinalProofbodyHash(finalProofbodyHashRaw, counterpartyId);
  let proofbody: ProofBodyStruct;
  let computedHash: string;
  try {
    proofbody = canonicalizeProofBodyStruct(
      rawProofbody,
      account.state.leftEntity,
      account.state.rightEntity,
      context,
    );
    assertDisputeProofBodyWithinContractLimits(proofbody, context);
    computedHash = hashProofBodyStruct(proofbody).toLowerCase();
  } catch (error) {
    if (error instanceof FailureDispositionError) throw error;
    throw haltRuntimeFailure("J_EVENT_DISPUTE_FINAL_PROOFBODY_INVALID", `J_EVENT_DISPUTE_FINAL_PROOFBODY_INVALID:${counterpartyId}:${finalProofbodyHash}`, error);
  }
  if (computedHash !== finalProofbodyHash) {
    throw haltRuntimeFailure("J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH_MISMATCH", `J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH_MISMATCH:${counterpartyId}:${finalProofbodyHash}:${computedHash}`);
  }
  const tokenIds = proofbody.tokenIds.map((value, index) => {
    const tokenId = Number(BigInt(value));
    if (!Number.isSafeInteger(tokenId) || tokenId < 0) {
      throw haltRuntimeFailure("J_EVENT_DISPUTE_FINAL_TOKEN_ID_INVALID", `J_EVENT_DISPUTE_FINAL_TOKEN_ID_INVALID:${counterpartyId}:${index}:${String(value)}`);
    }
    return tokenId;
  });
  return { finalProofbodyHash, proofbody, tokenIds };
};

type DisputeStartedEventData = {
  sender: string;
  counterentity: string;
  nonce: string;
  proposerIsLeft: boolean;
  proofbodyHash: string;
  starterInitialArguments: string;
  starterCounterArguments: string;
  starterCounterProofCommitment: string;
  initialProofbody: ProofBodyStruct;
  watchSeed?: unknown;
  batchNonce?: number;
  disputeTimeout?: number;
  disputeStartTimestamp?: number;
  leftResponseSeconds?: number;
  rightResponseSeconds?: number;
  jNonce?: unknown;
};

type StartedDispute = {
  counterpartyId: string;
  weAreStarter: boolean;
  starterInitialArguments: string;
  starterCounterArguments: string;
  disputeTimeout: UnixS;
  counterProofQueued: boolean;
  initialProofbody: ProofBodyStruct;
  canonicalClauseEvaluatorAddress: string;
};

const queueSelectedCounterProof = (
  context: FinalizedJEventContext,
  account: AccountReplica,
  counterpartyId: string,
): 'queued' | 'missed' | 'none' => {
  const active = account.activeDispute;
  if (!active) return 'none';
  const callerIsLeft = account.state.leftEntity.toLowerCase() === context.newState.entityId.toLowerCase();
  const callerIsStarter = callerIsLeft === active.startedByLeft;
  if (
    callerIsStarter
    || !account.counterpartyDisputeProofHanko
    || account.counterpartyDisputeProofHanko === '0x'
    || account.counterpartyDisputeProofNonce === undefined
    || !account.counterpartyDisputeProofBodyHash
  ) return 'none';
  // Rust order (ingress.rs queue_counter_pull): only a counter that outranks
  // the started body is ours to submit. Otherwise the chain's body may be our
  // own unACKed frame, which selectFinalProof cannot rebuild from state.
  const counterNonce = account.counterpartyDisputeProofNonce;
  if (
    counterNonce < active.initialNonce
    || (
      counterNonce === active.initialNonce
      && (account.counterpartyDisputeProofProposerIsLeft !== true || active.initialProposerIsLeft)
    )
  ) return 'none';
  const selection = selectFinalProof(
    context.entityState,
    context.newState,
    account,
    counterpartyId,
    context.env,
  );
  if (!selection?.shouldUseCounterProof) return 'none';
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(
    context.env.state,
    account.state,
  );
  if (proofBodyRevealDeadline(selection.finalProofbody, clauseEvaluator) === undefined) return 'none';
  verifyCounterProofIdentity(context.newState, account, counterpartyId, selection);
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(context.newState.timestamp || 0)));
  if (nowSec >= active.disputeTimeout) {
    // Missing the signed response period is an economic outcome, not a reason
    // to reject the authoritative DisputeStarted J event and halt the replica.
    addMessage(
      context.newState,
      `❌ Counter-proof ${selection.finalNonce} missed T=${active.disputeTimeout}`,
    );
    jEventLog.error('counter_dispute.deadline_missed', {
      counterparty: shortId(counterpartyId),
      finalNonce: selection.finalNonce,
      nowSec,
      timeoutSec: active.disputeTimeout,
    });
    return 'missed';
  }
  context.newState.jBatchState ??= initJBatch();
  batchAddCounterDispute(context.newState.jBatchState, {
    counterentity: counterpartyId,
    initialNonce: active.initialNonce,
    initialProofbodyHash: active.initialProofbodyHash,
    counterNonce: selection.finalNonce,
    proposerIsLeft: selection.proposerIsLeft,
    counterProofbody: selection.finalProofbody,
    sig: selection.finalizeSig,
  });
  // The selected proof is already authenticated locally and the registry
  // write is processed after counterDisputes in the same processBatch. Queue
  // its Source evidence now: waiting for CounterDisputeRegistered would let a
  // valid counter-proof consume the Hub's shorter Source window before the
  // first immutable registry write can be mined.
  queueSourceHubClaimRegistration(
    context,
    counterpartyId,
    selection.finalProofbody,
    clauseEvaluator,
  );
  addMessage(
    context.newState,
    `🛡️ Locked newer state N${selection.finalNonce} before dispute T`,
  );
  return 'queued';
};

const retireStartedDisputeBatchOps = (
  env: EntityRuntimeContext,
  state: EntityState,
  counterpartyId: string,
  initialProofbodyHash: string,
  weAreStarter: boolean,
): number => {
  const jBatchState = state.jBatchState;
  const scrubStart = (batch: NonNullable<EntityState['jBatchState']>['batch']): number => {
    const settlement = scrubSettlementOpsForCounterparty(
      batch,
      state.entityId,
      counterpartyId,
      { includeDeposits: true },
    );
    releaseSubmittedDeposits(env, state, settlement.droppedDeposits);
    return scrubDisputeStartsForCounterparty(batch, counterpartyId)
      + scrubCounterDisputesForActiveStart(batch, counterpartyId, initialProofbodyHash)
      + settlement.removed;
  };
  const removedDraft = jBatchState
    ? scrubStart(jBatchState.batch) + editRecoveryBatches(jBatchState, scrubStart)
    : 0;
  const counterpartyKey = counterpartyId.toLowerCase();
  const proofKey = initialProofbodyHash.toLowerCase();
  const observedStartIsInOwnSentBatch = weAreStarter && Boolean(
    state.jBatchState?.sentBatch?.batch.disputeStarts.some(start =>
      String(start.counterentity || '').toLowerCase() === counterpartyKey
      && String(start.proofbodyHash || '').toLowerCase() === proofKey
    ),
  );
  // Keep a matching locally-originated sent batch until HankoBatchProcessed
  // acknowledges the whole transaction. Any competing start — including one
  // sent by our Entity with a different valid proof — makes every local start
  // for this Account fail E6. Independent reveal registrations remain valid
  // and are preserved while the start is retired deterministically.
  const removedSent = observedStartIsInOwnSentBatch
    ? 0
    : retireSentBatchInvalidatedByDisputeStart(
      env,
      state,
      counterpartyId,
      initialProofbodyHash,
    );
  const removed = removedDraft + removedSent;
  if (removed === 0) return 0;
  jEventLog.info('dispute_started.stale_batch_ops_removed', {
    counterparty: shortId(counterpartyId),
    removedDraft,
    removedSent,
  });
  addMessage(
    state,
    `🧹 Removed ${removed} stale dispute-start op(s) for ${counterpartyId.slice(-4)}`,
  );
  return removedSent;
};

const applyStartedDisputeAccountInput = async (
  context: FinalizedJEventContext,
  account: AccountReplica,
  entityIdNorm: string,
  senderStr: string,
  counterpartyId: string,
  data: DisputeStartedEventData,
): Promise<void> => {
  const initialNonce = requireBoundaryUint(data.nonce, 'J_EVENT_DISPUTE_NONCE_INVALID');
  const jNonce = requireBoundaryUint(
    data.jNonce ?? data.nonce,
    'J_EVENT_DISPUTE_J_NONCE_INVALID',
  );
  const accountInput = createAccountDisputeStartedInput(account.state, entityIdNorm, {
    kind: 'dispute_started',
    starterEntityId: senderStr,
    initialProofbodyHash: String(data.proofbodyHash),
    initialNonce,
    initialProposerIsLeft: data.proposerIsLeft,
    disputeTimeout: toUnixS(Number(data.disputeTimeout)),
    disputeStartTimestamp: toUnixS(Number(data.disputeStartTimestamp)),
    leftResponseSeconds: requireBoundaryUint(
      data.leftResponseSeconds,
      'J_EVENT_DISPUTE_LEFT_RESPONSE_SECONDS_INVALID',
    ),
    rightResponseSeconds: requireBoundaryUint(
      data.rightResponseSeconds,
      'J_EVENT_DISPUTE_RIGHT_RESPONSE_SECONDS_INVALID',
    ),
    jNonce,
    starterInitialArguments: data.starterInitialArguments || '0x',
    starterCounterArguments: data.starterCounterArguments || '0x',
    starterCounterProofCommitment: data.starterCounterProofCommitment,
    observedBlockNumber: Number(context.blockNumber || 0),
    ...(data.batchNonce !== undefined ? { batchNonce: data.batchNonce } : {}),
  });
  if (accountInput.finality.kind !== 'dispute_started') {
    throw new Error(`ACCOUNT_DISPUTE_STARTED_INPUT_KIND:${accountInput.finality.kind}`);
  }
  applyEntityAccountEnvelopeUpdate(context.env, counterpartyId, account, {
    type: 'applyDisputeStarted',
    finality: accountInput.finality,
  });
};

// The certified event supplies the exact body selected by the chain. Match the
// pending proposal's nonce/role/body tuple in this Account's fixed domain before
// freeze clears it. Bob can withhold the ACK and then disappear: Alice must keep
// the exit bytes in Entity J-batch consensus, never Account state or a watcher
// cache. Do not pair the committed N7 state's positional arguments with N8.
const matchesPendingDispute = (account: AccountReplica, data: DisputeStartedEventData): boolean => {
  const pending = account.pendingAccountInput?.proposal.disputeHanko;
  return pending !== undefined
    && pending.proofNonce === Number(data.nonce)
    && pending.proposerIsLeft === data.proposerIsLeft
    && pending.proofBodyHash.toLowerCase() === data.proofbodyHash.toLowerCase()
    && pending.hash.toLowerCase() === createDisputeProofHashWithNonce(
      account.state, data.proofbodyHash, account.state.domain, Number(data.nonce), data.proposerIsLeft,
    ).toLowerCase();
};

/** `outranked`: we hold a newer state, so accepting the started body before T would give away the difference. */
const queueStartedProposalExit = (
  context: FinalizedJEventContext,
  account: AccountReplica,
  counterpartyId: string,
  initialProofbody: ProofBodyStruct,
  outranked: boolean,
  preFreezeSwapFills: readonly PreFreezeSwapCandidate[],
): void => {
  const active = account.activeDispute;
  if (!active) throw new Error(`DISPUTE_EXIT_ACTIVE_MISSING:${counterpartyId}`);
  const state = context.newState;
  state.jBatchState ??= initJBatch();
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(context.env.state, account.state);
  const revealDeadline = proofBodyRevealDeadline(initialProofbody, clauseEvaluator);
  const callerIsLeft = account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase();
  const callerIsStarter = callerIsLeft === active.startedByLeft;
  const baseSubmitAt = revealDeadline !== undefined ? Math.max(active.disputeTimeout, revealDeadline) + 1 : active.disputeTimeout;
  const nonStarterGrace = callerIsStarter && revealDeadline !== undefined
    ? (active.startedByLeft
        ? Number(initialProofbody.rightResponseSeconds || 0)
        : Number(initialProofbody.leftResponseSeconds || 0))
    : 0;
  const submitNotBeforeTimestamp = baseSubmitAt + nonStarterGrace;
  const swapArgs = callerIsStarter
    ? '0x'
    : buildStartedExitSwapArguments(initialProofbody, clauseEvaluator, callerIsLeft, preFreezeSwapFills);
  state.jBatchState.batch.disputeFinalizations.push({
    counterentity: counterpartyId,
    initialNonce: active.initialNonce,
    finalNonce: active.initialNonce,
    proposerIsLeft: active.initialProposerIsLeft,
    initialProofbodyHash: active.initialProofbodyHash,
    finalProofbody: initialProofbody,
    starterArguments: active.starterInitialArguments,
    otherArguments: callerIsStarter ? '0x' : refreshDisputeSecretArguments(
      initialProofbody,
      swapArgs,
      hashlock => (context.bookIntentSlot
        ? context.bookIntentSlot.getPaybookEntry(state, hashlock)
        : state.paybook.entries.get(hashlock)),
      counterpartyId,
      clauseEvaluator,
    ),
    sig: '0x',
    startedByLeft: active.startedByLeft,
    cooperative: false,
    ...(revealDeadline !== undefined || callerIsStarter || outranked ? { submitNotBeforeTimestamp } : {}),
  });
  // The existing deadline hook drains this draft; no pending candidate survives.
};

const initializeStartedDispute = async (
  context: FinalizedJEventContext,
  data: DisputeStartedEventData,
): Promise<StartedDispute | null> => {
  const { newState, env, dirtyAccounts } = context;
  const { sender, counterentity, proofbodyHash } = data;
  const { senderStr, entityIdNorm, candidateCounterpartyId, counterpartyId, account } =
    resolveDisputeAccountContext(newState, sender, counterentity);
  if (!account) {
    jEventLog.warn('dispute_started.account_missing', { account: shortId(candidateCounterpartyId), entity: shortId(entityIdNorm) });
    return null;
  }

  // A valid older signed state can start the dispute. Bind its body to the
  // certified chain event, then challenge with our newer signed Account state;
  // requiring equality here lets a stale-state starter halt the responder.
  const initialProofbody = requireOnchainProofBodyEvidence(
    account,
    data.initialProofbody,
    data.proofbodyHash,
    counterpartyId,
    'jEvent.disputeStarted',
  ).proofbody;

  const ownPendingSelected = matchesPendingDispute(account, data);
  const weAreStarter = senderStr === entityIdNorm;
  const callerIsLeft = account.state.leftEntity.toLowerCase() === entityIdNorm;
  const preFreezeSwapFills = weAreStarter
    ? []
    : await captureDisputeStartedPreFreezeSwapFills(account, callerIsLeft, ownPendingSelected);
  const disputeTimeout = toUnixS(Number(data.disputeTimeout));
  await applyStartedDisputeAccountInput(context, account, entityIdNorm, senderStr, counterpartyId, data);

  syncJBatchEntityNonceFromEvent(newState, senderStr, entityIdNorm, data.batchNonce);
  const activeDispute = account.activeDispute;
  if (!activeDispute) {
    throw new Error(`ACCOUNT_DISPUTE_STARTED_STATE_MISSING:${counterpartyId}`);
  }
  const removedSigned = retireStartedDisputeBatchOps(
    env,
    newState,
    counterpartyId,
    String(proofbodyHash),
    weAreStarter,
  );
  const counterProof = queueSelectedCounterProof(context, account, counterpartyId);
  const counterProofQueued = counterProof === 'queued';
  // From T the chain takes a reveal-bearing answer only if it registered in time, else only the body it was started
  // with. A queued answer can still miss T behind another batch, and a starter that never returns must not keep the
  // Account, so this exit waits beside the answer until CounterDisputeRegistered retires it.
  const outranked = counterProof !== 'none';
  const canonicalClauseEvaluatorAddress = requireAccountClauseEvaluatorAddress(
    env.state,
    account.state,
  );
  // Learn any preimages revealed in the starter's arguments BEFORE building
  // started-proposal exit arguments so our finalizer carries every known secret.
  applyDisputeArgumentSecrets(
    context,
    'DisputeStarted',
    data.starterInitialArguments || '0x',
    data.starterCounterArguments || '0x',
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  );
  if (outranked || ownPendingSelected) {
    queueStartedProposalExit(context, account, counterpartyId, initialProofbody, outranked, preFreezeSwapFills);
  }
  const flushedReveals = flushDeferredHashLadderReveals(newState);
  // No periodic scheduler sends an accumulating batch, so what is queued or requeued here asks for its broadcast
  // itself, after all of it is queued.
  if (removedSigned > 0 || flushedReveals > 0 || counterProofQueued) {
    queueLocalJBatchBroadcast(newState, context.outputs);
  }
  dirtyAccounts.add(counterpartyId.toLowerCase());
  return {
    counterpartyId,
    weAreStarter,
    starterInitialArguments: data.starterInitialArguments || '0x',
    starterCounterArguments: data.starterCounterArguments || '0x',
    disputeTimeout,
    counterProofQueued,
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  };
};

const applyDisputeArgumentSecrets = (
  context: FinalizedJEventContext,
  source: 'DisputeStarted' | 'CounterDisputeRegistered' | 'DisputeFinalized',
  leftOrInitialArgs: unknown,
  rightOrCounterArgs: unknown,
  proofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): void => {
  const options = { transformers: proofbody.transformers, canonicalClauseEvaluatorAddress };
  const disputeSecrets = new Set([
    ...decodeDisputeStarterInitialSecrets(leftOrInitialArgs, options),
    ...decodeDisputeStarterInitialSecrets(rightOrCounterArgs, options),
  ]);
  for (const disputeSecret of disputeSecrets) {
    applyKnownHtlcSecret(
      context.newState,
      context.accountTxs,
      context.outputs,
      hashHtlcSecret(disputeSecret),
      disputeSecret,
      context.blockNumber,
      source,
      context.bookIntentSlot,
    );
  }
};

const armDisputeDeadline = (state: EntityState, counterpartyId: string, delayMs: number): void => {
  if (!state.crontabState) return;
  const timestamp = Number(state.timestamp);
  const logicalTimestamp = Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : 0;
  scheduleHook(state.crontabState, {
    id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
    triggerAt: logicalTimestamp + delayMs,
    type: 'dispute_deadline',
    data: { accountId: counterpartyId },
  });
};

const queueKnownProofBodyPaymentReveals = (
  context: FinalizedJEventContext,
  counterpartyId: string,
  proofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): void => {
  const state = context.newState;
  const readEntry = (hashlock: string) => context.bookIntentSlot
    ? context.bookIntentSlot.getPaybookEntry(state, hashlock)
    : state.paybook.entries.get(hashlock);
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(state.timestamp || 0)));
  const secrets = collectKnownProofBodyPaymentRevealSecrets(
    proofbody,
    readEntry,
    counterpartyId,
    canonicalClauseEvaluatorAddress,
    nowSec,
  );
  if (secrets.length === 0) return;
  const jBatchState = (state.jBatchState ??= initJBatch());
  const before = jBatchState.batch.revealSecrets.length;
  for (const secret of secrets) {
    batchAddRevealSecret(jBatchState, canonicalClauseEvaluatorAddress, secret);
  }
  const added = jBatchState.batch.revealSecrets.length - before;
  if (added > 0) {
    queueLocalJBatchBroadcast(state, context.outputs);
    addMessage(state, `🔓 Queued ${added} immediate payment reveal(s) for disputed ${counterpartyId.slice(-4)}`);
  }
};

const applyStartedDisputeFollowups = (
  context: FinalizedJEventContext,
  dispute: StartedDispute,
): void => {
  const {
    newState,
    blockNumber,
    outputs,
  } = context;
  const {
    counterpartyId,
    weAreStarter,
    starterInitialArguments,
    starterCounterArguments,
    disputeTimeout,
    counterProofQueued,
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  } = dispute;
  applyDisputeArgumentSecrets(
    context,
    'DisputeStarted',
    starterInitialArguments,
    starterCounterArguments,
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  );
  queueKnownProofBodyPaymentReveals(
    context,
    counterpartyId,
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  );
  if (!weAreStarter) {
    const disputedAccount = newState.accounts.get(counterpartyId);
    if (disputedAccount) {
      removeDisputedAccountOrdersFromBook(newState, outputs, counterpartyId, disputedAccount, context.storageChanges);
    }
  }
  if (!weAreStarter && !counterProofQueued) {
    const visible = newState.accounts.get(counterpartyId);
    const visibleActive = visible?.activeDispute;
    if (!visible || !visibleActive) {
      throw haltRuntimeFailure("CROSS_J_TARGET_ACTIVE_DISPUTE_MISSING", `CROSS_J_TARGET_ACTIVE_DISPUTE_MISSING:${counterpartyId}`);
    }
    const plan = planCrossJurisdictionTargetRecovery(
      newState,
      visible,
      counterpartyId,
      visibleActive.crossJurisdictionRecovery?.resultsByPullId ?? {},
    );
    if (plan) {
      const account = getEntityAccountForWrite(newState.accounts, counterpartyId);
      if (!account?.activeDispute) {
        throw haltRuntimeFailure('CROSS_J_TARGET_ACTIVE_DISPUTE_WRITE_MISSING', `CROSS_J_TARGET_ACTIVE_DISPUTE_WRITE_MISSING:${counterpartyId}`);
      }
      replaceDisputeRecovery(context.env, counterpartyId, account, plan.recovery);
    }
  }
  // Never publish the obsolete initial body while superseding it. The selected
  // body's Source registration was queued beside the counterDispute above, so
  // Depository locks the selected nonce/hash before consuming its registry
  // evidence in the same processBatch. CounterDisputeRegistered is only an
  // idempotent confirmation path; waiting for it would lose the shorter Source
  // window.
  if (!counterProofQueued) {
    queueSourceHubClaimRegistration(
      context,
      counterpartyId,
      initialProofbody,
      canonicalClauseEvaluatorAddress,
    );
  }
  // Any local dispute on a live cross-j leg starts the sibling clock too.
  queueCrossJurisdictionSiblingDisputeFanout(
    newState,
    outputs,
    counterpartyId,
    blockNumber,
  );

  addMessage(
    newState,
    `⚔️ DISPUTE ${weAreStarter ? 'STARTED' : 'vs us'} with ` +
      `${counterpartyId.slice(-4)}, timeout: unix ${disputeTimeout}`,
  );
  armDisputeDeadline(newState, counterpartyId, weAreStarter ? 1 : 5000);
};

async function applyDisputeStartedJEvent(context: FinalizedJEventContext): Promise<void> {
  const data = context.event.data as DisputeStartedEventData;
  const dispute = await initializeStartedDispute(context, data);
  if (dispute) applyStartedDisputeFollowups(context, dispute);
}

type DisputeFinalizedEventData = {
  sender: string;
  counterentity: string;
  initialNonce: string;
  initialProofbodyHash: string;
  finalProofbodyHash: string;
  finalizationEvidenceHash: string;
  finalProofbody: ProofBodyStruct;
  batchNonce?: number;
};

type CounterDisputeRegisteredEventData = {
  sender: string;
  counterentity: string;
  nonce: number;
  proposerIsLeft: boolean;
  proofbodyHash: string;
  counterProofbody: ProofBodyStruct;
};

type ResolvedDisputeAccount = ReturnType<typeof resolveDisputeAccountContext>;

const selectObservedCounterDispute = (
  context: FinalizedJEventContext,
  resolved: ResolvedDisputeAccount,
  data: CounterDisputeRegisteredEventData,
  nonce: number,
  proofbodyHash: string,
): { account: AccountReplica; proofbody: ProofBodyStruct } => {
  const account = resolved.account;
  if (!account?.activeDispute) {
    throw new Error(`COUNTER_DISPUTE_ACTIVE_ACCOUNT_MISSING:${resolved.candidateCounterpartyId}`);
  }
  // The counter body is the peer's signed state, which need not be our
  // committed one: it may carry a frame we proposed and they never ACKed.
  // Bind it to the certified chain event only, as DisputeStarted does;
  // requiring equality let the peer halt us on every replay.
  const selectedProofbody = requireOnchainProofBodyEvidence(
    account,
    data.counterProofbody,
    proofbodyHash,
    resolved.counterpartyId,
    'jEvent.counterDisputeRegistered',
  ).proofbody;
  const active = account.activeDispute;
  if (
    nonce < active.initialNonce ||
    (
      nonce === active.initialNonce &&
      (!data.proposerIsLeft || active.initialProposerIsLeft)
    )
  ) {
    throw new Error(`COUNTER_DISPUTE_NONCE_STALE:${nonce}:${active.initialNonce}`);
  }
  if (active.selectedCounterNonce !== undefined) {
    if (nonce < active.selectedCounterNonce) {
      throw new Error(`COUNTER_DISPUTE_NONCE_REGRESSION:${nonce}:${active.selectedCounterNonce}`);
    }
    if (
      nonce === active.selectedCounterNonce
      && data.proposerIsLeft === active.selectedCounterProposerIsLeft
      && proofbodyHash !== active.selectedCounterProofbodyHash?.toLowerCase()
    ) {
      throw new Error(`COUNTER_DISPUTE_HASH_CONFLICT:${nonce}`);
    }
    if (
      nonce === active.selectedCounterNonce
      && data.proposerIsLeft !== active.selectedCounterProposerIsLeft
      && !data.proposerIsLeft
    ) {
      throw new Error(`COUNTER_DISPUTE_ROLE_REGRESSION:${nonce}`);
    }
  }
  active.selectedCounterNonce = nonce;
  active.selectedCounterProofbodyHash = proofbodyHash;
  active.selectedCounterProposerIsLeft = data.proposerIsLeft;
  const currentRecovery = active.crossJurisdictionRecovery;
  const recoveryPlan = currentRecovery
    ? refreshCrossJurisdictionTargetRecovery(
        context.newState,
        account,
        resolved.counterpartyId,
        currentRecovery,
      )
    : planCrossJurisdictionTargetRecovery(
        context.newState,
        account,
        resolved.counterpartyId,
        {},
      );
  // Publishes the counter selection above together with its recovery.
  replaceDisputeRecovery(context.env, resolved.counterpartyId, account, recoveryPlan?.recovery);
  return { account, proofbody: selectedProofbody };
};

const retireObservedCounterDisputeOperations = (
  context: FinalizedJEventContext,
  resolved: ResolvedDisputeAccount,
  nonce: number,
  proposerIsLeft: boolean,
  proofbodyHash: string,
): number => {
  const batchState = context.newState.jBatchState;
  const removedDraft = scrubOpsSupersededByObservedCounter(
    batchState?.batch,
    resolved.counterpartyId,
    nonce,
    proposerIsLeft,
    proofbodyHash,
    false,
  );
  const removedSent = retireSentBatchSupersededByCounterDispute(
    context.newState,
    resolved.counterpartyId,
    nonce,
    proposerIsLeft,
    proofbodyHash,
  );
  if (removedSent > 0) queueLocalJBatchBroadcast(context.newState, context.outputs);
  return removedDraft + removedSent;
};

const applyCounterDisputeRegisteredJEvent = (context: FinalizedJEventContext): void => {
  const data = context.event.data as CounterDisputeRegisteredEventData;
  const resolved = resolveDisputeAccountContext(context.newState, data.sender, data.counterentity);
  // As DisputeStarted and the Rust kernel (dispute_account): an Entity with no
  // Account for the pair, e.g. a mnemonic re-imported without a checkpoint, has
  // no dispute state to select into. An Account without activeDispute still halts.
  if (!resolved.account) {
    jEventLog.warn('counter_dispute.account_missing', { account: shortId(resolved.candidateCounterpartyId), entity: shortId(resolved.entityIdNorm) });
    return;
  }
  const nonce = requireBoundaryUint(data.nonce, 'COUNTER_DISPUTE_NONCE_INVALID');
  const proofbodyHash = String(data.proofbodyHash || '').toLowerCase();
  const hadFinalizeQueued = Boolean(resolved.account.activeDispute?.finalizeQueued);
  const selected = selectObservedCounterDispute(
    context,
    resolved,
    data,
    nonce,
    proofbodyHash,
  );
  const canonicalClauseEvaluatorAddress = requireAccountClauseEvaluatorAddress(context.env.state, selected.account.state);
  applyDisputeArgumentSecrets(
    context,
    'CounterDisputeRegistered',
    selected.account.activeDispute?.starterCounterArguments,
    '0x',
    selected.proofbody,
    canonicalClauseEvaluatorAddress,
  );
  queueKnownProofBodyPaymentReveals(
    context,
    resolved.counterpartyId,
    selected.proofbody,
    canonicalClauseEvaluatorAddress,
  );
  queueSourceHubClaimRegistration(
    context,
    resolved.counterpartyId,
    selected.proofbody,
    canonicalClauseEvaluatorAddress,
  );
  const removedQueued = retireObservedCounterDisputeOperations(
    context,
    resolved,
    nonce,
    data.proposerIsLeft,
    proofbodyHash,
  );
  if (!hadFinalizeQueued || removedQueued > 0) {
    armDisputeDeadline(context.newState, resolved.counterpartyId, 1);
  }
  if (removedQueued > 0) {
    addMessage(
      context.newState,
      `🧹 Retired ${removedQueued} superseded counter-proof operation(s)`,
    );
  }
  context.dirtyAccounts.add(resolved.counterpartyId.toLowerCase());
  addMessage(
    context.newState,
    `🛡️ Counter-proof N${nonce} locked for ${resolved.counterpartyId.slice(-4)}`,
  );
};

const resolveFinalizationEvidence = (
  account: AccountReplica,
  data: DisputeFinalizedEventData,
  senderStr: string,
  counterentityStr: string,
  finalProofbodyHash: string,
  evidenceList: DisputeFinalizationEvidence[],
): {
  evidence: DisputeFinalizationEvidence[];
  finalizedJNonce: number;
  initialNonce: number;
} => {
  const evidence = evidenceList.filter((item) =>
    normalizeEntityId(item.sender) === senderStr &&
    normalizeEntityId(item.counterentity) === counterentityStr &&
    String(item.initialNonce) === String(data.initialNonce) &&
    String(item.initialProofbodyHash).toLowerCase() ===
      data.initialProofbodyHash.toLowerCase() &&
    String(item.finalProofbodyHash).toLowerCase() === finalProofbodyHash.toLowerCase()
  );
  if (evidence.length > 1) {
    throw haltRuntimeFailure("J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_AMBIGUOUS", `J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_AMBIGUOUS:` +
      `${senderStr}:${counterentityStr}:${String(data.initialNonce)}`);
  }
  const primary = evidence[0];
  const initialNonce = requireBoundaryUint(
    data.initialNonce,
    'J_EVENT_DISPUTE_INITIAL_NONCE_INVALID',
  );
  const evidenceSig = String(primary?.sig ?? '').toLowerCase();
  const evidenceIsUnsigned = evidenceSig === '' || evidenceSig === '0x';
  const finalProofMatchesInitial =
    finalProofbodyHash.toLowerCase() === String(data.initialProofbodyHash || '').toLowerCase();
  const active = account.activeDispute;
  const evidenceHash = String(data.finalizationEvidenceHash ?? '').toLowerCase();
  const validEvidenceHash = /^0x[0-9a-f]{64}$/.test(evidenceHash);
  const isZeroEvidenceHash = evidenceHash === `0x${'00'.repeat(32)}`;
  if (!primary && (!validEvidenceHash || !isZeroEvidenceHash || !finalProofMatchesInitial)) {
    throw haltRuntimeFailure(
      'J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_MISSING',
      `J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_MISSING:${senderStr}:${counterentityStr}:${String(data.initialNonce)}`,
    );
  }
  let settledNonce = initialNonce;
  if (primary) {
    const finalNonce = requireBoundaryUint(
      primary.finalNonce,
      'J_EVENT_DISPUTE_FINAL_NONCE_INVALID',
    );
    const matchesSelectedCounter =
      active?.selectedCounterNonce === finalNonce &&
      active.selectedCounterProposerIsLeft === primary.proposerIsLeft &&
      active.selectedCounterProofbodyHash?.toLowerCase() === finalProofbodyHash.toLowerCase();
    const exactInitialUnilateral =
      evidenceIsUnsigned &&
      !matchesSelectedCounter &&
      finalNonce === initialNonce &&
      primary.proposerIsLeft === active?.initialProposerIsLeft &&
      finalProofMatchesInitial;
    // Solidity adopts a selected/signed branch by the full
    // (nonce, proposer role, body hash) identity. Signature presence alone is
    // insufficient: a registered counter-proof may be executed with empty sig,
    // and equal-nonce LEFT must still replace an initial RIGHT branch.
    settledNonce = exactInitialUnilateral ? initialNonce : finalNonce;
  }
  const eventJNonce = nextAccountNonceEpoch(settledNonce);
  return {
    evidence,
    finalizedJNonce: Math.max(Number(account.state.jNonce ?? 0), eventJNonce),
    initialNonce,
  };
};

const retireFinalizedDisputeState = (
  context: FinalizedJEventContext,
  counterpartyId: string,
  candidateCounterpartyId: string,
  senderStr: string,
  entityIdNorm: string,
  initialProofbodyHash: string,
  batchNonce: number | undefined,
  postEpochNonce: number,
): void => {
  const { newState, blockNumber } = context;
  const weAreFinalizer = senderStr === entityIdNorm;
  // `sender == self` is not sufficient: a delegated watchtower finalizes on
  // behalf of our Entity but emits no HankoBatchProcessed acknowledgement.
  // Keep a sealed batch only when this exact finalization and nonce prove the
  // event came from that batch; otherwise retire stale E5/E2 operations and
  // preserve the unrelated remainder for one deterministic rebroadcast.
  const ownSentBatchWillAck = weAreFinalizer && sentBatchOwnsDisputeFinalityAck(
    newState,
    candidateCounterpartyId,
    initialProofbodyHash,
    batchNonce,
  );
  const jBatchState = newState.jBatchState;
  const scrubFinal = (batch: NonNullable<EntityState['jBatchState']>['batch']): number =>
    scrubDisputeFinalizationsForCounterparty(batch, candidateCounterpartyId)
    + scrubCounterDisputesForCounterparty(batch, candidateCounterpartyId)
    + scrubSourceHashLadderRegistrationsForCounterparty(batch, candidateCounterpartyId)
    + scrubSettlementOpsForCounterparty(batch, newState.entityId, candidateCounterpartyId, { maxNonce: postEpochNonce }).removed;
  const removedDraft = jBatchState
    ? scrubFinal(jBatchState.batch) + editRecoveryBatches(jBatchState, scrubFinal)
    : 0;
  const removedSent = ownSentBatchWillAck
    ? 0
    : retireSentBatchInvalidatedByDisputeFinality(
      newState,
      candidateCounterpartyId,
      postEpochNonce,
    );
  const removed = removedDraft + removedSent;
  const broadcastQueued = removedSent > 0
    ? queueLocalJBatchBroadcast(newState, context.outputs)
    : false;
  jEventLog.info('dispute_finalized.applied', {
    entity: shortId(entityIdNorm),
    counterparty: shortId(counterpartyId),
    sender: shortId(senderStr),
    ownSentBatchWillAck,
    block: Number(blockNumber || 0),
    removedDraft,
    removedSent,
    broadcastQueued,
  });
  if (removed > 0) {
    addMessage(
      newState,
      `🧹 Removed ${removed} stale dispute-finalize op(s) for ${counterpartyId.slice(-4)}`,
    );
  }
};

async function applyDisputeFinalizedJEvent(
  context: FinalizedJEventContext,
  disputeFinalizationEvidence: DisputeFinalizationEvidence[],
): Promise<void> {
  const { newState, event } = context;
  const data = event.data as DisputeFinalizedEventData;
  const accountContext = resolveDisputeAccountContext(
    newState,
    data.sender,
    data.counterentity,
  );
  const {
    senderStr,
    counterentityStr,
    entityIdNorm,
    candidateCounterpartyId,
    counterpartyId,
    account,
  } = accountContext;
  if (!account) {
    jEventLog.warn('dispute_finalized.account_missing', {
      account: shortId(candidateCounterpartyId),
      entity: shortId(entityIdNorm),
    });
    return;
  }
  // Depository settles only tokenIds from this exact winning body. It may be
  // older (an unanswered stale start) or newer (our unACKed frame) than our
  // committed state; finality reconciles either (reconcileFinalizedDeltas).
  const finalizedProof = requireOnchainProofBodyEvidence(
    account,
    data.finalProofbody,
    data.finalProofbodyHash,
    counterpartyId,
    'jEvent.disputeFinalized',
  );
  const resolved = resolveFinalizationEvidence(
    account,
    data,
    senderStr,
    counterentityStr,
    finalizedProof.finalProofbodyHash,
    disputeFinalizationEvidence,
  );
  await applyResolvedDisputeFinality(
    context,
    account,
    counterpartyId,
    senderStr,
    entityIdNorm,
    data.batchNonce,
    finalizedProof,
    resolved,
  );
  retireFinalizedDisputeState(
    context,
    counterpartyId,
    candidateCounterpartyId,
    senderStr,
    entityIdNorm,
    data.initialProofbodyHash,
    data.batchNonce,
    resolved.finalizedJNonce,
  );
}

const applyResolvedDisputeFinality = async (
  context: FinalizedJEventContext,
  account: AccountReplica,
  counterpartyId: string,
  senderStr: string,
  entityIdNorm: string,
  batchNonce: number | undefined,
  finalizedProof: ReturnType<typeof requireOnchainProofBodyEvidence>,
  resolved: ReturnType<typeof resolveFinalizationEvidence>,
): Promise<void> => {
  const { newState, dirtyAccounts } = context;
  syncJBatchEntityNonceFromEvent(newState, senderStr, entityIdNorm, batchNonce);
  dirtyAccounts.add(counterpartyId.toLowerCase());
  // A finalized dispute changes the authoritative Account epoch. Any
  // settlement drafted or Hanko-authorized against the previous epoch is unusable even
  // when its numeric nonce is higher; retaining it would strand holds or let a
  // delayed retry resurrect pre-dispute state.
  // Capture exact Pull economics before Account external finality retires the
  // active dispute clock and signed ProofBody evidence.
  const canonicalClauseEvaluatorAddress = requireAccountClauseEvaluatorAddress(context.env.state, account.state);
  const crossJSettlements = resolveCrossJurisdictionFinalitySettlements(
    newState,
    account,
    entityIdNorm,
    counterpartyId,
    finalizedProof.proofbody,
    canonicalClauseEvaluatorAddress,
  );
  const accountInput = createAccountDisputeFinalityInput(
    account.state,
    entityIdNorm,
    resolved.finalizedJNonce,
    finalizedProof.tokenIds,
  );
  if (accountInput.finality.kind !== 'dispute_finalized') {
    throw new Error(`ACCOUNT_DISPUTE_FINALITY_INPUT_KIND:${accountInput.finality.kind}`);
  }
  retireDisputedLendingClaims(newState, account);
  applyDisputeArgumentSecrets(
    context,
    'DisputeFinalized',
    resolved.evidence[0]?.leftArguments,
    resolved.evidence[0]?.rightArguments,
    finalizedProof.proofbody,
    canonicalClauseEvaluatorAddress,
  );
  const accountFinality = applyEntityAccountEnvelopeUpdate(
    context.env,
    counterpartyId,
    account,
    { type: 'applyDisputeFinality', finality: accountInput.finality },
  );
  if (!accountFinality) {
    throw new Error(`ACCOUNT_DISPUTE_FINALITY_RESULT_MISSING:${counterpartyId}`);
  }
  invalidateSettlementIntentAfterDisputeFinality(newState, counterpartyId, accountFinality);
  if (accountFinality.hadActiveDispute) {
    addMessage(
      newState,
      `✅ DISPUTE FINALIZED with ${counterpartyId.slice(-4)} ` +
      `(nonce ${resolved.initialNonce})`,
    );
    if (newState.crontabState) {
      cancelHook(newState.crontabState, `dispute-deadline:${counterpartyId.toLowerCase()}`);
    }
  } else {
    jEventLog.warn('dispute_finalized.no_active_dispute', { counterparty: shortId(counterpartyId) });
  }
  terminalizeCrossJurisdictionRoutesOnFinality(newState, crossJSettlements);
};

type HashLadderRevealRegisteredEventData = {
  entity: string;
  counterpartyEntity: string;
  ladderHash: string;
  fillRatio: number;
  fullSecret: string;
  reveals: [string, string, string, string];
  targetRole: boolean;
  revealedAt: number;
};

/**
 * Resolve economics before Account finality retires the active clock/body.
 * The exact signed Pull contributes claimedRatio; only a timestamped record
 * at or before this Pull's absolute deadline may raise it. Queue latches and
 * raw event ratios are deliberately not settlement authority.
 */
type CrossJurisdictionFinalitySettlement = Readonly<{
  route: CrossJurisdictionSwapRoute;
  settledRatio: number;
}>;

const resolveCrossJurisdictionFinalitySettlements = (
  state: EntityState,
  account: AccountReplica,
  entityId: string,
  counterpartyId: string,
  finalProofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): CrossJurisdictionFinalitySettlement[] => {
  const self = entityId.toLowerCase();
  const counterparty = counterpartyId.toLowerCase();
  const localStack = state.config.jurisdiction
    ? getJurisdictionStackId(state.config.jurisdiction)
    : undefined;
  const settlements: CrossJurisdictionFinalitySettlement[] = [];
  for (const route of state.crossJurisdictionSwaps?.values?.() ?? []) {
    if (isCrossJurisdictionTerminalStatus(route.status)) continue;
    const role = resolveFinalizedCrossJurisdictionRouteLeg({
      route,
      self,
      counterparty,
      ...(localStack ? { localStack } : {}),
    });
    if (!role) continue;
    const expectedPull = role === 'source' ? route.sourcePull : route.targetPull;
    if (!expectedPull) {
      // A raw intent is persisted before either bilateral Pull exists. If an
      // older Account dispute finalizes during that short preparation window,
      // the intent has no locked exposure to settle and must be retired rather
      // than fail-stopping authoritative J history. Missing Pulls after intent
      // are corruption and remain loud.
      if (route.status === 'intent' && !route.sourcePull && !route.targetPull) {
        settlements.push({ route, settledRatio: 0 });
        continue;
      }
      throw haltRuntimeFailure("CROSS_J_FINALITY_PULL_MISSING", `CROSS_J_FINALITY_PULL_MISSING:${route.orderId}:${role}`);
    }
    const record = role === 'source' ? route.sourceRegistryRecord : route.targetRegistryRecord;
    const signedPull = findExactSignedProofBodyPull(
      finalProofbody,
      expectedPull,
      role === 'target',
      canonicalClauseEvaluatorAddress,
    );
    settlements.push({
      route,
      // A valid older bilateral proof may predate a route that exists only in
      // newer local state. On-chain finality then never executed that Pull.
      // Retire the local route at zero instead of fail-stopping the watcher;
      // malformed/ambiguous canonical clauses still throw above.
      settledRatio: signedPull
        ? resolveFinalizedPullFillRatio({
            account,
            proofbody: finalProofbody,
            canonicalClauseEvaluatorAddress,
            expectedPull,
            targetRole: role === 'target',
            ...(record ? { record } : {}),
          })
        : 0,
    });
  }
  return settlements;
};

export const terminalizeCrossJurisdictionRoutesOnFinality = (
  newState: EntityState,
  settlements: readonly CrossJurisdictionFinalitySettlement[],
): void => {
  for (const { route, settledRatio } of settlements) {
    const routes = newState.crossJurisdictionSwaps;
    if (!routes) {
      throw haltRuntimeFailure(
        'CROSS_J_FINALITY_COLLECTION_MISSING',
        `CROSS_J_FINALITY_COLLECTION_MISSING:${route.orderId}`,
      );
    }
    const writable = getEntityCollectionValueForWrite(routes, route.orderId);
    if (!writable) {
      throw haltRuntimeFailure(
        'CROSS_J_FINALITY_ROUTE_FORK_MISSING',
        `CROSS_J_FINALITY_ROUTE_FORK_MISSING:${route.orderId}`,
      );
    }
    // Depository emits DisputeFinalized before HankoBatchProcessed for the
    // same processBatch transaction. Registry evidence remains independently
    // publishable, but this route has no future financial consumer after
    // finality, so retaining deferred work would be useless state and gas.
    delete writable.pendingSourceRegistryReveal;
    delete writable.pendingTargetRegistryReveal;
    if (writable.status === 'intent' && !writable.sourcePull && !writable.targetPull) {
      transitionCrossJurisdictionRouteStatus(
        writable,
        'cancelled',
        Number(newState.timestamp || 0),
      );
      routes.set(writable.orderId, writable);
      addMessage(newState, `🌉 Cross-j route ${writable.orderId} cancelled before Pull lock on Account finality`);
      continue;
    }
    // The chain has decided what this leg paid.
    writable.cumulativeFillRatio = settledRatio;
    const terminal = transitionTargetLegTerminal(
      writable,
      Number(newState.timestamp || 0),
      settledRatio,
    );
    routes.set(writable.orderId, writable);
    addMessage(newState, `🌉 Cross-j route ${writable.orderId} terminal after dispute finality: ${terminal}`);
  }
};

const updateRegistryRecord = (
  existing: HashLadderRegistryRecord | undefined,
  data: HashLadderRevealRegisteredEventData,
  orderId: string,
): HashLadderRegistryRecord => {
  const next = { fillRatio: Math.floor(Number(data.fillRatio)), revealedAt: Number(data.revealedAt) };
  if (!Number.isSafeInteger(next.revealedAt) || next.revealedAt <= 0) {
    throw haltRuntimeFailure("CROSS_J_REGISTRY_REVEALED_AT_INVALID", `CROSS_J_REGISTRY_REVEALED_AT_INVALID:${orderId}:${String(data.revealedAt)}`);
  }
  if (!existing) return next;
  if (existing.fillRatio !== next.fillRatio || existing.revealedAt !== next.revealedAt) {
    throw haltRuntimeFailure("CROSS_J_REGISTRY_RECORD_CONFLICT", `CROSS_J_REGISTRY_RECORD_CONFLICT:${orderId}:${existing.fillRatio}:${next.fillRatio}`);
  }
  return existing;
};

/**
 * The hash-ladder reveal registry event — the only cross-j settlement trigger.
 * Roles, self-selected per entity:
 *  1. source-user lane: emit the port instruction to the target user.
 *  2. registering entity: confirm a pending port result on its own dispute.
 *  3. every route mirror: store the raw timestamped registry record; latch the
 *     queue-only role-specific fill-ratio latch when this entity was writer.
 *
 * Invariant: the role-specific fill-ratio field means "my Depository slot is
 * already written" (exact-once queue guard). Source and target pulls share the
 * same ladderHash — latching from a *foreign* entity's reveal (e.g. hub) would
 * make the target-user salvage return already-queued and skip the port write,
 * settling the target leg at 0 on the honest path. claimedRatio remains only
 * the signed close-proof value; observed records never overwrite it.
 */
const applyHashLadderRevealRegisteredJEvent = (context: FinalizedJEventContext): void => {
  const { newState, outputs, blockNumber, dirtyAccounts } = context;
  const data = context.event.data as HashLadderRevealRegisteredEventData;
  queueCrossJurisdictionRevealPorts(newState, outputs, data, Number(blockNumber || 0));

  const self = String(newState.entityId || '').toLowerCase();
  const ladderHash = String(data.ladderHash || '').toLowerCase();
  const writerIsSelf = String(data.entity || '').toLowerCase() === self;
  if (writerIsSelf) {
    const accountId = String(data.counterpartyEntity || '').toLowerCase();
    const visibleRecovery = newState.accounts.get(accountId)?.activeDispute?.crossJurisdictionRecovery;
    if (visibleRecovery) {
      for (const pullId of visibleRecovery.requiredPullIds) {
        if (Object.hasOwn(visibleRecovery.resultsByPullId, pullId)) continue;
        const route = [...(newState.crossJurisdictionSwaps?.values?.() ?? [])]
          .find(candidate =>
            candidate.targetPull?.pullId === pullId || candidate.sourcePull?.pullId === pullId,
          );
        if (!route) continue;
        const pull = route.targetPull?.pullId === pullId ? route.targetPull : route.sourcePull;
        if (!pull || ladderHashForPull(pull) !== ladderHash) continue;
        const expectedTargetRole = route.targetPull?.pullId === pullId;
        if (data.targetRole !== expectedTargetRole) continue;
        const account = getEntityAccountForWrite(newState.accounts, accountId);
        const recovery = account?.activeDispute?.crossJurisdictionRecovery;
        if (!account || !recovery) throw new Error(`HASH_LADDER_RECOVERY_WRITE_ACCOUNT_MISSING:${accountId}`);
        replaceDisputeRecovery(context.env, accountId, account, {
          ...recovery,
          resultsByPullId: { ...recovery.resultsByPullId, [pullId]: String(data.fillRatio) },
        });
        dirtyAccounts.add(accountId);
      }
    }
  }

  const routes = newState.crossJurisdictionSwaps;
  for (const found of routes?.values?.() ?? []) {
    // A bilateral close may settle before this finalized event arrives. Keep
    // its authenticated slot evidence so Runtime can retire the signed reveal;
    // queueCrossJurisdictionRevealPorts still excludes terminal financial work.
    const rolePull = data.targetRole ? found.targetPull : found.sourcePull;
    const roleLeg = data.targetRole ? found.target : found.source;
    const matches = Boolean(
      rolePull
      && ladderHashForPull(rolePull) === ladderHash
      && String(roleLeg.counterpartyEntityId).toLowerCase() === String(data.entity).toLowerCase()
      && String(roleLeg.entityId).toLowerCase() === String(data.counterpartyEntity).toLowerCase()
    );
    if (!matches) continue;
    const observed = Math.floor(Number(data.fillRatio));
    let dirty = false;
    const route = routes ? getEntityCollectionValueForWrite(routes, found.orderId) : undefined;
    if (!routes || !route) {
      throw haltRuntimeFailure(
        'CROSS_J_REGISTRY_ROUTE_FORK_MISSING',
        `CROSS_J_REGISTRY_ROUTE_FORK_MISSING:${found.orderId}`,
      );
    }
    // Own-slot latch only — foreign reveals must not block our port/claim queue.
    if (writerIsSelf) {
      if (data.targetRole) {
        route.targetRegistryFillRatio = observed;
        dirty = true;
      } else if (route.sourceRegistryFillRatio === undefined) {
        route.sourceRegistryFillRatio = observed;
        dirty = true;
      } else if (route.sourceRegistryFillRatio !== observed) {
        throw haltRuntimeFailure("CROSS_J_SOURCE_REGISTRY_CONFLICT", `CROSS_J_SOURCE_REGISTRY_CONFLICT:${route.orderId}:` +
          `${route.sourceRegistryFillRatio}:${observed}`);
      }
    }
    if (data.targetRole) {
      const next = updateRegistryRecord(route.targetRegistryRecord, data, route.orderId);
      if (next !== route.targetRegistryRecord) route.targetRegistryRecord = next;
      dirty = true;
    } else {
      const next = updateRegistryRecord(route.sourceRegistryRecord, data, route.orderId);
      if (next !== route.sourceRegistryRecord) route.sourceRegistryRecord = next;
      dirty = true;
    }
    if (dirty) routes.set(route.orderId, route);
  }
};

/**
 * A source hub can claim the source pull on-chain only by publishing the
 * reveal: the registry write is the claim's precondition and simultaneously
 * the user-side port source. Queue it as soon as a dispute touching the pull
 * is observed, at exactly the committed fill ratio.
 */
const queueSourceHubClaimRegistration = (
  context: FinalizedJEventContext,
  counterpartyId: string,
  signedProofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): void => {
  const { newState, env, outputs } = context;
  for (const claim of queueSourceHubClaimRegistrationsForAccount(
    newState,
    counterpartyId,
    env.runtimeSeed,
    signedProofbody,
    canonicalClauseEvaluatorAddress,
  )) {
    const { fillRatio: ratio, result: queued } = claim;
    if (queued !== 'queued' && queued !== 'deferred-batch-pending') continue;
    queueLocalJBatchBroadcast(newState, outputs);
    addMessage(
      newState,
      queued === 'queued'
        ? `🌉 Cross-j claim ${claim.routeId}: registering source reveal ratio ${ratio}`
        : `⏳ Cross-j claim ${claim.routeId}: reveal deferred until disputeFinalizations leave the jBatch`,
    );
  }
};

const dispatchFinalizedJEvent = async (
  context: FinalizedJEventContext,
  disputeFinalizationEvidence: DisputeFinalizationEvidence[],
  candidateEffects: EntityCandidateEffect[],
  ownSentBatchWillAck: boolean,
): Promise<void> => {
  const { event, newState, blockNumber, outputs } = context;
  switch (event.type) {
    case 'FoundationBootstrapped':
    case 'EntityRegistered':
    case 'BoardActivated':
      applyCertifiedBoardJEvent(context);
      return;
    case 'ReserveUpdated':
      applyReserveUpdatedJEvent(context);
      return;
    case 'ExternalWalletSnapshot':
    case 'ExternalWalletDelta':
      applyExternalWalletJEvent(context);
      return;
    case 'SecretRevealed':
      applySecretRevealedJEvent(context);
      return;
    case 'AccountSettled':
      applyAccountSettledJEvent(context, candidateEffects, ownSentBatchWillAck);
      return;
    case 'DebtCreated':
    case 'DebtEnforced':
    case 'DebtForgiven':
      applyDebtJEvent(context);
      return;
    case 'DisputeStarted':
      await applyDisputeStartedJEvent(context);
      return;
    case 'CounterDisputeRegistered':
      applyCounterDisputeRegisteredJEvent(context);
      return;
    case 'DisputeFinalized':
      await applyDisputeFinalizedJEvent(context, disputeFinalizationEvidence);
      return;
    case 'HashLadderRevealRegistered':
      applyHashLadderRevealRegisteredJEvent(context);
      return;
    case 'HankoBatchProcessed':
      await applyHankoBatchProcessedEvent({ newState, event, blockNumber, outputs });
      return;
    case 'EntityRegistryActionExecuted':
      applyEntityRegistryActionExecuted(newState, event.data, blockNumber);
      return;
    case 'EntityRegistryActionCancelled':
      applyEntityRegistryActionCancelled(newState, event.data, blockNumber);
      return;
    default: {
      const unhandledEvent: never = event;
      throw new Error(`FINALIZED_J_EVENT_HANDLER_MISSING:${String(unhandledEvent)}`);
    }
  }
};

async function applyFinalizedJEvent(
  entityState: EntityState,
  event: JurisdictionEvent,
  env: EntityRuntimeContext,
  accountConsensusContext: AccountConsensusContext,
  disputeFinalizationEvidence: DisputeFinalizationEvidence[] = [],
  candidateEffects: EntityCandidateEffect[] = [],
  mutableFrameState = false,
  bookIntentSlot?: BookIntentSlotWriter,
  ownSentBatchWillAck = false,
): Promise<JEventApplyResult> {
  const blockNumber = event.blockNumber ?? 0;
  const transactionHash = event.transactionHash || 'unknown';
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const accountTxs: JEventAccountTx[] = [];
  const outputs: EntityInput[] = [];
  const hashesToSign: HashToSign[] = [];
  const dirtyAccounts = new Set<string>();
  const storageChanges: RuntimeOverlayRecord[] = [];
  const context: FinalizedJEventContext = {
    entityState,
    newState,
    event,
    env,
    accountConsensusContext,
    blockNumber,
    transactionHash,
    accountTxs,
    outputs,
    dirtyAccounts,
    storageChanges,
    ...(bookIntentSlot ? { bookIntentSlot } : {}),
  };
  await dispatchFinalizedJEvent(context, disputeFinalizationEvidence, candidateEffects, ownSentBatchWillAck);
  return {
    newState,
    accountTxs,
    outputs,
    dirtyAccounts: Array.from(dirtyAccounts),
    ...(hashesToSign.length > 0 ? { hashesToSign } : {}),
    ...(storageChanges.length > 0 ? { storageChanges } : {}),
  };
}
