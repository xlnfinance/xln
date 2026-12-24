import { aggregateMarketSnapshots } from '../../../node/network/relay/market/aggregate';
import { decodeMarketSnapshotPayload } from '../../../node/network/relay/market/wire';
import { expect, test } from 'bun:test';

import {
  createMarketMakerServerState,
  getMarketMakerHealth as getServerMarketMakerHealth,
} from '../../../node/api/server/health/market-maker';
import { buildDefaultEntitySwapPairs, getTokenInfo } from '../../../account/utils';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { handleSwapOffer } from '../../../account/tx/handlers/swap/offer/index';
import { deriveSameOrderbookMaterialization } from '../../../entity/tx/handlers/account/orderbook/helpers';
import { buildMarketSnapshotForReplica } from '../../../node/network/relay/market/snapshot';
import { applyCommand, createBook } from '../../../books/swap';
import { markWorkingOrderbookOffer } from '../../../books/swap/swap-execution';
import { submitMarketMakerBootstrapCrossQuotes } from '../../../node/orchestrator/market-maker/node/mm-node-run';
import {
  buildMarketMakerBootstrapFingerprint,
  buildMarketMakerCrossHealth,
  buildMarketMakerCrossPlanSummary,
  getMarketMakerHealth as getRuntimeMarketMakerHealth,
} from '../../../node/orchestrator/market-maker/node/mm-node-health';
import {
  MARKET_MAKER_LEVELS_PER_SIDE,
  buildMarketMakerCrossOfferSpecs,
  buildMarketMakerOfferSpecs,
  cancelMarketMakerCrossOrders,
  deriveMarketMakerCrossLevelPriceTicks,
  hasFinalizedMarketMakerCrossOffer,
  listMarketMakerQuotablePairs,
  listUnwantedMarketMakerCrossOrders,
  readVisibleHubProfiles,
  resolvedArgs as marketMakerArgs,
  type MarketMakerEntityContext,
  type MarketMakerHealth,
  type MarketMakerHubProfile,
  type MarketMakerTokenIdsByContext,
} from '../../../node/orchestrator/market-maker/node/mm-node-core';
import { parseConfiguredPeerIdentities } from '../../../node/orchestrator/mesh/hub-mesh-peers';
import { safeStringify } from '../../../protocol/serialization';
import { getBootstrapCreditAmount, HUB_DEFAULT_MIN_TRADE_SIZE } from '../../../node/orchestrator/mesh/mesh-common';
import { createEmptyEnv } from '../../../runtime';
import type { AccountReplica, SwapOffer } from '../../../types/account';
import type { EntityReplica } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import { createDefaultDelta } from '../../../account/state/delta';
import { beginAccountStateDraft } from '../../../account/state/account-state-draft';
import {
  PersistentAccountStateMap,
} from '../../../account/state/persistent-state-map';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { LIMITS } from '../../../config/constants';
import { makeAccount as makeCanonicalAccount, putTestAccountPull, registerTestSigner } from '../../helpers/cross-j';
import { buildCrossJurisdictionPullBinding, deriveCrossJurisdictionRouteHash, signedCrossJurisdictionAmountForBeneficiary } from '../../../extensions/cross-j';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

const entity = (byte: string): string => `0x${byte.repeat(32)}`;
const addr = (byte: string): string => `0x${byte.repeat(20)}`;
const stackRef = (chainId: number, byte: string): string => `stack:${chainId}:${addr(byte)}`;

test('default market maker depth fits every quote leg and aggregate hold inside bootstrap credit', () => {
  const hubIds = ['0x0000000000000000000000000000000000abcdef'];
  const tokenIds = [1, 2, 3];
  const specsByShard = buildDefaultEntitySwapPairs(tokenIds).map((_, pairIndex) =>
    buildMarketMakerOfferSpecs(hubIds, tokenIds, pairIndex));
  const specs = specsByShard.flat();

  expect(specs).toHaveLength(60);
  const offersByPairSide = new Map<string, number>();
  for (const spec of specs) {
    const side = spec.giveTokenId < spec.wantTokenId ? 'ask' : 'bid';
    const key = `${spec.pairId}:${side}`;
    offersByPairSide.set(key, (offersByPairSide.get(key) ?? 0) + 1);
  }
  expect(Array.from(offersByPairSide.values())).toEqual([10, 10, 10, 10, 10, 10]);
  for (const shard of specsByShard) {
    expect(shard.length).toBeLessThanOrEqual(LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS);
    const aggregateGiveByToken = new Map<number, bigint>();
    for (const spec of shard) {
      expect(spec.giveAmount).toBeLessThanOrEqual(getBootstrapCreditAmount(spec.giveTokenId));
      expect(spec.wantAmount).toBeLessThanOrEqual(getBootstrapCreditAmount(spec.wantTokenId));
      aggregateGiveByToken.set(
        spec.giveTokenId,
        (aggregateGiveByToken.get(spec.giveTokenId) ?? 0n) + spec.giveAmount,
      );
    }
    for (const [tokenId, aggregateGive] of aggregateGiveByToken) {
      expect(aggregateGive).toBeLessThanOrEqual(getBootstrapCreditAmount(tokenId));
    }
  }
});

test('market maker server health treats absent cross topology as neutral', () => {
  const state = createMarketMakerServerState();
  state.entityId = 'mm';
  state.targetHubIds = ['hub'];
  state.tokenIds = [1, 2, 3];

  const health = getServerMarketMakerHealth({} as RuntimeReplica, state, () => null);

  expect(health.cross.applicable).toBe(false);
  expect(health.cross.ok).toBe(true);
  expect(health.cross.expectedRoutes).toBe(0);
  expect(health.cross.routes).toEqual([]);
});

test('market maker server health is ready with one committed offer per pair before full depth', () => {
  const state = createMarketMakerServerState();
  state.entityId = 'mm';
  state.targetHubIds = ['0x0000000000000000000000000000000000abcdef'];
  state.tokenIds = [1, 2, 3];

  const account = {
    state: { swapOffers: new Map([
      ['mm-abcdef-2-1-ask-1', {}],
      ['mm-abcdef-1-3-ask-1', {}],
      ['mm-abcdef-2-3-ask-1', {}],
    ]) },
    currentHeight: 1,
    mempool: [],
    pendingFrame: null,
  };
  const health = getServerMarketMakerHealth({} as RuntimeReplica, state, () => account as any);

  expect(health.ok).toBe(true);
  expect(health.hubs[0]?.ready).toBe(true);
  expect(health.hubs[0]?.depthReady).toBe(false);
  expect(health.hubs[0]?.pairs.map(pair => ({
    pairId: pair.pairId,
    offers: pair.offers,
    ready: pair.ready,
    depthReady: pair.depthReady,
  }))).toEqual([
    { pairId: '1/2', offers: 1, ready: true, depthReady: false },
    { pairId: '1/3', offers: 1, ready: true, depthReady: false },
    { pairId: '2/3', offers: 1, ready: true, depthReady: false },
  ]);
});

test('market maker server health reports depthReady at full configured depth', () => {
  const state = createMarketMakerServerState();
  state.entityId = 'mm';
  state.targetHubIds = ['0x0000000000000000000000000000000000abcdef'];
  state.tokenIds = [1, 2, 3];

  const offers = new Map<string, unknown>();
  for (const pair of buildDefaultEntitySwapPairs(state.tokenIds)) {
    const pairKey = `${pair.baseTokenId}-${pair.quoteTokenId}`;
    for (const side of ['ask', 'bid']) {
      for (let level = 1; level <= 10; level += 1) {
        offers.set(`mm-abcdef-${pairKey}-${side}-${level}`, {});
      }
    }
  }
  const health = getServerMarketMakerHealth({} as RuntimeReplica, state, () => ({
    state: { swapOffers: PersistentAccountStateMap.fromEntries('swapOffers', offers) },
    currentHeight: 1,
    mempool: [],
    pendingFrame: null,
  } as any));

  expect(health.ok).toBe(true);
  expect(health.expectedOffersPerPair).toBe(20);
  expect(health.expectedOffersPerHub).toBe(60);
  expect(health.hubs[0]?.depthReady).toBe(true);
});

