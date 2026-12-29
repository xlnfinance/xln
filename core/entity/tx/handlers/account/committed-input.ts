import { asTokenId } from '../../../../protocol/units';
import type {
  AccountFrame,
  AccountOutput,
  AccountInput,
  AccountReplica,
  AccountSwapOfferSnapshot,
  AccountTx,
} from '../../../../types/account';
import type { EntityCandidateEffect, EntityOutput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { AccountCommittedFrame, AccountFailedHtlcLock, HandleAccountInputApplied } from '../../../../account/consensus/types';
import {
  accountInputProposal,
  accountInputReferenceHeight,
} from '../../../../account/consensus/flush';
import { cloneIsolatedAccountInput } from '../../../../protocol/state/account-input-clone';
import { emitScopedEvents } from '../../../../support/scoped-events';
import { addMessages } from '../../../frame-events';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { scheduleHook } from '../../../scheduler';
import { getRebalanceAccountIds } from '../../../consensus/account/work-index';
import { putEntityAccountCandidate } from '../../../state/persistent-account-map';
import type { EntityTxExecutionOptions } from '../../apply';
import { refusedAccountIntentEvents } from '../../processing/command-refusal';
import { buildHubRebalancePolicyTxs } from './lifecycle/admin';
import { entityTokenUsdAnchors, type EntityTokenUsdAnchors } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { htlcFailedEvent, programPaymentTermination } from '../../../../books/pay/lifecycle';
import { recordRefusedLendingRates } from '../../../../books/lend/renewals';
import { applyRejectedLendingDraws, failedProposalHtlcFollowup } from '../../../consensus/account/failed-proposal-followups';
import { findLiveSourcePull } from '../../../../extensions/cross-j/pull-binding';
import { applyCommittedCrossJurisdictionAccountTxFollowup } from '../account-cross-j-followups';
import { endCrossJurisdictionOpening } from '../cross-j/route-lifetime';
import { processCommittedSettlementTransitionFollowup } from '../payments/settle';
import { applyCommittedAccountFrameFollowups } from './committed-frame-followups';
import {
  applyCommittedHtlcLockFollowup,
  applyHtlcSecretFollowups,
  applyHtlcTimeoutFollowups,
  applyDirectPaymentForwardFollowups,
  readLocksClosedByFrame,
  type HtlcFollowupContext,
} from './committed-htlc-followups';
import type { AccountTxTarget } from './orderbook/queue';
import type {
  SwapCancelEvent,
  SwapCancelRequestEvent,
  SwapOfferEvent,
} from './orderbook/offers';

const accountHandlerLog = createStructuredLogger('account.handler');

type DirectPaymentForward = Extract<AccountOutput, { kind: 'directPaymentForward' }>;
type SameJurisdictionSwapOutput = Extract<
  AccountOutput,
  { kind: 'swapOfferUpsert' | 'swapOfferRemove' | 'swapCancelRequest' }
>;

export type CommittedAccountEffects = {
  outputs: EntityOutput[];
  /** Our refusal of the peer's frame. Never the forced response: our own next proposal would replace it. */
  refusal?: AccountInput;
  accountTxs: AccountTxTarget[];
  swapOffersCreated: SwapOfferEvent[];
  swapCancelRequests: SwapCancelRequestEvent[];
  swapOffersCancelled: SwapCancelEvent[];
  candidateEffects: EntityCandidateEffect[];
  hashesToSign: NonNullable<HandleAccountInputApplied['hashesToSign']>;
};

export type AccountInputFlushWork = Readonly<{
  force: boolean;
  /** Exact response emitted by the Account machine; never reconstructed by Entity. */
  response?: AccountInput;
}>;

/** One Account input on its way through the Entity: its phases change `state` and collect what follows in `effects`. */
export type AccountInputContext = {
  env: EntityRuntimeContext;
  state: EntityState;
  input: AccountInput;
  account: AccountReplica;
  counterpartyId: string;
  createdAccount: boolean;
  effects: CommittedAccountEffects;
  options: EntityTxExecutionOptions;
};

/** What a committed or withdrawn frame leaves for the parent Entity. */
export type CommittedAccountResult = Omit<HandleAccountInputApplied, 'ok'>;

const swapOfferEvent = (
  accountId: string,
  { leftEntity: fromEntity, rightEntity: toEntity, ...offer }: AccountSwapOfferSnapshot,
): SwapOfferEvent => ({ ...offer, accountId, fromEntity, toEntity });

export const hubRebalanceTaskAlreadyRanAtTimestamp = (
  state: Pick<EntityState, 'timestamp' | 'crontabState'>,
): boolean => {
  const task = state.crontabState?.tasks.get('hubRebalance');
  return task !== undefined && task.lastRun >= state.timestamp;
};

const scheduleCommittedAccountWork = (state: EntityState, counterpartyId: string): void => {
  if (!state.hubRebalanceConfig || !state.crontabState) return;
  // A committed Account frame is not itself rebalance work. Scheduling an
  // immediate hook for every payment/swap creates a second signed Entity frame
  // and WAL commit with no output. The Patricia Account work index is the
  // canonical readiness projection; only a leaf classified as runnable may
  // wake the global rebalance task.
  if (!getRebalanceAccountIds(state).has(counterpartyId)) return;
  // A wake runs before the remaining Entity transactions in its frame. Those
  // transactions can leave another runnable Account leaf behind, but rearming
  // the same-timestamp kick would create an unbounded one-wake/one-WAL-frame
  // loop. The task has already inspected this logical tick; its canonical
  // periodic deadline owns any remaining work.
  if (hubRebalanceTaskAlreadyRanAtTimestamp(state)) return;
  scheduleHook(state.crontabState, {
    id: 'hub-rebalance-kick',
    triggerAt: state.timestamp,
    type: 'hub_rebalance_kick',
    data: { reason: 'account_frame_committed', counterpartyId },
  });
};

/**
 * The Account reports one output for each swap transaction of this chain, in the order of the committed frames.
 * Any other sequence means that the two disagree about the order.
 */
const takeSwapOutput = (
  outputs: Iterator<SameJurisdictionSwapOutput, undefined>,
  offerId: string,
  allowedKinds: readonly SameJurisdictionSwapOutput['kind'][],
): SameJurisdictionSwapOutput => {
  const { value: output } = outputs.next();
  if (!output) throw new Error(`ACCOUNT_SWAP_OUTPUT_MISSING:${offerId}`);
  if (!allowedKinds.includes(output.kind)) {
    throw new Error(`ACCOUNT_SWAP_OUTPUT_KIND_MISMATCH:${offerId}:${output.kind}`);
  }
  const outputOfferId = output.kind === 'swapOfferUpsert' ? output.offer.offerId : output.offerId;
  if (outputOfferId !== offerId) throw new Error(`ACCOUNT_SWAP_OUTPUT_ID_MISMATCH:${offerId}:${outputOfferId}`);
  return output;
};

const recordCommittedSwap = (
  { counterpartyId: accountId, effects }: AccountInputContext,
  accountTx: AccountTx,
  outputs: Iterator<SameJurisdictionSwapOutput, undefined>,
  sameJurisdictionCancel: boolean | undefined,
): void => {
  if (accountTx.type !== 'swap_offer' && accountTx.type !== 'swap_resolve' && accountTx.type !== 'swap_cancel_request') return;
  const { offerId } = accountTx.data;
  if (accountTx.type === 'swap_cancel_request') {
    if (sameJurisdictionCancel === undefined) throw new Error(`ACCOUNT_SWAP_CANCEL_SCOPE_MISSING:${offerId}`);
    if (sameJurisdictionCancel) takeSwapOutput(outputs, offerId, ['swapCancelRequest']);
    effects.swapCancelRequests.push({ offerId, accountId });
    return;
  }
  const output = takeSwapOutput(outputs, offerId,
    accountTx.type === 'swap_offer' ? ['swapOfferUpsert'] : ['swapOfferUpsert', 'swapOfferRemove']);
  if (output.kind === 'swapOfferUpsert') effects.swapOffersCreated.push(swapOfferEvent(accountId, output.offer));
  else effects.swapOffersCancelled.push({ offerId, accountId });
};

const finalSwapCancelScope = (
  account: AccountReplica,
  offerId: string,
): boolean => {
  if (account.state.swapOffers.has(offerId)) return true;
  if (!findLiveSourcePull(account.state, offerId)) throw new Error(`ACCOUNT_SWAP_CANCEL_SCOPE_UNRESOLVED:${offerId}`);
  return false;
};

export const classifyCommittedSwapCancels = (
  account: AccountReplica,
  accountTxs: readonly AccountTx[],
): readonly (boolean | undefined)[] => {
  // `swap_cancel_request` deliberately carries only offerId. Never infer its
  // jurisdiction from whether a typed output happens to exist: a missing
  // same-j output would then silently enter the cross-j projection path. Walk
  // backward from committed state instead. A later resolver/ACK identifies an
  // offer removed after the request; otherwise the still-live committed offer
  // is the authority. If neither exists, the committed sequence is malformed.
  const sameJurisdictionByIndex: Array<boolean | undefined> = Array(accountTxs.length);
  const futureScopeByOffer = new Map<string, boolean>();
  for (let index = accountTxs.length - 1; index >= 0; index -= 1) {
    const tx = accountTxs[index];
    if (!tx) throw new Error(`ACCOUNT_COMMITTED_TX_INDEX_MISSING:${index}`);
    if (tx.type === 'swap_cancel_request') {
      sameJurisdictionByIndex[index] = futureScopeByOffer.get(tx.data.offerId) ??
        finalSwapCancelScope(account, tx.data.offerId);
    } else if (tx.type === 'swap_resolve') {
      futureScopeByOffer.set(tx.data.offerId, true);
    } else if (tx.type === 'cross_pull_close') {
      // A same-frame close retires the cross-j order after its cancel request.
      futureScopeByOffer.set(tx.data.crossJurisdiction.orderId, false);
    }
  }
  return sameJurisdictionByIndex;
};

/** Our locks that the frame ended without a payment, each with the reason that the peer wrote. */
const readOwnFailures = (
  { accountTxs }: Pick<AccountFrame, 'accountTxs'>,
  ownLocksEnded: AccountCommittedFrame['ownLocksEnded'],
): AccountFailedHtlcLock[] => ownLocksEnded.length === 0 ? [] : accountTxs.flatMap(tx =>
  tx.type === 'htlc_resolve' && tx.data.outcome === 'error' && ownLocksEnded.includes(tx.data.lockId.toLowerCase())
    ? [{ hashlock: tx.data.lockId, reason: tx.data.reason ?? 'unknown' }] : []);

const applyCommittedFrameTransactions = (
  context: AccountInputContext,
  committedFrames: readonly AccountCommittedFrame[],
  swapOutputs: readonly SameJurisdictionSwapOutput[],
  htlc: HtlcFollowupContext,
): void => {
  const { env, state, account, counterpartyId, effects, options } = context;
  const sameJurisdictionCancels = classifyCommittedSwapCancels(
    account, committedFrames.flatMap(({ frame }) => frame.accountTxs),
  );
  const outputs = swapOutputs.values();
  let index = 0;
  for (const { frame, proposerIsLeft, committedViaNewFrame, ownLocksEnded } of committedFrames) {
    if (!committedViaNewFrame && state.orderbookExt && account.state.swapOffers.size > 0) {
      options.acknowledgedBookFrames?.set(counterpartyId, frame.stateHash);
    }
    applyCommittedAccountFrameFollowups(
      state, counterpartyId, frame, proposerIsLeft, effects.accountTxs, env, effects.candidateEffects, options.bookIntentSlot,
      ownLocksEnded,
    );
    // Before the locks of this frame and of the next: a new payment must never meet the failure of an older one.
    applyHtlcTimeoutFollowups(htlc, readOwnFailures(frame, ownLocksEnded));
    const isClosedByFrame = readLocksClosedByFrame(frame);
    for (const [at, accountTx] of frame.accountTxs.entries()) {
      processCommittedSettlementTransitionFollowup(account, accountTx, frame, proposerIsLeft, counterpartyId, state, env);
      applyCommittedCrossJurisdictionAccountTxFollowup(state, counterpartyId, accountTx, frame.timestamp, effects);
      applyCommittedHtlcLockFollowup(htlc, accountTx, frame, proposerIsLeft, committedViaNewFrame, isClosedByFrame(at));
      recordCommittedSwap(context, accountTx, outputs, sameJurisdictionCancels[index]);
      index += 1;
    }
  }
  const unconsumed = [...outputs].length;
  if (unconsumed !== 0) throw new Error(`ACCOUNT_SWAP_OUTPUT_UNCONSUMED:${unconsumed}`);
};

export const buildInitialHubPolicyTargets = (
  counterpartyId: string,
  config: NonNullable<EntityState['hubRebalanceConfig']>,
  committedInboundGenesis: Pick<AccountFrame, 'accountTxs'>,
  anchorOf: EntityTokenUsdAnchors,
): AccountTxTarget[] => {
  // The opener picks genesis token ids (any u16). A hub has a default policy
  // only for anchored tokens; any other id gets none instead of
  // TOKEN_USD_RATE_UNAVAILABLE halting the hub after the frame committed.
  const tokenIds = new Set(committedInboundGenesis.accountTxs
    .filter(tx => tx.type === 'add_delta')
    .map(tx => asTokenId(tx.data.tokenId)));
  return buildHubRebalancePolicyTxs(config, [...tokenIds].sort((left, right) => left - right), anchorOf)
    .map(tx => ({ accountId: counterpartyId, tx }));
};

const applyRefusedAccountIntentFollowups = (
  { state, counterpartyId, effects, options }: AccountInputContext,
  result: CommittedAccountResult,
): void => {
  effects.candidateEffects.push(...refusedAccountIntentEvents(state.entityId, counterpartyId, result));
  recordRefusedLendingRates(state, result.refusedTransactions);
  for (const failure of result.failedHtlcLocks ?? []) {
    const followup = failedProposalHtlcFollowup(state, counterpartyId, failure, options.bookIntentSlot);
    if (followup.kind === 'absent') continue;
    if (followup.kind === 'inbound_settled') {
      programPaymentTermination(state, failure.hashlock, options.bookIntentSlot);
      continue;
    }
    if (followup.kind === 'secret_known') {
      const entry = options.bookIntentSlot.getPaybookEntryForWrite(state, failure.hashlock);
      if (entry) entry.outboundSettled = true;
      continue;
    }
    if (followup.kind === 'originated') {
      const entry = options.bookIntentSlot.getPaybookEntry(state, failure.hashlock);
      if (entry) effects.candidateEffects.push(htlcFailedEvent(state.entityId, entry, failure.reason));
      programPaymentTermination(state, failure.hashlock, options.bookIntentSlot);
      continue;
    }
    const resolveTx = followup.input.txs[0];
    if (resolveTx) effects.accountTxs.push({ accountId: followup.accountId, tx: resolveTx });
    programPaymentTermination(state, failure.hashlock, options.bookIntentSlot);
  }
  for (const { orderId, reason } of result.endedOpenings ?? []) {
    effects.outputs.push(...endCrossJurisdictionOpening(state, orderId, reason, counterpartyId, options.storageChanges));
  }
};

/** A withdrawal can release a suspended maker or taker without an ACK. Keep an actual ACK if one arrived. */
const resumeOrdersAfterWithdrawal = ({ account, counterpartyId, options, state }: AccountInputContext): void => {
  const frames = options.acknowledgedBookFrames;
  if (!frames || account.pendingFrame || !state.orderbookExt || !account.state.swapOffers.size) return;
  if (!frames.has(counterpartyId)) frames.set(counterpartyId, '');
};

export const applyCommittedAccountInput = (
  context: AccountInputContext,
  result: CommittedAccountResult,
): AccountInputFlushWork | undefined => {
  const { env, state, input, account, counterpartyId, createdAccount, effects, options } = context;
  const directPaymentForwards: DirectPaymentForward[] = [];
  const swapOutputs: SameJurisdictionSwapOutput[] = [];
  for (const output of result.candidateEffects ?? []) {
    if (output.kind === 'directPaymentForward') directPaymentForwards.push(output);
    else if (output.kind === 'runtimeEvent' || output.kind === 'debug') effects.candidateEffects.push(output);
    else swapOutputs.push(output);
  }
  addMessages(state, result.events);
  emitScopedEvents(
    env,
    'account',
    `E/A/${state.entityId.slice(-4)}:${counterpartyId.slice(-4)}/consensus`,
    result.events,
    {
      entityId: state.entityId,
      counterpartyId,
      frameHeight: accountInputReferenceHeight(input),
      hasNewFrame: Boolean(accountInputProposal(input)),
    },
    state.entityId,
  );
  effects.hashesToSign.push(...(result.hashesToSign ?? []));
  if ((result.committedFrames?.length ?? 0) > 0) {
    effects.candidateEffects.push({
      kind: 'accountFrameCommitted',
      entityId: account.proofHeader.fromEntity,
      counterpartyId: input.fromEntityId,
    });
  }

  const { committedFrames = [] } = result;
  const genesis = createdAccount
    ? committedFrames.find(({ frame, committedViaNewFrame }) => frame.height === 1 && committedViaNewFrame)?.frame
    : undefined;
  if (createdAccount) {
    if (!genesis) throw new Error(`ACCOUNT_GENESIS_COMMIT_REQUIRED:${counterpartyId}`);
    putEntityAccountCandidate(state.accounts, counterpartyId, account);
    accountHandlerLog.debug('machine.created', { counterparty: shortId(counterpartyId) });
  }

  // Release refused lending_disburse facility reserves before evaluating any
  // bundled transactions in the next committed frame of this same input.
  if (result.failedLendingDisbursements?.length) {
    applyRejectedLendingDraws(state, account, result.failedLendingDisbursements);
  }
  const { bookIntentSlot, infraContext, preparedHtlcEntriesByBinding } = options;
  const htlc: HtlcFollowupContext = {
    env,
    newState: state,
    input,
    accountTxs: effects.accountTxs,
    candidateEffects: effects.candidateEffects,
    bookIntentSlot,
    ...(infraContext ? { infraContext } : {}),
    ...(preparedHtlcEntriesByBinding ? { preparedHtlcEntriesByBinding } : {}),
    consumedPreparedHtlcBindings: new Set(),
  };
  applyCommittedFrameTransactions(context, committedFrames, swapOutputs, htlc);
  if (result.pendingFrameWithdrawn) resumeOrdersAfterWithdrawal(context);
  if (genesis && state.hubRebalanceConfig) {
    effects.accountTxs.push(...buildInitialHubPolicyTargets(
      counterpartyId, state.hubRebalanceConfig, genesis, entityTokenUsdAnchors(state.config.jurisdiction),
    ));
  }
  applyDirectPaymentForwardFollowups(htlc, directPaymentForwards);
  applyHtlcSecretFollowups(htlc, result.revealedSecrets ?? [],
    committedFrames.find(({ committedViaNewFrame }) => committedViaNewFrame)?.ownLocksEnded ?? []);
  applyRefusedAccountIntentFollowups(context, result);
  scheduleCommittedAccountWork(state, counterpartyId);

  if (result.response?.kind === 'dispute') {
    effects.refusal = result.response;
    // LEFT ignored our own frame while its frame was pending. It must see ours
    // again after the refusal, else neither side ever answers it. Without one
    // nothing is owed: a peer that proposes H+1 holds our ACK for H.
    return account.pendingAccountInput
      ? { force: true, response: cloneIsolatedAccountInput(account.pendingAccountInput) }
      : { force: false };
  }
  if (result.response) return { force: true, response: result.response };
  // Only the input that ends our pending frame (the pure ACK that commits it,
  // or the refusal that withdraws it) may clear a previous forced response in
  // this Entity batch. Exact repeated ACKs preserve it; otherwise a duplicate
  // frame can lose the required re-answer and deadlock the bilateral lane.
  const endedOurPending = result.pendingFrameWithdrawn
    || committedFrames.some(frame => !frame.committedViaNewFrame);
  return endedOurPending ? { force: false } : undefined;
};
