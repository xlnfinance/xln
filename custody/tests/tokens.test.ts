import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCustodyTokens, type JurisdictionTokenRegistry } from '../tokens';

const realRegistry = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'jurisdictions', 'jurisdictions.json'), 'utf8'),
) as JurisdictionTokenRegistry;

describe('resolveCustodyTokens', () => {
  test('uses local sequential defaults when jurisdiction has no token map', () => {
    expect(resolveCustodyTokens('arrakis', realRegistry).map(t => [t.tokenId, t.symbol])).toEqual([
      [1, 'USDC'],
      [2, 'WETH'],
      [3, 'USDT'],
    ]);
    expect(resolveCustodyTokens(undefined, realRegistry).map(t => [t.tokenId, t.symbol])).toEqual([
      [1, 'USDC'],
      [2, 'WETH'],
      [3, 'USDT'],
    ]);
  });

  test('matches real deployed public testnet Jurisdictions without crashing', () => {
    expect(resolveCustodyTokens('tempo-moderato', realRegistry).map(t => [t.tokenId, t.symbol])).toEqual([
      [3, 'USDC'],
      [2, 'WETH'],
      [1, 'USDT'],
    ]);
    expect(resolveCustodyTokens('ethereum-sepolia', realRegistry).map(t => [t.tokenId, t.symbol])).toEqual([
      [3, 'USDC'],
      [2, 'WETH'],
      [1, 'USDT'],
    ]);
    expect(resolveCustodyTokens('tron-nile', realRegistry).map(t => [t.tokenId, t.symbol])).toEqual([
      [3, 'USDC'],
      [2, 'WETH'],
      [1, 'USDT'],
    ]);
  });

  test('reserves non-default registry tokenIds so displaced symbols cannot collide', () => {
    expect(
      resolveCustodyTokens('with-dai', {
        jurisdictions: {
          'with-dai': {
            tokens: {
              USDT: { tokenId: 1, decimals: 6 },
              DAI: { tokenId: 2, decimals: 18 },
            },
          },
        },
      }).map(t => [t.tokenId, t.symbol]),
    ).toEqual([
      [3, 'USDC'],
      [4, 'WETH'],
      [1, 'USDT'],
    ]);
  });

  test('fails loudly on duplicate tokenId or decimals mismatch', () => {
    expect(() =>
      resolveCustodyTokens('bad-dup', {
        jurisdictions: {
          'bad-dup': {
            tokens: {
              USDC: { tokenId: 1, decimals: 6 },
              USDT: { tokenId: 1, decimals: 6 },
            },
          },
        },
      }),
    ).toThrow('CUSTODY_TOKEN_ID_DUPLICATE');

    expect(() =>
      resolveCustodyTokens('bad-dec', {
        jurisdictions: {
          'bad-dec': {
            tokens: {
              USDC: { tokenId: 3, decimals: 18 },
            },
          },
        },
      }),
    ).toThrow('CUSTODY_TOKEN_DECIMALS_MISMATCH');
  });
});