test('market maker server health does not count pending offers as bootstrap-ready', () => {
  const state = createMarketMakerServerState();
  state.entityId = 'mm';
  state.targetHubIds = ['0x0000000000000000000000000000000000abcdef'];
  state.tokenIds = [1, 2, 3];

  const pendingOffers = [];
  for (const pair of buildDefaultEntitySwapPairs(state.tokenIds)) {
    const pairKey = `${pair.baseTokenId}-${pair.quoteTokenId}`;
    for (const side of ['ask', 'bid']) {
      for (let level = 1; level <= 10; level += 1) {
        pendingOffers.push({
          type: 'swap_offer',
          data: { offerId: `mm-abcdef-${pairKey}-${side}-${level}` },
        });
      }
    }
  }

  const health = getServerMarketMakerHealth({} as RuntimeReplica, state, () => ({
    state: { swapOffers: new Map() },
    currentHeight: 1,
    mempool: [],
    pendingFrame: {
      height: 2,
      accountTxs: pendingOffers,
    },
  } as any));

  expect(health.ok).toBe(false);
  expect(health.hubs[0]?.offers).toBe(0);
  expect(health.hubs[0]?.depthReady).toBe(false);
  expect(health.hubs[0]?.blockers).toEqual([]);
});

test('market snapshots expose order counts for aggregated price levels', () => {
  let book = createBook({ bucketWidthTicks: 1n, maxOrders: 10, stpPolicy: 0 });
  book = applyCommand(book, {
    kind: 0,
    ownerId: 'maker-a',
    orderId: 'ask-a',
    side: 1,
    tif: 0,
    postOnly: true,
    priceTicks: 4n,
    qtyLots: 10n,
  }).state;
  book = applyCommand(book, {
    kind: 0,
    ownerId: 'maker-b',
    orderId: 'ask-b',
    side: 1,
    tif: 0,
    postOnly: true,
    priceTicks: 4n,
    qtyLots: 15n,
  }).state;

  const snapshot = buildMarketSnapshotForReplica({
    state: {
      orderbookExt: { books: new Map([['cross:a/b', book]]), hubProfile: { minTradeSize: HUB_DEFAULT_MIN_TRADE_SIZE } },
      config: { jurisdiction: { chainId: 31337, depositoryAddress: addr('aa') } },
      height: 3,
      timestamp: 100,
    },
  } as any, `0x${'a'.repeat(64)}`, 'cross:a/b', 20);

  expect(snapshot.minTradeSize).toBe(HUB_DEFAULT_MIN_TRADE_SIZE.toString());
  expect(snapshot.asks).toHaveLength(1);
  expect(snapshot.asks[0]).toMatchObject({ price: '4', size: '25', total: '25', orderCount: 2 });
  const decoded = decodeMarketSnapshotPayload({ ...snapshot, pairId: '1/2' });
  const aggregate = aggregateMarketSnapshots([decoded], 20, Date.now(), new Map());
  expect(aggregate.asks[0]).toMatchObject({ price: '4', size: '25', total: '25', orderCount: 2 });
});

const makeAccount = (
  ownerEntityId: string,
  counterpartyEntityId: string,
  swapOffers: Map<string, SwapOffer> = new Map(),
): AccountReplica => {
  const account = makeCanonicalAccount(ownerEntityId, counterpartyEntityId);
  account.currentHeight = 1;
  account.state.swapOffers = PersistentAccountStateMap.fromEntries('swapOffers', swapOffers);
  return account;
};

test('five-token market maker depth remains canonical through Account and hub admission', async () => {
  const mmEntityId = entity('aa');
  const hubEntityId = entity('bb');
  const tokenIds = [1, 2, 3, 4, 5];
  const deltas = new Map<number, ReturnType<typeof createDefaultDelta>>();
  for (const tokenId of [1, 2, 3, 4, 5]) {
    const delta = createDefaultDelta(tokenId);
    delta.leftCreditLimit = getBootstrapCreditAmount(tokenId);
    delta.rightCreditLimit = getBootstrapCreditAmount(tokenId);
    deltas.set(tokenId, delta);
  }

  const quotablePairs = listMarketMakerQuotablePairs(tokenIds);
  let admittedOffers = 0;
  const rejected: string[] = [];
  for (const { samePairIndex: pairIndex } of quotablePairs) {
    const base = makeAccount(mmEntityId, hubEntityId);
    base.state.deltas = PersistentAccountStateMap.fromEntries('deltas', deltas);
    const account = beginAccountStateDraft(base).draft;
    const specs = buildMarketMakerOfferSpecs([hubEntityId], tokenIds, pairIndex);
    // One pair fills both sides up to the MM level count or the same-j cap,
    // whichever is tighter (10 levels x 2 sides under the 32-offer cap).
    expect(specs).toHaveLength(
      2 * Math.min(MARKET_MAKER_LEVELS_PER_SIDE, Math.floor(LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS / 2)),
    );
    for (const spec of specs) {
      const netAuthorization = deriveSwapNetAuthorization(spec.wantAmount, 1);
      const result = await handleSwapOffer(account, {
        type: 'swap_offer',
        data: {
          offerId: spec.offerId,
          giveTokenId: spec.giveTokenId,
          giveTokenDecimals: getTokenInfo(spec.giveTokenId).decimals,
          giveAmount: spec.giveAmount,
          wantTokenId: spec.wantTokenId,
          wantTokenDecimals: getTokenInfo(spec.wantTokenId).decimals,
          wantAmount: spec.wantAmount,
          ...netAuthorization,
          priceTicks: spec.priceTicks,
        },
      }, true, 1);
      expect(result.ok ? undefined : result.rejection.message).toBeUndefined();
      expect(result.ok).toBe(true);

      const offer = account.state.swapOffers.get(spec.offerId)!;
      expect(offer.priceTicks).toBe(spec.priceTicks);
      const working = markWorkingOrderbookOffer({
        offerId: offer.offerId,
        accountId: hubEntityId,
        makerIsLeft: offer.makerIsLeft,
        fromEntity: account.state.leftEntity,
        toEntity: account.state.rightEntity,
        createdHeight: offer.createdHeight,
        giveTokenId: offer.giveTokenId,
        giveTokenDecimals: offer.giveTokenDecimals,
        giveAmount: offer.giveAmount,
        wantTokenId: offer.wantTokenId,
        wantTokenDecimals: offer.wantTokenDecimals,
        wantAmount: offer.wantAmount,
        priceTicks: offer.priceTicks,
        timeInForce: offer.timeInForce ?? 0,
      });
      if (working.orderbookKind !== 'same-jurisdiction') {
        throw new Error(`MARKET_MAKER_SAME_CHAIN_SPEC_BECAME_CROSS_J:${spec.offerId}`);
      }
      const materialized = deriveSameOrderbookMaterialization(working, HUB_DEFAULT_MIN_TRADE_SIZE, new Set([1, 2, 3, 4, 5]));
      if (materialized.kind === 'reject') rejected.push(`${spec.offerId}:${materialized.reason}`);
    }
    admittedOffers += account.state.swapOffers.size;
    expect(account.state.swapOffers.size).toBeLessThanOrEqual(LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS);
  }

  // WETH/TRX, WETH/SUN and TRX/SUN have no price policy and stay unquoted.
  expect(quotablePairs).toHaveLength(7);
  expect(admittedOffers).toBe(140);
  expect(rejected).toEqual([]);
});

const addReplica = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
  accounts: Map<string, AccountReplica> = new Map(),
): void => {
  env.state.eReplicas.set(`${entityId}:${signerId}`, {
    entityId,
    signerId,
    entityEncPubKey: '',
    mempool: [],
    isProposer: true,
    state: {
      entityId,
      accounts,
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [signerId],
        shares: { [signerId]: 1n },
      },
    },
  } as unknown as EntityReplica);
};

