import { automaticBroadcast, isExplicitBroadcast } from '../../tx/handlers/j-batch/automatic-broadcast';
import { FailureDispositionError, StorageFailureError, haltRuntimeFailure } from '../../../protocol/errors/failure-taxonomy';
import {
  findInvalidInboundAccountParticipantTxs,
  getInboundAccountParticipantError,
} from './account-input-commitment';

/**
 * Entity consensus: validator replicas agree on entity frames, then route
 * committed account/J-layer side effects back into the runtime.
 */

import { accountInputAck, accountInputProposal, accountInputReferenceHeight } from '../../../account/consensus/flush';
import { accountMempoolHeadroom } from '../../../account/input/mempool';
import { heldForwardWaits } from '../../../account/consensus/held-forward';
import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import { isProposedAccountFrame } from '../../../account/consensus/result';
import {
  assertCanonicalSettlementWorkspace,
  hasPendingSettlementTransition,
} from '../../../account/tx/handlers/settlement/transition';
import { shortHash, shortId, shortOrder } from '../../../support/logger';
import { cumulativeMarksToPhases } from '../../../support/performance/profile';
import { countOp } from '../../../support/performance/op-counters';
import { hasAutomaticWork } from '../../../jurisdiction/machine/batch';
import { getEntityFrameJRangeBudgetError } from '../../../jurisdiction/machine/range-budget';
import {
  getJReplicaByJurisdictionRef,
  getJurisdictionIdentityRef,
} from '../../../jurisdiction/machine/jurisdiction-runtime';
import { replaceOrderbookPair, type OrderbookExtState } from '../../../books/swap';
import {
  applyCommittedSwapCancelsToOrderbook,
  normalizeEntityRef,
} from '../../../books/swap/cross-j/orderbook';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { normalizeSwapOfferForOrderbook, swapKey, type WorkingOrderbookOffer } from '../../../books/swap/swap-execution';
import { mergeStorageOverlayRecords } from '../../../protocol/state/overlay';
import { compareStableText, safeStringify } from '../../../protocol/serialization';
import { staleSettlementHankos } from '../../../account/settlement/stale-hanko';
import { applyEntityAccountEnvelopeUpdate } from '../../account-envelope-update';
import { getNextSettlementNonce } from '../../../protocol/settlement/operations';
import { getScheduledWakeFrameOrderError } from '../../scheduler/wake/scheduled-wake-validation';
import { planSecretAcks } from '../../scheduler/wake/secret-ack-plan';
import { createEntityFrameCandidateState } from '../../state-clone';
import { forgetEngineAccountLeaf } from '../../state/engine-leaf/leaf-registry';
import { RSCORE_CUTOVER_VERIFY } from '../../state/engine-leaf/verify';
import { getEntityAccountForWrite } from '../../state/persistent-account-map';
import { ensureEntityCollectionCandidate } from '../../state/persistent-collection-map';
import { getAccountPerspective } from '../../../account/state/perspective';
import { emitScopedEvents } from '../../../support/scoped-events';
import { addMessages, clearEntityFrameEvents, readEntityFrameEvents } from '../../frame-events';
import type { AccountInput, AccountReplica, AccountTx, RuntimeOverlayRecord } from '../../../types/account';
import type { EntityCandidateEffect, EntityFrameEvent, EntityOutput, EntityState, HashType, Proposal } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../types/entity-tx';
import { nowMicros } from '../../../support/diagnostics/perf-ring';
import { getPerfMs } from '../../../support/time';
import {
  assertRuntimeOutputAuthorization,
  hashSelfContinuationTx,
  isSelfRuntimeContinuationOutput,
  isCollectiveEntityActionTx,
  isEntityProtocolTx,
  isIndividualEntityCommandTx,
} from '../../auth/authorization';
import {
  advanceEntityCommandNonce,
  assertSignedEntityCommand,
  getEntityCommandDisposition,
  normalizeEntityCommandNonceBoard,
} from '../../command';
import {
  entityTxContainsAccountTransition,
  entityTxContainsCrossJSetup,
} from '../../transition/cross-j-proposer-materialization';
import { initCrontab } from '../../scheduler';
import { applyEntityTx, type ApplyEntityTxResult } from '../../tx/apply';
import { endCrossJurisdictionOpening, withOpeningRefusal } from '../../tx/handlers/cross-j/route-lifetime';
import {
  processOrderbookCancels,
  processOrderbookSwaps,
  routeRemoteCrossJurisdictionBookCancels,
  type SwapOfferEvent,
} from '../../tx/handlers/account';
import { buildSettlementHankoDraft } from '../../tx/handlers/payments/settle';
import { failOriginatedPayment, terminatePayment } from '../../../books/pay/lifecycle';
import { hasInboundPayment } from '../../../books/pay/views';
import { LIMITS } from '../../../config/constants';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { refusedAccountIntentEvents } from '../../tx/processing/command-refusal';
import { normalizeEntityProposalBoard } from '../../tx/processing/proposals';
import { accountHasProposableMempool } from '../account/mempool-eligibility';
import {
  applyRejectedLendingDraws,
  failedProposalHtlcFollowup,
  selectAccountProposalMempoolTxs,
  wakeBackpressuredHtlcDownstreamAccounts,
} from '../account/failed-proposal-followups';
import { traceAccountFlushHop } from '../../../support/performance/account-delivery-trace';
import { getProposableAccountIds, getQueuedAccountIds, hasAccountWorkNow } from '../account/work-index';
import { applyAccountInput } from '../../../account/consensus';
import { requireAccountClauseEvaluatorAddress } from '../../../account/consensus/helpers';
import { inboundAccountEvidenceFrameRejection, resolveInboundAccount } from '../../tx/handlers/account/inbound-account';
import { createAccountConsensusContext } from '../../account/account-consensus-context';
import { refusedAccountFrames } from '../../account/inbound-pre-reject';
import { getEntityFrameTxByteBudgetError } from '../frame';
import { invalidateEntityAccountCommitment } from '../state-root';
import type { ApplyEntityTxsInOrderContext, EntityFrameQueues, PlainTxErrorPolicy } from './application-types';
import type { EntityInfraContext } from '../../../types/entity/infra-context';
import { earliestNextFrameTimestamp } from './lineage';
import { validateEntityInfraContext } from './infra-context-validation';
import { filterEntityFrameBroadcastContinuations, isPureSelfJBroadcast } from '../j-prefix/broadcast-continuation';
import { releasedDeferredSameOffers, releasedSamePairs } from '../../tx/handlers/account/orderbook/same/ack-resume';
import { applyEntityTxReturnedEffects, applyLocalAccountEffects, recordAccountChange } from './tx-effects';
import { demandSavingsRenewals } from '../../../books/lend/renewals';
import { collectLendingWithdrawals } from '../../../books/lend/withdrawals';
import { selectSettlementContinuation } from '../account/settlement-continuation';
import { buildChangedEntityProfileHashToSign, computeEntityProfileHash } from '../../profile/profile-descriptor';

import {
  createEntityFrameProfile,
  entityFrameProfileEnabled,
  entityFrameSlowMs,
  markEntityPhase,
  markFrameProfile,
  recordNestedPerfUs,
} from './profile';
import { entityLog } from '../entity-log';
import { isSingleSignerBoard } from '../config-validation';
import { admitOrderbookOfferForMatching } from '../account/orderbook-admission';
import { applyCrossJurisdictionOrderbookFill } from '../../tx/handlers/cross-j/fill';
import {
  findCounterpartyBoardActivationConflict,
  findCounterpartyCreditPolicyConflict,
  isSelfBoardAuthorityTransitionFrame,
} from '../proposal/policy';
import { getActivatedFrameConfig, type FrameLeaderState } from '../authority/board-activation';
import { admitOrderbookAccountTxBatch } from '../account/orderbook-account-admission';
import { scheduleChangedAccountBoardHankoRefreshes } from '../../scheduler/board-hanko-refresh-hook';
import { captureAccountBoardHankoRefreshEvidence } from '../../tx/state-effects/board-rotation-hanko-refresh';
import {
  collectTouchedAccountIds,
  dirtyAccountIdsFromState,
} from '../account/touched-accounts';
import {
  createCanonicalAccountWorklist,
  markProposableAccount,
  setProposableAccountForce,
} from '../account/canonical-worklist';
import { preparedHtlcBindingKey } from '../../../types/entity/htlc-infra-context';
import { EntityCandidateMap } from '../../state/candidate-map';
import { applyBookIntentProgram, createBookIntentProgram } from '../../books/book-intents';

const installBookUpdates = (
  { storageChanges }: ApplyEntityTxsInOrderContext,
  { entityId }: EntityState,
  ext: OrderbookExtState,
  { bookUpdates }: OrderbookMatchResult,
): void => {
  for (const { pairId, book } of bookUpdates) {
    replaceOrderbookPair(ext, pairId, book);
    storageChanges.push({ family: 'book', entityId, pairId });
  }
};

const consumePendingSelfContinuations = (state: EntityState, txs: readonly EntityTx[]): void => {
  const pending = state.pendingSelfContinuations;
  if (!pending) return;
  for (const tx of txs) {
    const hash = hashSelfContinuationTx(tx);
    const remaining = (pending.get(hash) ?? 0) - 1;
    if (remaining > 0) pending.set(hash, remaining);
    else pending.delete(hash);
  }
  if (pending.size === 0) delete state.pendingSelfContinuations;
};

const recordEmittedSelfContinuations = (state: EntityState, outputs: readonly EntityOutput[]): void => {
  for (const output of outputs) {
    if (!isSelfRuntimeContinuationOutput(state.entityId, output.entityId, output.entityTxs)) continue;
    const txs = output.entityTxs;
    if (!txs) continue;
    const pending = state.pendingSelfContinuations ?? new Map<string, number>();
    for (const tx of txs) {
      const hash = hashSelfContinuationTx(tx);
      pending.set(hash, (pending.get(hash) ?? 0) + 1);
    }
    state.pendingSelfContinuations = pending;
  }
};

