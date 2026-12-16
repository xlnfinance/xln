import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys,
} from '../../../../../protocol/boundary-validation';
import { ZERO_FRAME_HASH } from '../../../../../node/storage/keys';
import { assertRustSameProbe } from '../../../../../node/orchestrator/process/hlt-same-probe';
import { getEntityReplicaById } from '../../../../../entity/replica/replica-lookup';
import { buildSettlementEvidence } from '../../../../../node/api/runtime-adapter/control/settlement-evidence';
import {
  assertRestartMatchesLive, decodeRustBilateralRestartPlan, verifyRestoredRustBilateralHeads,
} from '../../../../../scripts/operations/hlt/rust/rust-h1-bilateral';
import { assertRustReconnectReport } from '../../../../../scripts/operations/hlt/rust/rust-h1-reconnect';
import { classifyRustLiveSameRun } from '../../../../../scripts/operations/hlt/rust/rust-h1';
import { sameSwapOffersHash } from '../../../../../scripts/operations/hlt/lanes/worker-same-ledger';
import { PRODUCTION_SWAP_LOAD_PAIR_ID } from '../../../../../scripts/operations/hlt/worker-runtime';
import type { RuntimeReplica } from '../../../../../runtime/types';

const code = 'NATIVE_WAL_EVIDENCE';
export type NativeWalMode = 'restart' | 'probe';

function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value) || value === ZERO_FRAME_HASH) {
    throw new Error('NATIVE_WAL_INVALID_DIGEST');
  }
  return value;
}

function metricAnchor(live: Record<string, unknown>, metrics: string, durable: string) {
  const row = requireBoundaryRecord(live[metrics], code);
  const point = requireBoundaryRecord(live[durable], code);
  if (point['height'] !== row['height'] || point['postStateHash'] !== row['postStateHash']) {
    throw new Error('NATIVE_WAL_LIVE_METRIC_ANCHOR');
  }
  const openSwapOfferIds =
    row['openSwapOfferIdsTruncated'] === false && Array.isArray(row['openSwapOfferIds'])
      ? row['openSwapOfferIds'].map(id => {
          if (typeof id !== 'string' || !id) throw new Error(code);
          return id;
        })
      : undefined;
  return {
    height: requireBoundaryInteger(row['height'], code, 1),
    postStateHash: digest(row['postStateHash']),
    matched: requireBoundaryInteger(row['matchedSwaps'], code),
    trades: requireBoundaryInteger(row['orderbookTradeCount'], code),
    resting: requireBoundaryInteger(row['openSwapOffers'], code),
    openSwapOfferIds,
  };
}