const committedSameChainOffers = (hubEntityId: string, tokenIds: number[]): Map<string, SwapOffer> => {
  return new Map(buildMarketMakerOfferSpecs([hubEntityId], tokenIds).map(spec => [spec.offerId, {
    offerId: spec.offerId,
    makerIsLeft: true,
    fromEntity: 'market-maker',
    toEntity: hubEntityId,
    accountId: hubEntityId,
    createdHeight: 1,
    giveTokenId: spec.giveTokenId,
    giveAmount: spec.giveAmount,
    wantTokenId: spec.wantTokenId,
    wantAmount: spec.wantAmount,
    priceTicks: spec.priceTicks,
    timeInForce: 0,
  }]));
};

const buildBootstrapTopology = (): {
  env: RuntimeReplica;
  contexts: MarketMakerEntityContext[];
  visibleHubs: MarketMakerHubProfile[];
  tokenIdsByContext: MarketMakerTokenIdsByContext;
} => {
  const env = createEmptyEnv('market-maker-bootstrap-health');
  env.state.timestamp = 1_000;
  env.runtimeId = addr('90');
  env.quietRuntimeLogs = true;
  const hubRuntimeId = addr('91');
  const contexts: MarketMakerEntityContext[] = [
    {
      entityId: entity('10'),
      signerId: addr('10'),
      jurisdictionName: 'Arrakis',
      chainId: 31337,
      depositoryAddress: addr('11'),
      jurisdictionRef: stackRef(31337, '11'),
      samePairIndex: 0,
    },
    {
      entityId: entity('20'),
      signerId: addr('20'),
      jurisdictionName: 'Tron',
      chainId: 31338,
      depositoryAddress: addr('22'),
      jurisdictionRef: stackRef(31338, '22'),
      samePairIndex: 0,
    },
  ];
  const visibleHubs: MarketMakerHubProfile[] = [
    {
      name: 'H1 Arrakis',
      entityId: entity('30'),
      signerId: addr('30'),
      runtimeId: hubRuntimeId,
      jurisdictionName: 'Arrakis',
      chainId: 31337,
      depositoryAddress: addr('11'),
      jurisdictionRef: stackRef(31337, '11'),
    },
    {
      name: 'H1 Tron',
      entityId: entity('40'),
      signerId: addr('40'),
      runtimeId: hubRuntimeId,
      jurisdictionName: 'Tron',
      chainId: 31338,
      depositoryAddress: addr('22'),
      jurisdictionRef: stackRef(31338, '22'),
    },
  ];
  env.infrastructure.verifiedProfileRoutes = new Map([
    ...contexts.map(context => [context.entityId.toLowerCase(), {
      runtimeId: env.runtimeId,
      runtimeSignerId: context.signerId,
      runtimeEncPubKey: '',
      lastUpdated: env.state.timestamp,
    }] as const),
    ...visibleHubs.map(hub => [hub.entityId.toLowerCase(), {
      runtimeId: hubRuntimeId,
      runtimeSignerId: hub.signerId,
      runtimeEncPubKey: '',
      lastUpdated: env.state.timestamp,
    }] as const),
  ]);
  env.gossip = {
    getProfiles: () => visibleHubs.map((hub) => ({
      name: hub.name,
      entityId: hub.entityId,
      runtimeId: hub.runtimeId,
      metadata: {
        isHub: true,
        jurisdiction: {
          name: hub.jurisdictionName,
          chainId: hub.chainId,
          depositoryAddress: hub.depositoryAddress,
        },
        board: { validators: [{ signerId: hub.signerId }] },
      },
    })),
  } as RuntimeReplica['gossip'];
  const tokenIdsByContext = new Map(contexts.map(context => [context.entityId, [1, 2, 3]]));
  return { env, contexts, visibleHubs, tokenIdsByContext };
};

test('five-token jurisdiction keeps same-chain and cross depth inside one account credit', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  const sourceContext = contexts[1]!;
  const targetContext = contexts[0]!;
  const sourceHub = visibleHubs[1]!;
  const targetHub = visibleHubs[0]!;
  const sourceTokenIds = [1, 2, 3, 4, 5];
  const targetTokenIds = [1, 2, 3];
  addReplica(env, sourceContext.entityId, sourceContext.signerId);
  addReplica(env, targetContext.entityId, targetContext.signerId);
  const crossSpecs = buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    sourceTokenIds,
    targetTokenIds,
    2,
  );
  const reverseCrossSpecs = buildMarketMakerCrossOfferSpecs(
    env,
    targetContext,
    sourceContext,
    [targetHub],
    [sourceHub],
    targetTokenIds,
    sourceTokenIds,
    2,
  );
  const sameJurisdictionSpecs = buildMarketMakerOfferSpecs([sourceHub.entityId], sourceTokenIds);
  const specs = [...sameJurisdictionSpecs, ...crossSpecs];
  const aggregateGiveByToken = new Map<number, bigint>();

  // One Account carries pulls from both directed jurisdiction routes. Each
  // direction gets half of the 32-slot Account budget so reciprocal MM depth
  // remains symmetric and atomically dispute-enforceable.
  expect(crossSpecs).toHaveLength(LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS / 2);
  expect(specs).toHaveLength(
    sameJurisdictionSpecs.length + LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS / 2,
  );
  expect(crossSpecs.some(spec => (spec.crossJurisdiction?.source.tokenId ?? 0) >= 4)).toBeTrue();
  expect(reverseCrossSpecs.some(spec => (spec.crossJurisdiction?.target.tokenId ?? 0) >= 4)).toBeTrue();
  for (const spec of specs) {
    aggregateGiveByToken.set(
      spec.giveTokenId,
      (aggregateGiveByToken.get(spec.giveTokenId) ?? 0n) + spec.giveAmount,
    );
  }
  for (const [tokenId, aggregateGive] of aggregateGiveByToken) {
    expect(aggregateGive).toBeLessThanOrEqual(getBootstrapCreditAmount(tokenId));
  }
});

const addThirdJurisdiction = (
  topology: ReturnType<typeof buildBootstrapTopology>,
): { contexts: MarketMakerEntityContext[]; hubs: MarketMakerHubProfile[] } => {
  const { env, contexts, visibleHubs } = topology;
  const context: MarketMakerEntityContext = {
    entityId: entity('50'),
    signerId: addr('50'),
    jurisdictionName: 'Third',
    chainId: 31339,
    depositoryAddress: addr('33'),
    jurisdictionRef: stackRef(31339, '33'),
    samePairIndex: 0,
  };
  const hubRuntimeId = addr('91');
  const hub: MarketMakerHubProfile = {
    name: 'H1 Third',
    entityId: entity('60'),
    signerId: addr('60'),
    runtimeId: hubRuntimeId,
    jurisdictionName: 'Third',
    chainId: 31339,
    depositoryAddress: addr('33'),
    jurisdictionRef: stackRef(31339, '33'),
  };
  const routes = env.infrastructure?.verifiedProfileRoutes;
  if (!routes || !env.runtimeId) throw new Error('TEST_PROFILE_ROUTES_MISSING');
  routes.set(context.entityId, {
    runtimeId: env.runtimeId, runtimeSignerId: context.signerId, runtimeEncPubKey: '', lastUpdated: env.state.timestamp,
  });
  routes.set(hub.entityId, {
    runtimeId: hubRuntimeId, runtimeSignerId: addr('60'), runtimeEncPubKey: '', lastUpdated: env.state.timestamp,
  });
  return { contexts: [...contexts, context], hubs: [...visibleHubs, hub] };
};

test('each of three makers quotes both directions with only its own sibling', () => {
  const { contexts, visibleHubs, env } = buildBootstrapTopology();
  const movers = ([1, 2, 3] as const).flatMap(maker => contexts.map((context, index) => ({
    ...context, maker, entityId: entity(`${maker}${index}`),
  })));
  const plan = buildMarketMakerCrossPlanSummary(movers, visibleHubs, new Map(movers.map(row => [row.entityId, [1, 2, 3]])));
  expect(plan.expectedJobs).toBe(6);
  expect(plan.expectedRoutes).toBe(6);
  const [left, , , foreign] = movers;
  if (!left || !foreign) throw new Error('MISSING_CROSS_GROWTH_FIXTURE');
  expect(buildMarketMakerCrossOfferSpecs(env, left, foreign, visibleHubs, visibleHubs, [1], [1], 2)).toEqual([]);
});

