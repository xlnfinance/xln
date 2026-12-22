import { describe, expect, test } from 'bun:test';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../../entity/tx/handlers/cross-j/sweep';
import { handleCrossJurisdictionFillNoticeEntityTx } from '../../../../entity/tx/handlers/cross-j/fill';
import {
  handlePrepareCrossJurisdictionSwapEntityTx,
  handleRegisterCrossJurisdictionSwapEntityTx,
} from '../../../../entity/tx/handlers/cross-j/setup';
import { collectDisputeEvidenceReadinessIssues } from '../../../../entity/tx/handlers/dispute/shared';
import { armCrossJurisdictionRoute, storeCrossJurisdictionRoute } from '../../../../entity/tx/handlers/cross-j/route-lifetime';
import { cancelHook, initCrontab } from '../../../../entity/scheduler';
import { computeCanonicalEntityConsensusStateHash } from '../../../../entity/consensus/state-root';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import { buildCrossJurisdictionPullBinding, buildPreparedCrossJurisdictionRoute } from '../../../../extensions/cross-j';
import {
  findCrossJurisdictionBookAdmissionKeyByRoute,
  markCrossJurisdictionBookAdmissionClosed,
  openCrossJurisdictionBookAdmission,
} from '../../../../extensions/cross-j/orderbook';
import { CROSS_J_MAX_ORDER_MS, crossJRouteEnd } from '../../../../extensions/cross-j/deadlines';
import type { AccountTx } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityState } from '../../../../entity/types';
import { createEmptyEnv } from '../../../../runtime';
import {
  addReplica,
  entity,
  getTestAccountForWrite,
  installJurisdictions,
  jref,
  makeJurisdiction,
  makeState,
  putTestAccountPull,
  registerTestSigner,
} from '../../../helpers/cross-j';

const CREATED_AT = 10_000;
const EXPIRES_AT = 70_000;
const DAY = 24 * 60 * 60 * 1_000;

const setup = (seed: string) => {
  const env = createEmptyEnv(seed);
  const sourceHubSigner = registerTestSigner(env, seed, '1');
  const targetHubSigner = registerTestSigner(env, seed, '2');
  const sourceSigner = registerTestSigner(env, seed, '3');
  const targetSigner = registerTestSigner(env, seed, '4');
  const sourceJ = makeJurisdiction('Source', 1, '11', '12');
  const targetJ = makeJurisdiction('Target', 8453, '21', '22');
  installJurisdictions(env, sourceJ, targetJ);
  const [sourceUser, sourceHub, targetHub, targetUser] = [entity('a1'), entity('a2'), entity('a3'), entity('a4')];
  const intent = (orderId: string, expiresAt = EXPIRES_AT): CrossJurisdictionSwapRoute => ({
    orderId,
    makerEntityId: sourceUser,
    hubEntityId: sourceHub,
    bookOwnerEntityId: sourceHub,
    sourceSignerId: sourceSigner,
    targetSignerId: targetSigner,
    sourceHubSignerId: sourceHubSigner,
    targetHubSignerId: targetHubSigner,
    bookHubSignerId: sourceHubSigner,
    sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    source: {
      jurisdiction: jref(sourceJ), entityId: sourceUser, counterpartyEntityId: sourceHub,
      tokenId: 1, amount: 1_000_000_000_000_000_000n,
    },
    target: {
      jurisdiction: jref(targetJ), entityId: targetHub, counterpartyEntityId: targetUser,
      tokenId: 1, amount: 900_000_000_000_000_000n,
    },
    status: 'intent',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    expiresAt,
  });
  const resting = (orderId: string, expiresAt = EXPIRES_AT): CrossJurisdictionSwapRoute => ({
    ...buildPreparedCrossJurisdictionRoute(intent(orderId, expiresAt), { runtimeSeed: env.runtimeSeed!, now: CREATED_AT }),
    status: 'resting',
  });
  const source = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
  const target = makeState(targetHub, targetHubSigner, targetJ, targetUser);
  for (const state of [source, target]) {
    state.crontabState = initCrontab();
    state.timestamp = CREATED_AT;
  }
  addReplica(env, source, sourceHubSigner);
  addReplica(env, target, targetHubSigner);
  return { env, source, target, sourceUser, targetUser, intent, resting };
};

type Fixture = ReturnType<typeof setup>;

const sweep = ({ env }: Fixture, state: EntityState, orderId: string, now: number) => {
  state.timestamp = now;
  env.state.timestamp = now;
  cancelHook(state.crontabState!, `cross-j-expiry:${orderId}`);
  return handleOrderbookSweepCrossJurisdictionEntityTx(env, state, {
    type: 'orderbookSweepCrossJurisdiction',
    data: { orderId },
  }, [], true);
};

const wakeOf = (state: EntityState, orderId: string): number | undefined =>
  state.crontabState?.hooks.get(`cross-j-expiry:${orderId}`)?.triggerAt;