const applyRuntimeOutput = async (
  context: ApplyEntityTxsInOrderContext,
  currentEntityState: EntityState,
  tx: Extract<EntityTx, { type: 'runtimeOutput' }>,
): Promise<EntityState> => {
  if (tx.data.protocol !== 'cross-j') throw new Error(`RUNTIME_OUTPUT_PROTOCOL_INVALID:${tx.data.protocol}`);
  assertRuntimeOutputAuthorization(
    tx.data.sourceEntityId,
    tx.data.sourceSignerId,
    tx.data.targetEntityId,
    tx.data.entityTxs,
    currentEntityState,
  );
  if (isSelfRuntimeContinuationOutput(tx.data.sourceEntityId, tx.data.targetEntityId, tx.data.entityTxs)) {
    consumePendingSelfContinuations(currentEntityState, tx.data.entityTxs);
  }
  if (tx.data.entityTxs.length > 1) {
    return applyStagedEntityTxsAtomically(context, currentEntityState, tx.data.entityTxs, {
      authorizedBy: 'runtimeOutput',
      atomicCommand: true,
    });
  }
  return applyEntityTxsInOrder(
    { ...context, entityTxs: tx.data.entityTxs, authorizedBy: 'runtimeOutput' },
    currentEntityState,
  );
};

/** Undoes the book intents and the Account work that were queued since this call. */
const checkpointFrameQueues = ({ bookIntents, env }: ApplyEntityTxsInOrderContext): (() => void) => {
  const books = bookIntents.checkpoint();
  const accounts = env.accountAuthorityEntityStage?.checkpoint?.();
  return () => {
    bookIntents.rollbackTo(books);
    if (accounts) env.accountAuthorityEntityStage?.rollbackTo?.(accounts);
  };
};

const applyStagedEntityTxsAtomically = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  txs: EntityTx[],
  overrides: Pick<ApplyEntityTxsInOrderContext, 'authorizedBy' | 'atomicCommand' | 'plainTxErrorPolicy'>,
): Promise<EntityState> => {
  const rollback = checkpointFrameQueues(context);
  const stagedContext = { ...createStagedContext(context, txs), ...overrides };
  try {
    const applied = await applyEntityTxsInOrder(stagedContext, createEntityFrameCandidateState(state));
    commitStagedEffects(context, stagedContext);
    return applied;
  } catch (error) {
    rollback();
    throw error;
  }
};

/** A transaction that only carries others, or undefined for one that acts itself. */
const applyNestedEntityTx = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  tx: EntityTx,
): Promise<EntityState | undefined> => {
  if (tx.type === 'runtimeOutput') return applyRuntimeOutput(context, state, tx);
  if (tx.type !== 'entityCommand') return undefined;

  const command = assertSignedEntityCommand(context.env, state, tx.data);
  if (getEntityCommandDisposition(state, command) !== 'next') {
    // Exact retries and cancelled slots (not-next nonce) both advance nothing;
    // a cancelled command's nested txs must not execute against the standing
    // committed slot.
    return state;
  }
  const applied = await applyStagedEntityTxsAtomically(context, state, command.txs, {
    authorizedBy: 'command',
    atomicCommand: command.txs.length > 1,
  });
  return advanceEntityCommandNonce(applied, command);
};

const assertEntityTxAuthorization = ({ authorizedBy }: ApplyEntityTxsInOrderContext, tx: EntityTx): void => {
  if (isEntityProtocolTx(tx)) return;
  if (authorizedBy === undefined) {
    throw new Error(`ENTITY_COMMAND_REQUIRED:${tx.type}`);
  }
  if (authorizedBy === 'command' && !isIndividualEntityCommandTx(tx)) {
    throw new Error(`ENTITY_COMMAND_COLLECTIVE_ACTION_REQUIRES_PROPOSAL:${tx.type}`);
  }
  if (authorizedBy === 'collective' && !isCollectiveEntityActionTx(tx)) {
    throw new Error(`ENTITY_COLLECTIVE_ACTION_TX_FORBIDDEN:${tx.type}`);
  }
};

/**
 * After a reconnect our unanswered proposal goes out again, and the peer repeats its last frame because our ACK was
 * lost. Our proposal carries that ACK: the bare ACK must not take its place, or the peer never sees the proposal.
 * Parity: Rust `owed_response`.
 */
const alreadyCarriesAck = (owed: AccountInput | undefined, response: AccountInput): boolean =>
  owed?.kind === 'ack_frame' && response.kind === 'ack' && owed.ack?.height === response.ack.height;

/**
 * At-least-once transport may place several certified copies of one already-committed frame in the same Entity
 * candidate. The final response map already emits one response per bilateral lane; request its exact witness once
 * as well. A same hash under any other type/context is retained and rejected later by the manifest collision guard.
 */
const collectHashToSign = (
  { collectedHashes, collectedHashManifest }: ApplyEntityTxsInOrderContext,
  hashInfo: ApplyEntityTxsInOrderContext['collectedHashes'][number],
): void => {
  const existing = collectedHashManifest.get(hashInfo.hash);
  if (existing?.type === hashInfo.type && existing.context === hashInfo.context) {
    countOp('entity.hash.exactDuplicateCollapsed');
    return;
  }
  collectedHashes.push(hashInfo);
  if (!existing) collectedHashManifest.set(hashInfo.hash, { type: hashInfo.type, context: hashInfo.context });
};

const collectEntityTxResult = (context: ApplyEntityTxsInOrderContext, result: ApplyEntityTxResult): void => {
  context.storageChanges.push(...result.storageChanges);
  context.candidateEffects.push(...result.candidateEffects);
  // Entries stay in reducer-emitted order so a later lane never reorders an
  // earlier obligation. Ordinary Account inputs emit one; a `proposeAccountsNow`
  // recovery marker emits one per retained proposal it re-emits.
  for (const work of result.accountInputWorks ?? []) {
    const accountId = work.accountId.toLowerCase();
    // This is Channel.ts's one flushable lane with an explicit force bit.
    // A later pure ACK sets false and therefore cannot trigger an ACK loop.
    setProposableAccountForce(context.proposableAccounts, accountId, work.force);
    if (work.force) {
      const response = work.response;
      if (response === undefined) {
        throw new Error(`ACCOUNT_FORCED_RESPONSE_BYTES_MISSING:${accountId}`);
      }
      if (!alreadyCarriesAck(context.forcedAccountInputs.get(accountId), response)) {
        context.forcedAccountInputs.set(accountId, response);
      }
    } else {
      context.forcedAccountInputs.delete(accountId);
    }
    const account = result.newState.accounts.get(accountId);
    if (!account) throw new Error(`ACCOUNT_INPUT_WORK_ACCOUNT_MISSING:${accountId}`);
    if (work.force) {
      traceAccountFlushHop('entity-response-required', result.newState.entityId, accountId, account, undefined);
    }
  }
  context.allOutputs.push(
    ...filterEntityFrameBroadcastContinuations(
      context.allOutputs,
      result.outputs,
      result.newState,
      context.entityTxs.some(tx => tx.type === 'j_broadcast'),
    ),
  );
  if (result.jOutputs) context.allJOutputs.push(...result.jOutputs);
  for (const hashInfo of result.hashesToSign ?? []) collectHashToSign(context, hashInfo);
};

/**
 * The last vote stands also when its draft can no longer run: the draft closes with the reason, and the directors read
 * it. Only a typed refusal is such a reason. A plain error stays plain here ('halt'), so every seat sees the same one.
 */
const runApprovedDraft = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  draft: Proposal,
  txs: EntityTx[],
): Promise<EntityState> => {
  try {
    return await applyStagedEntityTxsAtomically(context, state, txs, {
      authorizedBy: 'collective',
      atomicCommand: Boolean(context.atomicCommand || txs.length > 1),
      plainTxErrorPolicy: 'halt',
    });
  } catch (error) {
    if (!(error instanceof FailureDispositionError) || error.disposition !== 'reject') throw error;
    const reason = error instanceof MalformedEntityFrameInputError ? error.rejection : error.message;
    state.proposals.set(draft.id, { ...draft, refused: reason.slice(0, 280) });
    return state;
  }
};

const executeEntityTx = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  tx: EntityTx,
  manualBroadcastInInput: boolean,
): Promise<ApplyEntityTxResult> => {
  assertEntityTxAuthorization(context, tx);
  const result = await applyEntityTx(context.env, state, tx, {
    infraContext: context.entityContext,
    preparedHtlcEntriesByBinding: context.preparedHtlcEntriesByBinding,
    mutableFrameState: true,
    manualBroadcastInInput,
    accountConsensusContext: context.accountConsensusContext,
    entityFrameStartAccounts: context.entityFrameStartAccounts,
    refusedFrames: context.refusedFrames,
    bookIntentSlot: context.bookIntents.openSlot(),
    acknowledgedBookFrames: context.acknowledgedBookFrames,
    ...(context.atomicCommand ? { atomicCommand: true } : {}),
    ...(context.activatedBoard ? { activatedBoard: context.activatedBoard } : {}),
  });
  if (!result.skippedError) return result;
  const refusal = new MalformedEntityFrameInputError(String(tx.type), result.skippedError);
  // The Account batch judged every input of this frame at once, so its first refusal names them all.
  const refusedInputs = tx.type === 'accountInput'
    ? context.env.accountAuthorityEntityStage?.refusedAccountInputs?.()
    : undefined;
  if (refusedInputs) refusal.refusedInputs = refusedInputs;
  throw refusal;
};

const applyRegularEntityTx = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  tx: EntityTx,
  manualBroadcastInInput: boolean,
): Promise<EntityState> => {
  const txProfileStartMs = getPerfMs();
  const result = await executeEntityTx(context, state, tx, manualBroadcastInInput);
  let nextState = result.newState;
  collectEntityTxResult(context, result);
  const approved = result.approvedEntityTxs ?? [];
  if (approved.length > 0 && result.approvedDraft) {
    nextState = await runApprovedDraft(context, nextState, result.approvedDraft, approved);
  } else if (approved.length > 1) {
    nextState = await applyStagedEntityTxsAtomically(context, nextState, approved, {
      authorizedBy: 'collective',
      atomicCommand: true,
    });
  } else if (approved.length === 1) {
    // Not staged: its broadcast continuation is compared with what the frame has queued already.
    nextState = await applyEntityTxsInOrder(
      { ...context, entityTxs: approved, authorizedBy: 'collective' },
      nextState,
    );
  }
  await applyEntityTxReturnedEffects(context, nextState, tx, txProfileStartMs, result);
  return nextState;
};