test('three-jurisdiction cross depth keeps every MM Account inside the cross-j pull cap', () => {
  const topology = buildBootstrapTopology();
  const { contexts, hubs } = addThirdJurisdiction(topology);
  for (const context of contexts) addReplica(topology.env, context.entityId, context.signerId);
  const hubFor = (context: MarketMakerEntityContext): MarketMakerHubProfile => {
    const hub = hubs.find(candidate => candidate.jurisdictionRef === context.jurisdictionRef);
    if (!hub) throw new Error(`TEST_HUB_MISSING:${context.jurisdictionName}`);
    return hub;
  };
  // Every live cross-j offer holds one pull on its source MM<->Hub Account and
  // one on its target MM<->Hub Account; both sides share one Account-wide cap.
  const pullsByAccount = new Map<string, number>();
  const addPull = (mmEntityId: string, hubEntityId: string): void => {
    const key = `${mmEntityId}:${hubEntityId}`;
    pullsByAccount.set(key, (pullsByAccount.get(key) ?? 0) + 1);
  };
  for (const source of contexts) {
    for (const target of contexts) {
      if (source === target) continue;
      const specs = buildMarketMakerCrossOfferSpecs(
        topology.env, source, target, [hubFor(source)], [hubFor(target)], [1, 2, 3], [1, 2, 3], contexts.length,
      );
      expect(specs.length).toBeGreaterThan(0);
      for (const spec of specs) {
        const route = spec.crossJurisdiction;
        if (!route) throw new Error(`TEST_CROSS_ROUTE_MISSING:${spec.offerId}`);
        addPull(route.source.entityId, route.source.counterpartyEntityId);
        addPull(route.target.counterpartyEntityId, route.target.entityId);
      }
    }
  }
  expect(pullsByAccount.size).toBe(3);
  for (const pulls of pullsByAccount.values()) {
    expect(pulls).toBeLessThanOrEqual(LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS);
  }
  const plan = buildMarketMakerCrossPlanSummary(contexts, hubs, new Map(contexts.map(context => [context.entityId, [1, 2, 3]])));
  expect(plan.expectedRoutes).toBe(6);
  expect(plan.expectedOffersPerRoute).toBe(Math.floor(LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS / 4));
});

test('both cross directions of one venue price off one mid, so the bids never cross the own asks', () => {
  // 3000 quote per base: 1e8 / 30_000_000 is not an integer at the 10_000 tick scale.
  const policyMidTicks = 30_000_000n;
  const level = (sourceIsBase: boolean) => deriveMarketMakerCrossLevelPriceTicks({
    policyMidTicks,
    canonicalBaseIsPolicyBase: true,
    sourceIsBase,
    offsetBps: 2,
    priceStepTicks: 1,
  });
  const ask = level(true);
  const bid = level(false);

  expect(ask.venueMidTicks).toBe(policyMidTicks);
  expect(bid.venueMidTicks).toBe(policyMidTicks);
  expect(ask.priceTicks).toBe(30_006_000n);
  expect(bid.priceTicks).toBe(29_994_000n);
  expect(bid.priceTicks).toBeLessThan(ask.priceTicks);
});

test('cross offer construction requires the deterministic Runtime-frame timestamp', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  env.state.timestamp = 0;

  expect(() => buildMarketMakerCrossOfferSpecs(
    env,
    contexts[0]!,
    contexts[1]!,
    [visibleHubs[0]!],
    [visibleHubs[1]!],
    [1],
    [1],
    2,
  )).toThrow('MARKET_MAKER_CROSS_TIMESTAMP_INVALID:0');
});

test('cross stablecoin depth fully covers a 300 USDC wallet order', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  addReplica(env, contexts[0]!.entityId, contexts[0]!.signerId);
  addReplica(env, contexts[1]!.entityId, contexts[1]!.signerId);
  const specs = buildMarketMakerCrossOfferSpecs(
    env,
    contexts[0]!,
    contexts[1]!,
    [visibleHubs[0]!],
    [visibleHubs[1]!],
    [1],
    [1],
    2,
  );
  const sourceDepth = specs.reduce((sum, spec) => sum + spec.giveAmount, 0n);

  expect(specs).toHaveLength(LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS / 2);
  expect(sourceDepth).toBeGreaterThanOrEqual(300n * 10n ** 6n);
});

test('runtime market maker health stays red when same-chain offers are committed but cross source offer is pending', () => {
  const { env, contexts, visibleHubs, tokenIdsByContext } = buildBootstrapTopology();
  const sourceContext = contexts[0]!;
  const targetContext = contexts[1]!;
  const sourceHub = visibleHubs[0]!;
  const targetHub = visibleHubs[1]!;
  const sameChainAccount = makeAccount(
    sourceContext.entityId,
    sourceHub.entityId,
    committedSameChainOffers(sourceHub.entityId, [1, 2, 3]),
  );
  const targetAccount = makeAccount(targetContext.entityId, targetHub.entityId);
  addReplica(env, sourceContext.entityId, sourceContext.signerId, new Map([[sourceHub.entityId, sameChainAccount]]));
  addReplica(env, targetContext.entityId, targetContext.signerId, new Map([[targetHub.entityId, targetAccount]]));

  const specs = buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    [1, 2, 3],
    [1, 2, 3],
    2,
  );
  expect(specs.length).toBeGreaterThan(0);
  const pendingSpec = specs[0]!;
  sameChainAccount.pendingFrame = {
    height: 2,
    accountTxs: [{
      type: 'cross_pull_lock',
      data: { leg: 'source', route: pendingSpec.crossJurisdiction! },
    }],
  } as AccountState['pendingFrame'];

  expect(hasFinalizedMarketMakerCrossOffer(env, pendingSpec)).toBe(false);
  const health = getRuntimeMarketMakerHealth(
    env,
    sourceContext.entityId,
    [sourceHub.entityId],
    [1, 2, 3],
    { contexts, visibleHubs, tokenIdsByContext },
  );
  const pendingRoute = health.cross.routes.find(route =>
    route.sourceMmEntityId === sourceContext.entityId &&
    route.targetMmEntityId === targetContext.entityId &&
    route.sourceHubEntityId === sourceHub.entityId &&
    route.targetHubEntityId === targetHub.entityId,
  );

  expect(health.ok).toBe(false);
  expect(health.hubs[0]?.offers).toBe(health.expectedOffersPerHub);
  expect(health.hubs[0]?.blockers).toEqual([]);
  expect(pendingRoute?.offers).toBe(0);
  expect(pendingRoute?.depthReady).toBe(false);
});

const requireDefined = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`TEST_${label}_MISSING`);
  return value;
};

test('Hub-made offers on the MM Account are neither MM depth nor fingerprint input', () => {
  const topology = buildBootstrapTopology();
  const mm = requireDefined(topology.contexts[0], 'MM');
  const sibling = requireDefined(topology.contexts[1], 'SIBLING_MM');
  const hub = requireDefined(topology.visibleHubs[0], 'HUB');
  const offers = committedSameChainOffers(hub.entityId, [1, 2, 3]);
  const [deterministicId, mmOffer] = requireDefined([...offers.entries()][0], 'MM_OFFER');
  const hubMade = (offerId: string): SwapOffer => ({ ...mmOffer, offerId, makerIsLeft: false });
  // The Hub is the right party: it may place offers on this Account under any
  // free-text id, including one of the MM's deterministic ladder ids.
  const unparseableSameId = `mm-${hub.entityId.slice(-6)}-x`;
  offers.set(deterministicId, hubMade(deterministicId));
  offers.set(unparseableSameId, hubMade(unparseableSameId));
  offers.set('mmx-forged', hubMade('mmx-forged'));
  addReplica(topology.env, mm.entityId, mm.signerId, new Map([[hub.entityId, makeAccount(mm.entityId, hub.entityId, offers)]]));
  addReplica(topology.env, sibling.entityId, sibling.signerId);

  const health = getRuntimeMarketMakerHealth(
    topology.env,
    mm.entityId,
    [hub.entityId],
    [1, 2, 3],
    { contexts: topology.contexts, visibleHubs: topology.visibleHubs, tokenIdsByContext: topology.tokenIdsByContext },
  );

  expect(health.hubs[0]?.offers).toBe(health.expectedOffersPerHub - 1);
  expect(health.hubs[0]?.depthReady).toBe(false);
  expect(health.cross.expectedRoutes).toBeGreaterThan(0);
  const fingerprint = buildMarketMakerBootstrapFingerprint(
    topology.env,
    topology.contexts,
    topology.visibleHubs,
    topology.tokenIdsByContext,
    health,
  );
  expect(fingerprint.hash).toMatch(/^[0-9a-f]{64}$/);
});

