import { FailureDispositionError, haltRuntimeFailure } from '../../../protocol/errors/failure-taxonomy';

/**
 * Entity consensus: validator replicas agree on entity frames, then route
 * committed account/J-layer side effects back into the runtime.
 */

import { accountInputAck, accountInputProposal, accountInputReferenceHeight } from '../../../account/consensus/flush';
import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import { isProposedAccountFrame } from '../../../account/consensus/result';
import { getAccountJClaimNodeStore } from '../../account/account-j-claim-node-store';
import {
  assertCanonicalSettlementWorkspace,
  hasPendingSettlementTransition,
} from '../../../account/tx/handlers/settlement/transition';
import { shortHash, shortId, shortOrder } from '../../../support/logger';
import { cumulativeMarksToPhases } from '../../../support/performance/profile';
import { countOp } from '../../../support/performance/op-counters';
import { getEntityFrameJRangeBudgetError } from '../../../jurisdiction/machine/range-budget';
import {
  entityTokenUsdAnchors,
  getJReplicaByJurisdictionRef,
  getJurisdictionIdentityRef,
} from '../../../jurisdiction/machine/jurisdiction-runtime';
import { replaceOrderbookPair, type BookState, type OrderbookExtState } from '../../../books/swap';
import {
  applyCommittedSwapCancelsToOrderbook,
  crossJurisdictionBookOwnerRef,
  normalizeEntityRef,
} from '../../../books/swap/cross-j/orderbook';
import { normalizeSwapOfferForOrderbook, swapKey, type WorkingOrderbookOffer } from '../../../books/swap/swap-execution';
import { mergeStorageOverlayRecords } from '../../../protocol/state/overlay';
import { compareStableText, safeStringify } from '../../../protocol/serialization';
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
import type { EntityCandidateEffect, EntityFrameEvent, EntityOutput, EntityState, HashType } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { AccountConsensusContext } from '../../../account/consensus/context';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../types/entity-tx';
import type {
  AccountJClaimNode,
  AccountJClaimNodeChanges,
  AccountJClaimNodeStore,
} from '../../../types/finance/account-j-claims';
import { getPerfMs } from '../../../support/time';
import {
  assertRuntimeOutputAuthorization,
  hashSelfContinuationTx,
  isSelfRuntimeContinuationOutput,
  isCollectiveEntityActionTx,
  isIndividualEntityCommandTx,
} from '../../auth/authorization';
import {
  advanceEntityCommandNonce,
  assertSignedEntityCommand,
  getEntityCommandDisposition,
  normalizeEntityCommandNonceBoard,
} from '../../command';
import { isEntityCommandForbiddenTx } from '../../command/command-codec';
import {
  entityTxContainsAccountTransition,
  entityTxContainsCrossJSetup,
  selectCrossJOpeningAccountProposalTxs,
} from '../../transition/cross-j-proposer-materialization';
import { initCrontab } from '../../scheduler';
import { applyEntityTx, type ApplyEntityTxResult } from '../../tx/apply';
import {
  processOrderbookCancels,
  processOrderbookSwaps,
  routeRemoteCrossJurisdictionBookCancels,
  type SwapCancelRequestEvent,
  type SwapOfferEvent,
} from '../../tx/handlers/account';
import { buildSettlementHankoDraft } from '../../tx/handlers/payments/settle';
import { failOriginatedPayment, terminatePayment } from '../../../books/pay/lifecycle';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { normalizeEntityProposalBoard } from '../../tx/processing/proposals';
import { accountHasProposableMempool } from '../account/mempool-eligibility';
import { applyRejectedLendingDraws, failedProposalHtlcFollowup } from '../account/failed-proposal-followups';
import { traceAccountFlushHop } from '../../../support/performance/account-delivery-trace';
import { getProposableAccountIds, getQueuedAccountIds } from '../account/work-index';
import { applyAccountInput } from '../../../account/consensus';
import { requireAccountClauseEvaluatorAddress } from '../../../account/consensus/helpers';
import { inboundAccountEvidenceFrameRejection, resolveInboundAccount } from '../../tx/handlers/account/inbound-account';
import { createAccountConsensusContext } from '../../account/account-consensus-context';
import { getEntityFrameTxByteBudgetError } from '../frame';
import { invalidateEntityAccountCommitment } from '../state-root';
import type { ApplyEntityTxsInOrderContext } from './application-types';
import { earliestNextFrameTimestamp } from './lineage';
import { validateEntityInfraContext } from './infra-context-validation';
import { filterEntityFrameBroadcastContinuations } from '../j-prefix/broadcast-continuation';
import { releasedSamePairs } from '../../tx/handlers/account/orderbook/same/ack-resume';
import { applyEntityTxReturnedEffects, applyLocalAccountEffects } from './tx-effects';
import { demandSavingsRenewals } from '../../../books/lend/renewals';
import { collectLendingWithdrawals } from '../../../books/lend/withdrawals';
import { selectSettlementContinuation } from '../account/settlement-continuation';
import { buildChangedEntityProfileHashToSign, computeEntityProfileHash } from '../../profile/profile-descriptor';

import { entityFrameProfileEnabled, entityFrameSlowMs } from './profile';
import { entityLog } from '../entity-log';
import { admitOrderbookOfferForMatching } from '../account/orderbook-admission';
import { applyCrossJurisdictionOrderbookFill } from '../../tx/handlers/account-cross-j-followups';
import {
  findCounterpartyCreditPolicyConflict,
  isSelfBoardAuthorityTransitionFrame,
} from '../proposal/policy';
import { getBoardHandoverFrameConfig } from '../authority/board-handover';
import { admitOrderbookAccountTxBatch } from '../account/orderbook-account-admission';
import { scheduleChangedAccountBoardHankoRefreshes } from '../../scheduler/board-hanko-refresh-hook';
import { captureAccountBoardHankoRefreshEvidence } from '../../tx/state-effects/board-rotation-hanko-refresh';
import {
  collectTouchedAccountIds,
  copyProposableAccounts,
  dirtyAccountIdsFromState,
} from '../account/touched-accounts';
import {
  createCanonicalAccountWorklist,
  markProposableAccount,
  setProposableAccountForce,
  type ProposableAccountMap,
} from '../account/canonical-worklist';
import { preparedHtlcBindingKey } from '../../../types/entity/htlc-infra-context';
import { EntityCandidateMap } from '../../state/candidate-map';
import { applyBookIntentProgram, createBookIntentProgram } from '../../books/book-intents';

const recordFrameAccountChange = (
  storageChanges: RuntimeOverlayRecord[],
  entityId: string,
  counterpartyId: string,
): void => {
  storageChanges.push({ family: 'account', entityId, counterpartyId });
};

const markRuntimeEntityFramePhase = (env: EntityRuntimeContext, phase: string): void => {
  if (env.infrastructure) env.infrastructure.runtimeFramePhase = phase;
};

const recordFrameBookChange = (storageChanges: RuntimeOverlayRecord[], entityId: string, pairId: string): void => {
  storageChanges.push({ family: 'book', entityId, pairId });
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
      authorizedRuntimeOutput: true,
      atomicCommand: true,
    });
  }
  return applyEntityTxsInOrder({
    ...context,
    entityTxs: tx.data.entityTxs,
    currentEntityState,
    authorizedRuntimeOutput: true,
  });
};

const applyAtomicCommandTxs = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  txs: EntityTx[],
): Promise<EntityState> =>
  applyStagedEntityTxsAtomically(context, state, txs, {
    authorizedCommand: true,
    authorizedCollective: undefined,
    atomicCommand: txs.length > 1,
  });

const applyStagedEntityTxsAtomically = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  txs: EntityTx[],
  overrides: Pick<
    ApplyEntityTxsInOrderContext,
    'authorizedCommand' | 'authorizedCollective' | 'authorizedRuntimeOutput' | 'atomicCommand'
  >,
): Promise<EntityState> => {
  const bookCheckpoint = context.bookIntents.checkpoint();
  const authorityCheckpoint = context.env.accountAuthorityEntityStage?.checkpoint?.();
  const stagedState = createEntityFrameCandidateState(state);
  const stagedContext: ApplyEntityTxsInOrderContext = {
    ...createStagedContinuationContext(context, stagedState, txs),
    ...overrides,
  };
  try {
    const applied = await applyEntityTxsInOrder(stagedContext);
    commitStagedContinuationEffects(context, stagedContext);
    return applied;
  } catch (error) {
    context.bookIntents.rollbackTo(bookCheckpoint);
    if (authorityCheckpoint) context.env.accountAuthorityEntityStage?.rollbackTo?.(authorityCheckpoint);
    throw error;
  }
};

