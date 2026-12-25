import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { STACK_ARTIFACTS, checkRuntimeSize } from '../../../jurisdiction/adapter/stack-manager/artifacts';
import { ensureNativeContractArtifacts } from '../../fixtures/jurisdiction/native-contract-artifacts';
import {
  deploySecondaryJurisdictionStacks, provisionPrimaryRpcJurisdictionStack,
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

  for (const { contractName } of Object.values(STACK_ARTIFACTS)) {
    const artifact = JSON.parse(readFileSync(
      join(root, 'frontend', 'static', 'contracts', `${contractName}.json`),
      'utf8',
    ));
    expect(artifact.immutableReferences).toBeDefined();
    const deployedBytes = checkRuntimeSize(contractName, artifact.deployedBytecode);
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
  expect(immutableGroupCounts.get('DepositoryOps')).toBe(1);
});

test('contract readiness checks every required address in one bounded RPC batch', async () => {
  const seenMethods: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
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

function canonicalRpcFixture(mode: 'rpc' | 'tron', chainId: number, graph: RpcContractAddresses,
  blockAt?: (height: string) => unknown) {
  const root = join(import.meta.dir, '..', '..', '..', '..');
  const artifactDir = mode === 'rpc' ? 'frontend/static/contracts' : 'jurisdictions/build-tron/contracts';
  const libAddresses: Record<string, string> = {
    Court: String(graph.account),
    DepositoryOps: `0x${'55'.repeat(20)}`,
    HankoVerifier: `0x${'66'.repeat(20)}`,
    EntityRegistryOps: `0x${'88'.repeat(20)}`,
    HashLadderRegistry: `0x${'77'.repeat(20)}`,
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
    [String(libAddresses['DepositoryOps']).toLowerCase(), materialize('DepositoryOps', libAddresses['DepositoryOps'])],
    [String(libAddresses['HankoVerifier']).toLowerCase(), materialize('HankoVerifier')],
    [String(libAddresses['EntityRegistryOps']).toLowerCase(), materialize('EntityRegistryOps', libAddresses['EntityRegistryOps'])],
    [String(libAddresses['HashLadderRegistry']).toLowerCase(), materialize('HashLadderRegistry', libAddresses['HashLadderRegistry'])],
  ]);
  const callResults = new Map<string, string>([
    ['0x0bb18d3f', `0x${'0'.repeat(24)}${String(graph.entityRegistry).slice(2)}`],
    ['0xa8b90116', `0x${'0'.repeat(24)}${String(graph.clauseEvaluator).slice(2)}`],
  ]);
  const methods = new Set<string>();
  const gate: { refuse: () => Response | null } = { refuse: () => null };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async (request) => {
      const refusal = gate.refuse();
      if (refusal) return refusal;
      type RpcRequest = { id: number; method: string; params: Array<string | { data?: string }> };
      const body = await request.json() as RpcRequest | RpcRequest[];
      const answer = (entry: RpcRequest) => {
        methods.add(entry.method);
        if (entry.method === 'eth_chainId') return { jsonrpc: '2.0', id: entry.id, result: `0x${chainId.toString(16)}` };
        if (entry.method === 'eth_getBlockByNumber' && blockAt) {
          return { jsonrpc: '2.0', id: entry.id, result: blockAt(String(entry.params[0])) };
        }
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
  return { server, url: server.url.href, methods, codeByAddress, callResults, gate };
}

/** Every other request meets one of the three ways in which a provider says "later". */
const everyOtherRequestLater = (): (() => Response | null) => {
  const later = [
    () => new Response('slow down', { status: 429 }),
    () => new Response('overloaded', { status: 503 }),
    () => Response.json({ jsonrpc: '2.0', id: null, error: { code: -32_005, message: 'limit exceeded' } }),
  ];
  let requests = 0;
  return () => (requests++ % 2 === 0 ? later[(requests >> 1) % later.length]!() : null);
};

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
  const config = { shardJurisdictionsPath: join(dir, 'record.json'), rpcUrls: { 1: evm.url, 2: native.url },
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
      [native, deploySecondaryJurisdictionStacks, 'tron-mainnet', secondary],
    ] as const) {
      // A provider that refuses for now must not end a start. A refusal for good ends it at the first request.
      fixture.gate.refuse = everyOtherRequestLater();
      expect(await prepare(config)).toEqual({ key, chainId: entry.chainId, contracts: entry.contracts,
        entityRegistryDeploymentBlock: entry.entityRegistryDeploymentBlock, deployed: false });
      let refused = 0;
      fixture.gate.refuse = () => { refused += 1; return new Response('unknown key', { status: 401 }); };
      await expect(prepare(config)).rejects.toThrow('RPC_CHAIN_ID_HTTP_401');
      expect(refused).toBe(1);
      fixture.gate.refuse = () => null;
      const reversed = { ...config, rpcUrls: { 1: native.url, 2: evm.url } };
      await expect(prepare(reversed)).rejects.toThrow('ATTACH_EXISTING_CHAIN_ID_MISMATCH');
      for (const [library, byte] of [
        ['hankoVerifier', '66'], ['entityRegistryOps', '88'], ['depositoryOps', '55'], ['hashLadderRegistry', '77'],
      ] as const) {
        const address = `0x${byte.repeat(20)}`;
        const originalCode = fixture.codeByAddress.get(address)!;
        fixture.codeByAddress.set(address, '0x6000');
        await expect(prepare(config)).rejects.toThrow(`ATTACH_EXISTING_CODE_MISMATCH:${library}`);
        fixture.codeByAddress.set(address, originalCode);
      }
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
    await expect(deploySecondaryJurisdictionStacks(config)).rejects.toThrow('ATTACH_EXISTING_JURISDICTION_PAIR_INVALID');
  } finally {
    await Promise.all([evm.server.stop(true), native.server.stop(true)]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test('orchestrator preflight verifies the supplied pair and native REST authorities, then exits without activation', async () => {
  await ensureNativeContractArtifacts();
  const dir = mkdtempSync(join(tmpdir(), 'xln-jurisdiction-preflight-'));
  const cli = join(import.meta.dir, '../../../node/orchestrator/orchestrator.ts');
  const file = join(dir, 'record.json');
  const block = { blockID: '000000000000002a' + 'ab'.repeat(24),
    block_header: { raw_data: { number: 42, timestamp: 1_700_000_000_123 } } };
  const otherHash = '000000000000002a' + 'cd'.repeat(24);
  const rpcBlock = { number: '0x2a', hash: '0x' + block.blockID, timestamp: '0x6553f100' };
  const evm = canonicalRpcFixture('rpc', 1, addresses);
  const tvm = canonicalRpcFixture('tron', 728126428, addresses, height => height === '0x2a' ? rpcBlock : null);
  const paths: string[] = [];
  let fullHash = block.blockID;
  const rest = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (req.method === 'POST' && path === '/solid/walletsolidity/getnowblock') return Response.json(block);
    if (req.method === 'POST' && path === '/full/wallet/getblockbynum' && (await req.json()).num === 42) {
      return Response.json({ ...block, blockID: fullHash });
    }
    return new Response('unexpected request', { status: 400 });
  } });
  const primary = { mode: 'rpc', chainId: 1, status: 'active', rpc: evm.url,
    entityRegistryDeploymentBlock: 11, contracts: addresses };
  const native = { mode: 'tron', chainId: 728126428, status: 'active', rpc: tvm.url,
    tronFullHost: new URL('full', rest.url).href, tronSolidityHost: new URL('solid', rest.url).href,
    entityRegistryDeploymentBlock: 22, contracts: addresses };
  const writeRecord = (solidityHost?: string) => {
    const text = safeStringify({ jurisdictions: { eth: primary, trx: { ...native, tronSolidityHost: solidityHost } } });
    writeFileSync(file, text);
    return text;
  };
  const guard = join(dir, 'no-services.cjs');
  writeFileSync(guard, `
    const deny = () => process.exit(92);
    for (const method of ['serve', 'spawn', 'spawnSync']) Bun[method] = deny;
    const cp = require('node:child_process');
    for (const method of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) cp[method] = deny;
    require('node:net').Server.prototype.listen = deny;
  `);
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, '--preload', guard, cli, ...args], { cwd: dir, env: { PATH: '' },
      stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  };
  try {
    const flag = '--preflight-jurisdictions';
    writeRecord();
    expect(await run(flag, file, '--reset')).toEqual({ code: 1, stdout: '', stderr: 'JURISDICTION_PREFLIGHT_EXPECTED_RECORD_PATH' });
    expect(await run(flag, file)).toEqual({ code: 1, stdout: '', stderr: 'PREFLIGHT_TRON_SOLIDITY_HOST_REQUIRED' });
    expect([evm.methods.size, tvm.methods.size, paths.length]).toEqual([0, 0, 0]);

    const record = writeRecord(native.tronSolidityHost);
    const success = await run(flag, file);
    expect(success.stderr).toBe('');
    expect(success.code).toBe(0);
    expect(JSON.parse(success.stdout)).toEqual({
      recordSha256: createHash('sha256').update(record).digest('hex'),
      verifiedBindings: [
        { mode: 'rpc', key: 'eth', chainId: 1, contracts: addresses, entityRegistryDeploymentBlock: 11, deployed: false },
        { mode: 'tron', key: 'trx', chainId: 728126428, contracts: addresses, entityRegistryDeploymentBlock: 22, deployed: false,
          solidifiedBlock: { blockNumber: 42, blockHash: '0x' + block.blockID, timestamp: 1_700_000_000_123 } },
      ],
      activation: 'not_started',
    });
    expect(paths).toEqual(['/solid/walletsolidity/getnowblock', '/full/wallet/getblockbynum']);
    expect([...evm.methods].sort()).toEqual(['eth_call', 'eth_chainId', 'eth_getCode']);
    expect([...tvm.methods].sort()).toEqual(['eth_call', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getCode']);
    fullHash = otherHash;
    expect(await run(flag, file)).toEqual({ code: 1, stdout: '', stderr: 'TRON_SOLID_FULL_HEADER_MISMATCH' });
    fullHash = block.blockID;
    rpcBlock.hash = '0x' + otherHash;
    expect(await run(flag, file)).toEqual({ code: 1, stdout: '', stderr: 'TRON_NATIVE_RPC_HEADER_MISMATCH' });
    expect(readFileSync(file, 'utf8')).toBe(record);
    expect(readdirSync(dir).sort()).toEqual(['no-services.cjs', 'record.json']);
  } finally {
    await Promise.all([evm.server.stop(true), tvm.server.stop(true), rest.stop(true)]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);
