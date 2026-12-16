import { describe, expect, test } from 'bun:test';
import { CROSS_J_LEG_MARGIN } from '../../../extensions/cross-j/deadlines';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { handlePullLock } from '../../../account/tx/handlers/settlement/pull';
import { ACCOUNT_TX_REJECTION_CODES, type ApplyAccountTxResult } from '../../../account/tx/apply-types';
import type { AccountState, AccountTx } from '../../../types/account';
import {
  buildCrossJurisdictionPullBinding,
  cloneCrossJurisdictionRoute,
  deriveCrossJurisdictionPullId,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
import { createEmptyEnv } from '../../../runtime';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { selectMatchedCrossJAccountInputPairs } from '../../../runtime/delivery/topology/entity-routing';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { RoutedEntityInput } from '../../../runtime/types';
import {
  addReplica,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  secret,
} from '../../helpers/cross-j';

const entityId = (byte: string): string => `0x${byte.repeat(32)}`;
const addr = (byte: string): string => `0x${byte.repeat(20)}`;

const sourceUser = entityId('a1');
const sourceHub = entityId('a2');
const targetHub = entityId('a3');
const targetUser = entityId('a4');
const sourceSigner = addr('b1');
const targetSigner = addr('b2');
const TEST_DISPUTE_CONFIG = { leftResponseSeconds: 10, rightResponseSeconds: 10 } as const;

const buildRoute = (
  orderId: string,
  routeHash: string,
  fullHash: string,
  partialRoot: string,
): CrossJurisdictionSwapRoute => ({
  orderId,
  routeHash,
  makerEntityId: sourceUser,
  hubEntityId: sourceHub,
  sourceSignerId: sourceSigner,
  targetSignerId: targetSigner,
  // Response clocks are signed route economics. Fixtures must state them
  // explicitly so tests cannot normalize a route production would reject.
  sourceDisputeConfig: TEST_DISPUTE_CONFIG,
  targetDisputeConfig: TEST_DISPUTE_CONFIG,
  source: {
    jurisdiction: 'stack:1:source',
    entityId: sourceUser,
    counterpartyEntityId: sourceHub,
    tokenId: 1,
    amount: 10n,
  },
  target: {
    jurisdiction: 'stack:2:target',
    entityId: targetHub,
    counterpartyEntityId: targetUser,
    tokenId: 2,
    amount: 20n,
  },
  sourcePull: {
    pullId: `${orderId}-source`,
    deadline: 20 + CROSS_J_LEG_MARGIN,
    tokenId: 1,
    amount: 10n,
    signedAmount: -10n,
    fullHash,
    partialRoot,
  },
  targetPull: {
    pullId: `${orderId}-target`,
    deadline: 20 + 2 * CROSS_J_LEG_MARGIN,
    tokenId: 2,
    amount: 20n,
    signedAmount: -20n,
    fullHash,
    partialRoot,
  },
  status: 'intent',
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 20_000,
});

const pullLockTx = (
  route: CrossJurisdictionSwapRoute,
  leg: 'source' | 'target',
): Extract<AccountTx, { type: 'cross_pull_lock' }> => {
  const pull = leg === 'source' ? route.sourcePull! : route.targetPull!;
  const { signedAmount, ...proof } = pull;
  return {
    type: 'cross_pull_lock',
    data: {
      ...proof,
      amount: signedAmount,
      crossJurisdiction: { orderId: route.orderId, routeHash: route.routeHash!, leg },
      crossJurisdictionRoute: cloneCrossJurisdictionRoute(route),
    },
  };
};

/** Source legs require a sibling swap_offer or admission marks the candidate invalid. */
const swapOfferTx = (
  route: CrossJurisdictionSwapRoute,
): Extract<AccountTx, { type: 'swap_offer' }> => ({
  type: 'swap_offer',
  data: {
    offerId: route.orderId,
    giveTokenId: route.source.tokenId,
    giveAmount: route.source.amount,
    wantTokenId: route.target.tokenId,
    wantAmount: route.target.amount,
    crossJurisdiction: cloneCrossJurisdictionRoute(route),
  },
});

/**
 * Mirrored dual-pull fat frame for two orders:
 * - left carries source(A) + target(B)
 * - right carries target(A) + source(B)
 * No order is both source and target on the same leg (that would duplicate
 * admission keys). This is the MM bootstrap shape at size 1+1.
 */
const mirroredFatFrameInputs = (
  routeAsSourceOnLeft: CrossJurisdictionSwapRoute,
  routeAsSourceOnRight: CrossJurisdictionSwapRoute,
): [RoutedEntityInput, RoutedEntityInput] => {
  const frame = { height: 1, timestamp: 1_000 };
  const left: RoutedEntityInput = {
    runtimeId: addr('c1'),
    entityId: sourceUser,
    signerId: sourceSigner,
    sourceRuntimeFrame: frame,
    entityTxs: [{
      type: 'accountInput',
      data: {
        kind: 'ack_frame',
        fromEntityId: sourceHub,
        toEntityId: sourceUser,
        domain: { chainId: 1, depositoryAddress: addr('d1') },
        proposal: {
          frame: {
            height: 1,
            timestamp: 1,
            jHeight: 0,
            accountTxs: [
              pullLockTx(routeAsSourceOnLeft, 'source'),
              swapOfferTx(routeAsSourceOnLeft),
              pullLockTx(routeAsSourceOnRight, 'target'),
            ],
            prevFrameHash: 'genesis',
            accountStateRoot: secret('11'),
            stateHash: secret('12'),
            deltas: [],
            byLeft: sourceHub < sourceUser,
          },
        },
      },
    }],
  };
  const right: RoutedEntityInput = {
    runtimeId: addr('c1'),
    entityId: targetUser,
    signerId: targetSigner,
    sourceRuntimeFrame: frame,
    entityTxs: [{
      type: 'accountInput',
      data: {
        kind: 'ack_frame',
        fromEntityId: targetHub,
        toEntityId: targetUser,
        domain: { chainId: 2, depositoryAddress: addr('d2') },
        proposal: {
          frame: {
            height: 1,
            timestamp: 1,
            jHeight: 0,
            accountTxs: [
              pullLockTx(routeAsSourceOnLeft, 'target'),
              pullLockTx(routeAsSourceOnRight, 'source'),
              swapOfferTx(routeAsSourceOnRight),
            ],
            prevFrameHash: 'genesis',
            accountStateRoot: secret('21'),
            stateHash: secret('22'),
            deltas: [],
            byLeft: targetHub < targetUser,
          },
        },
      },
    }],
  };
  return [left, right];
};

const admissionEnv = () => {
  const env = createEmptyEnv('cross-j-fat-frame-l1');
  env.state.timestamp = 1_000;
  const sourceJ = makeJurisdiction('Source', 1, '11', '12');
  const targetJ = makeJurisdiction('Target', 2, '21', '22');
  addReplica(env, makeState(sourceUser, sourceSigner, sourceJ, sourceHub), sourceSigner);
  addReplica(env, makeState(targetUser, targetSigner, targetJ, targetHub), targetSigner);
  return env;
};

describe('cross-j fat-frame opening admission', () => {
  test('rejects opposing orders that share hashladder material in one cohort', () => {
    const sharedFullHash = secret('aa');
    const routeA = buildRoute('order-a', secret('r1'), sharedFullHash, secret('p1'));
    const routeB = buildRoute('order-b', secret('r2'), sharedFullHash, secret('p2'));
    const selection = selectMatchedCrossJAccountInputPairs(
      admissionEnv(),
      mirroredFatFrameInputs(routeA, routeB),
    );
    expect(selection.pairs).toEqual([]);
    expect(selection.rejectedLegs.length).toBeGreaterThan(0);
    expect(selection.rejectedLegs.some(leg =>
      leg.detail.some(detail => detail.includes('opening-shared-hash-material')))).toBe(true);
  });

  test('rejects opposing orders that share partialRoot in one cohort', () => {
    const sharedPartial = secret('pp');
    const routeA = buildRoute('order-a', secret('r1'), secret('f1'), sharedPartial);
    const routeB = buildRoute('order-b', secret('r2'), secret('f2'), sharedPartial);
    const selection = selectMatchedCrossJAccountInputPairs(
      admissionEnv(),
      mirroredFatFrameInputs(routeA, routeB),
    );
    expect(selection.pairs).toEqual([]);
    expect(selection.rejectedLegs.some(leg =>
      leg.detail.some(detail => detail.includes('opening-shared-hash-material') && detail.includes('partialRoot')))).toBe(true);
  });

  test('distinct hashladders reach per-order auth (not shared-hash rejection)', () => {
    const routeA = buildRoute('order-a', secret('r1'), secret('f1'), secret('p1'));
    const routeB = buildRoute('order-b', secret('r2'), secret('f2'), secret('p2'));
    const selection = selectMatchedCrossJAccountInputPairs(
      admissionEnv(),
      mirroredFatFrameInputs(routeA, routeB),
    );
    expect(selection.pairs).toEqual([]);
    const details = selection.rejectedLegs.flatMap(leg => leg.detail);
    expect(details.some(detail => detail.includes('opening-shared-hash-material'))).toBe(false);
    expect(details.some(detail => detail.includes('opening-authorization-absent'))).toBe(true);
  });

  test('rejects a cohort that reuses a hashladder already live on another Entity', () => {
    const env = admissionEnv();
    const liveRoot = secret('zz');
    const sourceReplica = env.state.eReplicas.get(`${sourceUser}:${sourceSigner}`);
    if (!sourceReplica) throw new Error('admission fixture missing source replica');
    const sourceState = createEntityFrameCandidateState(sourceReplica.state);
    const account = getEntityAccountForWrite(sourceState.accounts, sourceHub);
    if (!account) throw new Error('admission fixture missing source account');
    account.state.pulls = PersistentAccountStateMap.empty('pulls').updated(
      'prior-order-source',
      {
        pullId: 'prior-order-source',
        tokenId: 1,
        amount: -10n,
        claimedRatio: 0,
        deadline: 120,
        claimedAmount: 0n,
        fullHash: secret('yy'),
        partialRoot: liveRoot,
        crossJurisdiction: {
          orderId: 'prior-order',
          routeHash: secret('r0'),
          leg: 'source',
          status: 'resting',
        },
        createdHeight: 1,
        createdTimestamp: 1_000,
      },
    );
    env.state.eReplicas.set(`${sourceUser}:${sourceSigner}`, { ...sourceReplica, state: sourceState });
    const routeA = buildRoute('order-a', secret('r1'), secret('f1'), liveRoot);
    const routeB = buildRoute('order-b', secret('r2'), secret('f2'), secret('p2'));
    const selection = selectMatchedCrossJAccountInputPairs(
      env,
      mirroredFatFrameInputs(routeA, routeB),
    );
    expect(selection.pairs).toEqual([]);
    expect(selection.rejectedLegs.some(leg =>
      leg.detail.some(detail => detail.includes('opening-shared-hash-material')))).toBe(true);
  });
});

const expectPullHashCollisionRejected = (
  result: ApplyAccountTxResult,
  account: AccountState,
  rootBefore: string,
  livePullId: string,
): void => {
  if (result.ok) throw new Error(`ACCOUNT_TX_TEST_EXPECTED_REJECTION:${result.outcome}`);
  expect(result.rejection).toEqual({
    kind: 'validation',
    code: ACCOUNT_TX_REJECTION_CODES.validation,
    message: `Pull hash material collides with live pull ${livePullId}`,
  });
  expect(result.events).toEqual([]);
  expect([...account.pulls.keys()]).toEqual([livePullId]);
  expect(computeAccountStateRoot(account)).toBe(rootBefore);
};

describe('cross-j pull hash material durability', () => {
  test('handlePullLock rejects a later order that reuses fullHash or partialRoot', async () => {
    const sourceJ = makeJurisdiction('Source', 1, '11', '12');
    const account = makeAccount(sourceUser, sourceHub, sourceJ);
    // Seed a live pull from a prior frame — the durable guard must catch
    // collisions that the single-cohort admission gate cannot see.
    account.state.pulls = PersistentAccountStateMap.empty('pulls').updated(
      'order-a-source',
      {
        pullId: 'order-a-source',
        tokenId: 1,
        amount: -10n,
        claimedRatio: 0,
        deadline: 120,
        claimedAmount: 0n,
        fullHash: secret('aa'),
        partialRoot: secret('bb'),
        crossJurisdiction: {
          orderId: 'order-a',
          routeHash: secret('r1'),
          leg: 'source',
          status: 'resting',
        },
        createdHeight: 1,
        createdTimestamp: 1_000,
      },
    );

    const targetJ = makeJurisdiction('Target', 2, '21', '22');
    const collidingRoute = withCanonicalCrossJurisdictionRouteHash({
      ...buildRoute('order-b', secret('r2'), secret('aa'), secret('cc')),
      routeHash: undefined,
      status: 'resting',
      source: {
        jurisdiction: jref(sourceJ),
        entityId: sourceUser,
        counterpartyEntityId: sourceHub,
        tokenId: 1,
        amount: 10n,
      },
      target: {
        jurisdiction: jref(targetJ),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 2,
        amount: 20n,
      },
      sourcePull: {
        pullId: 'order-b-source',
        deadline: 20 + CROSS_J_LEG_MARGIN,
        tokenId: 1,
        amount: 10n,
        signedAmount: -10n,
        fullHash: secret('aa'),
        partialRoot: secret('cc'),
      },
      targetPull: {
        pullId: 'order-b-target',
        deadline: 20 + 2 * CROSS_J_LEG_MARGIN,
        tokenId: 2,
        amount: 20n,
        signedAmount: -20n,
        fullHash: secret('aa'),
        partialRoot: secret('cc'),
      },
    });
    if (!collidingRoute.sourcePull || !collidingRoute.targetPull) throw new Error('COLLISION_PULLS_MISSING');
    collidingRoute.sourcePull.pullId = deriveCrossJurisdictionPullId(collidingRoute, 'source');
    collidingRoute.targetPull.pullId = deriveCrossJurisdictionPullId(collidingRoute, 'target');
    const collideFull: Extract<AccountTx, { type: 'cross_pull_lock' }> = {
      type: 'cross_pull_lock',
      data: {
        pullId: collidingRoute.sourcePull!.pullId,
        tokenId: collidingRoute.sourcePull!.tokenId,
        amount: collidingRoute.sourcePull!.signedAmount,
        fullHash: collidingRoute.sourcePull!.fullHash,
        partialRoot: collidingRoute.sourcePull!.partialRoot, deadline: collidingRoute.sourcePull!.deadline,
        crossJurisdiction: buildCrossJurisdictionPullBinding(collidingRoute, 'source'),
        crossJurisdictionRoute: collidingRoute,
      },
    };
    const rootBefore = computeAccountStateRoot(account.state);
    const fullCollision = await handlePullLock(account.state, collideFull, true, 1, 1_000);
    expectPullHashCollisionRejected(fullCollision, account.state, rootBefore, 'order-a-source');

    const collidePartialRoute = withCanonicalCrossJurisdictionRouteHash({
      ...collidingRoute,
      orderId: 'order-c',
      routeHash: undefined,
      sourcePull: {
        pullId: 'order-c-source',
        deadline: 20 + CROSS_J_LEG_MARGIN,
        tokenId: 1,
        amount: 10n,
        signedAmount: -10n,
        fullHash: secret('dd'),
        partialRoot: secret('bb'),
      },
      targetPull: {
        ...collidingRoute.targetPull!,
        pullId: 'order-c-target',
        fullHash: secret('dd'),
        partialRoot: secret('bb'),
      },
    });
    if (!collidePartialRoute.sourcePull || !collidePartialRoute.targetPull) throw new Error('COLLISION_PULLS_MISSING');
    collidePartialRoute.sourcePull.pullId = deriveCrossJurisdictionPullId(collidePartialRoute, 'source');
    collidePartialRoute.targetPull.pullId = deriveCrossJurisdictionPullId(collidePartialRoute, 'target');
    const collidePartial: Extract<AccountTx, { type: 'cross_pull_lock' }> = {
      type: 'cross_pull_lock',
      data: {
        pullId: collidePartialRoute.sourcePull!.pullId,
        tokenId: collidePartialRoute.sourcePull!.tokenId,
        amount: collidePartialRoute.sourcePull!.signedAmount,
        fullHash: collidePartialRoute.sourcePull!.fullHash,
        partialRoot: collidePartialRoute.sourcePull!.partialRoot, deadline: collidePartialRoute.sourcePull!.deadline,
        crossJurisdiction: buildCrossJurisdictionPullBinding(collidePartialRoute, 'source'),
        crossJurisdictionRoute: collidePartialRoute,
      },
    };
    const partialCollision = await handlePullLock(account.state, collidePartial, true, 1, 1_000);
    expectPullHashCollisionRejected(partialCollision, account.state, rootBefore, 'order-a-source');
  });
});
