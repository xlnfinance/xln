import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { expect, test } from 'bun:test';
import { prepareSwapOrderForDimensions } from '@xln/core/books/swap/types';
import type { TokenCatalogEntry } from '../../token-meta';
import { projectSwapTargetAccount, tokenCatalogMeta } from './metadata';
import { crossBookMarket } from '../cross-book';

const tron: TokenCatalogEntry[] = [
  { tokenId: asTokenId(2), symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) },
  { tokenId: asTokenId(3), symbol: 'USDT', name: 'Tron Tether', decimals: asTokenDecimals(6) },
  { tokenId: asTokenId(4), symbol: 'TRX', name: 'Tron', decimals: asTokenDecimals(6) },
];
const destination: TokenCatalogEntry[] = [{ tokenId: asTokenId(3), symbol: 'DEST', name: 'Destination asset', decimals: asTokenDecimals(8) }];

test('destination token metadata never substitutes a different Depository asset with the same id', () => {
  expect(tokenCatalogMeta(tron, 4).symbol).toBe('TRX');
  expect(tokenCatalogMeta(destination, 4).symbol).toBe('?');
  expect(tokenCatalogMeta([], 3).symbol).toBe('?');
  const give = tokenCatalogMeta(tron, 2);
  const want = tokenCatalogMeta(destination, 3);
  expect(want.symbol).toBe('DEST');
  expect(want.decimals).toBe(asTokenDecimals(8));
  const order = prepareSwapOrderForDimensions(2, 3, 10n ** 18n, 2500n * 10n ** 8n, {
    giveTokenDecimals: give.decimals,
    wantTokenDecimals: want.decimals,
  });
  expect(order?.priceTicks).toBe(25_000_000n);
  expect(order?.effectiveWant).toBe(2500n * 10n ** 8n);
});

test('same token id across chains retains distinct units and one market in both directions', () => {
  const source = { jurisdiction: `stack:31338:0x${'11'.repeat(20)}`, tokenId: asTokenId(3), hubId: `0x${'aa'.repeat(32)}` };
  const target = { jurisdiction: `stack:31337:0x${'22'.repeat(20)}`, tokenId: asTokenId(3), hubId: `0x${'bb'.repeat(32)}` };
  expect([tokenCatalogMeta(tron, 3).decimals, tokenCatalogMeta(destination, 3).decimals].map(Number)).toEqual([6, 8]);
  const market = crossBookMarket(source, target);
  expect(market.sourceIsBase).toBe(false);
  const reverse = crossBookMarket(target, source);
  expect(reverse.pairId).toBe(market.pairId);
  expect(reverse.sourceIsBase).toBe(true);
});

test('projectSwapTargetAccount preserves null missing sentinel separately from undefined loading', () => {
  const sample = { height: 1 };
  expect(projectSwapTargetAccount(undefined)).toBeUndefined();
  expect(projectSwapTargetAccount(null)).toBeNull();
  expect(projectSwapTargetAccount({ state: sample })).toBe(sample);
});