const applyNestedEntityTx = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  tx: EntityTx,
): Promise<{ handled: boolean; state: EntityState }> => {
  if (tx.type === 'runtimeOutput') {
    return { handled: true, state: await applyRuntimeOutput(context, state, tx) };
  }
  if (tx.type !== 'entityCommand') return { handled: false, state };

  const command = assertSignedEntityCommand(context.env, state, tx.data);
  if (getEntityCommandDisposition(state, command) !== 'next') {
    // Exact retries and cancelled slots (not-next nonce) both advance nothing;
    // a cancelled command's nested txs must not execute against the standing
    // committed slot.
    return { handled: true, state };
  }
  const applied = await applyAtomicCommandTxs(context, state, command.txs);
  return {
    handled: true,
    state: advanceEntityCommandNonce(applied, command),
  };
};

const assertEntityTxAuthorization = (context: ApplyEntityTxsInOrderContext, tx: EntityTx): void => {
  if (isEntityCommandForbiddenTx(tx)) return;
  // Salvage is derived from certified source-dispute evidence and mirrored by
  // Runtime inside one WAL candidate. A signed user/board command is not an
  // equivalent lane: it could update one sibling or start a target dispute
  // without the source J event that authorizes the pull reveal.
  if (tx.type === 'crossJurisdictionSalvage' && !context.authorizedRuntimeOutput) {
    throw haltRuntimeFailure('CROSS_J_SALVAGE_RUNTIME_OUTPUT_REQUIRED', 'CROSS_J_SALVAGE_RUNTIME_OUTPUT_REQUIRED');
  }
  if (context.authorizedCommand && !isIndividualEntityCommandTx(tx)) {
    throw new Error(`ENTITY_COMMAND_COLLECTIVE_ACTION_REQUIRES_PROPOSAL:${tx.type}`);
  }
  if (context.authorizedCollective && !isCollectiveEntityActionTx(tx)) {
    throw new Error(`ENTITY_COLLECTIVE_ACTION_TX_FORBIDDEN:${tx.type}`);
  }
  if (!context.authorizedCommand && !context.authorizedCollective && !context.authorizedRuntimeOutput) {
    throw new Error(`ENTITY_COMMAND_REQUIRED:${tx.type}`);
  }
};

const collectEntityTxResult = (context: ApplyEntityTxsInOrderContext, result: ApplyEntityTxResult): void => {
  context.storageChanges.push(...result.storageChanges);
  context.candidateEffects.push(...result.candidateEffects);
  for (const { hash, node } of result.accountJClaimNodeChanges?.newNodes ?? []) {
    context.accountJClaimNewNodes.set(hash, node);
    context.accountJClaimReplacedNodeHashes.delete(hash);
  }
  for (const hash of result.accountJClaimNodeChanges?.replacedNodeHashes ?? []) {
    if (!context.accountJClaimNewNodes.delete(hash)) {
      context.accountJClaimReplacedNodeHashes.add(hash);
    }
  }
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
      context.forcedAccountInputs.set(accountId, response);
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
  if (result.hashesToSign?.length) {
    for (const hashInfo of result.hashesToSign) {
      const existing = context.collectedHashManifest.get(hashInfo.hash);
      if (existing?.type === hashInfo.type && existing.context === hashInfo.context) {
        // At-least-once transport may place several
        // certified copies of one already-committed frame in the same Entity
        // candidate. The final response map already emits one response per
        // bilateral lane; request its exact witness once as well. A same hash
        // under any other type/context is retained and rejected later by the
        // manifest collision guard.
        countOp('entity.hash.exactDuplicateCollapsed');
        continue;
      }
      context.collectedHashes.push(hashInfo);
      if (!existing) {
        context.collectedHashManifest.set(hashInfo.hash, {
          type: hashInfo.type,
          context: hashInfo.context,
        });
      }
    }
  }
};

const applyRegularEntityTx = async (
  context: ApplyEntityTxsInOrderContext,
  state: EntityState,
  tx: EntityTx,
  manualBroadcastInInput: boolean,
): Promise<EntityState> => {
  assertEntityTxAuthorization(context, tx);
  const txProfileStartMs = getPerfMs();
  const result = await applyEntityTx(context.env, state, tx, {
    infraContext: context.entityContext,
    preparedHtlcEntriesByBinding: context.preparedHtlcEntriesByBinding,
    mutableFrameState: true,
    manualBroadcastInInput,
    accountJClaimNodeStore: context.accountJClaimNodeStore,
    accountConsensusContext: context.accountConsensusContext,
    bookIntentSlot: context.bookIntents.openSlot(),
    acknowledgedBookFrames: context.acknowledgedBookFrames,
    ...(context.atomicCommand ? { atomicCommand: true } : {}),
    ...(context.authorizedBoardHandoverConfig
      ? { authorizedBoardHandoverConfig: context.authorizedBoardHandoverConfig }
      : {}),
    ...(context.authorizedBoardHandoverLeaderState
      ? { authorizedBoardHandoverLeaderState: context.authorizedBoardHandoverLeaderState }
      : {}),
  });
  if (result.skippedError) {
    throw new MalformedEntityFrameInputError(String(tx.type), result.skippedError);
  }

  let nextState = result.newState;
  collectEntityTxResult(context, result);
  if (result.approvedEntityTxs?.length) {
    const approvedAtomic = Boolean(context.atomicCommand || result.approvedEntityTxs.length > 1);
    nextState = result.approvedEntityTxs.length > 1
      ? await applyStagedEntityTxsAtomically(context, nextState, result.approvedEntityTxs, {
          authorizedCommand: undefined,
          authorizedCollective: true,
          authorizedRuntimeOutput: undefined,
          atomicCommand: approvedAtomic,
        })
      : await applyEntityTxsInOrder({
          ...context,
          entityTxs: result.approvedEntityTxs,
          currentEntityState: nextState,
          authorizedCommand: undefined,
          authorizedCollective: true,
          authorizedRuntimeOutput: undefined,
          atomicCommand: approvedAtomic,
        });
  }
  await applyEntityTxReturnedEffects(context, nextState, tx, txProfileStartMs, {
    ...(result.accountTxs ? { accountTxs: result.accountTxs } : {}),
    ...(result.swapOffersCreated ? { swapOffersCreated: result.swapOffersCreated } : {}),
    ...(result.swapCancelRequests ? { swapCancelRequests: result.swapCancelRequests } : {}),
    ...(result.swapOffersCancelled ? { swapOffersCancelled: result.swapOffersCancelled } : {}),
  });
  return nextState;
};

export const assertEntityJBroadcastOrder = (entityTxs: readonly EntityTx[]): boolean => {
  const broadcastIndex = entityTxs.findIndex(tx => tx.type === 'j_broadcast');
  const manualBroadcastInInput = broadcastIndex >= 0;
  if (manualBroadcastInInput) {
    const broadcastCount = entityTxs.filter(tx => tx.type === 'j_broadcast').length;
    if (broadcastCount !== 1) {
      throw new MalformedEntityFrameInputError('j_broadcast', 'ENTITY_J_BROADCAST_DUPLICATE');
    }
    if (broadcastIndex !== entityTxs.length - 1) {
      throw new MalformedEntityFrameInputError('j_broadcast', 'ENTITY_J_BROADCAST_MUST_BE_LAST');
    }
  }
  return manualBroadcastInInput;
};

