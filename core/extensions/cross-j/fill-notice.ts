import type { EntityTx } from '../../types/entity-tx';
import type { CrossJurisdictionFillInstruction } from './orderbook';
import { getCrossJurisdictionCommittedFillAmounts } from './index';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

export type CrossJurisdictionFillNoticeTx = Extract<EntityTx, { type: 'crossJurisdictionFillNotice' }>;
export type CrossJurisdictionFillProgressData = CrossJurisdictionFillNoticeTx['data'];

/** Hub-internal ratio and exact book execution; only the reveal authorizes a close. */
export const buildCrossJurisdictionFillProgressData = (
  instruction: CrossJurisdictionFillInstruction,
): CrossJurisdictionFillProgressData => {
  const baseSource =
    instruction.route.executionSourceAmount ??
    getCrossJurisdictionCommittedFillAmounts(instruction.route).filledSourceAmount;
  const baseTarget =
    instruction.route.executionTargetAmount ??
    getCrossJurisdictionCommittedFillAmounts(instruction.route).filledTargetAmount;
  return {
    orderId: instruction.offerId,
    ...(instruction.route.routeHash ? { routeHash: instruction.route.routeHash } : {}),
    fillSeq: instruction.fillSeq,
    cumulativeFillRatio: instruction.fillRatio,
    cumulativeExecutionSourceAmount: baseSource + instruction.executionSourceAmount,
    cumulativeExecutionTargetAmount: baseTarget + instruction.executionTargetAmount,
    cancelRemainder: instruction.cancelRemainder,
  };
};

export const buildCrossJurisdictionFillNoticeTx = (
  instruction: CrossJurisdictionFillInstruction,
): CrossJurisdictionFillNoticeTx => ({
  type: 'crossJurisdictionFillNotice',
  data: buildCrossJurisdictionFillProgressData(instruction),
});

export const applyCrossJurisdictionExecutionProgress = (
  route: CrossJurisdictionSwapRoute,
  data: CrossJurisdictionFillProgressData,
  priorRoute: CrossJurisdictionSwapRoute = route,
): void => {
  const source = data.cumulativeExecutionSourceAmount;
  const target = data.cumulativeExecutionTargetAmount;
  const priorSource = priorRoute.executionSourceAmount ?? getCrossJurisdictionCommittedFillAmounts(priorRoute).filledSourceAmount;
  const priorTarget = priorRoute.executionTargetAmount ?? getCrossJurisdictionCommittedFillAmounts(priorRoute).filledTargetAmount;
  const unchanged = source === priorSource && target === priorTarget;
  const strictlyAdvanced = source > priorSource && target > priorTarget;
  const invalid = data.cancelRemainder ? !(unchanged || strictlyAdvanced) : !strictlyAdvanced;
  if (invalid || source > route.source.amount || target > route.target.amount) {
    throw new Error(`CROSS_J_EXECUTION_PROGRESS_INVALID:${route.orderId}`);
  }
  route.executionSourceAmount = source;
  route.executionTargetAmount = target;
};
