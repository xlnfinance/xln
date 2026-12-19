import type { RuntimeOverlayRecord } from '../../types/account';
import type { EntityState, EntityOutput, HashType, EntityCandidateEffect } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type { JInput } from '../../jurisdiction/machine/input';
import type { EntityTx } from '../../types/entity-tx';
import type { AccountJClaimNodeStore, AccountJClaimNodeChanges } from '../../types/finance/account-j-claims';
import type { AccountConsensusContext } from '../../account/consensus/context';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import type { PreparedHtlcEntry } from '../../types/entity/htlc-infra-context';
import type { BookIntentSlotWriter } from '../books/book-intents';
import type { EntityAccountInputWork } from '../consensus/account/canonical-worklist';
import { createAccountConsensusContext } from '../account/account-consensus-context';
import {
  applyAccountInputToEntity,
  type AccountTxTarget,
  type SwapOfferEvent,
  type SwapCancelEvent,
  type SwapCancelRequestEvent,
} from './handlers/account';
import { applyJEvent } from './j-events';
import { applyJAnchor } from './j-anchor/j-anchor-finality';
import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { createStructuredLogger } from '../../support/logger';
import { handleR2E } from './handlers/j-batch/r2e';
import { handleHtlcPayment } from './handlers/htlc/payment';
import { handleR2C } from './handlers/j-batch/r2c';
import { handleE2R } from './handlers/j-batch/e2r';
import { handleR2R } from './handlers/j-batch/r2r';
import { handleCrossPullCloseEntityTx } from './handlers/payments/pull';
import { handleCancelSwapRequest, handlePlaceSwapOfferRequest } from './handlers/payments/swap-requests';
import { handleJBroadcast } from './handlers/j-batch/j-broadcast';
import { handleJRebroadcast } from './handlers/j-batch/j-rebroadcast';
import { handleJAbortSentBatch } from './handlers/j-batch/j-abort-sent-batch';
import { handleJClearBatch } from './handlers/j-batch/j-clear-batch';
import { handleMintReserves } from './handlers/j-batch/mint-reserves';
import {
  handleSettleApprove,
  handleSettleExecute,
  handleSettlePropose,
  handleSettleReject,
  handleSettleUpdate,
} from './handlers/payments/settle';
import { handleDisputeFinalize, handleDisputeStart, handlePrepareDispute } from './handlers/dispute';
import {
  handleChatEntityTx,
  handleChatMessageEntityTx,
  handleInitOrderbookExtEntityTx,
  handleProfileUpdateEntityTx,
  handleProposeEntityTx,
  handleVoteEntityTx,
} from './handlers/system/basic';
import { handleOpenAccountEntityTx } from './handlers/account/lifecycle/open-account';
import { handleProcessHtlcTimeoutsEntityTx, handleResolveHtlcLockEntityTx } from './handlers/htlc/direct';
import { handleDirectPaymentEntityTx } from './handlers/payments/direct-payment';
import {
  handleExtendCreditEntityTx,
  handleRequestCollateralEntityTx,
  handleSetAccountCreditPolicyEntityTx,
  handleSetHubConfigEntityTx,
  handleSetRebalancePolicyEntityTx,
} from './handlers/account/lifecycle/admin';
import {
  handleLendingBorrowEntityTx,
  handleLendingClosePositionEntityTx,
  handleLendingOfferEntityTx,
  handleLendingRepayEntityTx,
} from './handlers/payments/lending';
import { handleLendingPolicy } from './handlers/payments/lending-policy';
import { handleRequestCreditEntityTx } from './handlers/account/credit-request';
import {
  handleMaterializeCrossJurisdictionSwapEntityTx,
  handlePrepareCrossJurisdictionSwapEntityTx,
  handleRegisterCrossJurisdictionSwapEntityTx,
} from './handlers/cross-j/setup';
import { handleCrossJurisdictionFillNoticeEntityTx } from './handlers/cross-j/fill';
import {
  handleMaterializeCrossJurisdictionClearEntityTx,
  handleRequestCrossJurisdictionClearEntityTx,
} from './handlers/cross-j/clear';
import { handleCrossJurisdictionSalvageEntityTx } from './handlers/cross-j/salvage';
import { handleCrossJurisdictionForceSiblingDisputeEntityTx } from './handlers/cross-j/force-sibling-dispute';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from './handlers/cross-j/sweep';
import {
  handleAdmitCrossJurisdictionBookOrderEntityTx,
  handleRemoveCrossJurisdictionBookOrderEntityTx,
} from './handlers/cross-j/book-order';
import { handleCrossJurisdictionBookOrderRemovedEntityTx } from './handlers/cross-j/book-removal-ack';
import { handleScheduledWakeEntityTx } from './handlers/system/scheduled-wake';
import { handleProposeAccountsNowEntityTx } from './handlers/account/propose-accounts-now';
import {
  handleEntityRegistryCancelAction,
  handleEntityRegistryReleaseControlShares,
  handleEntityRegistryTransfer,
} from './handlers/entity-registry-action';
import {
  handleEntityRegistryActivateBoard,
  handleEntityRegistryProposeControlBoard,
} from './handlers/control-board-proposal';
import { handleBoardHandoverEntityTx } from './handlers/board-handover';

