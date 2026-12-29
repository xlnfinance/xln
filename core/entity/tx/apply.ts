import type { AccountInput, RuntimeOverlayRecord } from '../../types/account';
import type { EntityState, EntityOutput, HashType, EntityCandidateEffect, Proposal } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type { JInput } from '../../jurisdiction/machine/input';
import type { EntityTx } from '../../types/entity-tx';
import type { AccountConsensusContext } from '../../account/consensus/context';
import type { EntityInfraContext } from '../../types/entity/infra-context';
import type { PreparedHtlcEntry } from '../../types/entity/htlc-infra-context';
import type { BookIntentSlotWriter } from '../books/book-intents';
import type { EntityAccountInputWork } from '../consensus/account/canonical-worklist';
import { prepareEntityTxState } from '../state-clone';
import { createAccountConsensusContext } from '../account/account-consensus-context';
import {
  handleAccountInputEntityTx,
  type AccountTxTarget,
  type SwapOfferEvent,
  type SwapCancelEvent,
  type SwapCancelRequestEvent,
} from './handlers/account';
import { handleJEventEntityTx } from './j-events';
import { applyJAnchor } from './j-anchor/j-anchor-finality';
import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { createStructuredLogger } from '../../support/logger';
import { handleR2E } from './handlers/j-batch/moves/r2e';
import { handleHtlcPayment } from './handlers/htlc/payment';
import { handleR2C } from './handlers/j-batch/moves/r2c';
import { handleE2R } from './handlers/j-batch/moves/e2r';
import { handleR2R } from './handlers/j-batch/moves/r2r';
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
  handleSetObserversEntityTx,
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
import { handleCrossJurisdictionForceSiblingDisputeEntityTx } from './handlers/cross-j/force-sibling-dispute';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from './handlers/cross-j/sweep';
import {
  handleAdmitCrossJurisdictionBookOrderEntityTx,
  handleRemoveCrossJurisdictionBookOrderEntityTx,
} from './handlers/cross-j/book-order';
import { handleScheduledWakeEntityTx } from './handlers/system/scheduled-wake';
import { handleProposeAccountsNowEntityTx } from './handlers/account/propose-accounts-now';
import {
  handleEntityRegistryCancelAction,
  handleEntityRegistryTransfer,
} from './handlers/entity-registry-action';
import {
  handleEntityRegistryActivateBoard,
  handleEntityRegistryProposeControlBoard,
} from './handlers/control-board-proposal';
import type { ActivatedBoard } from '../consensus/authority/board-activation';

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
  swapOffersCreated?: SwapOfferEvent[];
  swapCancelRequests?: SwapCancelRequestEvent[];
  swapOffersCancelled?: SwapCancelEvent[];
  // Multi-signer: Hashes that need entity-quorum signing
  hashesToSign?: Array<{ hash: string; type: HashType; context: string }>;
  /** Exact action bytes released only by a real signed proposal quorum. */
  approvedEntityTxs?: EntityTx[];
  /** The draft whose last vote released `approvedEntityTxs`. It stays, closed, when they are refused. */
  approvedDraft?: Proposal;
  settlementQueued?: boolean;
  skippedError?: string;
}

