import { STORAGE_SCHEMA_VERSION } from '../../../node/storage/keys';
import { safeStringify } from '../../../protocol/serialization';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { toPublicJurisdictionsPayload } from '../../../node/orchestrator/j-select/jurisdictions';
import { selectPrimaryHubJurisdiction } from '../../../node/orchestrator/j-select/jurisdiction-select';
import { rpcSlotOfPublicPath } from '../../../node/orchestrator/j-select/rpc-slots';

describe('orchestrator public RPC routes', () => {
  test('accepts exact public RPC proxy paths for rpc through rpc8', () => {
    expect(rpcSlotOfPublicPath('/rpc')).toBe(1);
    expect(rpcSlotOfPublicPath('/api/rpc')).toBeNull();
    for (let index = 2; index <= 8; index += 1) {
      expect(rpcSlotOfPublicPath(`/rpc${index}`)).toBe(index);
      expect(rpcSlotOfPublicPath(`/api/rpc${index}`)).toBeNull();
    }
    expect(rpcSlotOfPublicPath('/rpc1')).toBeNull();
    // The list has no last place.
    expect(rpcSlotOfPublicPath('/rpc1000')).toBe(1_000);
    for (const path of ['/rpc0', '/rpc02', '/rpc-2']) expect(rpcSlotOfPublicPath(path)).toBeNull();
    expect(rpcSlotOfPublicPath('/rpc2/unsafe')).toBeNull();
  });

  test('publishes loopback jurisdictions through same-origin rpc slots', () => {
    const contracts = {
      account: `0x${'11'.repeat(20)}`,
      depository: `0x${'22'.repeat(20)}`,
      entityRegistry: `0x${'33'.repeat(20)}`,
      clauseEvaluator: `0x${'44'.repeat(20)}`,
    };
    const payload = JSON.parse(toPublicJurisdictionsPayload({
      shardJurisdictionsPath: '/tmp/unused-jurisdictions.json',
      ephemeralTestnet: true,
      rpcUrls: {
        1: 'http://127.0.0.1:8545',
        2: 'http://127.0.0.1:8546',
        3: 'http://127.0.0.1:8547',
        8: 'http://127.0.0.1:8552',
      },
    }, JSON.stringify({
      version: '1',
      jurisdictions: {
        primary: {
          name: 'Primary',
          status: 'active',
          chainId: 31337,
          rpc: 'http://127.0.0.1:8545',
          entityRegistryDeploymentBlock: 2,
          contracts,
        },
        tron: {
          name: 'Tron',
          status: 'active',
          chainId: 31338,
          rpc: 'http://127.0.0.1:8546',
          entityRegistryDeploymentBlock: 2,
          contracts,
        },
        rpc3: {
          name: 'RPC3',
          status: 'active',
          chainId: 31339,
          rpc: 'http://127.0.0.1:8547',
          entityRegistryDeploymentBlock: 2,
          contracts,
        },
        custom8: {
          name: 'rpc8',
          status: 'active',
          chainId: 31344,
          rpc: '/rpc8',
          entityRegistryDeploymentBlock: 2,
          contracts,
        },
        external: {
          name: 'External',
          status: 'active',
          chainId: 1,
          rpc: 'https://example.invalid/rpc',
          entityRegistryDeploymentBlock: 2,
          contracts,
        },
      },
    })));

    expect(payload.jurisdictions.primary.rpc).toBe('/rpc');
    expect(payload.jurisdictions.tron.rpc).toBe('/rpc2');
    expect(payload.jurisdictions.rpc3.rpc).toBe('/rpc3');
    expect(payload.jurisdictions.custom8.rpc).toBe('/rpc8');
    expect(payload.jurisdictions.external.rpc).toBe('https://example.invalid/rpc');
    expect(payload.ephemeralTestnet).toBe(true);
  });

  const config = {
    shardJurisdictionsPath: '/tmp/unused-jurisdictions.json',
    rpcUrls: { 1: 'http://127.0.0.1:20740', 2: 'http://127.0.0.1:8546' },
  };
  const publishRpc = (rpc: string) => JSON.parse(toPublicJurisdictionsPayload(config,
    safeStringify({ jurisdictions: { test: { rpc } } }))).jurisdictions.test.rpc;

  test.each(['/rpc', '/rpc2', 'https://nile.trongrid.io/jsonrpc', 'http://example.invalid/rpc'])(
    'preserves the explicit public RPC %s', rpc => {
      expect(publishRpc(rpc)).toBe(rpc);
    },
  );

  test.each(['/rpc3', '/rpc9', '/rpc1', '/rpc2/unsafe', '', 'ftp://example.invalid/rpc',
    'http://localhost:9999', 'http://127.0.0.1:9999', 'http://[::1]:9999'])(
    'rejects an unconfigured or invalid RPC %s', rpc => {
      expect(() => publishRpc(rpc)).toThrow('JURISDICTION_PUBLIC_RPC_UNMAPPED:test:');
    },
  );

  test('publishes the repo seed after local provisioning supplies deployment metadata', () => {
    const raw = readFileSync(new URL('../../../../jurisdictions/jurisdictions.json', import.meta.url), 'utf8');
    const seed = JSON.parse(raw);
    // Local deployment metadata comes from provisioning, not from the repo seed.
    for (const key of ['arrakis', 'tron']) seed.jurisdictions[key].entityRegistryDeploymentBlock = 2;
    const published = JSON.parse(toPublicJurisdictionsPayload(config, safeStringify(seed)));
    expect(published.jurisdictions.arrakis.rpc).toBe('/rpc');
    expect(published.jurisdictions.tron.rpc).toBe('/rpc2');
    expect(published.jurisdictions['tron-nile'].rpc).toBe(seed.jurisdictions['tron-nile'].rpc);
  });

  test.each([
    [[31337, 3448148188], true],
    [[31337, 1], false],
    [[728126428], false],
  ] as const)('chains %j make wallet state disposable: %s', (chainIds, disposable) => {
    const jurisdictions = Object.fromEntries(chainIds.map((chainId, index) => [
      `j${index}`,
      { chainId, rpc: 'https://example.invalid/rpc' },
    ]));
    const published = JSON.parse(toPublicJurisdictionsPayload(config, safeStringify({ jurisdictions })));
    expect(published.ephemeralTestnet).toBe(disposable);
    expect(published.storageSchemaVersion).toBe(STORAGE_SCHEMA_VERSION);
  });

  test('rejects malformed jurisdiction JSON instead of publishing it verbatim', () => {
    expect(() => toPublicJurisdictionsPayload({
      shardJurisdictionsPath: '/tmp/unused-jurisdictions.json',
      rpcUrls: {},
    }, '{')).toThrow('PUBLIC_JURISDICTIONS_JSON_INVALID');
  });

  test('rejects an active RPC stack without exact EntityRegistry deployment metadata', () => {
    const config = {
      shardJurisdictionsPath: '/tmp/unused-jurisdictions.json',
      rpcUrls: { 1: 'http://127.0.0.1:8545' },
    };
    const jurisdiction = {
      name: 'Primary',
      chainId: 31337,
      rpc: 'http://127.0.0.1:8545',
      contracts: {
        account: `0x${'11'.repeat(20)}`,
        depository: `0x${'22'.repeat(20)}`,
        entityRegistry: `0x${'33'.repeat(20)}`,
        clauseEvaluator: `0x${'44'.repeat(20)}`,
      },
    };

    for (const entityRegistryDeploymentBlock of [undefined, 0, -1, 1.5]) {
      expect(() => toPublicJurisdictionsPayload(config, JSON.stringify({
        version: '1',
        jurisdictions: {
          primary: {
            ...jurisdiction,
            status: 'active',
            ...(entityRegistryDeploymentBlock === undefined
              ? {}
              : { entityRegistryDeploymentBlock }),
          },
        },
      }))).toThrow(
        entityRegistryDeploymentBlock === undefined
          ? 'PUBLIC_RPC_JURISDICTION_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:primary:undefined'
          : 'PUBLIC_JURISDICTIONS_JSON_INVALID:jurisdiction=primary_FIELDS_INVALID',
      );
    }

    for (const status of ['pending', 'inactive']) {
      expect(() => toPublicJurisdictionsPayload(config, JSON.stringify({
        version: '1',
        jurisdictions: {
          primary: { ...jurisdiction, status },
        },
      }))).not.toThrow();
    }

    const published = JSON.parse(toPublicJurisdictionsPayload(config, JSON.stringify({
      version: '1',
      jurisdictions: {
        primary: { ...jurisdiction, status: 'active', entityRegistryDeploymentBlock: 2 },
      },
    })));
    expect(published.jurisdictions.primary.entityRegistryDeploymentBlock).toBe(2);
  });

  test('rejects every nonempty partial or malformed active RPC contract stack', () => {
    const config = {
      shardJurisdictionsPath: '/tmp/unused-jurisdictions.json',
      rpcUrls: { 1: 'http://127.0.0.1:8545' },
    };
    const base = {
      name: 'Primary',
      status: 'active',
      chainId: 31337,
      rpc: 'http://127.0.0.1:8545',
      entityRegistryDeploymentBlock: 2,
    };
    const serialize = (contracts: Record<string, string>, status = 'active') =>
      toPublicJurisdictionsPayload(config, JSON.stringify({
        version: '1',
        jurisdictions: { primary: { ...base, status, contracts } },
      }));

    expect(() => serialize({
      depository: `0x${'22'.repeat(20)}`,
      entityRegistry: `0x${'33'.repeat(20)}`,
    })).toThrow(
      'PUBLIC_RPC_JURISDICTION_CONTRACT_STACK_INVALID:primary:account,clauseEvaluator',
    );
    expect(() => serialize({
      account: 'not-an-address',
      depository: `0x${'22'.repeat(20)}`,
      entityRegistry: `0x${'33'.repeat(20)}`,
      clauseEvaluator: `0x${'44'.repeat(20)}`,
    })).toThrow(
      'PUBLIC_RPC_JURISDICTION_CONTRACT_STACK_INVALID:primary:account',
    );

    expect(() => serialize({})).not.toThrow();
    expect(() => serialize({ depository: '', entityRegistry: '' })).not.toThrow();
    expect(() => serialize({ depository: `0x${'22'.repeat(20)}` }, 'pending')).not.toThrow();
    expect(() => serialize({ entityRegistry: `0x${'33'.repeat(20)}` }, 'inactive')).not.toThrow();
  });

  test('selects the custody primary jurisdiction key without arrakis coupling', () => {
    const primary = selectPrimaryHubJurisdiction({
      version: '1',
      jurisdictions: {
        tron: {
          name: 'Tron',
          chainId: 31338,
          rpc: 'http://127.0.0.1:8546',
          contracts: { depository: '0x3', entityRegistry: '0x4' },
        },
        base: {
          name: 'Base',
          primary: true,
          chainId: 8453,
          rpc: 'http://127.0.0.1:8545',
          contracts: { depository: '0x5', entityRegistry: '0x6' },
        },
      },
    }, { 2: 'http://127.0.0.1:8546' });

    expect(primary).toEqual({
      key: 'base',
      name: 'Base',
      chainId: 8453,
      depositoryAddress: '0x5',
      entityRegistryAddress: '0x6',
    });
  });
});

