import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertCanonicalRpcContractStack,
  findMissingRpcContractCode,
  type RpcContractAddresses,
} from '../../../node/orchestrator/bootstrap/contract-readiness';

const addresses: RpcContractAddresses = {
  account: `0x${'11'.repeat(20)}`,
  depository: `0x${'22'.repeat(20)}`,
  entityRegistry: `0x${'33'.repeat(20)}`,
  clauseEvaluator: `0x${'44'.repeat(20)}`,
};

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

test('assertCanonicalRpcContractStack resolves canonical Court/EntityRegistry/ClauseEvaluator bytecode and bindings', async () => {
  const root = join(import.meta.dir, '..', '..', '..', '..');
  const libAddresses: Record<string, string> = {
    Court: String(addresses.account),
    DepositoryBounds: `0x${'55'.repeat(20)}`,
    HankoVerifier: `0x${'66'.repeat(20)}`,
    HashLadderRegistry: `0x${'77'.repeat(20)}`,
    NftCustody: `0x${'88'.repeat(20)}`,
  };
  const materialize = (name: string, selfAddress?: string): string => {
    const artifact = JSON.parse(readFileSync(join(root, 'frontend', 'static', 'contracts', `${name}.json`), 'utf8')) as {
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
    [String(addresses.account).toLowerCase(), materialize('Court', addresses.account)],
    [String(addresses.depository).toLowerCase(), materialize('Depository')],
    [String(addresses.entityRegistry).toLowerCase(), materialize('EntityRegistry')],
    [String(addresses.clauseEvaluator).toLowerCase(), materialize('ClauseEvaluator')],
    [String(libAddresses.DepositoryBounds).toLowerCase(), materialize('DepositoryBounds', libAddresses.DepositoryBounds)],
    [String(libAddresses.HankoVerifier).toLowerCase(), materialize('HankoVerifier')],
    [String(libAddresses.HashLadderRegistry).toLowerCase(), materialize('HashLadderRegistry', libAddresses.HashLadderRegistry)],
    [String(libAddresses.NftCustody).toLowerCase(), materialize('NftCustody', libAddresses.NftCustody)],
  ]);
  const callResults = new Map<string, string>([
    ['0x0bb18d3f', `0x${'0'.repeat(24)}${String(addresses.entityRegistry).slice(2)}`],
    ['0xa8b90116', `0x${'0'.repeat(24)}${String(addresses.clauseEvaluator).slice(2)}`],
  ]);
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const batch = await request.json() as Array<{ id: number; method: string; params: Array<string | { to?: string; data?: string }> }>;
      return Response.json(batch.map((entry) => {
        if (entry.method === 'eth_getCode') {
          const target = String(entry.params[0] || '').toLowerCase();
          return { jsonrpc: '2.0', id: entry.id, result: codeByAddress.get(target) ?? '0x' };
        }
        if (entry.method === 'eth_call') {
          const call = entry.params[0] as { data?: string };
          return { jsonrpc: '2.0', id: entry.id, result: callResults.get(String(call.data || '').toLowerCase()) ?? '0x' };
        }
        return { jsonrpc: '2.0', id: entry.id, error: { message: 'unsupported' } };
      }));
    },
  });
  try {
    await expect(assertCanonicalRpcContractStack(`http://127.0.0.1:${server.port}`, addresses, 'TEST_CANONICAL')).resolves.toBeUndefined();
  } finally {
    await server.stop(true);
  }
});
