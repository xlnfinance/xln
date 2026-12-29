import { haltRuntimeFailure, rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../../types/entity-tx';
import type { EntityInput, EntityOutput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import {
  applyCrossJurisdictionFillProgress,
  getCrossJurisdictionExecutedAmounts,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../../extensions/cross-j/index';
import {
  buildCrossJurisdictionFillProgressData,
  type CrossJurisdictionFillProgressData,
} from '../../../../extensions/cross-j/fill-notice';
import type { CrossJurisdictionFillInstruction } from '../../../../extensions/cross-j/orderbook';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { addMessage } from '../../../frame-events';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import { buildCrossJurisdictionFillNoticeOutput } from '../../j-events-htlc/cross-j-outputs';
import type { ApplyEntityTxOptions } from '../../apply';
import { draftPreparedDisputeStartIfReady } from '../dispute';
import type { DisputeStartResult } from '../dispute/start';
import { materializePendingBookOrderRemainder, updateBookOrderRemovalsAndReductions } from './book-order';

type CrossJurisdictionFillNoticeTx = Extract<EntityTx, { type: 'crossJurisdictionFillNotice' }>;

/**
 * Record one step of an order in this Hub's route. Returns the route, or undefined when the step changes nothing.
 * `refuse` names the fault: a delivered notice is refused alone, our own book halts.
 */
export const recordCrossJurisdictionProgress = (
  state: EntityState,
  fill: CrossJurisdictionFillProgressData,
  refuse: typeof rejectFailure | typeof haltRuntimeFailure,
): CrossJurisdictionSwapRoute | undefined => {
  const routes = state.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, fill.orderId);
  if (!route) throw refuse('CROSS_J_FILL_ROUTE_MISSING', `CROSS_J_FILL_ROUTE_MISSING:${fill.orderId}`);
  if (isCrossJurisdictionTerminalStatus(route.status)) return undefined;
  const currentSeq = route.fillSeq ?? 0;
  const executed = getCrossJurisdictionExecutedAmounts(route);
  // One step has one pair of amounts, whether the order is open or already closing.
  if (
    fill.fillSeq === currentSeq &&
    (executed.source !== fill.cumulativeExecutionSourceAmount || executed.target !== fill.cumulativeExecutionTargetAmount)
  ) {
    throw refuse('CROSS_J_EXECUTION_NOTICE_CONFLICT', `CROSS_J_EXECUTION_NOTICE_CONFLICT:${fill.orderId}:${fill.fillSeq}`);
  }
  // Once the clear is requested the ladder reveal is the only remaining authority: a late fill must never re-open the
  // order or raise its ratio.
  if (route.status === 'clear_requested' || route.status === 'clearing') return undefined;
  if (route.status !== 'resting' && route.status !== 'partially_filled') {
    throw refuse('CROSS_J_FILL_ROUTE_NOT_OPEN', `CROSS_J_FILL_ROUTE_NOT_OPEN:${fill.orderId}:${route.status}`);
  }
  if (fill.fillSeq < currentSeq || (fill.fillSeq === currentSeq && !fill.cancelRemainder)) return undefined;
  if (fill.fillSeq > currentSeq) {
    const next = applyCrossJurisdictionFillProgress(route, fill, state.timestamp);
    if (!next) {
      throw refuse('CROSS_J_FILL_PROGRESS_INVALID', `CROSS_J_FILL_PROGRESS_INVALID:${fill.orderId}:` +
        `${fill.cumulativeExecutionSourceAmount}:${fill.cumulativeExecutionTargetAmount}`);
    }
    Object.assign(route, next);
  }
  if (fill.cancelRemainder) transitionCrossJurisdictionRouteStatus(route, 'clear_requested', state.timestamp);
  return route;
};

/** Only the source Hub holds the ladder seed, so it asks its own proposer to close an order that traded for the last time. */
const requestClearWhenOver = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  cancelRemainder: boolean,
  outputs: EntityOutput[],
): void => {
  if (route.status !== 'clear_requested') return;
  const signerId = normalizeEntityRef(state.config.validators[0] || '');
  if (!signerId) throw haltRuntimeFailure("CROSS_J_SELF_SIGNER_MISSING", `CROSS_J_SELF_SIGNER_MISSING:${route.orderId}:${state.entityId}`);
  outputs.push({
    entityId: state.entityId,
    signerId,
    entityTxs: [{ type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder } }],
  });
};

/** Emit fill notice or clear request in exact positional order for one applied route step. */
const emitCrossJurisdictionFillOutput = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  cancelRemainder: boolean,
  outputs: EntityOutput[],
): void => {
  if (normalizeEntityRef(route.source.counterpartyEntityId) === normalizeEntityRef(state.entityId)) {
    requestClearWhenOver(state, route, cancelRemainder, outputs);
  } else {
    outputs.push(buildCrossJurisdictionFillNoticeOutput(route, cancelRemainder));
  }
};

