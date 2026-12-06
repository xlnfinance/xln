import { describe, expect, test } from 'bun:test';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import { ethers } from 'ethers';

import { applyEntityTx } from '../../../entity/tx/apply';
import { getPullLockAdmissionError } from '../../../account/tx/handlers/settlement/pull';
import {
  buildCrossJurisdictionPullBinding,
  buildPreparedCrossJurisdictionRoute,
} from '../../../extensions/cross-j/index';
import { crossJurisdictionPullBindingError } from '../../../extensions/cross-j/pull-binding';
import { validatePreparedCrossJurisdictionRoute } from '../../../extensions/cross-j/prepared-route';
import { TIMING } from '../../../config/constants';
import { validateCrossJurisdictionLocalBinding } from '../../../entity/tx/j-events-htlc/cross-jurisdiction-helpers';
import { createEmptyEnv } from '../../../runtime';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import {
  addr,
  entity,
  installJurisdictions,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  partialBinary,
  getTestAccountForWrite,
  putTestAccountDelta,
  putTestAccountPull,
  putTestAccountSwapOffer,
  secret,
} from '../../helpers/cross-j';

const TEST_DISPUTE_CONFIG = { leftResponseSeconds: 10, rightResponseSeconds: 10 } as const;

const buildRoute = (
  orderId: string,
  seed: string,
  eth = makeJurisdiction('Ethereum', 1, '11', '12'),
  tron = makeJurisdiction('Tron', 2, '21', '22'),
): CrossJurisdictionSwapRoute => buildPreparedCrossJurisdictionRoute({
    orderId,
    makerEntityId: entity('01'),
    hubEntityId: entity('02'),
    sourceDisputeConfig: TEST_DISPUTE_CONFIG,
    targetDisputeConfig: TEST_DISPUTE_CONFIG,
    source: {
      jurisdiction: jref(eth),
      entityId: entity('01'),
      counterpartyEntityId: entity('02'),
      tokenId: 1,
      amount: 1_000_000_000_000_000_000n,
    },
    target: {
      jurisdiction: jref(tron),
      entityId: entity('03'),
      counterpartyEntityId: entity('04'),
      tokenId: 1,
      amount: 900_000_000_000_000_000n,
    },
    status: 'intent',
    createdAt: 1_000,
    updatedAt: 1_000,
    expiresAt: 61_000,
}, { runtimeSeed: seed, now: 1_000 });

