import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { ensureNativeContractArtifacts } from '../../fixtures/jurisdiction/native-contract-artifacts';
import {
  deployRpc2JurisdictionStack, provisionPrimaryRpcJurisdictionStack,
  readShardJurisdictions, resetLocalAnvilChains, seedShardJurisdictions, syncCanonicalJurisdictionsFromShard,
} from '../../../node/orchestrator/j-select/jurisdictions';
import {
  assertCanonicalRpcContractStack,
  findMissingRpcContractCode,
  type RpcContractAddresses,
} from '../../../node/orchestrator/bootstrap/contract-readiness';

const addresses = {
  account: `0x${'11'.repeat(20)}`,
  depository: `0x${'22'.repeat(20)}`,
  entityRegistry: `0x${'33'.repeat(20)}`,
  clauseEvaluator: `0x${'44'.repeat(20)}`,
} satisfies Required<RpcContractAddresses>;

test('portable contract artifacts carry bounded immutable metadata without build-info', () => {
  const root = join(import.meta.dir, '..', '..', '..', '..');
  const immutableGroupCounts = new Map<string, number>();

  for (const contractName of [
    'Court',
    'Depository',
    'DepositoryBounds',
    'EntityRegistry',
    'HankoVerifier',
    'HashLadderRegistry',
    'ClauseEvaluator',
  ]) {
    const artifact = JSON.parse(readFileSync(
      join(root, 'frontend', 'static', 'contracts', `${contractName}.json`),
      'utf8',
    ));
    expect(artifact.immutableReferences).toBeDefined();
    const deployedBytes = (String(artifact.deployedBytecode).length - 2) / 2;
    for (const references of Object.values(artifact.immutableReferences) as Array<
      Array<{ start: number; length: number }>
    >) {
      expect(references.length).toBeGreaterThan(0);
      for (const reference of references) {
        expect(reference.length).toBe(32);
        expect(reference.start).toBeGreaterThanOrEqual(0);
        expect(reference.start + reference.length).toBeLessThanOrEqual(deployedBytes);
      }
    }
    immutableGroupCounts.set(contractName, Object.keys(artifact.immutableReferences).length);
  }

  expect(immutableGroupCounts.get('Court')).toBe(1);
  expect(immutableGroupCounts.get('Depository')).toBeGreaterThan(0);
  // Solidity libraries embed their own deployment address as a synthetic
  // immutable. Readiness must materialize it from actual code, not compare the
  // zero placeholder or trust an extra configuration field.
  expect(immutableGroupCounts.get('HashLadderRegistry')).toBe(1);
  expect(immutableGroupCounts.get('DepositoryBounds')).toBe(1);
});

test('contract readiness checks every required address in one bounded RPC batch', async () => {
  const seenMethods: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const batch = await request.json() as Array<{ id: number; method: string; params: string[] }>;
      seenMethods.push(...batch.map((entry) => entry.method));
      return Response.json(batch.map((entry) => ({
        jsonrpc: '2.0',
        id: entry.id,
        result: entry.params[0]?.toLowerCase() === addresses.clauseEvaluator?.toLowerCase() ? '0x' : '0x6000',
      })).reverse());
    },
  });
  try {
    const missing = await findMissingRpcContractCode(`http://127.0.0.1:${server.port}`, addresses);
    expect(missing).toEqual([`clauseEvaluator:${addresses.clauseEvaluator}`]);
    expect(seenMethods).toEqual(Array(4).fill('eth_getCode'));
  } finally {
    await server.stop(true);
  }
});

test('contract readiness reports absent addresses without issuing invalid RPC calls', async () => {
  expect(await findMissingRpcContractCode('http://127.0.0.1:1', {})).toEqual([
    'account:missing',
    'depository:missing',
    'entityRegistry:missing',
    'clauseEvaluator:missing',
  ]);
});