const gossipHub = (
  entityId: string,
  name: string,
  hubName: string,
  jurisdiction: Record<string, unknown> = { name: 'Arrakis', chainId: 31337, depositoryAddress: addr('11') },
) => ({
  name,
  entityId,
  runtimeId: `0x${entityId.slice(-4)}`,
  metadata: { isHub: true, hubName, jurisdiction, board: { validators: [{ signerId: addr(entityId.slice(2, 4)) }] } },
});

test('market maker quotes only configured hub Entities under their configured name', () => {
  const env = createEmptyEnv('market-maker-configured-hubs');
  env.gossip = {
    getProfiles: () => [
      gossipHub(entity('91'), 'Name Only Hub', 'H1', { name: 'Arrakis' }),
      gossipHub(entity('90'), 'Desk Renamed By Admin', 'H9'),
      // Any Entity can set isHub on itself; neither a configured name nor a
      // fresh one makes it a counterparty that receives bootstrap credit.
      gossipHub(entity('92'), 'H1', 'H1'),
      gossipHub(entity('93'), 'Evil Hub', 'Evil'),
    ],
  } as RuntimeReplica['gossip'];
  const previous = marketMakerArgs.hubIdentities;
  marketMakerArgs.hubIdentities = parseConfiguredPeerIdentities(safeStringify([
    { name: 'H1', entityId: entity('90'), signerId: addr('90'), jurisdictionName: 'Arrakis', chainId: 31337, depositoryAddress: addr('11') },
    { name: 'H1', entityId: entity('91'), signerId: addr('91'), jurisdictionName: 'Arrakis', chainId: 31337, depositoryAddress: addr('11') },
  ]), 'HUB_IDENTITIES');
  try {
    const visibleHubs = readVisibleHubProfiles(env);
    expect(visibleHubs.map(hub => hub.entityId)).toEqual([entity('90')]);
    expect(visibleHubs[0]?.name).toBe('Desk Renamed By Admin');
    expect(visibleHubs[0]?.hubName).toBe('h1');
    // A committed User vetoes its own advertisement.
    env.state.eReplicas.set(`${entity('90')}:${addr('90')}`, {
      entityId: entity('90'), signerId: addr('90'), state: { entityId: entity('90'), profile: { isHub: false } },
    } as never);
    expect(readVisibleHubProfiles(env)).toEqual([]);
  } finally {
    marketMakerArgs.hubIdentities = previous;
  }
});

test('runtime market maker health stays red until every byte-budgeted cross market is covered', () => {
  const { env, contexts, visibleHubs, tokenIdsByContext } = buildBootstrapTopology();
  const sourceContext = contexts[0]!;
  const targetContext = contexts[1]!;
  const sourceHub = visibleHubs[0]!;
  const targetHub = visibleHubs[1]!;
  const sourceAccount = makeAccount(
    sourceContext.entityId,
    sourceHub.entityId,
    committedSameChainOffers(sourceHub.entityId, [1, 2, 3]),
  );
  const targetAccount = makeAccount(
    targetContext.entityId,
    targetHub.entityId,
    committedSameChainOffers(targetHub.entityId, [1, 2, 3]),
  );
  addReplica(env, sourceContext.entityId, sourceContext.signerId, new Map([[sourceHub.entityId, sourceAccount]]));
  addReplica(env, targetContext.entityId, targetContext.signerId, new Map([[targetHub.entityId, targetAccount]]));

  const sourceToTargetSpecs = buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    [1, 2, 3],
    [1, 2, 3],
    2,
  );
  const targetToSourceSpecs = buildMarketMakerCrossOfferSpecs(
    env,
    targetContext,
    sourceContext,
    [targetHub],
    [sourceHub],
    [1, 2, 3],
    [1, 2, 3],
    2,
  );
  const commitOneOfferPerPair = (account: AccountReplica, specs: ReturnType<typeof buildMarketMakerCrossOfferSpecs>): number => {
    const coveredPairs = new Set<string>();
    const pairBudget = Math.max(1, new Set(specs.map(spec => spec.pairId)).size - 1);
    for (const spec of specs) {
      if (coveredPairs.has(spec.pairId)) continue;
      commitCrossOrder(account, spec.crossJurisdiction!);
      coveredPairs.add(spec.pairId);
      if (coveredPairs.size >= pairBudget) break;
    }
    return coveredPairs.size;
  };
  const sourcePairCoverage = commitOneOfferPerPair(sourceAccount, sourceToTargetSpecs);
  const targetPairCoverage = commitOneOfferPerPair(targetAccount, targetToSourceSpecs);

  const health = getRuntimeMarketMakerHealth(
    env,
    sourceContext.entityId,
    [sourceHub.entityId],
    [1, 2, 3],
    { contexts, visibleHubs, tokenIdsByContext },
  );

  expect(health.ok).toBe(false);
  expect(health.cross.ok).toBe(false);
  expect(health.cross.expectedRoutes).toBe(2);
  expect(health.cross.routes.map(route => route.offers)).toEqual([sourcePairCoverage, targetPairCoverage]);
  expect(health.cross.routes.some(route => !route.ready)).toBe(true);
  expect(health.cross.routes.some(route => !route.depthReady)).toBe(true);
  expect(health.cross.routes.flatMap(route => route.pairs).some(pair => !pair.ready)).toBe(true);
  expect(health.cross.routes.flatMap(route => route.pairs).every(pair =>
    pair.expectedBidOffers + pair.expectedAskOffers === pair.expectedOffers
  )).toBe(true);
  expect(health.cross.routes.flatMap(route => route.pairs).every(pair =>
    pair.expectedBidOffers === 0 || pair.expectedAskOffers === 0
  )).toBe(true);
});

