import { expect, test } from 'bun:test';

import { deriveHubRuntimeHealth, deriveResetHealthOk } from '../../../node/orchestrator/health/health-model';
import {
  deriveAggregatedSystemStatus,
  readCustodyServiceHealth,
} from '../../../node/orchestrator/health/aggregated-health-projections';
import { buildAggregatedMarketMakerHealth } from '../../../node/orchestrator/market-maker/health/market-maker-aggregated-health';
import {
  createHealthRecomputer,
  resolveCurrentCapabilityHealth,
} from '../../../node/orchestrator/health/orchestrator-health-support';
import type { AggregatedHealth, CustodySupportState, MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';

test('orchestrator health treats hub process health separately from relay self-presence', () => {
  const health = deriveHubRuntimeHealth({
    processExitCode: null,
    hasHealth: true,
    hasSelfRelayPresence: false,
    runtimeHalted: false,
  });

  expect(health.online).toBe(true);
  expect(health.selfRelayPresence).toBe(false);
});

test('orchestrator health does not mark hubs online without a live process and health payload', () => {
  expect(deriveHubRuntimeHealth({
    processExitCode: undefined,
    hasHealth: true,
    hasSelfRelayPresence: true,
    runtimeHalted: false,
  }).online).toBe(false);

  expect(deriveHubRuntimeHealth({
    processExitCode: null,
    hasHealth: false,
    hasSelfRelayPresence: true,
    runtimeHalted: false,
  }).online).toBe(false);

  expect(deriveHubRuntimeHealth({
    processExitCode: 1,
    hasHealth: true,
    hasSelfRelayPresence: true,
    runtimeHalted: false,
  }).online).toBe(false);
});

test('orchestrator health fails closed when a live runtime has halted', () => {
  expect(deriveHubRuntimeHealth({
    processExitCode: null,
    hasHealth: true,
    hasSelfRelayPresence: true,
    runtimeHalted: true,
  })).toEqual({
    online: false,
    selfRelayPresence: true,
  });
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
