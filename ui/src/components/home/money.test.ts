import { expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';

test('an asset without a price shows its amount and no dollar estimate', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { useApp } = await import('../../runtime/store');
  const { dollarEstimate, rowMoney, tokenMoney } = await import('./money');
  useApp.setState({
    tokenCatalog: [
      { tokenId: asTokenId(2), symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) },
      // On another network this number belongs to TRX, which has a price.
      { tokenId: asTokenId(4), symbol: 'CONTROL-7', name: 'Control shares', decimals: asTokenDecimals(0) },
    ],
  });
  expect(dollarEstimate(2, 10n ** 18n)).toContain('≈ $');
  expect(tokenMoney(4)(500_000n)).toBe('500,000');
  expect(dollarEstimate(4, 500_000n)).toBe('');
  // The column cuts the digits that the opened line still says.
  expect(rowMoney(2)(1_234_567_890_123_456_789n)).toBe('1.234567');
  expect(rowMoney(2)(-1n)).toBe('−<0.000001');
  expect(rowMoney(2)(0n)).toBe('0');
  expect(tokenMoney(2)(1_234_567_890_123_456_789n)).toBe('1.234567890123456789');
});
