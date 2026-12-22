import { describe, expect, test } from 'bun:test';

import {
  buildCrossJurisdictionCloseProof,
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  cloneCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
} from '../../../extensions/cross-j';
import { committedCrossJSourceResponseWindowMs } from '../../../extensions/cross-j/prepared-route';
import {
  EntityCollectionCandidateMap,
  PersistentEntityCollectionMap,
} from '../../../entity/state/persistent-collection-map';
import { queueCrossJurisdictionSiblingDisputeFanout } from '../../../entity/tx/j-events-htlc';
import { handleCrossJurisdictionForceSiblingDisputeEntityTx } from '../../../entity/tx/handlers/cross-j/force-sibling-dispute';
import { handleMaterializeCrossJurisdictionClearEntityTx } from '../../../entity/tx/handlers/cross-j/clear';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { createEmptyEnv } from '../../../runtime';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../entity/types';
import {
  addReplica,
  addr,
  entity,
  getTestAccountForWrite,
  jref,
  makeJurisdiction,
  makeState,
  putTestAccountPull,
  registerTestSigner,
} from '../../helpers/cross-j';

const baseRoute = (
  orderId: string,
  parties: {
    sourceUser: string;
    sourceHub: string;
    targetHub: string;
    targetUser: string;
    sourceSigner: string;
    targetSigner: string;
    sourceHubSigner: string;
    targetHubSigner: string;
  },
): CrossJurisdictionSwapRoute => ({
  orderId,
  makerEntityId: parties.sourceUser,
  hubEntityId: parties.sourceHub,
  sourceSignerId: parties.sourceSigner,
  targetSignerId: parties.targetSigner,
  sourceHubSignerId: parties.sourceHubSigner,
  targetHubSignerId: parties.targetHubSigner,
  source: {
    jurisdiction: 'eth',
    entityId: parties.sourceUser,
    counterpartyEntityId: parties.sourceHub,
    tokenId: 1,
    amount: 100n,
  },
  sourceDisputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 3_600 },
  target: {
    jurisdiction: 'base',
    entityId: parties.targetHub,
    counterpartyEntityId: parties.targetUser,
    tokenId: 1,
    amount: 90n,
  },
  targetDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
  sourcePull: {
    pullId: `${orderId}:source`,
    tokenId: 1,
    amount: 100n,
    signedAmount: 100n,
    fullHash: `0x${'11'.repeat(32)}`,
    partialRoot: `0x${'22'.repeat(32)}`,
  },
  targetPull: {
    pullId: `${orderId}:target`,
    tokenId: 1,
    amount: 90n,
    signedAmount: -90n,
    fullHash: `0x${'11'.repeat(32)}`,
    partialRoot: `0x${'22'.repeat(32)}`,
  },
  status: 'resting',
  createdAt: 1,
  updatedAt: 1,
});

const putRoutePull = (
  state: EntityState, counterpartyId: string, route: CrossJurisdictionSwapRoute, leg: 'source' | 'target',
): void => {
  const pull = leg === 'source' ? route.sourcePull! : route.targetPull!;
  putTestAccountPull(getTestAccountForWrite(state, counterpartyId), pull.pullId, {
    pullId: pull.pullId, tokenId: pull.tokenId, amount: pull.signedAmount, claimedRatio: 0, deadline: 61,
    fullHash: pull.fullHash, partialRoot: pull.partialRoot, createdHeight: 0, createdTimestamp: 1,
  });
};

