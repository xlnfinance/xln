import { afterAll, afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JTokenInfo } from '../../../jurisdiction/adapter/types';
import { safeStringify } from '../../../protocol/serialization';
import { requiredHubTokenCount, selectHubTokenCatalog, tokenIdsForHubJurisdiction } from '../../../node/orchestrator/hub/node/token-catalog';
import { planMarketMakerIdentityLabels } from '../../../node/orchestrator/mesh/mesh-common';
import { jurisdictionTokenIds, resetMeshJurisdictionsCache } from '../../../node/orchestrator/mesh/mesh-jurisdictions';
import { buildMarketMakerCrossTokenPairs, buildMarketMakerOfferSpecs } from '../../../node/orchestrator/market-maker/node/mm-node-core';

const TRON = 728126428;
const ATTACHED = ['XLN_JURISDICTIONS_PATH', 'XLN_JURISDICTIONS_SHA256', 'XLN_ATTACHED_PRIMARY_KEY', 'XLN_ATTACHED_PRIMARY_CHAIN_ID',
  'XLN_ATTACHED_NATIVE_KEY', 'XLN_ATTACHED_NATIVE_CHAIN_ID'] as const;
const saved = ATTACHED.map(key => [key, process.env[key]] as const);
const dir = mkdtempSync(join(tmpdir(), 'xln-attached-tokens-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetMeshJurisdictionsCache();
});

const address = (byte: string): string => '0x' + byte.repeat(20);
const tokens = (...symbols: string[]) => Object.fromEntries(symbols.map((symbol, index) =>
  [symbol, { symbol, tokenId: index + 1, decimals: symbol === 'WETH' ? 18 : 6, address: address(`5${index}`) }]));

const attach = (evmTokens: object, nativeTokens: object | undefined): void => {
  const base = { status: 'active', blockTimeMs: 1000, entityRegistryDeploymentBlock: 2, explorer: '', currency: 'USD',
    contracts: { account: address('11'), depository: address('22'), entityRegistry: address('33'), clauseEvaluator: address('44') } };
  const text = safeStringify({ version: '1', lastUpdated: '2026-01-01T00:00:00Z', defaults: { timeout: 1000, retryAttempts: 1, gasLimit: 1 },
    jurisdictions: {
      eth: { ...base, name: 'Ethereum', chainId: 1, mode: 'rpc', rpc: 'https://evm.example', tokens: evmTokens },
      trx: { ...base, name: 'TRON', chainId: TRON, mode: 'tron', rpc: 'https://native.example/jsonrpc',
        tronFullHost: 'https://native.example', ...(nativeTokens ? { tokens: nativeTokens } : {}) },
    } });
  const path = join(dir, 'record.json');
  writeFileSync(path, text);
  Object.assign(process.env, {
    XLN_JURISDICTIONS_PATH: path, XLN_JURISDICTIONS_SHA256: createHash('sha256').update(text).digest('hex'),
    XLN_ATTACHED_PRIMARY_KEY: 'eth', XLN_ATTACHED_PRIMARY_CHAIN_ID: '1', XLN_ATTACHED_NATIVE_KEY: 'trx', XLN_ATTACHED_NATIVE_CHAIN_ID: String(TRON),
  });
  resetMeshJurisdictionsCache();
};

const registry = (...ids: number[]): JTokenInfo[] => ids.map(tokenId => ({
  tokenId, symbol: `T${tokenId}`, name: 'Token', decimals: 6, address: address('66'), tokenType: 0, externalTokenId: 0n }));

test('attached hubs need exactly the assets the pinned record lists on each chain', () => {
  attach(tokens('USDT', 'WETH', 'USDC'), tokens('USDT'));
  expect(requiredHubTokenCount(1)).toBe(3);
  expect(requiredHubTokenCount(TRON)).toBe(1);
  expect(tokenIdsForHubJurisdiction({ jurisdictionName: 'TRON', chainId: TRON })).toEqual([1]);
  // An asset listed on the chain later is not part of this deployment until a new record names it.
  expect(selectHubTokenCatalog(registry(1, 2), TRON, [1]).map(token => token.tokenId)).toEqual([1]);
  expect(() => selectHubTokenCatalog(registry(1, 2), 1, [1, 2, 3])).toThrow('HUB_TOKEN_CATALOG_INCOMPLETE');
  expect(() => jurisdictionTokenIds({ name: 'TRON', chainId: 31337 })).toThrow('ATTACHED_TOKEN_LIST_MISSING:31337');
});

test('a record without a usable list stops the start instead of borrowing the catalog', () => {
  attach(tokens('USDT', 'WETH', 'USDC'), undefined);
  expect(() => jurisdictionTokenIds({ name: 'TRON', chainId: TRON })).toThrow(`ATTACHED_TOKEN_LIST_MISSING:${TRON}`);
  attach(tokens('USDT', 'WETH', 'USDC'), { USDT: { ...tokens('USDT')['USDT'], tokenId: 2 } });
  expect(() => jurisdictionTokenIds({ name: 'TRON', chainId: TRON })).toThrow('JURISDICTION_trx_TOKENS_IDS_INVALID');
});

test('the market maker quotes only assets that exist on both chains and share one committed rate', () => {
  attach(tokens('USDT', 'WETH', 'USDC'), tokens('USDT'));
  const [evm, tron] = [jurisdictionTokenIds({ chainId: 1 }), jurisdictionTokenIds({ chainId: TRON })];
  expect(planMarketMakerIdentityLabels('mm-1', 'MM', tron)).toEqual([{ samePairIndex: 0, signerLabel: 'mm-1', profileName: 'MM' }]);
  expect(planMarketMakerIdentityLabels('mm-1', 'MM', evm)).toHaveLength(3);
  expect(buildMarketMakerOfferSpecs([address('77')], tron)).toEqual([]);
  expect(buildMarketMakerOfferSpecs([address('77')], evm).every(spec => spec.pairId === '1/3')).toBe(true);
  expect(buildMarketMakerCrossTokenPairs(evm, tron)).toEqual([1, 3].map(sourceTokenId => ({ sourceTokenId, targetTokenId: 1 })));
  expect(buildMarketMakerCrossTokenPairs(tron, evm)).toEqual([1, 3].map(targetTokenId => ({ sourceTokenId: 1, targetTokenId })));
});
