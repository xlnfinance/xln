import { expect, test } from 'bun:test';
import { asTokenId } from '@xln/core/protocol/units';
import { moneyAsset } from './money-asset';

const row = (asset: 'USDC' | 'USDT' | 'WETH' | 'TRX', tokenId: number) => ({ asset, tokenId, address: `0x${String(tokenId).repeat(40)}` });

test('the money of a network is the dollar that its configuration names, whatever its number', () => {
  expect(moneyAsset([row('WETH', 1), row('USDT', 3)])?.tokenId).toBe(asTokenId(3));
  // Several dollars: the one listed first.
  expect(moneyAsset([row('USDC', 7), row('USDT', 4)])?.tokenId).toBe(asTokenId(4));
});

test('a network that names no dollar has no money asset, and number 1 does not stand in for it', () => {
  expect(moneyAsset([row('WETH', 1), row('TRX', 2)])).toBeNull();
  expect(moneyAsset([])).toBeNull();
  expect(moneyAsset(undefined)).toBeNull();
});