export const assertEntityJBroadcastOrder = (entityTxs: readonly EntityTx[]): boolean => {
  const broadcastIndex = entityTxs.findIndex(tx => tx.type === 'j_broadcast');
  const broadcast = entityTxs[broadcastIndex];
  if (broadcast) {
    const broadcastCount = entityTxs.filter(tx => tx.type === 'j_broadcast').length;
    if (broadcastCount !== 1) {
      throw new MalformedEntityFrameInputError('j_broadcast', 'ENTITY_J_BROADCAST_DUPLICATE');
    }
    if (broadcastIndex !== entityTxs.length - 1) {
      throw new MalformedEntityFrameInputError('j_broadcast', 'ENTITY_J_BROADCAST_MUST_BE_LAST');
    }
  }
  // A Hub leaves its own send to a manual one, and an automatic one does not take the deposits of that Hub.
  return broadcast !== undefined && isExplicitBroadcast(broadcast);
};

async function applyEntityTxsInOrder(
  context: ApplyEntityTxsInOrderContext,
  initialState: EntityState,
): Promise<EntityState> {
  let currentEntityState = initialState;
  const manualBroadcastInInput = assertEntityJBroadcastOrder(context.entityTxs);

  // Preserve WAL transaction order exactly during live processing and replay.
  // Reordering batched txs can change bilateral account state transitions
  // (e.g., openAccount + accountInput ACK in same frame).
  for (const entityTx of context.entityTxs) {
    try {
      currentEntityState = await applyNestedEntityTx(context, currentEntityState, entityTx)
        ?? await applyRegularEntityTx(context, currentEntityState, entityTx, manualBroadcastInInput);
    } catch (error) {
      // Rebind on each recursive unwind: only the outer signed command is
      // admitted to the mempool. Retaining its failing child would prevent
      // atomic eviction and turn an expected rejection into a Runtime halt.
      if (error instanceof MalformedEntityFrameInputError) {
        error.frameTx = entityTx;
        throw error;
      }
      const isDowngradableReject =
        !(error instanceof StorageFailureError)
        && (!(error instanceof FailureDispositionError) || error.disposition === 'reject');
      if (context.plainTxErrorPolicy === 'reject' && isDowngradableReject) {
        const message = error instanceof Error ? error.message : String(error);
        const rawCode = message.split(':')[0]?.trim() || 'ENTITY_TX_UNEXPECTED_ERROR';
        entityLog.warn('tx.unexpected_error_downgraded_to_reject', {
          entity: shortId(currentEntityState.entityId),
          txType: entityTx.type,
          code: rawCode,
          message,
        });
        const downgraded = new MalformedEntityFrameInputError(String(entityTx.type), message);
        downgraded.frameTx = entityTx;
        throw downgraded;
      }
      throw error;
    }
  }
  return currentEntityState;
}

const createFrameQueues = (): EntityFrameQueues => ({
  allOutputs: [],
  allJOutputs: [],
  collectedHashes: [],
  collectedHashManifest: new Map(),
  proposableAccounts: new Map(),
  forcedAccountInputs: new Map(),
  allSwapOffersCreated: [],
  allSwapCancelRequests: [],
  allSwapOffersCancelled: [],
  acknowledgedBookFrames: new Map(),
  candidateEffects: [],
  storageChanges: [],
});

/** The same frame, with empty queues: nothing that the staged transactions emit counts before they all pass. */
const createStagedContext = (
  parent: ApplyEntityTxsInOrderContext,
  entityTxs: EntityTx[],
): ApplyEntityTxsInOrderContext => ({
  ...parent,
  ...createFrameQueues(),
  entityTxs,
  authorizedBy: 'collective',
});

const commitStagedEffects = (
  parent: ApplyEntityTxsInOrderContext,
  staged: ApplyEntityTxsInOrderContext,
): void => {
  parent.storageChanges.push(...staged.storageChanges);
  parent.candidateEffects.push(...staged.candidateEffects);
  parent.allOutputs.push(...staged.allOutputs);
  parent.allJOutputs.push(...staged.allJOutputs);
  parent.allSwapOffersCreated.push(...staged.allSwapOffersCreated);
  parent.allSwapCancelRequests.push(...staged.allSwapCancelRequests);
  parent.allSwapOffersCancelled.push(...staged.allSwapOffersCancelled);
  for (const [id, hash] of staged.acknowledgedBookFrames) parent.acknowledgedBookFrames.set(id, hash);
  // The stage knows only its own work: the frame can owe the peer an ACK already.
  for (const [accountId, force] of staged.proposableAccounts) {
    markProposableAccount(parent.proposableAccounts, accountId, force);
  }
  for (const [accountId, response] of staged.forcedAccountInputs) {
    parent.forcedAccountInputs.set(accountId, response);
  }
  for (const hashInfo of staged.collectedHashes) collectHashToSign(parent, hashInfo);
};

/**
 * A board of several signers sends the batch that its frame asks for in that same frame, as a scheduled wake does.
 * A second frame would need every signature again, and by then a signer can be away: an answer to a dispute, already
 * agreed, would miss its day. The board that signs this frame signs the batch hash with it.
 */
const broadcastSharedBoardDraft = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
): Promise<EntityState> => {
  if (isSingleSignerBoard(state.config)) return state;
  const others = context.allOutputs.filter(output => !isPureSelfJBroadcast(output, state.entityId));
  if (others.length === context.allOutputs.length) return state;
  context.allOutputs.splice(0, context.allOutputs.length, ...others);
  if (state.jBatchState?.sentBatch) {
    // A later step of this frame has sent a batch. What is left goes out when that one ends.
    if (hasAutomaticWork(state.jBatchState)) state.jBatchState.autoBroadcastDraft = true;
    return state;
  }
  return applyEntityTxsInOrder(
    { ...context, entityTxs: [automaticBroadcast()], authorizedBy: 'collective' },
    state,
  );
};

const materializeSettlementContinuation = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
): Promise<EntityState> => {
  const stage = context.env.accountAuthorityEntityStage;
  const disposition = selectSettlementContinuation(
    state,
    stage ? accountId => stage.stagedAccountTxs(accountId).some(tx => tx.type === 'settle_transition') : undefined,
  );
  if (disposition.kind === 'none' || disposition.kind === 'wait') return state;
  if (disposition.kind === 'discard') {
    state.settlementContinuations?.delete(disposition.counterpartyId);
    addMessages(state, [`Settlement continuation cleared: ${disposition.reason.replaceAll('_', ' ')}`]);
    // Two proposals can cross on the way, and the peer may clear ours: the person learns that the withdrawal is over.
    context.candidateEffects.push({ kind: 'runtimeEvent', eventName: 'SettlementRefused', data: {
      entityId: state.entityId, counterpartyId: disposition.counterpartyId, reason: disposition.reason,
    } });
    return state;
  }
  const manualBroadcastInInput = assertEntityJBroadcastOrder(disposition.txs);
  const stagedContext = createStagedContext(context, disposition.txs);
  const rollback = checkpointFrameQueues(context);
  let draftState = createEntityFrameCandidateState(state);
  try {
    for (const entityTx of disposition.txs) {
      const txProfileStartMs = getPerfMs();
      const result = await executeEntityTx(stagedContext, draftState, entityTx, manualBroadcastInInput);
      if (entityTx.type === 'settle_execute' && result.settlementQueued !== true) {
        // Stale signatures: abort the whole continuation without publishing a
        // partial batch or erasing the intent.
        rollback();
        return state;
      }
      draftState = result.newState;
      collectEntityTxResult(stagedContext, result);
      await applyEntityTxReturnedEffects(stagedContext, draftState, entityTx, txProfileStartMs, result);
    }
  } catch (error) {
    rollback();
    // Nobody sent this step now, so nobody can be refused: the intent waits as it does for a signature.
    if (error instanceof FailureDispositionError && error.disposition === 'reject') {
      entityLog.warn('settlement_continuation.deferred', {
        entity: shortId(state.entityId),
        counterparty: shortId(disposition.counterpartyId),
        reason: error.message,
      });
      return state;
    }
    throw error;
  }
  commitStagedEffects(context, stagedContext);
  draftState.settlementContinuations?.delete(disposition.counterpartyId);
  return draftState;
};

// Exhaustive classification of all 23 AccountTx variants against ProofBody
// (watchSeed, disputeConfig, deltas keys + offdelta, locks, swapOffers, pulls, subcontracts).
// - set_credit_limit mutates ProofBody ONLY when !deltas.has(tokenId) (handleSetCreditLimit
//   inserts a new Delta row via createDeltaDraft, shifting ProofBody.tokenIds/offdeltas and
//   halting Stage-3 workers with POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH if a Hanko was
//   signed before it). For an existing tokenId it changes only left/rightCreditLimit.
// - credit_request, rebalance_policy, swap_cancel_request, and lending_borrow_request
//   never insert deltas or alter any ProofBody / settlement-hash field.
// - All other 18 variants mutate ProofBody; unknown tx types fail closed.
const mutatesAccountProofBody = (account: AccountReplica, tx: AccountTx): boolean => {
  switch (tx.type) {
    case 'set_credit_limit':
      return !account.state.deltas.has(tx.data.tokenId);
    case 'credit_request':
    case 'rebalance_policy':
    case 'swap_cancel_request':
    case 'lending_borrow_request':
      return false;
    case 'add_delta':
    case 'direct_payment':
    case 'htlc_lock':
    case 'htlc_resolve':
    case 'cross_pull_lock':
    case 'cross_pull_close':
    case 'swap_offer':
    case 'swap_resolve':
    case 'lending_fund':
    case 'lending_rate':
    case 'lending_repay':
    case 'lending_disburse':
    case 'lending_close_request':
    case 'lending_close_payout':
    case 'request_collateral':
    case 'rebalance_refund':
    case 'settle_transition':
    case 'j_event_claim':
      return true;
    default: {
      const unsupported: never = tx;
      const type = typeof unsupported === 'object' && unsupported !== null ? Reflect.get(unsupported, 'type') : undefined;
      throw new Error(`ACCOUNT_TX_TYPE_UNSUPPORTED:${String(type ?? 'missing')}`);
    }
  }
};

