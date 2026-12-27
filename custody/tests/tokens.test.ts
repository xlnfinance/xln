import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../bridge/bridge-api';
import { createCustodyCatalog } from '../bridge/markets';
import { claimCustodyStoreIdentity } from '../identity/claim';
import { custodyEntityPin } from '../identity/pin';
import { CustodyStore } from '../store';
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

  test('R3 B5: requires explicit matching decimals and ignores null registry entries without TypeError', () => {
    expect(() =>
      resolveCustodyTokens('missing-decimals', {
        jurisdictions: {
          'missing-decimals': {
            tokens: {
              USDC: { tokenId: 3 },
              WETH: { tokenId: 2, decimals: 18 },
              USDT: { tokenId: 1, decimals: 6 },
            },
          },
        },
      }),
    ).toThrow('CUSTODY_TOKEN_DECIMALS_MISMATCH:missing-decimals:USDC');

    expect(
      resolveCustodyTokens('null-extra', {
        jurisdictions: {
          'null-extra': {
            tokens: {
              EXTRA: null as never,
              USDC: { tokenId: 3, decimals: 6 },
              WETH: { tokenId: 2, decimals: 18 },
              USDT: { tokenId: 1, decimals: 6 },
            },
          },
        },
      }).map(t => [t.tokenId, t.symbol]),
    ).toEqual([[3, 'USDC'], [2, 'WETH'], [1, 'USDT']]);
  });

  test('R3 B3: XLN_JURISDICTIONS_PATH override is honored and missing override fails loudly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-custody-reg-'));
    try {
      const overridePath = join(dir, 'jurisdictions.json');
      writeFileSync(
        overridePath,
        JSON.stringify({
          jurisdictions: {
            testnet: {
              tokens: {
                USDT: { tokenId: 1, decimals: 6 },
                WETH: { tokenId: 2, decimals: 18 },
                USDC: { tokenId: 3, decimals: 6 },
              },
            },
          },
        }),
      );
      const marketsUrl = join(import.meta.dir, '..', 'bridge', 'markets.ts');
      const ok = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `import { getAsset } from ${JSON.stringify(marketsUrl)}; console.log(JSON.stringify({ usdt: getAsset('USDT').tokenId, usdc: getAsset('USDC').tokenId }));`,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', CUSTODY_JURISDICTION_ID: 'testnet', XLN_JURISDICTIONS_PATH: overridePath },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.stdout.toString())).toEqual({ usdt: 1, usdc: 3 });

      const missing = Bun.spawnSync(
        [process.execPath, '-e', `import ${JSON.stringify(marketsUrl)};`],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            CUSTODY_JURISDICTION_ID: 'testnet',
            XLN_JURISDICTIONS_PATH: join(dir, 'does-not-exist.json'),
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr.toString()).toContain('CUSTODY_JURISDICTIONS_FILE_MISSING');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R3 B4: standalone reconcile.ts resolves assets from pinned ledger jurisdiction and rejects mismatched env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-custody-rec-'));
    try {
      const dbPath = join(dir, 'custody.sqlite');
      claimCustodyStoreIdentity(dbPath, custodyEntityPin('tempo-moderato', '0x' + '11'.repeat(32), '0x' + '22'.repeat(20)));
      const bridgeUrl = join(import.meta.dir, '..', 'bridge', 'bridge-api.ts');
      const storeUrl = join(import.meta.dir, '..', 'store.ts');
      const init = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `import { Bridge } from ${JSON.stringify(bridgeUrl)}; import { CustodyStore } from ${JSON.stringify(storeUrl)}; ` +
          `const store = new CustodyStore(${JSON.stringify(dbPath)}); ` +
          `new Bridge(store, { mode: 'custody', dbPath: ${JSON.stringify(dbPath)}, enabled: [] }, 'http://localhost:8080/ui/'); ` +
          `const userId = 'usr_tempo_reconcile'; ` +
          `store.db.run("INSERT INTO deposits(event_key,user_id,from_entity_id,hashlock,token_id,amount_minor,description,frame_height,created_at,credited) VALUES('ev1',?,'0xaa','0xbb',1,'10000000','test',1,1,1)", [userId]); ` +
          `store.db.run("INSERT INTO balances(user_id,token_id,amount_minor,updated_at) VALUES(?,1,'10000000',1)", [userId]); ` +
          `store.close();`,
        ],
        { env: { PATH: process.env['PATH'] ?? '', CUSTODY_JURISDICTION_ID: 'tempo-moderato' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(init.exitCode).toBe(0);

      const reconcileScript = join(import.meta.dir, '..', 'reconcile.ts');
      const noEnv = Bun.spawnSync(
        [process.execPath, reconcileScript, dbPath],
        { env: { PATH: process.env['PATH'] ?? '' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(noEnv.exitCode).toBe(0);
      const parsed = JSON.parse(noEnv.stdout.toString()) as { ok: boolean; assets: Record<string, { total: string }> };
      expect(parsed.ok).toBe(true);
      expect(parsed.assets['USDT']?.total).toBe('10');
      expect(parsed.assets['USDC']?.total).toBe('0');

      const mismatch = Bun.spawnSync(
        [process.execPath, reconcileScript, dbPath],
        { env: { PATH: process.env['PATH'] ?? '', CUSTODY_JURISDICTION_ID: 'arrakis' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(mismatch.exitCode).not.toBe(0);
      expect(mismatch.stderr.toString()).toContain('RECONCILE_JURISDICTION_MISMATCH');

      // Whitespace-only XLN_JURISDICTIONS_PATH falls back to sibling jurisdictions.json.
      writeFileSync(
        join(dir, 'jurisdictions.json'),
        JSON.stringify({
          jurisdictions: {
            'tempo-moderato': {
              tokens: {
                USDT: { tokenId: 1, decimals: 6 },
                WETH: { tokenId: 2, decimals: 18 },
                USDC: { tokenId: 3, decimals: 6 },
              },
            },
          },
        }),
      );
      const whitespaceEnv = Bun.spawnSync(
        [process.execPath, reconcileScript, dbPath],
        { env: { PATH: process.env['PATH'] ?? '', XLN_JURISDICTIONS_PATH: '   ' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(whitespaceEnv.exitCode).toBe(0);

      // Tampered exchange_markets.grid must fail loudly.
      const tampered = new CustodyStore(dbPath);
      tampered.db.run("UPDATE exchange_markets SET grid = 'tampered' WHERE market = 'BTC-USDT'");
      tampered.close();
      const badGrid = Bun.spawnSync(
        [process.execPath, reconcileScript, dbPath],
        { env: { PATH: process.env['PATH'] ?? '' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(badGrid.exitCode).not.toBe(0);
      expect(badGrid.stderr.toString()).toContain('EXCHANGE_MARKET_GRID_MISMATCH:BTC-USDT');

      // Deleting an exchange_markets row must also fail loudly.
      const missingRow = new CustodyStore(dbPath);
      missingRow.db.run("DELETE FROM exchange_markets WHERE market = 'BTC-USDT'");
      missingRow.close();
      const missingGrid = Bun.spawnSync(
        [process.execPath, reconcileScript, dbPath],
        { env: { PATH: process.env['PATH'] ?? '' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(missingGrid.exitCode).not.toBe(0);
      expect(missingGrid.stderr.toString()).toContain('EXCHANGE_MARKET_MISSING');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('C1.1: malformed override JSON, tokens:null, and empty-string custody_entity pin fail loudly', () => {
    expect(() =>
      resolveCustodyTokens('bad-tokens', {
        jurisdictions: { 'bad-tokens': { tokens: null as never } },
      }),
    ).toThrow('CUSTODY_TOKEN_MAP_INVALID:bad-tokens');
    const dir = mkdtempSync(join(tmpdir(), 'xln-custody-c1-'));
    try {
      const marketsUrl = join(import.meta.dir, '..', 'bridge', 'markets.ts');
      for (const payload of ['null', '{"jurisdictions": null}', '[]', '{"jurisdictions": []}']) {
        const overridePath = join(dir, 'bad-jurisdictions.json');
        writeFileSync(overridePath, payload);
        const bad = Bun.spawnSync(
          [process.execPath, '-e', `import ${JSON.stringify(marketsUrl)};`],
          {
            env: { PATH: process.env['PATH'] ?? '', CUSTODY_JURISDICTION_ID: 'testnet', XLN_JURISDICTIONS_PATH: overridePath },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        expect(bad.exitCode).not.toBe(0);
        expect(bad.stderr.toString()).toContain('CUSTODY_JURISDICTIONS_FILE_INVALID');
      }

      const dbPath = join(dir, 'empty-pin.sqlite');
      const store = new CustodyStore(dbPath);
      new Bridge(store, { mode: 'custody', dbPath, enabled: [] }, 'http://localhost:8080/ui/');
      store.db.run("INSERT OR REPLACE INTO service_state(key, value) VALUES('custody_entity', '')");
      store.close();
      const reconcileScript = join(import.meta.dir, '..', 'reconcile.ts');
      const emptyPin = Bun.spawnSync(
        [process.execPath, reconcileScript, dbPath],
        { env: { PATH: process.env['PATH'] ?? '' }, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(emptyPin.exitCode).not.toBe(0);
      expect(emptyPin.stderr.toString()).toContain('INVALID_CUSTODY_ENTITY_PIN');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
