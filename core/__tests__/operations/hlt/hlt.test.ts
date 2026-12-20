import { evaluateAccountCreditorPolicy } from '../../../account/credit-policy';
import { deriveSameOrderbookPriceBandBounds } from '../../../books/swap/price-band';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  PRODUCTION_SWAP_LOAD_LATENCY_BUCKETS_MS,
  decodeProductionSwapLoadConfig,
  decodeProductionSwapLoadObservation,
  defaultProductionSwapLoadConfig,
} from '../../../scripts/operations/hlt/schema';
import {
  assertExactCrashRecovery,
  assertSettledSwapTarget,
  readSettledSwapTarget,
  assertHltW4ReleaseTpsFloor,
  assertHltPaymentDrainWindow,
  HLT_W4_TPS_POLICY,
  summarizeProductionSwapLoadStep,
} from '../../../scripts/operations/hlt/metrics';
import { decodeProductionSwapLoadTopology } from '../../../scripts/operations/hlt/topology';
import {
  decodeAccountPage,
  decodeRuntimeManifestEntries,
  decodeLoadSustainedReport,
  decodeHubSettlementCounters,
  decodeHubMinTradeSize,
  selectLocalHubIdentity,
} from '../../../scripts/operations/hlt/boundary/worker-boundary';
import {
  decodeLoadBookPage,
  deriveExecutableBidForAsk,
  deriveMinimumLotAlignedBaseAmount,
} from '../../../scripts/operations/hlt/boundary/worker-book-boundary';
import {
  assertProductionSwapFullySettled,
  decodeProductionSwapSettlementEvidence,
} from '../../../scripts/operations/hlt/settlement';
import { sameBilateralAccountHead } from '../../../scripts/operations/hlt/settlement-reader';
import {
  applyCommand,
  computeSwapPriceTicksForDimensions,
  createBook,
  getStaticSwapTokenDimensions,
  getSwapLotScale,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  quoteAmountFromWeightedLotsForDecimals,
  quoteAmountAtPrice,
} from '../../../books/swap';
import { projectBookPricePageTree } from '../../../books/swap/pages/page';
import { getBookSideLevels } from '../../../books/swap/core';
import { createOrderbookExtState } from '../../../books/swap/types';
import {
  assertSwapNetAuthorization,
  deriveSwapNetAuthorization,
} from '../../../account/swap/swap-net-authorization';
import { prepareSwapOfferAmounts } from '../../../account/tx/handlers/swap/offer/quantization';
import { parseWorkerArgs } from '../../../scripts/operations/hlt/worker-runtime';
import {
  deriveLoadLaneIdentities,
} from '../../../scripts/operations/hlt/lanes/worker-lanes';
import { parseSameLoadSchedule } from '../../../scripts/operations/hlt/workload/load-schedule';
import {
  collectHltEnvironmentManifest,
  XLN_HLT_PROVENANCE_PATHS,
} from '../../../scripts/operations/hlt/boundary/environment-manifest';
import {
  assertRealisticExchangeDistribution,
  assertBalancedExchangeDistribution,
  buildIndependentMakerTakerPlan,
  buildParallelLaneOfferPlan,
  buildBalancedExchangePlan,
  buildRealisticExchangePlan,
} from '../../../scripts/operations/hlt/workload/worker-same-plan';
import {
  assertOpenLoopOfferBudget,
  buildLaneRoundOfferInputs,
  resolveLoadBatchRounds,
} from '../../../scripts/operations/hlt/workload/worker-same-lanes';
import {
  evaluateSameOrderbookPriceBand,
} from '../../../entity/tx/handlers/account/orderbook/helpers';
import { getSwapPairPolicyByBaseQuote } from '../../../account/utils';
import { admitOrderbookAccountTxBatch } from '../../../entity/consensus/account/orderbook-account-admission';
import { makeAccount as makeCanonicalAccount, makeJurisdiction, makeState, putTestAccountDelta } from '../../helpers/cross-j';
import {
  compactAccountDocForView,
  compactEntityCoreForRemote,
  singleAccountViewPage,
} from '../../../node/api/runtime-adapter/read/compact-view';
import { projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { createEmptyEnv } from '../../../runtime';
import type { AccountTx } from '../../../types/account';
import { LIMITS } from '../../../config/constants';

const root = (byte: string): string => `0x${byte.repeat(64)}`;
const histogram = (...counts: Array<readonly [number, number]>): number[] => {
  const values = Array.from({ length: PRODUCTION_SWAP_LOAD_LATENCY_BUCKETS_MS.length }, () => 0);
  for (const [bucketMs, count] of counts) {
    const index = PRODUCTION_SWAP_LOAD_LATENCY_BUCKETS_MS.findIndex(value => value === bucketMs);
    if (index < 0) throw new Error(`TEST_LATENCY_BUCKET_UNKNOWN:${bucketMs}`);
    values[index] = count;
  }
  return values;
};

const observation = (overrides: Record<string, unknown> = {}) => decodeProductionSwapLoadObservation({
  completionAuthority: 'committed_orderbook_trade_count',
  atMs: 1_000,
  offeredTotal: 0,
  completedTotal: 0,
  rejectedTotal: 0,
  duplicateTotal: 0,
  lostTotal: 0,
  queueDepth: 0,
  rssBytes: 100,
  heapUsedBytes: 50,
  cpuUserMicros: 1_000,
  cpuSystemMicros: 500,
  diskBytes: 1_000,
  runtimeHeight: 10,
  canonicalStateHash: root('a'),
  latencyHistogram: histogram([1, 1], [2, 1], [4, 1]),
  stagesMs: { wal: 2 },
  ...overrides,
});

describe('production swap load evidence', () => {
  test('HLT provenance is an explicit production-input whitelist', () => {
    expect(XLN_HLT_PROVENANCE_PATHS).toContain('core');
    expect(XLN_HLT_PROVENANCE_PATHS).toContain('rscore');
    expect(XLN_HLT_PROVENANCE_PATHS).not.toContain('brainvault');
    expect(XLN_HLT_PROVENANCE_PATHS).not.toContain('brainvault/core.ts');
    expect(XLN_HLT_PROVENANCE_PATHS).not.toContain('brainvault/experimental');
    expect(XLN_HLT_PROVENANCE_PATHS).not.toContain('ui');
    expect(XLN_HLT_PROVENANCE_PATHS).not.toContain('design');
  });

  test('W4 production TPS floors remain below their explicit performance targets', () => {
    expect(HLT_W4_TPS_POLICY).toEqual({
      ts: { releaseFloor: 700, performanceTarget: 2_000 },
      rust: { releaseFloor: 5_000, performanceTarget: 8_000 },
    });
    expect(() => assertHltW4ReleaseTpsFloor({
      engine: 'ts', accountWorkers: 4, productionEquivalent: true, deliveredTps: 699.9,
    })).toThrow('HLT_W4_RELEASE_TPS_REGRESSION:engine=ts:actual=699.9:floor=700');
    expect(() => assertHltW4ReleaseTpsFloor({
      engine: 'rust', accountWorkers: 4, productionEquivalent: true, deliveredTps: 5_000,
    })).not.toThrow();
    expect(() => assertHltW4ReleaseTpsFloor({
      engine: 'ts', accountWorkers: 8, productionEquivalent: true, deliveredTps: 1,
    })).not.toThrow();
  });

  test('environment manifest binds the selected engine Account worker count', () => {
    const previousTs = process.env['XLN_TS_ACCOUNT_WORKERS'];
    const previousRust = process.env['XLN_RSCORE_AUTHORITY_WORKERS'];
    const previousEngine = process.env['XLN_HLT_ENGINE'];
    try {
      process.env['XLN_TS_ACCOUNT_WORKERS'] = '4';
      expect(collectHltEnvironmentManifest({ engine: 'ts', requireAccountWorkers: true }).accountWorkers)
        .toBe(4);
      process.env['XLN_TS_ACCOUNT_WORKERS'] = 'invalid';
      expect(() => collectHltEnvironmentManifest({ engine: 'ts', requireAccountWorkers: true }))
        .toThrow('HLT_ENV_MANIFEST_ACCOUNT_WORKERS_UNKNOWN');
      delete process.env['XLN_RSCORE_AUTHORITY_WORKERS'];
      expect(collectHltEnvironmentManifest({ engine: 'rust', rustAccountWorkers: 6, requireAccountWorkers: true }).accountWorkers)
        .toBe(6);
      expect(() => collectHltEnvironmentManifest({ engine: 'rust', requireAccountWorkers: true }))
        .toThrow('HLT_ENV_MANIFEST_ACCOUNT_WORKERS_UNKNOWN');
      process.env['XLN_HLT_ENGINE'] = 'rust';
      process.env['XLN_RSCORE_AUTHORITY_WORKERS'] = '6';
      // Cross-load reports use the selected live engine, never the TS worker setting.
      expect(collectHltEnvironmentManifest({ requireAccountWorkers: true }).accountWorkers).toBe(6);
      // Attached native process evidence wins over a stale driver environment.
      expect(collectHltEnvironmentManifest({
        engine: 'rust', rustAccountWorkers: 8, requireAccountWorkers: true,
      }).accountWorkers).toBe(8);
      process.env['XLN_HLT_ENGINE'] = 'invalid';
      expect(() => collectHltEnvironmentManifest({ requireAccountWorkers: true }))
        .toThrow('HLT_ENV_MANIFEST_ENGINE_INVALID:invalid');
    } finally {
      if (previousEngine === undefined) delete process.env['XLN_HLT_ENGINE'];
      else process.env['XLN_HLT_ENGINE'] = previousEngine;
      if (previousTs === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
      else process.env['XLN_TS_ACCOUNT_WORKERS'] = previousTs;
      if (previousRust === undefined) delete process.env['XLN_RSCORE_AUTHORITY_WORKERS'];
      else process.env['XLN_RSCORE_AUTHORITY_WORKERS'] = previousRust;
    }
  });
  test('configuration has no protocol Account-count ceiling', () => {
    expect(decodeProductionSwapLoadConfig({
      ...defaultProductionSwapLoadConfig(),
      accountsPerHub: 100_000_000,
    }).accountsPerHub).toBe(100_000_000);
  });
  test('matcher settlements enter one Account lane atomically', async () => {
    const account = makeCanonicalAccount(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`);
    const txs: AccountTx[] = Array.from({ length: 5 }, (_, index) => ({
      type: 'swap_resolve',
      data: { offerId: `offer-${index}`, fillRatio: 65_535, cancelRemainder: true },
    }));
    await admitOrderbookAccountTxBatch(
      createAccountConsensusContext(createEmptyEnv('orderbook-account-batch')),
      account,
      txs,
    );
    expect(account.mempool).toEqual(txs);
    await expect(admitOrderbookAccountTxBatch(
      createAccountConsensusContext(createEmptyEnv('orderbook-account-batch-duplicate')),
      account,
      txs,
    )).rejects.toThrow('ORDERBOOK_ACCOUNT_TX_ADMISSION_FAILED');
    expect(account.mempool).toEqual(txs);
  });

  test('compact Account view decodes consumed state without minting a full replica', () => {
    const leftEntity = `0x${'11'.repeat(32)}`;
    const rightEntity = `0x${'22'.repeat(32)}`;
    const delta = {
      tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 10n, rightCreditLimit: 20n,
      leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    };
    const pendingFrame = {
      height: 1, timestamp: 1, jHeight: 0, accountTxs: [], prevFrameHash: 'genesis',
      accountStateRoot: root('a'), stateHash: root('b'),
    };
    const account = makeCanonicalAccount(leftEntity, rightEntity);
    putTestAccountDelta(account, delta);
    account.state.disputeConfig.rightResponseSeconds = 20;
    account.pendingFrame = pendingFrame;
    account.mempool = Array.from({ length: 3 }, (_, index) => ({
      type: 'swap_resolve', data: { offerId: `pending-${index}`, fillRatio: 0, cancelRemainder: true },
    }));
    const item = compactAccountDocForView(account);
    const page = singleAccountViewPage(rightEntity, item, 1);
    const decoded = decodeAccountPage(page);
    expect(decoded?.state.deltas.get(1)?.rightCreditLimit).toBe(20n);
    expect(decoded?.state.disputeConfig).toEqual({ leftResponseSeconds: 10, rightResponseSeconds: 20 });
    expect(item.mempool).toEqual([]);
    expect(item.mempoolCount).toBe(3);
    expect(item.lendingRisk.has(1)).toBe(true);
    const policy = evaluateAccountCreditorPolicy({
      entityId: leftEntity, timestamp: 1, config: {}, accounts: new Map([[rightEntity, account]]),
    }, rightEntity);
    const live = compactAccountDocForView(account, policy);
    expect(decodeAccountPage(singleAccountViewPage(rightEntity, live, 1))).toEqual(decoded);
    expect(policy.tokens).toHaveLength(1);
    const decodePolicy = (creditorPolicy: unknown) =>
      decodeAccountPage({ ...page, items: [{ ...live, creditorPolicy }] });
    expect(() => decodePolicy({ ...policy, futureField: 1 })).toThrow('extra=futureField');
    expect(() => decodePolicy({ ...policy, usdUsedMinor: 1 })).toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_CREDITOR');
    expect(() => decodePolicy({ ...policy, tokens: [{ ...policy.tokens[0], debtMinor: '1' }] }))
      .toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_CREDITOR');
    const { lendingRisk: _lendingRisk, ...withoutRisk } = item;
    expect(() => decodeAccountPage({ ...page, items: [withoutRisk] }))
      .toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_FIELDS_INVALID:missing=lendingRisk');
    expect(() => decodeAccountPage({ ...page, items: [{ ...item, futureField: true }] }))
      .toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_FIELDS_INVALID:missing=none:extra=futureField');
    // A hub account pinned for its public profile carries this committed field.
    expect(() => decodeAccountPage({ ...page, items: [{ ...item, publicPinned: true }] })).not.toThrow();
    const { disputeConfig: _disputeConfig, ...withoutDisputeConfig } = item.state;
    expect(() => decodeAccountPage({ ...page, items: [{ ...item, state: withoutDisputeConfig }] }))
      .toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_STATE_FIELDS_INVALID:missing=disputeConfig');
    expect(() => decodeAccountPage({ ...page, items: [{ ...item, state: { ...item.state, futureField: true } }] }))
      .toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_STATE_FIELDS_INVALID:missing=none:extra=futureField');
    expect(() => decodeAccountPage({ ...page, futureField: true }))
      .toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_PAGE_INVALID_FIELDS:missing=none:extra=futureField');
    // The compact API omits queued transactions while retaining their count.
    for (const mempoolCount of [-1, 0.5, '3', undefined]) {
      expect(() => decodeAccountPage({
        ...page, items: [{ ...item, mempoolCount }],
      })).toThrow('PRODUCTION_SWAP_LOAD_ACCOUNT_MEMPOOL_COUNT_INVALID');
    }
    expect(() => decodeAccountPage({
      ...page,
      items: [{ ...item, pendingFrame: { ...pendingFrame, extra: true } }],
    })).toThrow('production-swap-load account.pendingFrame.fields');
  });

  test('same-j sustained load enforces one order per Account per round', () => {
    const args = parseWorkerArgs([
      '--work-dir', '/tmp/load', '--port-base', '20000', '--mode', 'same',
      '--swaps', '100', '--lanes', '100', '--rounds', '10', '--cadence-ms', '1000',
    ]);
    expect(args.lanes).toBe(100);
    expect(args.swaps).toBe(100);
    expect(args.rounds).toBe(10);
    expect(args.cadenceMs).toBe(1_000);
    expect(args.laneOffset).toBe(0);
    expect(() => parseWorkerArgs([
      '--work-dir', '/tmp/load', '--port-base', '20000', '--mode', 'same',
      '--swaps', '100', '--lanes', '99',
    ])).toThrow('PRODUCTION_SWAP_LOAD_SUSTAINED_REQUIRES_ONE_SWAP_PER_LANE');
    expect(() => parseWorkerArgs([
      '--work-dir', '/tmp/load', '--port-base', '20000', '--mode', 'same',
      '--swaps', '31', '--lanes', '32',
    ])).toThrow('PRODUCTION_SWAP_LOAD_LANES_WITHOUT_ORDERS');
    expect(parseWorkerArgs([
      '--work-dir', '/tmp/load', '--port-base', '20000', '--mode', 'same',
      '--swaps', '481', '--lanes', '481',
    ]).lanes).toBe(481);
  });

  test('one-stack same-j ladder allocates disjoint Account lanes and stops on invalid stages', () => {
    expect(parseSameLoadSchedule('32:32,160:160,640:640,1000:1000')).toEqual([
      { swaps: 32, lanes: 32, laneOffset: 0 },
      { swaps: 160, lanes: 160, laneOffset: 32 },
      { swaps: 640, lanes: 640, laneOffset: 192 },
      { swaps: 1000, lanes: 1000, laneOffset: 832 },
    ]);
    expect(() => parseSameLoadSchedule('32:32,31:31'))
      .toThrow('PRODUCTION_SWAP_LOAD_SCHEDULE_NOT_ASCENDING');
    expect(() => parseSameLoadSchedule('161:32'))
      .toThrow('PRODUCTION_SWAP_LOAD_SCHEDULE_ACCOUNT_FRAME_CAP_INVALID');
  });

  test('load lanes derive unique identities and an exact authenticated control origin', () => {
    const identities = deriveLoadLaneIdentities('test-only-load-root', 3);
    const makers = deriveLoadLaneIdentities('test-only-load-root', 3, 'maker');
    const next = deriveLoadLaneIdentities('test-only-load-root', 3, 'taker', 3);
    expect(new Set(identities.map(identity => identity.entityId)).size).toBe(3);
    expect(new Set(identities.map(identity => identity.signerId)).size).toBe(3);
    expect(new Set([...identities, ...makers].map(identity => identity.entityId)).size).toBe(6);
    expect(new Set([...identities, ...next].map(identity => identity.entityId)).size).toBe(6);
  });

  test('parallel lane plan emits exact marketable offers', () => {
    const midpoint = 25_000_000n;
    const { maxAllowed } = deriveSameOrderbookPriceBandBounds(midpoint);
    const plans = buildParallelLaneOfferPlan(`0x${'11'.repeat(32)}`, 'test-load', 30, 3, 10_000_000n, maxAllowed);
    expect(plans.map(plan => plan.offers.length)).toEqual([10, 10, 10]);
    for (const plan of plans) {
      expect(plan.quoteCredit).toBeGreaterThan(0n);
      expect(plan.baseCredit).toBeGreaterThan(0n);
      for (const tx of plan.offers) {
        if (tx.type !== 'placeSwapOffer') throw new Error('TEST_LOAD_OFFER_TYPE_INVALID');
        expect(prepareSwapOfferAmounts({ type: 'swap_offer', data: tx.data }).ok).toBe(true);
        expect(evaluateSameOrderbookPriceBand({
          priceTicks: maxAllowed,
          side: 0,
          bestBid: 24_995_000n,
          bestAsk: 25_005_000n,
          pairPolicy: getSwapPairPolicyByBaseQuote(2, 1),
          hasExplicitPairPolicy: true,
        }).rejectReason).toBeUndefined();
      }
    }
  });

  test('independent maker and taker lanes authorize opposite sides at one exact price', () => {
    const priceTicks = 25_000_000n;
    const plan = buildIndependentMakerTakerPlan(
      `0x${'11'.repeat(32)}`,
      'test-load',
      9,
      3,
      10_000_000n,
      priceTicks,
      priceTicks,
    );
    expect(plan.makerPlans.map(item => item.offers.length)).toEqual([3, 3, 3]);
    expect(plan.takerPlans.map(item => item.offers.length)).toEqual([3, 3, 3]);
    for (const maker of plan.makerPlans.flatMap(item => item.offers)) {
      if (maker.type !== 'placeSwapOffer') throw new Error('TEST_LOAD_MAKER_TYPE_INVALID');
      expect(maker.data.giveTokenId).toBe(2);
      expect(maker.data.wantTokenId).toBe(1);
      expect(prepareSwapOfferAmounts({ type: 'swap_offer', data: maker.data }).ok).toBe(true);
    }
    for (const taker of plan.takerPlans.flatMap(item => item.offers)) {
      if (taker.type !== 'placeSwapOffer') throw new Error('TEST_LOAD_TAKER_TYPE_INVALID');
      expect(taker.data.giveTokenId).toBe(1);
      expect(taker.data.wantTokenId).toBe(2);
      expect(prepareSwapOfferAmounts({ type: 'swap_offer', data: taker.data }).ok).toBe(true);
    }
  });

  test('realistic exchange uses independent 80/20 liquidity under either arrival order', () => {
    const plan = buildRealisticExchangePlan({
      hubEntityId: `0x${'11'.repeat(32)}`,
      offerNamespace: 'realistic-test',
      rounds: 1,
      lanesPerSide: 100,
      minimumTradeSize: 10_000_000n,
      matchedPriceTicks: 25_000_000n,
      restingAskPriceTicks: 25_010_000n,
      restingBidPriceTicks: 24_990_000n,
    });
    expect(plan.distribution).toEqual({
      submittedOffers: 200,
      matchedSubmittedOffers: 160,
      matchedTrades: 80,
      cancelledOffers: 40,
      mmOnlyTakers: 0,
      userOnlyTakers: 80,
      partialUserMakerFills: 0,
      mmResidualTakers: 0,
      sweep2Takers: 0,
      sweep5Takers: 0,
      sweep10Takers: 0,
      sweep20Takers: 0,
    });
    expect(plan.traderPlans).toHaveLength(200);
    expect(plan.traderPlans.flatMap(lane => lane.cancelledOfferIds)).toHaveLength(40);
    expect(() => assertRealisticExchangeDistribution(plan.distribution)).not.toThrow();
    expect(() => assertRealisticExchangeDistribution({
      ...plan.distribution,
      cancelledOffers: plan.distribution.cancelledOffers - 1,
    })).toThrow('HLT_REALISTIC_TERMINAL_PARTITION_INVALID');
    const roundOffers = plan.traderPlans.map((lane, index) => {
      const offer = lane.offers[0];
      if (offer?.type !== 'placeSwapOffer' || offer.data.priceTicks === undefined) {
        throw new Error(`TEST_REALISTIC_TRADER_OFFER_MISSING:${index}`);
      }
      return offer;
    });
    const matched = roundOffers.filter(offer => offer.data.priceTicks === 25_000_000n);
    const resting = roundOffers.filter(offer => offer.data.priceTicks !== 25_000_000n);
    expect(matched).toHaveLength(160);
    expect(resting).toHaveLength(40);

    let book = createBook({ bucketWidthTicks: 1n, maxOrders: 1_000, stpPolicy: 1 });
    const tradesByTaker = new Map<string, ReturnType<typeof applyCommand>['events']>();
    const applyOffer = (tx: (typeof plan.traderPlans)[number]['offers'][number], ownerId: string): void => {
      if (tx.type !== 'placeSwapOffer' || tx.data.priceTicks === undefined) {
        throw new Error('TEST_REALISTIC_OFFER_INVALID');
      }
      const baseAmount = tx.data.giveTokenId === 2 ? tx.data.giveAmount : tx.data.wantAmount;
      const applied = applyCommand(book, {
        kind: 0,
        ownerId,
        orderId: tx.data.offerId,
        side: tx.data.giveTokenId === 2 ? 1 : 0,
        tif: 0,
        postOnly: false,
        priceTicks: tx.data.priceTicks,
        qtyLots: baseAmount / getSwapLotScale(2),
      }, {
        executionQtyMultipleAtPrice: priceTicks =>
          getSwapExactQuoteLotMultipleAtPriceForDimensions(18, 6, priceTicks),
      });
      book = applied.state;
      tradesByTaker.set(tx.data.offerId, applied.events.filter(event => event.type === 'TRADE'));
    };
    roundOffers.forEach((offer, index) => applyOffer(offer, `forward-trader-${index}`));
    const trades = [...tradesByTaker.values()].flat();
    expect(trades).toHaveLength(plan.distribution.matchedTrades);
    expect(trades.every(event => event.type === 'TRADE' && event.qty === event.makerQtyBefore)).toBe(true);

    book = createBook({ bucketWidthTicks: 1n, maxOrders: 1_000, stpPolicy: 1 });
    tradesByTaker.clear();
    [...roundOffers].reverse().forEach((offer, index) => applyOffer(offer, `reverse-trader-${index}`));
    expect([...tradesByTaker.values()].flat()).toHaveLength(plan.distribution.matchedTrades);
  });

  test('realistic cohorts stay stable while each round emits one order per user', () => {
    const plan = buildRealisticExchangePlan({
      hubEntityId: `0x${'12'.repeat(32)}`,
      offerNamespace: 'role-free-test',
      rounds: 10,
      lanesPerSide: 100,
      minimumTradeSize: 10_000_000n,
      matchedPriceTicks: 25_000_000n,
      restingAskPriceTicks: 25_010_000n,
      restingBidPriceTicks: 24_990_000n,
    });
    expect(plan.traderPlans).toHaveLength(200);
    for (const trader of plan.traderPlans) {
      expect(trader.offers).toHaveLength(10);
      expect(trader.baseCredit).toBe(trader.offers.reduce((total, offer) =>
        total + (offer.type === 'placeSwapOffer' && offer.data.giveTokenId === 2
          ? offer.data.giveAmount
          : 0n), 0n));
      expect(trader.quoteCredit).toBe(trader.offers.reduce((total, offer) =>
        total + (offer.type === 'placeSwapOffer' && offer.data.giveTokenId === 1
          ? offer.data.giveAmount
          : 0n), 0n));
      const sides = new Set(trader.offers.map(offer => {
        if (offer.type !== 'placeSwapOffer') throw new Error('TEST_REALISTIC_TRADER_TYPE_INVALID');
        return offer.data.giveTokenId;
      }));
      expect(sides.size).toBe(1);
    }
    for (let round = 0; round < 10; round += 1) {
      const offers = plan.traderPlans.map(trader => trader.offers[round]);
      expect(offers).toHaveLength(200);
      expect(offers.filter(offer => offer?.type === 'placeSwapOffer' && offer.data.giveTokenId === 2))
        .toHaveLength(100);
      expect(offers.filter(offer => offer?.type === 'placeSwapOffer' && offer.data.giveTokenId === 1))
        .toHaveLength(100);
    }
  });

  test('minimum 100-user realistic population preserves exact 80/20 partition', () => {
    const plan = buildRealisticExchangePlan({
      hubEntityId: `0x${'14'.repeat(32)}`,
      offerNamespace: 'minimum-realistic-coverage',
      rounds: 20,
      lanesPerSide: 50,
      minimumTradeSize: 10_000_000n,
      matchedPriceTicks: 25_000_000n,
      restingAskPriceTicks: 25_010_000n,
      restingBidPriceTicks: 24_990_000n,
    });

    expect(plan.traderPlans).toHaveLength(100);
    expect(() => assertRealisticExchangeDistribution(plan.distribution)).not.toThrow();
    expect(plan.distribution.matchedSubmittedOffers).toBe(1_600);
    expect(plan.distribution.cancelledOffers).toBe(400);
  });

  test('balanced exchange matches every order without consuming MM depth', () => {
    const plan = buildBalancedExchangePlan({
      hubEntityId: `0x${'13'.repeat(32)}`,
      offerNamespace: 'balanced-test',
      rounds: 10,
      traders: 1_000,
      minimumTradeSize: 10_000_000n,
      priceTicks: 25_000_000n,
    });
    expect(plan.traderPlans).toHaveLength(1_000);
    expect(plan.distribution).toMatchObject({
      submittedOffers: 10_000,
      matchedSubmittedOffers: 10_000,
      matchedTrades: 5_000,
      cancelledOffers: 0,
      mmOnlyTakers: 0,
      mmResidualTakers: 0,
    });
    expect(() => assertBalancedExchangeDistribution(plan.distribution)).not.toThrow();
    const traderSides = plan.traderPlans.map(trader => new Set(trader.offers.map(offer => {
        if (offer.type !== 'placeSwapOffer') throw new Error('TEST_BALANCED_OFFER_INVALID');
        return offer.data.giveTokenId;
      })));
    expect(traderSides.every(sides => sides.size === 1)).toBe(true);
    expect(traderSides.filter(sides => sides.has(1))).toHaveLength(500);
    expect(traderSides.filter(sides => sides.has(2))).toHaveLength(500);
  });

  test('each sustained round emits exactly one order per user Account', () => {
    const plans = buildIndependentMakerTakerPlan(
      `0x${'11'.repeat(32)}`,
      'round-test',
      30,
      3,
      10_000_000n,
      25_000_000n,
      25_000_000n,
    );
    const identities = Array.from({ length: 3 }, (_, index) => ({
      entityId: `0x${(index + 1).toString(16).padStart(64, '0')}`,
      signerId: `0x${(index + 1).toString(16).padStart(40, '0')}`,
    }));
    const round = buildLaneRoundOfferInputs(identities, plans.takerPlans, 4);
    expect(round).toHaveLength(3);
    expect(round.every(input => input.entityTxs.length === 1)).toBe(true);
    expect(new Set(round.map(input => input.entityTxs[0]!.data.offerId)).size).toBe(3);
  });

  test('mixed input batches stay at one-to-three swaps and never leave a paymentless tail', () => {
    const plans = buildIndependentMakerTakerPlan(
      `0x${'11'.repeat(32)}`,
      'mixed-frame-test',
      6,
      1,
      10_000_000n,
      25_000_000n,
      25_000_000n,
    );
    const identity = {
      entityId: `0x${'22'.repeat(32)}`,
      signerId: `0x${'33'.repeat(20)}`,
    };
    const first = buildLaneRoundOfferInputs([identity], plans.takerPlans, 0, 3);
    const second = buildLaneRoundOfferInputs([identity], plans.takerPlans, 3, 3);
    expect(first[0]?.entityTxs).toHaveLength(3);
    expect(second[0]?.entityTxs).toHaveLength(3);
    expect(first[0]?.entityTxs.every(tx => tx.type === 'placeSwapOffer')).toBe(true);
    expect(second[0]?.entityTxs.every(tx => tx.type === 'placeSwapOffer')).toBe(true);
    const batches: number[][] = [];
    for (let firstRound = 0; firstRound < 40;) {
      const batchRounds = resolveLoadBatchRounds(40 - firstRound, 3);
      batches.push(Array.from({ length: batchRounds }, (_, offset) => firstRound + offset));
      firstRound += batchRounds;
    }
    expect(batches.every(batch => batch.length >= 1 && batch.length <= 3)).toBe(true);
    expect(batches.every(batch => batch.some(round => round % 2 === 0))).toBe(true);
    expect(batches.flat()).toEqual(Array.from({ length: 40 }, (_, round) => round));
  });

  test('open-loop load scales with users before it can exceed the production Account offer bound', () => {
    const cap = LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS;
    expect(() => assertOpenLoopOfferBudget(cap)).not.toThrow();
    expect(() => assertOpenLoopOfferBudget(cap + 1)).toThrow(
      `HLT_OPEN_LOOP_OFFER_CAP_EXCEEDED:perAccount=${cap + 1}:cap=${cap}:` +
      'increase-users-or-split-settled-windows',
    );
  });

  test('10k offered same-j trades per second require 20k distinct orders per second', () => {
    const args = parseWorkerArgs([
      '--work-dir', '/tmp/xln-load', '--port-base', '20000', '--mode', 'same',
      '--users', '20000', '--rate-per-user', '1', '--duration-s', '20',
    ]);
    expect(() => assertOpenLoopOfferBudget(args.rounds)).not.toThrow();
    expect(args.plan?.offeredSwapOrderRatePerSecond).toBe(20_000);
    expect(args.plan?.offeredPaymentRatePerSecond).toBe(0);
    expect(args.lanes * args.rounds).toBe(200_000);
    expect(args.rounds * args.cadenceMs).toBe(20_000);
  });

  test('same-j submitter can fold extra EntityTxs into the round command', () => {
    const source = readFileSync(new URL(
      '../../../scripts/operations/hlt/workload/worker-same-lanes.ts',
      import.meta.url,
    ), 'utf8');
    expect(source).toContain('extraEntityTxs');
    expect(source).toContain('withRoundExtraTxs');
    expect(source).toContain('collectRoundExtraTxs(options.extraEntityTxs');
    expect(source).toContain('queueLaneRuntimeInputWave(waveIndex');
    expect(source).not.toContain('lane.runtime.control.queueRuntimeInput');
    expect(source).toContain('[load] stream dispatched');
    expect(source).not.toContain('sendEnqueued(');
    expect(source).not.toContain('hub-pipeline window');
  });

  test('hub identity selector excludes cohosted secondary and remote gossip hubs', () => {
    const localRuntimeId = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const entity = (entityId: string, runtimeId: string, chainId: number, signerId?: string) => ({
      entityId,
      runtimeId,
      ...(signerId ? { signerId } : {}),
      label: `hub-${chainId}`,
      height: 9,
      isHub: true,
      jurisdiction: { chainId },
    });
    const selected = selectLocalHubIdentity([
      entity('0x' + '11'.repeat(32), localRuntimeId, 31_337, '0x' + 'a1'.repeat(20)),
      entity('0x' + '22'.repeat(32), localRuntimeId, 31_338, '0x' + 'a2'.repeat(20)),
      entity('0x' + '33'.repeat(32), '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 31_337),
      entity('0x' + '44'.repeat(32), '0xcccccccccccccccccccccccccccccccccccccccc', 31_337, '0x' + 'a4'.repeat(20)),
    ], localRuntimeId, 31_337);
    expect(selected.entityId).toBe('0x' + '11'.repeat(32));
    expect(selected.signerId).toBe('0x' + 'a1'.repeat(20));
  });

  test('sustained report separates offered order rate from fully bilateral economic settlement', () => {
    const root = `0x${'ab'.repeat(32)}`;
    const settlementEvidence = {
      expectedSubmittedOffers: 20,
      expectedMatchedTrades: 10,
      cancelledOffers: 0,
      tradeCountBefore: 5,
      tradeCountAfter: 15,
      matchedElapsedMs: 250,
      fullySettledElapsedMs: 500,
      createdOfferIds: Array.from({ length: 20 }, (_, index) => `offer-${index}`),
      accounts: Array.from({ length: 4 }, (_, user) => ({
        accountKey: `load-${user}/hub`,
        createdOfferIds: Array.from({ length: 5 }, (_, index) => `offer-${user * 5 + index}`),
        liveOfferIds: [], pendingFrame: false, pendingProposal: false, mempoolTxs: 0,
      })),
      runtimes: [
        { role: 'hub', processing: 0, pendingOutputs: 0, pendingNetworkOutputs: 0, networkInbox: 0, runtimeEntityInputs: 0, runtimeTxs: 0, runtimeJInputs: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
        { role: 'load', processing: 0, pendingOutputs: 0, pendingNetworkOutputs: 0, networkInbox: 0, runtimeEntityInputs: 0, runtimeTxs: 0, runtimeJInputs: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
        { role: 'market-maker', processing: 0, pendingOutputs: 0, pendingNetworkOutputs: 0, networkInbox: 0, runtimeEntityInputs: 0, runtimeTxs: 0, runtimeJInputs: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
      ],
      bestBidPriceTicks: 24_999_000n,
      bestAskPriceTicks: 25_001_000n,
    };
    const report = decodeLoadSustainedReport({
      schema: 'xln-production-swap-load-sustained-v2', engine: 'ts', mode: 'same',
      schedule: 'one_order_per_account_per_round', configuredUsers: 4,
      configuredRounds: 5, cadenceMs: 1_000,
      offeredOrderRate: 4, offeredEconomicSwapRate: 2,
      loadMakerAccountCount: 2, loadTakerAccountCount: 2,
      loadParticipantAccountCount: 4, maxOrdersPerAccountFrame: 1,
      runtimeInputBatches: 20, roundSubmissionLagMs: Array.from({ length: 20 }, () => 0),
      expectedSubmittedOffers: 20, expectedMatchedTrades: 10,
      cancelledOffers: 0,
      matchedSubmittedOffers: 20,
      exchangeDistribution: {
        submittedOffers: 20, matchedSubmittedOffers: 20, matchedTrades: 10, cancelledOffers: 0,
        mmOnlyTakers: 0, userOnlyTakers: 10, partialUserMakerFills: 0, mmResidualTakers: 0,
        sweep2Takers: 0, sweep5Takers: 0, sweep10Takers: 0, sweep20Takers: 0,
      },
      completionAuthority: 'committed_trade_count_and_bilateral_runtime_quiescence',
      enqueueAckElapsedMs: 10, commandObservedElapsedMs: 20,
      matchedElapsedMs: 250, fullySettledElapsedMs: 500,
      matchedTps: 40, fullySettledTps: 20,
      tradeCountBefore: 5, tradeCountAfter: 15,
      driverRssBefore: 100, driverRssAfter: 110,
      walBytesBefore: 1_000, walBytesAfter: 2_000,
      crossedBookAfterRun: false,
      durableBefore: { height: 20, canonicalStateHash: root },
      durableAfter: { height: 21, canonicalStateHash: root },
      settlementEvidence,
      environment: {
        disputeHankos: 'always', hubWalSync: true, lanePersistence: false, laneWalSync: false,
        laneNice: 0, cryptoPoolWorkers: 'default', cryptoSignWorkers: 'default', accountWorkers: 4,
      },
    });
    expect(() => decodeLoadSustainedReport({ ...report, schema: 'xln-production-swap-load-sustained-v1' }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_SCHEMA_INVALID');
    expect(() => decodeLoadSustainedReport({ ...report, loadDurableAfter: report.durableAfter }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_FIELDS_INVALID');
    expect(report.matchedTps).toBe(40);
    expect(report.fullySettledTps).toBe(20);
    // Two orders settled per trade. Reject reports that charged both legs as swaps.
    expect(() => decodeLoadSustainedReport({ ...report, fullySettledTps: 40 }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_SETTLEMENT_EVIDENCE_MISMATCH');
    expect(() => decodeLoadSustainedReport({
      ...report,
      settlementEvidence: {
        ...settlementEvidence,
        accounts: [{ ...settlementEvidence.accounts[0], createdOfferIds: settlementEvidence.createdOfferIds }],
      },
    })).toThrow('PRODUCTION_SWAP_LOAD_REPORT_ACCOUNT_COVERAGE_MISMATCH');
    expect(report.loadParticipantAccountCount).toBe(4);
    expect(report.offeredOrderRate).toBe(4);
    expect(report.walBytesAfter).toBe(2_000);
    expect(() => decodeLoadSustainedReport({ ...report, alternateCompletion: true }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_FIELDS_INVALID');
    expect(() => decodeLoadSustainedReport({ ...report, loadParticipantAccountCount: 3 }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_ACCOUNT_COUNTS_INVALID');
    expect(() => decodeLoadSustainedReport({ ...report, crossedBookAfterRun: true }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_CROSSED_BOOK_REMAINS');
    expect(() => decodeLoadSustainedReport({ ...report, matchedSubmittedOffers: 19 }))
      .toThrow('PRODUCTION_SWAP_LOAD_REPORT_SUBMISSION_INVALID');
    expect(() => decodeLoadSustainedReport({
      ...report,
      environment: { ...report.environment, accountWorkers: 'unknown' },
    })).toThrow('PRODUCTION_SWAP_LOAD_REPORT_ENVIRONMENT_ACCOUNT_WORKERS_UNKNOWN');
  });

  test('settlement authority rejects pending bilateral and Runtime work', () => {
    const base = {
      expectedSubmittedOffers: 1, expectedMatchedTrades: 1,
      cancelledOffers: 0,
      tradeCountBefore: 7, tradeCountAfter: 8,
      matchedElapsedMs: 10, fullySettledElapsedMs: 20,
      createdOfferIds: ['offer-1'],
      accounts: [{
        accountKey: 'load/hub', createdOfferIds: ['offer-1'],
        liveOfferIds: [], pendingFrame: false, pendingProposal: false, mempoolTxs: 0,
      }],
      runtimes: [
        { role: 'hub', processing: 0, pendingOutputs: 0, pendingNetworkOutputs: 0, networkInbox: 0, runtimeEntityInputs: 0, runtimeTxs: 0, runtimeJInputs: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
        { role: 'load', processing: 0, pendingOutputs: 0, pendingNetworkOutputs: 0, networkInbox: 0, runtimeEntityInputs: 0, runtimeTxs: 0, runtimeJInputs: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
        { role: 'market-maker', processing: 0, pendingOutputs: 0, pendingNetworkOutputs: 0, networkInbox: 0, runtimeEntityInputs: 0, runtimeTxs: 0, runtimeJInputs: 0, pendingAccountFrames: 0, accountMempoolTxs: 0 },
      ],
      bestBidPriceTicks: 10n, bestAskPriceTicks: 11n,
    };
    expect(assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence(base)))
      .toEqual({ matchedTps: 100, fullySettledTps: 50 });
    // One taker sweeps two makers. The fourth submitted offer was cancelled.
    const ids = ['taker', 'maker-1', 'maker-2', 'cancelled'];
    const sweep = {
      ...base, expectedSubmittedOffers: 4, expectedMatchedTrades: 2, tradeCountAfter: 9,
      cancelledOffers: 1, createdOfferIds: ids,
      accounts: ids.map(id => ({ ...base.accounts[0], accountKey: id, createdOfferIds: [id] })),
    };
    expect(assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence(sweep)))
      .toEqual({ matchedTps: 200, fullySettledTps: 100 });
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...sweep,
      createdOfferIds: ['unrelated', 'maker-1', 'maker-2', 'cancelled'],
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_ACCOUNT_COVERAGE_MISMATCH');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...sweep,
      accounts: sweep.accounts.map(account => ({ ...account, accountKey: 'shared' })),
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_ACCOUNT_COVERAGE_MISMATCH');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...sweep,
      accounts: sweep.accounts.map(account => ({ ...account, createdOfferIds: ['maker-1'] })),
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_ACCOUNT_COVERAGE_MISMATCH');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...base,
      runtimes: base.runtimes.map(runtime => runtime.role === 'load' ? { ...runtime, role: 'hub' } : runtime),
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_RUNTIME_COVERAGE_MISMATCH');
    expect(() => decodeProductionSwapSettlementEvidence({ ...base, untrusted: true }))
      .toThrow('PRODUCTION_SWAP_SETTLEMENT_FIELDS_INVALID');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...base, accounts: [{ ...base.accounts[0], pendingProposal: true }],
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_ACCOUNT_NOT_DRAINED:load/hub');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...base,
      runtimes: base.runtimes.map(runtime => runtime.role === 'load'
        ? { ...runtime, pendingNetworkOutputs: 1 }
        : runtime),
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_RUNTIME_NOT_DRAINED:load');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...base,
      runtimes: base.runtimes.map(runtime => runtime.role === 'hub'
        ? { ...runtime, accountMempoolTxs: 1 }
        : runtime),
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_RUNTIME_NOT_DRAINED:hub');
    expect(() => assertProductionSwapFullySettled(decodeProductionSwapSettlementEvidence({
      ...base, bestBidPriceTicks: 11n,
    }))).toThrow('PRODUCTION_SWAP_SETTLEMENT_BOOK_CROSSED');
  });

  test('settlement waits for identical bilateral certified Account heads', () => {
    const head = { accountKey: `${`0x${'11'.repeat(32)}`}:${`0x${'22'.repeat(32)}`}`, currentHeight: 7, currentStateHash: `0x${'33'.repeat(32)}` };
    expect(sameBilateralAccountHead(head, { ...head })).toBe(true);
    expect(sameBilateralAccountHead(head, { ...head, currentHeight: 6 })).toBe(false);
    expect(sameBilateralAccountHead(head, { ...head, currentStateHash: `0x${'44'.repeat(32)}` })).toBe(false);
  });

  test('settlement reader never requests or decodes a full Book', () => {
    const source = readFileSync(new URL(
      '../../../scripts/operations/hlt/settlement-reader.ts',
      import.meta.url,
    ), 'utf8');
    expect(source).not.toContain('readLoadBook');
    expect(source).not.toContain('.adapter.read<');
    expect(source).not.toContain('decodeLoadBookPage');
    expect(source).toContain("type: 'settlement-evidence'");
    expect(source).toContain('error.retryable');
    expect(source).toContain('XLN_LOAD_TRADE_DRAIN_TIMEOUT_MS');
    expect(source).toContain('LOAD_EVIDENCE_CONCURRENCY = 8');
    expect(source).toContain('SETTLEMENT_POLL_WIDE_MS = 100');
    expect(source).toContain('settlement evidence incomplete');
    expect(source).toContain('pendingAccountFrames');
    expect(source).toContain('pendingAccountSample');
    expect(source).toContain('hubPendingSample');
    expect(source).toContain('settlement queues busy');
  });

  test('book projection rejects malformed network pages without minting BookState', () => {
    const price = 25_000_000n;
    const secondPrice = 25_010_000n;
    let canonical = createBook({ bucketWidthTicks: 1_000n, maxOrders: 100, stpPolicy: 1 });
    canonical = applyCommand(canonical, {
      kind: 0, ownerId: 'maker', orderId: 'ask-1', side: 1, tif: 0,
      postOnly: true, priceTicks: price, qtyLots: 1n,
    }).state;
    canonical = applyCommand(canonical, {
      kind: 0, ownerId: 'maker', orderId: 'ask-2', side: 1, tif: 0,
      postOnly: true, priceTicks: secondPrice, qtyLots: 2n,
    }).state;
    // Shaped exactly like the remote view the runtime adapter emits: the bounded
    // ladder travels beside the page tree, so the boundary must see it here too.
    const sideLevels = (side: 0 | 1) => getBookSideLevels(canonical, side, 5)
      .map(({ priceTicks, qtyLots, orderIds, ownerIds }) => ({ priceTicks, qtyLots, orderCount: orderIds.length, ownerIds }));
    const portable = {
      params: canonical.params,
      bidLevels: sideLevels(0),
      askLevels: sideLevels(1),
      bidPages: projectBookPricePageTree(canonical.bidPages),
      askPages: projectBookPricePageTree(canonical.askPages),
      nextSeq: canonical.nextSeq,
      tradeCount: canonical.tradeCount,
      tradeQtySum: canonical.tradeQtySum,
      lastTradePriceTicks: canonical.lastTradePriceTicks,
      lastAcceptedUsdAskPriceTicks: canonical.lastAcceptedUsdAskPriceTicks,
      eventHash: canonical.eventHash,
    };
    const page = {
      items: [{ pairId: '1/2', book: {
        ...portable,
        tradeCount: 7, tradeQtySum: 3n, lastTradePriceTicks: price,
        lastAcceptedUsdAskPriceTicks: price, eventHash: 4n,
      }}],
      nextCursor: null, prevCursor: null, firstCursor: '1/2', lastCursor: '1/2',
      pageIndex: 0, pageCount: 1, totalItems: 1, limit: 10,
    };
    expect(decodeLoadBookPage(page, '1/2')).toEqual({
      tradeCount: 7,
      bestBidPriceTicks: null,
      bestAskPriceTicks: price,
      executableAskPriceTicks: [price, secondPrice],
      executableAsks: [
        { priceTicks: price, qtyLots: 1n },
        { priceTicks: secondPrice, qtyLots: 2n },
      ],
      visibleBidOrders: 0,
      visibleAskOrders: 2,
    });
    expect(() => decodeLoadBookPage({
      ...page,
      items: [{ ...page.items[0], book: { ...page.items[0]!.book, askPages: { bad: true } } }],
    }, '1/2')).toThrow('PRODUCTION_SWAP_LOAD_ASK_PAGES_MAP_INVALID');
    const askPages = new Map(portable.askPages);
    const firstPageKey = askPages.keys().next().value;
    if (!firstPageKey) throw new Error('expected ask page');
    const firstPage = askPages.get(firstPageKey);
    if (!firstPage) throw new Error('expected ask page value');
    askPages.set(firstPageKey, { ...firstPage, totalQtyLots: firstPage.totalQtyLots + 1n });
    expect(() => decodeLoadBookPage({
      ...page,
      items: [{
        ...page.items[0],
        book: { ...page.items[0]!.book, askPages },
      }],
    }, '1/2')).toThrow('BOOK_PAGE_AGGREGATE_INVALID');
  });

  test('burst amount is lot-aligned and meets production minimum trade size', () => {
    const price = 25_000_000n;
    const minimumQuote = 10n * 10n ** 6n;
    const amount = deriveMinimumLotAlignedBaseAmount(2, 1, minimumQuote, price);
    expect(amount % getSwapLotScale(2)).toBe(0n);
    expect(quoteAmountAtPrice(2, 1, amount, price)).toBeGreaterThanOrEqual(minimumQuote);
  });

  test('bid uses an integral quote lot that preserves a partial maker ask minimum', () => {
    const askPrice = 25_025_000n;
    const bid = deriveExecutableBidForAsk(2, 1, 10_000_000n, askPrice);
    expect(bid).toEqual({ baseAmount: 3_998_000_000_000_000n, quoteAmount: 10_004_995n });
    expect(computeSwapPriceTicksForDimensions(
      1,
      2,
      bid.quoteAmount,
      bid.baseAmount,
      getStaticSwapTokenDimensions(1, 2),
    )).toBeGreaterThanOrEqual(askPrice);

    const makerGive = 17_850_000n * getSwapLotScale(2);
    const makerWant = quoteAmountAtPrice(2, 1, makerGive, askPrice);
    const maker = { giveAmount: makerGive, wantAmount: makerWant, ...deriveSwapNetAuthorization(makerWant, 0) };
    expect(() => assertSwapNetAuthorization(
      maker,
      bid.baseAmount,
      bid.quoteAmount,
      0n,
      false,
    )).not.toThrow();
    expect(() => assertSwapNetAuthorization(
      maker,
      3_997_000_000_000_000n,
      10_002_492n,
      0n,
      false,
    )).toThrow('SWAP_NET_AUTH_MIN_RECEIVE_NOT_MET');
  });

  test('same-j orders use the exact quote lattice instead of choosing a rounding winner', () => {
    const filledBase = 3_077_000_000_000_000n;
    const filledQuote = quoteAmountFromWeightedLotsForDecimals(18, 6, 25_005_000n * 3_077n);
    expect(filledQuote).toBe(7_694_038n);
    expect(getSwapExactQuoteLotMultipleAtPriceForDimensions(18, 6, 25_005_000n)).toBe(2n);
    const offer = {
      giveAmount: 10_200_000_000_000_000_000n,
      wantAmount: 25_505_100_000n,
      maxFee: 0n,
      minNetReceive: 25_505_100_000n,
    };
    expect(() => assertSwapNetAuthorization(offer, filledBase, filledQuote, 0n, false))
      .toThrow('SWAP_NET_AUTH_MIN_RECEIVE_NOT_MET');
    const executableBase = 3_076_000_000_000_000n;
    const executableQuote = quoteAmountFromWeightedLotsForDecimals(18, 6, 25_005_000n * 3_076n);
    expect(executableQuote).toBe(7_691_538n);
    expect(() => assertSwapNetAuthorization(offer, executableBase, executableQuote, 0n, false))
      .not.toThrow();
  });

  test('matcher snaps partial fills at the maker price and drops only unexecutable taker dust', () => {
    const multipleAtPrice = (priceTicks: bigint): bigint =>
      getSwapExactQuoteLotMultipleAtPriceForDimensions(18, 6, priceTicks);
    let book = createBook({ bucketWidthTicks: 10_000n, maxOrders: 10, stpPolicy: 1 });
    book = applyCommand(book, {
      kind: 0,
      ownerId: 'maker',
      orderId: 'maker-ask',
      side: 1,
      tif: 0,
      postOnly: false,
      priceTicks: 25_005_000n,
      qtyLots: 10_200_000n,
    }, { executionQtyMultipleAtPrice: multipleAtPrice }).state;
    const result = applyCommand(book, {
      kind: 0,
      ownerId: 'taker',
      orderId: 'taker-bid',
      side: 0,
      tif: 0,
      postOnly: false,
      priceTicks: 25_006_000n,
      qtyLots: 3_077n,
    }, { executionQtyMultipleAtPrice: multipleAtPrice });
    expect(result.events.find(event => event.type === 'TRADE')).toMatchObject({
      price: 25_005_000n,
      qty: 3_076n,
    });
    expect(result.state.orders.get('maker-ask')?.qtyLots).toBe(10_196_924n);
    expect(result.state.orders.has('taker-bid')).toBe(false);
  });

  test('every visible maker level survives canonical Account price quantization', () => {
    const dimensions = getStaticSwapTokenDimensions(1, 2);
    for (const priceTicks of [25_005_000n, 25_010_000n, 25_015_000n, 25_020_000n, 25_025_000n]) {
      const bid = deriveExecutableBidForAsk(2, 1, 10_000_000n, priceTicks);
      const prepared = prepareSwapOfferAmounts({
        type: 'swap_offer',
        data: {
          offerId: `load-${priceTicks}`,
          giveTokenId: 1,
          giveAmount: bid.quoteAmount,
          wantTokenId: 2,
          wantAmount: bid.baseAmount,
          ...dimensions,
          priceTicks,
          ...deriveSwapNetAuthorization(bid.baseAmount, 1),
        },
      });
      expect(prepared).toEqual({
        ok: true,
        prepared: {
          priceTicks,
          effectiveGiveAmount: bid.quoteAmount,
          effectiveWantAmount: bid.baseAmount,
        },
      });
    }
  });

  test('committed Hub profile is the only minimum-trade authority', () => {
    const entityId = `0x${'11'.repeat(32)}`;
    const state = makeState(entityId, `0x${'55'.repeat(20)}`, makeJurisdiction('local', 31_337, 'dd', 'ee'));
    state.orderbookExt = createOrderbookExtState({
      entityId, name: 'H1',
      spreadDistribution: {
        makerBps: 0, takerBps: 10_000, hubBps: 0,
        makerReferrerBps: 0, takerReferrerBps: 0,
      },
      referenceTokenId: 1, usdQuoteAuthorityEntityId: entityId,
      minTradeSize: 10_000_001n, supportedPairs: ['1/2'],
    });
    const core = compactEntityCoreForRemote(projectEntityCoreDoc(state));
    expect(decodeHubMinTradeSize(core)).toBe(10_000_001n);
    const { debtTotals: _debtTotals, ...withoutDebtTotals } = core;
    expect(() => decodeHubMinTradeSize(withoutDebtTotals))
      .toThrow('PRODUCTION_SWAP_LOAD_HUB_CORE_FIELDS_INVALID');
    expect(() => decodeHubMinTradeSize({ ...core, futureField: true }))
      .toThrow('PRODUCTION_SWAP_LOAD_HUB_CORE_FIELDS_INVALID');
  });

  test('Hub settlement counters expose only the canonical Paybook fee name', () => {
    const metrics = {
      acceptedPayments: 7,
      completedPayments: 5,
      matchedSwaps: 3,
      updatedAtRuntimeHeight: 11,
    };
    expect(decodeHubSettlementCounters({
      height: 12,
      paybookOpen: 2,
      paybookFeesEarned: 19n,
      metrics,
    })).toEqual({
      height: 12,
      paybookOpen: 2,
      paybookFeesEarned: 19n,
      acceptedPayments: 7,
      completedPayments: 5,
      matchedSwaps: 3,
      metricsRuntimeHeight: 11,
    });
    expect(() => decodeHubSettlementCounters({
      height: 12,
      paybookOpen: 2,
      paymentFeesEarned: 19n,
      metrics,
    })).toThrow('PRODUCTION_SWAP_LOAD_HUB_SETTLEMENT_COUNTERS_FIELDS_INVALID');
  });

  test('cross-j hubs must share one Runtime process and WAL while load and MM stay separate', () => {
    const runtimeId = `0x${'a'.repeat(40)}`;
    const topology = {
      sourceHub: { runtimeId, pid: 10, walPath: '/tmp/hub-wal' },
      targetHub: { runtimeId, pid: 10, walPath: '/tmp/hub-wal' },
      loadRuntime: { runtimeId: `0x${'b'.repeat(40)}`, pid: 11, walPath: '/tmp/load-wal' },
      marketMakerPid: 12,
      jurisdictionChainIds: [31_337, 31_338],
      networking: 'relay-p2p',
      persistence: 'leveldb-wal',
    };
    expect(() => decodeProductionSwapLoadTopology(topology, 'cross')).not.toThrow();
    expect(() => decodeProductionSwapLoadTopology({
      ...topology,
      targetHub: { runtimeId: `0x${'c'.repeat(40)}`, pid: 13, walPath: '/tmp/other-wal' },
    }, 'cross')).toThrow('PRODUCTION_SWAP_LOAD_CROSS_J_HUBS_NOT_ATOMICALLY_COHOSTED');
    expect(() => decodeProductionSwapLoadTopology({ ...topology, marketMakerPid: 11 }, 'cross'))
      .toThrow('PRODUCTION_SWAP_LOAD_MARKET_MAKER_NOT_SEPARATE');
  });

  test('default ladder is 10k through 100k and every step stays below ten minutes', () => {
    const config = decodeProductionSwapLoadConfig(defaultProductionSwapLoadConfig('hybrid'));
    expect(config.offeredRates).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 80_000, 90_000, 100_000]);
    expect(config.stepDurationMs).toBeLessThanOrEqual(600_000);
    expect(config.warningRamBps).toBe(5_000);
    expect(config.hardRamBps).toBe(7_000);
  });

  test('disk/network observations reject extra fields, invalid roots, and regressing counters', () => {
    expect(() => observation({ alternateCompletion: true })).toThrow('PRODUCTION_SWAP_LOAD_OBSERVATION_FIELDS_INVALID');
    expect(() => observation({ canonicalStateHash: '0x01' })).toThrow('PRODUCTION_SWAP_LOAD_CANONICAL_ROOT_INVALID');
    expect(() => summarizeProductionSwapLoadStep(defaultProductionSwapLoadConfig(), 10_000, 10_000, [
      observation({ completedTotal: 2 }),
      observation({ atMs: 2_000, completedTotal: 1 }),
    ])).toThrow('PRODUCTION_SWAP_LOAD_COUNTER_REGRESSION:completedTotal');
    expect(() => observation({ latencyHistogram: [] }))
      .toThrow('PRODUCTION_SWAP_LOAD_LATENCY_HISTOGRAM_LENGTH_INVALID');
  });

  test('runtime manifest names the exact production engine for each process', () => {
    const root = {
      importUrl: 'http://127.0.0.1/app',
      manifest: {
        v: 1, issuedAt: 1, expiresAt: 2,
        entries: [{ access: 'admin', engine: 'ts', label: 'H1', token: 'token', wsUrl: 'ws://127.0.0.1/rpc' }],
      },
    };
    expect(decodeRuntimeManifestEntries(root)[0]?.engine).toBe('ts');
    expect(() => decodeRuntimeManifestEntries({
      ...root,
      manifest: { ...root.manifest, entries: [{ ...root.manifest.entries[0], engine: 'native' }] },
    })).toThrow('PRODUCTION_SWAP_LOAD_MANIFEST_ENGINE_INVALID:0');
    const entry = root.manifest.entries[0];
    if (entry === undefined) throw new Error('TEST_RUNTIME_MANIFEST_ENTRY_REQUIRED');
    const { engine: _engine, ...missingEngine } = entry;
    expect(() => decodeRuntimeManifestEntries({
      ...root,
      manifest: { ...root.manifest, entries: [missingEngine] },
    })).toThrow('PRODUCTION_SWAP_LOAD_MANIFEST_ENTRY_FIELDS_INVALID:0');
  });

  test('completed TPS uses economic completions and hard-stops on loss or 70% RAM', () => {
    const result = summarizeProductionSwapLoadStep(defaultProductionSwapLoadConfig(), 10_000, 1_000, [
      observation(),
      observation({
        atMs: 2_000,
        offeredTotal: 10_000,
        completedTotal: 9_000,
        lostTotal: 1,
        queueDepth: 1_000,
        rssBytes: 700,
        cpuUserMicros: 501_000,
        cpuSystemMicros: 500_500,
        diskBytes: 2_000,
        runtimeHeight: 11,
        canonicalStateHash: root('b'),
        latencyHistogram: histogram([4, 1], [8, 1], [16, 1], [32, 1]),
        stagesMs: { wal: 3, signatures: 5 },
      }),
    ]);
    expect(result.completedTps).toBe(9_000);
    expect(result.latencyMs).toEqual({ p50: 4, p95: 32, p99: 32 });
    expect(result.status).toBe('hard-stop');
    expect(result.averageCpuCores).toBe(1);
    expect(result.stagesMs).toEqual({ wal: 5, signatures: 5 });
  });

  test('crash recovery requires the exact durable height and canonical root', () => {
    const before = observation({ runtimeHeight: 41, canonicalStateHash: root('c') });
    expect(() => assertExactCrashRecovery(before, observation({ runtimeHeight: 41, canonicalStateHash: root('c') }))).not.toThrow();
    expect(() => assertExactCrashRecovery(before, observation({ runtimeHeight: 42, canonicalStateHash: root('d') })))
      .toThrow('PRODUCTION_SWAP_LOAD_CRASH_ROOT_MISMATCH');
  });
});


test('payment TPS rejects late settlement even when the subsequent ACK drain is empty', () => {
  expect(() => assertHltPaymentDrainWindow(20_000, 29_896)).toThrow('HLT_PAYMENT_DRAIN_EXCEEDED');
  expect(() => assertHltPaymentDrainWindow(20_000, 22_787)).not.toThrow();
  expect(() => assertHltPaymentDrainWindow(20_000, 25_000)).not.toThrow();
  expect(() => assertHltPaymentDrainWindow(20_000, 25_001)).toThrow('HLT_PAYMENT_DRAIN_EXCEEDED');
  expect(() => assertHltPaymentDrainWindow(20_000, NaN)).toThrow('HLT_PAYMENT_DRAIN_TIMING_INVALID');
});

test('settled swap floor counts the full load window, durable progress and final ACK drain', () => {
  expect(readSettledSwapTarget(undefined)).toBeUndefined();
  expect(readSettledSwapTarget('10000')).toBe(10_000);
  for (const raw of ['', '0', '-5', '0.5', '1e4', 'Infinity', '9007199254740992']) {
    expect(() => readSettledSwapTarget(raw)).toThrow('HLT_SETTLED_SWAP_TARGET_INVALID');
  }
  const hosts = Array.from({ length: 1_000 }, (_, index) => 1 + Math.floor(index / 200));
  const run: Parameters<typeof assertSettledSwapTarget>[0] = {
    engine: 'ts', configuredUsers: 1_000, configuredRounds: 20, cadenceMs: 1_000,
    environment: {
      disputeHankos: 'always', hubWalSync: true, lanePersistence: false, laneWalSync: false,
      laneNice: 0, cryptoPoolWorkers: 'default', cryptoSignWorkers: 'default', accountWorkers: 4,
      provenance: {
        standLockToken: 'test', gitDirtyFiles: 0, gitSha: 'a'.repeat(40),
        parityRecordingSha256: null, rustBinarySha256: null,
      },
    },
    walBytesBefore: 100, walBytesAfter: 101,
    durableBefore: { height: 1, canonicalStateHash: '0x' + '11'.repeat(32) },
    durableAfter: { height: 2, canonicalStateHash: '0x' + '22'.repeat(32) },
    tradeCountBefore: 11, tradeCountAfter: 200_011, fullySettledElapsedMs: 20_000,
  };
  const native = {
    ...run, engine: 'rust' as const,
    environment: { ...run.environment, provenance: {
      ...run.environment.provenance!, rustBinarySha256: '0x' + '44'.repeat(32),
    } },
    durableBefore: { height: 1, postStateHash: '0x' + '11'.repeat(32) },
    durableAfter: { height: 2, postStateHash: '0x' + '22'.repeat(32) },
    bilateralHeads: {
      firstRuntimeHeight: 2, runtimeHeight: 2, accounts: 1000, pages: 4,
      headsHash: '0x' + '55'.repeat(32), accountsRoot: '0x' + '66'.repeat(32), runtimeFrameHash: '0x' + '77'.repeat(32),
    },
  };
  expect(() => assertSettledSwapTarget(native, 10_000, hosts)).not.toThrow();
  expect(() => assertSettledSwapTarget({ ...native, fullySettledElapsedMs: 20_001 }, 10_000, hosts))
    .toThrow('HLT_SETTLED_SWAP_BELOW_TARGET');
  for (const broken of [
    { ...native, environment: run.environment },
    { ...native, durableAfter: native.durableBefore },
    { ...native, bilateralHeads: { ...native.bilateralHeads, firstRuntimeHeight: 1 } },
    { ...native, bilateralHeads: { ...native.bilateralHeads, accounts: 999 } },
    { ...native, bilateralHeads: { ...native.bilateralHeads, headsHash: '' } },
    { ...run, engine: 'rust' as const },
  ]) {
    expect(() => assertSettledSwapTarget(broken, 5_000, hosts)).toThrow('HLT_RUST_SETTLED_SWAP_EVIDENCE_INVALID');
  }
  expect(() => assertSettledSwapTarget(run, 10_000, hosts)).not.toThrow();
  expect(() => assertSettledSwapTarget({ ...run, fullySettledElapsedMs: 20_001 }, 10_000, hosts))
    .toThrow('HLT_SETTLED_SWAP_BELOW_TARGET');
  expect(() => assertSettledSwapTarget({ ...run, fullySettledElapsedMs: 19_000, tradeCountAfter: 200_010 }, 10_000, hosts))
    .toThrow('HLT_SETTLED_SWAP_BELOW_TARGET');
  expect(() => assertSettledSwapTarget({ ...run, fullySettledElapsedMs: 25_001 }, 1, hosts))
    .toThrow('HLT_SETTLED_SWAP_DRAIN_EXCEEDED');
  expect(() => assertSettledSwapTarget({ ...run, walBytesAfter: 100 }, 10_000, hosts))
    .toThrow('HLT_SETTLED_SWAP_DURABILITY_UNPROVEN');
  expect(() => assertSettledSwapTarget({ ...run, durableAfter: run.durableBefore }, 10_000, hosts))
    .toThrow('HLT_SETTLED_SWAP_DURABILITY_UNPROVEN');
  expect(() => assertSettledSwapTarget(run, 10_000, hosts.map(() => 1)))
    .toThrow('HLT_SETTLED_SWAP_POPULATION_INVALID');
});