function canonicalRpcFixture(mode: 'rpc' | 'tron', chainId: number, graph: RpcContractAddresses) {
  const root = join(import.meta.dir, '..', '..', '..', '..');
  const artifactDir = mode === 'rpc' ? 'frontend/static/contracts' : 'jurisdictions/build-tron/contracts';
  const libAddresses: Record<string, string> = {
    Court: String(graph.account),
    DepositoryBounds: `0x${'55'.repeat(20)}`,
    HankoVerifier: `0x${'66'.repeat(20)}`,
    HashLadderRegistry: `0x${'77'.repeat(20)}`,
    NftCustody: `0x${'88'.repeat(20)}`,
  };
  const materialize = (name: string, selfAddress?: string): string => {
    const artifact = JSON.parse(readFileSync(join(root, artifactDir, `${name}.json`), 'utf8')) as {
      deployedBytecode: string;
      deployedLinkReferences: Record<string, Record<string, Array<{ start: number; length: number }>>>;
      immutableReferences: Record<string, Array<{ start: number; length: number }>>;
    };
    let hex = artifact.deployedBytecode.slice(2);
    for (const libs of Object.values(artifact.deployedLinkReferences)) {
      for (const [libName, refs] of Object.entries(libs)) {
        const addrHex = String(libAddresses[libName]).slice(2).toLowerCase();
        for (const ref of refs) {
          const offset = ref.start * 2;
          hex = `${hex.slice(0, offset)}${addrHex}${hex.slice(offset + ref.length * 2)}`;
        }
      }
    }
    const word = String(selfAddress ?? `0x${'99'.repeat(20)}`).slice(2).toLowerCase().padStart(64, '0');
    for (const refs of Object.values(artifact.immutableReferences)) {
      for (const ref of refs) {
        const offset = ref.start * 2;
        hex = `${hex.slice(0, offset)}${word}${hex.slice(offset + 64)}`;
      }
    }
    return `0x${hex}`;
  };
  const codeByAddress = new Map<string, string>([
    [String(graph.account).toLowerCase(), materialize('Court', graph.account)],
    [String(graph.depository).toLowerCase(), materialize('Depository')],
    [String(graph.entityRegistry).toLowerCase(), materialize('EntityRegistry')],
    [String(graph.clauseEvaluator).toLowerCase(), materialize('ClauseEvaluator')],
    [String(libAddresses['DepositoryBounds']).toLowerCase(), materialize('DepositoryBounds', libAddresses['DepositoryBounds'])],
    [String(libAddresses['HankoVerifier']).toLowerCase(), materialize('HankoVerifier')],
    [String(libAddresses['HashLadderRegistry']).toLowerCase(), materialize('HashLadderRegistry', libAddresses['HashLadderRegistry'])],
    [String(libAddresses['NftCustody']).toLowerCase(), materialize('NftCustody', libAddresses['NftCustody'])],
  ]);
  const callResults = new Map<string, string>([
    ['0x0bb18d3f', `0x${'0'.repeat(24)}${String(graph.entityRegistry).slice(2)}`],
    ['0xa8b90116', `0x${'0'.repeat(24)}${String(graph.clauseEvaluator).slice(2)}`],
  ]);
  const methods = new Set<string>();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async (request) => {
      type RpcRequest = { id: number; method: string; params: Array<string | { data?: string }> };
      const body = await request.json() as RpcRequest | RpcRequest[];
      const answer = (entry: RpcRequest) => {
        methods.add(entry.method);
        if (entry.method === 'eth_chainId') return { jsonrpc: '2.0', id: entry.id, result: `0x${chainId.toString(16)}` };
        if (entry.method === 'eth_getCode') {
          return { jsonrpc: '2.0', id: entry.id, result: codeByAddress.get(String(entry.params[0]).toLowerCase()) ?? '0x' };
        }
        if (entry.method === 'eth_call') {
          const call = entry.params[0] as { data?: string };
          return { jsonrpc: '2.0', id: entry.id, result: callResults.get(String(call.data).toLowerCase()) ?? '0x' };
        }
        return { jsonrpc: '2.0', id: entry.id, error: { message: 'unsupported' } };
      };
      return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
    },
  });
  return { server, url: server.url.href, methods, codeByAddress, callResults };
}

test('assertCanonicalRpcContractStack resolves canonical Court/EntityRegistry/ClauseEvaluator bytecode and bindings', async () => {
  const fixture = canonicalRpcFixture('rpc', 1, addresses);
  try {
    await expect(assertCanonicalRpcContractStack(fixture.url, addresses, 'TEST_CANONICAL')).resolves.toBeUndefined();
  } finally {
    await fixture.server.stop(true);
  }
});