test('a cross quote that is not open yet keeps one identity for its UTC day', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  const sourceContext = contexts[0]!;
  const targetContext = contexts[1]!;
  const sourceHub = visibleHubs[0]!;
  const targetHub = visibleHubs[1]!;
  addReplica(env, sourceContext.entityId, sourceContext.signerId);
  addReplica(env, targetContext.entityId, targetContext.signerId);
  env.state.timestamp = Date.UTC(2026, 8, 30, 12);
  const build = () => buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    [1, 2, 3],
    [1, 2, 3],
    2,
  );
  const first = build();
  const firstEnd = Date.UTC(2026, 9, 1);
  env.state.timestamp += 1;
  const retry = build();
  expect(retry.map(spec => spec.crossJurisdiction))
    .toEqual(first.map(spec => spec.crossJurisdiction));
  expect(retry.map(spec => [spec.offerId, spec.crossJurisdiction?.routeHash]))
    .toEqual(first.map(spec => [spec.offerId, spec.crossJurisdiction?.routeHash]));
  expect(first.every(spec => spec.crossJurisdiction!.createdAt === Date.UTC(2026, 8, 30))).toBe(true);
  expect(first.every(spec => /^mmx-[0-9a-f]{6}-[0-9a-f]{6}-\d+-\d+-[0-9a-f]{64}-sell-\d+$/.test(spec.offerId)))
    .toBe(true);

  env.state.timestamp = firstEnd;
  const nextGeneration = build();
  expect(nextGeneration.map(spec => spec.offerId)).not.toEqual(first.map(spec => spec.offerId));
  expect(nextGeneration.map(spec => spec.crossJurisdiction?.routeHash))
    .not.toEqual(first.map(spec => spec.crossJurisdiction?.routeHash));
  const hashesById = new Map<string, Set<string>>();
  for (const spec of [...first, ...retry, ...nextGeneration]) {
    const hashes = hashesById.get(spec.offerId) ?? new Set<string>();
    hashes.add(String(spec.crossJurisdiction?.routeHash || ''));
    hashesById.set(spec.offerId, hashes);
  }
  expect([...hashesById.values()].every(hashes => hashes.size === 1)).toBe(true);

  const revisedSignerId = addr('12');
  env.infrastructure!.verifiedProfileRoutes!.set(sourceContext.entityId.toLowerCase(), {
    runtimeId: env.runtimeId,
    runtimeSignerId: revisedSignerId,
    runtimeEncPubKey: '',
    lastUpdated: env.state.timestamp,
  });
  const revisedTerms = buildMarketMakerCrossOfferSpecs(
    env,
    { ...sourceContext, signerId: revisedSignerId },
    targetContext,
    [sourceHub],
    [targetHub],
    [1, 2, 3],
    [1, 2, 3],
    2,
  );
  expect(revisedTerms).toHaveLength(nextGeneration.length);
  expect(revisedTerms.map(spec => spec.offerId)).not.toEqual(nextGeneration.map(spec => spec.offerId));
  expect(revisedTerms.map(spec => spec.crossJurisdiction?.routeHash))
    .not.toEqual(nextGeneration.map(spec => spec.crossJurisdiction?.routeHash));
});

test('an open quote of an earlier day stays, and the maker cancels only what another quote replaces', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  const source = contexts[0]!;
  const target = contexts[1]!;
  const hub = visibleHubs[0]!;
  const tokens = [1, 2, 3];
  env.infrastructure.lifecyclePhase = 'running';
  env.scenarioMode = true;
  addReplica(env, source.entityId, source.signerId, new Map([[hub.entityId, makeAccount(source.entityId, hub.entityId)]]));
  addReplica(env, target.entityId, target.signerId);
  const build = () => buildMarketMakerCrossOfferSpecs(
    env, source, target, [hub], [visibleHubs[1]!], tokens, tokens, 2,
  );
  env.state.timestamp = Date.UTC(2026, 9, 1) - 1;
  const quoted = build().map(spec => spec.crossJurisdiction!);
  const order = (
    route: CrossJurisdictionSwapRoute,
    changes: Partial<CrossJurisdictionSwapRoute>,
  ): CrossJurisdictionSwapRoute => {
    const { routeHash: _quoted, ...terms } = { ...route, status: 'resting' as const, ...changes };
    return { ...terms, routeHash: deriveCrossJurisdictionRouteHash(terms) };
  };
  const secondOnItsLevel = (route: CrossJurisdictionSwapRoute): string =>
    route.orderId.replace(/-[0-9a-f]{64}-/, `-${'f'.repeat(64)}-`);
  const resting = order(quoted[0]!, {});
  const partial = order(quoted[1]!, { status: 'partially_filled', cumulativeFillRatio: 1 });
  const repriced = order(quoted[2]!, { target: { ...quoted[2]!.target, amount: quoted[2]!.target.amount + 1n } });
  const twice = order(quoted[0]!, { orderId: secondOnItsLevel(quoted[0]!) });
  const closing = order(quoted[1]!, { orderId: secondOnItsLevel(quoted[1]!), status: 'clear_requested' });
  const manual = order(quoted[0]!, { orderId: 'manual-order' });
  const replica = env.state.eReplicas.get(`${source.entityId}:${source.signerId}`)!;
  replica.state.crossJurisdictionSwaps = PersistentEntityCollectionMap.from(new Map(
    [resting, partial, repriced, twice, closing, manual].map(route => [route.orderId, route])));

  env.state.timestamp += 1;
  const wanted = build();
  expect(wanted.map(spec => spec.crossJurisdiction!).filter(route => route.createdAt < env.state.timestamp))
    .toEqual([quoted[0]!, quoted[1]!]);
  expect(wanted).toHaveLength(quoted.length);

  const unwanted = listUnwantedMarketMakerCrossOrders(env, source, wanted);
  expect(unwanted.map(route => route.orderId))
    .toEqual([repriced, twice, closing].map(route => route.orderId).sort());
  expect(cancelMarketMakerCrossOrders(env, source, unwanted)).toBe(true);
  expect(env.runtimeMempool!.entityInputs).toHaveLength(1);
  expect(env.runtimeMempool!.entityInputs[0]).toMatchObject({ entityId: source.entityId, signerId: source.signerId });
  expect(env.runtimeMempool!.entityInputs[0]!.entityTxs).toEqual(
    [repriced, twice].map(route => route.orderId).sort().map(orderId => ({
      type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true },
    })));
  env.runtimeMempool!.entityInputs = [];
  expect(cancelMarketMakerCrossOrders(env, source, [closing])).toBe(false);
  expect(env.runtimeMempool!.entityInputs).toEqual([]);
  // Without a wanted quote for a Hub pair nothing says that its open quotes are wrong.
  expect(listUnwantedMarketMakerCrossOrders(env, source, [])).toEqual([]);
});

test('market maker advances only the cross quote slot that committed a close', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  const sourceContext = contexts[0]!;
  const targetContext = contexts[1]!;
  const sourceHub = visibleHubs[0]!;
  const targetHub = visibleHubs[1]!;
  const sourceAccount = makeAccount(sourceContext.entityId, sourceHub.entityId);
  addReplica(env, sourceContext.entityId, sourceContext.signerId, new Map([[sourceHub.entityId, sourceAccount]]));
  addReplica(env, targetContext.entityId, targetContext.signerId);
  const build = () => buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    [1],
    [1],
    2,
  );
  const initial = build();
  const closed = initial[0]!;
  const sourceReplica = env.state.eReplicas.get(`${sourceContext.entityId}:${sourceContext.signerId}`)!;
  sourceReplica.state.crossJurisdictionSwaps = PersistentEntityCollectionMap.from(new Map([[closed.offerId, {
    ...closed.crossJurisdiction!,
    status: 'settled',
    updatedAt: env.state.timestamp + 7,
  }]]));

  const replenished = build();
  expect(replenished).toHaveLength(initial.length);
  expect(replenished[0]!.offerId).not.toBe(closed.offerId);
  expect(replenished[0]!.crossJurisdiction?.routeHash)
    .not.toBe(closed.crossJurisdiction?.routeHash);
  expect(replenished.slice(1).map(spec => spec.offerId))
    .toEqual(initial.slice(1).map(spec => spec.offerId));
  expect(build().map(spec => [spec.offerId, spec.crossJurisdiction?.routeHash]))
    .toEqual(replenished.map(spec => [spec.offerId, spec.crossJurisdiction?.routeHash]));
});

test('market maker does not reuse a terminal cross route after bounded close history prunes it', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  const sourceContext = contexts[0]!;
  const targetContext = contexts[1]!;
  const sourceHub = visibleHubs[0]!;
  const targetHub = visibleHubs[1]!;
  const sourceAccount = makeAccount(sourceContext.entityId, sourceHub.entityId);
  addReplica(env, sourceContext.entityId, sourceContext.signerId, new Map([[sourceHub.entityId, sourceAccount]]));
  addReplica(env, targetContext.entityId, targetContext.signerId);
  const build = () => buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    [1],
    [1],
    2,
  );
  const terminal = build()[0]!;
  const sourceReplica = env.state.eReplicas.get(`${sourceContext.entityId}:${sourceContext.signerId}`)!;
  sourceReplica.state.crossJurisdictionSwaps = PersistentEntityCollectionMap.from(new Map([[terminal.offerId, {
    ...terminal.crossJurisdiction!,
    status: 'settled',
    updatedAt: env.state.timestamp + 7,
  }]]));

  const replenished = build();
  expect(replenished[0]!.offerId).not.toBe(terminal.offerId);
  expect(build().map(spec => spec.offerId)).toEqual(replenished.map(spec => spec.offerId));
});

