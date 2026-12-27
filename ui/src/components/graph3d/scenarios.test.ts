import { expect, test } from 'bun:test';
import {
  GRAPH_SCENARIOS,
  accountBarRowsUsd,
  computeGraphCentroid,
  evaluateScenario,
  fitCameraDistance,
  formatUsdCompact,
  getGraphScenario,
  projectPoint3D,
} from './scenarios';

test('all four Graph 3D scenarios have monotonic keyframes and finite coordinates', () => {
  expect(GRAPH_SCENARIOS.map(s => s.id)).toEqual(['bank-run', 'multihop-pay', 'cross-j-swap', 'bank-ma']);
  for (const scenario of GRAPH_SCENARIOS) {
    expect(scenario.keyframes.length).toBeGreaterThanOrEqual(4);
    let prevT = -1;
    for (const frame of scenario.keyframes) {
      expect(frame.t).toBeGreaterThan(prevT);
      prevT = frame.t;
    }
    for (const t of [0, 25, 50, 75, 100]) {
      const evaluated = evaluateScenario(scenario, t);
      expect(Number.isFinite(evaluated.totalReserveUsd)).toBe(true);
      expect(Number.isFinite(evaluated.totalCollateralUsd)).toBe(true);
      expect(Number.isFinite(evaluated.totalDebtUsd)).toBe(true);
      for (const entity of evaluated.entities) {
        expect(Number.isFinite(entity.pos.x)).toBe(true);
        expect(Number.isFinite(entity.pos.y)).toBe(true);
        expect(Number.isFinite(entity.pos.z)).toBe(true);
      }
    }
  }
});

test('bank-run scenario isolates H2 while cascading FIFO debt on H1', () => {
  const scenario = getGraphScenario('bank-run');
  const start = evaluateScenario(scenario, 0);
  const end = evaluateScenario(scenario, 100);
  expect(start.totalDebtUsd).toBe(0);
  expect(end.totalDebtUsd).toBe(590_000);
  const h1 = end.entities.find(e => e.id === 'H1');
  const h2 = end.entities.find(e => e.id === 'H2');
  expect(h1?.halted).toBe(true);
  expect(h1?.reserveUsd).toBe(0);
  expect(h2?.halted ?? false).toBe(false);
  expect(h2?.reserveUsd).toBe(1_850_000);
});

test('projectPoint3D produces finite positive-depth perspective coordinates', () => {
  const pt = projectPoint3D({ x: 1, y: 0.5, z: -0.5 }, { yaw: -0.58, pitch: 0.44, distance: 10 }, 1280, 720);
  expect(Number.isFinite(pt.x)).toBe(true);
  expect(Number.isFinite(pt.y)).toBe(true);
  expect(pt.depth).toBeGreaterThan(0);
  expect(pt.scale).toBeGreaterThan(0);
  expect(formatUsdCompact(1_850_000)).toBe('$1.85M');
  expect(formatUsdCompact(-120_000)).toBe('-$120k');
});

test('projectPoint3D keeps the geometric centroid fixed under yaw rotation and fits within free area', () => {
  const ma = evaluateScenario(getGraphScenario('bank-ma'), 0);
  const centroid = computeGraphCentroid(ma.entities);
  for (const yaw of [-1.2, 0, 0.9, 2.4]) {
    const center = projectPoint3D(centroid, { yaw, pitch: 0.44, distance: 10 }, 758, 600, centroid);
    expect(Math.abs(center.x - 379)).toBeLessThan(0.01);
    expect(Math.abs(center.y - 300)).toBeLessThan(0.01);
  }
  const dist = fitCameraDistance(ma.entities, { yaw: -0.58, pitch: 0.44 }, centroid, 758, 600);
  expect(dist).toBeGreaterThanOrEqual(4.5);
  expect(dist).toBeLessThanOrEqual(20);
  for (const entity of ma.entities) {
    const pt = projectPoint3D(entity.pos, { yaw: -0.58, pitch: 0.44, distance: dist }, 758, 600, centroid);
    expect(pt.x).toBeGreaterThanOrEqual(61);
    expect(pt.x).toBeLessThanOrEqual(758 - 61);
    expect(pt.y).toBeGreaterThanOrEqual(61);
    expect(pt.y).toBeLessThanOrEqual(600 - 61);
  }
});

test('accountBarRowsUsd maps collateral, owed credit, unused credit, and holds around delta', () => {
  const [row] = accountBarRowsUsd({
    id: 'A-B',
    leftId: 'A',
    rightId: 'B',
    label: 'A · B',
    collateralUsd: 200,
    creditLimitUsd: 100,
    deltaUsd: -250,
    status: 'open',
    htlcUsd: 40,
  });
  expect(row).toBeDefined();
  // Left holds all 200 collateral + 50 owed credit; 40 of owed credit is lifted on hold next to Δ.
  expect(row?.left.map(p => [p.kind, p.held, p.amountUsd])).toEqual([
    ['credit', false, 100],
    ['collateral', false, 200],
    ['owed', false, 10],
    ['owed', true, 40],
  ]);
  // Right has 50 unused credit remaining (100 - 50 owed to left).
  expect(row?.right.map(p => [p.kind, p.held, p.amountUsd])).toEqual([
    ['credit', false, 50],
  ]);
});

test('multi-hop payment shifts Δ marker across keyframes without relying on flying sticks', () => {
  const scenario = getGraphScenario('multihop-pay');
  const start = evaluateScenario(scenario, 0);
  const mid = evaluateScenario(scenario, 35);
  const end = evaluateScenario(scenario, 70);
  const startAcc = start.accounts.find(a => a.id === 'A-H1');
  const midAcc = mid.accounts.find(a => a.id === 'A-H1');
  const endAcc = end.accounts.find(a => a.id === 'A-H1');
  expect(startAcc && midAcc && endAcc).toBeDefined();
  const startRow = startAcc ? accountBarRowsUsd(startAcc)[0] : undefined;
  const midRow = midAcc ? accountBarRowsUsd(midAcc)[0] : undefined;
  const endRow = endAcc ? accountBarRowsUsd(endAcc)[0] : undefined;
  const leftColStart = (startRow?.left ?? []).filter(p => p.kind === 'collateral').reduce((s, p) => s + p.amountUsd, 0);
  const leftColEnd = (endRow?.left ?? []).filter(p => p.kind === 'collateral').reduce((s, p) => s + p.amountUsd, 0);
  expect(leftColEnd).toBeLessThan(leftColStart);
  expect((midRow?.left ?? []).some(p => p.held)).toBe(true);
});

test('accountBarRowsUsd collateral partition stays continuous across deltaUsd = 0', () => {
  const at = (deltaUsd: number) =>
    accountBarRowsUsd({
      id: 'H1-H2',
      leftId: 'H1',
      rightId: 'H2',
      label: 'H1 · H2',
      collateralUsd: 500,
      creditLimitUsd: 200,
      deltaUsd,
      status: 'open',
    })[0];
  const leftColOf = (deltaUsd: number) =>
    (at(deltaUsd)?.left ?? []).filter(p => p.kind === 'collateral').reduce((s, p) => s + p.amountUsd, 0);
  expect(leftColOf(-1)).toBe(1);
  expect(leftColOf(0)).toBe(0);
  expect(leftColOf(1)).toBe(0);
  expect(Math.abs(leftColOf(1) - leftColOf(-1))).toBeLessThanOrEqual(1);
});
