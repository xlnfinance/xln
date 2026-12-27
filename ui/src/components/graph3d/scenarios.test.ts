import { expect, test } from 'bun:test';
import { accountBarRowsUsd, evaluateScenario, getGraphScenario } from './scenarios';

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
  expect(row!.left.map(p => [p.kind, p.held, p.amountUsd])).toEqual([
    ['credit', false, 100],
    ['collateral', false, 200],
    ['owed', false, 10],
    ['owed', true, 40],
  ]);
  // Right has 50 unused credit remaining (100 - 50 owed to left).
  expect(row!.right.map(p => [p.kind, p.held, p.amountUsd])).toEqual([
    ['credit', false, 50],
  ]);
});

test('multi-hop payment shifts Δ marker across keyframes without relying on flying sticks', () => {
  const scenario = getGraphScenario('multihop-pay');
  const start = evaluateScenario(scenario, 0);
  const mid = evaluateScenario(scenario, 35);
  const end = evaluateScenario(scenario, 70);
  const startRow = accountBarRowsUsd(start.accounts.find(a => a.id === 'A-H1')!)[0]!;
  const endRow = accountBarRowsUsd(end.accounts.find(a => a.id === 'A-H1')!)[0]!;
  const leftColStart = startRow.left.filter(p => p.kind === 'collateral').reduce((s, p) => s + p.amountUsd, 0);
  const leftColEnd = endRow.left.filter(p => p.kind === 'collateral').reduce((s, p) => s + p.amountUsd, 0);
  expect(leftColEnd).toBeLessThan(leftColStart);
  const midRow = accountBarRowsUsd(mid.accounts.find(a => a.id === 'A-H1')!)[0]!;
  expect(midRow.left.some(p => p.held)).toBe(true);
});
