import { safeStringify } from '../../../protocol/serialization';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildRuntimeJurisdictionsJson, serverJurisdictionName, updateJurisdictionsJson } from '../../../node/api/server/catalog/jurisdictions';

const tempRoots: string[] = [];

const withJurisdictionsPath = (payload: unknown): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-server-jurisdictions-'));
  tempRoots.push(root);
  const path = join(root, 'jurisdictions.json');
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.env['XLN_JURISDICTIONS_PATH'] = path;
  return path;
};

afterEach(() => {
  delete process.env['XLN_JURISDICTIONS_PATH'];
  delete process.env['PUBLIC_RPC'];
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('server jurisdiction writer', () => {
  test('rejects malformed canonical JSON instead of replacing it', async () => {
    const path = withJurisdictionsPath({ version: '1', jurisdictions: {} });
    writeFileSync(path, '{not-json', 'utf8');

    await expect(updateJurisdictionsJson({
      account: '0x0000000000000000000000000000000000000003',
      depository: '0x0000000000000000000000000000000000000004',
      entityRegistry: '0x0000000000000000000000000000000000000005',
      clauseEvaluator: '0x0000000000000000000000000000000000000006',
    }, 'http://127.0.0.1:8545', 31337, undefined, 2)).rejects.toThrow();

    expect(readFileSync(path, 'utf8')).toBe('{not-json');
  });

  test('rejects non-object jurisdiction shapes without rewriting them', async () => {
    const path = withJurisdictionsPath({ version: '1', jurisdictions: {} });
    for (const payload of ['[]', '{"version":"1","jurisdictions":[]}']) {
      writeFileSync(path, payload, 'utf8');
      await expect(updateJurisdictionsJson({
        account: '0x0000000000000000000000000000000000000003',
        depository: '0x0000000000000000000000000000000000000004',
        entityRegistry: '0x0000000000000000000000000000000000000005',
        clauseEvaluator: '0x0000000000000000000000000000000000000006',
      }, 'http://127.0.0.1:8545', 31337, undefined, 2)).rejects.toThrow('JURISDICTIONS_');
      expect(readFileSync(path, 'utf8')).toBe(payload);
    }
  });

  test('returns the selected jurisdiction key and preserves its configured display name', async () => {
    const path = withJurisdictionsPath({
      version: '1',
      lastUpdated: '2026-09-07T00:00:00.000Z',
      defaults: { timeout: 30000, retryAttempts: 3, gasLimit: 1000000 },
      jurisdictions: {
        renamedPrimary: {
          name: 'Base Local',
          blockTimeMs: 1000, explorer: '', currency: 'ETH',
          primary: true,
          status: 'active',
          chainId: 31337,
          rpc: 'http://127.0.0.1:8545',
          contracts: {
            depository: '0x0000000000000000000000000000000000000001',
            entityRegistry: '0x0000000000000000000000000000000000000002',
          },
        },
      },
    });

    const selected = await updateJurisdictionsJson({
      account: '0x0000000000000000000000000000000000000003',
      depository: '0x0000000000000000000000000000000000000004',
      entityRegistry: '0x0000000000000000000000000000000000000005',
      clauseEvaluator: '0x0000000000000000000000000000000000000006',
    }, 'http://127.0.0.1:8545', 31337, undefined, 2);

    expect(selected).toEqual({ key: 'renamedPrimary', name: 'Base Local', blockTimeMs: 1000 });
    const written = JSON.parse(readFileSync(path, 'utf8')) as {
      jurisdictions: Record<string, {
        name?: string;
        entityRegistryDeploymentBlock?: number;
        contracts?: Record<string, string>;
      }>;
    };
    expect(written.jurisdictions['renamedPrimary']?.name).toBe('Base Local');
    expect(written.jurisdictions['renamedPrimary']?.contracts?.['depository'])
      .toBe('0x0000000000000000000000000000000000000004');
    expect(written.jurisdictions['renamedPrimary']?.entityRegistryDeploymentBlock).toBe(2);
    expect(written.jurisdictions['arrakis']).toBeUndefined();
  });

  test('runtime jurisdiction export waits for the full contract set', async () => {
    const partialEnv = {
      activeJurisdiction: 'Testnet',
      state: { jReplicas: new Map([
        ['Testnet', {
          name: 'Testnet',
          chainId: 31337,
          blockTimeMs: 1000,
          entityRegistryDeploymentBlock: 2,
          rpcs: ['http://127.0.0.1:8545'],
          contracts: {
            depository: '0x0000000000000000000000000000000000000001',
            entityRegistry: '0x0000000000000000000000000000000000000002',
          },
        }],
      ]) },
    };

    await expect(buildRuntimeJurisdictionsJson(partialEnv as never)).resolves.toBeNull();

    const completeEnv = {
      activeJurisdiction: 'Testnet',
      state: { jReplicas: new Map([
        ['Testnet', {
          name: 'Testnet',
          chainId: 31337,
          blockTimeMs: 1000,
          entityRegistryDeploymentBlock: 2,
          rpcs: ['http://127.0.0.1:8545'],
          contracts: {
            account: '0x0000000000000000000000000000000000000003',
            depository: '0x0000000000000000000000000000000000000004',
            entityRegistry: '0x0000000000000000000000000000000000000005',
            clauseEvaluator: '0x0000000000000000000000000000000000000006',
          },
        }],
      ]) },
    };

    const json = await buildRuntimeJurisdictionsJson(completeEnv as never);
    expect(json).toBeTruthy();
    const parsed = JSON.parse(String(json));
    expect(parsed.jurisdictions.testnet.contracts).toEqual({
      account: '0x0000000000000000000000000000000000000003',
      depository: '0x0000000000000000000000000000000000000004',
      entityRegistry: '0x0000000000000000000000000000000000000005',
      clauseEvaluator: '0x0000000000000000000000000000000000000006',
    });
    expect(parsed.jurisdictions.testnet.entityRegistryDeploymentBlock).toBe(2);
  });
});

 test('runtime export preserves native transport, block time and complete browser configuration', async () => {
  const contracts = { account: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}`,
    entityRegistry: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}` };
  const config = { name: 'Native TVM', chainId: 2414086651, blockTimeMs: 3000,
    rpc: 'http://127.0.0.1:18545/jsonrpc', mode: 'tron', tronFullHost: 'http://127.0.0.1:19090',
    tronSolidityHost: 'http://127.0.0.1:19091', status: 'active', explorer: '', currency: 'TRX',
    entityRegistryDeploymentBlock: 12, contracts,
    tokens: { USDT: { symbol: 'USDT', decimals: 6, tokenId: 1, address: `0x${'55'.repeat(20)}` } } };
  const defaults = { timeout: 10000, retryAttempts: 3, gasLimit: 10000000 };
  withJurisdictionsPath({ version: '1', lastUpdated: '2026-10-07', defaults, jurisdictions: { native: config } });
  const env = { activeJurisdiction: 'Native TVM', state: { jReplicas: new Map([['Native TVM', {
    name: config.name, chainId: config.chainId, blockTimeMs: config.blockTimeMs, contracts,
    entityRegistryDeploymentBlock: 12, rpcs: [config.rpc] }]]) } };
  const result = JSON.parse(String(await buildRuntimeJurisdictionsJson(env as never)));
  // The key stays the technical one of the network record, whatever name the store shows.
  expect(Object.keys(result.jurisdictions)).toEqual(['native']);
  expect(Object.values(result.jurisdictions)[0]).toMatchObject({ mode: 'tron', blockTimeMs: 3000,
    tronFullHost: config.tronFullHost, tronSolidityHost: config.tronSolidityHost, currency: 'TRX', explorer: '',
    tokens: config.tokens });
  expect(result.defaults).toEqual(defaults);
  const { publicNativeTransports } = await import('../../../node/api/server/rpc/tron-proxy');
  const publicResult = JSON.parse(publicNativeTransports(safeStringify(result)));
  expect(Object.values(publicResult.jurisdictions)[0]).toMatchObject({
    tronFullHost: '/api/tron/2414086651',
    tronSolidityHost: '/api/tron/2414086651', contracts });
  expect(result.jurisdictions).not.toEqual(publicResult.jurisdictions);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () =>
    new Response(publicNativeTransports(safeStringify(result))) });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/jurisdictions`, {
      headers: { Host: 'wallet.example', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'evil.example' },
    });
    const exported = await response.json();
    expect(Object.values(exported.jurisdictions)[0]).toMatchObject({ tronFullHost: '/api/tron/2414086651' });
  } finally { server.stop(true); }
 });

test('an own node shows the published name of its network and keeps it when the site renames the network', () => {
  const stack = { chainId: 31337, contracts: { depository: `0x${'22'.repeat(20)}` } };
  const published = { key: 'arrakis', name: 'Testnet' };
  const empty = { state: { jReplicas: new Map() } } as never;
  expect(serverJurisdictionName(empty, stack, published, true)).toBe('Testnet');
  expect(serverJurisdictionName(empty, stack, published, false)).toBe('arrakis');
  expect(serverJurisdictionName(empty, stack, null, true)).toBe('primary');
  const running = { state: { jReplicas: new Map([['Testnet', { name: 'Testnet', ...stack }]]) } } as never;
  expect(serverJurisdictionName(running, stack, { key: 'arrakis', name: 'Ethereum testnet' }, true)).toBe('Testnet');
  const redeployed = { chainId: 31337, contracts: { depository: `0x${'33'.repeat(20)}` } };
  expect(serverJurisdictionName(running, redeployed, { key: 'arrakis', name: 'Ethereum testnet' }, true)).toBe('Ethereum testnet');
});