/** A quote route has no Pull material yet, so the committed Pull only carries its binding. */
const commitCrossOrder = (
  account: AccountReplica,
  route: CrossJurisdictionSwapRoute,
  leg: 'source' | 'target' = 'source',
): void => {
  const pullId = `pull-${route.orderId}`;
  const { entityId, counterpartyEntityId, tokenId, amount } = route[leg];
  putTestAccountPull(account, pullId, {
    pullId,
    tokenId,
    amount: signedCrossJurisdictionAmountForBeneficiary(counterpartyEntityId, entityId, amount),
    fullHash: `0x${'01'.repeat(32)}`,
    partialRoot: `0x${'02'.repeat(32)}`,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, leg),
    createdHeight: 1,
    createdTimestamp: 1,
  });
};

test('market maker finalized cross matching requires the exact immutable route hash', () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  const sourceContext = contexts[0]!;
  const targetContext = contexts[1]!;
  const sourceHub = visibleHubs[0]!;
  const targetHub = visibleHubs[1]!;
  const account = makeAccount(sourceContext.entityId, sourceHub.entityId);
  addReplica(env, sourceContext.entityId, sourceContext.signerId, new Map([[sourceHub.entityId, account]]));
  addReplica(env, targetContext.entityId, targetContext.signerId);
  const spec = buildMarketMakerCrossOfferSpecs(
    env,
    sourceContext,
    targetContext,
    [sourceHub],
    [targetHub],
    [1, 2, 3],
    [1, 2, 3],
    2,
  )[0]!;
  const route = spec.crossJurisdiction!;
  commitCrossOrder(account, route);
  env.state.eReplicas.get(`${sourceContext.entityId}:${sourceContext.signerId}`)!.state.crossJurisdictionSwaps =
    PersistentEntityCollectionMap.from(new Map([[route.orderId, route]]));

  expect(hasFinalizedMarketMakerCrossOffer(env, spec)).toBe(true);
  const fingerprintHealth: MarketMakerHealth = {
    enabled: true,
    ok: false,
    entityId: sourceContext.entityId,
    expectedOffersPerHub: 0,
    expectedOffersPerPair: 0,
    hubs: [],
    cross: buildMarketMakerCrossHealth(env, contexts, visibleHubs, new Map(
      contexts.map(context => [context.entityId, [1, 2, 3]]),
    )),
  };
  const fingerprint = buildMarketMakerBootstrapFingerprint(
    env,
    contexts,
    visibleHubs,
    new Map(contexts.map(context => [context.entityId, [1, 2, 3]])),
    fingerprintHealth,
  );
  const committed = (fingerprint.payload['cross'] as {
    offersCommitted: Array<Record<string, unknown>>;
  }).offersCommitted;
  expect(committed).toHaveLength(1);
  expect(committed[0]).toMatchObject({
    giveTokenDecimals: getTokenInfo(spec.giveTokenId).decimals,
    wantTokenDecimals: getTokenInfo(spec.wantTokenId).decimals,
    routeStatus: route.status,
  });
  // The same order id with other terms is another order.
  const { routeHash: _quoted, ...terms } = route;
  commitCrossOrder(account, { ...terms, target: { ...terms.target, amount: terms.target.amount + 1n } });
  expect(hasFinalizedMarketMakerCrossOffer(env, spec)).toBe(false);
});