async function applyEntityTxsInOrder(context: ApplyEntityTxsInOrderContext): Promise<EntityState> {
  let currentEntityState = context.currentEntityState;
  const manualBroadcastInInput = assertEntityJBroadcastOrder(context.entityTxs);

  // Preserve WAL transaction order exactly during live processing and replay.
  // Reordering batched txs can change bilateral account state transitions
  // (e.g., openAccount + accountInput ACK in same frame).
  for (const entityTx of context.entityTxs) {
    try {
      const nested = await applyNestedEntityTx(context, currentEntityState, entityTx);
      if (nested.handled) {
        currentEntityState = nested.state;
        continue;
      }
      currentEntityState = await applyRegularEntityTx(context, currentEntityState, entityTx, manualBroadcastInInput);
    } catch (error) {
      // Rebind on each recursive unwind: only the outer signed command is
      // admitted to the mempool. Retaining its failing child would prevent
      // atomic eviction and turn an expected rejection into a Runtime halt.
      if (error instanceof MalformedEntityFrameInputError) {
        error.frameTx = entityTx;
        throw error;
      }
      if (context.plainTxErrorPolicy === 'reject' && !(error instanceof FailureDispositionError)) {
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

const createStagedContinuationContext = (
  parent: ApplyEntityTxsInOrderContext,
  stagedState: EntityState,
  entityTxs: EntityTx[],
): ApplyEntityTxsInOrderContext => ({
  ...parent,
  entityTxs,
  currentEntityState: stagedState,
  allOutputs: [],
  allJOutputs: [],
  collectedHashes: [],
  collectedHashManifest: new Map(),
  proposableAccounts: new Map<string, boolean>(),
  forcedAccountInputs: new Map(),
  allSwapOffersCreated: [],
  allSwapCancelRequests: [],
  allSwapOffersCancelled: [],
  acknowledgedBookFrames: new Map(),
  accountJClaimNewNodes: new Map(),
  accountJClaimReplacedNodeHashes: new Set(),
  candidateEffects: [],
  storageChanges: [],
  authorizedCommand: undefined,
  authorizedCollective: true,
  authorizedRuntimeOutput: undefined,
});

const commitStagedContinuationEffects = (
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
  for (const [hash, node] of staged.accountJClaimNewNodes) {
    parent.accountJClaimNewNodes.set(hash, node);
    parent.accountJClaimReplacedNodeHashes.delete(hash);
  }
  for (const hash of staged.accountJClaimReplacedNodeHashes) {
    if (!parent.accountJClaimNewNodes.delete(hash)) parent.accountJClaimReplacedNodeHashes.add(hash);
  }
  for (const [accountId, force] of staged.proposableAccounts) {
    setProposableAccountForce(parent.proposableAccounts, accountId, force);
  }
  for (const [accountId, response] of staged.forcedAccountInputs) {
    parent.forcedAccountInputs.set(accountId, response);
  }
  for (const hashInfo of staged.collectedHashes) {
    const existing = parent.collectedHashManifest.get(hashInfo.hash);
    if (existing?.type === hashInfo.type && existing.context === hashInfo.context) continue;
    parent.collectedHashes.push(hashInfo);
    if (!existing) parent.collectedHashManifest.set(hashInfo.hash, { type: hashInfo.type, context: hashInfo.context });
  }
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
    return state;
  }
  const manualBroadcastInInput = assertEntityJBroadcastOrder(disposition.txs);
  const stagedState = createEntityFrameCandidateState(state);
  const stagedContext = createStagedContinuationContext(context, stagedState, disposition.txs);
  const bookCheckpoint = stagedContext.bookIntents.checkpoint();
  const authorityCheckpoint = stagedContext.env.accountAuthorityEntityStage?.checkpoint?.();
  let draftState = stagedState;
  try {
    for (const entityTx of disposition.txs) {
      assertEntityTxAuthorization(stagedContext, entityTx);
      const txProfileStartMs = getPerfMs();
      const result = await applyEntityTx(stagedContext.env, draftState, entityTx, {
        infraContext: stagedContext.entityContext,
        preparedHtlcEntriesByBinding: stagedContext.preparedHtlcEntriesByBinding,
        mutableFrameState: true,
        manualBroadcastInInput,
        accountJClaimNodeStore: stagedContext.accountJClaimNodeStore,
        accountConsensusContext: stagedContext.accountConsensusContext,
        bookIntentSlot: stagedContext.bookIntents.openSlot(),
      });
      if (result.skippedError) {
        throw new MalformedEntityFrameInputError(String(entityTx.type), result.skippedError);
      }
      if (entityTx.type === 'settle_execute' && result.settlementQueued !== true) {
        // Stale signatures: abort the whole continuation without publishing a
        // partial batch or erasing the intent.
        stagedContext.bookIntents.rollbackTo(bookCheckpoint);
        if (authorityCheckpoint) stagedContext.env.accountAuthorityEntityStage?.rollbackTo?.(authorityCheckpoint);
        return state;
      }
      draftState = result.newState;
      collectEntityTxResult(stagedContext, result);
      await applyEntityTxReturnedEffects(stagedContext, draftState, entityTx, txProfileStartMs, {
        ...(result.accountTxs ? { accountTxs: result.accountTxs } : {}),
      });
    }
  } catch (error) {
    stagedContext.bookIntents.rollbackTo(bookCheckpoint);
    if (authorityCheckpoint) stagedContext.env.accountAuthorityEntityStage?.rollbackTo?.(authorityCheckpoint);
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
  commitStagedContinuationEffects(context, stagedContext);
  draftState.settlementContinuations?.delete(disposition.counterpartyId);
  return draftState;
};

type ProposePendingAccountFramesContext = {
  env: EntityRuntimeContext;
  accountConsensusContext: AccountConsensusContext;
  currentEntityState: EntityState;
  verifiedOutboundAccounts: ReadonlySet<string> | undefined;
  proposableAccounts: ProposableAccountMap;
  forcedAccountInputs: ReadonlyMap<string, AccountInput>;
  allOutputs: EntityOutput[];
  candidateEffects: EntityCandidateEffect[];
  collectedHashes: Array<{ hash: string; type: HashType; context: string }>;
  accountJClaimNodeStore: AccountJClaimNodeStore;
  storageChanges: RuntimeOverlayRecord[];
};

async function materializeDeferredSettlementApprovals(
  env: EntityRuntimeContext,
  accountConsensusContext: AccountConsensusContext,
  state: EntityState,
  proposableAccounts: ProposableAccountMap,
  collectedHashes: Array<{ hash: string; type: HashType; context: string }>,
  storageChanges: RuntimeOverlayRecord[],
): Promise<void> {
  const deferred = state.deferredAccountProposals;
  if (!deferred || deferred.size === 0) return;
  for (const [accountId, approvedHash] of [...deferred.entries()].sort(([left], [right]) =>
    compareStableText(left, right),
  )) {
    const visible = state.accounts.get(accountId);
    if (!visible) throw new Error(`SETTLEMENT_DEFERRED_ACCOUNT_MISSING:${accountId}`);
    if (visible.pendingFrame || hasPendingSettlementTransition(visible)) continue;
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
    // An unsigned workspace must wait for ordinary Account work to drain: that
    // work can change the post-settlement proof we are about to sign. Once a
    // peer Hanko pins the proof, however, ordinary financial txs are frozen and
    // cannot drain. Waiting for an empty mempool then deadlocks the only exact
    // counter-Hanko that can finalize the settlement. Keep those txs queued;
    // proposeAccountFrame skips them and applies the counter-Hanko unchanged.
    // Work that cannot go now does not drain either: an opening without its sibling (null), a lock
    // past the lock limit. Only an active Account moves at all.
    if (visible.mempool.length > 0 && !peerHankoPinsAccountState) {
      const selected = selectCrossJOpeningAccountProposalTxs(env, state, visible);
      if ((visible.status ?? 'active') !== 'active' || (selected !== null && accountHasProposableMempool(visible, selected))) continue;
    }
    const account = getEntityAccountForWrite(state.accounts, accountId);
    if (!account) throw new Error(`SETTLEMENT_DEFERRED_ACCOUNT_MISSING:${accountId}`);
    const draft = buildSettlementHankoDraft(account, state, accountId, env);
    const admission = await applyAccountInput(accountConsensusContext, account, { kind: 'enqueue', txs: [draft.tx] });
    if (!admission.ok || admission.admittedAccountTxCount !== 1) {
      throw new Error(`SETTLEMENT_DEFERRED_HANKO_NOT_ADMITTED:${accountId}`);
    }
    recordFrameAccountChange(storageChanges, state.entityId, accountId);
    collectedHashes.push(...draft.hashesToSign);
    markProposableAccount(proposableAccounts, accountId);
    deferred.delete(accountId);
  }
}

type SettlementTransitionTx = Extract<AccountTx, { type: 'settle_transition' }>;
type SettlementHankoTx = Omit<SettlementTransitionTx, 'data'> & {
  data: Extract<SettlementTransitionTx['data'], { kind: 'hanko' }>;
};

const isStaleUncommittedSettlementHanko = (
  tx: AccountTx,
  revision: number,
  workspaceHash: string,
  expectedNonce: number,
): tx is SettlementHankoTx =>
  tx.type === 'settle_transition' &&
  tx.data.kind === 'hanko' &&
  tx.data.revision === revision &&
  tx.data.workspaceHash.toLowerCase() === workspaceHash &&
  tx.data.settlementNonce !== expectedNonce;

function refreshStaleUncommittedSettlementHankos(state: EntityState, storageChanges: RuntimeOverlayRecord[]): void {
  for (const accountId of [...getQueuedAccountIds(state)].sort(compareStableText)) {
    const visible = state.accounts.get(accountId);
    if (!visible) throw new Error(`QUEUED_ACCOUNT_INDEX_STALE:${accountId}`);
    const workspace = visible.state.settlementWorkspace;
    if (!workspace || workspace.nonceAtSign !== undefined || visible.pendingFrame) continue;
    const workspaceHash = assertCanonicalSettlementWorkspace(visible.state, workspace);
    const expectedNonce = getNextSettlementNonce(visible);
    if (
      !visible.mempool.some(tx =>
        isStaleUncommittedSettlementHanko(tx, workspace.revision, workspaceHash, expectedNonce),
      )
    ) {
      continue;
    }

    // A same-height Account tiebreaker can restore our uncommitted Hanko after
    // the winning peer frame has advanced the exact proof frontier. Never
    // mutate or tolerate that signed Hanko: discard only the local intent and
    // deterministically request a fresh Entity-quorum witness for this exact
    // workspace at the new nonce. Filter by Hanko fields, not object identity:
    // getForWrite clones mempool txs.
    const account = getEntityAccountForWrite(state.accounts, accountId);
    if (!account) throw new Error(`QUEUED_ACCOUNT_INDEX_STALE:${accountId}`);
    const staleNonces: number[] = [];
    account.mempool = account.mempool.filter(tx => {
      if (!isStaleUncommittedSettlementHanko(tx, workspace.revision, workspaceHash, expectedNonce)) return true;
      staleNonces.push(tx.data.settlementNonce);
      return false;
    });
    recordFrameAccountChange(storageChanges, state.entityId, accountId);
    state.deferredAccountProposals = ensureEntityCollectionCandidate(state.deferredAccountProposals, value => value);
    const existing = state.deferredAccountProposals.get(accountId);
    if (existing && existing !== workspaceHash) {
      throw new Error(`SETTLEMENT_REFRESH_DEFERRED_CONFLICT:${accountId}:${existing}:${workspaceHash}`);
    }
    state.deferredAccountProposals.set(accountId, workspaceHash);
    entityLog.info('settlement.stale_hanko_refreshed', {
      account: shortId(accountId),
      expectedNonce,
      staleNonces: staleNonces.sort((left, right) => left - right),
    });
  }
}

type AccountFrameProposal = Awaited<ReturnType<typeof proposeAccountFrame>>;

const proposeAccountFrameCandidate = async (
  context: ProposePendingAccountFramesContext,
  accountKey: string,
  account: AccountReplica,
  crossJOpeningProposalTxs: readonly AccountTx[] | undefined,
  scheduleAccount: (accountId: string) => void,
): Promise<AccountFrameProposal | undefined> => {
  const { currentEntityState: state, collectedHashes, proposableAccounts, storageChanges } = context;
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
    recordFrameAccountChange(storageChanges, state.entityId, accountKey);
  }
  if (isProposedAccountFrame(proposal) && proposal.hashesToSign) {
    collectedHashes.push(...proposal.hashesToSign);
  }
  for (const { data, reason } of ('failedDirectPayments' in proposal ? proposal.failedDirectPayments : undefined) ??
    []) {
    context.candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'PaymentFailed',
      data: {
        entityId: state.entityId,
        targetEntityId: data.route?.at(-1) ?? data.toEntityId,
        tokenId: data.tokenId,
        amount: data.amount,
        reason,
      },
    });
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
    recordFrameAccountChange(storageChanges, state.entityId, followup.accountId);
    markProposableAccount(proposableAccounts, followup.accountId);
    scheduleAccount(followup.accountId);
    terminatePayment(state, hashlock);
  }
  return proposal;
};

const assertForcedAccountInputPreserved = (accountKey: string, required: AccountInput, final: AccountInput): void => {
  const requiredAck = accountInputAck(required);
  const requiredProposal = accountInputProposal(required);
  const finalAck = accountInputAck(final);
  const finalProposal = accountInputProposal(final);
  if (requiredAck && (!finalAck || safeStringify(finalAck) !== safeStringify(requiredAck))) {
    throw new Error(`ACCOUNT_FORCED_ACK_NOT_BUNDLED:${accountKey}:${requiredAck.height}`);
  }
  if (requiredProposal && (!finalProposal || safeStringify(finalProposal) !== safeStringify(requiredProposal))) {
    throw new Error(`ACCOUNT_FORCED_PROPOSAL_NOT_PRESERVED:${accountKey}:${requiredProposal.frame.height}`);
  }
};

const routeFinalAccountInput = (
  context: ProposePendingAccountFramesContext,
  accountKey: string,
  counterpartyId: string,
  input: AccountInput,
  proposal: AccountFrameProposal | undefined,
): void => {
  const { env, currentEntityState: state, allOutputs } = context;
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
        input,
      })}`,
    );
  }
  // Entity consensus commits the destination Entity and exact Account payload.
  // It deliberately does not choose a validator replica: validator topology,
  // local keys and recovery hints belong to the parent Runtime. Runtime binds
  // this output to an exact signer before committing its own frame.
  allOutputs.push({
    entityId: input.toEntityId,
    entityTxs: [{ type: 'accountInput', data: input }],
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
  context: ProposePendingAccountFramesContext,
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
  const crossJOpeningProposalTxs = selectCrossJOpeningAccountProposalTxs(
    context.env,
    context.currentEntityState,
    account,
  );
  return crossJOpeningProposalTxs;
}

async function proposePendingAccountFrames(context: ProposePendingAccountFramesContext): Promise<number> {
  const { currentEntityState, proposableAccounts } = context;
  const worklist = createCanonicalAccountWorklist(proposableAccounts);
  let proposedFrames = 0;

  while (true) {
    const work = worklist.take();
    if (!work) break;
    const { accountId: accountKey, force } = work;
    // The worker already installed these shells. Consuming its prepared result
    // only reads them. A failed HTLC still claims its follow-up target for write.
    const account = context.verifiedOutboundAccounts?.has(accountKey)
      ? currentEntityState.accounts.get(accountKey)
      : getEntityAccountForWrite(currentEntityState.accounts, accountKey);
    const { counterparty: cpId } = account
      ? getAccountPerspective(account.state, currentEntityState.entityId)
      : { counterparty: 'unknown' };
    if (!account) {
      throw new Error(`ACCOUNT_FLUSH_ACCOUNT_MISSING:${accountKey}`);
    }

    const crossJOpeningProposalTxs = resolveCrossJOpeningProposalTxs(context, accountKey, account);
    if (crossJOpeningProposalTxs === null && !force) {
      worklist.unschedule(accountKey);
      entityLog.debug('account.cross_j_opening_cohort_wait', {
        account: shortId(accountKey),
        entity: shortId(currentEntityState.entityId),
      });
      continue;
    }

    const requiredResponse = force ? context.forcedAccountInputs.get(accountKey) : undefined;
    if (force && requiredResponse === undefined) {
      throw new Error(`ACCOUNT_FORCED_RESPONSE_MISSING:${accountKey}:${account.currentHeight}`);
    }
    traceAccountFlushHop('entity-flush-start', currentEntityState.entityId, accountKey, account, requiredResponse, {
      proposable: accountHasProposableMempool(account),
    });

    const proposal =
      crossJOpeningProposalTxs === null
        ? undefined
        : await proposeAccountFrameCandidate(context, accountKey, account, crossJOpeningProposalTxs, accountId => {
            worklist.add(accountId);
          });
    // Idle/rejected Account attempts are not frames. Counting either result as
    // committed work keeps an otherwise empty Entity preview alive, advances
    // Entity height, and immediately schedules the same impossible attempt
    // again. Only an actual Account proposal is causal work worth certifying.
    if (proposal && isProposedAccountFrame(proposal)) {
      proposedFrames += 1;
    }

    const finalAccountInput = proposal && isProposedAccountFrame(proposal) ? proposal.accountInput : requiredResponse;
    traceAccountFlushHop('entity-flush-done', currentEntityState.entityId, accountKey, account, requiredResponse, {
      proposalDisposition: proposal === undefined ? 'none' : isProposedAccountFrame(proposal) ? 'proposed' : 'rejected',
      finalInputKind: finalAccountInput?.kind ?? null,
    });
    if (!finalAccountInput) {
      continue;
    }
    if (requiredResponse) {
      assertForcedAccountInputPreserved(accountKey, requiredResponse, finalAccountInput);
    }
    routeFinalAccountInput(context, accountKey, cpId, finalAccountInput, proposal);
  }

  return proposedFrames;
}

type ApplyOrderbookMatchingContext = {
  env: EntityRuntimeContext;
  accountConsensusContext: AccountConsensusContext;
  currentEntityState: EntityState;
  allSwapOffersCreated: SwapOfferEvent[];
  resumeSamePairIds: readonly string[];
  allOutputs: EntityOutput[];
  proposableAccounts: ProposableAccountMap;
  candidateEffects: EntityCandidateEffect[];
  storageChanges: RuntimeOverlayRecord[];
};

type OrderbookFrameStats = {
  hasPersistedCrossJurisdictionBook: boolean;
  orderbookMatched: boolean;
  orderbookMempoolOps: number;
  orderbookBookUpdates: number;
  orderbookCrossFills: number;
};

const emptyOrderbookFrameStats = (): OrderbookFrameStats => ({
  hasPersistedCrossJurisdictionBook: false,
  orderbookMatched: false,
  orderbookMempoolOps: 0,
  orderbookBookUpdates: 0,
  orderbookCrossFills: 0,
});

const collectOffersForMatching = (
  env: EntityRuntimeContext,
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
    const candidate = admitOrderbookOfferForMatching(env, state, offer);
    if (candidate) admitted.push(candidate);
  }
  entityLog.debug('orderbook.offers_enriched', { local: enriched.length, admitted: admitted.length });
  return admitted;
};

type OrderbookMatchResult = ReturnType<typeof processOrderbookSwaps>;

const applyOrderbookAccountTxs = async (
  context: Pick<ApplyOrderbookMatchingContext, 'accountConsensusContext' | 'currentEntityState' | 'proposableAccounts' | 'storageChanges'>,
  result: OrderbookMatchResult,
  accountOutputVerifiedOffers: ReadonlySet<string>,
): Promise<void> => {
  const { accountConsensusContext, currentEntityState: state, proposableAccounts, storageChanges } = context;
  const localBatches = new Map<string, { account: AccountReplica; txs: AccountTx[] }>();
  for (const { accountId, tx } of result.accountTxs) {
    const visible = state.accounts.get(accountId);
    if (tx.type === 'swap_resolve') {
      const offer = visible?.state.swapOffers?.get(tx.data.offerId);
      if (offer?.crossJurisdiction) {
        entityLog.warn('crossj.block_plain_swap_resolve', {
          offer: shortOrder(tx.data.offerId, 8),
          account: shortId(accountId, 8),
        });
        continue;
      }
      if (
        !visible?.state.swapOffers?.has(tx.data.offerId) &&
        !accountOutputVerifiedOffers.has(swapKey(accountId, tx.data.offerId))
      ) {
        throw haltRuntimeFailure(
          'ORDERBOOK_SWAP_OWNER_NOT_LOCAL',
          `ORDERBOOK_SWAP_OWNER_NOT_LOCAL: account=${accountId} offer=${tx.data.offerId} entity=${state.entityId}`,
        );
      }
    }
    if (!visible) {
      throw haltRuntimeFailure(
        'ORDERBOOK_ACCOUNT_TX_ACCOUNT_MISSING',
        `ORDERBOOK_ACCOUNT_TX_ACCOUNT_MISSING: account=${accountId} entity=${state.entityId} tx=${tx.type}`,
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
    await admitOrderbookAccountTxBatch(accountConsensusContext, account, txs);
    markProposableAccount(proposableAccounts, accountId);
    recordFrameAccountChange(storageChanges, state.entityId, accountId);
    entityLog.debug('orderbook.account_txs_queued', {
      account: shortId(accountId, 8),
      count: txs.length,
    });
  }
};

const stampOrderbookQuoteTimes = (
  state: EntityState,
  pairId: string,
  prevBook: BookState | undefined,
  nextBook: BookState,
): void => {
  const prevPlacedAt = state.orderQuotePlacedAt?.[pairId] ?? {};
  const nextPlacedAt: Record<string, number> = {};
  for (const [orderId, order] of nextBook.orders.entries()) {
    const prevOrder = prevBook?.orders.get(orderId);
    if (prevOrder && prevOrder.priceTicks === order.priceTicks) {
      const existingTs = prevPlacedAt[orderId];
      if (typeof existingTs === 'number' && Number.isSafeInteger(existingTs) && existingTs > 0) {
        nextPlacedAt[orderId] = existingTs;
      }
    } else if (state.timestamp > 0) {
      nextPlacedAt[orderId] = state.timestamp;
    }
  }
  const currentMap = { ...(state.orderQuotePlacedAt ?? {}) };
  if (Object.keys(nextPlacedAt).length > 0) currentMap[pairId] = nextPlacedAt;
  else delete currentMap[pairId];
  if (Object.keys(currentMap).length > 0) state.orderQuotePlacedAt = currentMap;
  else delete state.orderQuotePlacedAt;
};

const commitOrderbookMatchResult = (context: ApplyOrderbookMatchingContext, result: OrderbookMatchResult): void => {
  const { env, currentEntityState: state, storageChanges, candidateEffects } = context;
  const ext = state.orderbookExt as OrderbookExtState;
  const previousTradeCounts = new Map<string, number>();
  let matchedSwaps = 0;
  for (const { pairId, book } of result.bookUpdates) {
    const prevBook = ext.books.get(pairId);
    const previousTradeCount = previousTradeCounts.get(pairId) ?? prevBook?.tradeCount ?? 0;
    if (book.tradeCount < previousTradeCount) {
      throw new Error(
        `ORDERBOOK_TRADE_COUNT_REGRESSION:pair=${pairId}:previous=${previousTradeCount}:next=${book.tradeCount}`,
      );
    }
    matchedSwaps += book.tradeCount - previousTradeCount;
    previousTradeCounts.set(pairId, book.tradeCount);
    replaceOrderbookPair(ext, pairId, book);
    stampOrderbookQuoteTimes(state, pairId, prevBook, book);
    recordFrameBookChange(storageChanges, state.entityId, pairId);
  }
  if (result.crossJurisdictionFills.length > 0) {
    entityLog.info('crossj.firm_fills_recorded', { count: result.crossJurisdictionFills.length });
    // Fill progress is Hub-internal: apply it to the admitted route and book
    // row AFTER the matcher book is installed, so the row rests at the
    // quantized remainder floor(total·r/65535) (Rust re-materializes the same),
    // not at the executed lots. The source Hub gets the same progress locally
    // or as a sibling output; the Account offers only learn the outcome at close.
    for (const fill of result.crossJurisdictionFills) {
      applyCrossJurisdictionOrderbookFill(env, state, fill, context.allOutputs, storageChanges);
    }
  }
  if (matchedSwaps > 0) {
    candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'SwapMatched',
      data: { entityId: state.entityId, count: matchedSwaps },
    });
  }
};

async function applyOrderbookMatching(context: ApplyOrderbookMatchingContext): Promise<OrderbookFrameStats> {
  const { env, currentEntityState, allSwapOffersCreated, resumeSamePairIds } = context;
  const stats = emptyOrderbookFrameStats();
  const books = currentEntityState.orderbookExt?.books;
  stats.hasPersistedCrossJurisdictionBook = Boolean(
    books instanceof EntityCandidateMap
      ? books.someKey(pairId => pairId.startsWith('cross:'))
      : books && Array.from(books.keys()).some(pairId => pairId.startsWith('cross:')),
  );
  // Account offer commits are bilateral, so both endpoint Entities observe
  // them. Only the endpoint that explicitly owns orderbookExt is a matcher;
  // the user endpoint commits Account state and intentionally does no book
  // work. This is an ownership boundary, not an alternate settlement path.
  if (!currentEntityState.orderbookExt) return stats;
  if (allSwapOffersCreated.length === 0 && resumeSamePairIds.length === 0 && !stats.hasPersistedCrossJurisdictionBook) {
    return stats;
  }

  entityLog.debug('orderbook.matching', {
    offers: allSwapOffersCreated.length,
    hasPersistedCrossJurisdictionBook: stats.hasPersistedCrossJurisdictionBook,
  });

  const offersToMatch = collectOffersForMatching(env, currentEntityState, allSwapOffersCreated);
  const accountOutputVerifiedOffers = new Set(
    offersToMatch.filter(offer => offer.accountOutputVerified).map(offer => swapKey(offer.accountId, offer.offerId)),
  );
  const stack = getJurisdictionIdentityRef(currentEntityState.config.jurisdiction);
  const registry = getJReplicaByJurisdictionRef(env, stack)?.tokenRegistry;
  if (!registry) {
    throw haltRuntimeFailure('ORDERBOOK_TOKEN_REGISTRY_MISSING', `ORDERBOOK_TOKEN_REGISTRY_MISSING:${stack}`);
  }
  const matchResult = processOrderbookSwaps(currentEntityState, offersToMatch, {
    tokenRegistry: registry,
    candidateEffects: context.candidateEffects,
    resumeSamePairIds,
    stagedAccountTxs: accountId => env.accountAuthorityEntityStage?.stagedAccountTxs(accountId) ?? [],
  });
  stats.orderbookMatched = true;
  stats.orderbookMempoolOps = matchResult.accountTxs.length;
  stats.orderbookBookUpdates = matchResult.bookUpdates.length;
  stats.orderbookCrossFills = matchResult.crossJurisdictionFills.length;

  // Matching is pure; only these two stages mutate the isolated Entity frame.
  await applyOrderbookAccountTxs(context, matchResult, accountOutputVerifiedOffers);
  commitOrderbookMatchResult(context, matchResult);
  return stats;
}

type ApplySwapCancelRequestsContext = {
  env: EntityRuntimeContext;
  accountConsensusContext: AccountConsensusContext;
  currentEntityState: EntityState;
  allSwapCancelRequests: SwapCancelRequestEvent[];
  proposableAccounts: ProposableAccountMap;
  allOutputs: EntityOutput[];
  storageChanges: RuntimeOverlayRecord[];
};

async function applySwapCancelRequests(context: ApplySwapCancelRequestsContext): Promise<void> {
  const {
    env,
    currentEntityState,
    allSwapCancelRequests,
    allOutputs,
    storageChanges,
  } = context;
  if (allSwapCancelRequests.length === 0) return;

  const routedCancels = routeRemoteCrossJurisdictionBookCancels(env, currentEntityState, allSwapCancelRequests);
  allOutputs.push(...routedCancels.outputs);

  const localBookCancels = routedCancels.localBookCancels;
  if (localBookCancels.length === 0) return;
  // The same bilateral cancel event is visible to the user and matcher. Only
  // the matcher owns the canonical book and may enqueue its swap_resolve.
  // A non-matcher substitute must never be synthesized here.
  if (!currentEntityState.orderbookExt) return;

  const cancelResult = processOrderbookCancels(currentEntityState, localBookCancels);
  await applyOrderbookAccountTxs(context, cancelResult, new Set());
  for (const fill of cancelResult.crossJurisdictionFills) {
    applyCrossJurisdictionOrderbookFill(env, currentEntityState, fill, allOutputs, storageChanges);
  }

  const ext = currentEntityState.orderbookExt as OrderbookExtState;
  for (const { pairId, book } of cancelResult.bookUpdates) {
    const prevBook = ext.books.get(pairId);
    replaceOrderbookPair(ext, pairId, book);
    stampOrderbookQuoteTimes(currentEntityState, pairId, prevBook, book);
    recordFrameBookChange(storageChanges, currentEntityState.entityId, pairId);
  }
}

type EntityFrameResult = {
  newState: EntityState;
  outputs: EntityOutput[];
  jOutputs: JInput[];
  candidateEffects: EntityCandidateEffect[];
  storageChanges: RuntimeOverlayRecord[];
  proposableAccounts: string[];
  accountsToProposeFramesCount: number;
  events: EntityFrameEvent[];
  collectedHashes?: Array<{ hash: string; type: HashType; context: string }>;
  accountJClaimNodeChanges?: AccountJClaimNodeChanges;
};

type EntityFrameWorkingSet = {
  authorityTransitionOnly: boolean;
  crossJSetupPhase: boolean;
  currentEntityState: EntityState;
  context: ApplyEntityTxsInOrderContext;
  frameProfileStartMs: number;
  frameProfileMarks: Record<string, number>;
  markFrameProfile: (label: string) => void;
};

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
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
  entityTxs: EntityTx[],
  currentEntityState: EntityState,
  authorizedBoardHandoverConfig: EntityState['config'] | undefined,
  plainTxErrorPolicy: 'halt' | 'reject' = 'halt',
  authorizedBoardHandoverLeaderState?: NonNullable<EntityState['leaderState']>,
): ApplyEntityTxsInOrderContext => {
  const accountJClaimNewNodes = new Map<string, AccountJClaimNode>();
  const committedClaimNodes = getAccountJClaimNodeStore(env);
  const accountJClaimNodeStore: AccountJClaimNodeStore = {
    get: hash => accountJClaimNewNodes.get(hash) ?? committedClaimNodes.get(hash),
  };
  return {
    env,
    entityContext,
    // `validateEntityInfraContext` proves canonical ordering and uniqueness.
    // Build this once per Entity frame: rebuilding it for every committed
    // Account HTLC made a 500-entry batch quadratic.
    preparedHtlcEntriesByBinding: new Map(
      entityContext.htlc.entries.map(entry => [preparedHtlcBindingKey(entry.binding), entry]),
    ),
    accountConsensusContext: createAccountConsensusContext(env, accountJClaimNodeStore, currentEntityState),
    entityTxs,
    currentEntityState,
    bookIntents: createBookIntentProgram(planSecretAcks(currentEntityState, entityTxs)),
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
    frameProfileTxTotals: new Map(),
    accountJClaimNewNodes,
    accountJClaimReplacedNodeHashes: new Set(),
    accountJClaimNodeStore,
    candidateEffects: [],
    storageChanges: [],
    ...(authorizedBoardHandoverConfig ? { authorizedBoardHandoverConfig } : {}),
    ...(authorizedBoardHandoverConfig && authorizedBoardHandoverLeaderState
      ? { authorizedBoardHandoverLeaderState }
      : {}),
    plainTxErrorPolicy,
  };
};

const primeEntityFrameAccountWork = async (context: ApplyEntityTxsInOrderContext): Promise<void> => {
  const state = context.currentEntityState;
  markRuntimeEntityFramePhase(context.env, 'apply.entity.frame.prime-account-index');
  for (const accountId of getProposableAccountIds(state)) {
    markProposableAccount(context.proposableAccounts, accountId);
  }
};

const getEntityFrameInfraBindingError = (
  entityState: EntityState,
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
): string | null => {
  const expectedEntityId = entityState.entityId.trim().toLowerCase();
  const expectedParentFrameHash = entityState.height === 0 ? 'genesis' : String(entityState.prevFrameHash || '');
  if (
    entityContext.entityId === expectedEntityId &&
    entityContext.proposerReplicaId === `${expectedEntityId}:${entityContext.proposerSignerId}` &&
    entityContext.parentFrameHash === expectedParentFrameHash &&
    entityContext.height === entityState.height + 1
  )
    return null;
  return `ENTITY_INFRA_CONTEXT_BINDING_MISMATCH:${safeStringify({
    actual: {
      entityId: entityContext.entityId,
      height: entityContext.height,
      parentFrameHash: entityContext.parentFrameHash,
      proposerReplicaId: entityContext.proposerReplicaId,
      proposerSignerId: entityContext.proposerSignerId,
    },
    expected: {
      entityId: expectedEntityId,
      height: entityState.height + 1,
      parentFrameHash: expectedParentFrameHash,
      proposerReplicaId: `${expectedEntityId}:${entityContext.proposerSignerId}`,
    },
  })}`;
};

// At frame top level only protocol txs stand alone; everything else must
// arrive inside a signed command, a collective action or a Runtime output
// (assertEntityTxAuthorization).
const getTopLevelEntityTxError = (entityTxs: readonly EntityTx[]): string | null => {
  const stray = entityTxs.find(tx => !isEntityCommandForbiddenTx(tx));
  if (!stray) return null;
  return stray.type === 'crossJurisdictionSalvage'
    ? 'CROSS_J_SALVAGE_RUNTIME_OUTPUT_REQUIRED'
    : `ENTITY_COMMAND_REQUIRED:${stray.type}`;
};

/**
 * Shape rules of a proposed Entity frame that need no execution. Validators
 * reject a proposal that breaks one (preauthentication): it comes from one
 * board member and must not halt the co-validators. The local proposer
 * asserts the same rules, where a failure is its own bug.
 */
export const getEntityFrameShapeError = (
  entityState: EntityState,
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
  entityTxs: EntityTx[],
): string | null =>
  getEntityFrameInfraBindingError(entityState, entityContext) ??
  getEntityFrameTxByteBudgetError(entityTxs) ??
  getEntityFrameJRangeBudgetError(entityTxs) ??
  getScheduledWakeFrameOrderError(entityTxs) ??
  (entityTxs.some(entityTxContainsCrossJSetup) && entityTxs.some(entityTxContainsAccountTransition)
    ? 'CROSS_J_SETUP_ACCOUNT_TRANSITION_MIXED'
    : null) ??
  (findCounterpartyCreditPolicyConflict(entityState, entityTxs)
    ? 'COUNTERPARTY_CREDIT_POLICY_ACCOUNT_INPUT_MIXED'
    : null) ??
  getTopLevelEntityTxError(entityTxs);

const prepareEntityFrameWorkingSet = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
  entityTxs: EntityTx[],
  frameTimestamp: number | undefined,
  plainTxErrorPolicy: 'halt' | 'reject' = 'halt',
  handoverFrameLeader?: NonNullable<EntityState['leaderState']>,
): Promise<EntityFrameWorkingSet> => {
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare.validate');
  const shapeError = getEntityFrameShapeError(entityState, entityContext, entityTxs);
  if (shapeError) throw new Error(shapeError);
  const crossJSetupPhase = entityTxs.some(entityTxContainsCrossJSetup);
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare.normalize');
  const normalized = normalizeEntityProposalBoard(env, normalizeEntityCommandNonceBoard(env, entityState));
  const authorizedBoardHandoverConfig = getBoardHandoverFrameConfig(env, normalized, entityTxs);
  if (Boolean(authorizedBoardHandoverConfig) !== Boolean(handoverFrameLeader)) {
    throw new Error('BOARD_HANDOVER_LEADER_AUTHORITY_MISMATCH');
  }
  markRuntimeEntityFramePhase(
    env,
    `apply.entity.frame.prepare.authority:${entityTxs.map(tx => tx.type).join('+') || 'empty'}`,
  );
  const authorityTransitionOnly =
    authorizedBoardHandoverConfig !== null || (await isSelfBoardAuthorityTransitionFrame(env, normalized, entityTxs));
  const frameProfileStartMs = getPerfMs();
  const frameProfileMarks: Record<string, number> = {};
  const markFrameProfile = (label: string): void => {
    frameProfileMarks[label] = Math.round(getPerfMs() - frameProfileStartMs);
  };
  entityLog.debug('frame.apply', { txs: entityTxs.map(tx => tx.type) });
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare.candidate');
  const currentEntityState = initializeEntityFrameState(env, normalized, frameTimestamp);
  markFrameProfile('clone');
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare.context');
  const context = createEntityFrameApplyContext(
    env,
    entityContext,
    entityTxs,
    currentEntityState,
    authorizedBoardHandoverConfig ?? undefined,
    plainTxErrorPolicy,
    handoverFrameLeader,
  );
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare.authority-begin');
  await env.accountAuthorityEntityStage?.beginEntityAccountFrame({
    ownerEntityId: currentEntityState.entityId,
    expectedAccountsRoot: currentEntityState.accounts.rootHash(),
    entityState: currentEntityState,
    entityContext,
    entityTxs,
    // Retain the parent map for pre-Stage-1 reads while writes go to the candidate.
    accounts: normalized.accounts,
    accountForWrite: accountId => getEntityAccountForWrite(currentEntityState.accounts, accountId),
    createInboundAccount: input => {
      let resolution: ReturnType<typeof resolveInboundAccount>;
      try {
        resolution = resolveInboundAccount(
          currentEntityState,
          input,
          Boolean(accountInputAck(input)),
          Boolean(accountInputProposal(input)),
          entityTokenUsdAnchors(currentEntityState.config.jurisdiction),
        );
      } catch (error) {
        throw inboundAccountEvidenceFrameRejection(error, input, entityTxs);
      }
      if (!resolution.createdAccount) {
        throw new Error(`ACCOUNT_AUTHORITY_INBOUND_CREATE_EXPECTED:${resolution.counterpartyId}`);
      }
      return {
        account: resolution.account,
        clauseEvaluator: requireAccountClauseEvaluatorAddress(
          context.accountConsensusContext,
          resolution.account.state,
        ),
      };
    },
    entityTimestamp: currentEntityState.timestamp,
    finalizedJHeight: currentEntityState.lastFinalizedJHeight ?? 0,
  });
  if (!authorityTransitionOnly) {
    markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare.prime');
    await primeEntityFrameAccountWork(context);
  }
  return {
    authorityTransitionOnly,
    crossJSetupPhase,
    currentEntityState,
    context,
    frameProfileStartMs,
    frameProfileMarks,
    markFrameProfile,
  };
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
    recordFrameAccountChange(context.storageChanges, currentEntityState.entityId, accountId);
  }
  return {
    newState: currentEntityState,
  outputs: context.allOutputs,
  jOutputs: context.allJOutputs,
  candidateEffects: context.candidateEffects,
  storageChanges: mergeStorageOverlayRecords(context.storageChanges),
  proposableAccounts: copyProposableAccounts(context.proposableAccounts.keys()),
  accountsToProposeFramesCount,
  events: readEntityFrameEvents(currentEntityState),
  collectedHashes: context.collectedHashes,
  ...(context.accountJClaimNewNodes.size > 0 || context.accountJClaimReplacedNodeHashes.size > 0
    ? {
        accountJClaimNodeChanges: {
          newNodes: Array.from(context.accountJClaimNewNodes, ([hash, node]) => ({ hash, node })),
          replacedNodeHashes: Array.from(context.accountJClaimReplacedNodeHashes).sort(),
        },
      }
    : {}),
  };
};

type PostEntityTxPhases = {
  currentEntityState: EntityState;
  orderbookStats: OrderbookFrameStats;
  accountsToProposeFramesCount: number;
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

const drainPostOrderbookAccountWork = async (
  context: ApplyEntityTxsInOrderContext,
  currentEntityState: EntityState,
): Promise<void> => {
  refreshStaleUncommittedSettlementHankos(currentEntityState, context.storageChanges);
  await materializeDeferredSettlementApprovals(
    context.env,
    context.accountConsensusContext,
    currentEntityState,
    context.proposableAccounts,
    context.collectedHashes,
    context.storageChanges,
  );
};

const prepareOutboundAccountPreviews = async (
  { context, currentEntityState, crossJSetupPhase }: EntityFrameWorkingSet,
): Promise<ReadonlySet<string> | undefined> => {
  markRuntimeEntityFramePhase(context.env, 'apply.entity.frame.authority-outbound');
  const stage = context.env.accountAuthorityEntityStage;
  if (!stage) return undefined;
  const proposalAccountIds: string[] = [];
  const forcedProposalAccountIds = new Set<string>();
  if (!crossJSetupPhase) {
    for (const [id, force] of context.proposableAccounts) {
      proposalAccountIds.push(id);
      if (force) forcedProposalAccountIds.add(id);
    }
  }
  // Preserve a preview only when the local fold re-derived the worker leaves.
  // Unclaimed accounts and inline proposals keep the normal write boundary.
  const verifiedOutboundAccounts = RSCORE_CUTOVER_VERIFY && !crossJSetupPhase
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
    proposalAccountIds,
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
  working: EntityFrameWorkingSet,
  initialState: EntityState,
): Promise<PostEntityTxPhases> => {
  const { context, currentEntityState, crossJSetupPhase, markFrameProfile } = working;
  let resumeSamePairIds: readonly string[] = [];
  if (context.allSwapOffersCancelled.length > 0) {
    resumeSamePairIds = applyCommittedSwapCancelsToOrderbook(
      context.env,
      currentEntityState,
      context.allSwapOffersCancelled,
      context.storageChanges,
    );
  }
  markRuntimeEntityFramePhase(context.env, 'apply.entity.frame.cancels');
  await applySwapCancelRequests({
    env: context.env,
    accountConsensusContext: context.accountConsensusContext,
    currentEntityState,
    allSwapCancelRequests: context.allSwapCancelRequests,
    proposableAccounts: context.proposableAccounts,
    allOutputs: context.allOutputs,
    storageChanges: context.storageChanges,
  });
  markFrameProfile('cancels');
  markRuntimeEntityFramePhase(context.env, 'apply.entity.frame.orderbook');
  resumeSamePairIds = releasedSamePairs(initialState, currentEntityState, context.acknowledgedBookFrames, resumeSamePairIds);
  const orderbookStats = await applyOrderbookMatching({
    env: context.env,
    accountConsensusContext: context.accountConsensusContext,
    currentEntityState,
    allSwapOffersCreated: context.allSwapOffersCreated,
    resumeSamePairIds,
    allOutputs: context.allOutputs,
    proposableAccounts: context.proposableAccounts,
    candidateEffects: context.candidateEffects,
    storageChanges: context.storageChanges,
  });
  markFrameProfile('orderbook');
  markRuntimeEntityFramePhase(context.env, 'apply.entity.frame.post-orderbook');
  await drainPostOrderbookAccountWork(context, currentEntityState);
  await applyLocalAccountEffects(context, currentEntityState, collectLendingWithdrawals(currentEntityState));
  await applyLocalAccountEffects(
    context,
    currentEntityState,
    demandSavingsRenewals(currentEntityState).filter(work => work.triggerAt <= currentEntityState.timestamp),
  );
  const verifiedOutboundAccounts = await prepareOutboundAccountPreviews(working);
  markRuntimeEntityFramePhase(context.env, 'apply.entity.frame.account-proposals');
  const accountsToProposeFramesCount = crossJSetupPhase
    ? 0
    : await proposePendingAccountFrames({
        env: context.env,
        accountConsensusContext: context.accountConsensusContext,
        currentEntityState,
        verifiedOutboundAccounts,
        proposableAccounts: context.proposableAccounts,
        forcedAccountInputs: context.forcedAccountInputs,
        allOutputs: context.allOutputs,
        candidateEffects: context.candidateEffects,
        collectedHashes: context.collectedHashes,
        accountJClaimNodeStore: context.accountJClaimNodeStore,
        storageChanges: context.storageChanges,
      });
  context.env.accountAuthorityEntityStage?.finishEntityAccountFrame();
  markFrameProfile('accountProposals');
  // Any write after the worker's fold has already invalidated the candidate
  // preview through getEntityAccountForWrite.
  refreshChangedAccountCommitments(currentEntityState, context, verifiedOutboundAccounts);
  return {
    currentEntityState,
    orderbookStats,
    accountsToProposeFramesCount,
  };
};

const logEntityFrameProfile = (
  working: EntityFrameWorkingSet,
  entityTxs: EntityTx[],
  post: PostEntityTxPhases,
): void => {
  const { context, frameProfileStartMs, frameProfileMarks } = working;
  const elapsedMs = Math.round(getPerfMs() - frameProfileStartMs);
  if (!entityFrameProfileEnabled() && elapsedMs < entityFrameSlowMs()) return;
  entityLog.info('frame.profile', {
    entity: String(post.currentEntityState.entityId || '').slice(-8),
    elapsedMs,
    txs: entityTxs.length,
    txTypes: Array.from(new Set(entityTxs.map(tx => tx.type))).slice(0, 16),
    accountsToPropose: post.accountsToProposeFramesCount,
    outputs: context.allOutputs.length,
    jOutputs: context.allJOutputs.length,
    collectedHashes: context.collectedHashes.length,
    swapOffersCreated: context.allSwapOffersCreated.length,
    swapCancels: context.allSwapCancelRequests.length + context.allSwapOffersCancelled.length,
    hasOrderbookExt: Boolean(post.currentEntityState.orderbookExt),
    ...post.orderbookStats,
    phases: cumulativeMarksToPhases(frameProfileMarks, elapsedMs),
    txTypeTotals: Array.from(context.frameProfileTxTotals.entries())
      .map(([type, value]) => ({ type, ...value }))
      .sort((left, right) => right.elapsedMs - left.elapsedMs)
      .slice(0, 16),
  });
};

const appendFinalProfileHash = (
  working: EntityFrameWorkingSet,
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
  if (changed) working.context.collectedHashes.push(changed);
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
  working: EntityFrameWorkingSet,
  entityTxs: readonly EntityTx[],
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
): Promise<EntityFrameResult | null> => {
  if (!working.authorityTransitionOnly) return null;
  await working.context.env.accountAuthorityEntityStage?.prepareEntityAccountOutbound({
    entityState: working.currentEntityState,
    entityHeight: entityContext.height,
    accounts: working.currentEntityState.accounts,
    accountForWrite: accountId => getEntityAccountForWrite(working.currentEntityState.accounts, accountId),
    proposalAccountIds: [],
    timestamp: working.currentEntityState.timestamp,
    jHeight: working.currentEntityState.lastFinalizedJHeight ?? 0,
  });
  working.context.env.accountAuthorityEntityStage?.finishEntityAccountFrame();
  entityLog.info('frame.board_authority_transition_only', {
    entity: shortId(working.currentEntityState.entityId),
    txs: entityTxs.length,
    finalizedJHeight: working.currentEntityState.lastFinalizedJHeight,
  });
  // A board handover must re-certify the current public profile even when its
  // descriptor bytes did not change. Otherwise the hash-keyed witness slot can
  // retain the retired board's Hanko and fail current-board authentication.
  const profileHash = computeEntityProfileHash(working.currentEntityState);
  working.context.collectedHashes.push({
    hash: profileHash,
    type: 'profile',
    context: `profile:${profileHash}`,
  });
  return buildEntityFrameResult(working.currentEntityState, working.context);
};

const applyEntityFrameWithIsolation = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
  entityTxs: EntityTx[],
  frameTimestamp: number | undefined,
  inProcessInfraValidated = false,
  plainTxErrorPolicy: 'halt' | 'reject' = 'halt',
  handoverFrameLeader?: NonNullable<EntityState['leaderState']>,
): Promise<EntityFrameResult> => {
  // Live proposal already ran validateEntityInfraContext in materialize.
  // Do not stamp that object — Entity frame/state hashing rejects symbol keys
  // (100b: ENTITY_STATE_ROOT_SYMBOL_KEY at hub mesh). Live WAL write uses the
  // same flag. Network/replay apply and WAL recovery keep the full parse.
  if (!inProcessInfraValidated) {
    entityContext = validateEntityInfraContext(entityContext);
  }
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.profile-hash');
  const profileHashStartedAt = getPerfMs();
  const previousProfileHash = computeEntityProfileHash(entityState);
  const previousProfileHashMs = Math.round(getPerfMs() - profileHashStartedAt);
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.prepare');
  const working = await prepareEntityFrameWorkingSet(env, entityState, entityContext, entityTxs, frameTimestamp, plainTxErrorPolicy, handoverFrameLeader);
  markRuntimeEntityFramePhase(env, `apply.entity.frame.tx-loop:${entityTxs.map(tx => tx.type).join('+') || 'empty'}`);
  working.currentEntityState = await applyEntityTxsInOrder(working.context);
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.settlement');
  working.currentEntityState = await materializeSettlementContinuation(working.context, working.currentEntityState);
  working.markFrameProfile('entityTxLoop');
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.books');
  const accountStage = working.context.env.accountAuthorityEntityStage;
  if (accountStage) {
    await accountStage.executeEntityBooks({
      entityState: working.currentEntityState,
      slots: working.context.bookIntents.slots(),
    });
  } else {
    // Standalone reducer tests and sovereign inline Runtimes retain the pure
    // oracle. Production H1 installation rejects this path before frame apply.
    applyBookIntentProgram(working.currentEntityState, working.context.bookIntents);
  }
  working.markFrameProfile('books');
  const authorityOnlyResult = await finishAuthorityTransitionOnly(working, entityTxs, entityContext);
  if (authorityOnlyResult) return authorityOnlyResult;
  markRuntimeEntityFramePhase(env, 'apply.entity.frame.post');
  const post = await applyPostEntityTxPhases(working, entityState);
  appendFinalProfileHash(working, entityState, post.currentEntityState, previousProfileHash, previousProfileHashMs);
  logEntityFrameProfile(working, entityTxs, post);
  return buildEntityFrameResult(post.currentEntityState, working.context, post.accountsToProposeFramesCount);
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
  entityContext: import('../../../types/entity/infra-context').EntityInfraContext,
  entityTxs: EntityTx[],
  frameTimestamp?: number,
  inProcessInfraValidated = false,
  plainTxErrorPolicy: 'halt' | 'reject' = 'halt',
  handoverFrameLeader?: NonNullable<EntityState['leaderState']>,
): Promise<EntityFrameResult> =>
  applyEntityFrameWithIsolation(env, entityState, entityContext, entityTxs, frameTimestamp, inProcessInfraValidated, plainTxErrorPolicy, handoverFrameLeader);
