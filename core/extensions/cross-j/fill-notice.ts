import type { EntityTx } from '../../types/entity-tx';
import type { CrossJurisdictionFillInstruction } from './orderbook';
import { getCrossJurisdictionExecutedAmounts } from './index';

export type CrossJurisdictionFillNoticeTx = Extract<EntityTx, { type: 'crossJurisdictionFillNotice' }>;
export type CrossJurisdictionFillProgressData = CrossJurisdictionFillNoticeTx['data'];

/** Hub-internal: the exact amounts the book traded. The receiver derives the ratio; only the reveal authorizes a close. */
export const buildCrossJurisdictionFillProgressData = (
  instruction: CrossJurisdictionFillInstruction,
): CrossJurisdictionFillProgressData => {
  const executed = getCrossJurisdictionExecutedAmounts(instruction.route);
  return {
    orderId: instruction.offerId,
    ...(instruction.route.routeHash ? { routeHash: instruction.route.routeHash } : {}),
    fillSeq: instruction.fillSeq,
    cumulativeExecutionSourceAmount: executed.source + instruction.executionSourceAmount,
    cumulativeExecutionTargetAmount: executed.target + instruction.executionTargetAmount,
    cancelRemainder: instruction.cancelRemainder,
  };
};

export const buildCrossJurisdictionFillNoticeTx = (
  instruction: CrossJurisdictionFillInstruction,
): CrossJurisdictionFillNoticeTx => ({
  type: 'crossJurisdictionFillNotice',
  data: buildCrossJurisdictionFillProgressData(instruction),
});
