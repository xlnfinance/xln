import { expect, test } from 'bun:test';
import { withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { entity, jref, makeJurisdiction } from '../../helpers/cross-j';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

const ids = {
  'source-user': entity('11'),
  'source-hub': entity('22'),
  'target-hub': entity('33'),
  'target-user': entity('44'),
};
const intent: CrossJurisdictionSwapRoute = {
  orderId: 'creation-time',
  source: {
    jurisdiction: jref(makeJurisdiction('Source', 1, '11', '12')),
    entityId: ids['source-user'],
    counterpartyEntityId: ids['source-hub'],
    tokenId: 1,
    amount: 1000n,
  },
  target: {
    jurisdiction: jref(makeJurisdiction('Target', 2, '21', '22')),
    entityId: ids['target-hub'],
    counterpartyEntityId: ids['target-user'],
    tokenId: 2,
    amount: 1000n,
  },
  status: 'intent',
  createdAt: 1000,
  updatedAt: 1000,
};

test('admission rejects an order without a usable creation time', () => {
  for (const createdAt of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    expect(() => withCanonicalCrossJurisdictionRouteHash({ ...intent, createdAt })).toThrow('CROSS_J_CREATED_AT_INVALID');
  }
});