export interface ApplyEntityTxOptions {
  /** Exact proposer-observed facts committed by the enclosing EntityFrame. */
  infraContext?: EntityInfraContext;
  /** Ephemeral index derived once from `infraContext`; never hashed or persisted. */
  preparedHtlcEntriesByBinding?: ReadonlyMap<string, PreparedHtlcEntry>;
  /** Unmodified pre-frame accounts map so duplicate-frame replay guards match across worker modes. */
  entityFrameStartAccounts?: EntityState['accounts'];
  /** The state from before this frame. */
  frameStart?: Pick<EntityState, 'crossJurisdictionAuthorizations'>;
  /** Fixed positional output slot owned by this Entity transaction. */
  bookIntentSlot: BookIntentSlotWriter;
  /** Savings deposits of this frame that the bank never countersigns, with the reason. */
  refusedFrames?: ReadonlyMap<AccountInput, string>;
  accountConsensusContext?: AccountConsensusContext;
  mutableFrameState?: boolean;
  manualBroadcastInInput?: boolean;
  /** Reducer-local collector; interpreted only after the enclosing Entity frame commits. */
  storageChanges?: RuntimeOverlayRecord[];
  /** Account id and frame hash confirmed by the Account machine in this candidate. */
  acknowledgedBookFrames?: Map<string, string>;
  /** Notification collector bound to the same candidate frame. */
  candidateEffects?: EntityCandidateEffect[];
  /** The board which this frame's own BoardActivated chain puts in charge. */
  activatedBoard?: ActivatedBoard;
  /** True when executing inside a multi-leg atomic command or approved proposal batch. */
  atomicCommand?: boolean;
  /** True only in a frame that is executing the contents of a verified runtimeOutput. */
  authorizedRuntimeOutput?: boolean;
}

/** Both callers in `consensus/frame/application.ts` open the slot, so every handler has one. */
export type EntityTxExecutionOptions = ApplyEntityTxOptions &
  Required<Pick<ApplyEntityTxOptions, 'accountConsensusContext' | 'storageChanges' | 'candidateEffects'>>;

export type EntityTxReducerResult = Omit<ApplyEntityTxResult, 'storageChanges' | 'candidateEffects'> & {
  accountChanges?: string[];
  candidateEffects?: EntityCandidateEffect[];
};

export type EntityTxOf<T extends EntityTx['type']> = Extract<EntityTx, { type: T }>;

type ReducibleEntityTxType = Exclude<EntityTx['type'], 'entityCommand' | 'runtimeOutput'>;

/** Changes the given draft in place and returns it. A refusal throws, and the caller drops the draft. */
export type EntityTxHandler<T extends ReducibleEntityTxType> = (
  newState: EntityState,
  entityTx: EntityTxOf<T>,
  env: EntityRuntimeContext,
  options: EntityTxExecutionOptions,
) => Promise<EntityTxReducerResult> | EntityTxReducerResult;

const handleJAnchorEntityTx: EntityTxHandler<'j_anchor'> = (newState, { data }, env) => ({
  newState: applyJAnchor(newState, data, env),
  outputs: [],
});

