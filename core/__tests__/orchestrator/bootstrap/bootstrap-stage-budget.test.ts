import { describe, expect, test } from 'bun:test';

import { readFileSync } from 'node:fs';
import {
  getHubMeshBudgetElapsedMs,
  hubMeshPhaseOffsets,
  orchestratorReadyStages,
} from '../../../scripts/operations/bootstrap/bootstrap-stage-budget';

describe('local production bootstrap stage budgets', () => {
  test('does not charge jurisdiction deployment time to the hub mesh budget', () => {
    expect(getHubMeshBudgetElapsedMs({
      nowMs: 41_000,
      resetStartedAt: 1_000,
      spawnH1StartedAt: null,
      readyAt: null,
    })).toBeNull();
  });

  test('charges the complete managed hub boot from H1 spawn through mesh readiness', () => {
    expect(getHubMeshBudgetElapsedMs({
      nowMs: 90_000,
      resetStartedAt: 1_000,
      spawnH1StartedAt: 50_000,
      readyAt: 57_900,
    })).toBe(7_900);
    expect(getHubMeshBudgetElapsedMs({
      nowMs: 58_001,
      resetStartedAt: 1_000,
      spawnH1StartedAt: 50_000,
      readyAt: null,
    })).toBe(8_001);
  });

  test('ignores a stale spawn timestamp from an earlier reset generation', () => {
    expect(getHubMeshBudgetElapsedMs({
      nowMs: 90_000,
      resetStartedAt: 80_000,
      spawnH1StartedAt: 50_000,
      readyAt: null,
    })).toBeNull();
  });

  test('rejects corrupt orchestrator timing instead of hiding it', () => {
    expect(() => getHubMeshBudgetElapsedMs({
      nowMs: 60_000,
      resetStartedAt: 1_000,
      spawnH1StartedAt: 50_000,
      readyAt: 49_999,
    }))
      .toThrow('HUB_MESH_TIMING_ORDER_INVALID');
    expect(() => getHubMeshBudgetElapsedMs({
      nowMs: 60_000,
      resetStartedAt: 1_000,
      spawnH1StartedAt: Number.NaN,
      readyAt: null,
    }))
      .toThrow('HUB_MESH_TIMING_STARTED_AT_INVALID');
    expect(() => getHubMeshBudgetElapsedMs({
      nowMs: 60_000,
      resetStartedAt: 1_000,
      spawnH1StartedAt: null,
      readyAt: 59_000,
    }))
      .toThrow('HUB_MESH_TIMING_MISSING');
  });

  test('names which orchestrator phase consumed the hub-mesh budget, relative to the H1 spawn', () => {
    const offsets = hubMeshPhaseOffsets(50_000, {
      reset_spawn_h1: { startedAt: 50_000, completedAt: 52_000 },
      reset_wait_h1: { startedAt: 52_000, completedAt: 58_500 },
      reset_spawn_h23: { startedAt: 50_001, completedAt: 53_000 },
      reset_wait_hubs: { startedAt: 58_500, completedAt: null },
    });
    expect(offsets.reset_spawn_h1).toEqual({ startMs: 0, endMs: 2_000 });
    expect(offsets.reset_wait_h1).toEqual({ startMs: 2_000, endMs: 8_500 });
    expect(offsets.reset_wait_hubs).toEqual({ startMs: 8_500, endMs: null });
    // A timestamp from before the budget origin is stale, never a negative duration.
    expect(hubMeshPhaseOffsets(50_000, { reset_wait_h1: { startedAt: 49_000, completedAt: 49_500 } }).reset_wait_h1)
      .toEqual({ startMs: null, endMs: null });
    expect(() => hubMeshPhaseOffsets(Number.NaN, {})).toThrow('HUB_MESH_TIMING_STARTED_AT_INVALID');
  });

  test('orchestrator-attested stages are stamped from the orchestrator alone', () => {
    expect(orchestratorReadyStages({ hubMesh: { ok: true }, custody: { ok: false }, bootstrapReserves: { ok: true } }))
      .toEqual(['bootstrap-reserves:ready', 'hubMesh:ready']);
    expect(orchestratorReadyStages({})).toEqual([]);
  });

  test('the strict 20 s hub-mesh budget is unchanged and a failing market-maker probe cannot delay its clock', () => {
    const smoke = readFileSync('core/scripts/operations/production/local-prod-smoke.ts', 'utf8');
    expect(smoke).toContain("process.env['XLN_LOCAL_PROD_SMOKE_HUB_MESH_BUDGET_MS'] || '20000'");
    const stamp = smoke.indexOf('for (const stage of orchestratorReadyStages(health)) recordStageOnce(stage, last);');
    const transient = smoke.indexOf('if (marketMakerProbe.transientError !== null) {');
    expect(stamp).toBeGreaterThan(0);
    expect(stamp).toBeLessThan(transient);
    // The transient branch still enforces the hub-mesh budget before it can `continue` polling.
    const transientBody = smoke.slice(transient, smoke.indexOf('evaluateMmHealthProbeFailure', transient));
    expect(transientBody).toContain('enforceHubMeshStageBudget(stageHealth');
    expect(smoke).not.toContain("if (health.hubMesh?.ok === true) recordStageOnce('hubMesh:ready', last);");
  });
});
