import { expect, test } from 'bun:test';

import { deriveResetHealthOk, findHealthyHub } from '../../../node/orchestrator/health/health-model';
import { listConnectedMarketHubEntityIds } from '../../../node/orchestrator/hub/market-client';
import {
  buildAggregatedHubHealth,
  deriveAggregatedSystemStatus,
  readCustodyServiceHealth,
} from '../../../node/orchestrator/health/aggregated-health-projections';
import { buildAggregatedMarketMakerHealth } from '../../../node/orchestrator/market-maker/health/market-maker-aggregated-health';
import {
  createHealthRecomputer,
  resolveCurrentCapabilityHealth,
} from '../../../node/orchestrator/health/orchestrator-health-support';
import type { AggregatedHealth, CustodySupportState, HubChild, MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';

const hubChild = (name: string, change: Partial<HubChild> = {}): HubChild => ({
  name,
  engine: 'typescript',
  proc: { exitCode: null, signalCode: null },
  lastHealth: { entityId: `0x${name}`, runtimeId: RUNTIME_ID },
  lastInfo: null,
  exitCode: null,
  exitSignal: null,
  recentStderr: [],
  consecutiveHealthFailures: 0,
  ...change,
} as unknown as HubChild);
const RUNTIME_ID = '0x' + '11'.repeat(20);

test.each([
  ['its process exited', { proc: { exitCode: 1, signalCode: null } }],
  ['its process was killed and the exit event is still to come', { proc: { exitCode: null, signalCode: 'SIGKILL' } }],
  ['the supervisor has recorded its exit signal', { exitSignal: 'SIGKILL' }],
  ['it was never started', { proc: null }],
  ['it missed three health polls', { consecutiveHealthFailures: 3 }],
  ['its Runtime halted', { lastHealth: { entityId: '0xH1', runtime: { halted: true } } }],
  ['it has not answered a poll yet', { lastHealth: null }],
])('every reader leaves out a Hub when %s, and the next Hub serves', (_reason, change) => {
  const h1 = hubChild('H1', change as unknown as Partial<HubChild>);
  const h2 = hubChild('H2');
  // The relay socket of a dead Hub closes later than its process.
  const report = buildAggregatedHubHealth([h1, h2], new Set([RUNTIME_ID]), '127.0.0.1');
  expect(report.map(hub => hub.online)).toEqual([false, true]);
  expect(listConnectedMarketHubEntityIds([h1, h2])).toEqual(['0xh2']);
  expect(findHealthyHub([h1, h2])).toBe(h2);
  expect(findHealthyHub([h1])).toBeNull();
  expect(findHealthyHub([h1, h2], 'rust')).toBeNull();
});

test('a slow Hub keeps serving, with or without its own relay socket', () => {
  const h1 = hubChild('H1', { consecutiveHealthFailures: 2 });
  expect(findHealthyHub([h1])).toBe(h1);
  expect(listConnectedMarketHubEntityIds([h1])).toEqual(['0xh1']);
  expect(buildAggregatedHubHealth([h1], new Set(), '127.0.0.1')[0]).toMatchObject({ online: true, selfRelayPresence: false });
});

test('orchestrator health latches a reset failure until a fresh reset clears it', () => {
  expect(deriveResetHealthOk({ inProgress: true, lastError: null })).toBe(false);
  expect(deriveResetHealthOk({ inProgress: false, lastError: 'reset failed' })).toBe(false);
  expect(deriveResetHealthOk({ inProgress: false, lastError: null })).toBe(true);
});

test('operational reserves keep live health ready below bootstrap targets, but empty reserves do not', () => {
  const ready = {
    storageOk: true,
    hubsOnline: true,
    hubMeshOk: true,
    resetOk: true,
    marketMakerOk: true,
    custodyOk: true,
    bootstrapReservesOk: true,
    bootstrapReserveTargetsMet: false,
    chainWorkOk: true,
    chainHeadOk: true,
    towerOk: true,
  };
  expect(deriveAggregatedSystemStatus(ready)).toEqual({ coreOk: true, systemOk: true, degraded: [] });
  expect(deriveAggregatedSystemStatus({ ...ready, marketMakerOk: false })).toEqual({
    coreOk: true,
    systemOk: false,
    degraded: ['marketMaker'],
  });
  expect(deriveAggregatedSystemStatus({ ...ready, bootstrapReservesOk: false })).toEqual({
    coreOk: true,
    systemOk: false,
    degraded: ['bootstrapReserves'],
  });
  // These call the operator while payments go on.
  expect(deriveAggregatedSystemStatus({ ...ready, chainWorkOk: false, chainHeadOk: false, towerOk: false })).toEqual({
    coreOk: true,
    systemOk: true,
    degraded: ['chainWork', 'chainHead', 'tower'],
  });
});

test('a disabled market maker does not degrade recomputed health', () => {
  const recompute = createHealthRecomputer(() => {});
  const health = {
    coreOk: true, degraded: [],
    reset: { inProgress: false, lastError: null },
    storage: { ok: true },
    hubs: [{ online: true }],
    hubMesh: { ok: true },
    custody: { ok: true },
    bootstrapReserves: { ok: true, targetMet: false },
  } as unknown as AggregatedHealth;
  const disabledMarketMaker = {
    enabled: false,
    ok: true,
    cross: { applicable: true, ok: false, expectedRoutes: 1, routes: [] },
    hubs: [{ hubEntityId: `0x${'11'.repeat(32)}`, offers: 0, ready: false, depthReady: false, pairs: [] }],
  } as unknown as AggregatedHealth['marketMaker'];

  const disabled = recompute(health, disabledMarketMaker);
  expect(disabled.systemOk).toBe(true);
  expect(disabled.degraded).toEqual([]);
  expect(disabled.failures).toEqual([]);
  expect(disabled.bootstrapReserves.targetMet).toBe(false);

  const empty = recompute({ ...health, bootstrapReserves: { ...health.bootstrapReserves, ok: false } }, disabledMarketMaker);
  expect(empty.systemOk).toBe(false);
  expect(empty.degraded).toEqual(['bootstrapReserves']);

  // Only what the operator repairs comes from the first reading. The rest is computed again.
  expect(recompute({ ...health, degraded: ['reset', 'chainWork', 'chainHead', 'tower'] }, disabledMarketMaker)).toMatchObject({
    systemOk: true,
    degraded: ['chainWork', 'chainHead', 'tower'],
    failures: [{ code: 'CHAIN_WORK_STUCK' }, { code: 'CHAIN_HEAD_STALLED' }, { code: 'WATCHTOWER_NOT_READY' }],
  });

  const enabled = recompute(health, { ...disabledMarketMaker, enabled: true });
  expect(enabled.degraded).toEqual(['marketMakerSameChain', 'marketMakerCross']);

  // Without a market maker the Hubs stay healthy for payments, and the failure says that the quotes are missing.
  const down = recompute(health, buildAggregatedMarketMakerHealth({
    mmEnabled: true,
    marketMakerActive: false,
    marketMakerHealth: null,
    hubEntityIds: [`0x${'11'.repeat(32)}`],
    expectedHubCount: 1,
    entityId: null,
    startupPhase: 'offers-ready',
  }));
  expect(down.coreOk).toBe(true);
  expect(down.systemOk).toBe(false);
  expect(down.failures[0]).toMatchObject({
    code: 'MARKET_MAKER_CHILD_INACTIVE',
    message: 'The exchange has no live quotes: the market maker is not running. Payments do not need it.',
    fatal: false,
  });
});

test('a signal-killed custody child is not reported online', () => {
  const liveProc = { exitCode: null, signalCode: null };
  const marketMaker = { proc: null, exitCode: null, exitSignal: null, lastHealth: null } as unknown as MarketMakerChild;
  const custody = (daemonSignal: NodeJS.Signals | null) => ({
    identity: { entityId: `0x${'33'.repeat(32)}` },
    daemonChild: { proc: { exitCode: null, signalCode: daemonSignal } },
    custodyChild: { proc: liveProc },
  }) as unknown as CustodySupportState;
  const options = { enableMarketMaker: false, enableCustody: true };

  expect(resolveCurrentCapabilityHealth(marketMaker, custody(null), options, null, false).custodyOk).toBe(true);
  expect(resolveCurrentCapabilityHealth(marketMaker, custody('SIGKILL'), options, null, false).custodyOk).toBe(false);
});

test('the exchange is healthy only when its own service says so in full', () => {
  const waiting = { unassignedReceipts: 1, heldDeposits: 0, withdrawalsInReview: 2 };
  expect(readCustodyServiceHealth({ ok: true, waiting })).toEqual({ ok: true, waiting });
  expect(readCustodyServiceHealth({ ok: false, waiting })).toEqual({ ok: false, waiting });
  expect(readCustodyServiceHealth({ ok: true })).toEqual({ ok: false });
  expect(readCustodyServiceHealth({ ok: true, waiting: { ...waiting, heldDeposits: '0' } })).toEqual({ ok: false });
  expect(readCustodyServiceHealth(null)).toEqual({ ok: false });
});
