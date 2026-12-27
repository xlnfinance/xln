import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { prepareDom } from '../../testing/dom';
import { cashPosition } from '../rcpan/position';

const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USDC', decimals: asTokenDecimals(6) }];
const wallet = { entityId: `0x${'11'.repeat(32)}`, signerId: '' };

test('an opened balance offers the simulation, and money without another side says why it has none', async () => {
  prepareDom();
  const { VisualValue } = await import('./VisualValue');
  const base = { name: 'USDC', value: '5.00', position: cashPosition(1, 5_000_000n, 0n, catalog) };
  const shared = renderToStaticMarkup(<VisualValue {...base} open dispute={{ wallet, accounts: [] }} />);
  expect(shared).toContain('data-testid="simulate-dispute"');
  expect(shared).not.toContain('data-testid="dispute-simulation"');
  const plain = renderToStaticMarkup(<VisualValue {...base} open plain />);
  expect(plain).toContain('A dispute does not touch this money');
  expect(plain).not.toContain('data-testid="simulate-dispute"');
  expect(renderToStaticMarkup(<VisualValue {...base} dispute={{ wallet, accounts: [] }} />)).not.toContain('simulate-dispute');
});

test('the end promises no debt only as far as the Reserve that pays holds', async () => {
  prepareDom();
  const { caption } = await import('./DisputeSimulation');
  const end = (paid: bigint, debt: bigint) => caption([{ lane: { mine: 5n, theirs: 0n, weOwe: false, short: paid + debt, paid, debt } }], 3);
  expect(end(0n, 0n)).toBe('No debt remains.');
  expect(end(7n, 0n)).toBe('No debt remains, as long as the Reserve that pays still holds this much when the dispute ends.');
  expect(end(7n, 1n)).toBe('What is still missing stays as a debt in the contract.');
});

test('applyProofClauses reports applied and open clauses in exact evaluation order', async () => {
  const { applyProofClauses } = await import('@xln/core/protocol/dispute/preview');
  const secretHash = `0x${'ab'.repeat(32)}`;
  const { deltas, open, clauses } = applyProofClauses(
    [100n],
    [{
      payments: [{ deltaIndex: 0, amount: 25n, revealedUntilTimestamp: 200, hash: secretHash }],
      swaps: [],
      pulls: [],
      loans: [],
    }],
    { left: [], right: [] },
    { revealedAt: new Map([[secretHash, 150n]]), ladderFill: new Map(), startedAtMs: 0 },
    [1],
  );
  expect(deltas).toEqual([125n]);
  expect(open).toEqual({ payments: 0, orders: 0, pulls: 0 });
  expect(clauses).toHaveLength(1);
  expect(clauses[0]).toMatchObject({ kind: 'payment', status: 'applied', tokenId: 1, deltaApplied: 25n });
});