const entityTxLog = createStructuredLogger('entity.tx');

// Extended return type including pure events from handlers
export interface ApplyEntityTxResult {
  newState: EntityState;
  outputs: EntityOutput[];
  storageChanges: RuntimeOverlayRecord[];
  candidateEffects: EntityCandidateEffect[];
  jOutputs?: JInput[];
  // Pure events for entity-level orchestration
  accountTxs?: AccountTxTarget[];
  /**
   * Final Channel.ts-style work state per touched Account lane. Ordinary
   * Account inputs contribute exactly one entry; the `proposeAccountsNow`
   * recovery marker contributes one per retained proposal it re-emits.
   */
  accountInputWorks?: readonly EntityAccountInputWork[];
  accountJClaimNodeChanges?: AccountJClaimNodeChanges;
  swapOffersCreated?: SwapOfferEvent[];
  swapCancelRequests?: SwapCancelRequestEvent[];
  swapOffersCancelled?: SwapCancelEvent[];
  // Multi-signer: Hashes that need entity-quorum signing
  hashesToSign?: Array<{ hash: string; type: HashType; context: string }>;
  /** Exact action bytes released only by a real signed proposal quorum. */
  approvedEntityTxs?: EntityTx[];
  settlementQueued?: boolean;
  jBatchQueued?: boolean;
  skippedError?: string;
}

export interface ApplyEntityTxOptions {
  /** Exact proposer-observed facts committed by the enclosing EntityFrame. */
  infraContext?: EntityInfraContext;
  /** Ephemeral index derived once from `infraContext`; never hashed or persisted. */
  preparedHtlcEntriesByBinding?: ReadonlyMap<string, PreparedHtlcEntry>;
  /** Fixed positional output slot owned by this Entity transaction. */
  bookIntentSlot?: BookIntentSlotWriter;
  accountConsensusContext?: AccountConsensusContext;
  mutableFrameState?: boolean;
  manualBroadcastInInput?: boolean;
  accountJClaimNodeStore?: AccountJClaimNodeStore;
  /** Reducer-local collector; interpreted only after the enclosing Entity frame commits. */
  storageChanges?: RuntimeOverlayRecord[];
  /** Account id and frame hash confirmed by the Account machine in this candidate. */
  acknowledgedBookFrames?: Map<string, string>;
  /** Notification collector bound to the same candidate frame. */
  candidateEffects?: EntityCandidateEffect[];
  /** Exact authority resolved from this frame's contiguous BoardActivated chain. */
  authorizedBoardHandoverConfig?: EntityState['config'];
  /** Active handover proposer state matched to authorizedBoardHandoverConfig. */
  authorizedBoardHandoverLeaderState?: NonNullable<EntityState['leaderState']>;
  /** True when executing inside a multi-leg atomic command or approved proposal batch. */
  atomicCommand?: boolean;
}

type EntityTxExecutionOptions = ApplyEntityTxOptions & {
  accountConsensusContext: AccountConsensusContext;
};

export type EntityTxReducerResult = Omit<ApplyEntityTxResult, 'storageChanges' | 'candidateEffects'> & {
  accountChanges?: string[];
  candidateEffects?: EntityCandidateEffect[];
};

type ReducibleEntityTx = Exclude<EntityTx, { type: 'entityCommand' | 'runtimeOutput' }>;