const putSourcePull = (fixture: Fixture, route: CrossJurisdictionSwapRoute): void => {
  const pull = route.sourcePull!;
  putTestAccountPull(getTestAccountForWrite(fixture.source, fixture.sourceUser), pull.pullId, {
    ...pull,
    amount: pull.signedAmount,
    claimedRatio: 0,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
    createdHeight: 0,
    createdTimestamp: CREATED_AT,
  });
};

const dropSourcePulls = (fixture: Fixture): void => {
  const account = getTestAccountForWrite(fixture.source, fixture.sourceUser);
  delete account.state.pulls;
};

describe('the life of a cross-chain order in Entity state', () => {
  test('one wake follows the order: expiry at the source Hub, the end everywhere else', () => {
    const fixture = setup('route-lifetime-wake');
    const route = fixture.resting('wake');
    storeCrossJurisdictionRoute(fixture.source, route);
    storeCrossJurisdictionRoute(fixture.target, route);
    expect(wakeOf(fixture.source, 'wake')).toBe(EXPIRES_AT);
    expect(crossJRouteEnd(route)).toBe((route.targetPull!.deadline + 1) * 1_000);
    expect(wakeOf(fixture.target, 'wake')).toBe(crossJRouteEnd(route));

    // A closed order does not wait for its expiry.
    armCrossJurisdictionRoute(fixture.source, { ...route, status: 'settled' });
    expect(wakeOf(fixture.source, 'wake')).toBe(crossJRouteEnd(route));
  });

  test('a finished order leaves the state together with its admission, and the state root is as before it', () => {
    const fixture = setup('route-lifetime-delete');
    const { source, target } = fixture;
    const route: CrossJurisdictionSwapRoute = { ...fixture.resting('done'), status: 'settled' };
    const before = computeCanonicalEntityConsensusStateHash(target);
    storeCrossJurisdictionRoute(target, route);
    storeCrossJurisdictionRoute(source, route);
    openCrossJurisdictionBookAdmission(source, route, CREATED_AT);
    expect(findCrossJurisdictionBookAdmissionKeyByRoute(source, 'done', route.routeHash!)).not.toBeNull();
    markCrossJurisdictionBookAdmissionClosed(source, route.source.entityId, 'done', CREATED_AT);

    const end = crossJRouteEnd(route);
    sweep(fixture, source, 'done', end - 1);
    expect(source.crossJurisdictionSwaps?.has('done')).toBe(true);
    expect(wakeOf(source, 'done')).toBe(end);

    for (const state of [source, target]) {
      const swept = sweep(fixture, state, 'done', end);
      expect(swept.outputs).toEqual([]);
      expect(state.crossJurisdictionSwaps?.has('done')).toBe(false);
      expect(wakeOf(state, 'done')).toBeUndefined();
      expect(readEntityFrameEventMessages(state)).toContain('🌉 Cross-j order done forgotten');
    }
    expect(source.crossJurisdictionBookAdmissions?.size).toBe(0);
    expect(findCrossJurisdictionBookAdmissionKeyByRoute(source, 'done', route.routeHash!)).toBeNull();
    target.timestamp = CREATED_AT;
    expect(computeCanonicalEntityConsensusStateHash(target)).toBe(before);
  });

  test('anything that still names the order keeps it, and it goes one day after the last name', () => {
    const fixture = setup('route-lifetime-names');
    const { source, sourceUser } = fixture;
    const route: CrossJurisdictionSwapRoute = { ...fixture.resting('named'), status: 'settled' };
    storeCrossJurisdictionRoute(source, route);
    let now = crossJRouteEnd(route);
    const staysWhile = (name: string, set: () => void, unset: () => void): void => {
      set();
      sweep(fixture, source, 'named', now);
      expect([name, source.crossJurisdictionSwaps?.has('named'), wakeOf(source, 'named')]).toEqual([name, true, now + DAY]);
      unset();
      now += DAY;
    };
    const account = () => getTestAccountForWrite(source, sourceUser);
    staysWhile('pull', () => putSourcePull(fixture, route), () => dropSourcePulls(fixture));
    const cancel: AccountTx = { type: 'swap_cancel_request', data: { offerId: 'named' } };
    staysWhile('queued tx', () => { account().mempool = [cancel]; }, () => { account().mempool = []; });
    staysWhile('proposed tx', () => {
      account().pendingFrame = { ...account().currentFrame, height: 1, accountTxs: [cancel] };
    }, () => { delete account().pendingFrame; });
    staysWhile('dispute', () => { account().status = 'disputed'; }, () => { account().status = 'active'; });
    staysWhile('open admission', () => openCrossJurisdictionBookAdmission(source, route, now), () =>
      markCrossJurisdictionBookAdmissionClosed(source, route.source.entityId, 'named', now));
    sweep(fixture, source, 'named', now);
    expect(source.crossJurisdictionSwaps?.has('named')).toBe(false);
  });

  test('two orders that expire together are each handled by their own wake', () => {
    const fixture = setup('route-lifetime-two');
    const { source } = fixture;
    for (const orderId of ['first', 'second']) {
      const route = fixture.resting(orderId);
      storeCrossJurisdictionRoute(source, route);
      putSourcePull(fixture, route);
    }
    const swept = sweep(fixture, source, 'first', EXPIRES_AT);
    expect(swept.accountTxs?.map(({ tx }) => tx.type === 'cross_pull_close' && tx.data.proof.orderId)).toEqual(['first']);
    expect(source.crossJurisdictionSwaps?.get('first')?.status).toBe('clearing');
    expect(source.crossJurisdictionSwaps?.get('second')?.status).toBe('resting');
    expect(wakeOf(source, 'second')).toBe(EXPIRES_AT);
  });

  test('a message about a forgotten order is refused alone and changes nothing', () => {
    const fixture = setup('route-lifetime-late');
    const { env, source, target } = fixture;
    const route = fixture.resting('late');
    source.timestamp = crossJRouteEnd(route);
    env.state.timestamp = source.timestamp;
    const before = computeCanonicalEntityConsensusStateHash(source);
    expect(sweep(fixture, source, 'late', source.timestamp).outputs).toEqual([]);
    expect(() => handleCrossJurisdictionFillNoticeEntityTx(env, source, {
      type: 'crossJurisdictionFillNotice',
      data: {
        orderId: 'late', routeHash: route.routeHash!, fillSeq: 1,
        cumulativeSourceAmount: 1n, cumulativeTargetAmount: 1n, cancelRemainder: false,
      },
    } as never, [], true)).toThrow();
    expect(computeCanonicalEntityConsensusStateHash(source)).toBe(before);

    // The same route cannot open a second time: its secrets may be public by now.
    target.timestamp = crossJRouteEnd(route);
    handleRegisterCrossJurisdictionSwapEntityTx(env, target, {
      type: 'registerCrossJurisdictionSwap', data: { route },
    }, { mutableFrameState: true });
    expect(target.crossJurisdictionSwaps?.has('late')).toBe(false);
    expect(readEntityFrameEventMessages(target)).toContain('❌ Cross-j swap late register blocked: the order is over');
  });

  test('a dispute stops waiting for the book owner once the order is over', () => {
    const fixture = setup('route-lifetime-dispute');
    const { source, sourceUser } = fixture;
    const route = fixture.resting('remote');
    storeCrossJurisdictionRoute(source, route);
    const account = getTestAccountForWrite(source, sourceUser);
    account.disputePrepare = { startedAt: 0, readyAfter: 0, reason: 'test', pendingOrderbookRemovalIds: ['remote'] };
    source.timestamp = crossJRouteEnd(route) - 1;
    expect(collectDisputeEvidenceReadinessIssues(source, account)).toEqual(['orderbookRemovals:1']);
    source.timestamp += 1;
    expect(collectDisputeEvidenceReadinessIssues(source, account)).toEqual([]);
  });

  test('the same order id with another expiry is another order with other Pulls', () => {
    const fixture = setup('route-lifetime-reuse');
    const first = fixture.resting('again');
    const second = fixture.resting('again', EXPIRES_AT + DAY);
    expect(second.routeHash).not.toBe(first.routeHash);
    expect(second.sourcePull?.pullId).not.toBe(first.sourcePull?.pullId);
    expect(second.sourcePull?.fullHash).not.toBe(first.sourcePull?.fullHash);
  });

  test('a Hub keeps a bounded number of waiting intents and none beyond 30 days', () => {
    const fixture = setup('route-lifetime-intents');
    const { env, source, sourceUser } = fixture;
    const prepare = (orderId: string, expiresAt?: number): boolean => {
      handlePrepareCrossJurisdictionSwapEntityTx(env, source, {
        type: 'prepareCrossJurisdictionSwap', data: { route: fixture.intent(orderId, expiresAt) },
      }, { mutableFrameState: true });
      return source.crossJurisdictionSwaps?.has(orderId) ?? false;
    };
    env.state.timestamp = CREATED_AT;
    expect(prepare('far', CREATED_AT + CROSS_J_MAX_ORDER_MS + 1)).toBe(false);
    expect(prepare('edge', CREATED_AT + CROSS_J_MAX_ORDER_MS)).toBe(true);
    for (let index = 1; index < 18; index += 1) expect(prepare(`waiting-${index}`)).toBe(true);
    expect(prepare('one-too-many')).toBe(false);

    // An intent has no Pulls, so it ends with its expiry and frees its place.
    expect(wakeOf(source, 'waiting-1')).toBe(EXPIRES_AT);
    sweep(fixture, source, 'waiting-1', EXPIRES_AT);
    expect(source.crossJurisdictionSwaps?.has('waiting-1')).toBe(false);

    getTestAccountForWrite(source, sourceUser).status = 'disputed';
    expect(prepare('disputed', EXPIRES_AT + DAY)).toBe(false);
  });
});