// Exhaustive mapped dispatch table: adding an EntityTx variant requires one
// typed row here while domain logic stays inside core/entity/tx/handlers.
const entityTxHandlers: { readonly [T in ReducibleEntityTxType]: EntityTxHandler<T> } = {
  scheduledWake: handleScheduledWakeEntityTx,
  proposeAccountsNow: handleProposeAccountsNowEntityTx,
  chat: handleChatEntityTx,
  chatMessage: handleChatMessageEntityTx,
  propose: handleProposeEntityTx,
  vote: handleVoteEntityTx,
  'profile-update': handleProfileUpdateEntityTx,
  initOrderbookExt: handleInitOrderbookExtEntityTx,
  setObservers: handleSetObserversEntityTx,
  j_event: handleJEventEntityTx,
  j_anchor: handleJAnchorEntityTx,
  accountInput: handleAccountInputEntityTx,
  openAccount: handleOpenAccountEntityTx,
  htlcPayment: handleHtlcPayment,
  resolveHtlcLock: handleResolveHtlcLockEntityTx,
  processHtlcTimeouts: handleProcessHtlcTimeoutsEntityTx,
  directPayment: handleDirectPaymentEntityTx,
  r2c: handleR2C,
  e2r: handleE2R,
  r2r: handleR2R,
  r2e: handleR2E,
  j_broadcast: handleJBroadcast,
  entityRegistryTransfer: handleEntityRegistryTransfer,
  entityRegistryReleaseControlShares: handleEntityRegistryTransfer,
  entityRegistryCancelAction: handleEntityRegistryCancelAction,
  entityRegistryProposeControlBoard: handleEntityRegistryProposeControlBoard,
  entityRegistryActivateBoard: handleEntityRegistryActivateBoard,
  j_rebroadcast: handleJRebroadcast,
  j_abort_sent_batch: handleJAbortSentBatch,
  j_clear_batch: handleJClearBatch,
  mintReserves: handleMintReserves,
  settle_propose: handleSettlePropose,
  settle_update: handleSettleUpdate,
  settle_approve: handleSettleApprove,
  settle_execute: handleSettleExecute,
  settle_reject: handleSettleReject,
  extendCredit: handleExtendCreditEntityTx,
  requestCredit: handleRequestCreditEntityTx,
  lendingOffer: handleLendingOfferEntityTx,
  lendingSetTerms: handleLendingPolicy,
  lendingApprove: handleLendingPolicy,
  lendingRefuse: handleLendingPolicy,
  lendingBorrow: handleLendingBorrowEntityTx,
  lendingRepay: handleLendingRepayEntityTx,
  lendingClosePosition: handleLendingClosePositionEntityTx,
  setAccountCreditPolicy: handleSetAccountCreditPolicyEntityTx,
  setHubConfig: handleSetHubConfigEntityTx,
  setRebalancePolicy: handleSetRebalancePolicyEntityTx,
  requestCollateral: handleRequestCollateralEntityTx,
  crossPullClose: handleCrossPullCloseEntityTx,
  prepareCrossJurisdictionSwap: handlePrepareCrossJurisdictionSwapEntityTx,
  materializeCrossJurisdictionSwap: handleMaterializeCrossJurisdictionSwapEntityTx,
  registerCrossJurisdictionSwap: handleRegisterCrossJurisdictionSwapEntityTx,
  crossJurisdictionFillNotice: handleCrossJurisdictionFillNoticeEntityTx,
  materializeCrossJurisdictionClear: handleMaterializeCrossJurisdictionClearEntityTx,
  requestCrossJurisdictionClear: handleRequestCrossJurisdictionClearEntityTx,
  crossJurisdictionForceSiblingDispute: handleCrossJurisdictionForceSiblingDisputeEntityTx,
  orderbookSweepCrossJurisdiction: handleOrderbookSweepCrossJurisdictionEntityTx,
  admitCrossJurisdictionBookOrder: handleAdmitCrossJurisdictionBookOrderEntityTx,
  removeCrossJurisdictionBookOrder: handleRemoveCrossJurisdictionBookOrderEntityTx,
  placeSwapOffer: handlePlaceSwapOfferRequest,
  proposeCancelSwap: handleCancelSwapRequest,
  prepareDispute: handlePrepareDispute,
  disputeStart: handleDisputeStart,
  disputeFinalize: handleDisputeFinalize,
};

export const applyEntityTx = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTx,
  options: ApplyEntityTxOptions,
): Promise<ApplyEntityTxResult> => {
  if (!entityTx) throw new TypeError('ENTITY_TX_UNDEFINED');
  if (entityTx.type === 'entityCommand' || entityTx.type === 'runtimeOutput') {
    throw new TypeError(`ENTITY_TX_WRAPPER_REACHED_REDUCER:${entityTx.type}`);
  }

  try {
    const reducerStorageChanges: RuntimeOverlayRecord[] = [];
    const reducerCandidateEffects: EntityCandidateEffect[] = [];
    const {
      mutableFrameState,
      accountConsensusContext = createAccountConsensusContext(env, entityState),
      ...execution
    } = { ...options };
    const draft = prepareEntityTxState(entityState, mutableFrameState);
    const handle = entityTxHandlers[entityTx.type] as EntityTxHandler<ReducibleEntityTxType>;
    const { accountChanges = [], ...result } = await handle(draft, entityTx, env, {
      ...execution,
      accountConsensusContext,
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
