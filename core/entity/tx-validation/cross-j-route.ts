/** Entity-transaction gate for the canonical cross-j route decoder and the reasons of an unopened order. */

import { requireBoundaryRecord } from '../../protocol/boundary-validation';
import { assertCrossJurisdictionSwapRoute } from '../../extensions/cross-j/route-shape';
import { requireCrossJurisdictionOpeningRefusal } from '../../extensions/cross-j/status';

export const validateCrossJurisdictionRouteEntityTx = (
  type: string,
  data: unknown,
  code: string,
): void => {
  if (type === 'requestCrossJurisdictionClear') {
    const refusal = requireBoundaryRecord(data, code)['openingRefusal'];
    if (refusal !== undefined) requireCrossJurisdictionOpeningRefusal(refusal, `${code}_openingRefusal`);
    return;
  }
  if (type !== 'registerCrossJurisdictionSwap' && type !== 'prepareCrossJurisdictionSwap') return;
  assertCrossJurisdictionSwapRoute(requireBoundaryRecord(data, code)['route'], `${code}_ROUTE`);
};
