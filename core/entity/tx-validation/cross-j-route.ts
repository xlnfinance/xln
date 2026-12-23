/** Entity-transaction gate for the canonical cross-j route decoder. */

import { requireBoundaryRecord } from '../../protocol/boundary-validation';
import { assertCrossJurisdictionSwapRoute } from '../../extensions/cross-j/route-shape';

export const validateCrossJurisdictionRouteEntityTx = (
  type: string,
  data: unknown,
  code: string,
): void => {
  if (type !== 'registerCrossJurisdictionSwap' && type !== 'prepareCrossJurisdictionSwap') return;
  assertCrossJurisdictionSwapRoute(requireBoundaryRecord(data, code)['route'], `${code}_ROUTE`);
};
