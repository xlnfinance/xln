import { endWorkDroppedByFreeze, paymentsInDoubt } from './processing/committed-outcomes';
import { createDisputeRecorder } from './j-events-observations/dispute-record';
import {
  buildStartedExitSwapArguments,
  captureDisputeStartedPreFreezeSwapFills,
  type PreFreezeSwapCandidate,
} from '../dispute-arguments';
import { queueKnownProofBodyPaymentReveals } from '../dispute-payment-reveals';
import type { EntityCandidateEffect, EntityInput, EntityState } from '../types';
import type { AccountTxTarget } from './handlers/account';
import type { EntityTxExecutionOptions, EntityTxHandler, EntityTxReducerResult } from './apply';
import type { EntityRuntimeContext } from '../runtime-context';
import type { AccountReplica } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { AccountConsensusContext } from '../../account/consensus/context';
import type { DisputeFinalizationEvidence, JurisdictionEvent, JurisdictionEventData } from '../../types/jurisdiction-events';
import type { ProofBodyStruct } from '../../protocol/dispute/proof-body';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { getEntityCollectionValueForWrite } from '../state/persistent-collection-map';
import { addMessage } from '../frame-events';
import { halt } from './processing/failures';
import { FailureDispositionError, haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import { cancelDisputeDeadline, scheduleDisputeDeadline } from '../scheduler';
import {
  scrubDisputeFinalizationsForCounterparty,
  scrubCounterDisputesForCounterparty,
  scrubAllBatches,
  scrubOpsRefusedByStart,
  scrubOpsSupersededByObservedCounter,
  scrubSentBatch,
  scrubSettlementOpsForCounterparty,
  scrubSourceHashLadderRegistrationsForCounterparty,
} from './dispute-finalize-guards';
import { getJEventJurisdictionRef } from '../../jurisdiction/machine/event-observation';
import { verifyAccountSignature } from '../../account/crypto';
import { createDisputeProofHashWithNonce, hashProofBodyStruct } from '../../protocol/dispute/proof-builder';
import { classifyCounterProofRoute } from './handlers/dispute/start-hanko';
import { proofBodyPayments } from '../../protocol/dispute/proof-payments';
import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { starterArgumentsFor } from '../../protocol/dispute/dispute-hash';
import { buildAccountProofBodyFromJurisdictions, requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import {
  assertDisputeProofBodyWithinContractLimits,
  initJBatch,
  type JBatch,
} from '../../jurisdiction/machine/batch';
import { canonicalizeProofBodyStruct, removeDisputedAccountOrdersFromBook } from './handlers/dispute';
import { createStructuredLogger, shortHash, shortId } from '../../support/logger';
import {
  applyKnownHtlcSecret,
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
import { withBoardAuthority } from '../consensus/authority/board-activation';
import { pruneExternalWalletNonSigners } from '../auth/signer-wallet';
import { advanceCertifiedBoardFinality } from '../../jurisdiction/machine/board-registry';
import { validateJEventRangeEnvelope } from '../../jurisdiction/machine/j-event-range-validation';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import { createAccountDisputeFinalityInput, createAccountDisputeStartedInput } from '../../account/input';
import { applyCertifiedBoardJEvent } from './j-events-board';
import { applyAccountSettledJEvent } from './j-events-account-settled';
import {
  applyDebtJEvent,
  applyExternalWalletJEvent,
  applyReserveUpdatedJEvent,
  reserveReceivedEvents,
} from './j-events-observations';
import { requireBoundaryUint } from '../../protocol/boundary-validation';
import { toUnixMs, toUnixS, unixMsToUnixSFloor } from '../../protocol/units';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-runtime';
import {
  resolveFinalizedCrossJurisdictionRouteLeg,
  resolveFinalizedPullFillRatio,
} from '../../account/pull-registry-settlement';
import {
  listStrongerCounterProofCandidates,
  queueCounterDispute,
  selectFinalProof,
  verifyCounterProofIdentity,
} from './handlers/dispute/finalize-proof';
import { queuedForPeer } from './handlers/dispute/shared';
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

type JEventOf<T extends JurisdictionEvent['type']> = Extract<JurisdictionEvent, { type: T }>;

/** The handlers of a J range change `newState` and add what follows from each event here, in the order of the events. */
export type FinalizedJEventContext = {
  newState: EntityState;
  env: EntityRuntimeContext;
  accountConsensusContext: AccountConsensusContext;
  bookIntentSlot: BookIntentSlotWriter;
  entityFrameStartAccounts: EntityTxExecutionOptions['entityFrameStartAccounts'];
  candidateEffects: EntityCandidateEffect[];
  accountTxs: AccountTxTarget[];
  outputs: EntityInput[];
  dirtyAccounts: Set<string>;
  blockNumber: number;
  transactionHash: string;
  disputeFinalizationEvidence: readonly DisputeFinalizationEvidence[];
  /** The own signed batch was mined in this block, so its HankoBatchProcessed event ends it. */
  ownSentBatchWillAck: boolean;
};

const syncJBatchEntityNonceFromEvent = (state: EntityState, batchNonce: number | undefined): void => {
  if (batchNonce === undefined || batchNonce <= 0 || !state.jBatchState) return;
  const current = state.jBatchState.entityNonce || 0;
  if (batchNonce > current) {
    state.jBatchState.entityNonce = batchNonce;
    addMessage(state, `↻ Synced J batch nonce from event (${current} → ${batchNonce})`);
  }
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
  return sent.batch.disputeFinalizations.some(finalization =>
    finalization.counterentity.toLowerCase() === counterpartyId.toLowerCase()
    && finalization.initialProofbodyHash.toLowerCase() === initialProofbodyHash.toLowerCase());
};

const applyJRangeBlocks = async (
  range: Extract<ReconciledJEventRange, { kind: 'suffix' }>,
  jurisdictionRef: string,
  shared: Omit<
    FinalizedJEventContext, 'blockNumber' | 'transactionHash' | 'disputeFinalizationEvidence' | 'ownSentBatchWillAck'
  >,
): Promise<void> => {
  const { newState: state, candidateEffects } = shared;
  let certifiedPrefixRoot = finalizedJHistoryRoot(state);
  const disputeRecords = createDisputeRecorder();
  for (const block of range.blocks) {
    certifiedPrefixRoot = foldJHistoryRoot(certifiedPrefixRoot, [{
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
    const ownSentBatchWillAck = pendingSent !== undefined && block.events.some(({ type, data }) =>
      type === 'HankoBatchProcessed'
      && data.entityId.toLowerCase() === state.entityId.toLowerCase()
      && data.nonce === pendingSent.entityNonce
      && data.batchHash.toLowerCase() === pendingSent.batchHash.toLowerCase());
    for (const event of block.events) {
      candidateEffects.push(...reserveReceivedEvents(state, event, block.events), ...disputeRecords(state, event, block.events));
      await applyFinalizedJEvent({
        ...shared,
        blockNumber: event.blockNumber ?? 0,
        transactionHash: event.transactionHash || 'unknown',
        disputeFinalizationEvidence: block.disputeFinalizationEvidence ?? [],
        ownSentBatchWillAck,
      }, event);
    }
  }
  if (certifiedPrefixRoot !== range.eventHistoryRoot) {
    throw new Error(
      `J_HISTORY_FINALITY_ROOT_CORRUPTION:expected=${certifiedPrefixRoot}:certified=${range.eventHistoryRoot}`,
    );
  }
};

const commitJRangeFinality = (
  state: EntityState,
  range: Extract<ReconciledJEventRange, { kind: 'suffix' }>,
  jurisdictionRef: string,
  signerId: string,
  signature: string,
): void => {
  state.lastFinalizedJHeight = range.scannedThroughHeight;
  state.jHistoryFinality = {
    jurisdictionRef,
    baseHeight: range.baseHeight,
    finalizedThroughHeight: range.scannedThroughHeight,
    tipBlockHash: range.tipBlockHash,
    eventHistoryRoot: range.eventHistoryRoot,
    proposerSignerId: signerId,
    proposerSignature: signature,
    entityHeight: state.height + 1,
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
};

export const applyJEvent = async (
  entityState: EntityState,
  data: JurisdictionEventData,
  env: EntityRuntimeContext,
  { accountConsensusContext, bookIntentSlot, candidateEffects, activatedBoard, entityFrameStartAccounts }: Pick<
    EntityTxExecutionOptions,
    'accountConsensusContext' | 'bookIntentSlot' | 'candidateEffects' | 'activatedBoard' | 'entityFrameStartAccounts'
  >,
): Promise<EntityTxReducerResult> => {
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

  const accountTxs: AccountTxTarget[] = [];
  const outputs: EntityInput[] = [];
  if (reconciled.kind === 'noop') return { newState: entityState, accountTxs, outputs };
  const dirtyAccounts = new Set<string>();
  await applyJRangeBlocks(reconciled, jurisdictionRef, {
    newState: entityState, env, accountConsensusContext, bookIntentSlot, candidateEffects, accountTxs, outputs, dirtyAccounts,
    entityFrameStartAccounts,
  });
  commitJRangeFinality(entityState, reconciled, jurisdictionRef, signerId, signature);
  if (activatedBoard) {
    // The new board certifies this very frame. Only the board changes hands: the mode and the
    // jurisdiction stay, and wallet permissions of signers who left end here.
    const { config, leaderState } = withBoardAuthority(entityState, activatedBoard.config);
    Object.assign(entityState, { config, leaderState });
    pruneExternalWalletNonSigners(entityState);
  }
  mergeJEventClaimOps(accountTxs);
  jEventLog.info('history.finalized_by_entity', {
    range: `${reconciled.baseHeight + 1}-${reconciled.scannedThroughHeight}`,
    eventBlocks: reconciled.blocks.length,
    root: shortHash(reconciled.eventHistoryRoot),
    proposer: shortId(signerId),
  });
  return { newState: entityState, accountTxs, outputs, accountChanges: [...dirtyAccounts] };
};

export const handleJEventEntityTx: EntityTxHandler<'j_event'> = (newState, { data }, env, options) => {
  const { entityId } = newState;
  // Not validated yet: a malformed range must reach applyJEvent, which names the fault.
  const received = [...data.blocks ?? []].flatMap(({ blockNumber, events }) => [...events ?? []].map(event => ({
    ...event.data, entityId, eventType: event.type, blockNumber, txHash: event.transactionHash,
  })));
  for (const notice of received.length > 0 ? received : [{ entityId, eventType: 'liveness' }]) {
    options.candidateEffects.push({ kind: 'runtimeEvent', eventName: 'JEventReceived', data: notice });
  }
  return applyJEvent(newState, data, env, options);
};

/** A dispute event names the Entity that acted and the other side; `peer` is the side that is not this Entity. */
const disputeSides = (state: EntityState, { sender, counterentity }: { sender: string; counterentity: string }) => {
  const [actor, other] = [sender.toLowerCase(), counterentity.toLowerCase()];
  const byUs = actor === state.entityId.toLowerCase();
  const peer = byUs ? other : actor;
  return { actor, other, byUs, peer, account: getEntityAccountForWrite(state.accounts, peer) };
};

const warnAccountMissing = (event: string, state: EntityState, peer: string): void =>
  jEventLog.warn(`${event}.account_missing`, { account: shortId(peer), entity: shortId(state.entityId) });

const isLeftOf = (account: AccountReplica, state: EntityState): boolean =>
  account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase();

/** The body that the chain reports, checked against its hash, so that everything after it may rely on it. */
const requireOnchainProofBody = (
  account: AccountReplica,
  rawProofbody: ProofBodyStruct,
  rawHash: string,
  counterpartyId: string,
  context: string,
): { hash: string; proofbody: ProofBodyStruct; tokenIds: number[] } => {
  const hash = rawHash.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) {
    throw halt('J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH_INVALID', counterpartyId, hash || 'missing');
  }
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
    throw haltRuntimeFailure(
      'J_EVENT_DISPUTE_FINAL_PROOFBODY_INVALID',
      `J_EVENT_DISPUTE_FINAL_PROOFBODY_INVALID:${counterpartyId}:${hash}`,
      error,
    );
  }
  if (computedHash !== hash) {
    throw halt('J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH_MISMATCH', counterpartyId, hash, computedHash);
  }
  const tokenIds = proofbody.tokenIds.map((value, index) => {
    const tokenIdBigInt = BigInt(value);
    if (tokenIdBigInt < 0n || tokenIdBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw halt('J_EVENT_DISPUTE_FINAL_TOKEN_ID_INVALID', counterpartyId, index, String(value));
    }
    return Number(tokenIdBigInt);
  });
  return { hash, proofbody, tokenIds };
};

/** Returns how many reveals are new; the caller asks for their broadcast. */
const queueDisputedPaymentReveals = (
  { newState, bookIntentSlot }: FinalizedJEventContext,
  counterpartyId: string,
  proofbody: ProofBodyStruct,
  clauseEvaluator: string,
): number => queueKnownProofBodyPaymentReveals(
  newState, counterpartyId, proofbody, clauseEvaluator, hashlock => bookIntentSlot.getPaybookEntry(newState, hashlock),
);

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
  const { newState, env } = context;
  const active = account.activeDispute;
  if (!active) return 'none';
  // Without a stronger proof the chain's body may be our own unACKed frame,
  // which selectFinalProof cannot rebuild from state.
  if (!holdsStrongerProof(account, isLeftOf(account, newState))) return 'none';
  const selection = selectFinalProof(newState, account, counterpartyId, env);
  if (!selection?.shouldUseCounterProof) return 'none';
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  const route = classifyCounterProofRoute(newState, account, counterpartyId, selection, env, clauseEvaluator);
  if (!route.needsCounterLockBeforeT) return 'none';
  verifyCounterProofIdentity(newState, account, counterpartyId, selection);
  const nowSec = unixMsToUnixSFloor(toUnixMs(newState.timestamp));
  if (nowSec >= active.disputeTimeout) {
    // At/after T, reveal-free `'grace'` proofs remain eligible for 1-tx finalize on Court.sol:583.
    // Return `'none'` so applyDisputeStartedJEvent keeps the initial-body reserve exit in draft
    // (held back by handleJBroadcast's canBroadcastFinalization) until dispute-deadline replaces it.
    if (!route.blockedAfterTWithoutLock) return 'none';
    // Missing the signed response period is an economic outcome, not a reason
    // to reject the authoritative DisputeStarted J event and halt the replica.
    addMessage(newState, `❌ Counter-proof ${selection.finalNonce} missed T=${active.disputeTimeout}`);
    jEventLog.error('counter_dispute.deadline_missed', {
      counterparty: shortId(counterpartyId),
      finalNonce: selection.finalNonce,
      nowSec,
      timeoutSec: active.disputeTimeout,
    });
    return 'missed';
  }
  queueCounterDispute(newState, counterpartyId, active, selection);
  queueDisputedPaymentReveals(context, counterpartyId, selection.finalProofbody, clauseEvaluator);
  // The selected proof is already authenticated locally and the registry
  // write is processed after counterDisputes in the same processBatch. Queue
  // its Source evidence now: waiting for CounterDisputeRegistered would let a
  // valid counter-proof consume the Hub's shorter Source window before the
  // first immutable registry write can be mined.
  queueSourceHubClaimRegistration(context, counterpartyId, selection.finalProofbody, clauseEvaluator);
  addMessage(newState, `🛡️ Locked newer state N${selection.finalNonce} before dispute T`);
  return 'queued';
};

/** Returns how many operations left the signed batch, which must then be sent again. */
const retireStartedDisputeBatchOps = (
  env: EntityRuntimeContext,
  state: EntityState,
  counterpartyId: string,
  initialProofbodyHash: string,
  weAreStarter: boolean,
): number => {
  // Keep a matching locally-originated sent batch until HankoBatchProcessed
  // acknowledges the whole transaction. Any competing start — including one
  // sent by our Entity with a different valid proof — makes every local start
  // for this Account fail E6, so the sealed transaction can only revert.
  // Independent reveal registrations remain valid: requeue every still-valid
  // operation, especially the Target registration whose lazy authority is the
  // newly active exact ProofBody.
  const observedStartIsInOwnSentBatch = weAreStarter && Boolean(
    state.jBatchState?.sentBatch?.batch.disputeStarts.some(start =>
      start.counterentity.toLowerCase() === counterpartyId.toLowerCase()
      && start.proofbodyHash.toLowerCase() === initialProofbodyHash.toLowerCase()),
  );
  const { removedDraft, removedSent } = scrubAllBatches(state, observedStartIsInOwnSentBatch, batch =>
    scrubOpsRefusedByStart(env, state, batch, counterpartyId, initialProofbodyHash));
  const removed = removedDraft + removedSent;
  if (removed === 0) return 0;
  jEventLog.info('dispute_started.stale_batch_ops_removed', {
    counterparty: shortId(counterpartyId),
    removedDraft,
    removedSent,
  });
  addMessage(state, `🧹 Removed ${removed} stale dispute-start op(s) for ${counterpartyId.slice(-4)}`);
  return removedSent;
};

const applyStartedDisputeAccountInput = (
  { newState, env, blockNumber }: FinalizedJEventContext,
  account: AccountReplica,
  starterEntityId: string,
  counterpartyId: string,
  data: JEventOf<'DisputeStarted'>['data'],
): void => {
  const initialNonce = requireBoundaryUint(data.nonce, 'J_EVENT_DISPUTE_NONCE_INVALID');
  const { finality } = createAccountDisputeStartedInput(account.state, newState.entityId.toLowerCase(), {
    kind: 'dispute_started',
    starterEntityId,
    initialProofbodyHash: data.proofbodyHash,
    initialNonce,
    initialProposerIsLeft: data.proposerIsLeft,
    disputeTimeout: toUnixS(data.disputeTimeout),
    disputeStartTimestamp: toUnixS(data.disputeStartTimestamp),
    leftResponseSeconds: data.leftResponseSeconds,
    rightResponseSeconds: data.rightResponseSeconds,
    jNonce: initialNonce,
    starterInitialArguments: data.starterInitialArguments,
    starterCounterArguments: data.starterCounterArguments,
    starterCounterProofbodyHash: data.starterCounterProofbodyHash,
    observedBlockNumber: blockNumber,
    ...(data.batchNonce !== undefined ? { batchNonce: data.batchNonce } : {}),
  });
  if (finality.kind !== 'dispute_started') {
    throw new Error(`ACCOUNT_DISPUTE_STARTED_INPUT_KIND:${finality.kind}`);
  }
  applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, { type: 'applyDisputeStarted', finality });
};

// The certified event supplies the exact body selected by the chain. Match the
// pending proposal's nonce/role/body tuple in this Account's fixed domain before
// freeze clears it. Bob can withhold the ACK and then disappear: Alice must keep
// the exit bytes in Entity J-batch consensus, never Account state or a watcher
// cache. Do not pair the committed N7 state's positional arguments with N8.
const matchesPendingDispute = (account: AccountReplica, data: JEventOf<'DisputeStarted'>['data']): boolean => {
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
  const callerIsLeft = isLeftOf(account, state);
  const callerIsStarter = callerIsLeft === active.startedByLeft;
  const baseSubmitAt = revealDeadline !== undefined ? Math.max(active.disputeTimeout, revealDeadline) + 1 : active.disputeTimeout;
  const nonStarterGrace = unknown || (callerIsStarter && revealDeadline !== undefined)
    ? Number((active.startedByLeft ? chosenBody.rightResponseSeconds : chosenBody.leftResponseSeconds) || 0)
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

const armDisputeDeadline = (state: EntityState, accountId: string, delayMs: number): void => {
  if (state.crontabState) scheduleDisputeDeadline(state.crontabState, accountId, state.timestamp + delayMs);
};

const applyDisputeStartedJEvent = async (
  context: FinalizedJEventContext,
  { data }: JEventOf<'DisputeStarted'>,
): Promise<void> => {
  const { newState, env, outputs, candidateEffects, bookIntentSlot } = context;
  const { actor, byUs, peer, account } = disputeSides(newState, data);
  if (!account) return warnAccountMissing('dispute_started', newState, peer);

  // A valid older signed state can start the dispute. Bind its body to the
  // certified chain event, then challenge with our newer signed Account state;
  // requiring equality here lets a stale-state starter halt the responder.
  const { proofbody } = requireOnchainProofBody(
    account, data.initialProofbody, data.proofbodyHash, peer, 'jEvent.disputeStarted',
  );
  const ownPendingSelected = matchesPendingDispute(account, data);
  const callerIsLeft = isLeftOf(account, newState);
  const preFreezeSwapFills = byUs
    ? []
    : await captureDisputeStartedPreFreezeSwapFills(
      account, callerIsLeft, ownPendingSelected, context.accountConsensusContext,
    );
  const dropped = endWorkDroppedByFreeze(
    newState, peer, account, {
      staged: env.accountAuthorityEntityStage?.stagedAccountTxs(peer),
      beforeFrame: context.entityFrameStartAccounts?.get(peer),
    }, bookIntentSlot,
  );
  candidateEffects.push(...paymentsInDoubt(newState.entityId, peer, account), ...dropped.candidateEffects);
  context.accountTxs.push(...dropped.accountTxs);
  applyStartedDisputeAccountInput(context, account, actor, peer, data);

  if (byUs) syncJBatchEntityNonceFromEvent(newState, data.batchNonce);
  const removedSigned = retireStartedDisputeBatchOps(env, newState, peer, data.proofbodyHash, byUs);
  const counterProof = queueSelectedCounterProof(context, account, peer);
  const counterProofQueued = counterProof === 'queued';
  // From T the chain takes a reveal-bearing answer only if it registered in time, else only the body it was started
  // with. A queued answer can still miss T behind another batch, and a starter that never returns must not keep the
  // Account, so this exit waits beside the answer until CounterDisputeRegistered retires it.
  const strongerProofHeld = !byUs && holdsStrongerProof(account, callerIsLeft);
  const outranked = counterProof !== 'none' || strongerProofHeld;
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  // The starter may disappear, and nobody else could close the dispute then.
  const unknown = !ownPendingSelected && !strongerProofHeld && isUnknownBody(context, account, data.proofbodyHash);
  if (outranked || ownPendingSelected || unknown) {
    queueChosenBodyExit(context, account, peer, proofbody, { outranked, unknown }, preFreezeSwapFills);
  }
  // No periodic scheduler sends an accumulating batch, so what is queued or requeued here asks for its broadcast
  // itself, after all of it is queued.
  if (removedSigned > 0 || counterProofQueued) queueLocalJBatchBroadcast(newState, outputs);
  context.dirtyAccounts.add(peer);

  if (queueDisputedPaymentReveals(context, peer, proofbody, clauseEvaluator) > 0) {
    queueLocalJBatchBroadcast(newState, outputs);
  }
  // Known gap: nobody stores the changed book rows of these orders, so the records of their removal end here.
  if (!byUs) removeDisputedAccountOrdersFromBook(newState, outputs, peer, account, []);
  // Never publish the obsolete initial body while superseding it. The selected
  // body's Source registration was queued beside the counterDispute above, so
  // Depository locks the selected nonce/hash before consuming its registry
  // evidence in the same processBatch. CounterDisputeRegistered is only an
  // idempotent confirmation path; waiting for it would lose the shorter Source
  // window.
  if (!counterProofQueued) queueSourceHubClaimRegistration(context, peer, proofbody, clauseEvaluator);
  // Any local dispute on a live cross-j leg starts the sibling clock too.
  queueCrossJurisdictionSiblingDisputeFanout(newState, outputs, peer);

  addMessage(
    newState,
    `⚔️ DISPUTE ${byUs ? 'STARTED' : 'vs us'} with ${peer.slice(-4)}, timeout: unix ${data.disputeTimeout}`,
  );
  const isOver = unixMsToUnixSFloor(toUnixMs(newState.timestamp)) >= data.disputeTimeout;
  armDisputeDeadline(newState, peer, byUs || isOver || (!counterProofQueued && strongerProofHeld) ? 1 : 5000);
};

const selectObservedCounterDispute = (
  env: EntityRuntimeContext,
  account: AccountReplica,
  active: NonNullable<AccountReplica['activeDispute']>,
  counterpartyId: string,
  { nonce, proposerIsLeft }: JEventOf<'CounterDisputeRegistered'>['data'],
  proofbodyHash: string,
): void => {
  if (
    nonce < active.initialNonce ||
    (nonce === active.initialNonce && (!proposerIsLeft || active.initialProposerIsLeft))
  ) {
    throw new Error(`COUNTER_DISPUTE_NONCE_STALE:${nonce}:${active.initialNonce}`);
  }
  if (active.selectedCounterNonce !== undefined) {
    if (nonce < active.selectedCounterNonce) {
      throw new Error(`COUNTER_DISPUTE_NONCE_REGRESSION:${nonce}:${active.selectedCounterNonce}`);
    }
    if (nonce === active.selectedCounterNonce) {
      if (proposerIsLeft === active.selectedCounterProposerIsLeft) {
        if (proofbodyHash !== active.selectedCounterProofbodyHash?.toLowerCase()) {
          throw new Error(`COUNTER_DISPUTE_HASH_CONFLICT:${nonce}`);
        }
      } else if (!proposerIsLeft) throw new Error(`COUNTER_DISPUTE_ROLE_REGRESSION:${nonce}`);
    }
  }
  active.selectedCounterNonce = nonce;
  active.selectedCounterProofbodyHash = proofbodyHash;
  active.selectedCounterProposerIsLeft = proposerIsLeft;
  applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
    type: 'replaceDisputeLifecycle',
    status: account.status,
    ...(account.disputePrepare ? { disputePrepare: account.disputePrepare } : {}),
    activeDispute: active,
  });
};

const applyCounterDisputeRegisteredJEvent = (
  context: FinalizedJEventContext,
  { data }: JEventOf<'CounterDisputeRegistered'>,
): void => {
  const { newState, env, outputs } = context;
  const { peer, account } = disputeSides(newState, data);
  // As DisputeStarted and the Rust kernel (dispute_account): an Entity with no
  // Account for the pair, e.g. a mnemonic re-imported without a checkpoint, has
  // no dispute state to select into. An Account without activeDispute still halts.
  if (!account) return warnAccountMissing('counter_dispute', newState, peer);
  const nonce = requireBoundaryUint(data.nonce, 'COUNTER_DISPUTE_NONCE_INVALID');
  const active = account.activeDispute;
  if (!active) throw new Error(`COUNTER_DISPUTE_ACTIVE_ACCOUNT_MISSING:${peer}`);
  const hadFinalizeQueued = Boolean(active.finalizeQueued);
  // The counter body is the peer's signed state, which need not be our
  // committed one: it may carry a frame we proposed and they never ACKed.
  // Bind it to the certified chain event only, as DisputeStarted does;
  // requiring equality let the peer halt us on every replay.
  const { hash, proofbody } = requireOnchainProofBody(
    account, data.counterProofbody, data.proofbodyHash, peer, 'jEvent.counterDisputeRegistered',
  );
  selectObservedCounterDispute(env, account, active, peer, data, hash);
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  if (queueDisputedPaymentReveals(context, peer, proofbody, clauseEvaluator) > 0) {
    queueLocalJBatchBroadcast(newState, outputs);
  }
  queueSourceHubClaimRegistration(context, peer, proofbody, clauseEvaluator);
  // A signed batch keeps an exact repeat of the observed answer: the batch may be the one that registered it.
  const scrub = (batch: JBatch, preserveExact: boolean): number =>
    scrubOpsSupersededByObservedCounter(batch, peer, nonce, data.proposerIsLeft, hash, preserveExact);
  const removedDraft = newState.jBatchState ? scrub(newState.jBatchState.batch, false) : 0;
  const removedSent = scrubSentBatch(newState.jBatchState, batch => scrub(batch, true));
  if (removedSent > 0) queueLocalJBatchBroadcast(newState, outputs);
  const removedQueued = removedDraft + removedSent;
  // This event is the last time that we see the bytes of an unknown body. Without them only the side that registered it
  // could close the dispute, and it may disappear.
  const isWaiting = queuedForPeer(newState, peer, 'disputeFinalizations').draft.length > 0;
  const exits = !isWaiting && isUnknownBody(context, account, hash);
  if (exits) queueChosenBodyExit(context, account, peer, proofbody, { outranked: false, unknown: true }, []);
  if (exits || !hadFinalizeQueued || removedQueued > 0) armDisputeDeadline(newState, peer, 1);
  if (removedQueued > 0) {
    addMessage(newState, `🧹 Retired ${removedQueued} superseded counter-proof operation(s)`);
  }
  context.dirtyAccounts.add(peer);
  addMessage(newState, `🛡️ Counter-proof N${nonce} locked for ${peer.slice(-4)}`);
};

/**
 * The nonce that the finalization settled: the one of the proof that the event evidence names, else the one that opened
 * the dispute, which the chain reports with an empty evidence hash and the unchanged initial body.
 */
const resolveSettledNonce = (
  data: JEventOf<'DisputeFinalized'>['data'],
  actor: string,
  other: string,
  finalProofbodyHash: string,
  evidenceList: readonly DisputeFinalizationEvidence[],
): { initialNonce: number; settledNonce: number; revealedSecrets: readonly string[] } => {
  const initialProofbodyHash = data.initialProofbodyHash.toLowerCase();
  const [evidence, second] = evidenceList.filter(item =>
    item.sender.toLowerCase() === actor &&
    item.counterentity.toLowerCase() === other &&
    item.initialNonce === data.initialNonce &&
    item.initialProofbodyHash.toLowerCase() === initialProofbodyHash &&
    item.finalProofbodyHash.toLowerCase() === finalProofbodyHash);
  if (second) throw halt('J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_AMBIGUOUS', actor, other, data.initialNonce);
  const initialNonce = requireBoundaryUint(data.initialNonce, 'J_EVENT_DISPUTE_INITIAL_NONCE_INVALID');
  if (evidence) {
    if (!evidence.revealedSecrets) throw halt('J_EVENT_DISPUTE_SECRETS_UNREAD', actor, other, data.initialNonce);
    return {
      initialNonce, settledNonce: requireBoundaryUint(evidence.finalNonce, 'J_EVENT_DISPUTE_FINAL_NONCE_INVALID'),
      revealedSecrets: evidence.revealedSecrets,
    };
  }
  const isEmptyEvidence = data.finalizationEvidenceHash.toLowerCase() === `0x${'00'.repeat(32)}`;
  if (!isEmptyEvidence || finalProofbodyHash !== initialProofbodyHash) {
    throw halt('J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_MISSING', actor, other, data.initialNonce);
  }
  return { initialNonce, settledNonce: initialNonce, revealedSecrets: [] };
};

/**
 * The chain paid this peer by these secrets. One of them may have been public before we forwarded its payment, and then we
 * learn it only here. It lets us collect from the payer, whose lock would otherwise be returned.
 */
const learnSecretsPaidToPeer = (
  { newState, accountTxs, blockNumber, bookIntentSlot }: FinalizedJEventContext,
  peer: string,
  proofbody: ProofBodyStruct,
  clauseEvaluator: string,
  secrets: readonly string[],
): void => {
  const paid = new Set(proofBodyPayments(proofbody, clauseEvaluator).map(({ hash }) => hash));
  for (const secret of secrets) {
    const hashlock = hashHtlcSecret(secret).toLowerCase();
    if (!paid.has(hashlock)) throw halt('J_EVENT_DISPUTE_SECRET_FOREIGN', peer, hashlock);
    const entry = bookIntentSlot.getPaybookEntry(newState, hashlock);
    if (!entry || entry.secret || entry.outboundEntity?.toLowerCase() !== peer) continue;
    applyKnownHtlcSecret(newState, accountTxs, hashlock, secret, blockNumber, bookIntentSlot);
  }
};

const retireFinalizedDisputeOps = (
  { newState, outputs, blockNumber }: FinalizedJEventContext,
  peer: string,
  byUs: boolean,
  { initialProofbodyHash, batchNonce }: JEventOf<'DisputeFinalized'>['data'],
  postEpochNonce: number,
): void => {
  // `sender == self` is not sufficient: a delegated watchtower finalizes on
  // behalf of our Entity but emits no HankoBatchProcessed acknowledgement.
  // Keep a sealed batch only when this exact finalization and nonce prove the
  // event came from that batch; otherwise retire stale E5/E2 operations and
  // preserve the unrelated remainder for one deterministic rebroadcast.
  const ownSentBatchWillAck = byUs && sentBatchOwnsDisputeFinalityAck(newState, peer, initialProofbodyHash, batchNonce);
  const { removedDraft, removedSent } = scrubAllBatches(newState, ownSentBatchWillAck, batch =>
    scrubDisputeFinalizationsForCounterparty(batch, peer)
    + scrubCounterDisputesForCounterparty(batch, peer)
    + scrubSourceHashLadderRegistrationsForCounterparty(newState, batch, peer)
    + scrubSettlementOpsForCounterparty(batch, newState.entityId, peer, postEpochNonce));
  const broadcastQueued = removedSent > 0 && queueLocalJBatchBroadcast(newState, outputs);
  jEventLog.info('dispute_finalized.applied', {
    entity: shortId(newState.entityId),
    counterparty: shortId(peer),
    byUs,
    ownSentBatchWillAck,
    block: blockNumber,
    removedDraft,
    removedSent,
    broadcastQueued,
  });
  const removed = removedDraft + removedSent;
  if (removed > 0) {
    addMessage(newState, `🧹 Removed ${removed} stale dispute-finalize op(s) for ${peer.slice(-4)}`);
  }
};

const applyDisputeFinalizedJEvent = (
  context: FinalizedJEventContext,
  { data }: JEventOf<'DisputeFinalized'>,
): void => {
  const { newState, env } = context;
  const { actor, other, byUs, peer, account } = disputeSides(newState, data);
  if (!account) return warnAccountMissing('dispute_finalized', newState, peer);
  // Depository settles only tokenIds from this exact winning body. It may be
  // older (an unanswered stale start) or newer (our unACKed frame) than our
  // committed state; finality reconciles either (reconcileFinalizedDeltas).
  const { hash, proofbody, tokenIds } = requireOnchainProofBody(
    account, data.finalProofbody, data.finalProofbodyHash, peer, 'jEvent.disputeFinalized',
  );
  const { initialNonce, settledNonce, revealedSecrets } = resolveSettledNonce(
    data, actor, other, hash, context.disputeFinalizationEvidence,
  );
  const finalizedJNonce = Math.max(account.state.jNonce ?? 0, nextAccountNonceEpoch(settledNonce));
  if (byUs) syncJBatchEntityNonceFromEvent(newState, data.batchNonce);
  context.dirtyAccounts.add(peer);
  // Capture exact Pull economics before Account external finality retires the
  // active dispute clock and signed ProofBody evidence.
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  const crossJSettlements = resolveCrossJurisdictionFinalitySettlements(newState, account, peer, proofbody, clauseEvaluator);
  const { finality } = createAccountDisputeFinalityInput(
    account.state, newState.entityId.toLowerCase(), finalizedJNonce, tokenIds,
  );
  if (finality.kind !== 'dispute_finalized') throw new Error(`ACCOUNT_DISPUTE_FINALITY_INPUT_KIND:${finality.kind}`);
  retireDisputedLendingClaims(newState, account);
  const accountFinality = applyEntityAccountEnvelopeUpdate(env, peer, account, { type: 'applyDisputeFinality', finality });
  if (!accountFinality) throw new Error(`ACCOUNT_DISPUTE_FINALITY_RESULT_MISSING:${peer}`);
  learnSecretsPaidToPeer(context, peer, proofbody, clauseEvaluator, revealedSecrets);
  retireDisputedPaybookEntries(newState, peer, context.accountTxs, context.bookIntentSlot);
  // A finalized dispute changes the authoritative Account epoch. Any
  // settlement drafted or Hanko-authorized against the previous epoch is unusable even
  // when its numeric nonce is higher; retaining it would strand holds or let a
  // delayed retry resurrect pre-dispute state.
  const removedDeferred = newState.deferredAccountProposals?.delete(peer) ?? false;
  if (accountFinality.hadSettlementWorkspace || removedDeferred || accountFinality.removedSettlementTxs > 0) {
    addMessage(newState, `🧹 Invalidated stale settlement intent after dispute finality with ${peer.slice(-4)}`);
  }
  if (accountFinality.hadActiveDispute) {
    addMessage(newState, `✅ DISPUTE FINALIZED with ${peer.slice(-4)} (nonce ${initialNonce})`);
    if (newState.crontabState) cancelDisputeDeadline(newState.crontabState, peer);
  } else {
    jEventLog.warn('dispute_finalized.no_active_dispute', { counterparty: shortId(peer) });
  }
  terminalizeCrossJurisdictionRoutesOnFinality(newState, crossJSettlements);
  retireFinalizedDisputeOps(context, peer, byUs, data, finalizedJNonce);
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
  counterparty: string,
  finalProofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): CrossJurisdictionFinalitySettlement[] => {
  const self = state.entityId.toLowerCase();
  const localStack = state.config.jurisdiction && getJurisdictionStackId(state.config.jurisdiction);
  const settlements: CrossJurisdictionFinalitySettlement[] = [];
  for (const route of state.crossJurisdictionSwaps?.values() ?? []) {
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
      throw halt('CROSS_J_FINALITY_PULL_MISSING', route.orderId, role);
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
      throw halt('CROSS_J_FINALITY_COLLECTION_MISSING', route.orderId);
    }
    const writable = getEntityCollectionValueForWrite(routes, route.orderId);
    if (!writable) {
      throw halt('CROSS_J_FINALITY_ROUTE_FORK_MISSING', route.orderId);
    }
    // Depository emits DisputeFinalized before HankoBatchProcessed for the
    // same processBatch transaction. Registry evidence remains independently
    // publishable, but this route has no future financial consumer after
    // finality, so retaining deferred work would be useless state and gas.
    delete writable.sourceReveal;
    if (writable.status === 'intent' && !writable.sourcePull && !writable.targetPull) {
      transitionCrossJurisdictionRouteStatus(writable, 'cancelled', newState.timestamp);
      routes.set(writable.orderId, writable);
      addMessage(newState, `🌉 Cross-j route ${writable.orderId} cancelled before Pull lock on Account finality`);
      continue;
    }
    // The chain has decided what this leg paid.
    writable.cumulativeFillRatio = settledRatio;
    const terminal = transitionTargetLegTerminal(writable, newState.timestamp, settledRatio);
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
  { newState }: FinalizedJEventContext,
  { data }: JEventOf<'HashLadderRevealRegistered'>,
): void => {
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
      throw halt('CROSS_J_REGISTRY_ROUTE_FORK_MISSING', found.orderId);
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

const applyFinalizedJEvent = async (context: FinalizedJEventContext, event: JurisdictionEvent): Promise<void> => {
  const { newState, blockNumber, outputs } = context;
  switch (event.type) {
    case 'FoundationBootstrapped':
    case 'EntityRegistered':
    case 'BoardActivated':
      return applyCertifiedBoardJEvent(context, event);
    case 'ReserveUpdated':
      return applyReserveUpdatedJEvent(context, event);
    case 'ExternalWalletSnapshot':
    case 'ExternalWalletDelta':
      return applyExternalWalletJEvent(context, event);
    case 'SecretRevealed': {
      const { hashlock, secret } = event.data;
      applyKnownHtlcSecret(newState, context.accountTxs, hashlock, secret, blockNumber, context.bookIntentSlot);
      return;
    }
    case 'AccountSettled':
      return applyAccountSettledJEvent(context, event);
    case 'DebtCreated':
    case 'DebtEnforced':
    case 'DebtForgiven':
      return applyDebtJEvent(context, event);
    case 'DisputeStarted':
      return applyDisputeStartedJEvent(context, event);
    case 'CounterDisputeRegistered':
      return applyCounterDisputeRegisteredJEvent(context, event);
    case 'DisputeFinalized':
      return applyDisputeFinalizedJEvent(context, event);
    case 'HashLadderRevealRegistered':
      return applyHashLadderRevealRegisteredJEvent(context, event);
    case 'HankoBatchProcessed':
      return applyHankoBatchProcessedEvent({ newState, event, blockNumber, outputs });
    case 'EntityRegistryActionExecuted':
      return applyEntityRegistryActionExecuted(newState, event.data, blockNumber);
    case 'EntityRegistryActionCancelled':
      return applyEntityRegistryActionCancelled(newState, event.data, blockNumber);
    default: {
      const unhandledEvent: never = event;
      throw new Error(`FINALIZED_J_EVENT_HANDLER_MISSING:${String(unhandledEvent)}`);
    }
  }
};
