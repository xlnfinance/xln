import { endWorkDroppedByFreeze, paymentsInDoubt } from './processing/committed-outcomes';
import { createDisputeRecorder } from './j-events-observations/dispute-record';
import {
  buildStartedExitSwapArguments,
  captureDisputeStartedPreFreezeSwapFills,
  type PreFreezeSwapCandidate,
} from '../dispute-arguments';
import { queueKnownProofBodyPaymentReveals } from '../dispute-payment-reveals';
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
import { classifyCounterProofRoute } from './handlers/dispute/start-hanko';
import { starterArgumentsFor } from '../../protocol/dispute/dispute-hash';
import { buildAccountProofBodyFromJurisdictions, requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import {
  assertDisputeProofBodyWithinContractLimits,
  batchAddCounterDispute,
  cloneJBatch,
  editRecoveryBatches,
  initJBatch,
  supersedeSentBatch,
} from '../../jurisdiction/machine/batch';
import { canonicalizeProofBodyStruct, removeDisputedAccountOrdersFromBook } from './handlers/dispute';
import { createStructuredLogger, shortHash, shortId } from '../../support/logger';
import {
  queueCrossJurisdictionSiblingDisputeFanout,
  queueSourceHubClaimRegistrationsForAccount,
} from './j-events-htlc';
import {
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../extensions/cross-j';
import { isCrossJSourceRevealLate } from '../../extensions/cross-j/deadlines';
import { routeLegOfRegistrySlot } from '../../protocol/htlc/registry-slot';
import { transitionTargetLegTerminal } from './handlers/account-cross-j-followups';
import { sourceAccountOf } from './j-events-htlc/cross-jurisdiction-helpers';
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
import { withBoardAuthority, type ActivatedBoard } from '../consensus/authority/board-activation';
import { pruneExternalWalletNonSigners } from '../auth/signer-wallet';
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
  reserveReceivedEvents,
} from './j-events-observations';
import { requireBoundaryUint } from '../../protocol/boundary-validation';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS } from '../../protocol/units';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-runtime';
import {
  resolveFinalizedCrossJurisdictionRouteLeg,
  resolveFinalizedPullFillRatio,
} from '../../account/pull-registry-settlement';
import {
  listStrongerCounterProofCandidates,
  selectFinalProof,
  verifyCounterProofIdentity,
} from './handlers/dispute/finalize-proof';
import { proofBodyRevealDeadline } from './handlers/dispute/start-admission';
import type { BookIntentSlotWriter } from '../books/book-intents';
import { retireDisputedLendingClaims } from '../../books/lend/lifecycle';
import { retireDisputedPaybookEntries } from '../../books/pay/lifecycle';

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
    + scrubSourceHashLadderRegistrationsForCounterparty(state, remainingBatch, counterpartyId)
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
  const disputeRecords = createDisputeRecorder();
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
      candidateEffects.push(...reserveReceivedEvents(state, event, block.events), ...disputeRecords(state, event, block.events));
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
  activatedBoard?: ActivatedBoard,
): Promise<JEventApplyResult> => {
  const leaderViewState = activatedBoard ? { ...entityState, ...activatedBoard } : entityState;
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
  if (activatedBoard) {
    // The new board certifies this very frame. Only the board changes hands: the mode and the
    // jurisdiction stay, and wallet permissions of signers who left end here.
    const { config, leaderState } = withBoardAuthority(entityState, activatedBoard.config);
    Object.assign(state, { config, leaderState });
    pruneExternalWalletNonSigners(state);
  }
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
    const tokenIdBigInt = BigInt(value);
    if (tokenIdBigInt < 0n || tokenIdBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw haltRuntimeFailure("J_EVENT_DISPUTE_FINAL_TOKEN_ID_INVALID", `J_EVENT_DISPUTE_FINAL_TOKEN_ID_INVALID:${counterpartyId}:${index}:${String(value)}`);
    }
    return Number(tokenIdBigInt);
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
  starterCounterProofbodyHash: string;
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
  disputeTimeout: UnixS;
  counterProofQueued: boolean;
  strongerProofHeld: boolean;
  initialProofbody: ProofBodyStruct;
  canonicalClauseEvaluatorAddress: string;
};

/** Returns how many reveals are new; the caller asks for their broadcast. */
const queueDisputedPaymentReveals = (
  context: FinalizedJEventContext,
  counterpartyId: string,
  proofbody: ProofBodyStruct,
  clauseEvaluator: string,
): number => {
  const { newState, bookIntentSlot } = context;
  return queueKnownProofBodyPaymentReveals(
    newState, counterpartyId, proofbody, clauseEvaluator,
    bookIntentSlot && (hashlock => bookIntentSlot.getPaybookEntry(newState, hashlock)),
  );
};

