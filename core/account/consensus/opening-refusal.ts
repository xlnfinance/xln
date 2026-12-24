import type { AccountTx } from '../../types/account';
import type { CrossJurisdictionOpeningRefusal, CrossJurisdictionPullBinding } from '../../types/cross-jurisdiction';
import { isCrossJOpeningAccountTx } from './dispute/deadline-policy';
import type { AccountEndedOpening } from './types';

/** No room for the lock: the payer of Source lacks the money, or the limit for the Hub's debt on Target is full. */
export const openingWithoutRoom = (leg: CrossJurisdictionPullBinding['leg']): CrossJurisdictionOpeningRefusal =>
  leg === 'source' ? 'no-money' : 'above-limit';

/** The orders that these transactions would have opened. */
export const endedOpenings = (
  txs: readonly AccountTx[],
  reason: CrossJurisdictionOpeningRefusal,
): AccountEndedOpening[] =>
  txs.filter(isCrossJOpeningAccountTx).map(tx => ({ orderId: tx.data.route.orderId, reason }));