test('native aggregate metadata publishes the same-origin REST route without exposing direct node hosts', () => {
  const payload = JSON.parse(toPublicJurisdictionsPayload({
    shardJurisdictionsPath: '/tmp/native-shard.json',
    rpcUrls: { 1: 'http://127.0.0.1:18545/jsonrpc' },
  }, safeStringify({ version: '1', jurisdictions: { native: {
    name: 'Native TVM', status: 'active', mode: 'tron', chainId: 2414086651,
    rpc: 'http://127.0.0.1:18545/jsonrpc', tronFullHost: 'http://127.0.0.1:19090',
    tronSolidityHost: 'http://127.0.0.1:19091', entityRegistryDeploymentBlock: 12,
    contracts: { account: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}`,
      entityRegistry: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}` },
  } } })));
  expect(payload.jurisdictions.native.tronFullHost).toBe('/api/tron/2414086651');
  expect(payload.jurisdictions.native.tronSolidityHost).toBe('/api/tron/2414086651');
});

test('native aggregate proxy uses its selected shard and the shared bounded HTTP handler', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { proxyNativeRest } = await import('../../../node/orchestrator/proxy');
  const dir = mkdtempSync(join(tmpdir(), 'xln-native-proxy-'));
  const shardJurisdictionsPath = join(dir, 'jurisdictions.json');
  writeFileSync(shardJurisdictionsPath, safeStringify({ version: '1', lastUpdated: '2026-10-07',
    defaults: { timeout: 1000, retryAttempts: 1, gasLimit: 100000 }, jurisdictions: { native: {
      name: 'Native TVM', chainId: 2414086651, blockTimeMs: 3000, rpc: 'http://127.0.0.1:18545/jsonrpc',
      mode: 'tron', tronFullHost: 'http://127.0.0.1:19090', tronSolidityHost: 'http://127.0.0.1:19091',
      status: 'active', explorer: '', currency: 'TRX', entityRegistryDeploymentBlock: 12,
      contracts: { entityRegistry: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}` },
    } } }));
  try {
    // Resolving a global/EVM config would reject this chain before reaching the
    // common byte limit. No RPC is sent for an oversized client request.
    const response = await proxyNativeRest(new Request('http://localhost/api/tron/2414086651/walletsolidity/getnowblock', {
      method: 'POST', headers: { 'content-length': String(300 * 1024) }, body: '{}',
    }), {}, { shardJurisdictionsPath, rpcUrls: {} });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'RPC_PROXY_REQUEST_TOO_LARGE' });
  } finally { rmSync(dir, { recursive: true }); }
});
