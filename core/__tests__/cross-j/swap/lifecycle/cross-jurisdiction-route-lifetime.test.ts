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
import { assertScheduledWakeMatchesState } from '../../../../entity/scheduler/wake/scheduled-wake-validation';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import { applyEntityTx } from '../../../../entity/tx/apply';
import {
  buildPreparedCrossJurisdictionRoute,
} from '../../../../extensions/cross-j';
import { crossJOpeningEnd } from '../../../../extensions/cross-j/deadlines';
import type { EntityTx } from '../../../../types/entity-tx';
import type { AccountTx } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityState } from '../../../../entity/types';
import { createEmptyEnv } from '../../../../runtime';
import {
  addReplica,
  entity,
  getTestAccountForWrite,
  markPeerSigned,
  installJurisdictions,
  jref,
  makeJurisdiction,
  makeState,
  putTestCrossPull,
  registerTestSigner,
} from '../../../helpers/cross-j';

const CREATED_AT = 10_000;
const ROUTE_END = crossJOpeningEnd({ createdAt: CREATED_AT });
const LATER = CREATED_AT + 60_000;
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
  const intent = (orderId: string, createdAt = CREATED_AT): CrossJurisdictionSwapRoute => ({
    orderId,
    sourceSignerId: sourceSigner,
    targetSignerId: targetSigner,
    sourceHubSignerId: sourceHubSigner,
    targetHubSignerId: targetHubSigner,
    source: {
      jurisdiction: jref(sourceJ), entityId: sourceUser, counterpartyEntityId: sourceHub,
      tokenId: 1, amount: 1_000_000_000_000_000_000n,
    },
    target: {
      jurisdiction: jref(targetJ), entityId: targetHub, counterpartyEntityId: targetUser,
      tokenId: 1, amount: 900_000_000_000_000_000n,
    },
    status: 'intent',
    createdAt,
    updatedAt: CREATED_AT,
  });
  const resting = (orderId: string, createdAt = CREATED_AT): CrossJurisdictionSwapRoute => ({
    ...buildPreparedCrossJurisdictionRoute(intent(orderId, createdAt), { runtimeSeed: env.runtimeSeed!, now: CREATED_AT }),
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
  return { env, source, target, sourceJ, sourceUser, targetUser, sourceHubSigner, intent, resting };
};

type Fixture = ReturnType<typeof setup>;

const sweep = ({ env }: Fixture, state: EntityState, orderId: string, now: number) => {
  state.timestamp = now;
  env.state.timestamp = now;
  cancelHook(state.crontabState!, `cross-j-route:${orderId}`);
  return handleOrderbookSweepCrossJurisdictionEntityTx(env, state, {
    type: 'orderbookSweepCrossJurisdiction',
    data: { orderId },
  }, true);
};

const wakeOf = (state: EntityState, orderId: string): number | undefined =>
  state.crontabState?.hooks.get(`cross-j-route:${orderId}`)?.triggerAt;

const putSourcePull = (fixture: Fixture, route: CrossJurisdictionSwapRoute): void => {
  putTestCrossPull(getTestAccountForWrite(fixture.source, fixture.sourceUser), route);
};

const dropSourcePulls = (fixture: Fixture): void => {
  const account = getTestAccountForWrite(fixture.source, fixture.sourceUser);
  delete account.state.pulls;
};

describe('the life of a cross-chain order in Entity state', () => {
  test('both Hubs wake to forget a route once it can open no more', () => {
    const fixture = setup('route-lifetime-wake');
    const route = fixture.resting('wake');
    storeCrossJurisdictionRoute(fixture.source, route);
    storeCrossJurisdictionRoute(fixture.target, route);
    expect(wakeOf(fixture.source, 'wake')).toBe(ROUTE_END);
    expect(wakeOf(fixture.target, 'wake')).toBe(crossJOpeningEnd(route));

    // Settlement does not shorten the retention window.
    armCrossJurisdictionRoute(fixture.source, { ...route, status: 'settled' });
    expect(wakeOf(fixture.source, 'wake')).toBe(crossJOpeningEnd(route));
  });

  test('a finished order leaves the state, and the state root is as before it', () => {
    const fixture = setup('route-lifetime-delete');
    const { source, target } = fixture;
    const route: CrossJurisdictionSwapRoute = { ...fixture.resting('done'), status: 'settled' };
    const before = computeCanonicalEntityConsensusStateHash(target);
    storeCrossJurisdictionRoute(target, route);
    storeCrossJurisdictionRoute(source, route);

    const end = crossJOpeningEnd(route);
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
    target.timestamp = CREATED_AT;
    expect(computeCanonicalEntityConsensusStateHash(target)).toBe(before);
  });

  test('anything that still names the order keeps it, and it goes one day after the last name', () => {
    const fixture = setup('route-lifetime-names');
    const { source, sourceUser } = fixture;
    const route: CrossJurisdictionSwapRoute = { ...fixture.resting('named'), status: 'settled' };
    storeCrossJurisdictionRoute(source, route);
    let now = crossJOpeningEnd(route);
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
    sweep(fixture, source, 'named', now);
    expect(source.crossJurisdictionSwaps?.has('named')).toBe(false);
  });

  test('sweeping a route with a live Pull only reschedules that route', () => {
    const fixture = setup('route-lifetime-two');
    const { source } = fixture;
    for (const orderId of ['first', 'second']) {
      const route = fixture.resting(orderId);
      storeCrossJurisdictionRoute(source, route);
      putSourcePull(fixture, route);
    }
    const swept = sweep(fixture, source, 'first', ROUTE_END);
    expect(swept.outputs).toEqual([]);
    expect(swept).not.toHaveProperty('accountTxs');
    expect(source.crossJurisdictionSwaps?.get('first')?.status).toBe('resting');
    expect(wakeOf(source, 'first')).toBe(ROUTE_END + DAY);
    expect(source.crossJurisdictionSwaps?.get('second')?.status).toBe('resting');
    expect(wakeOf(source, 'second')).toBe(ROUTE_END);
  });

  test('a message about a forgotten order is refused alone and changes nothing', async () => {
    const fixture = setup('route-lifetime-late');
    const { env, source, target } = fixture;
    const route = fixture.resting('late');
    source.timestamp = crossJOpeningEnd(route);
    env.state.timestamp = source.timestamp;
    const before = computeCanonicalEntityConsensusStateHash(source);
    expect(sweep(fixture, source, 'late', source.timestamp).outputs).toEqual([]);
    await expect(handleCrossJurisdictionFillNoticeEntityTx(env, source, {
      type: 'crossJurisdictionFillNotice',
      data: { orderId: 'late', fillSeq: 1, cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n },
    }, { mutableFrameState: true })).rejects.toThrow('CROSS_J_FILL_ROUTE_MISSING:late');
    expect(computeCanonicalEntityConsensusStateHash(source)).toBe(before);

    // The same route cannot open a second time: its secrets may be public by now.
    target.timestamp = crossJOpeningEnd(route);
    handleRegisterCrossJurisdictionSwapEntityTx(env, target, {
      type: 'registerCrossJurisdictionSwap', data: { route },
    }, { mutableFrameState: true });
    expect(target.crossJurisdictionSwaps?.has('late')).toBe(false);
    expect(readEntityFrameEventMessages(target)).toContain('❌ Cross-j swap late register blocked: too late to open its Pulls');
  });

  test('a dispute waits for the book owner, however old the order is', () => {
    const fixture = setup('route-lifetime-dispute');
    const { source, sourceUser } = fixture;
    const route = fixture.resting('remote');
    storeCrossJurisdictionRoute(source, route);
    const account = getTestAccountForWrite(source, sourceUser);
    account.disputePrepare = { startedAt: 0, readyAfter: 0, reason: 'test', pendingOrderbookRemovalIds: ['remote'] };
    source.timestamp = crossJOpeningEnd(route) + 1_000 * DAY;
    expect(collectDisputeEvidenceReadinessIssues(source, account)).toEqual(['orderbookRemovals:1']);
  });

  test('the same order id with another creation time is another order with other Pulls', () => {
    const fixture = setup('route-lifetime-reuse');
    const first = fixture.resting('again');
    const second = fixture.resting('again', LATER);
    expect(second.routeHash).not.toBe(first.routeHash);
    expect(second.sourcePull?.pullId).not.toBe(first.sourcePull?.pullId);
    expect(second.sourcePull?.fullHash).not.toBe(first.sourcePull?.fullHash);
  });

  test('a Hub keeps a bounded number of waiting intents and none from the future', () => {
    const fixture = setup('route-lifetime-intents');
    const { env, source, sourceUser } = fixture;
    const prepare = (orderId: string, createdAt?: number): boolean => {
      handlePrepareCrossJurisdictionSwapEntityTx(env, source, {
        type: 'prepareCrossJurisdictionSwap', data: { route: fixture.intent(orderId, createdAt) },
      }, { mutableFrameState: true });
      return source.crossJurisdictionSwaps?.has(orderId) ?? false;
    };
    env.state.timestamp = CREATED_AT;
    expect(prepare('far', CREATED_AT + DAY + 1)).toBe(false);
    expect(prepare('edge', CREATED_AT + DAY)).toBe(true);
    for (let index = 1; index < 18; index += 1) expect(prepare(`waiting-${index}`)).toBe(true);
    expect(prepare('one-too-many')).toBe(false);

    // An unmaterialized intent has no Pulls keeping it alive after the route ends.
    expect(wakeOf(source, 'waiting-1')).toBe(ROUTE_END);
    sweep(fixture, source, 'waiting-1', ROUTE_END);
    expect(source.crossJurisdictionSwaps?.has('waiting-1')).toBe(false);

    getTestAccountForWrite(source, sourceUser).status = 'disputed';
    expect(prepare('disputed', ROUTE_END)).toBe(false);
  });

  test('a late or wrong command about an order costs only that command', async () => {
    const fixture = setup('route-lifetime-command');
    const { env, source, sourceUser, sourceHubSigner } = fixture;
    const prepared = (orderId: string): CrossJurisdictionSwapRoute => ({ ...fixture.resting(orderId), status: 'target_prepared' });
    const materialize = (route: CrossJurisdictionSwapRoute): EntityTx =>
      ({ type: 'materializeCrossJurisdictionSwap', data: { proposerSignerId: sourceHubSigner, route } });
    const refusal = async (tx: EntityTx): Promise<string | undefined> => {
      const before = computeCanonicalEntityConsensusStateHash(source);
      const applied = await applyEntityTx(env, source, tx);
      expect(computeCanonicalEntityConsensusStateHash(applied.newState)).toBe(before);
      return applied.skippedError;
    };

    const late = prepared('late');
    const wrongAmount = { ...late, targetPull: { ...late.targetPull!, signedAmount: 1n } };
    expect(await refusal(materialize(late))).toContain('CROSS_J_MATERIALIZE_ROUTE_UNKNOWN:late');
    expect(await refusal(materialize(wrongAmount))).toContain('CROSS_J_MATERIALIZE_ROUTE_UNKNOWN:late');
    storeCrossJurisdictionRoute(source, fixture.resting('opened'));
    expect(await refusal(materialize(prepared('opened')))).toContain('CROSS_J_MATERIALIZE_INTENT_MISSING:opened');
    storeCrossJurisdictionRoute(source, fixture.intent('late', LATER));
    expect(await refusal(materialize(late))).toContain('CROSS_J_MATERIALIZE_INTENT_MISMATCH:late');

    expect(await refusal({ type: 'crossPullClose', data: { orderId: 'gone', binary: '0x' } })).toContain('CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN:gone');
    expect(await refusal({
      type: 'crossJurisdictionForceSiblingDispute',
      data: { routeId: 'gone', observedCounterpartyEntityId: fixture.targetUser },
    })).toContain('CROSS_J_SIBLING_DISPUTE_ROUTE_MISSING:gone');
    expect(await refusal({
      type: 'prepareDispute',
      data: { counterpartyEntityId: sourceUser, crossJurisdictionRouteId: 'gone', minCooldownMs: 1_000 },
    })).toContain('DISPUTE_START_CROSS_J_ROUTE_MISSING:gone');
    expect(source.accounts.get(sourceUser)?.status).toBe('active');
  });

  test('materialized Pulls that do not open the stored intent cost only their command', async () => {
    const fixture = setup('route-lifetime-pulls');
    const { env, source, sourceHubSigner } = fixture;
    const intent = fixture.intent('intent');
    handlePrepareCrossJurisdictionSwapEntityTx(env, source, {
      type: 'prepareCrossJurisdictionSwap', data: { route: intent },
    }, { mutableFrameState: true });
    const stored = source.crossJurisdictionSwaps!.get('intent')!;
    const good = buildPreparedCrossJurisdictionRoute(stored, { runtimeSeed: env.runtimeSeed!, now: CREATED_AT });
    for (const route of [
      { ...good, targetPull: { ...good.targetPull!, signedAmount: 1n } },
      { ...good, sourcePull: { ...good.sourcePull!, pullId: `0x${'ab'.repeat(32)}` } },
      { ...good, updatedAt: CREATED_AT + 30_001 },
    ]) {
      const applied = await applyEntityTx(env, source, {
        type: 'materializeCrossJurisdictionSwap', data: { proposerSignerId: sourceHubSigner, route },
      });
      expect(applied.skippedError).toContain('CROSS_J_MATERIALIZE_ROUTE_INVALID:intent');
      expect(applied.newState.crossJurisdictionSwaps?.get('intent')?.status).toBe('intent');
    }
  });

  test('no message makes an Entity keep an order from the future', async () => {
    const fixture = setup('route-lifetime-cap');
    const { env, source, target } = fixture;
    const far = fixture.resting('far', CREATED_AT + DAY + 1);
    handleRegisterCrossJurisdictionSwapEntityTx(env, target, {
      type: 'registerCrossJurisdictionSwap', data: { route: far },
    }, { mutableFrameState: true });
    expect(target.crossJurisdictionSwaps?.has('far')).toBe(false);
    expect(readEntityFrameEventMessages(target))
      .toContain('❌ Cross-j swap far register blocked: the order was created in the future');
    const admitted = await applyEntityTx(env, source, { type: 'admitCrossJurisdictionBookOrder', data: { orderId: 'far' } });
    expect(admitted.skippedError).toContain('CROSS_J_BOOK_ORDER_UNKNOWN:far');
    expect(admitted.newState.crossJurisdictionSwaps?.has('far')).toBe(false);
  });

  test('the longest order id still gets its wake', () => {
    const fixture = setup('route-lifetime-long-id');
    const { source, sourceHubSigner } = fixture;
    const orderId = 'a'.repeat(256);
    storeCrossJurisdictionRoute(source, fixture.intent(orderId));
    source.timestamp = ROUTE_END;
    const jobs = [...source.crontabState!.hooks.values()].map(hook => ({ kind: 'hook' as const, id: hook.id, dueAt: hook.triggerAt }));
    expect(jobs.map(job => job.dueAt)).toEqual([ROUTE_END]);
    assertScheduledWakeMatchesState(source, {
      type: 'scheduledWake', data: { version: 1, proposerSignerId: sourceHubSigner, dueAt: ROUTE_END, jobs },
    });
  });

  test('a user who opened an order cannot authorize it again, and only an intent is authorized', async () => {
    const fixture = setup('route-lifetime-authorize-once');
    const { env, sourceUser } = fixture;
    const sourceSigner = fixture.intent('x').sourceSignerId!;
    const user = makeState(sourceUser, sourceSigner, fixture.sourceJ, fixture.source.entityId);
    user.crontabState = initCrontab();
    user.timestamp = CREATED_AT;
    addReplica(env, user, sourceSigner);
    const authorize = (route: CrossJurisdictionSwapRoute): Promise<{ skippedError?: string; newState: EntityState }> =>
      applyEntityTx(env, user, { type: 'prepareCrossJurisdictionSwap', data: { route } });
    const { newState: authorized } = await authorize(fixture.intent('fresh'));
    expect(authorized.crossJurisdictionAuthorizations?.has('fresh')).toBe(true);
    // The Hub may never present the order, so the permission ends by the clock of the user.
    expect(authorized.crontabState?.hooks.get('cross-j-route:fresh')?.triggerAt).toBe(ROUTE_END);

    for (const status of ['resting', 'cancelled'] as const) {
      storeCrossJurisdictionRoute(user, { ...fixture.resting(status), status });
      for (const again of [fixture.intent(status), fixture.intent(status, LATER)]) {
        const applied = await authorize(again);
        expect(applied.skippedError).toContain(`CROSS_J_USER_AUTH_ALREADY_OPENED:${status}`);
        expect(applied.newState.crossJurisdictionAuthorizations?.has(status) ?? false).toBe(false);
      }
    }
    expect((await authorize({ ...fixture.intent('wrong'), status: 'resting' })).skippedError)
      .toContain('CROSS_J_USER_AUTH_INTENT_INVALID:wrong');
    expect((await authorize({ ...fixture.intent('unsigned'), targetSignerId: '' })).skippedError)
      .toContain('CROSS_J_TARGET_SIGNER_MISSING:unsigned');
  });

  test('a close or a clear that names a wrong or repeated step costs only that command', async () => {
    const fixture = setup('route-lifetime-clear');
    const { env, source, sourceUser, sourceHubSigner } = fixture;
    const close = await applyEntityTx(env, source, { type: 'crossPullClose', data: { orderId: 'forgotten', binary: '0x' } });
    expect(close.skippedError).toContain('CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN:forgotten');

    const route = fixture.resting('clear');
    const clear: EntityTx = {
      type: 'materializeCrossJurisdictionClear',
      data: { orderId: 'clear', proposerSignerId: sourceHubSigner, binary: '0x' },
    };
    putSourcePull(fixture, route);
    const filled = { ...route, status: 'clear_requested', cumulativeFillRatio: 32_768 } as const;
    for (const [stored, code, binary = '0x'] of [
      [{ ...route, status: 'clearing' }, 'INTENT_MISSING'],
      [fixture.intent('clear', LATER), 'INTENT_MISSING'],
      [filled, 'RATIO_MISMATCH'],
      [filled, 'BINARY_INVALID', '0xff'],
    ] as const) {
      storeCrossJurisdictionRoute(source, stored as CrossJurisdictionSwapRoute);
      const before = computeCanonicalEntityConsensusStateHash(source);
      const applied = await applyEntityTx(env, source, { ...clear, data: { ...clear.data, binary } });
      expect(applied.skippedError).toContain(`CROSS_J_CLEAR_MATERIALIZE_${code}:clear`);
      expect(computeCanonicalEntityConsensusStateHash(applied.newState)).toBe(before);
    }
    expect(source.accounts.get(sourceUser)?.status).toBe('active');
  });

  test('a dispute names an order only while the Account holds its Pull', async () => {
    const fixture = setup('route-lifetime-dispute-pull');
    const { env, source, sourceUser } = fixture;
    const route: CrossJurisdictionSwapRoute = { ...fixture.resting('early'), status: 'target_prepared' };
    storeCrossJurisdictionRoute(source, route);
    for (const type of ['prepareDispute', 'disputeStart'] as const) {
      const applied = await applyEntityTx(env, source, {
        type, data: { counterpartyEntityId: sourceUser, crossJurisdictionRouteId: 'early' },
      });
      expect(applied.skippedError).toContain('DISPUTE_START_CROSS_J_PULL_NOT_COMMITTED:early');
      expect(applied.newState.accounts.get(sourceUser)?.status).toBe('active');
    }
  });

  test('an order that waits for its Pulls keeps its place after the Pulls were prepared', () => {
    const fixture = setup('route-lifetime-prepared');
    const { env, source } = fixture;
    env.state.timestamp = CREATED_AT;
    for (let index = 0; index < 18; index += 1) {
      storeCrossJurisdictionRoute(source, { ...fixture.resting(`prepared-${index}`), status: 'target_prepared' });
    }
    handlePrepareCrossJurisdictionSwapEntityTx(env, source, {
      type: 'prepareCrossJurisdictionSwap', data: { route: fixture.intent('one-too-many') },
    }, { mutableFrameState: true });
    expect(source.crossJurisdictionSwaps?.has('one-too-many')).toBe(false);
  });

  test('a user can prepare a dispute without waiting for either hub to remove the order', async () => {
    const fixture = setup('route-lifetime-user-dispute');
    const { env, sourceUser } = fixture;
    const sourceHub = fixture.source.entityId;
    const opened = fixture.resting('resting');
    // On the lower chain id the target Hub keeps the book.
    const bookOnTarget = { ...opened.target, jurisdiction: `stack:1:0x${'01'.repeat(20)}` };
    for (const target of [opened.target, bookOnTarget]) {
      const order: CrossJurisdictionSwapRoute = {
        ...buildPreparedCrossJurisdictionRoute(
          { ...fixture.intent('resting'), target }, { runtimeSeed: env.runtimeSeed!, now: CREATED_AT }),
        status: 'resting',
      };
      const user = makeState(sourceUser, order.sourceSignerId!, fixture.sourceJ, sourceHub);
      user.crontabState = initCrontab();
      user.timestamp = CREATED_AT;
      storeCrossJurisdictionRoute(user, order);
      const account = getTestAccountForWrite(user, sourceHub);
      putTestCrossPull(account, order);
      markPeerSigned(account);
      const { newState, outputs, skippedError } = await applyEntityTx(env, user, {
        type: 'prepareDispute', data: { counterpartyEntityId: sourceHub, minCooldownMs: 1 },
      });
      expect(skippedError).toBeUndefined();
      expect(newState.accounts.get(sourceHub)?.status).toBe('dispute_preparing');
      expect(outputs).toEqual([]);
      const prepared = newState.accounts.get(sourceHub)!;
      expect(collectDisputeEvidenceReadinessIssues(newState, prepared)).toEqual(['cooldown:1ms']);
      newState.timestamp += 1;
      expect(collectDisputeEvidenceReadinessIssues(newState, prepared)).toEqual([]);
    }
  });
});