async function materializeDeferredSettlementApprovals(
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
): Promise<void> {
  const { env, accountConsensusContext, proposableAccounts, collectedHashes } = context;
  const deferred = state.deferredAccountProposals;
  if (!deferred || deferred.size === 0) return;
  const stagedAccountTxs = (id: string) => env.accountAuthorityEntityStage?.stagedAccountTxs(id) ?? [];
  for (const [accountId, approvedHash] of [...deferred.entries()].sort(([left], [right]) =>
    compareStableText(left, right),
  )) {
    const visible = state.accounts.get(accountId);
    if (!visible) throw new Error(`SETTLEMENT_DEFERRED_ACCOUNT_MISSING:${accountId}`);
    // Check stagedTxs for settle_transition so a same-frame settle_update/settle_reject
    // never lets materializeDeferredSettlementApprovals queue a stale Hanko for the old workspace.
    const staged = stagedAccountTxs(accountId);
    if (visible.pendingFrame || hasPendingSettlementTransition(visible, staged)) continue;
    const workspace = visible.state.settlementWorkspace;
    const currentHash = workspace ? assertCanonicalSettlementWorkspace(visible.state, workspace) : undefined;
    if (!workspace || currentHash !== approvedHash) {
      deferred.delete(accountId);
      entityLog.warn('settlement.approval_invalidated', {
        account: shortId(accountId),
        approvedHash: shortHash(approvedHash),
        currentHash: currentHash ? shortHash(currentHash) : 'missing',
      });
      addMessages(state, [`⚠️ Settlement approval expired because the workspace changed`]);
      continue;
    }
    const peerHankoPinsAccountState = Boolean(
      workspace.settlementHash || workspace.leftHanko || workspace.rightHanko || workspace.postSettlementDisputeProof,
    );
    // An unsigned workspace must wait for ordinary Account work in mempool AND
    // ProofBody-mutating stagedTxs (e.g. same-frame swap_resolve / htlc_resolve)
    // to drain: signing a Hanko over a ProofBody before a staged swap_resolve
    // commits halts Stage-3 workers with POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH.
    // Once a peer Hanko pins the proof, ordinary financial txs are frozen and
    // cannot drain; waiting would deadlock the counter-Hanko.
    // Request-only staged txs (e.g. swap_cancel_request without swap_resolve)
    // do not alter ProofBody and must not block a due settlement.
    if (!peerHankoPinsAccountState) {
      const logicalQueue = staged.length > 0 ? [...visible.mempool, ...staged] : visible.mempool;
      const proofWork = logicalQueue.filter(tx => !heldForwardWaits(visible, tx) && mutatesAccountProofBody(visible, tx));
      if ((visible.status ?? 'active') !== 'active' && logicalQueue.length > 0) continue;
      if (proofWork.length > 0) {
        const locksFull = (visible.state.locks?.size ?? 0) >= LIMITS.MAX_ACCOUNT_HTLC_LOCKS;
        const hasBackpressuredForwardedHtlc = !locksFull && proofWork.some(tx => {
          if (tx.type !== 'htlc_lock') return false;
          const route = state.paybook.entries.get(tx.data.hashlock);
          if (!route || !hasInboundPayment(route)) return false;
          const inboundId = route.inboundEntity.trim().toLowerCase();
          const inboundAccount = state.accounts.get(inboundId);
          return inboundAccount !== undefined
            && accountMempoolHeadroom(inboundAccount) - stagedAccountTxs(inboundId).length <= 0;
        });
        if (
          hasBackpressuredForwardedHtlc
          || hasAccountWorkNow(env, state, { ...visible, mempool: proofWork }, state.timestamp, [], stagedAccountTxs)
        ) {
          continue;
        }
      }
    }
    if (accountMempoolHeadroom(visible) - staged.length <= 0) continue;
    const account = getEntityAccountForWrite(state.accounts, accountId);
    if (!account) throw new Error(`SETTLEMENT_DEFERRED_ACCOUNT_MISSING:${accountId}`);
    const draft = buildSettlementHankoDraft(account, state, accountId, env);
    const admission = await applyAccountInput(accountConsensusContext, account, { kind: 'enqueue', txs: [draft.tx] });
    if (!admission.ok || admission.admittedAccountTxCount !== 1) {
      throw new Error(`SETTLEMENT_DEFERRED_HANKO_NOT_ADMITTED:${accountId}`);
    }
    recordAccountChange(context, state, accountId);
    collectedHashes.push(...draft.hashesToSign);
    markProposableAccount(proposableAccounts, accountId);
    deferred.delete(accountId);
  }
}

function refreshStaleUncommittedSettlementHankos(context: ApplyEntityTxsInOrderContext, state: EntityState): void {
  for (const accountId of [...getQueuedAccountIds(state)].sort(compareStableText)) {
    const visible = state.accounts.get(accountId);
    if (!visible) throw new Error(`QUEUED_ACCOUNT_INDEX_STALE:${accountId}`);
    const workspace = visible.state.settlementWorkspace;
    const stale = staleSettlementHankos(visible);
    if (stale.length === 0) continue;
    const shouldResign = Boolean(
      workspace
      && workspace.nonceAtSign === undefined
      && stale.some(entry => entry.matchesWorkspace),
    );
    const workspaceHash = shouldResign && workspace
      ? assertCanonicalSettlementWorkspace(visible.state, workspace)
      : undefined;

    const account = getEntityAccountForWrite(state.accounts, accountId);
    if (!account) throw new Error(`QUEUED_ACCOUNT_INDEX_STALE:${accountId}`);
    // The Account worker holds this queue too, and its copy replaces ours after the proposal.
    applyEntityAccountEnvelopeUpdate(context.env, accountId, account, { type: 'dropStaleSettlementHankos' });
    recordAccountChange(context, state, accountId);
    if (workspaceHash) {
      state.deferredAccountProposals = ensureEntityCollectionCandidate(state.deferredAccountProposals, value => value);
      const existing = state.deferredAccountProposals.get(accountId);
      if (existing && existing !== workspaceHash) {
        throw new Error(`SETTLEMENT_REFRESH_DEFERRED_CONFLICT:${accountId}:${existing}:${workspaceHash}`);
      }
      state.deferredAccountProposals.set(accountId, workspaceHash);
    }
    entityLog.info(shouldResign ? 'settlement.stale_hanko_refreshed' : 'settlement.orphan_hanko_dropped', {
      account: shortId(accountId),
      expectedNonce: shouldResign ? getNextSettlementNonce(account) : (workspace?.nonceAtSign ?? null),
      staleNonces: stale.map(({ nonce }) => nonce).sort((left, right) => left - right),
    });
  }
}

type AccountFrameProposal = Awaited<ReturnType<typeof proposeAccountFrame>>;

const proposeAccountFrameCandidate = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  accountKey: string,
  account: AccountReplica,
  crossJOpeningProposalTxs: readonly AccountTx[] | undefined,
  scheduleAccount: (accountId: string) => void,
): Promise<AccountFrameProposal | undefined> => {
  const { collectedHashes, proposableAccounts } = context;
  const authorityScope = context.accountConsensusContext.accountAuthorityExecutionScope;
  const authorityPrepared = authorityScope?.hasPreparedAccountProposal?.(accountKey) === true;
  if (authorityScope?.hasPreparedAccountProposal) {
    if (!authorityPrepared) return undefined;
  } else if (!accountHasProposableMempool(account)) {
    return undefined;
  }
  const proposal = await proposeAccountFrame(
    context.accountConsensusContext,
    account,
    state.timestamp,
    state.lastFinalizedJHeight,
    crossJOpeningProposalTxs,
  );
  if ('failedLendingDisbursements' in proposal && proposal.failedLendingDisbursements) {
    applyRejectedLendingDraws(state, account, proposal.failedLendingDisbursements);
  }
  if ('accountChanged' in proposal && proposal.accountChanged) {
    recordAccountChange(context, state, accountKey);
  }
  if (isProposedAccountFrame(proposal) && proposal.hashesToSign) {
    collectedHashes.push(...proposal.hashesToSign);
  }
  if (proposal.ok) {
    context.candidateEffects.push(...refusedAccountIntentEvents(state.entityId, accountKey, proposal));
  }
  for (const { hashlock, reason } of ('failedHtlcLocks' in proposal ? proposal.failedHtlcLocks : undefined) ?? []) {
    const followup = failedProposalHtlcFollowup(state, { hashlock, reason });
    if (followup.kind === 'absent') continue;
    if (followup.kind === 'originated') {
      if (!failOriginatedPayment(state, context.candidateEffects, hashlock, reason)) {
        throw haltRuntimeFailure(
          'HTLC_ORIGINATED_FAILURE_ROUTE_REQUIRED',
          `HTLC_ORIGINATED_FAILURE_ROUTE_REQUIRED:${hashlock}`,
        );
      }
      continue;
    }
    const inboundAccount = getEntityAccountForWrite(state.accounts, followup.accountId);
    if (!inboundAccount) {
      throw haltRuntimeFailure(
        'HTLC_FORWARD_FAILURE_ACCOUNT_MISSING',
        `HTLC_FORWARD_FAILURE_ACCOUNT_MISSING:${hashlock}:${followup.accountId}`,
      );
    }
    const admission = await applyAccountInput(context.accountConsensusContext, inboundAccount, followup.input);
    if (!admission.ok || admission.admittedAccountTxCount === 0) {
      throw haltRuntimeFailure(
        'HTLC_FORWARD_FAILURE_RESOLVE_NOT_ADMITTED',
        `HTLC_FORWARD_FAILURE_RESOLVE_NOT_ADMITTED:${hashlock}:${reason}`,
      );
    }
    recordAccountChange(context, state, followup.accountId);
    markProposableAccount(proposableAccounts, followup.accountId);
    scheduleAccount(followup.accountId);
    terminatePayment(state, hashlock);
  }
  for (const { orderId, reason } of ('endedOpenings' in proposal ? proposal.endedOpenings : undefined) ?? []) {
    context.allOutputs.push(...endCrossJurisdictionOpening(state, orderId, reason, accountKey));
  }
  return proposal;
};

