import { describe, expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { handlePullLock } from '../../../account/tx/handlers/settlement/pull';
import { ACCOUNT_TX_REJECTION_CODES, type ApplyAccountTxResult } from '../../../account/tx/apply-types';
import type { AccountState, AccountTx } from '../../../types/account';
import {
  cloneCrossJurisdictionRoute,
  deriveCrossJurisdictionPullId,
  signedCrossJurisdictionAmountForBeneficiary,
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
const buildRoute = (
  orderId: string,
  routeHash: string,
  fullHash: string,
  partialRoot: string,
): CrossJurisdictionSwapRoute => ({
  orderId,
  routeHash,
  sourceSignerId: sourceSigner,
  targetSignerId: targetSigner,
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
    tokenId: 1,
    amount: 10n,
    signedAmount: -10n,
    fullHash,
    partialRoot,
  },
  targetPull: {
    pullId: `${orderId}-target`,
    tokenId: 2,
    amount: 20n,
    signedAmount: -20n,
    fullHash,
    partialRoot,
  },
  status: 'intent',
  createdAt: 1,
  updatedAt: 1,
});

const pullLockTx = (
  route: CrossJurisdictionSwapRoute,
  leg: 'source' | 'target',
): Extract<AccountTx, { type: 'cross_pull_lock' }> => ({
  type: 'cross_pull_lock',
  data: { leg, route: cloneCrossJurisdictionRoute(route) },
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
        fullHash: secret('yy'),
        partialRoot: liveRoot,
        crossJurisdiction: {
          orderId: 'prior-order',
          routeHash: secret('r0'),
          leg: 'source',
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

  const makeAuthorizedOpeningPair = (
    env: ReturnType<typeof admissionEnv>,
    orderId: string,
    fullHash: string,
    partialRoot: string,
    frameHeight: number,
    registerAuth: boolean,
  ): [RoutedEntityInput, RoutedEntityInput] => {
    const sourceJ = makeJurisdiction('Source', 1, '11', '12');
    const targetJ = makeJurisdiction('Target', 2, '21', '22');
    const canonical = withCanonicalCrossJurisdictionRouteHash({
      orderId,
      sourceSignerId: sourceSigner,
      targetSignerId: targetSigner,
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
      status: 'intent',
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    const route: CrossJurisdictionSwapRoute = {
      ...canonical,
      sourcePull: {
        pullId: deriveCrossJurisdictionPullId(canonical, 'source'),
        tokenId: 1,
        amount: 10n,
        signedAmount: signedCrossJurisdictionAmountForBeneficiary(sourceHub, sourceUser, 10n),
        fullHash,
        partialRoot,
      },
      targetPull: {
        pullId: deriveCrossJurisdictionPullId(canonical, 'target'),
        tokenId: 2,
        amount: 20n,
        signedAmount: signedCrossJurisdictionAmountForBeneficiary(targetUser, targetHub, 20n),
        fullHash,
        partialRoot,
      },
    };
    if (registerAuth) {
      for (const key of [`${sourceUser}:${sourceSigner}`, `${targetUser}:${targetSigner}`]) {
        const replica = env.state.eReplicas.get(key);
        if (!replica) throw new Error(`missing replica ${key}`);
        replica.state.crossJurisdictionAuthorizations ??= new Map();
        replica.state.crossJurisdictionAuthorizations.set(orderId, cloneCrossJurisdictionRoute(canonical));
      }
    }
    const frame = { height: frameHeight, timestamp: 1_000 };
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
              height: frameHeight,
              timestamp: 1_000,
              jHeight: 0,
              accountTxs: [pullLockTx(route, 'source')],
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
              height: frameHeight,
              timestamp: 1_000,
              jHeight: 0,
              accountTxs: [pullLockTx(route, 'target')],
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

  test('admits first authorized cohort and rejects second distinct cohort sharing fullHash or partialRoot in the same tick', () => {
    for (const mode of ['fullHash', 'partialRoot'] as const) {
      const env = admissionEnv();
      const first = makeAuthorizedOpeningPair(
        env,
        `order-a-${mode}`,
        mode === 'fullHash' ? secret('aa') : secret('f1'),
        mode === 'partialRoot' ? secret('bb') : secret('b1'),
        1,
        true,
      );
      const second = makeAuthorizedOpeningPair(
        env,
        `order-b-${mode}`,
        mode === 'fullHash' ? secret('aa') : secret('f2'),
        mode === 'partialRoot' ? secret('bb') : secret('b2'),
        2,
        true,
      );
      const selection = selectMatchedCrossJAccountInputPairs(env, [...first, ...second]);
      expect(selection.pairs).toHaveLength(1);
      expect(selection.rejectedLegs).toHaveLength(2);
      expect(selection.rejectedLegs.every(leg => leg.reason === 'pair-match-failed')).toBe(true);
      expect(selection.rejectedLegs.every(leg =>
        leg.detail.some(detail => detail.includes(`opening-shared-hash-material:`) && detail.includes(mode)))).toBe(true);
    }
  });

  test('rejected unauthorized cohort does not poison the per-tick hash-ladder index for a valid cohort', () => {
    const env = admissionEnv();
    const sharedFullHash = secret('ee');
    const unauthorizedFirst = makeAuthorizedOpeningPair(env, 'order-unauth', sharedFullHash, secret('c1'), 1, false);
    const authorizedSecond = makeAuthorizedOpeningPair(env, 'order-valid', sharedFullHash, secret('c2'), 2, true);
    const selection = selectMatchedCrossJAccountInputPairs(env, [...unauthorizedFirst, ...authorizedSecond]);
    expect(selection.pairs).toHaveLength(1);
    expect(selection.rejectedLegs).toHaveLength(2);
    expect(selection.rejectedLegs.every(leg =>
      leg.reason === 'pair-match-failed' && leg.detail.includes('opening-authorization-absent'))).toBe(true);
  });

  test('cohort with broken atomic markers never poisons the per-tick hash-ladder index for a valid cohort', () => {
    for (const mode of ['fullHash', 'partialRoot'] as const) {
      const env = admissionEnv();
      const brokenFirst = makeAuthorizedOpeningPair(
        env,
        `order-broken-${mode}`,
        mode === 'fullHash' ? secret('aa') : secret('f1'),
        mode === 'partialRoot' ? secret('bb') : secret('b1'),
        1,
        true,
      );
      // Lone atomic marker on the first leg breaks Cohort A's atomic grouping.
      brokenFirst[0].atomicCrossJurisdictionPair = { phase: 'proposal', pairKey: `broken-${mode}` };
      const validSecond = makeAuthorizedOpeningPair(
        env,
        `order-valid-${mode}`,
        mode === 'fullHash' ? secret('aa') : secret('f2'),
        mode === 'partialRoot' ? secret('bb') : secret('b2'),
        2,
        true,
      );
      const selection = selectMatchedCrossJAccountInputPairs(env, [...brokenFirst, ...validSecond]);
      expect(selection.pairs).toHaveLength(1);
      expect(selection.pairs[0]?.sourceAccountFrame.height).toBe(2);
      expect(selection.pairs[0]?.targetAccountFrame.height).toBe(2);
      expect(selection.rejectedLegs).toHaveLength(2);
      expect(selection.rejectedLegs.some(leg => leg.reason === 'atomic-group-invalid')).toBe(true);
      expect(selection.rejectedLegs.some(leg =>
        leg.detail.some(detail => detail.includes('opening-shared-hash-material')))).toBe(false);
    }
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
        fullHash: secret('aa'),
        partialRoot: secret('bb'),
        crossJurisdiction: {
          orderId: 'order-a',
          routeHash: secret('r1'),
          leg: 'source',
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
        amount: 20_000_000_000_000n,
      },
      sourcePull: {
        pullId: 'order-b-source',
        tokenId: 1,
        amount: 10n,
        signedAmount: -10n,
        fullHash: secret('aa'),
        partialRoot: secret('cc'),
      },
      targetPull: {
        pullId: 'order-b-target',
        tokenId: 2,
        amount: 20_000_000_000_000n,
        signedAmount: -20_000_000_000_000n,
        fullHash: secret('aa'),
        partialRoot: secret('cc'),
      },
    });
    if (!collidingRoute.sourcePull || !collidingRoute.targetPull) throw new Error('COLLISION_PULLS_MISSING');
    collidingRoute.sourcePull.pullId = deriveCrossJurisdictionPullId(collidingRoute, 'source');
    collidingRoute.targetPull.pullId = deriveCrossJurisdictionPullId(collidingRoute, 'target');
    const collideFull: Extract<AccountTx, { type: 'cross_pull_lock' }> = {
      type: 'cross_pull_lock',
      data: { leg: 'source', route: collidingRoute },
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
      data: { leg: 'source', route: collidePartialRoute },
    };
    const partialCollision = await handlePullLock(account.state, collidePartial, true, 1, 1_000);
    expectPullHashCollisionRejected(partialCollision, account.state, rootBefore, 'order-a-source');
  });
});