describe('cross-j sibling dispute fanout', () => {
  test('dispute start cancels a touching raw intent before either Pull is locked', () => {
    const parties = {
      sourceUser: entity('41'),
      sourceHub: entity('42'),
      targetHub: entity('43'),
      targetUser: entity('44'),
      sourceSigner: addr('71'),
      targetSigner: addr('72'),
      sourceHubSigner: addr('73'),
      targetHubSigner: addr('74'),
    };
    const state = makeState(
      parties.sourceHub,
      parties.sourceHubSigner,
      makeJurisdiction('Ethereum', 1, '11', '12'),
      parties.sourceUser,
    );
    const route = baseRoute('raw-intent-dispute-start', parties);
    delete route.sourcePull;
    delete route.targetPull;
    route.status = 'intent';
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    const outputs: EntityInput[] = [];

    expect(queueCrossJurisdictionSiblingDisputeFanout(
      state,
      outputs,
      parties.sourceUser,
      9,
    )).toBe(0);
    expect(route.status).toBe('cancelled');
    expect(outputs).toEqual([]);
  });

  test('dispute-started-with-committed-intent-route-does-not-throw', () => {
    const parties = {
      sourceUser: entity('45'),
      sourceHub: entity('46'),
      targetHub: entity('47'),
      targetUser: entity('48'),
      sourceSigner: addr('75'),
      targetSigner: addr('76'),
      sourceHubSigner: addr('77'),
      targetHubSigner: addr('78'),
    };
    const state = makeState(
      parties.sourceHub,
      parties.sourceHubSigner,
      makeJurisdiction('Ethereum', 1, '11', '12'),
      parties.sourceUser,
    );
    const route = baseRoute('committed-intent-dispute-start', parties);
    delete route.sourcePull;
    delete route.targetPull;
    route.status = 'intent';
    // The raw intent exactly as a committed Entity frame leaves it: a sealed
    // radix leaf under the next frame's candidate overlay.
    const committed = PersistentEntityCollectionMap.from(new Map([[route.orderId, route]]));
    const routes = new EntityCollectionCandidateMap(committed, cloneCrossJurisdictionRoute);
    state.crossJurisdictionSwaps = routes;
    expect(Object.isFrozen(routes.get(route.orderId))).toBe(true);
    const outputs: EntityInput[] = [];

    expect(queueCrossJurisdictionSiblingDisputeFanout(
      state,
      outputs,
      parties.sourceUser,
      9,
    )).toBe(0);
    expect(routes.get(route.orderId)).toMatchObject({ status: 'cancelled', updatedAt: 1_000 });
    expect(committed.get(route.orderId)?.status).toBe('intent');
    expect(outputs).toEqual([]);
  });

  test('target-user DisputeStarted fans out to the source-user sibling lane', () => {
    const parties = {
      sourceUser: entity('51'),
      sourceHub: entity('52'),
      targetHub: entity('53'),
      targetUser: entity('54'),
      sourceSigner: addr('81'),
      targetSigner: addr('82'),
      sourceHubSigner: addr('83'),
      targetHubSigner: addr('84'),
    };
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const state = makeState(parties.targetUser, parties.targetSigner, eth, parties.targetHub);
    const route = baseRoute('fanout-target', parties);
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    const outputs: EntityInput[] = [];
    const count = queueCrossJurisdictionSiblingDisputeFanout(
      state,
      outputs,
      parties.targetHub,
      9,
    );
    expect(count).toBe(1);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.entityId).toBe(parties.sourceUser.toLowerCase());
    expect(outputs[0]?.entityTxs?.[0]).toEqual({
      type: 'crossJurisdictionForceSiblingDispute',
      data: {
        routeId: route.orderId,
        observedCounterpartyEntityId: parties.targetHub.toLowerCase(),
        observedAt: 9,
      },
    });
  });

  test('missing sibling signer fails loud (must-close fanout)', () => {
    const parties = {
      sourceUser: entity('51'),
      sourceHub: entity('52'),
      targetHub: entity('53'),
      targetUser: entity('54'),
      sourceSigner: addr('81'),
      targetSigner: '',
      sourceHubSigner: addr('83'),
      targetHubSigner: addr('84'),
    };
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const state = makeState(parties.sourceUser, parties.sourceSigner, eth, parties.sourceHub);
    const route = baseRoute('fanout-missing-signer', parties);
    delete route.targetSignerId;
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    const outputs: EntityInput[] = [];
    expect(() =>
      queueCrossJurisdictionSiblingDisputeFanout(state, outputs, parties.sourceHub, 9),
    ).toThrow(/CROSS_J_SIBLING_DISPUTE_SIGNER_MISSING/);
  });

  test('force-sibling handler fails loud when the route mirror is missing', async () => {
    const env = createEmptyEnv('force-sibling-missing-route');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('61');
    const sourceHub = entity('62');
    const sourceSigner = registerTestSigner(env, 'force-sibling-missing-route', 'source');
    const state = makeState(sourceUser, sourceSigner, eth, sourceHub);
    addReplica(env, state, sourceSigner);
    await expect(
      handleCrossJurisdictionForceSiblingDisputeEntityTx(env, state, {
        type: 'crossJurisdictionForceSiblingDispute',
        data: {
          routeId: 'missing-route',
          observedCounterpartyEntityId: entity('63'),
          observedAt: 1,
        },
      }),
    ).rejects.toThrow(/CROSS_J_SIBLING_DISPUTE_ROUTE_MISSING/);
  });

  test('force-sibling handler rejects observed peer that is not on the other leg', async () => {
    const env = createEmptyEnv('force-sibling-mismatch');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('61');
    const sourceHub = entity('62');
    const targetHub = entity('63');
    const targetUser = entity('64');
    const sourceSigner = registerTestSigner(env, 'force-sibling-mismatch', 'source');
    const state = makeState(sourceUser, sourceSigner, eth, sourceHub);
    addReplica(env, state, sourceSigner);
    const route = baseRoute('force-sibling-mismatch', {
      sourceUser,
      sourceHub,
      targetHub,
      targetUser,
      sourceSigner,
      targetSigner: addr('92'),
      sourceHubSigner: addr('93'),
      targetHubSigner: addr('94'),
    });
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    // Local peer is not other-leg evidence (what the broken equality check required).
    await expect(
      handleCrossJurisdictionForceSiblingDisputeEntityTx(env, state, {
        type: 'crossJurisdictionForceSiblingDispute',
        data: {
          routeId: route.orderId,
          observedCounterpartyEntityId: sourceHub,
          observedAt: 1,
        },
      }),
    ).rejects.toThrow(/CROSS_J_SIBLING_DISPUTE_OBSERVED_LEG_INVALID/);
  });

  test('force-sibling handler prepares local dispute from live fanout observed peer', async () => {
    const env = createEmptyEnv('force-sibling-prepare');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('61');
    const sourceHub = entity('62');
    const targetHub = entity('63');
    const targetUser = entity('64');
    const sourceSigner = registerTestSigner(env, 'force-sibling', 'source');
    const targetSigner = addr('92');
    const sourceHubSigner = addr('93');
    const targetHubSigner = addr('94');
    const state = makeState(sourceUser, sourceSigner, eth, sourceHub);
    addReplica(env, state, sourceSigner);
    const route = baseRoute('force-sibling-route', {
      sourceUser,
      sourceHub,
      targetHub,
      targetUser,
      sourceSigner,
      targetSigner,
      sourceHubSigner,
      targetHubSigner,
    });
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    putRoutePull(state, sourceHub, route, 'source');
    // Live fanout from target-user DisputeStarted vs targetHub sends observed=targetHub.
    const result = await handleCrossJurisdictionForceSiblingDisputeEntityTx(
      env,
      state,
      {
        type: 'crossJurisdictionForceSiblingDispute',
        data: {
          routeId: route.orderId,
          observedCounterpartyEntityId: targetHub,
          observedAt: 1,
        },
      },
    );
    const account = result.newState.accounts.get(sourceHub);
    expect(account?.status === 'dispute_preparing' || account?.status === 'disputed').toBe(true);
  });

  test('online target Hub may force-start its target Account for an offline user', async () => {
    const env = createEmptyEnv('force-sibling-hub-receiver');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const targetJ = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('61');
    const sourceHub = entity('62');
    const targetHub = entity('63');
    const targetUser = entity('64');
    const targetHubSigner = registerTestSigner(env, 'force-sibling-hub-receiver', 'target-hub');
    const state = makeState(targetHub, targetHubSigner, targetJ, targetUser);
    addReplica(env, state, targetHubSigner);
    const route = baseRoute('force-sibling-hub-route', {
      sourceUser,
      sourceHub,
      targetHub,
      targetUser,
      sourceSigner: addr('91'),
      targetSigner: addr('92'),
      sourceHubSigner: addr('93'),
      targetHubSigner,
    });
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    putRoutePull(state, targetUser, route, 'target');

    const result = await handleCrossJurisdictionForceSiblingDisputeEntityTx(
      env,
      state,
      {
        type: 'crossJurisdictionForceSiblingDispute',
        data: {
          routeId: route.orderId,
          // The source-side Hub observed on the other leg authenticates why
          // this target-side Hub must start its own bilateral clock now.
          observedCounterpartyEntityId: sourceHub,
          observedAt: 1,
        },
      },
    );

    const account = result.newState.accounts.get(targetUser);
    expect(account?.status === 'dispute_preparing' || account?.status === 'disputed').toBe(true);
  });

  test('prepare rejects a route clock that differs from the signed Account clock', () => {
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('71');
    const sourceHub = entity('72');
    const state = makeState(sourceUser, addr('a1'), eth, sourceHub);
    const account = getTestAccountForWrite(state, sourceHub);
    account.state.disputeConfig = { leftResponseSeconds: 10, rightResponseSeconds: 11 };
    const route = baseRoute('delay-mismatch', {
      sourceUser,
      sourceHub,
      targetHub: entity('73'),
      targetUser: entity('74'),
      sourceSigner: addr('a1'),
      targetSigner: addr('a2'),
      sourceHubSigner: addr('a3'),
      targetHubSigner: addr('a4'),
    });
    expect(() => committedCrossJSourceResponseWindowMs(state, route)).toThrow(
      /CROSS_J_PREPARED_SOURCE_ACCOUNT_CLOCK_MISMATCH/,
    );
  });

  test('materializeCrossJurisdictionClear refuses to disclose binary while source Account is disputed', () => {
    const parties = {
      sourceUser: entity('81'),
      sourceHub: entity('82'),
      targetHub: entity('83'),
      targetUser: entity('84'),
      sourceSigner: addr('b1'),
      targetSigner: addr('b2'),
      sourceHubSigner: addr('b3'),
      targetHubSigner: addr('b4'),
    };
    const runtimeSeed = 'cross-j-disputed-clear';
    const env = createEmptyEnv(runtimeSeed);
    const source = makeJurisdiction('Ethereum', 1, '11', '12');
    const state = makeState(parties.sourceHub, parties.sourceHubSigner, source, parties.sourceUser);
    const intent = baseRoute('disputed-clear-guard', parties);
    delete intent.sourcePull;
    delete intent.targetPull;
    intent.source.jurisdiction = jref(source);
    intent.target.jurisdiction = jref(makeJurisdiction('Base', 8453, '21', '22'));
    intent.status = 'intent';
    intent.expiresAt = 61_000;
    const route = buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed, now: state.timestamp });
    route.status = 'clear_requested';
    route.cumulativeFillRatio = 65_535;
    const pull = route.sourcePull;
    if (!pull) throw new Error('TEST_SOURCE_PULL_MISSING');
    state.crossJurisdictionSwaps = PersistentEntityCollectionMap.from(new Map([[route.orderId, route]]));
    const privateSeed = deriveCrossJurisdictionPrivateSeed(runtimeSeed, route);
    const { binary } = buildCrossJurisdictionPullReveal(route, 65_535, privateSeed);
    const proof = buildCrossJurisdictionCloseProof(route, binary);
    const materialize = () => handleMaterializeCrossJurisdictionClearEntityTx(env, state, {
      type: 'materializeCrossJurisdictionClear',
      data: { orderId: route.orderId, proposerSignerId: parties.sourceHubSigner, binary, proof },
    });

    getTestAccountForWrite(state, parties.sourceUser).status = 'disputed';
    expect(materialize).toThrow('CROSS_J_CLEAR_MATERIALIZE_SOURCE_PULL_MISSING');
    putTestAccountPull(getTestAccountForWrite(state, parties.sourceUser), pull.pullId, {
      pullId: pull.pullId,
      tokenId: pull.tokenId,
      amount: pull.signedAmount,
      claimedRatio: 0,
      deadline: pull.deadline,
      fullHash: pull.fullHash,
      partialRoot: pull.partialRoot,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    const result = materialize();
    expect(result.accountTxs).toEqual([]);
    expect(result.outputs).toEqual([]);

    // TS/Rust parity (quorum f511925bb): disputed accounts do not emit derived
    // cross_j_source_claim wakeups until both kernels implement the same rule.
    const due = collectDerivedDeadlines(state);
    expect(due.some(item => item.type === 'cross_j_source_claim' && item.data.accountId === parties.sourceUser)).toBe(false);

    getTestAccountForWrite(state, parties.sourceUser).mempool.push({
      type: 'cross_pull_close',
      data: { pullId: pull.pullId, binary, proof },
    });
    expect(materialize).toThrow('CROSS_J_CLEAR_MATERIALIZE_ALREADY_QUEUED');
  });
});
