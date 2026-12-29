import { expect, test } from 'bun:test';
import { cancelHook } from '../../../entity/scheduler';
import {
  EntityCollectionCandidateMap,
  PersistentEntityCollectionMap,
} from '../../../entity/state/persistent-collection-map';
import {
  applyCommittedCrossJurisdictionAccountTxFollowup,
} from '../../../entity/tx/handlers/account-cross-j-followups';
import type { CommittedAccountEffects } from '../../../entity/tx/handlers/account/committed-input';
import {
  endCrossJurisdictionOpening,
  storeCrossJurisdictionRoute,
} from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../entity/tx/handlers/cross-j/sweep';
import { validateCrossJurisdictionDisputeRoute } from '../../../entity/tx/handlers/dispute/start-admission';
import { buildCrossJurisdictionPullBinding, cloneCrossJurisdictionRoute } from '../../../extensions/cross-j';
import { getTestAccountForWrite, putTestCrossPull } from '../../helpers/cross-j';
import { CREATED_AT, DAY, buildFixture, expectReject, optionsFor } from './cross-j-order-fixture';

const committedEffects = (): CommittedAccountEffects => ({
  outputs: [],
  accountTxs: [],
  swapOffersCreated: [],
  swapCancelRequests: [],
  swapOffersCancelled: [],
  candidateEffects: [],
  hashesToSign: [],
});

test('the target hub queues a zero close for a late lock and keeps the live Pull disputable', async () => {
  const f = buildFixture('late-target-lock');
  const route = f.resting('t-late');
  storeCrossJurisdictionRoute(f.targetHub, { ...route, status: 'cancelled', openingRefusal: 'too-late' });

  const effects = committedEffects();
  applyCommittedCrossJurisdictionAccountTxFollowup(
    f.targetHub,
    f.targetUserId,
    { type: 'cross_pull_lock', data: { leg: 'target', route } },
    CREATED_AT + 100,
    effects,
  );
  const { accountTxs, swapOffersCreated } = effects;
  expect(swapOffersCreated).toEqual([]);
  expect(accountTxs).toHaveLength(1);
  expect(accountTxs[0]!.accountId).toBe(f.targetUserId);
  expect(accountTxs[0]!.tx).toMatchObject({
    type: 'cross_pull_close',
    data: { pullId: route.targetPull!.pullId, binary: '0x' },
  });

  // A live Pull still permits a dispute after the opening was refused.
  putTestCrossPull(getTestAccountForWrite(f.targetHub, f.targetUserId), route, 'target');
  expect(() => validateCrossJurisdictionDisputeRoute(f.targetHub, f.targetUserId, 't-late')).not.toThrow();

  // A regular cancellation or settlement ends that right.
  storeCrossJurisdictionRoute(f.targetHub, { ...route, status: 'cancelled' });
  await expectReject(() => validateCrossJurisdictionDisputeRoute(f.targetHub, f.targetUserId, 't-late'), 'DISPUTE_START_CROSS_J_ROUTE_INACTIVE');
  storeCrossJurisdictionRoute(f.targetHub, { ...route, status: 'settled' });
  await expectReject(() => validateCrossJurisdictionDisputeRoute(f.targetHub, f.targetUserId, 't-late'), 'DISPUTE_START_CROSS_J_ROUTE_INACTIVE');
});

test('a late lock restores both Pulls after refusal and survives the 48-hour sweep', async () => {
  const f = buildFixture('late-user-lock');
  // The user signed the intent before either Pull was known.
  const rawIntent = f.intent('u-late');
  f.targetUser.crossJurisdictionAuthorizations = new EntityCollectionCandidateMap(
    PersistentEntityCollectionMap.from([['u-late', rawIntent]]),
    cloneCrossJurisdictionRoute,
  );
  endCrossJurisdictionOpening(f.targetUser, 'u-late', 'too-late');
  const refused = f.targetUser.crossJurisdictionSwaps?.get('u-late');
  expect(refused?.status).toBe('cancelled');
  expect(refused?.openingRefusal).toBe('too-late');
  expect(refused?.sourcePull).toBeUndefined();
  expect(refused?.targetPull).toBeUndefined();

  // The late lock carries both Pulls.
  const route = f.resting('u-late');
  const effects = committedEffects();
  expect(() => applyCommittedCrossJurisdictionAccountTxFollowup(
    f.targetUser,
    f.targetHubId,
    { type: 'cross_pull_lock', data: { leg: 'target', route } },
    CREATED_AT + 100,
    effects,
  )).not.toThrow();

  const updated = f.targetUser.crossJurisdictionSwaps?.get('u-late');
  expect(updated?.status).toBe('cancelled');
  expect(updated?.openingRefusal).toBe('too-late');
  expect(updated?.sourcePull?.pullId).toBe(route.sourcePull!.pullId);
  expect(updated?.targetPull?.pullId).toBe(route.targetPull!.pullId);
  expect(updated?.routeHash).toBe(route.routeHash);

  // The user can dispute the live Pull or close it after the sweep.
  putTestCrossPull(getTestAccountForWrite(f.targetUser, f.targetHubId), route, 'target');
  expect(() => validateCrossJurisdictionDisputeRoute(f.targetUser, f.targetHubId, 'u-late')).not.toThrow();

  const after = CREATED_AT + 2 * DAY;
  f.targetUser.timestamp = after;
  cancelHook(f.targetUser.crontabState!, 'cross-j-route:u-late');
  await handleOrderbookSweepCrossJurisdictionEntityTx(f.targetUser, {
    type: 'orderbookSweepCrossJurisdiction',
    data: { orderId: 'u-late' },
  }, f.env, optionsFor(f.env, f.targetUser));
  expect(f.targetUser.crossJurisdictionSwaps?.has('u-late')).toBe(true);

  expect(() => applyCommittedCrossJurisdictionAccountTxFollowup(
    f.targetUser,
    f.targetHubId,
    {
      type: 'cross_pull_close',
      data: {
        pullId: route.targetPull!.pullId,
        crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
        binary: '0x',
      },
    },
    after + 100,
    effects,
  )).not.toThrow();
});
