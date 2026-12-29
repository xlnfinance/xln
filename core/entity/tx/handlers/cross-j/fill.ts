import { halt, refuse } from '../../processing/failures';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityOutput, EntityState } from '../../../types';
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
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import { buildCrossJurisdictionFillNoticeOutput } from '../../j-events-htlc/cross-j-outputs';
import type { EntityTxHandler } from '../../apply';
import { draftPreparedDisputeStartIfReady } from '../dispute';
import { updateBookOrderForProgress } from './book-order';

/**
 * Record one step of an order in this Hub's route. Returns the route, or undefined when the step changes nothing.
 * `fail` names the fault: a delivered notice is refused alone, our own book halts.
 */
export const recordCrossJurisdictionProgress = (
  state: EntityState,
  fill: CrossJurisdictionFillProgressData,
  fail: typeof halt,
): CrossJurisdictionSwapRoute | undefined => {
  const routes = state.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, fill.orderId);
  if (!route) throw fail('CROSS_J_FILL_ROUTE_MISSING', fill.orderId);
  if (isCrossJurisdictionTerminalStatus(route.status)) return undefined;
  const currentSeq = route.fillSeq ?? 0;
  const executed = getCrossJurisdictionExecutedAmounts(route);
  // One step has one pair of amounts, whether the order is open or already closing.
  if (
    fill.fillSeq === currentSeq &&
    (executed.source !== fill.cumulativeExecutionSourceAmount || executed.target !== fill.cumulativeExecutionTargetAmount)
  ) {
    throw fail('CROSS_J_EXECUTION_NOTICE_CONFLICT', fill.orderId, fill.fillSeq);
  }
  // Once the clear is requested the ladder reveal is the only remaining authority: a late fill must never re-open the
  // order or raise its ratio.
  if (route.status === 'clear_requested' || route.status === 'clearing') return undefined;
  if (route.status !== 'resting' && route.status !== 'partially_filled') {
    throw fail('CROSS_J_FILL_ROUTE_NOT_OPEN', fill.orderId, route.status);
  }
  if (fill.fillSeq < currentSeq || (fill.fillSeq === currentSeq && !fill.cancelRemainder)) return undefined;
  if (fill.fillSeq > currentSeq) {
    const next = applyCrossJurisdictionFillProgress(route, fill, state.timestamp);
    if (!next) {
      throw fail(
        'CROSS_J_FILL_PROGRESS_INVALID',
        fill.orderId, fill.cumulativeExecutionSourceAmount, fill.cumulativeExecutionTargetAmount,
      );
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
  if (!signerId) throw halt('CROSS_J_SELF_SIGNER_MISSING', route.orderId, state.entityId);
  outputs.push({
    entityId: state.entityId,
    signerId,
    entityTxs: [{ type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder } }],
  });
};

/** Capture each notice before the next step mutates its route. The book needs only the final row per order. */
export const applyCrossJurisdictionOrderbookFills = (
  state: EntityState,
  instructions: readonly CrossJurisdictionFillInstruction[],
  outputs: EntityOutput[],
  storageChanges: RuntimeOverlayRecord[],
): void => {
  if (instructions.length === 0) return;
  type Step = { route: CrossJurisdictionSwapRoute; cancelRemainder: boolean; notice: EntityOutput | undefined };
  const steps: Step[] = [];
  const last = new Map<string, Step>();
  for (const instruction of instructions) {
    const route = recordCrossJurisdictionProgress(state, buildCrossJurisdictionFillProgressData(instruction), halt);
    if (!route) continue;
    const { cancelRemainder } = instruction;
    const local = normalizeEntityRef(route.source.counterpartyEntityId) === normalizeEntityRef(state.entityId);
    const notice = local ? undefined : buildCrossJurisdictionFillNoticeOutput(route, cancelRemainder);
    const step = { route, cancelRemainder, notice };
    steps.push(step);
    last.set(route.orderId, step);
  }
  const finalRoutes = Array.from(last.values(), step => step.route);
  const cancelled = updateBookOrderForProgress(state, finalRoutes, storageChanges);
  // Keep every intermediate notice in order. Only the final step can lose its resting slot.
  for (const step of steps) {
    const { route, notice, cancelRemainder } = step;
    const final = last.get(route.orderId) === step;
    const lostSlot = final && cancelled.has(route.orderId);
    if (notice) outputs.push(lostSlot ? buildCrossJurisdictionFillNoticeOutput(route, true) : notice);
    else if (final) requestClearWhenOver(state, route, cancelRemainder || lostSlot, outputs);
  }
};

export const applyCrossJurisdictionOrderbookFill = (
  state: EntityState,
  instruction: CrossJurisdictionFillInstruction,
  outputs: EntityOutput[],
  storageChanges: RuntimeOverlayRecord[],
): void => applyCrossJurisdictionOrderbookFills(state, [instruction], outputs, storageChanges);

/**
 * Fill progress from the Hub whose book trades the order to the source Hub (sibling Entities of one Runtime). With
 * `cancelRemainder` it is also the answer to `removeCrossJurisdictionBookOrder`: the order left the book at these
 * amounts, so a dispute that waited for the last trade may start. Users learn the outcome from the pull close.
 */
export const handleCrossJurisdictionFillNoticeEntityTx: EntityTxHandler<'crossJurisdictionFillNotice'> = async (
  newState, { data }, env,
) => {
  const { orderId, fillSeq, cancelRemainder = false } = data;
  const outputs: EntityOutput[] = [];
  const route = recordCrossJurisdictionProgress(newState, data, refuse);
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
  if (!account) throw halt('CROSS_J_BOOK_REMOVAL_WRITE_ACCOUNT_MISSING', accountId);
  applyEntityAccountEnvelopeUpdate(env, accountId, account, { type: 'confirmDisputeBookRemoval', orderId });
  addMessage(newState, `🌉 Cross-j dispute book removal confirmed ${orderId}`);
  const drafted = await draftPreparedDisputeStartIfReady(newState, accountId, env);
  return { ...drafted, outputs: [...outputs, ...drafted.outputs] };
};