export function readEvidence(workDir: string, mode: NativeWalMode = 'restart') {
  function file(name: string) {
    const path = join(workDir, name);
    if (realpathSync(path) !== path) throw new Error('NATIVE_WAL_SYMLINK');
    return path;
  }
  function report(name: string) {
    return requireBoundaryRecord(JSON.parse(readFileSync(file(name), 'utf8')), code);
  }
  const live = report('hlt-rust-h1-live.json');
  if (mode === 'probe') {
    if (live['evidence'] !== 'diagnostic' || live['diagnosticOnly'] !== true || live['releaseEvidence'] !== false ||
        'offeredOrderRate' in live || 'matchedTps' in live || 'fullySettledTps' in live) throw new Error('NATIVE_WAL_PROBE');
  } else if (live['evidence'] !== 'tps-authority' || live['diagnosticOnly'] === true ||
      live['releaseEvidence'] === false || 'probe' in live) throw new Error('NATIVE_WAL_AUTHORITY');
  const plan = decodeRustBilateralRestartPlan(report(mode === 'probe'
    ? 'hlt-rust-probe-accounts.json' : 'hlt-rust-bilateral-restart.json'));
  const users = plan.counterpartyEntityIds.length;
  const baseline = metricAnchor(live, 'metricsBefore', 'hubDurableBefore');
  const endpoint = metricAnchor(live, 'metrics', 'hubDurableAfter');
  const heads = requireBoundaryRecord(live['bilateralHeads'], code);
  const firstHeight = requireBoundaryInteger(heads['firstRuntimeHeight'], code, endpoint.height);
  const liveHeight = requireBoundaryInteger(heads['runtimeHeight'], code, firstHeight);
  const liveFrameHash = digest(heads['runtimeFrameHash']);
  if (baseline.height >= endpoint.height || heads['headsHash'] !== plan.headsHash ||
      heads['accounts'] !== users || live['users'] !== users) throw new Error('NATIVE_WAL_TIMELINE');

  const submitted = requireBoundaryInteger(live['submittedSwapOrders'], code, 1);
  const matched = requireBoundaryInteger(live['matchedEconomicSwaps'], code, 1);
  const perUser = requireBoundaryRecord(live['perUser'], code);
  const rounds = requireBoundaryInteger(perUser['swapOrders'], code, 1);
  const offeredWindowMs = requireBoundaryInteger(live['offeredWindowMs'], code, 1);
  const durationSeconds = offeredWindowMs / 1_000;
  const elapsed = requireBoundaryInteger(live['fullySettledElapsedMs'], code, 1);
  if (live['engine'] !== 'rust' || live['workload'] !== 'same' ||
      live['completionAuthority'] !== 'committed_trade_count_and_bilateral_account_heads' ||
      live['processedSwapOrders'] !== submitted || submitted !== users * rounds || submitted !== 2 * matched ||
      endpoint.matched - baseline.matched !== matched || endpoint.trades - baseline.trades !== matched) {
    throw new Error('NATIVE_WAL_ECONOMY');
  }
  const original = requireBoundaryRecord(live['swapOperationLedger'], code);
  if (original['accepted'] !== submitted || original['accounts'] !== users) throw new Error('NATIVE_WAL_LEDGER');
  const shared = {
    genesisPath: file('prod-mesh/h1/rscore-genesis.json'), plan, live, users, submitted, matched,
    offersHash: digest(original['offersHash']), liveHeight, liveFrameHash, baseline, endpoint, rounds,
  };
  if (mode === 'probe') {
    assertRustSameProbe({}, live['workload'], users, rounds / durationSeconds, durationSeconds);
    return {
      ...shared, mode: 'probe' as const, offeredWindowMs,
      height: liveHeight, runtimeFrameHash: liveFrameHash, accountsRoot: digest(heads['accountsRoot']),
    };
  }
  const category = classifyRustLiveSameRun({
    users, orders: submitted, durationSeconds,
    offeredOrdersPerSecond: requireBoundaryInteger(live['offeredOrderRate'], code),
  }, elapsed);
  if (category !== live['evidence']) throw new Error('NATIVE_WAL_ECONOMY');
  const terminal = report('hlt-rust-restart-head.json');
  requireExactBoundaryKeys(terminal, ['height', 'runtimeFrameHash', 'accountsRoot'], [], code);
  const restart = {
    height: requireBoundaryInteger(terminal['height'], code, 1),
    runtimeFrameHash: digest(terminal['runtimeFrameHash']),
    accountsRoot: digest(terminal['accountsRoot']),
  };
  const reconnected = report('hlt-rust-reconnected.json');
  assertRustReconnectReport(reconnected, { users, headsHash: plan.headsHash });
  const reconnect = requireBoundaryRecord(reconnected['beforeReconnect'], code);
  const final = requireBoundaryRecord(reconnected['bilateralHeads'], code);
  const height = requireBoundaryInteger(final['runtimeHeight'], code, restart.height);
  const runtimeFrameHash = digest(final['runtimeFrameHash']);
  const accountsRoot = digest(final['accountsRoot']);
  if (liveHeight > restart.height || requireBoundaryInteger(reconnect['height'], code) < restart.height ||
      accountsRoot !== restart.accountsRoot || heads['accountsRoot'] !== accountsRoot ||
      reconnect['orderbookTradeCount'] !== endpoint.trades) throw new Error('NATIVE_WAL_TIMELINE');
  const drained = requireBoundaryRecord(reconnected['swapOperationLedger'], code);
  if (['accounts', 'accepted', 'hosts', 'offersHash'].some(key => original[key] !== drained[key])) {
    throw new Error('NATIVE_WAL_LEDGER');
  }
  return { ...shared, mode: 'restart' as const, restart, reconnected, height, runtimeFrameHash, accountsRoot };
}