const assertForcedAccountInputPreserved = (accountKey: string, required: AccountInput, final: AccountInput): void => {
  const requiredAck = accountInputAck(required);
  const requiredProposal = accountInputProposal(required);
  if (requiredAck && safeStringify(accountInputAck(final)) !== safeStringify(requiredAck)) {
    throw new Error(`ACCOUNT_FORCED_ACK_NOT_BUNDLED:${accountKey}:${requiredAck.height}`);
  }
  if (requiredProposal && safeStringify(accountInputProposal(final)) !== safeStringify(requiredProposal)) {
    throw new Error(`ACCOUNT_FORCED_PROPOSAL_NOT_PRESERVED:${accountKey}:${requiredProposal.frame.height}`);
  }
};

const routeFinalAccountInput = (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  accountKey: string,
  counterpartyId: string,
  input: AccountInput,
  proposal: AccountFrameProposal | undefined,
): void => {
  const { env, allOutputs } = context;
  const sourceEntityId = state.entityId.trim().toLowerCase();
  const inputSourceEntityId = input.fromEntityId.trim().toLowerCase();
  if (inputSourceEntityId !== sourceEntityId) {
    throw haltRuntimeFailure(
      'ACCOUNT_OUTPUT_SOURCE_ENTITY_MISMATCH',
      `ACCOUNT_OUTPUT_SOURCE_ENTITY_MISMATCH:${safeStringify({
        sourceEntityId,
        inputSourceEntityId,
        targetEntityId: input.toEntityId,
        accountKey,
      })}`,
    );
  }
  // Entity consensus commits the destination Entity and exact Account payload.
  // It deliberately does not choose a validator replica: validator topology,
  // local keys and recovery hints belong to the parent Runtime. Runtime binds
  // this output to an exact signer before committing its own frame.
  allOutputs.push({
    entityId: input.toEntityId,
    entityTxs: [{ type: 'accountInput', data: withOpeningRefusal(state, input) }],
  });
  if (!proposal) return;
  addMessages(state, proposal.events);
  emitScopedEvents(
    env,
    'account',
    `E/A/${state.entityId.slice(-4)}:${counterpartyId.slice(-4)}/propose`,
    proposal.events,
    {
      entityId: state.entityId,
      counterpartyId,
      frameHeight: accountInputReferenceHeight(input),
      accountKey,
    },
    state.entityId,
  );
};

/**
 * The authoritative engine selected against the exact candidate before
 * proposal. Its published mempool now contains later cohorts, so consume the
 * captured selection instead of selecting those later arrivals a second time.
 */
function resolveCrossJOpeningProposalTxs(
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  accountKey: string,
  account: AccountReplica,
): readonly AccountTx[] | null | undefined {
  const authority = context.accountConsensusContext.accountAuthorityExecutionScope;
  if (authority?.consumeDeferredAccountProposalWait?.(accountKey) === true) {
    return null;
  }
  if (authority?.hasPreparedAccountProposal?.(accountKey) === true) {
    if (!authority.preparedAccountProposalTxs) {
      throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_SELECTION_REQUIRED');
    }
    return authority.preparedAccountProposalTxs(accountKey);
  }
  return selectAccountProposalMempoolTxs(context.env, state, account);
}

async function proposePendingAccountFrames(
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  verifiedOutboundAccounts: ReadonlySet<string> | undefined,
): Promise<number> {
  const worklist = createCanonicalAccountWorklist(context.proposableAccounts);
  let proposedFrames = 0;

  while (true) {
    const work = worklist.take();
    if (!work) break;
    const { accountId: accountKey, force } = work;
    // The worker already installed these shells. Consuming its prepared result
    // only reads them. A failed HTLC still claims its follow-up target for write.
    const account = verifiedOutboundAccounts?.has(accountKey)
      ? state.accounts.get(accountKey)
      : getEntityAccountForWrite(state.accounts, accountKey);
    if (!account) {
      throw new Error(`ACCOUNT_FLUSH_ACCOUNT_MISSING:${accountKey}`);
    }
    const { counterparty } = getAccountPerspective(account.state, state.entityId);

    const crossJOpeningProposalTxs = resolveCrossJOpeningProposalTxs(context, state, accountKey, account);
    if (crossJOpeningProposalTxs === null && !force) {
      worklist.unschedule(accountKey);
      entityLog.debug('account.cross_j_opening_cohort_wait', {
        account: shortId(accountKey),
        entity: shortId(state.entityId),
      });
      continue;
    }

    const requiredResponse = force ? context.forcedAccountInputs.get(accountKey) : undefined;
    if (force && requiredResponse === undefined) {
      throw new Error(`ACCOUNT_FORCED_RESPONSE_MISSING:${accountKey}:${account.currentHeight}`);
    }
    traceAccountFlushHop('entity-flush-start', state.entityId, accountKey, account, requiredResponse, {
      proposable: accountHasProposableMempool(account),
    });

    const proposal =
      crossJOpeningProposalTxs === null
        ? undefined
        : await proposeAccountFrameCandidate(context, state, accountKey, account, crossJOpeningProposalTxs, accountId => {
            worklist.add(accountId);
          });
    // Idle/rejected Account attempts are not frames. Counting either result as
    // committed work keeps an otherwise empty Entity preview alive, advances
    // Entity height, and immediately schedules the same impossible attempt
    // again. Only an actual Account proposal is causal work worth certifying.
    // An attempt without a frame signs nothing, also when an ACK leaves here.
    const proposed = proposal && isProposedAccountFrame(proposal) ? proposal : undefined;
    if (proposed) proposedFrames += 1;

    const finalAccountInput = proposed?.accountInput ?? requiredResponse;
    traceAccountFlushHop('entity-flush-done', state.entityId, accountKey, account, requiredResponse, {
      proposalDisposition: proposal === undefined ? 'none' : isProposedAccountFrame(proposal) ? 'proposed' : 'rejected',
      finalInputKind: finalAccountInput?.kind ?? null,
    });
    if (!finalAccountInput) continue;
    if (requiredResponse) {
      assertForcedAccountInputPreserved(accountKey, requiredResponse, finalAccountInput);
    }
    routeFinalAccountInput(context, state, accountKey, counterparty, finalAccountInput, proposed);
  }

  return proposedFrames;
}

/** What the matching did, for the frame profile. */
type OrderbookFrameStats = Readonly<{
  hasPersistedCrossJurisdictionBook: boolean;
  orderbookMatched: boolean;
  orderbookMempoolOps: number;
  orderbookBookUpdates: number;
  orderbookCrossFills: number;
}>;

const collectOffersForMatching = (
  state: EntityState,
  created: SwapOfferEvent[],
): WorkingOrderbookOffer[] => {
  const hubEntity = normalizeEntityRef(state.entityId);
  const enriched = created.map(offer => {
    const fromEntity = normalizeEntityRef(offer.fromEntity);
    const toEntity = normalizeEntityRef(offer.toEntity);
    return normalizeSwapOfferForOrderbook(offer, fromEntity === hubEntity ? toEntity : fromEntity);
  });
  const seen = new Set<string>();
  const admitted: WorkingOrderbookOffer[] = [];
  for (const offer of enriched) {
    const key = swapKey(offer.accountId, offer.offerId);
    if (seen.has(key)) continue;
    seen.add(key);
    // Same-j Account frames are committed by both endpoints, but an offer is
    // listed only by its counterparty matcher. A maker that also operates an
    // orderbook must not duplicate its own offer in a second canonical book.
    const makerEntityId = offer.makerIsLeft ? offer.fromEntity : offer.toEntity;
    if (!offer.crossJurisdiction && makerEntityId === hubEntity) {
      entityLog.debug('orderbook.skip_local_maker', {
        offer: shortOrder(offer.offerId, 8),
        entity: shortId(state.entityId, 8),
      });
      continue;
    }
    if (offer.crossJurisdiction && crossJurisdictionBookOwnerRef(offer.crossJurisdiction) !== hubEntity) {
      entityLog.debug('crossj.orderbook.skip_non_owner', {
        offer: shortOrder(offer.offerId, 8),
        owner: shortId(crossJurisdictionBookOwnerRef(offer.crossJurisdiction), 8),
        current: shortId(state.entityId, 8),
      });
      continue;
    }
    const candidate = admitOrderbookOfferForMatching(state, offer);
    if (candidate) admitted.push(candidate);
  }
  entityLog.debug('orderbook.offers_enriched', { local: enriched.length, admitted: admitted.length });
  return admitted;
};

type OrderbookMatchResult = ReturnType<typeof processOrderbookSwaps>;

const applyOrderbookAccountTxs = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  result: OrderbookMatchResult,
  accountOutputVerifiedOffers: ReadonlySet<string>,
): Promise<void> => {
  const localBatches = new Map<string, { account: AccountReplica; txs: AccountTx[] }>();
  for (const { accountId, tx } of result.accountTxs) {
    if (
      tx.type === 'swap_resolve' &&
      !state.accounts.get(accountId)?.state.swapOffers?.has(tx.data.offerId) &&
      !accountOutputVerifiedOffers.has(swapKey(accountId, tx.data.offerId))
    ) {
      throw haltRuntimeFailure(
        'ORDERBOOK_SWAP_OWNER_NOT_LOCAL',
        `ORDERBOOK_SWAP_OWNER_NOT_LOCAL: account=${accountId} offer=${tx.data.offerId} entity=${state.entityId}`,
      );
    }
    const account = getEntityAccountForWrite(state.accounts, accountId);
    if (!account) {
      throw haltRuntimeFailure(
        'ORDERBOOK_ACCOUNT_TX_ACCOUNT_MISSING',
        `ORDERBOOK_ACCOUNT_TX_ACCOUNT_MISSING: account=${accountId} entity=${state.entityId} tx=${tx.type}`,
      );
    }
    const batch = localBatches.get(accountId);
    if (batch) batch.txs.push(tx);
    else localBatches.set(accountId, { account, txs: [tx] });
  }
  for (const [accountId, { account, txs }] of localBatches) {
    await admitOrderbookAccountTxBatch(context.accountConsensusContext, account, txs);
    markProposableAccount(context.proposableAccounts, accountId);
    recordAccountChange(context, state, accountId);
    entityLog.debug('orderbook.account_txs_queued', {
      account: shortId(accountId, 8),
      count: txs.length,
    });
  }
};