/** The peer signed a state for us that beats the one it started with. Only the side that did not start may use it. */
const holdsStrongerProof = (account: AccountReplica, callerIsLeft: boolean): boolean => {
  const active = account.activeDispute;
  if (!active || callerIsLeft === active.startedByLeft) return false;
  return listStrongerCounterProofCandidates(account, active).length > 0;
};

const queueSelectedCounterProof = (
  context: FinalizedJEventContext,
  account: AccountReplica,
  counterpartyId: string,
): 'queued' | 'missed' | 'none' => {
  const active = account.activeDispute;
  if (!active) return 'none';
  const callerIsLeft = account.state.leftEntity.toLowerCase() === context.newState.entityId.toLowerCase();
  // Without a stronger proof the chain's body may be our own unACKed frame,
  // which selectFinalProof cannot rebuild from state.
  if (!holdsStrongerProof(account, callerIsLeft)) return 'none';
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
  const route = classifyCounterProofRoute(
    context.newState,
    account,
    counterpartyId,
    selection,
    context.env,
    clauseEvaluator,
  );
  if (!route.needsCounterLockBeforeT) return 'none';
  verifyCounterProofIdentity(context.newState, account, counterpartyId, selection);
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(context.newState.timestamp || 0)));
  if (nowSec >= active.disputeTimeout) {
    // At/after T, reveal-free `'grace'` proofs remain eligible for 1-tx finalize on Court.sol:583.
    // Return `'none'` so initializeStartedDispute keeps the initial-body reserve exit in draft
    // (held back by handleJBroadcast's canBroadcastFinalization) until dispute-deadline replaces it.
    if (!route.blockedAfterTWithoutLock) return 'none';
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
  queueDisputedPaymentReveals(context, counterpartyId, selection.finalProofbody, clauseEvaluator);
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
    starterCounterProofbodyHash: data.starterCounterProofbodyHash,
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

/** Our state has no bytes for this body: it is a frame of ours that the peer never acknowledged, or this wallet was restored from an older copy. */
const isUnknownBody = (context: FinalizedJEventContext, account: AccountReplica, bodyHash: string): boolean =>
  buildAccountProofBodyFromJurisdictions(context.env.state, account).proofBodyHash.toLowerCase() !== bodyHash.toLowerCase();

/**
 * Closes the dispute with the body that the chain chose: the answer that it selected, else the body of the start.
 * `outranked`: we hold a newer state, so accepting the started body before T would give away the difference.
 * `unknown`: our state is behind this body, so a tower or another device may hold a newer one, or the fills that belong
 * to it. This exit leaves them the time of the side that did not start after T; a tower may act in its second half. The
 * chain sets no end for them but the close itself, so whoever comes after this exit is too late and the difference is
 * lost: that is the price of a dispute that ends without them.
 */
const queueChosenBodyExit = (
  context: FinalizedJEventContext,
  account: AccountReplica,
  counterpartyId: string,
  chosenBody: ProofBodyStruct,
  { outranked, unknown }: { outranked: boolean; unknown: boolean },
  preFreezeSwapFills: readonly PreFreezeSwapCandidate[],
): void => {
  const active = account.activeDispute;
  if (!active) throw new Error(`DISPUTE_EXIT_ACTIVE_MISSING:${counterpartyId}`);
  const state = context.newState;
  state.jBatchState ??= initJBatch();
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(context.env.state, account.state);
  const revealDeadline = proofBodyRevealDeadline(chosenBody, clauseEvaluator, active.disputeStartTimestamp);
  const callerIsLeft = account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase();
  const callerIsStarter = callerIsLeft === active.startedByLeft;
  const baseSubmitAt = revealDeadline !== undefined ? Math.max(active.disputeTimeout, revealDeadline) + 1 : active.disputeTimeout;
  const nonStarterGrace = unknown || (callerIsStarter && revealDeadline !== undefined)
    ? (active.startedByLeft
        ? Number(chosenBody.rightResponseSeconds || 0)
        : Number(chosenBody.leftResponseSeconds || 0))
    : 0;
  const submitNotBeforeTimestamp = baseSubmitAt + nonStarterGrace;
  state.jBatchState.batch.disputeFinalizations.push({
    counterentity: counterpartyId,
    initialNonce: active.initialNonce,
    finalNonce: active.selectedCounterNonce ?? active.initialNonce,
    proposerIsLeft: active.selectedCounterProposerIsLeft ?? active.initialProposerIsLeft,
    initialProofbodyHash: active.initialProofbodyHash,
    finalProofbody: chosenBody,
    starterArguments: starterArgumentsFor(active, active.selectedCounterProofbodyHash ?? active.initialProofbodyHash),
    otherArguments: callerIsStarter
      ? '0x'
      : buildStartedExitSwapArguments(chosenBody, clauseEvaluator, callerIsLeft, preFreezeSwapFills),
    sig: '0x',
    startedByLeft: active.startedByLeft,
    cooperative: false,
    ...(revealDeadline !== undefined || callerIsStarter || outranked || unknown ? { submitNotBeforeTimestamp } : {}),
  });
  // The existing deadline hook drains this draft; no pending candidate survives.
};

const initializeStartedDispute = async (
  context: FinalizedJEventContext,
  data: DisputeStartedEventData,
  candidateEffects: EntityCandidateEffect[],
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
    : await captureDisputeStartedPreFreezeSwapFills(
      account, callerIsLeft, ownPendingSelected, context.accountConsensusContext,
    );
  const disputeTimeout = toUnixS(Number(data.disputeTimeout));
  const dropped = endWorkDroppedByFreeze(newState, counterpartyId, account, [], context.bookIntentSlot);
  candidateEffects.push(...paymentsInDoubt(newState.entityId, counterpartyId, account), ...dropped.candidateEffects);
  context.accountTxs.push(...dropped.accountTxs);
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
  const strongerProofHeld = !weAreStarter && holdsStrongerProof(account, callerIsLeft);
  const outranked = counterProof !== 'none' || strongerProofHeld;
  const canonicalClauseEvaluatorAddress = requireAccountClauseEvaluatorAddress(
    env.state,
    account.state,
  );
  // The starter may disappear, and nobody else could close the dispute then.
  const unknown = !ownPendingSelected && !strongerProofHeld && isUnknownBody(context, account, proofbodyHash);
  if (outranked || ownPendingSelected || unknown) {
    queueChosenBodyExit(context, account, counterpartyId, initialProofbody, { outranked, unknown }, preFreezeSwapFills);
  }
  // No periodic scheduler sends an accumulating batch, so what is queued or requeued here asks for its broadcast
  // itself, after all of it is queued.
  if (removedSigned > 0 || counterProofQueued) {
    queueLocalJBatchBroadcast(newState, context.outputs);
  }
  dirtyAccounts.add(counterpartyId.toLowerCase());
  return {
    counterpartyId,
    weAreStarter,
    disputeTimeout,
    counterProofQueued,
    strongerProofHeld,
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  };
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

const applyStartedDisputeFollowups = (
  context: FinalizedJEventContext,
  dispute: StartedDispute,
): void => {
  const { newState, outputs } = context;
  const {
    counterpartyId,
    weAreStarter,
    disputeTimeout,
    counterProofQueued,
    strongerProofHeld,
    initialProofbody,
    canonicalClauseEvaluatorAddress,
  } = dispute;
  if (queueDisputedPaymentReveals(context, counterpartyId, initialProofbody, canonicalClauseEvaluatorAddress) > 0) {
    queueLocalJBatchBroadcast(newState, outputs);
  }
  if (!weAreStarter) {
    const disputedAccount = newState.accounts.get(counterpartyId);
    if (disputedAccount) {
      removeDisputedAccountOrdersFromBook(newState, outputs, counterpartyId, disputedAccount, context.storageChanges);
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
  queueCrossJurisdictionSiblingDisputeFanout(newState, outputs, counterpartyId);

  addMessage(
    newState,
    `⚔️ DISPUTE ${weAreStarter ? 'STARTED' : 'vs us'} with ` +
      `${counterpartyId.slice(-4)}, timeout: unix ${disputeTimeout}`,
  );
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(newState.timestamp || 0)));
  armDisputeDeadline(
    newState,
    counterpartyId,
    weAreStarter || nowSec >= disputeTimeout || (!counterProofQueued && strongerProofHeld) ? 1 : 5000,
  );
};

async function applyDisputeStartedJEvent(
  context: FinalizedJEventContext,
  candidateEffects: EntityCandidateEffect[],
): Promise<void> {
  const data = context.event.data as DisputeStartedEventData;
  const dispute = await initializeStartedDispute(context, data, candidateEffects);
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
  applyEntityAccountEnvelopeUpdate(context.env, resolved.counterpartyId, account, {
    type: 'replaceDisputeLifecycle',
    status: account.status,
    ...(account.disputePrepare ? { disputePrepare: account.disputePrepare } : {}),
    activeDispute: active,
  });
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
  if (queueDisputedPaymentReveals(
    context, resolved.counterpartyId, selected.proofbody, canonicalClauseEvaluatorAddress,
  ) > 0) queueLocalJBatchBroadcast(context.newState, context.outputs);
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
  // This event is the last time that we see the bytes of an unknown body. Without them only the side that registered it
  // could close the dispute, and it may disappear.
  const { account } = selected;
  const waiting = context.newState.jBatchState?.batch.disputeFinalizations.some(({ counterentity }) =>
    normalizeEntityId(counterentity) === normalizeEntityId(resolved.counterpartyId));
  const exits = !waiting && isUnknownBody(context, account, proofbodyHash);
  if (exits) {
    queueChosenBodyExit(context, account, resolved.counterpartyId, selected.proofbody, { outranked: false, unknown: true }, []);
  }
  if (exits || !hadFinalizeQueued || removedQueued > 0) {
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
    + scrubSourceHashLadderRegistrationsForCounterparty(newState, batch, candidateCounterpartyId)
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
  const accountFinality = applyEntityAccountEnvelopeUpdate(
    context.env,
    counterpartyId,
    account,
    { type: 'applyDisputeFinality', finality: accountInput.finality },
  );
  if (!accountFinality) {
    throw new Error(`ACCOUNT_DISPUTE_FINALITY_RESULT_MISSING:${counterpartyId}`);
  }
  retireDisputedPaybookEntries(newState, counterpartyId, context.accountTxs, context.bookIntentSlot);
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

/**
 * Resolve economics before Account finality retires the active clock/body.
 * A Pull pays the ratio of its registry slot. The contract finalizes only after
 * the reveal window of the leg, so every event that counts precedes this one.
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
    settlements.push({
      route,
      // A valid older bilateral proof may predate a route that exists only in
      // newer local state. On-chain finality then never executed that Pull.
      // Retire the local route at zero instead of fail-stopping the watcher;
      // malformed/ambiguous canonical clauses still throw above.
      settledRatio: resolveFinalizedPullFillRatio({
        account,
        proofbody: finalProofbody,
        canonicalClauseEvaluatorAddress,
        expectedPull,
        leg: role,
        registryFillRatio: (role === 'source' ? route.sourceRegistryFillRatio : route.targetRegistryFillRatio) ?? 0,
      }),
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
    delete writable.sourceReveal;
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

/**
 * A reveal reached this chain's registry. Anyone may write one, so a repeated or smaller ratio changes
 * nothing, and no writer can stop this Runtime.
 *
 * Every party of the leg keeps what the slot pays, because ClauseEvaluator pays exactly that: the highest ratio, or
 * nothing on Source once the slot has risen after its window. No dispute waits for it here: the contract keeps the window
 * open and reads the slot. Copying the Source ratio to Target is not a transition: the reveal carrier reads both slots itself.
 */
const applyHashLadderRevealRegisteredJEvent = (
  context: FinalizedJEventContext,
  data: Extract<JurisdictionEvent, { type: 'HashLadderRevealRegistered' }>['data'],
): void => {
  const { newState } = context;
  const routes = newState.crossJurisdictionSwaps;
  const stackId = getJurisdictionStackId(newState.config.jurisdiction);
  for (const found of routes?.values?.() ?? []) {
    const leg = routeLegOfRegistrySlot(found, stackId, data.ladderHash);
    const field = leg === 'source' ? 'sourceRegistryFillRatio' : 'targetRegistryFillRatio';
    if (!routes || !leg || isCrossJurisdictionTerminalStatus(found.status)) continue;
    const isLate = leg === 'source' && isCrossJSourceRevealLate(sourceAccountOf(newState, found), data.raisedAt);
    // Mirror Depository.hashLadderReveals(ladderHash, latest) & HashLadderRegistry.registerReveal:
    // partial and full (0xFFFF) track independent timestamps. A late 0xFFFF reveal or an equal/lower
    // late partial write is ignored and never voids a timely partial reveal on Source; only a strictly
    // higher late partial raise moves partialRaisedAt past windowEnd.
    if (isLate) {
      const current = found[field] ?? 0;
      if (data.fillRatio === 0xffff || current === 0xffff || data.fillRatio <= current) continue;
    } else if ((found[field] ?? 0) >= data.fillRatio) {
      continue;
    }
    const route = getEntityCollectionValueForWrite(routes, found.orderId);
    if (!route) {
      throw haltRuntimeFailure(
        'CROSS_J_REGISTRY_ROUTE_FORK_MISSING',
        `CROSS_J_REGISTRY_ROUTE_FORK_MISSING:${found.orderId}`,
      );
    }
    route[field] = isLate ? 0 : data.fillRatio;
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
    if (claim.result !== 'queued') continue;
    queueLocalJBatchBroadcast(newState, outputs);
    addMessage(newState, `🌉 Cross-j claim ${claim.routeId}: registering source reveal ratio ${claim.fillRatio}`);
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
      await applyDisputeStartedJEvent(context, candidateEffects);
      return;
    case 'CounterDisputeRegistered':
      applyCounterDisputeRegisteredJEvent(context);
      return;
    case 'DisputeFinalized':
      await applyDisputeFinalizedJEvent(context, disputeFinalizationEvidence);
      return;
    case 'HashLadderRevealRegistered':
      applyHashLadderRevealRegisteredJEvent(context, event.data);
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