export function verifyBilateral(
  env: RuntimeReplica, evidence: ReturnType<typeof readEvidence>, runtimeFrameHash: string, accountsRoot: string,
  offers: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const { plan, users, live } = evidence;
  const anchor = { height: env.state.height, runtimeFrameHash, accountsRoot };
  if (offers.size !== users || sameSwapOffersHash(offers) !== evidence.offersHash) {
    throw new Error('NATIVE_WAL_OFFERS_HASH');
  }
  const hubEntity = getEntityReplicaById(env, plan.hubEntityId);
  const orderbook = hubEntity?.state.orderbookExt;
  if (!hubEntity || !orderbook || evidence.endpoint.resting !== evidence.baseline.resting) {
    throw new Error('NATIVE_WAL_TERMINAL_BOOK_MISSING');
  }
  const loadOfferIds = new Set<string>();
  for (const ids of offers.values()) for (const id of ids) loadOfferIds.add(id);
  let totalBookOrders = 0;
  let totalBookTrades = 0;
  const bookOrderIds = new Set<string>();
  for (const book of orderbook.books.values()) {
    totalBookOrders += book.orders.size;
    totalBookTrades += book.tradeCount;
    for (const order of book.orders.values()) {
      const rawId = order.orderId.includes(':') ? order.orderId.slice(order.orderId.indexOf(':') + 1) : order.orderId;
      if (loadOfferIds.has(order.orderId) || loadOfferIds.has(rawId)) {
        throw new Error('NATIVE_WAL_TERMINAL_BOOK_LOAD_LEFTOVER');
      }
      bookOrderIds.add(rawId);
    }
  }
  if (totalBookOrders !== evidence.baseline.resting || totalBookTrades !== evidence.endpoint.trades ||
      bookOrderIds.size !== evidence.baseline.resting) {
    throw new Error(`NATIVE_WAL_TERMINAL_BOOK_TOTAL_COUNT:${totalBookOrders}:${evidence.baseline.resting}:${totalBookTrades}:${evidence.endpoint.trades}:${bookOrderIds.size}`);
  }
  const expectedIds = evidence.baseline.openSwapOfferIds;
  if (expectedIds && (expectedIds.length !== bookOrderIds.size || expectedIds.some(id => !bookOrderIds.has(id)))) {
    throw new Error(`NATIVE_WAL_TERMINAL_BOOK_OFFER_IDS:${expectedIds.length}:${bookOrderIds.size}`);
  }
  const pageLimit = Math.floor(4096 / evidence.rounds);
  if (pageLimit < 1) throw new Error('NATIVE_WAL_OFFER_LIMIT');
  const pages = [];
  for (let i = 0; i < users; i += 256) {
    const accounts = plan.counterpartyEntityIds.slice(i, i + 256);
    // The settlement reader bounds each request to 4096 IDs. Preserve the
    // native 256-account proof page even when 20 offers per user require two reads.
    const chunks = [];
    for (let start = 0; start < accounts.length; start += pageLimit) {
      const result = buildSettlementEvidence(env, {
        type: 'settlement-evidence',
        book: { entityId: plan.hubEntityId, pairId: PRODUCTION_SWAP_LOAD_PAIR_ID },
        accounts: accounts.slice(start, start + pageLimit).map(counterpartyEntityId => {
          const ids = offers.get(counterpartyEntityId);
          if (!ids || ids.size !== evidence.rounds) throw new Error('NATIVE_WAL_OFFERS_USER');
          return { entityId: plan.hubEntityId, counterpartyEntityId, offerIds: [...ids] };
        }),
      });
      if (result.runtimeHeight !== anchor.height || !result.book ||
          result.book.tradeCount !== evidence.endpoint.trades ||
          result.book.liveOrderCount > evidence.baseline.resting ||
          result.book.liveOrderSample.some(order => loadOfferIds.has(order.orderId))) {
        throw new Error(`NATIVE_WAL_TERMINAL_BOOK_SAMPLE:${result.book?.tradeCount}:${result.book?.liveOrderCount}`);
      }
      chunks.push(...result.accounts);
    }
    pages.push({
      ok: true, hubEntityId: plan.hubEntityId, runtimeHeight: anchor.height, runtimeFrameHash, accountsRoot,
      accounts: chunks.map(({ entityId, offers, mempool, ...row }) => {
        if (entityId !== plan.hubEntityId || offers.length !== evidence.rounds || offers.some(offer => offer.live)) throw new Error('NATIVE_WAL_BILATERAL_HUB');
        return { ...row, mempool: mempool.count };
      }),
    });
  }
  const heads = verifyRestoredRustBilateralHeads(plan, anchor, pages);
  assertRestartMatchesLive(heads, live, users);
  if (evidence.mode === 'restart') assertRestartMatchesLive(heads, evidence.reconnected, users);
  return { headsHash: heads.headsHash, bilateralHeadsVerified: heads.accounts };
}
