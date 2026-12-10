import { describe, expect, it } from 'bun:test';

import {
  evaluateMmHealthProbeFailure,
  formatMarketMakerStall,
  trackCausalProgress,
  type CausalProgressState,
} from '../../../scripts/operations/bootstrap/bootstrap-progress';

describe('trackCausalProgress', () => {
  it('starts the progress clock on the first observed snapshot', () => {
    expect(trackCausalProgress(null, 'sig-a', 1_000)).toEqual({
      signature: 'sig-a',
      lastProgressAtMs: 1_000,
    });
  });

  it('advances the progress clock only when the snapshot changes', () => {
    const first = trackCausalProgress(null, 'sig-a', 1_000);
    const repeated = trackCausalProgress(first, 'sig-a', 5_000);
    expect(repeated).toBe(first);
    expect(repeated.lastProgressAtMs).toBe(1_000);
    const changed = trackCausalProgress(repeated, 'sig-b', 5_000);
    expect(changed).toEqual({ signature: 'sig-b', lastProgressAtMs: 5_000 });
  });

  it('treats repeated stale health as no new progress across many polls', () => {
    let state: CausalProgressState | null = null;
    state = trackCausalProgress(state, 'sig-a', 1_000);
    for (let poll = 1; poll <= 100; poll += 1) {
      state = trackCausalProgress(state, 'sig-a', 1_000 + poll * 250);
    }
    expect(state.lastProgressAtMs).toBe(1_000);
  });

  it('fails fast on invalid inputs', () => {
    expect(() => trackCausalProgress(null, '', 1_000)).toThrow('CAUSAL_PROGRESS_SIGNATURE_EMPTY');
    expect(() => trackCausalProgress(null, 'sig-a', Number.NaN)).toThrow('CAUSAL_PROGRESS_NOW_INVALID');
    expect(() => trackCausalProgress(null, 'sig-a', -1)).toThrow('CAUSAL_PROGRESS_NOW_INVALID');
    const state = trackCausalProgress(null, 'sig-a', 1_000);
    expect(() => trackCausalProgress(state, 'sig-b', 999)).toThrow('CAUSAL_PROGRESS_CLOCK_REGRESSION');
  });
});

describe('evaluateMmHealthProbeFailure', () => {
  it('continues after a transient MM health timeout while causal progress is recent', () => {
    expect(evaluateMmHealthProbeFailure({
      nowMs: 61_000,
      lastProgressAtMs: 60_000,
      noProgressFatalMs: 60_000,
    })).toEqual({ action: 'continue', msSinceProgress: 1_000 });
  });

  it('continues just below the no-progress window', () => {
    expect(evaluateMmHealthProbeFailure({
      nowMs: 119_999,
      lastProgressAtMs: 60_000,
      noProgressFatalMs: 60_000,
    })).toEqual({ action: 'continue', msSinceProgress: 59_999 });
  });

  it('goes fatal once the no-progress window is exhausted', () => {
    expect(evaluateMmHealthProbeFailure({
      nowMs: 120_000,
      lastProgressAtMs: 60_000,
      noProgressFatalMs: 60_000,
    })).toEqual({ action: 'fatal', msSinceProgress: 60_000 });
    expect(evaluateMmHealthProbeFailure({
      nowMs: 200_000,
      lastProgressAtMs: 60_000,
      noProgressFatalMs: 60_000,
    })).toEqual({ action: 'fatal', msSinceProgress: 140_000 });
  });

  it('fails fast on invalid clocks and windows', () => {
    expect(() => evaluateMmHealthProbeFailure({
      nowMs: Number.NaN,
      lastProgressAtMs: 0,
      noProgressFatalMs: 60_000,
    })).toThrow('MM_HEALTH_PROBE_NOW_INVALID');
    expect(() => evaluateMmHealthProbeFailure({
      nowMs: 1_000,
      lastProgressAtMs: Number.NaN,
      noProgressFatalMs: 60_000,
    })).toThrow('MM_HEALTH_PROBE_PROGRESS_AT_INVALID');
    expect(() => evaluateMmHealthProbeFailure({
      nowMs: 1_000,
      lastProgressAtMs: 0,
      noProgressFatalMs: 0,
    })).toThrow('MM_HEALTH_PROBE_FATAL_WINDOW_INVALID');
    expect(() => evaluateMmHealthProbeFailure({
      nowMs: 500,
      lastProgressAtMs: 1_000,
      noProgressFatalMs: 60_000,
    })).toThrow('MM_HEALTH_PROBE_CLOCK_REGRESSION');
  });
});

describe('market-maker stall evidence', () => {
  const market = {
    startupPhase: 'bootstrap-same-chain',
    expectedOffersPerHub: 60,
    hubs: [{ depthReady: true, offers: 60 }, { depthReady: false, offers: 9 }, { depthReady: false, offers: 0,
      blockers: [{ reason: 'missing-account', entityId: 'PRIVATE_SENTINEL' }] }],
    cross: { routes: [{ depthReady: false }], expectedRoutes: 6 },
  };

  it('puts the observed depth, fresh phase and distinct pending queues in a single bounded annotation', () => {
    const live = {
      startupPhase: 'bootstrap-cross',
      runtimeBacklog: { processing: false, runtimeTxs: 0, entityInputs: 0, inFlightEntityInputs: 0, jInputs: 0,
        queuedEntityInputs: [{ entityId: 'PRIVATE_SENTINEL' }] },
      liveWork: { height: 187, inbox: 0, outputs: 0, outbox: 2, jurisdictionMempool: 0 },
      crossDebug: { private: 'PRIVATE_SENTINEL' },
    };
    const message = formatMarketMakerStall(market, live);
    expect(message).toBe('mmPhase=bootstrap-same-chain cachedSameDepth=1/3 cachedCrossDepth=0/6 ' +
      'sameOffers=60,9,0/60 firstBlocker=missing-account livePhase=bootstrap-cross height=187 writer=0 runtimeTx=0 entityIn=0 inFlight=0 jIn=0 ' +
      'inbox=0 outputs=0 outbox=2 jMempool=0');
    expect(message.length).toBeLessThan(320);
  });

  it('preserves unavailable readings and omits arbitrary labels', () => {
    expect(formatMarketMakerStall(market, null)).toEndWith('liveWork=unavailable');
    const missing = formatMarketMakerStall({ startupPhase: 'PRIVATE_SENTINEL' }, { startupPhase: 'import-replica-PRIVATE_SENTINEL' });
    expect(missing).toContain('mmPhase=? cachedSameDepth=?/? cachedCrossDepth=?/? sameOffers=?/? firstBlocker=? livePhase=import-replica-secondary');
    expect(missing).toContain('height=? writer=?');
    expect(missing).not.toContain('PRIVATE_SENTINEL');
  });
});