const commitOrderbookMatchResult = (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  ext: OrderbookExtState,
  result: OrderbookMatchResult,
): void => {
  const tradeCounts = new Map<string, number>();
  let matchedSwaps = 0;
  for (const { pairId, book } of result.bookUpdates) {
    const previous = tradeCounts.get(pairId) ?? ext.books.get(pairId)?.tradeCount ?? 0;
    if (book.tradeCount < previous) {
      throw new Error(
        `ORDERBOOK_TRADE_COUNT_REGRESSION:pair=${pairId}:previous=${previous}:next=${book.tradeCount}`,
      );
    }
    matchedSwaps += book.tradeCount - previous;
    tradeCounts.set(pairId, book.tradeCount);
  }
  installBookUpdates(context, state, ext, result);
  if (result.crossJurisdictionFills.length > 0) {
    entityLog.info('crossj.firm_fills_recorded', { count: result.crossJurisdictionFills.length });
    // Fill progress is Hub-internal: apply it to the route and its book
    // row AFTER the matcher book is installed, so the row rests at the
    // quantized remainder floor(total·r/65535) (Rust re-materializes the same),
    // not at the executed lots. The source Hub gets the same progress locally
    // or as a sibling output; the Account offers only learn the outcome at close.
    for (const fill of result.crossJurisdictionFills) {
      applyCrossJurisdictionOrderbookFill(state, fill, context.allOutputs, context.storageChanges);
    }
  }
  if (matchedSwaps > 0) {
    context.candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'SwapMatched',
      data: { entityId: state.entityId, count: matchedSwaps },
    });
  }
};

async function applyOrderbookMatching(
  context: ApplyEntityTxsInOrderContext,
  currentEntityState: EntityState,
  offers: SwapOfferEvent[],
  resumeSamePairIds: readonly string[],
): Promise<OrderbookFrameStats> {
  const { env } = context;
  const books = currentEntityState.orderbookExt?.books;
  const hasPersistedCrossJurisdictionBook = Boolean(
    books instanceof EntityCandidateMap
      ? books.someKey(pairId => pairId.startsWith('cross:'))
      : books && Array.from(books.keys()).some(pairId => pairId.startsWith('cross:')),
  );
  const stats: OrderbookFrameStats = {
    hasPersistedCrossJurisdictionBook,
    orderbookMatched: false,
    orderbookMempoolOps: 0,
    orderbookBookUpdates: 0,
    orderbookCrossFills: 0,
  };
  // Account offer commits are bilateral, so both endpoint Entities observe
  // them. Only the endpoint that explicitly owns orderbookExt is a matcher;
  // the user endpoint commits Account state and intentionally does no book
  // work. This is an ownership boundary, not an alternate settlement path.
  if (!currentEntityState.orderbookExt) return stats;
  if (offers.length === 0 && resumeSamePairIds.length === 0 && !hasPersistedCrossJurisdictionBook) {
    return stats;
  }

  entityLog.debug('orderbook.matching', {
    offers: offers.length,
    hasPersistedCrossJurisdictionBook,
  });

  const offersToMatch = collectOffersForMatching(currentEntityState, offers);
  const accountOutputVerifiedOffers = new Set(
    offersToMatch.filter(offer => offer.accountOutputVerified).map(offer => swapKey(offer.accountId, offer.offerId)),
  );
  const stack = getJurisdictionIdentityRef(currentEntityState.config.jurisdiction);
  const registry = getJReplicaByJurisdictionRef(env, stack)?.tokenRegistry;
  if (!registry) {
    throw haltRuntimeFailure('ORDERBOOK_TOKEN_REGISTRY_MISSING', `ORDERBOOK_TOKEN_REGISTRY_MISSING:${stack}`);
  }
  const matchStartedUs = nowMicros();
  let matchResult: OrderbookMatchResult;
  try {
    matchResult = processOrderbookSwaps(currentEntityState, offersToMatch, {
      tokenRegistry: registry,
      resumeSamePairIds,
      stagedAccountTxs: accountId => env.accountAuthorityEntityStage?.stagedAccountTxs(accountId) ?? [],
    });
  } finally {
    recordNestedPerfUs(env.nestedPerfUs, 'books', matchStartedUs);
  }
  // Matching is pure; only these two stages mutate the isolated Entity frame.
  await applyOrderbookAccountTxs(context, currentEntityState, matchResult, accountOutputVerifiedOffers);
  commitOrderbookMatchResult(context, currentEntityState, currentEntityState.orderbookExt, matchResult);
  return {
    ...stats,
    orderbookMatched: true,
    orderbookMempoolOps: matchResult.accountTxs.length,
    orderbookBookUpdates: matchResult.bookUpdates.length,
    orderbookCrossFills: matchResult.crossJurisdictionFills.length,
  };
}

async function applySwapCancelRequests(
  context: ApplyEntityTxsInOrderContext,
  currentEntityState: EntityState,
): Promise<void> {
  const { env, allSwapCancelRequests, allOutputs, storageChanges } = context;
  if (allSwapCancelRequests.length === 0) return;

  const routedCancels = routeRemoteCrossJurisdictionBookCancels(currentEntityState, allSwapCancelRequests);
  allOutputs.push(...routedCancels.outputs);

  const localBookCancels = routedCancels.localBookCancels;
  if (localBookCancels.length === 0) return;
  // The same bilateral cancel event is visible to the user and matcher. Only
  // the matcher owns the canonical book and may enqueue its swap_resolve.
  // A non-matcher substitute must never be synthesized here.
  if (!currentEntityState.orderbookExt) return;

  const cancelResult = processOrderbookCancels(
    currentEntityState,
    localBookCancels,
    accountId => env.accountAuthorityEntityStage?.stagedAccountTxs(accountId) ?? [],
  );
  await applyOrderbookAccountTxs(context, currentEntityState, cancelResult, new Set());
  for (const fill of cancelResult.crossJurisdictionFills) {
    applyCrossJurisdictionOrderbookFill(currentEntityState, fill, allOutputs, storageChanges);
  }
  installBookUpdates(context, currentEntityState, currentEntityState.orderbookExt, cancelResult);
}

export type EntityFrameResult = {
  newState: EntityState;
  outputs: EntityOutput[];
  jOutputs: JInput[];
  candidateEffects: EntityCandidateEffect[];
  storageChanges: RuntimeOverlayRecord[];
  proposableAccounts: string[];
  accountsToProposeFramesCount: number;
  events: EntityFrameEvent[];
  collectedHashes: Array<{ hash: string; type: HashType; context: string }>;
};

type EntityFrameWorkingSet = Readonly<{
  authorityTransitionOnly: boolean;
  state: EntityState;
  context: ApplyEntityTxsInOrderContext;
}>;

const initializeEntityFrameState = (
  env: EntityRuntimeContext,
  normalized: EntityState,
  frameTimestamp: number | undefined,
): EntityState => {
  const state = createEntityFrameCandidateState(normalized);
  clearEntityFrameEvents(state);
  state.crontabState ??= initCrontab();
  const timestamp = frameTimestamp ?? env.state.timestamp;
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error(`ENTITY_FRAME_TIMESTAMP_INVALID:${String(timestamp)}`);
  }
  if (timestamp < earliestNextFrameTimestamp(state)) {
    throw new Error(`ENTITY_FRAME_TIMESTAMP_REGRESSION:previous=${state.timestamp}:` + `proposed=${timestamp}`);
  }
  state.timestamp = timestamp;
  return state;
};

const createEntityFrameApplyContext = (
  env: EntityRuntimeContext,
  entityContext: EntityInfraContext,
  entityTxs: EntityTx[],
  currentEntityState: EntityState,
  entityFrameStartAccounts: EntityState['accounts'],
  frame: Pick<ApplyEntityTxsInOrderContext, 'activatedBoard' | 'plainTxErrorPolicy' | 'profile'>,
): ApplyEntityTxsInOrderContext => {
  return {
    ...frame,
    env,
    entityContext,
    // `validateEntityInfraContext` proves canonical ordering and uniqueness.
    // Build this once per Entity frame: rebuilding it for every committed
    // Account HTLC made a 500-entry batch quadratic.
    preparedHtlcEntriesByBinding: new Map(
      entityContext.htlc.entries.map(entry => [preparedHtlcBindingKey(entry.binding), entry]),
    ),
    accountConsensusContext: createAccountConsensusContext(env, currentEntityState),
    entityFrameStartAccounts,
    refusedFrames: refusedAccountFrames(
      currentEntityState,
      entityTxs.flatMap(tx => tx.type === 'accountInput' ? [tx.data] : []),
    ),
    entityTxs,
    bookIntents: createBookIntentProgram(planSecretAcks(currentEntityState, entityTxs)),
    ...createFrameQueues(),
  };
};

const getEntityFrameInfraBindingError = (
  entityState: EntityState,
  entityContext: EntityInfraContext,
): string | null => {
  const { entityId, height, parentFrameHash, proposerReplicaId, proposerSignerId } = entityContext;
  const expectedEntityId = entityState.entityId.trim().toLowerCase();
  const expected = {
    entityId: expectedEntityId,
    height: entityState.height + 1,
    parentFrameHash: entityState.height === 0 ? 'genesis' : String(entityState.prevFrameHash || ''),
    proposerReplicaId: `${expectedEntityId}:${proposerSignerId}`,
  };
  if (
    entityId === expected.entityId &&
    height === expected.height &&
    parentFrameHash === expected.parentFrameHash &&
    proposerReplicaId === expected.proposerReplicaId
  ) return null;
  return `ENTITY_INFRA_CONTEXT_BINDING_MISMATCH:${safeStringify({
    actual: { entityId, height, parentFrameHash, proposerReplicaId, proposerSignerId },
    expected,
  })}`;
};

