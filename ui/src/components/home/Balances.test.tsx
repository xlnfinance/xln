import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { TokenTotals, WalletView } from '../../runtime/views';

test('an asset without a price shows its amount and no dollar estimate', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { useApp } = await import('../../runtime/store');
  const { TokenRow } = await import('./Balances');
  useApp.setState({
    tokenCatalog: [
      { tokenId: asTokenId(2), symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) },
      // On another network this number belongs to TRX, which has a price.
      { tokenId: asTokenId(4), symbol: 'CONTROL-7', name: 'Control shares', decimals: asTokenDecimals(0) },
    ],
  });
  const row = (tokenId: number, reserve: bigint): string => {
    const total = { tokenId, onchain: 0n, reserve, pending: 0n, secured: 0n, risk: 0n, receivable: 0n, owed: 0n } as TokenTotals;
    return renderToStaticMarkup(
      <TokenRow total={total} lending={0n} wallet={{ accounts: [] } as unknown as WalletView} first open={false} onToggle={() => {}} onAccount={() => {}} />,
    );
  };
  expect(row(2, 10n ** 18n)).toContain('≈ $');
  const shares = row(4, 500_000n);
  expect(shares).toContain('500,000');
  expect(shares).not.toContain('$');
});