describe('cross-jurisdiction security invariants', () => {
  test('cross-j colon orderId rejects before authorization and a valid retry still applies', async () => {
    const env = createEmptyEnv('cross-order-id');
    env.state.timestamp = 2_000;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const tron = makeJurisdiction('Tron', 2, '21', '22');
    installJurisdictions(env, eth, tron);
    const prepared = buildRoute('cross:invalid', 'cross-order-id');
    const route = { ...prepared, status: 'intent' as const, sourcePull: undefined, targetPull: undefined, routeHash: undefined,
      sourceSignerId: addr('31'), sourceHubSignerId: addr('32'),
      targetHubSignerId: addr('33'), targetSignerId: addr('34') };
    const state = makeState(route.target.counterpartyEntityId, addr('34'), tron, route.target.entityId);
    const before = state.crossJurisdictionAuthorizations?.size ?? 0;
    const rejected = await applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap', data: { route } });
    expect(rejected.skippedError).toContain('CROSS_J_ORDER_ID_INVALID');
    expect(rejected.newState).toBe(state);
    expect(rejected.outputs).toEqual([]);
    expect(rejected.accountTxs ?? []).toEqual([]);
    expect(state.crossJurisdictionAuthorizations?.size ?? 0).toBe(before);
    const valid = await applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap',
      data: { route: { ...route, orderId: 'cross-valid' } } });
    expect(valid.skippedError).toBeUndefined();
    expect(valid.newState.crossJurisdictionAuthorizations?.has('cross-valid')).toBe(true);
  });

  test('prepared route accepts bounded Runtime clock skew and rejects larger future time', () => {
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const route = buildRoute('cross-clock-skew', 'cross-clock-skew', eth);
    const state = makeState(route.source.entityId, addr('30'), eth, route.source.counterpartyEntityId);
    state.timestamp = route.updatedAt - 1;

    expect(() => validatePreparedCrossJurisdictionRoute(state, route)).not.toThrow();
    expect(() => validatePreparedCrossJurisdictionRoute(state, {
      ...route,
      updatedAt: state.timestamp + TIMING.TIMESTAMP_DRIFT_MS + 1,
    })).toThrow('CROSS_J_PREPARED_TIMESTAMP_FUTURE');
  });

  test('route preparation rejects missing signed response clocks without defaults', () => {
    const route = buildRoute('cross-clock-required', 'cross-clock-required');
    const { sourceDisputeConfig: _source, ...withoutSourceClock } = route;
    expect(() => buildPreparedCrossJurisdictionRoute(
      withoutSourceClock as CrossJurisdictionSwapRoute,
      { runtimeSeed: 'cross-clock-required', now: 1_000 },
    )).toThrow('ACCOUNT_DISPUTE_CONFIG_INVALID');
  });

  test('local binding rejects display-name stack ref collision with wrong local stack', () => {
    const env = createEmptyEnv('cross-local-stack-name-collision');
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const wrongLocal = {
      ...makeJurisdiction('Wrong Local', 9, '99', '98'),
      name: jref(eth),
    };
    installJurisdictions(env, eth, wrongLocal);
    const route = buildRoute('cross-local-stack-name-collision', 'cross-local-stack-name-collision', eth);
    const state = makeState(route.source.entityId, addr('31'), wrongLocal, route.source.counterpartyEntityId);

    const error = validateCrossJurisdictionLocalBinding(env, state, route);

    expect(error).toContain('does not match local jurisdiction');
  });

  test('source clear fails if account offer route hash diverges from entity route', async () => {
    const env = createEmptyEnv('cross-clear-route-mismatch');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('01');
    const sourceHub = entity('02');
    const state = makeState(sourceHub, addr('32'), eth, sourceUser);
    const route = {
      ...buildRoute('cross-clear-route-mismatch', 'cross-clear-route-mismatch'),
      status: 'partially_filled' as const,
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
      filledSourceAmount: 500_000_000_000_000_000n,
      filledTargetAmount: 450_000_000_000_000_000n,
    };
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const account = getTestAccountForWrite(state, sourceUser);
    putTestAccountSwapOffer(account, {
      offerId: route.orderId,
      giveTokenId: route.source.tokenId,
      giveAmount: route.source.amount,
      wantTokenId: route.target.tokenId,
      wantAmount: route.target.amount,
      maxFee: 0n,
      minNetReceive: route.target.amount,
      makerIsLeft: account.state.leftEntity === sourceUser,
      createdHeight: 1,
      crossJurisdiction: { ...route, routeHash: secret('ff') },
    });

    await expect(applyEntityTx(env, state, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: route.orderId, cancelRemainder: true },
    })).rejects.toThrow('CROSS_J_ROUTE_HASH_MISMATCH');
  });

  test('peer cross-J route failures are typed rejects at the receiving hub', async () => {
    // Each of these used to throw haltRuntimeFailure inside a sibling's
    // runtimeOutput and halt the receiving hub. The applied tx is now skipped
    // with a typed reject, which evicts the whole runtimeOutput.
    const env = createEmptyEnv('cross-peer-route-rejects');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const route = buildRoute('cross-peer-route-rejects', 'cross-peer-route-rejects', eth);

    const notOwner = makeState(entity('09'), addr('39'), eth, entity('01'));
    const admit = await applyEntityTx(env, notOwner, {
      type: 'admitCrossJurisdictionBookOrder',
      data: { route },
    });
    expect(admit.skippedError).toContain('CROSS_J_BOOK_ADMIT_WRONG_OWNER');

    const sourceHub = makeState(entity('02'), addr('33'), eth, entity('01'));
    if (!route.targetPull) throw new Error('test target Pull missing');
    const badDeadline = await applyEntityTx(env, sourceHub, {
      type: 'admitCrossJurisdictionBookOrder',
      data: { route: { ...route, targetPull: { ...route.targetPull, deadline: route.targetPull.deadline - 1 } } },
    });
    expect(badDeadline.skippedError).toContain('CROSS_J_DEADLINE_ORDER');
    const ack = await applyEntityTx(env, sourceHub, {
      type: 'crossJurisdictionBookOrderRemoved',
      data: {
        orderId: route.orderId,
        sourceEntityId: entity('01'),
        sourceAccountId: entity('01'),
        route,
        removedAt: 2_000,
      },
    });
    expect(ack.skippedError).toContain('CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING');

    const materialize = await applyEntityTx(env, sourceHub, {
      type: 'materializeCrossJurisdictionSwap',
      data: { proposerSignerId: addr('44'), route },
    });
    expect(materialize.skippedError).toContain('CROSS_J_MATERIALIZE_PROPOSER_INVALID');
  });

  test('source clear throws on corrupted committed route without pull commitments', async () => {
    const env = createEmptyEnv('cross-clear-corrupt-route');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('01');
    const sourceHub = entity('02');
    const state = makeState(sourceHub, addr('33'), eth, sourceUser);
    const route = {
      ...buildRoute('cross-clear-corrupt-route', 'cross-clear-corrupt-route'),
      status: 'partially_filled' as const,
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
      filledSourceAmount: 500_000_000_000_000_000n,
      filledTargetAmount: 450_000_000_000_000_000n,
    } as any;
    delete route.sourcePull;
    state.crossJurisdictionSwaps?.set(route.orderId, route);

    await expect(applyEntityTx(env, state, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: route.orderId, cancelRemainder: true },
    })).rejects.toThrow('CROSS_J_DEADLINE_ORDER');
  });

  test('target-side prepareDispute drafts through exact hanko preflight when optional pull arguments are unavailable', async () => {
    const env = createEmptyEnv('cross-target-dispute-needs-source-args');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const tron = makeJurisdiction('Tron', 2, '21', '22');
    const route = buildRoute('cross-target-dispute-needs-source-args', 'cross-target-dispute-needs-source-args');
    const state = makeState(route.target.counterpartyEntityId, addr('41'), tron, route.target.entityId);
    const account = getTestAccountForWrite(state, route.target.entityId);
    putTestAccountPull(account, route.targetPull!.pullId, {
      pullId: route.targetPull!.pullId,
      tokenId: route.targetPull!.tokenId,
      amount: route.targetPull!.signedAmount,
      claimedRatio: 0,
      claimedAmount: 0n,
      fullHash: route.targetPull!.fullHash,
      partialRoot: route.targetPull!.partialRoot, deadline: route.targetPull!.deadline,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    state.crossJurisdictionSwaps?.set(route.orderId, route);

    const result = await applyEntityTx(env, state, {
      type: 'prepareDispute',
      data: { counterpartyEntityId: route.target.entityId },
    });

    expect(result.newState.jBatchState?.batch.disputeStarts).toHaveLength(0);
    expect(readEntityFrameEventMessages(result.newState).at(-1)).toContain('Missing counterparty dispute hanko');
  });

  test('target-side prepareDispute preserves pull arguments through normal hanko preflight', async () => {
    const env = createEmptyEnv('cross-target-dispute-with-source-args');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const tron = makeJurisdiction('Tron', 2, '21', '22');
    const route = buildRoute('cross-target-dispute-with-source-args', 'cross-target-dispute-with-source-args');
    const state = makeState(route.target.counterpartyEntityId, addr('42'), tron, route.target.entityId);
    const account = getTestAccountForWrite(state, route.target.entityId);
    putTestAccountPull(account, route.targetPull!.pullId, {
      pullId: route.targetPull!.pullId,
      tokenId: route.targetPull!.tokenId,
      amount: route.targetPull!.signedAmount,
      claimedRatio: 0,
      claimedAmount: 0n,
      fullHash: route.targetPull!.fullHash,
      partialRoot: route.targetPull!.partialRoot, deadline: route.targetPull!.deadline,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const pullArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)'],
      [{ swapFills: [], secrets: [] }],
    );
    const starterInitialArguments = ethers.AbiCoder.defaultAbiCoder().encode(['bytes[]'], [[pullArgs]]);

    const result = await applyEntityTx(env, state, {
      type: 'prepareDispute',
      data: { counterpartyEntityId: route.target.entityId, starterInitialArguments },
    });

    expect(readEntityFrameEventMessages(result.newState).at(-1)).toContain('Missing counterparty dispute hanko');
  });

  test('hub rejects a pulls-attached prepare arriving outside the proposer lane', async () => {
    // The certified user lane may carry prepareCrossJurisdictionSwap, but a
    // route with pulls attached is proposer-only material: accepting it would
    // lock hub-collateral pulls whose ladder secrets the hub runtime never
    // derived. The rejection is soft (mesh survives an attacker replaying it),
    // stores nothing, and emits no register outputs.
    const env = createEmptyEnv('cross-user-lane-injection');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const tron = makeJurisdiction('Tron', 2, '21', '22');
    installJurisdictions(env, eth, tron);
    const route = buildRoute('cross-user-lane-injection', 'cross-user-lane-injection');
    const state = makeState(route.source.counterpartyEntityId, addr('55'), eth, route.source.entityId);

    const result = await applyEntityTx(env, state, {
      type: 'prepareCrossJurisdictionSwap',
      data: { route },
    });

    expect(result.newState.crossJurisdictionSwaps?.has(route.orderId) ?? false).toBe(false);
    expect(result.outputs).toEqual([]);
    expect(readEntityFrameEventMessages(result.newState).at(-1)).toContain('proposer lane');
  });

  test('cross_pull_lock binds payer direction, amount, and tokenId to route at Account layer', () => {
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const tron = makeJurisdiction('Tron', 2, '21', '22');
    const prepared = buildRoute('cross-pull-account-binding', 'cross-pull-account-binding', eth, tron);
    const resting: CrossJurisdictionSwapRoute = { ...prepared, status: 'resting' };
    const account = makeAccount(resting.source.entityId, resting.source.counterpartyEntityId, eth);
    putTestAccountDelta(account, {
      tokenId: 1,
      collateral: 5_000_000_000_000_000_000n,
      ondelta: 5_000_000_000_000_000_000n,
      offdelta: 0n,
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
      leftHold: 0n,
      rightHold: 0n,
      leftAllowance: 0n,
      rightAllowance: 0n,
    });
    const binding = buildCrossJurisdictionPullBinding(resting, 'source');
    const sourcePull = resting.sourcePull!;
    const makePullTx = (route: CrossJurisdictionSwapRoute, tokenId = route.sourcePull!.tokenId, amount = route.sourcePull!.signedAmount) => ({
      type: 'cross_pull_lock' as const,
      data: {
        pullId: route.sourcePull!.pullId,
        tokenId,
        amount,
        deadline: route.sourcePull!.deadline,
        fullHash: route.sourcePull!.fullHash,
        partialRoot: route.sourcePull!.partialRoot,
        crossJurisdiction: binding,
        crossJurisdictionRoute: route,
      },
    });

    expect(getPullLockAdmissionError(account.state, makePullTx(resting))).toBeNull();

    const flippedSignRoute: CrossJurisdictionSwapRoute = {
      ...resting,
      sourcePull: { ...sourcePull, signedAmount: -sourcePull.signedAmount },
    };
    expect(getPullLockAdmissionError(account.state, makePullTx(flippedSignRoute)))
      .toBe('Cross-j pull signedAmount does not match route');

    const inflatedAmountRoute: CrossJurisdictionSwapRoute = {
      ...resting,
      sourcePull: { ...sourcePull, amount: sourcePull.amount + 1n },
    };
    expect(getPullLockAdmissionError(account.state, makePullTx(inflatedAmountRoute)))
      .toBe('Cross-j pull amount does not match route');

    const wrongTokenRoute: CrossJurisdictionSwapRoute = {
      ...resting,
      sourcePull: { ...sourcePull, tokenId: 2 },
    };
    expect(getPullLockAdmissionError(account.state, makePullTx(wrongTokenRoute, 2)))
      .toBe('Cross-j pull tokenId does not match route');

    const nullTokenRoute = {
      ...resting,
      source: { ...resting.source, tokenId: 0 },
      sourcePull: { ...sourcePull, tokenId: null },
    } as unknown as CrossJurisdictionSwapRoute;
    expect(crossJurisdictionPullBindingError(nullTokenRoute))
      .toBe('Cross-j pull tokenId does not match route');

    const malformedAmountRoute = {
      ...resting,
      sourcePull: { ...sourcePull, amount: 'not-a-bigint' },
    } as unknown as CrossJurisdictionSwapRoute;
    expect(crossJurisdictionPullBindingError(malformedAmountRoute))
      .toBe('Cross-j pull amount does not match route');

    const zeroAmountRoute: CrossJurisdictionSwapRoute = {
      ...resting,
      source: { ...resting.source, amount: 0n },
      sourcePull: { ...sourcePull, amount: 0n, signedAmount: 0n },
    };
    expect(crossJurisdictionPullBindingError(zeroAmountRoute))
      .toBe('Cross-j pull amount does not match route');

    const selfLegRoute: CrossJurisdictionSwapRoute = {
      ...resting,
      source: { ...resting.source, counterpartyEntityId: resting.source.entityId },
    };
    expect(crossJurisdictionPullBindingError(selfLegRoute))
      .toBe('Cross-j pull signedAmount does not match route');
  });
});
