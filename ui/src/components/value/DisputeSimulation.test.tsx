import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { cashPosition } from '../rcpan/position';

const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USDC', decimals: asTokenDecimals(6) }];
const wallet = { entityId: `0x${'11'.repeat(32)}`, signerId: '' };

test('an opened balance offers the simulation, and money without another side says why it has none', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { VisualValue } = await import('./VisualValue');
  const base = { name: 'USDC', value: '5.00', position: cashPosition(1, 5_000_000n, 0n, catalog) };
  const shared = renderToStaticMarkup(<VisualValue {...base} open dispute={{ wallet, accounts: [], tokenId: 1 }} />);
  expect(shared).toContain('data-testid="simulate-dispute"');
  expect(shared).not.toContain('data-testid="dispute-simulation"');
  const plain = renderToStaticMarkup(<VisualValue {...base} open plain />);
  expect(plain).toContain('A dispute does not touch this money');
  expect(plain).not.toContain('data-testid="simulate-dispute"');
  expect(renderToStaticMarkup(<VisualValue {...base} dispute={{ wallet, accounts: [] }} />)).not.toContain('simulate-dispute');
});