/**
 * A matched or cancelled order batch of this Hub's own book. Records all route progress first,
 * applies all book removals and reductions before materializing resting remainders (so full
 * orderbooks never throw capacity errors mid-pass), then emits outputs in original positional order.
 */
export const applyCrossJurisdictionOrderbookFills = (
  state: EntityState,
  instructions: readonly CrossJurisdictionFillInstruction[],
  outputs: EntityOutput[],
  storageChanges: RuntimeOverlayRecord[],
): void => {
  const appliedByOrder = new Map<string, { route: CrossJurisdictionSwapRoute; cancelRemainder: boolean }>();
  for (const instruction of instructions) {
    const route = recordCrossJurisdictionProgress(
      state, buildCrossJurisdictionFillProgressData(instruction), haltRuntimeFailure);
    if (!route) continue;
    const prev = appliedByOrder.get(route.orderId);
    if (prev) {
      prev.cancelRemainder = prev.cancelRemainder || instruction.cancelRemainder;
    } else {
      appliedByOrder.set(route.orderId, { route, cancelRemainder: instruction.cancelRemainder });
    }
  }
  const applied = [...appliedByOrder.values()];
  const toMaterialize: Array<{ route: CrossJurisdictionSwapRoute; cancelRemainder: boolean }> = [];
  for (const entry of applied) {
    if (updateBookOrderRemovalsAndReductions(state, entry.route, storageChanges)) {
      toMaterialize.push(entry);
    }
  }
  for (const entry of toMaterialize) {
    if (!materializePendingBookOrderRemainder(state, entry.route, storageChanges)) {
      entry.cancelRemainder = true;
    }
  }
  for (const { route, cancelRemainder } of applied) {
    emitCrossJurisdictionFillOutput(state, route, cancelRemainder, outputs);
  }
};

/** Single-fill convenience wrapper preserving positional behavior. */
export const applyCrossJurisdictionOrderbookFill = (
  state: EntityState,
  instruction: CrossJurisdictionFillInstruction,
  outputs: EntityOutput[],
  storageChanges: RuntimeOverlayRecord[],
): void => {
  applyCrossJurisdictionOrderbookFills(state, [instruction], outputs, storageChanges);
};

/**
 * Fill progress from the Hub whose book trades the order to the source Hub (sibling Entities of one Runtime). With
 * `cancelRemainder` it is also the answer to `removeCrossJurisdictionBookOrder`: the order left the book at these
 * amounts, so a dispute that waited for the last trade may start. Users learn the outcome from the pull close.
 */
export const handleCrossJurisdictionFillNoticeEntityTx = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionFillNoticeTx,
  options?: ApplyEntityTxOptions,
): Promise<DisputeStartResult> => {
  const { orderId, fillSeq, cancelRemainder = false } = entityTx.data;
  const newState = prepareEntityTxState(entityState, options?.mutableFrameState);
  const outputs: EntityInput[] = [];
  const route = recordCrossJurisdictionProgress(newState, entityTx.data, rejectFailure);
  if (route) requestClearWhenOver(newState, route, cancelRemainder, outputs);
  addMessage(newState, `🌉 Cross-j fill notice ${orderId} ${route ? 'applied' : 'duplicate'} seq ${fillSeq}`);

  const sourceUser = newState.crossJurisdictionSwaps?.get(orderId)?.source.entityId;
  const accountId = sourceUser ? findAccountKey(newState, sourceUser) : null;
  const visible = accountId ? newState.accounts.get(accountId) : undefined;
  if (
    !cancelRemainder || !accountId || visible?.status !== 'dispute_preparing'
    || !visible.disputePrepare?.pendingOrderbookRemovalIds?.includes(orderId)
  ) return { newState, outputs };
  const account = getEntityAccountForWrite(newState.accounts, accountId);
  if (!account) throw haltRuntimeFailure('CROSS_J_BOOK_REMOVAL_WRITE_ACCOUNT_MISSING', `CROSS_J_BOOK_REMOVAL_WRITE_ACCOUNT_MISSING:${accountId}`);
  applyEntityAccountEnvelopeUpdate(env, accountId, account, { type: 'confirmDisputeBookRemoval', orderId });
  addMessage(newState, `🌉 Cross-j dispute book removal confirmed ${orderId}`);
  const drafted = await draftPreparedDisputeStartIfReady(newState, accountId, env, options?.storageChanges, true);
  return { ...drafted, outputs: [...outputs, ...drafted.outputs] };
};