test('attach-existing verifies both operator graphs without provisioning, resetting or rewriting either record', async () => {
  await ensureNativeContractArtifacts();
  const nativeContracts = { ...addresses, depository: `0x${'aa'.repeat(20)}` };
  const evm = canonicalRpcFixture('rpc', 1, addresses);
  const native = canonicalRpcFixture('tron', 728126428, nativeContracts);
  const dir = mkdtempSync(join(tmpdir(), 'xln-attach-existing-'));
  const config = { shardJurisdictionsPath: join(dir, 'record.json'), rpcUrls: { 1: evm.url }, rpc2Url: native.url,
    attachExisting: { primaryKey: 'ethereum-mainnet', nativeKey: 'tron-mainnet' } };
  const primary = { status: 'active', mode: 'rpc', chainId: 1, entityRegistryDeploymentBlock: 123, contracts: addresses };
  const secondary = { status: 'active', mode: 'tron', chainId: 728126428, tronFullHost: 'https://unused.invalid',
    entityRegistryDeploymentBlock: 456, contracts: nativeContracts };
  const record = safeStringify({ jurisdictions: { 'ethereum-mainnet': primary, 'tron-mainnet': secondary } });
  writeFileSync(config.shardJurisdictionsPath, record);
  try {
    expect(readShardJurisdictions(config)).toBe(record);
    await expect(resetLocalAnvilChains(config)).rejects.toThrow('ATTACH_EXISTING_RESET_FORBIDDEN');
    expect(() => seedShardJurisdictions(config)).toThrow('ATTACH_EXISTING_SEED_FORBIDDEN');
    expect(() => syncCanonicalJurisdictionsFromShard(config)).toThrow('ATTACH_EXISTING_SYNC_FORBIDDEN');
    for (const [fixture, prepare, key, entry] of [
      [evm, provisionPrimaryRpcJurisdictionStack, 'ethereum-mainnet', primary],
      [native, deployRpc2JurisdictionStack, 'tron-mainnet', secondary],
    ] as const) {
      expect(await prepare(config)).toEqual({ key, chainId: entry.chainId, contracts: entry.contracts,
        entityRegistryDeploymentBlock: entry.entityRegistryDeploymentBlock, deployed: false });
      const reversed = { ...config, rpcUrls: { 1: native.url }, rpc2Url: evm.url };
      await expect(prepare(reversed)).rejects.toThrow('ATTACH_EXISTING_CHAIN_ID_MISMATCH');
      const verifier = `0x${'66'.repeat(20)}`;
      const originalVerifierCode = fixture.codeByAddress.get(verifier)!;
      fixture.codeByAddress.set(verifier, '0x6000');
      await expect(prepare(config)).rejects.toThrow('ATTACH_EXISTING_CODE_MISMATCH:hankoVerifier');
      fixture.codeByAddress.set(verifier, originalVerifierCode);
      fixture.callResults.set('0x0bb18d3f', `0x${'aa'.repeat(32)}`);
      await expect(prepare(config)).rejects.toThrow('BINDING_MISMATCH');
      fixture.codeByAddress.clear();
      await expect(prepare(config)).rejects.toThrow('RPC_CANONICAL_LIBRARY_VALUE_INVALID:HankoVerifier');
      expect([...fixture.methods].sort()).toEqual(['eth_call', 'eth_chainId', 'eth_getCode']);
    }
    expect(readFileSync(config.shardJurisdictionsPath, 'utf8')).toBe(record);
    writeFileSync(config.shardJurisdictionsPath, safeStringify({ jurisdictions: {
      'ethereum-mainnet': primary, 'tron-mainnet': { ...secondary, status: 'pending' },
    } }));
    await expect(provisionPrimaryRpcJurisdictionStack(config)).rejects.toThrow('ATTACH_EXISTING_JURISDICTION_PAIR_INVALID');
    await expect(deployRpc2JurisdictionStack(config)).rejects.toThrow('ATTACH_EXISTING_JURISDICTION_PAIR_INVALID');
  } finally {
    await Promise.all([evm.server.stop(true), native.server.stop(true)]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);