test('market maker bootstrap fingerprint is stable across repeated and shuffled inputs', () => {
  const { env, contexts, visibleHubs, tokenIdsByContext } = buildBootstrapTopology();
  addReplica(env, contexts[0]!.entityId, contexts[0]!.signerId);
  addReplica(env, contexts[1]!.entityId, contexts[1]!.signerId);
  const health: MarketMakerHealth = {
    enabled: true,
    ok: true,
    entityId: contexts[0]!.entityId,
    expectedOffersPerHub: 60,
    expectedOffersPerPair: 20,
    hubs: visibleHubs.map(hub => ({
      hubEntityId: hub.entityId,
      offers: 60,
      ready: true,
      depthReady: true,
      blockers: [],
      pairs: buildDefaultEntitySwapPairs([1, 2, 3]).map(pair => ({
        pairId: pair.pairId,
        offers: 20,
        ready: true,
        depthReady: true,
        expectedOffers: 20,
      })),
    })),
    cross: buildMarketMakerCrossHealth(env, contexts, visibleHubs, tokenIdsByContext),
  };
  const first = buildMarketMakerBootstrapFingerprint(env, contexts, visibleHubs, tokenIdsByContext, health);
  const second = buildMarketMakerBootstrapFingerprint(env, contexts, visibleHubs, tokenIdsByContext, health);
  const shuffledContexts = [...contexts].reverse();
  const shuffledHubs = [...visibleHubs].reverse();
  const shuffledTokenIdsByContext = new Map(Array.from(tokenIdsByContext.entries()).reverse());
  const shuffledHealth: MarketMakerHealth = {
    ...health,
    hubs: [...health.hubs].reverse(),
    cross: {
      ...health.cross,
      routes: [...health.cross.routes].reverse(),
    },
  };
  const shuffled = buildMarketMakerBootstrapFingerprint(
    env,
    shuffledContexts,
    shuffledHubs,
    shuffledTokenIdsByContext,
    shuffledHealth,
  );
  const renamedContexts = contexts.map((context) => ({
    ...context,
    jurisdictionName: `${context.jurisdictionName} renamed`,
  }));
  const renamedHubs = visibleHubs.map((hub) => ({
    ...hub,
    jurisdictionName: `${hub.jurisdictionName} renamed`,
  }));
  const renamed = buildMarketMakerBootstrapFingerprint(
    env,
    renamedContexts,
    renamedHubs,
    tokenIdsByContext,
    health,
  );
  const pairShard = {
    ...contexts[0]!,
    entityId: `0x${'7'.repeat(64)}`,
    signerId: `0x${'8'.repeat(40)}`,
    samePairIndex: 1,
  };
  const pairShardTokenIds = new Map(tokenIdsByContext);
  pairShardTokenIds.set(pairShard.entityId, tokenIdsByContext.get(contexts[0]!.entityId)!);
  const withPairShard = buildMarketMakerBootstrapFingerprint(
    env,
    [...contexts, pairShard],
    visibleHubs,
    pairShardTokenIds,
    health,
  );

  expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(second.hash).toBe(first.hash);
  expect(shuffled.hash).toBe(first.hash);
  expect(renamed.hash).toBe(first.hash);
  expect(withPairShard.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(withPairShard.hash).not.toBe(first.hash);
});

/** Both directions of one Hub, with its Accounts ready for the start phase of the maker. */
const buildBootstrapCrossStart = () => {
  const { env, contexts, visibleHubs } = buildBootstrapTopology();
  env.infrastructure.lifecyclePhase = 'running';
  env.scenarioMode = true;
  const usdcToken = {
    tokenId: 1,
    tokenType: 1,
    address: addr('a1'),
    externalTokenId: 0n,
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
  };
  for (const [index, context] of contexts.entries()) {
    const hub = visibleHubs[index]!;
    context.signerId = registerTestSigner(env, 'mm-bootstrap-midnight', String(index + 1));
    env.infrastructure.verifiedProfileRoutes!.get(context.entityId)!.runtimeSignerId = context.signerId;
    env.state.jReplicas.set(context.jurisdictionName, {
      name: context.jurisdictionName,
      chainId: context.chainId,
      contracts: { depository: context.depositoryAddress },
      tokenRegistry: [usdcToken],
    } as never);
    addReplica(env, context.entityId, context.signerId,
      new Map([[hub.entityId, makeAccount(context.entityId, hub.entityId)]]));
  }
  const job = (from: number, to: number) => ({
    sourceContext: contexts[from]!, targetContext: contexts[to]!,
    sourceHubs: [visibleHubs[from]!], targetHubs: [visibleHubs[to]!], sourceTokenIds: [1], targetTokenIds: [1],
    jurisdictionCount: 2,
  });
  const state = {
    inFlight: false, steadyCrossCursor: 0, bootstrapCrossBatch: [] as readonly CrossJurisdictionSwapRoute[],
  };
  const input = {
    deps: { env }, state, shouldContinue: () => true,
    selected: [{ index: 0, job: job(0, 1) }, { index: 1, job: job(1, 0) }],
  };
  const depth = () => buildMarketMakerCrossHealth(
    env, contexts, visibleHubs, new Map(contexts.map(context => [context.entityId, [1]])));
  return { env, state, input, depth };
};

const storeMakerOrders = (env: RuntimeReplica, routes: readonly CrossJurisdictionSwapRoute[]): void => {
  for (const { entityId, state } of env.state.eReplicas.values()) {
    const own = routes.filter(({ source, target }) => [source.entityId, target.counterpartyEntityId].includes(entityId));
    state.crossJurisdictionSwaps = PersistentEntityCollectionMap.from(new Map<string, CrossJurisdictionSwapRoute>([
      ...state.crossJurisdictionSwaps ?? [],
      ...own.map(route => [route.orderId, route] as const),
    ]));
  }
};

/** What both Accounts of the maker hold once the Hub has opened these orders. */
const openMakerOrders = (env: RuntimeReplica, routes: readonly CrossJurisdictionSwapRoute[]): void => {
  const accountOf = (owner: string, hub: string): AccountReplica => requireDefined(
    [...env.state.eReplicas.values()].find(({ entityId }) => entityId === owner)?.state.accounts.get(hub), 'MM_ACCOUNT');
  for (const route of routes) {
    commitCrossOrder(accountOf(route.source.entityId, route.source.counterpartyEntityId), route, 'source');
    commitCrossOrder(accountOf(route.target.counterpartyEntityId, route.target.entityId), route, 'target');
  }
  storeMakerOrders(env, routes.map(route => ({ ...route, status: 'resting' as const })));
};

test('a maker restored on a later day with a full set of quotes has full depth and sends nothing', async () => {
  const { env, state, input, depth } = buildBootstrapCrossStart();
  const midnight = Date.UTC(2026, 9, 1);
  env.state.timestamp = midnight - 12 * 60 * 60_000;
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  expect(state.bootstrapCrossBatch).toHaveLength(LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS);
  expect(depth().ok).toBe(false);
  openMakerOrders(env, state.bootstrapCrossBatch);
  const full = depth();
  expect(full.ok).toBe(true);
  expect(full.routes.map(route => route.offers)).toEqual([9, 9]);

  // The day changes under open quotes, then the maker starts again five minutes and three days later.
  for (const now of [midnight, midnight + 5 * 60_000, midnight + 3 * 24 * 60 * 60_000]) {
    env.runtimeMempool!.entityInputs = [];
    state.bootstrapCrossBatch = [];
    env.state.timestamp = now;
    expect(depth()).toEqual(full);
    expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(false);
    expect(env.runtimeMempool!.entityInputs).toEqual([]);
  }
});

test('a restart in the middle of the change of the day sends only the missing quotes', async () => {
  const { env, state, input, depth } = buildBootstrapCrossStart();
  const midnight = Date.UTC(2026, 9, 1);
  const level = ({ orderId }: CrossJurisdictionSwapRoute): string => orderId.replace(/-[0-9a-f]{64}-/, '-');
  env.state.timestamp = midnight - 4_000;
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  // Before the stop one quote did not open, a customer took another one, and one level opened twice.
  const unopened = requireDefined(state.bootstrapCrossBatch[0], 'UNOPENED');
  const taken = requireDefined(state.bootstrapCrossBatch[1], 'TAKEN');
  const open = state.bootstrapCrossBatch.slice(2);
  const { routeHash: _quoted, ...terms } = requireDefined(open[0], 'OPEN');
  const second = { ...terms, orderId: terms.orderId.replace(/-[0-9a-f]{64}-/, `-${'f'.repeat(64)}-`) };
  const twice = { ...second, routeHash: deriveCrossJurisdictionRouteHash(second) };
  openMakerOrders(env, open);
  storeMakerOrders(env, [
    { ...taken, status: 'settled', updatedAt: midnight - 1_000 },
    { ...twice, status: 'resting' },
  ]);

  env.runtimeMempool!.entityInputs = [];
  state.bootstrapCrossBatch = [];
  env.state.timestamp = midnight + 5 * 60_000;
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  expect(env.runtimeMempool!.entityInputs.flatMap(({ entityTxs }) => entityTxs ?? [])).toEqual([
    { type: 'requestCrossJurisdictionClear', data: { orderId: twice.orderId, cancelRemainder: true } },
  ]);
  // Its place is not free yet, so the missing quotes wait and the Hub is not asked again.
  env.runtimeMempool!.entityInputs = [];
  storeMakerOrders(env, [{ ...twice, status: 'clear_requested' }]);
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  expect(env.runtimeMempool!.entityInputs).toEqual([]);

  // A quote that a silent Hub never opened holds no place, so nothing waits for it.
  const unanswered = { ...twice, orderId: twice.orderId.replace('f'.repeat(64), 'e'.repeat(64)), status: 'intent' as const };
  storeMakerOrders(env, [{ ...twice, status: 'cancelled' }, unanswered]);
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  expect(state.bootstrapCrossBatch.map(level).sort()).toEqual([unopened, taken].map(level).sort());
  expect(state.bootstrapCrossBatch.every(route => route.createdAt === midnight)).toBe(true);
  expect(depth().ok).toBe(false);

  env.runtimeMempool!.entityInputs = [];
  openMakerOrders(env, state.bootstrapCrossBatch);
  expect(depth().ok).toBe(true);
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(false);
  expect(env.runtimeMempool!.entityInputs).toEqual([]);
});

test('a bootstrap batch is sent once, and again only when its quotes can open no more', async () => {
  const { env, state, input: bothWays } = buildBootstrapCrossStart();
  const input = { ...bothWays, selected: bothWays.selected.slice(0, 1) };
  const midnight = Date.UTC(2026, 9, 1);
  env.state.timestamp = midnight - 4_000;
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  const oldInputs = structuredClone(env.runtimeMempool!.entityInputs);
  expect(oldInputs).toHaveLength(2);
  const oldRoutes = oldInputs[0]!.entityTxs!.map(tx => (tx.data as { route: { orderId: string; createdAt: number } }).route);
  expect(oldRoutes.length).toBeGreaterThan(0);
  expect(oldRoutes.every(route => route.createdAt === Date.UTC(2026, 8, 30))).toBe(true);
  expect(state.bootstrapCrossBatch.map(route => route.orderId)).toEqual(oldRoutes.map(route => route.orderId));
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(false);
  expect(env.runtimeMempool!.entityInputs).toEqual(oldInputs);
  // The production caller waits for canonical Account cancel/ACK quiescence.
  // Start the next producer pass with that drained ingress and closed-pull state.
  env.runtimeMempool!.entityInputs = [];
  env.state.timestamp = midnight - 1;
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(false);
  expect(env.runtimeMempool!.entityInputs).toHaveLength(0);
  env.state.timestamp = midnight;
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(true);
  const nextInputs = structuredClone(env.runtimeMempool!.entityInputs);
  expect(nextInputs).toHaveLength(2);
  const nextRoutes = nextInputs[0]!.entityTxs!.map(tx => (tx.data as { route: { orderId: string; createdAt: number } }).route);
  expect(nextRoutes).toHaveLength(oldRoutes.length);
  expect(nextRoutes.every(route => route.createdAt === midnight)).toBe(true);
  expect(nextRoutes.every(route => !oldRoutes.some(old => old.orderId === route.orderId))).toBe(true);
  expect(await submitMarketMakerBootstrapCrossQuotes(input)).toBe(false);
  expect(env.runtimeMempool!.entityInputs).toEqual(nextInputs);
});