type EntityTxDispatcherFor<TType extends ReducibleEntityTx['type']> = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: Extract<ReducibleEntityTx, { type: TType }>,
  options: EntityTxExecutionOptions,
) => Promise<EntityTxReducerResult> | EntityTxReducerResult;

type EntityTxDispatcherMap = {
  readonly [TType in ReducibleEntityTx['type']]: EntityTxDispatcherFor<TType>;
};

const handleJEventEntityTx: EntityTxDispatcherFor<'j_event'> = async (env, entityState, entityTx, options) => {
  const candidateEffects: EntityCandidateEffect[] = [];
  let emitted = false;
  for (const block of entityTx.data.blocks ?? []) {
    for (const event of block.events ?? []) {
      candidateEffects.push({
        kind: 'runtimeEvent',
        eventName: 'JEventReceived',
        data: {
          ...(event.data ?? {}),
          entityId: entityState.entityId,
          eventType: event.type ?? 'unknown',
          blockNumber: block.blockNumber,
          txHash: event.transactionHash,
        },
      });
      emitted = true;
    }
  }
  if (!emitted) {
    candidateEffects.push({
      kind: 'runtimeEvent',
      eventName: 'JEventReceived',
      data: { entityId: entityState.entityId, eventType: 'liveness' },
    });
  }
  const { newState, accountTxs, outputs, dirtyAccounts, hashesToSign, storageChanges } = await applyJEvent(
    entityState,
    entityTx.data,
    env,
    options.accountConsensusContext,
    candidateEffects,
    options?.mutableFrameState,
    options?.bookIntentSlot,
    options?.authorizedBoardHandoverConfig,
    options?.authorizedBoardHandoverLeaderState,
  );
  return {
    newState,
    outputs: outputs || [],
    candidateEffects,
    accountTxs: accountTxs || [],
    accountChanges: dirtyAccounts,
    ...(hashesToSign && hashesToSign.length > 0 ? { hashesToSign } : {}),
    ...(storageChanges && storageChanges.length > 0 ? { storageChanges } : {}),
  };
};

const handleJAnchorEntityTx: EntityTxDispatcherFor<'j_anchor'> = (env, entityState, entityTx, options) => ({
  newState: applyJAnchor(entityState, entityTx.data, env, options?.mutableFrameState),
  outputs: [],
});

const accountHandlerResultToEntityTxResult = (
  result: Awaited<ReturnType<typeof applyAccountInputToEntity>>,
  counterpartyId: string,
): EntityTxReducerResult => ({
  newState: result.newState,
  outputs: result.outputs,
  accountTxs: result.accountTxs,
  // Rejected unknown-peer genesis never created an Account. Marking it dirty
  // made Hanko attachment look up a missing leaf and halt the next honest frame.
  accountChanges: result.newState.accounts.has(counterpartyId) ? [counterpartyId] : [],
  candidateEffects: result.candidateEffects,
  swapOffersCreated: result.swapOffersCreated,
  swapCancelRequests: result.swapCancelRequests,
  swapOffersCancelled: result.swapOffersCancelled,
  ...(result.forceAccountFlush === undefined
    ? {}
    : {
        accountInputWorks: [
          {
            accountId: counterpartyId,
            force: result.forceAccountFlush,
            ...(result.forcedAccountInput === undefined ? {} : { response: result.forcedAccountInput }),
          },
        ],
      }),
  ...(result.accountJClaimNodeChanges ? { accountJClaimNodeChanges: result.accountJClaimNodeChanges } : {}),
  ...(result.hashesToSign && result.hashesToSign.length > 0 && { hashesToSign: result.hashesToSign }),
});

const handleAccountInputEntityTx: EntityTxDispatcherFor<'accountInput'> = async (
  env,
  entityState,
  entityTx,
  options,
) => {
  const result = await applyAccountInputToEntity(
    entityState,
    entityTx.data,
    env,
    options.accountConsensusContext,
    options,
  );
  return accountHandlerResultToEntityTxResult(result, entityTx.data.fromEntityId);
};

const handleSettleApproveEntityTx: EntityTxDispatcherFor<'settle_approve'> = async (
  env,
  entityState,
  entityTx,
  options,
) => {
  const result = await handleSettleApprove(entityState, entityTx, env, options?.mutableFrameState);
  return {
    ...result,
    ...(result.hashesToSign && result.hashesToSign.length > 0 && { hashesToSign: result.hashesToSign }),
  };
};

