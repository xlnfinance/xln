import type { EntityTx } from '../../types/entity-tx';
import type { CrossJurisdictionFillInstruction } from './orderbook';
import { getCrossJurisdictionExecutedAmounts } from './index';

export type CrossJurisdictionFillProgressData = Extract<EntityTx, { type: 'crossJurisdictionFillNotice' }>['data'];

/** The exact amounts the book traded. Whoever records them derives the ratio; only the reveal authorizes a close. */
export const buildCrossJurisdictionFillProgressData = (
  instruction: CrossJurisdictionFillInstruction,
): CrossJurisdictionFillProgressData => {
  const executed = getCrossJurisdictionExecutedAmounts(instruction.route);
  return {
    orderId: instruction.offerId,
    fillSeq: instruction.fillSeq,
    cumulativeExecutionSourceAmount: executed.source + instruction.executionSourceAmount,
    cumulativeExecutionTargetAmount: executed.target + instruction.executionTargetAmount,
    cancelRemainder: instruction.cancelRemainder,
  };
};