// At frame top level only protocol txs stand alone; everything else must
// arrive inside a signed command, a collective action or a Runtime output
// (assertEntityTxAuthorization).
const getTopLevelEntityTxError = (entityTxs: readonly EntityTx[]): string | null => {
  const stray = entityTxs.find(tx => !isEntityProtocolTx(tx));
  if (!stray) return null;
  return `ENTITY_COMMAND_REQUIRED:${stray.type}`;
};

/**
 * Shape rules of a proposed Entity frame that need no execution. Validators
 * reject a proposal that breaks one (preauthentication): it comes from one
 * board member and must not halt the co-validators. The local proposer
 * asserts the same rules, where a failure is its own bug.
 */
export const getEntityFrameShapeError = (
  entityState: EntityState,
  entityContext: EntityInfraContext,
  entityTxs: EntityTx[],
): string | null =>
  getEntityFrameInfraBindingError(entityState, entityContext) ??
  getEntityFrameTxByteBudgetError(entityTxs) ??
  getEntityFrameJRangeBudgetError(entityTxs) ??
  getScheduledWakeFrameOrderError(entityTxs) ??
  getInboundAccountParticipantError(entityState.entityId, entityTxs) ??
  (entityTxs.some(entityTxContainsCrossJSetup) && entityTxs.some(entityTxContainsAccountTransition)
    ? 'CROSS_J_SETUP_ACCOUNT_TRANSITION_MIXED'
    : null) ??
  (findCounterpartyBoardActivationConflict(entityState.entityId, entityTxs)
    ? 'COUNTERPARTY_BOARD_ACTIVATION_ACCOUNT_INPUT_MIXED'
    : null) ??
  (findCounterpartyCreditPolicyConflict(entityState, entityTxs)
    ? 'COUNTERPARTY_CREDIT_POLICY_ACCOUNT_INPUT_MIXED'
    : null) ??
  getTopLevelEntityTxError(entityTxs);

/** The Account that a first input of an unknown peer opens. The Account batch runs before the Entity handler sees it. */
const createInboundAccount = (
  state: EntityState,
  context: ApplyEntityTxsInOrderContext,
  input: AccountInput,
): { account: AccountReplica; clauseEvaluator: string } => {
  let resolution: ReturnType<typeof resolveInboundAccount>;
  try {
    resolution = resolveInboundAccount(state, input);
  } catch (error) {
    throw inboundAccountEvidenceFrameRejection(error, input, context.entityTxs);
  }
  if (!resolution.createdAccount) {
    throw new Error(`ACCOUNT_AUTHORITY_INBOUND_CREATE_EXPECTED:${resolution.counterpartyId}`);
  }
  return {
    account: resolution.account,
    clauseEvaluator: requireAccountClauseEvaluatorAddress(context.accountConsensusContext, resolution.account.state),
  };
};

const assertProposalInboundParticipants = (
  entityState: EntityState,
  entityTxs: readonly EntityTx[],
  plainTxErrorPolicy: PlainTxErrorPolicy,
): void => {
  if (plainTxErrorPolicy !== 'reject') return;
  const invalidParticipants = findInvalidInboundAccountParticipantTxs(entityState.entityId, entityTxs);
  const firstInvalid = invalidParticipants[0];
  if (!firstInvalid) return;
  const rejected = new MalformedEntityFrameInputError('accountInput', firstInvalid.reason);
  rejected.frameTx = firstInvalid.tx;
  rejected.refusedInputs = new Set(invalidParticipants.map(entry => entry.tx.data));
  throw rejected;
};

const prepareEntityFrameWorkingSet = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityContext: EntityInfraContext,
  entityTxs: EntityTx[],
  frameTimestamp: number | undefined,
  plainTxErrorPolicy: PlainTxErrorPolicy,
  activatedLeader: FrameLeaderState | undefined,
): Promise<EntityFrameWorkingSet> => {
  markEntityPhase(env, 'apply.entity.frame.prepare.validate');
  assertProposalInboundParticipants(entityState, entityTxs, plainTxErrorPolicy);
  const shapeError = getEntityFrameShapeError(entityState, entityContext, entityTxs);
  if (shapeError) throw new Error(shapeError);
  markEntityPhase(env, 'apply.entity.frame.prepare.normalize');
  const normalized = normalizeEntityProposalBoard(env, normalizeEntityCommandNonceBoard(env, entityState));
  const activatedConfig = getActivatedFrameConfig(env, normalized, entityTxs);
  if (Boolean(activatedConfig) !== Boolean(activatedLeader)) {
    throw new Error('BOARD_ACTIVATION_LEADER_MISMATCH');
  }
  const activatedBoard = activatedConfig && activatedLeader
    ? { config: activatedConfig, leaderState: activatedLeader }
    : undefined;
  markEntityPhase(
    env,
    `apply.entity.frame.prepare.authority:${entityTxs.map(tx => tx.type).join('+') || 'empty'}`,
  );
  const authorityTransitionOnly =
    activatedBoard !== undefined || (await isSelfBoardAuthorityTransitionFrame(env, normalized, entityTxs));
  const profile = createEntityFrameProfile();
  entityLog.debug('frame.apply', { txs: entityTxs.map(tx => tx.type) });
  markEntityPhase(env, 'apply.entity.frame.prepare.candidate');
  const state = initializeEntityFrameState(env, normalized, frameTimestamp);
  markFrameProfile(profile, 'clone');
  markEntityPhase(env, 'apply.entity.frame.prepare.context');
  const context = createEntityFrameApplyContext(env, entityContext, entityTxs, state, normalized.accounts, {
    ...(activatedBoard ? { activatedBoard } : {}),
    plainTxErrorPolicy,
    profile,
  });
  markEntityPhase(env, 'apply.entity.frame.prepare.authority-begin');
  await env.accountAuthorityEntityStage?.beginEntityAccountFrame({
    ownerEntityId: state.entityId,
    expectedAccountsRoot: state.accounts.rootHash(),
    entityState: state,
    entityContext,
    entityTxs,
    // Retain the parent map for pre-Stage-1 reads while writes go to the candidate.
    accounts: normalized.accounts,
    accountForWrite: accountId => getEntityAccountForWrite(state.accounts, accountId),
    createInboundAccount: input => createInboundAccount(state, context, input),
    entityTimestamp: state.timestamp,
    finalizedJHeight: state.lastFinalizedJHeight ?? 0,
  });
  if (!authorityTransitionOnly) {
    markEntityPhase(env, 'apply.entity.frame.prime-account-index');
    for (const accountId of getProposableAccountIds(state)) {
      markProposableAccount(context.proposableAccounts, accountId);
    }
  }
  return { authorityTransitionOnly, state, context };
};

const buildEntityFrameResult = (
  currentEntityState: EntityState,
  context: ApplyEntityTxsInOrderContext,
  accountsToProposeFramesCount = 0,
): EntityFrameResult => {
  recordEmittedSelfContinuations(currentEntityState, context.allOutputs);
  // The signed root covers every Account this frame wrote. One that its handler did not name would stay
  // old in the next checkpoint, and the Hub could not start from it.
  for (const accountId of dirtyAccountIdsFromState(currentEntityState)) {
    recordAccountChange(context, currentEntityState, accountId);
  }
  return {
    newState: currentEntityState,
    outputs: context.allOutputs,
    jOutputs: context.allJOutputs,
    candidateEffects: context.candidateEffects,
    storageChanges: mergeStorageOverlayRecords(context.storageChanges),
    proposableAccounts: [...context.proposableAccounts.keys()],
    accountsToProposeFramesCount,
    events: readEntityFrameEvents(currentEntityState),
    collectedHashes: context.collectedHashes,
  };
};

const refreshChangedAccountCommitments = (
  state: EntityState,
  context: ApplyEntityTxsInOrderContext,
  verifiedOutboundAccounts: ReadonlySet<string> | undefined,
): void => {
  const changedAccountIds = new Set(
    collectTouchedAccountIds(
      state.entityId,
      context.proposableAccounts.keys(),
      context.storageChanges,
      dirtyAccountIdsFromState(state),
    ),
  );
  // Every Account mutation contributes a leaf to the signed Entity root.
  // `proposableAccounts` covers proposal-envelope changes, while
  // `storageChanges` also covers transactions such as openAccount that create
  // or mutate a leaf without proposing it until a later Entity frame.
  for (const accountId of changedAccountIds) {
    if (!verifiedOutboundAccounts?.has(accountId)) invalidateEntityAccountCommitment(state, accountId);
  }
  scheduleChangedAccountBoardHankoRefreshes(
    state,
    captureAccountBoardHankoRefreshEvidence(state, changedAccountIds),
    changedAccountIds,
  );
};

/** Hands the Entity's own Account work to the workers. Names the Accounts whose leaves they proved. */
const prepareAccountOutbound = async (
  context: ApplyEntityTxsInOrderContext,
  currentEntityState: EntityState,
  proposesAccounts: boolean,
): Promise<ReadonlySet<string> | undefined> => {
  markEntityPhase(context.env, 'apply.entity.frame.authority-outbound');
  const stage = context.env.accountAuthorityEntityStage;
  if (!stage) return undefined;
  const proposable = proposesAccounts ? [...context.proposableAccounts] : [];
  const forcedProposalAccountIds = new Set(proposable.flatMap(([id, force]) => force ? [id] : []));
  // Preserve a preview only when the local fold re-derived the worker leaves.
  // Unclaimed accounts and inline proposals keep the normal write boundary.
  const verifiedOutboundAccounts = RSCORE_CUTOVER_VERIFY && proposesAccounts
    && stage.hasPreparedAccountProposal
    && stage === context.accountConsensusContext.accountAuthorityExecutionScope
    ? new Set<string>()
    : undefined;
  await stage.prepareEntityAccountOutbound({
    entityState: currentEntityState,
    entityHeight: context.entityContext.height,
    accounts: currentEntityState.accounts,
    accountForWrite: accountId => {
      const account = getEntityAccountForWrite(currentEntityState.accounts, accountId);
      if (account) verifiedOutboundAccounts?.add(accountId);
      return account;
    },
    proposalAccountIds: proposable.map(([id]) => id),
    ...(forcedProposalAccountIds.size ? { forcedProposalAccountIds } : {}),
    timestamp: currentEntityState.timestamp,
    jHeight: currentEntityState.lastFinalizedJHeight ?? 0,
  });
  // Keep only the candidate's digest. Clear the shared registry before a
  // proposal check can reject this attempt and discard the candidate.
  if (verifiedOutboundAccounts) {
    for (const id of verifiedOutboundAccounts) forgetEngineAccountLeaf(currentEntityState.entityId, id);
  }
  return verifiedOutboundAccounts;
};

