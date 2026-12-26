import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCustodyCatalog } from '../bridge/markets';
import { MAX_XLN_TOKEN_ID, resolveCustodyTokens, type JurisdictionTokenRegistry } from '../tokens';

const realRegistry = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'jurisdictions', 'jurisdictions.json'), 'utf8'),
) as JurisdictionTokenRegistry;

describe('resolveCustodyTokens & unified catalog', () => {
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
    expect(resolveCustodyTokens('testnet', realRegistry).map(t => [t.tokenId, t.symbol])).toEqual([
      [1, 'USDC'],
      [2, 'WETH'],
      [3, 'USDT'],
    ]);
  });

  test('unifies resolved tokenIds across XLN_ASSETS, getAsset and getMarket for tempo-moderato', () => {
    const resolved = resolveCustodyTokens('tempo-moderato', realRegistry);
    expect(resolved.map(t => [t.tokenId, t.symbol])).toEqual([
      [3, 'USDC'],
      [2, 'WETH'],
      [1, 'USDT'],
    ]);
    const catalog = createCustodyCatalog(resolved);
    expect(catalog.getAsset('USDT').tokenId).toBe(1);
    expect(catalog.getAsset('WETH').tokenId).toBe(2);
    expect(catalog.getAsset('USDC').tokenId).toBe(3);
    expect(catalog.getMarket('BTC-USDC').quote.tokenId).toBe(3);
    expect(catalog.getMarket('BTC-USDT').quote.tokenId).toBe(1);
    expect(catalog.xlnAssets.find(a => a.tokenId === 3)?.symbol).toBe('USDC');
  });

  test('fails loudly when a deployed Jurisdiction omits required Custody tokens', () => {
    expect(() => resolveCustodyTokens('ethereum-sepolia', realRegistry)).toThrow(
      'CUSTODY_TOKEN_UNREGISTERED:ethereum-sepolia:USDC',
    );
    expect(() => resolveCustodyTokens('tron-nile', realRegistry)).toThrow(
      'CUSTODY_TOKEN_UNREGISTERED:tron-nile:USDC',
    );
  });

  test('supports displaced tokenIds >= 4 when explicitly registered', () => {
    const resolved = resolveCustodyTokens('with-dai', {
      jurisdictions: {
        'with-dai': {
          tokens: {
            USDT: { tokenId: 1, decimals: 6 },
            DAI: { tokenId: 2, decimals: 18 },
            USDC: { tokenId: 3, decimals: 6 },
            WETH: { tokenId: 4, decimals: 18 },
          },
        },
      },
    });
    expect(resolved.map(t => [t.tokenId, t.symbol])).toEqual([
      [3, 'USDC'],
      [4, 'WETH'],
      [1, 'USDT'],
    ]);
    const catalog = createCustodyCatalog(resolved);
    expect(catalog.getAsset('WETH').tokenId).toBe(4);
  });

  test('fails loudly on duplicate tokenId, decimals mismatch, or native-asset ID collision', () => {
    expect(() =>
      resolveCustodyTokens('bad-dup', {
        jurisdictions: {
          'bad-dup': {
            tokens: {
              USDC: { tokenId: 1, decimals: 6 },
              USDT: { tokenId: 1, decimals: 6 },
              WETH: { tokenId: 2, decimals: 18 },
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
              WETH: { tokenId: 2, decimals: 18 },
              USDT: { tokenId: 1, decimals: 6 },
            },
          },
        },
      }),
    ).toThrow('CUSTODY_TOKEN_DECIMALS_MISMATCH');

    expect(() =>
      resolveCustodyTokens('bad-native-collision', {
        jurisdictions: {
          'bad-native-collision': {
            tokens: {
              USDC: { tokenId: MAX_XLN_TOKEN_ID + 1, decimals: 6 },
              WETH: { tokenId: 2, decimals: 18 },
              USDT: { tokenId: 1, decimals: 6 },
            },
          },
        },
      }),
    ).toThrow('CUSTODY_TOKEN_ID_COLLIDES_NATIVE');
  });

  test('process bootstrap of markets.ts respects CUSTODY_JURISDICTION_ID end-to-end', () => {
    const marketsUrl = join(import.meta.dir, '..', 'bridge', 'markets.ts');
    const tempo = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { getAsset, XLN_ASSETS, CUSTODY_TOKENS } from ${JSON.stringify(marketsUrl)};
         console.log(JSON.stringify({
           usdt: getAsset('USDT').tokenId,
           usdc: getAsset('USDC').tokenId,
           byId3: XLN_ASSETS.find(a => a.tokenId === 3)?.symbol,
           tokens: CUSTODY_TOKENS.map(t => [t.tokenId, t.symbol]),
         }));`,
      ],
      { env: { PATH: process.env['PATH'] ?? '', CUSTODY_JURISDICTION_ID: 'tempo-moderato' }, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(tempo.exitCode).toBe(0);
    expect(JSON.parse(tempo.stdout.toString())).toEqual({
      usdt: 1,
      usdc: 3,
      byId3: 'USDC',
      tokens: [[3, 'USDC'], [2, 'WETH'], [1, 'USDT']],
    });

    const sepolia = Bun.spawnSync(
      [process.execPath, '-e', `import ${JSON.stringify(marketsUrl)};`],
      { env: { PATH: process.env['PATH'] ?? '', CUSTODY_JURISDICTION_ID: 'ethereum-sepolia' }, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(sepolia.exitCode).not.toBe(0);
    expect(sepolia.stderr.toString()).toContain('CUSTODY_TOKEN_UNREGISTERED:ethereum-sepolia:USDC');
  });
});