const handleJBroadcastEntityTx: EntityTxDispatcherFor<'j_broadcast'> = async (
  env,
  entityState,
  entityTx,
  options,
) => {
  const batch = entityState.jBatchState?.batch;
  entityTxLog.debug(
    'j_broadcast.apply',
    batch
      ? {
          entity: entityState.entityId.slice(-4),
          r2r: batch.reserveToReserve.length,
          r2c: batch.reserveToCollateral.length,
          c2r: batch.collateralToReserve.length,
          settlements: batch.settlements.length,
          starts: batch.disputeStarts.length,
          finals: batch.disputeFinalizations.length,
        }
      : { entity: entityState.entityId.slice(-4), batch: 'missing' },
  );
  return handleJBroadcast(entityState, entityTx, env, options?.mutableFrameState, options?.bookIntentSlot);
};

// Exhaustive mapped dispatch table: adding an EntityTx variant requires one
// typed row here while domain logic stays inside core/entity/tx/handlers.
const entityTxDispatchers: EntityTxDispatcherMap = {
  scheduledWake: (env, state, tx, options) =>
    handleScheduledWakeEntityTx(env, state, tx, options?.manualBroadcastInInput === true, options?.bookIntentSlot),
  proposeAccountsNow: (_env, state, tx) => handleProposeAccountsNowEntityTx(state, tx),
  chat: (_env, state, tx, options) => handleChatEntityTx(state, tx, options?.mutableFrameState),
  chatMessage: (_env, state, tx, options) => handleChatMessageEntityTx(state, tx, options?.mutableFrameState),
  propose: (env, state, tx, options) => handleProposeEntityTx(env, state, tx, options?.mutableFrameState),
  vote: (env, state, tx, options) => handleVoteEntityTx(env, state, tx, options?.mutableFrameState),
  'profile-update': (env, state, tx, options) => handleProfileUpdateEntityTx(env, state, tx, options?.mutableFrameState),
  initOrderbookExt: (_env, state, tx, options) => handleInitOrderbookExtEntityTx(state, tx, options?.mutableFrameState),
  j_event: handleJEventEntityTx,
  j_anchor: handleJAnchorEntityTx,
  boardHandover: (env, state, tx, options) =>
    handleBoardHandoverEntityTx(state, tx, env, options?.mutableFrameState, options.authorizedBoardHandoverConfig),
  accountInput: handleAccountInputEntityTx,
  openAccount: (_env, state, tx, options) =>
    handleOpenAccountEntityTx(
      state,
      tx,
      options.accountConsensusContext,
      options?.candidateEffects ?? [],
      options?.mutableFrameState,
    ),
  htlcPayment: (env, state, tx, options) =>
    handleHtlcPayment(
      state,
      tx,
      env,
      options?.candidateEffects ?? [],
      options?.mutableFrameState,
      options?.infraContext,
      options?.bookIntentSlot,
    ),
  resolveHtlcLock: (_env, state, tx, options) =>
    handleResolveHtlcLockEntityTx(state, tx, options?.mutableFrameState, options?.bookIntentSlot),
  processHtlcTimeouts: (_env, state, tx, options) =>
    handleProcessHtlcTimeoutsEntityTx(state, tx, options?.mutableFrameState, options?.bookIntentSlot),
  directPayment: (env, state, tx, options) =>
    handleDirectPaymentEntityTx(
      env,
      state,
      tx,
      options?.candidateEffects ?? [],
      options?.mutableFrameState,
      options?.bookIntentSlot,
      options?.atomicCommand === true,
    ),
  r2c: (env, state, tx, options) => handleR2C(env, state, tx, options?.mutableFrameState),
  e2r: (_env, state, tx, options) => handleE2R(state, tx, options?.mutableFrameState),
  r2r: (env, state, tx, options) => handleR2R(state, tx, options?.mutableFrameState, env),
  j_broadcast: handleJBroadcastEntityTx,
  entityRegistryTransfer: (env, state, tx, options) =>
    handleEntityRegistryTransfer(state, tx, env, options?.mutableFrameState),
  entityRegistryReleaseControlShares: (env, state, tx, options) =>
    handleEntityRegistryReleaseControlShares(state, tx, env, options?.mutableFrameState),
  entityRegistryCancelAction: (env, state, tx, options) =>
    handleEntityRegistryCancelAction(state, tx, env, options?.mutableFrameState),
  entityRegistryProposeControlBoard: (env, state, tx, options) =>
    handleEntityRegistryProposeControlBoard(state, tx, env, options?.mutableFrameState),
  entityRegistryActivateBoard: (env, state, tx, options) =>
    handleEntityRegistryActivateBoard(state, tx, env, options.mutableFrameState),
  j_rebroadcast: (env, state, tx, options) => handleJRebroadcast(state, tx, env, options?.mutableFrameState),
  j_abort_sent_batch: (env, state, tx, options) => handleJAbortSentBatch(state, tx, env, options?.mutableFrameState),
  j_clear_batch: (env, state, tx, options) => handleJClearBatch(state, tx, env, options?.mutableFrameState),
  mintReserves: (env, state, tx, options) => handleMintReserves(state, tx, env, options?.mutableFrameState),
  settle_propose: (env, state, tx, options) => handleSettlePropose(state, tx, env, options?.mutableFrameState),
  settle_update: (env, state, tx, options) => handleSettleUpdate(state, tx, env, options?.mutableFrameState),
  settle_approve: handleSettleApproveEntityTx,
  settle_execute: (env, state, tx, options) => handleSettleExecute(state, tx, env, options?.mutableFrameState),
  settle_reject: (env, state, tx, options) => handleSettleReject(state, tx, env, options?.mutableFrameState),
  extendCredit: (_env, state, tx, options) => handleExtendCreditEntityTx(state, tx, options?.mutableFrameState),
  requestCredit: (_env, state, tx, options) => handleRequestCreditEntityTx(state, tx, options?.mutableFrameState),
  lendingOffer: (_env, state, tx, options) => handleLendingOfferEntityTx(state, tx, options?.mutableFrameState),
  lendingSetTerms: (_env, state, tx, options) => handleLendingPolicy(state, tx, options?.mutableFrameState),
  lendingApprove: (_env, state, tx, options) => handleLendingPolicy(state, tx, options?.mutableFrameState),
  lendingBorrow: (_env, state, tx, options) => handleLendingBorrowEntityTx(state, tx, options?.mutableFrameState),
  lendingRepay: (_env, state, tx, options) => handleLendingRepayEntityTx(state, tx, options?.mutableFrameState),
  lendingClosePosition: (_env, state, tx, options) =>
    handleLendingClosePositionEntityTx(state, tx, options?.mutableFrameState),
  setAccountCreditPolicy: (_env, state, tx, options) =>
    handleSetAccountCreditPolicyEntityTx(state, tx, options?.mutableFrameState),
  setHubConfig: (env, state, tx, options) => handleSetHubConfigEntityTx(env, state, tx, options?.mutableFrameState),
  setRebalancePolicy: (env, state, tx, options) =>
    handleSetRebalancePolicyEntityTx(env, state, tx, options?.mutableFrameState),
  requestCollateral: (_env, state, tx, options) =>
    handleRequestCollateralEntityTx(state, tx, options?.mutableFrameState),
  crossPullClose: (env, state, tx, options) => handleCrossPullCloseEntityTx(env, state, tx, options),
  prepareCrossJurisdictionSwap: (env, state, tx, options) =>
    handlePrepareCrossJurisdictionSwapEntityTx(env, state, tx, options),
  materializeCrossJurisdictionSwap: (env, state, tx, options) =>
    handleMaterializeCrossJurisdictionSwapEntityTx(env, state, tx, options),
  registerCrossJurisdictionSwap: (env, state, tx, options) =>
    handleRegisterCrossJurisdictionSwapEntityTx(env, state, tx, options),
  crossJurisdictionFillNotice: (env, state, tx, options) =>
    handleCrossJurisdictionFillNoticeEntityTx(env, state, tx, options?.storageChanges, options?.mutableFrameState),
  materializeCrossJurisdictionClear: (env, state, tx, options) =>
    handleMaterializeCrossJurisdictionClearEntityTx(env, state, tx, options?.mutableFrameState),
  requestCrossJurisdictionClear: (env, state, tx, options) =>
    handleRequestCrossJurisdictionClearEntityTx(env, state, tx, options?.storageChanges, options?.mutableFrameState),
  crossJurisdictionSalvage: (_env, state, tx, options) =>
    handleCrossJurisdictionSalvageEntityTx(state, tx, options?.mutableFrameState),
  crossJurisdictionForceSiblingDispute: (env, state, tx, options) =>
    handleCrossJurisdictionForceSiblingDisputeEntityTx(
      env,
      state,
      tx,
      options?.storageChanges,
      options?.mutableFrameState,
    ),
  orderbookSweepCrossJurisdiction: (env, state, tx, options) =>
    handleOrderbookSweepCrossJurisdictionEntityTx(env, state, tx, options?.storageChanges, options?.mutableFrameState),
  admitCrossJurisdictionBookOrder: (env, state, tx, options) =>
    handleAdmitCrossJurisdictionBookOrderEntityTx(env, state, tx, options),
  removeCrossJurisdictionBookOrder: (env, state, tx, options) =>
    handleRemoveCrossJurisdictionBookOrderEntityTx(env, state, tx, options),
  crossJurisdictionBookOrderRemoved: (env, state, tx, options) =>
    handleCrossJurisdictionBookOrderRemovedEntityTx(env, state, tx, options),
  placeSwapOffer: (_env, state, tx, options) => handlePlaceSwapOfferRequest(state, tx, options),
  proposeCancelSwap: (_env, state, tx, options) => handleCancelSwapRequest(state, tx, options),
  r2e: (env, state, tx, options) => handleR2E(state, tx, options?.mutableFrameState, env),
  prepareDispute: (env, state, tx, options) =>
    handlePrepareDispute(state, tx, env, options?.storageChanges, options?.mutableFrameState),
  disputeStart: (env, state, tx, options) =>
    handleDisputeStart(state, tx, env, options?.storageChanges, options?.mutableFrameState),
  disputeFinalize: (env, state, tx, options) => handleDisputeFinalize(state, tx, env, options?.mutableFrameState),
};

const dispatchReducibleEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: ReducibleEntityTx,
  options: EntityTxExecutionOptions,
): Promise<EntityTxReducerResult> | EntityTxReducerResult => {
  const dispatcher = entityTxDispatchers[entityTx.type] as (
    env: EntityRuntimeContext,
    entityState: EntityState,
    entityTx: ReducibleEntityTx,
    options: EntityTxExecutionOptions,
  ) => Promise<EntityTxReducerResult> | EntityTxReducerResult;
  return dispatcher(env, entityState, entityTx, options);
};

export const applyEntityTx = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTx,
  options?: ApplyEntityTxOptions,
): Promise<ApplyEntityTxResult> => {
  if (!entityTx) {
    throw new TypeError('ENTITY_TX_UNDEFINED');
  }
  if (entityTx.type === 'entityCommand' || entityTx.type === 'runtimeOutput') {
    throw new TypeError(`ENTITY_TX_WRAPPER_REACHED_REDUCER:${entityTx.type}`);
  }

  try {
    const reducerStorageChanges: RuntimeOverlayRecord[] = [];
    const reducerCandidateEffects: EntityCandidateEffect[] = [];
    const { accountChanges = [], ...result } = await dispatchReducibleEntityTx(env, entityState, entityTx, {
      ...options,
      accountConsensusContext:
        options?.accountConsensusContext ?? createAccountConsensusContext(env, undefined, entityState),
      storageChanges: reducerStorageChanges,
      candidateEffects: reducerCandidateEffects,
    });
    const entityId = result.newState.entityId.toLowerCase();
    return {
      ...result,
      candidateEffects: [...reducerCandidateEffects, ...(result.candidateEffects ?? [])],
      storageChanges: [
        { family: 'entity', entityId },
        ...Array.from(new Set(accountChanges.map(accountId => accountId.toLowerCase())))
          .sort()
          .map(counterpartyId => ({ family: 'account' as const, entityId, counterpartyId })),
        ...reducerStorageChanges,
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!(error instanceof FailureDispositionError) || error.disposition !== 'reject') {
      entityTxLog.error('failed_invariant', { type: String(entityTx.type), error: message });
      throw error;
    }
    // warn, not debug: a silently skipped tx is indistinguishable from a lost
    // one from every caller's perspective (ingress receipts still report
    // "observed"), and that blindness has already cost timeout-only failures.
    entityTxLog.warn('skipped_error', { type: String(entityTx.type), error: message });
    return {
      newState: entityState,
      outputs: [],
      storageChanges: [],
      candidateEffects: [],
      jOutputs: [],
      skippedError: message,
    };
  }
};