const applyPostEntityTxPhases = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  initialState: EntityState,
): Promise<{ orderbookStats: OrderbookFrameStats; accountsToProposeFramesCount: number }> => {
  const { env, profile } = context;
  const cancelledPairIds = context.allSwapOffersCancelled.length > 0
    ? applyCommittedSwapCancelsToOrderbook(state, context.allSwapOffersCancelled, context.storageChanges)
    : [];
  markEntityPhase(env, 'apply.entity.frame.cancels');
  await applySwapCancelRequests(context, state);
  markFrameProfile(profile, 'cancels');
  markEntityPhase(env, 'apply.entity.frame.orderbook');
  const stagedAccountTxs = (accountId: string) => env.accountAuthorityEntityStage?.stagedAccountTxs(accountId) ?? [];
  const resumeSamePairIds = releasedSamePairs(
    initialState, state, context.acknowledgedBookFrames, cancelledPairIds, stagedAccountTxs,
  );
  const deferredOffers = releasedDeferredSameOffers(
    initialState, state, context.acknowledgedBookFrames, stagedAccountTxs,
  );
  const orderbookStats = await applyOrderbookMatching(
    context, state, [...context.allSwapOffersCreated, ...deferredOffers], resumeSamePairIds,
  );
  markFrameProfile(profile, 'orderbook');
  markEntityPhase(env, 'apply.entity.frame.post-orderbook');
  refreshStaleUncommittedSettlementHankos(context, state);
  await materializeDeferredSettlementApprovals(context, state);
  await applyLocalAccountEffects(context, state, collectLendingWithdrawals(state, stagedAccountTxs));
  await applyLocalAccountEffects(
    context,
    state,
    demandSavingsRenewals(state, stagedAccountTxs).filter(work => work.triggerAt <= state.timestamp),
  );
  wakeBackpressuredHtlcDownstreamAccounts(state, context.proposableAccounts, stagedAccountTxs);
  const proposesAccounts = !context.entityTxs.some(entityTxContainsCrossJSetup);
  const verifiedOutboundAccounts = await prepareAccountOutbound(context, state, proposesAccounts);
  markEntityPhase(env, 'apply.entity.frame.account-proposals');
  const accountsToProposeFramesCount = proposesAccounts
    ? await proposePendingAccountFrames(context, state, verifiedOutboundAccounts)
    : 0;
  env.accountAuthorityEntityStage?.finishEntityAccountFrame();
  markFrameProfile(profile, 'accountProposals');
  // Any write after the worker's fold has already invalidated the candidate
  // preview through getEntityAccountForWrite.
  refreshChangedAccountCommitments(state, context, verifiedOutboundAccounts);
  return { orderbookStats, accountsToProposeFramesCount };
};

const logEntityFrameProfile = (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  { orderbookStats, accountsToProposeFramesCount }: Awaited<ReturnType<typeof applyPostEntityTxPhases>>,
): void => {
  const { entityTxs, profile } = context;
  const elapsedMs = Math.round(getPerfMs() - profile.startedAt);
  if (!entityFrameProfileEnabled() && elapsedMs < entityFrameSlowMs()) return;
  entityLog.info('frame.profile', {
    entity: String(state.entityId || '').slice(-8),
    elapsedMs,
    txs: entityTxs.length,
    txTypes: Array.from(new Set(entityTxs.map(tx => tx.type))).slice(0, 16),
    accountsToPropose: accountsToProposeFramesCount,
    outputs: context.allOutputs.length,
    jOutputs: context.allJOutputs.length,
    collectedHashes: context.collectedHashes.length,
    swapOffersCreated: context.allSwapOffersCreated.length,
    swapCancels: context.allSwapCancelRequests.length + context.allSwapOffersCancelled.length,
    hasOrderbookExt: Boolean(state.orderbookExt),
    ...orderbookStats,
    phases: cumulativeMarksToPhases(profile.marks, elapsedMs),
    txTypeTotals: Array.from(profile.txTotals.entries())
      .map(([type, value]) => ({ type, ...value }))
      .sort((left, right) => right.elapsedMs - left.elapsedMs)
      .slice(0, 16),
  });
};

const appendFinalProfileHash = (
  context: ApplyEntityTxsInOrderContext,
  initialState: EntityState,
  finalState: EntityState,
  previousProfileHash: string,
  previousProfileHashMs: number,
): void => {
  const finalProfileHashStartedAt = getPerfMs();
  const changed = buildChangedEntityProfileHashToSign(
    finalState,
    initialState.height === 0 ? null : previousProfileHash,
  );
  const finalProfileHashMs = Math.round(getPerfMs() - finalProfileHashStartedAt);
  if (changed) context.collectedHashes.push(changed);
  const totalProfileHashMs = previousProfileHashMs + finalProfileHashMs;
  if (!entityFrameProfileEnabled() && totalProfileHashMs < entityFrameSlowMs()) return;
  entityLog.info('frame.profile_descriptor', {
    entity: shortId(initialState.entityId, 8),
    accounts: initialState.accounts.size,
    changed: Boolean(changed),
    previousProfileHashMs,
    finalProfileHashMs,
    totalProfileHashMs,
  });
};

const finishAuthorityTransitionOnly = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
): Promise<EntityFrameResult> => {
  await prepareAccountOutbound(context, state, false);
  context.env.accountAuthorityEntityStage?.finishEntityAccountFrame();
  entityLog.info('frame.board_authority_transition_only', {
    entity: shortId(state.entityId),
    txs: context.entityTxs.length,
    finalizedJHeight: state.lastFinalizedJHeight,
  });
  // A board change must re-certify the current public profile even when its
  // descriptor bytes did not change. Otherwise the hash-keyed witness slot can
  // retain the retired board's Hanko and fail current-board authentication.
  const profileHash = computeEntityProfileHash(state);
  context.collectedHashes.push({
    hash: profileHash,
    type: 'profile',
    context: `profile:${profileHash}`,
  });
  return buildEntityFrameResult(state, context);
};

const applyEntityFrameWithIsolation = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityContext: EntityInfraContext,
  entityTxs: EntityTx[],
  frameTimestamp: number | undefined,
  inProcessInfraValidated: boolean,
  plainTxErrorPolicy: PlainTxErrorPolicy,
  activatedLeader: FrameLeaderState | undefined,
): Promise<EntityFrameResult> => {
  // Live proposal already ran validateEntityInfraContext in materialize.
  // Do not stamp that object — Entity frame/state hashing rejects symbol keys
  // (100b: ENTITY_STATE_ROOT_SYMBOL_KEY at hub mesh). Live WAL write uses the
  // same flag. Network/replay apply and WAL recovery keep the full parse.
  if (!inProcessInfraValidated) {
    entityContext = validateEntityInfraContext(entityContext);
  }
  markEntityPhase(env, 'apply.entity.frame.profile-hash');
  const profileHashStartedAt = getPerfMs();
  const previousProfileHash = computeEntityProfileHash(entityState);
  const previousProfileHashMs = Math.round(getPerfMs() - profileHashStartedAt);
  markEntityPhase(env, 'apply.entity.frame.prepare');
  const { authorityTransitionOnly, state: preparedState, context } = await prepareEntityFrameWorkingSet(
    env, entityState, entityContext, entityTxs, frameTimestamp, plainTxErrorPolicy, activatedLeader,
  );
  markEntityPhase(env, `apply.entity.frame.tx-loop:${entityTxs.map(tx => tx.type).join('+') || 'empty'}`);
  let state = await applyEntityTxsInOrder(context, preparedState);
  markEntityPhase(env, 'apply.entity.frame.settlement');
  state = await materializeSettlementContinuation(context, state);
  state = await broadcastSharedBoardDraft(context, state);
  markFrameProfile(context.profile, 'entityTxLoop');
  markEntityPhase(env, 'apply.entity.frame.books');
  const accountStage = env.accountAuthorityEntityStage;
  const booksStartedUs = nowMicros();
  try {
    if (accountStage) {
      await accountStage.executeEntityBooks({ entityState: state, slots: context.bookIntents.slots() });
    } else {
      // Standalone reducer tests and sovereign inline Runtimes retain the pure
      // oracle. Production H1 installation rejects this path before frame apply.
      applyBookIntentProgram(state, context.bookIntents);
    }
  } finally {
    recordNestedPerfUs(env.nestedPerfUs, 'books', booksStartedUs);
  }
  markFrameProfile(context.profile, 'books');
  if (authorityTransitionOnly) return finishAuthorityTransitionOnly(context, state);
  markEntityPhase(env, 'apply.entity.frame.post');
  const post = await applyPostEntityTxPhases(context, state, entityState);
  appendFinalProfileHash(context, entityState, state, previousProfileHash, previousProfileHashMs);
  logEntityFrameProfile(context, state, post);
  return buildEntityFrameResult(state, context, post.accountsToProposeFramesCount);
};

/**
 * Execute against an isolated touched-state candidate.
 *
 * Multi-signer validators must retain the certified Entity State while a frame
 * waits for quorum Hanko. Standalone reducer tests also use this pure boundary.
 */
export const applyEntityFrame = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityContext: EntityInfraContext,
  entityTxs: EntityTx[],
  frameTimestamp?: number,
  inProcessInfraValidated = false,
  plainTxErrorPolicy: PlainTxErrorPolicy = 'halt',
  activatedLeader?: FrameLeaderState,
): Promise<EntityFrameResult> =>
  applyEntityFrameWithIsolation(env, entityState, entityContext, entityTxs, frameTimestamp, inProcessInfraValidated, plainTxErrorPolicy, activatedLeader);
