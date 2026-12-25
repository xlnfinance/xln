import { deriveAnvilDevPrivateKey } from '../../../node/orchestrator/support/anvil-dev-accounts';
import { createJAdapter } from '../../../jurisdiction/adapter/kernel/factory';
import { expect, test } from 'bun:test';
import { readdirSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';

import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { decodeJurisdictionsData } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { normalizeJurisdictionImportRequest } from '../../../runtime/j-submit/jurisdiction-import-request';
import { findMissingRpcContractCode } from '../../../node/orchestrator/bootstrap/contract-readiness';
import {
  assertDeterministicRpcStackAddresses,
  deploySecondaryJurisdictionStacks,
  toPublicJurisdictionsPayload,
  hasSecondaryJurisdictions,
  isolateEphemeralJurisdictions,
  provisionPrimaryRpcJurisdictionStack,
  readShardJurisdictions,
  resetLocalAnvilChains,
  seedShardJurisdictions,
  syncCanonicalJurisdictionsFromShard,
  type OrchestratorJurisdictionsConfig,
} from '../../../node/orchestrator/j-select/jurisdictions';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../../runtime';
import { setScenarioStorageEnabled } from '../../../scenarios/harness/helpers';
import { stopProcess, type ManagedChildProcess } from '../../../scripts/e2e/harness/e2e-managed-process';
import { reservePort } from '../../helpers/process/free-port';
import { spawnChain } from '../../../support/process/owned-chain';

const CHAIN_ID = 31_337;
const CHAIN_ID_2 = 31_338;

test('RPC chain id rejects malformed or unsafe quantities before selecting a jurisdiction', async () => {
  const invalid = [
    '0x7a69junk',
    '31337.5',
    31337.5,
    '0x20000000000001',
    '9007199254740993',
    9007199254740992,
    ['31337'],
    true,
    null,
    '',
    ' ',
    ' 31337 ',
    '3e4',
    '0x',
    '0',
    '0x0',
    '-1',
  ];
  for (const result of invalid) {
    const payload = encodeURIComponent(safeStringify({ jsonrpc: '2.0', id: 1, result }));
    await expect(
      deploySecondaryJurisdictionStacks({
        shardJurisdictionsPath: '/unused',
        rpcUrls: { 2: `data:application/json,${payload}` },
      }),
    ).rejects.toThrow('RPC_CHAIN_ID_INVALID');
  }
});

test('RPC chain id accepts exact positive safe integers before selecting a jurisdiction', async () => {
  for (const result of ['0x7a69', '31337', 31337, '0x1fffffffffffff', '9007199254740991']) {
    const payload = encodeURIComponent(safeStringify({ jsonrpc: '2.0', id: 1, result }));
    await expect(
      deploySecondaryJurisdictionStacks({
        shardJurisdictionsPath: '/unused',
        rpcUrls: { 2: `data:application/json,${payload}` },
      }),
    ).rejects.toThrow('RPC2_PRIMARY_JURISDICTION_UNRESOLVED');
  }
});

test('ephemeral shards never import unrelated public RPC jurisdictions', () => {
  const config: OrchestratorJurisdictionsConfig = {
    shardJurisdictionsPath: '/unused',
    rpcUrls: {
      1: 'http://127.0.0.1:8545',
      2: 'http://127.0.0.1:8546',
    },
    ephemeralTestnet: true,
  };
  const isolated = JSON.parse(isolateEphemeralJurisdictions(config, JSON.stringify({
    version: '1',
    jurisdictions: {
      arrakis: { name: 'Testnet', primary: true, status: 'active', rpc: '/rpc' },
      tron: { name: 'Tron', status: 'active', rpc: '/rpc2' },
      sepolia: { name: 'Ethereum Sepolia', status: 'active', rpc: 'https://rpc.example' },
    },
  }))) as { jurisdictions: Record<string, { status: string }> };

  expect(isolated.jurisdictions.arrakis?.status).toBe('active');
  expect(isolated.jurisdictions.tron?.status).toBe('active');
  expect(isolated.jurisdictions.sepolia?.status).toBe('pending');
});

test('cross-chain stack address mismatch fails before runtime import', () => {
  const primary = {
    account: `0x${'11'.repeat(20)}`,
    depository: `0x${'22'.repeat(20)}`,
    entityRegistry: `0x${'33'.repeat(20)}`,
    clauseEvaluator: `0x${'44'.repeat(20)}`,
  };
  expect(() => assertDeterministicRpcStackAddresses(primary, primary)).not.toThrow();
  expect(() => assertDeterministicRpcStackAddresses(primary, {
    ...primary,
    clauseEvaluator: `0x${'55'.repeat(20)}`,
  })).toThrow('CROSS_CHAIN_CONTRACT_ADDRESS_MISMATCH:clauseEvaluator');
});

test('malformed shard jurisdiction config fails before version synchronization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xln-invalid-shard-jurisdictions-'));
  const jurisdictionsPath = join(root, 'jurisdictions.json');
  try {
    await writeFile(jurisdictionsPath, '{invalid-json', 'utf8');
    expect(() => readShardJurisdictions({
      shardJurisdictionsPath: jurisdictionsPath,
      rpcUrls: {},
    })).toThrow('JURISDICTIONS_VERSION_SYNC_INVALID');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('shard and canonical jurisdictions files are replaced atomically, never rewritten in place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xln-atomic-jurisdictions-'));
  const shardPath = join(root, 'shard.json');
  const canonicalPath = join(root, 'canonical.json');
  const previousPath = process.env['XLN_JURISDICTIONS_PATH'];
  process.env['XLN_JURISDICTIONS_PATH'] = canonicalPath;
  try {
    await writeFile(canonicalPath, safeStringify({ version: '7', jurisdictions: {} }), 'utf8');
    await writeFile(shardPath, safeStringify({ version: '6', jurisdictions: {} }), 'utf8');
    const shardInode = statSync(shardPath).ino;
    const canonicalInode = statSync(canonicalPath).ino;

    // The stale shard version is rewritten first, then copied over the canonical file.
    syncCanonicalJurisdictionsFromShard({ shardJurisdictionsPath: shardPath, rpcUrls: {} });

    expect(statSync(shardPath).ino).not.toBe(shardInode);
    expect(statSync(canonicalPath).ino).not.toBe(canonicalInode);
    expect(JSON.parse(await readFile(canonicalPath, 'utf8')).version).toBe('7');
    expect(readdirSync(root).sort()).toEqual(['canonical.json', 'shard.json']);
  } finally {
    if (previousPath === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
    else process.env['XLN_JURISDICTIONS_PATH'] = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test('every jurisdictions.json writer goes through the atomic replace', async () => {
  // The two deploy-persist writers still rewrote the file in place.
  const source = await readFile(join(process.cwd(), 'core/node/orchestrator/j-select/jurisdictions.ts'), 'utf8');
  expect(source).not.toContain('writeFileSync(');
  expect(source.match(/writeJurisdictionsFileAtomic\(/g)?.length).toBeGreaterThanOrEqual(5);
});

const rpcCall = async (rpcUrl: string, method: string, params: unknown[] = []): Promise<unknown> => {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`PRIMARY_RPC_TEST_HTTP_${response.status}`);
  const payload = await response.json() as { result?: unknown; error?: { message?: string } };
  if (payload.error) throw new Error(`PRIMARY_RPC_TEST_ERROR:${payload.error.message || 'unknown'}`);
  return payload.result;
};

const waitForRpc = async (rpcUrl: string, chainId = CHAIN_ID): Promise<void> => {
  let lastError = 'not-ready';
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      if (await rpcCall(rpcUrl, 'eth_chainId') === `0x${chainId.toString(16)}`) return;
      lastError = 'wrong-chain';
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(50);
  }
  throw new Error(`PRIMARY_RPC_TEST_NOT_READY:${lastError}`);
};

const startAnvil = (port: number, chainId: number, root: string, stateFile: string): ManagedChildProcess => spawnChain(
  [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId),
    '--block-gas-limit', '60000000', '--prune-history', '256', '--silent',
    '--state', join(root, stateFile),
  ],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: root } },
) as ManagedChildProcess;

test('local reset clears Anvil history and refuses non-loopback RPCs', async () => {
  const port = await reservePort();
  const root = await mkdtemp(join(tmpdir(), 'xln-local-anvil-reset-'));
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = startAnvil(port, CHAIN_ID, root, 'state.json');
  const nativeConfigPath = join(root, 'native-jurisdictions.json');
  try {
    await waitForRpc(rpcUrl);
    await rpcCall(rpcUrl, 'anvil_mine', ['0x10']);
    expect(Number.parseInt(String(await rpcCall(rpcUrl, 'eth_blockNumber')).slice(2), 16)).toBeGreaterThan(0);

    await writeFile(nativeConfigPath, safeStringify({ jurisdictions: { tron: {
      mode: 'tron', chainId: 1_208_511_695, rpc: '/rpc2',
      tronFullHost: 'http://127.0.0.1:19090',
    } } }));
    await resetLocalAnvilChains({
      shardJurisdictionsPath: nativeConfigPath,
      rpcUrls: { 1: rpcUrl },
    });

    expect(await rpcCall(rpcUrl, 'eth_blockNumber')).toBe('0x0');
    await expect(resetLocalAnvilChains({
      shardJurisdictionsPath: '/unused',
      rpcUrls: { 1: 'https://ethereum-sepolia-rpc.publicnode.com' },
    })).rejects.toThrow('LOCAL_ANVIL_RESET_RPC_FORBIDDEN');
  } finally {
    await stopProcess(child, 3_000);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test('orchestrator provisions exact primary contracts before RPC import', async () => {
  const port = await reservePort();
  const root = await mkdtemp(join(tmpdir(), 'xln-primary-rpc-provision-'));
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = startAnvil(port, CHAIN_ID, root, 'state.json');
  const jurisdictionsPath = join(root, 'jurisdictions.json');
  const config: OrchestratorJurisdictionsConfig = {
    shardJurisdictionsPath: jurisdictionsPath,
    rpcUrls: { 1: rpcUrl },
  };
  let importedAdapter: JAdapter | null = null;

  try {
    await waitForRpc(rpcUrl);
    await writeFile(jurisdictionsPath, `${JSON.stringify({
      version: '1',
      jurisdictions: {
        primary: {
          name: 'Primary',
          primary: true,
          chainId: CHAIN_ID,
          rpc: '/rpc',
          contracts: {
            account: `0x${'11'.repeat(20)}`,
            depository: `0x${'22'.repeat(20)}`,
            entityRegistry: `0x${'33'.repeat(20)}`,
            clauseEvaluator: `0x${'44'.repeat(20)}`,
          },
        },
      },
    }, null, 2)}\n`, 'utf8');

    const first = await provisionPrimaryRpcJurisdictionStack(config);
    expect(first.deployed).toBe(true);
    expect(await findMissingRpcContractCode(rpcUrl, first.contracts)).toEqual([]);
    expect(() => normalizeJurisdictionImportRequest({
      name: 'Primary',
      ticker: 'XLN',
      chainId: CHAIN_ID,
      rpcs: [rpcUrl],
      contracts: first.contracts,
      entityRegistryDeploymentBlock: first.entityRegistryDeploymentBlock,
    })).not.toThrow();

    const blockAfterDeploy = await rpcCall(rpcUrl, 'eth_blockNumber');
    const second = await provisionPrimaryRpcJurisdictionStack(config);
    expect(second).toEqual({ ...first, deployed: false });
    expect(await rpcCall(rpcUrl, 'eth_blockNumber')).toBe(blockAfterDeploy);
    const persisted = JSON.parse(await readFile(jurisdictionsPath, 'utf8')) as
      { jurisdictions: { primary: {
        blockTimeMs: number;
        contracts: Record<string, string>;
        entityRegistryDeploymentBlock: number;
      } } };
    expect(persisted.jurisdictions.primary.blockTimeMs).toBe(10_000);
    expect(persisted.jurisdictions.primary.contracts).toEqual(first.contracts);
    expect(persisted.jurisdictions.primary.entityRegistryDeploymentBlock)
      .toBe(first.entityRegistryDeploymentBlock);

    const env = createEmptyEnv(`orchestrator-primary-rpc-import-${String(process.pid)}-${String(port)}`);
    env.quietRuntimeLogs = true;
    env.scenarioMode = true;
    env.state.timestamp = 1_000;
    setScenarioStorageEnabled(env, false);
    enqueueRuntimeInput(env, {
      runtimeTxs: [{
        type: 'importJ',
        data: {
          name: 'Primary',
          ticker: 'XLN',
          chainId: CHAIN_ID,
          rpcs: [rpcUrl],
          contracts: first.contracts,
          entityRegistryDeploymentBlock: first.entityRegistryDeploymentBlock,
        },
      }],
      entityInputs: [],
    });
    await processRuntime(env);
    await processRuntime(env);
    const replica = env.state.jReplicas.get('Primary');
    importedAdapter = getLiveJAdapter(env, 'Primary') ?? null;
    expect(replica?.contracts).toEqual(Object.fromEntries(
      Object.entries(first.contracts).map(([key, value]) => [key, value.toLowerCase()]),
    ));
    expect(importedAdapter).not.toBeNull();

    const importedProvider = importedAdapter!.provider as typeof importedAdapter.provider & {
      destroy(): void;
    };
    const destroyProvider = importedProvider.destroy.bind(importedProvider);
    let destroyCalls = 0;
    importedProvider.destroy = () => {
      destroyCalls += 1;
      destroyProvider();
    };
    const adapterToClose = importedAdapter!;
    await adapterToClose.close();
    await adapterToClose.close();
    importedAdapter = null;

    const clauseEvaluator = first.contracts.clauseEvaluator;
    const canonicalDeltaCode = await rpcCall(rpcUrl, 'eth_getCode', [clauseEvaluator, 'latest']);
    await rpcCall(rpcUrl, 'anvil_setCode', [clauseEvaluator, '0x60006000f3']);
    await expect(provisionPrimaryRpcJurisdictionStack(config)).rejects.toThrow(
      'PRIMARY_RPC_CODE_MISMATCH:clauseEvaluator',
    );

    await rpcCall(rpcUrl, 'anvil_setCode', [clauseEvaluator, canonicalDeltaCode]);
    const depositoryCode = String(await rpcCall(
      rpcUrl,
      'eth_getCode',
      [first.contracts.depository, 'latest'],
    ));
    const depositoryArtifact = JSON.parse(await readFile(
      join(process.cwd(), 'frontend/static/contracts/Depository.json'),
      'utf8',
    )) as {
      deployedLinkReferences: Record<string, Record<string, Array<{ start: number; length: number }>>>;
    };
    const registryLink = Object.values(depositoryArtifact.deployedLinkReferences)
      .flatMap(libraries => libraries['HashLadderRegistry'] ?? [])[0];
    if (!registryLink || registryLink.length !== 20) {
      throw new Error('TEST_HASH_LADDER_REGISTRY_LINK_REFERENCE_MISSING');
    }
    const registryAddress = `0x${depositoryCode.slice(
      2 + registryLink.start * 2,
      2 + (registryLink.start + registryLink.length) * 2,
    )}`;
    const canonicalRegistryCode = String(await rpcCall(
      rpcUrl,
      'eth_getCode',
      [registryAddress, 'latest'],
    ));
    const registryArtifact = JSON.parse(await readFile(
      join(process.cwd(), 'frontend/static/contracts/HashLadderRegistry.json'),
      'utf8',
    )) as {
      immutableReferences: Record<string, Array<{ start: number; length: number }>>;
    };
    let misboundRegistryCode = canonicalRegistryCode.slice(2);
    const wrongSelfWord = `${'0'.repeat(24)}${'97'.repeat(20)}`;
    for (const references of Object.values(registryArtifact.immutableReferences)) {
      for (const reference of references) {
        const offset = reference.start * 2;
        misboundRegistryCode = `${misboundRegistryCode.slice(0, offset)}`
          + `${wrongSelfWord}${misboundRegistryCode.slice(offset + reference.length * 2)}`;
      }
    }
    await rpcCall(rpcUrl, 'anvil_setCode', [registryAddress, `0x${misboundRegistryCode}`]);
    await expect(provisionPrimaryRpcJurisdictionStack(config)).rejects.toThrow(
      'PRIMARY_RPC_IMMUTABLE_BINDING_MISMATCH:hashLadderRegistry',
    );
    await rpcCall(rpcUrl, 'anvil_setCode', [registryAddress, canonicalRegistryCode]);

    const canonicalPayloadText = await readFile(jurisdictionsPath, 'utf8');
    const misboundPayload = JSON.parse(canonicalPayloadText) as
      { jurisdictions: { primary: { contracts: Record<string, string> } } };
    const alternateEntityRegistry = `0x${'99'.repeat(20)}`;
    const entityRegistryCode = await rpcCall(rpcUrl, 'eth_getCode', [first.contracts.entityRegistry, 'latest']);
    await rpcCall(rpcUrl, 'anvil_setCode', [alternateEntityRegistry, entityRegistryCode]);
    misboundPayload.jurisdictions.primary.contracts.entityRegistry = alternateEntityRegistry;
    await writeFile(jurisdictionsPath, `${JSON.stringify(misboundPayload, null, 2)}\n`, 'utf8');
    await expect(provisionPrimaryRpcJurisdictionStack(config)).rejects.toThrow(
      'PRIMARY_RPC_ENTITY_REGISTRY_BINDING_MISMATCH',
    );

    const alternateClauseEvaluator = `0x${'98'.repeat(20)}`;
    await rpcCall(rpcUrl, 'anvil_setCode', [alternateClauseEvaluator, canonicalDeltaCode]);
    const deltaMisboundPayload = JSON.parse(canonicalPayloadText) as
      { jurisdictions: { primary: { contracts: Record<string, string> } } };
    deltaMisboundPayload.jurisdictions.primary.contracts.clauseEvaluator = alternateClauseEvaluator;
    await writeFile(jurisdictionsPath, `${JSON.stringify(deltaMisboundPayload, null, 2)}\n`, 'utf8');
    await expect(provisionPrimaryRpcJurisdictionStack(config)).rejects.toThrow(
      'PRIMARY_RPC_CLAUSE_EVALUATOR_BINDING_MISMATCH',
    );

    await writeFile(jurisdictionsPath, canonicalPayloadText, 'utf8');
    await rpcCall(rpcUrl, 'anvil_setCode', [clauseEvaluator, '0x']);
    const beforePartialStack = await readFile(jurisdictionsPath, 'utf8');
    const blockBeforePartialStack = await rpcCall(rpcUrl, 'eth_blockNumber');
    await expect(provisionPrimaryRpcJurisdictionStack(config)).rejects.toThrow(
      'PRIMARY_RPC_PARTIAL_STACK_CORRUPTION:clauseEvaluator',
    );
    expect(await readFile(jurisdictionsPath, 'utf8')).toBe(beforePartialStack);
    expect(await rpcCall(rpcUrl, 'eth_blockNumber')).toBe(blockBeforePartialStack);
    expect(destroyCalls).toBe(1);
  } finally {
    await importedAdapter?.close();
    await stopProcess(child, 3_000);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 120_000);

test('fresh RPC import proves deployment origin from receipts after historical state is pruned', async () => {
  const port = await reservePort();
  const root = await mkdtemp(join(tmpdir(), 'xln-pruned-rpc-import-'));
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = startAnvil(port, CHAIN_ID, root, 'state.json');
  const jurisdictionsPath = join(root, 'jurisdictions.json');
  const config: OrchestratorJurisdictionsConfig = {
    shardJurisdictionsPath: jurisdictionsPath,
    rpcUrls: { 1: rpcUrl },
  };
  try {
    await waitForRpc(rpcUrl);
    await writeFile(jurisdictionsPath, `${JSON.stringify({
      version: '1',
      jurisdictions: {
        primary: {
          name: 'Primary', primary: true, chainId: CHAIN_ID, rpc: '/rpc',
          contracts: {
            account: `0x${'11'.repeat(20)}`,
            depository: `0x${'22'.repeat(20)}`,
            entityRegistry: `0x${'33'.repeat(20)}`,
            clauseEvaluator: `0x${'44'.repeat(20)}`,
          },
        },
      },
    }, null, 2)}\n`, 'utf8');

    const provisioned = await provisionPrimaryRpcJurisdictionStack(config);
    const deploymentBlock = provisioned.entityRegistryDeploymentBlock;
    expect(await rpcCall(rpcUrl, 'eth_getCode', [
      provisioned.contracts.entityRegistry,
      `0x${deploymentBlock.toString(16)}`,
    ])).not.toBe('0x');
    expect(await rpcCall(rpcUrl, 'eth_getCode', [
      provisioned.contracts.entityRegistry,
      `0x${(deploymentBlock - 1).toString(16)}`,
    ])).toBe('0x');
    await rpcCall(rpcUrl, 'anvil_mine', ['0x200']);

    const env = createEmptyEnv(`orchestrator-pruned-rpc-import-${String(process.pid)}-${String(port)}`);
    env.quietRuntimeLogs = true;
    env.scenarioMode = true;
    env.state.timestamp = 1_000;
    setScenarioStorageEnabled(env, false);
    enqueueRuntimeInput(env, {
      runtimeTxs: [{
        type: 'importJ',
        data: {
          name: 'Primary',
          ticker: 'XLN',
          chainId: CHAIN_ID,
          rpcs: [rpcUrl],
          contracts: provisioned.contracts,
          entityRegistryDeploymentBlock: deploymentBlock,
        },
      }],
      entityInputs: [],
    });
    await processRuntime(env);
    await processRuntime(env);
    expect(env.state.jReplicas.has('Primary')).toBe(true);
    expect(getLiveJAdapter(env, 'Primary')).toBeDefined();
  } finally {
    await stopProcess(child, 3_000);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 120_000);

test('secondary RPC stack reuses deterministic addresses across reset retries', async () => {
  const [primaryPort, secondaryPort] = await Promise.all([reservePort(), reservePort()]);
  const root = await mkdtemp(join(tmpdir(), 'xln-two-rpc-provision-'));
  const primaryRpc = `http://127.0.0.1:${primaryPort}`;
  const secondaryRpc = `http://127.0.0.1:${secondaryPort}`;
  const children = [
    startAnvil(primaryPort, CHAIN_ID, root, 'primary-state.json'),
    startAnvil(secondaryPort, CHAIN_ID_2, root, 'secondary-state.json'),
  ];
  const jurisdictionsPath = join(root, 'jurisdictions.json');
  const staleContracts = {
    account: `0x${'11'.repeat(20)}`,
    depository: `0x${'22'.repeat(20)}`,
    entityRegistry: `0x${'33'.repeat(20)}`,
    clauseEvaluator: `0x${'44'.repeat(20)}`,
  };
  const config: OrchestratorJurisdictionsConfig = {
    shardJurisdictionsPath: jurisdictionsPath,
    rpcUrls: { 1: primaryRpc, 2: secondaryRpc },
  };

  try {
    await Promise.all([waitForRpc(primaryRpc), waitForRpc(secondaryRpc, CHAIN_ID_2)]);
    await writeFile(jurisdictionsPath, `${JSON.stringify({
      version: '1',
      jurisdictions: {
        primary: {
          name: 'Primary', primary: true, chainId: CHAIN_ID, rpc: '/rpc',
          contracts: staleContracts,
        },
        tron: {
          name: 'Tron', chainId: CHAIN_ID_2, rpc: '/rpc2', contracts: staleContracts,
        },
      },
    }, null, 2)}\n`, 'utf8');

    const primary = await provisionPrimaryRpcJurisdictionStack(config);
    await deploySecondaryJurisdictionStacks(config);
    const first = JSON.parse(await readFile(jurisdictionsPath, 'utf8')) as { version: string; jurisdictions: {
        primary: {
          chainId: number;
          entityRegistryDeploymentBlock: number;
          contracts: Record<string, string>;
          [key: string]: unknown;
        };
        tron: {
          chainId: number;
          entityRegistryDeploymentBlock: number;
          contracts: Record<string, string>;
          [key: string]: unknown;
        };
      } };
    expect(first.jurisdictions.tron.contracts).toEqual(primary.contracts);
    expect(first.jurisdictions.primary.blockTimeMs).toBe(10_000);
    expect(first.jurisdictions.tron.blockTimeMs).toBe(10_000);
    expect(first.jurisdictions.primary.entityRegistryDeploymentBlock)
      .toBe(primary.entityRegistryDeploymentBlock);
    expect(first.jurisdictions.tron.entityRegistryDeploymentBlock).toBeGreaterThan(0);
    const primaryBlock = await rpcCall(primaryRpc, 'eth_blockNumber');
    const secondaryBlock = await rpcCall(secondaryRpc, 'eth_blockNumber');

    // Simulate SIGTERM after both deployments committed but before their metadata
    // reached the canonical seed. A restart must recover the exact on-chain
    // boundaries without redeploying either deterministic stack.
    const interruptedPrimary = { ...first.jurisdictions.primary };
    const interruptedTron = { ...first.jurisdictions.tron };
    delete interruptedPrimary.entityRegistryDeploymentBlock;
    delete interruptedTron.entityRegistryDeploymentBlock;
    await writeFile(jurisdictionsPath, `${JSON.stringify({
      version: first.version,
      jurisdictions: {
        primary: interruptedPrimary,
        tron: interruptedTron,
      },
    }, null, 2)}\n`, 'utf8');
    expect((await provisionPrimaryRpcJurisdictionStack(config)).deployed).toBe(false);
    await deploySecondaryJurisdictionStacks(config);
    const second = JSON.parse(await readFile(jurisdictionsPath, 'utf8')) as { jurisdictions: {
        primary: { chainId: number; entityRegistryDeploymentBlock: number; contracts: Record<string, string> };
        tron: { chainId: number; entityRegistryDeploymentBlock: number; contracts: Record<string, string> };
      } };
    expect(second.jurisdictions.tron.contracts).toEqual(primary.contracts);
    expect(second.jurisdictions.primary.entityRegistryDeploymentBlock)
      .toBe(first.jurisdictions.primary.entityRegistryDeploymentBlock);
    expect(second.jurisdictions.tron.entityRegistryDeploymentBlock)
      .toBe(first.jurisdictions.tron.entityRegistryDeploymentBlock);
    expect(await rpcCall(primaryRpc, 'eth_blockNumber')).toBe(primaryBlock);
    expect(await rpcCall(secondaryRpc, 'eth_blockNumber')).toBe(secondaryBlock);

    const colliding = {
      ...second,
      jurisdictions: {
        ...second.jurisdictions,
        primary: { ...second.jurisdictions.primary, chainId: CHAIN_ID_2 },
      },
    };
    await writeFile(jurisdictionsPath, `${JSON.stringify(colliding, null, 2)}\n`, 'utf8');
    const beforeCollision = await readFile(jurisdictionsPath, 'utf8');
    const blockBeforeCollision = await rpcCall(secondaryRpc, 'eth_blockNumber');
    await expect(deploySecondaryJurisdictionStacks(config)).rejects.toThrow('RPC2_STACK_DOMAIN_COLLISION');
    expect(await readFile(jurisdictionsPath, 'utf8')).toBe(beforeCollision);
    expect(await rpcCall(primaryRpc, 'eth_blockNumber')).toBe(primaryBlock);
    expect(await rpcCall(secondaryRpc, 'eth_blockNumber')).toBe(blockBeforeCollision);
  } finally {
    await Promise.all(children.map(child => stopProcess(child, 3_000)));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 180_000);

test('the list of networks has no fixed length: a later one needs its entry and its address', async () => {
  // Place 3 is announced and does not run, so the list may have gaps. Place 12 is a chain with its own operator, who has
  // deployed our contracts there: this server must take them as they are.
  const OWN_CHAIN = 900_012;
  const chains = [[1, CHAIN_ID], [2, CHAIN_ID_2], [12, OWN_CHAIN]] as const;
  const ports = await Promise.all(chains.map(() => reservePort()));
  const root = await mkdtemp(join(tmpdir(), 'xln-network-list-'));
  const urls = Object.fromEntries(chains.map(([slot], index) => [slot, `http://127.0.0.1:${ports[index]}`]));
  const children = chains.map(([slot, chainId], index) => startAnvil(ports[index]!, chainId, root, `${slot}.json`));
  const path = join(root, 'jurisdictions.json');
  const contracts = {
    account: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}`,
    entityRegistry: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}`,
  };
  const entry = (name: string, chainId: number, rpc: string) => ({ name, chainId, rpc, currency: name, status: 'pending', contracts });
  const config: OrchestratorJurisdictionsConfig = { shardJurisdictionsPath: path, rpcUrls: urls };
  try {
    await Promise.all(chains.map(([slot, chainId]) => waitForRpc(urls[slot]!, chainId)));
    const operator = await createJAdapter({
      mode: 'rpc', chainId: OWN_CHAIN, rpcUrl: urls[12]!, privateKey: deriveAnvilDevPrivateKey(1),
    });
    await operator.deployStack();
    const own = {
      contracts: Object.fromEntries((['account', 'depository', 'entityRegistry', 'clauseEvaluator'] as const)
        .map(key => [key, operator.addresses[key]])),
      entityRegistryDeploymentBlock: operator.entityRegistryDeploymentBlock,
      blockTimeMs: 30_000,
      tokenRegistry: [{ symbol: 'USDC', name: 'USD Coin', address: `0x${'55'.repeat(20)}`, decimals: 6, tokenId: 1, tokenType: 0, externalTokenId: '0' }],
    };
    await operator.close();
    const height = await rpcCall(urls[12]!, 'eth_blockNumber');
    await writeFile(path, safeStringify({ version: '1', jurisdictions: {
      home: { ...entry('Home', CHAIN_ID, '/rpc'), primary: true, status: 'active' },
      tron: entry('Tron', CHAIN_ID_2, '/rpc2'),
      later: entry('Later', 391_337, '/rpc3'),
      twelfth: { ...entry('Twelfth', OWN_CHAIN, '/rpc12'), ...own },
    } }));
    expect(hasSecondaryJurisdictions(config)).toBe(false);
    const primary = await provisionPrimaryRpcJurisdictionStack(config);
    await deploySecondaryJurisdictionStacks(config);
    expect(hasSecondaryJurisdictions(config)).toBe(true);
    const { jurisdictions } = JSON.parse(await readFile(path, 'utf8')) as {
      jurisdictions: Record<string, { name: string; status: string; currency: string; rpc: string; contracts: unknown }>;
    };
    expect(jurisdictions['twelfth']).toMatchObject({
      name: 'Twelfth', status: 'active', currency: 'Twelfth', rpc: '/rpc12', blockTimeMs: 30_000, contracts: own.contracts,
    });
    expect(jurisdictions['tron']).toMatchObject({ status: 'active', contracts: primary.contracts });
    expect(await rpcCall(urls[12]!, 'eth_blockNumber')).toBe(height);
    expect(jurisdictions['later']).toMatchObject({ status: 'pending', contracts });
    // In the order of the file, which safeStringify writes by the names of the entries.
    const seen = JSON.parse(toPublicJurisdictionsPayload(config, await readFile(path, 'utf8'))) as { jurisdictions: typeof jurisdictions };
    expect(Object.values(seen.jurisdictions).map(({ rpc }) => rpc)).toEqual(['/rpc', '/rpc3', '/rpc2', '/rpc12']);
    await expect(deploySecondaryJurisdictionStacks({ ...config, rpcUrls: { ...urls, 7: urls[2]! } }))
      .rejects.toThrow('RPC7_JURISDICTION_NOT_CONFIGURED');
  } finally {
    await Promise.all(children.map(child => stopProcess(child, 3_000)));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 180_000);

test('the shipped lists hold the second network before the first deploy, so a reset needs no saved file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xln-shipped-networks-'));
  const saved = process.env['XLN_JURISDICTIONS_PATH'];
  const config: OrchestratorJurisdictionsConfig = {
    shardJurisdictionsPath: join(root, 'shard.json'),
    rpcUrls: { 1: 'http://127.0.0.1:8545', 2: 'http://127.0.0.1:8546' },
  };
  try {
    for (const shipped of ['jurisdictions/jurisdictions.json', 'packages/npm/xlnfinance/config/jurisdictions.json']) {
      process.env['XLN_JURISDICTIONS_PATH'] = resolve(import.meta.dir, '../../../..', shipped);
      seedShardJurisdictions(config);
      const { jurisdictions } = JSON.parse(await readFile(config.shardJurisdictionsPath, 'utf8'));
      expect(Object.values(jurisdictions).filter(entry => (entry as { rpc: string }).rpc === '/rpc2')).toHaveLength(1);
      expect(jurisdictions['tron'].rpc).toBe('/rpc2');
      // The hubs read the same file through the loader, which must take the state as the orchestrator does.
      const written = JSON.parse(await readFile(process.env['XLN_JURISDICTIONS_PATH'], 'utf8'));
      written.jurisdictions.tron.status = ' Active ';
      expect(decodeJurisdictionsData(written).jurisdictions['tron']?.status).toBe('active');
    }
  } finally {
    if (saved === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
    else process.env['XLN_JURISDICTIONS_PATH'] = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test('a restart with kept state reads the list of the previous release and names an entry that is lost', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xln-kept-networks-'));
  const config: OrchestratorJurisdictionsConfig = {
    shardJurisdictionsPath: join(root, 'shard.json'),
    rpcUrls: { 1: 'http://127.0.0.1:8545', 2: 'http://127.0.0.1:8546' },
  };
  const contracts = Object.fromEntries(['account', 'depository', 'entityRegistry', 'clauseEvaluator']
    .map((key, index) => [key, `0x${String(index + 1).repeat(40)}`]));
  const arrakis = { name: 'Testnet', chainId: 31_337, rpc: '/rpc', status: 'active', contracts };
  const tron = { name: 'Tron', chainId: 31_338, rpc: '/rpc2', contracts };
  const keep = (jurisdictions: object) => writeFile(config.shardJurisdictionsPath, safeStringify({ version: '1', jurisdictions }));
  try {
    await keep({ arrakis, tron: { ...tron, status: 'active' } });
    expect(hasSecondaryJurisdictions(config)).toBe(true);
    // An entry without a state is a running one, as for every other reader of the list.
    await keep({ arrakis, tron });
    expect(hasSecondaryJurisdictions(config)).toBe(true);
    await keep({ arrakis, tron: { ...tron, status: ' Active ' } });
    expect(hasSecondaryJurisdictions(config)).toBe(true);
    await keep({ arrakis, tron: { ...tron, status: 'Pending' } });
    expect(hasSecondaryJurisdictions(config)).toBe(false);
    // A number written as text would slip past every comparison of chains, so it never gets that far.
    await keep({ arrakis, tron: { ...tron, chainId: '31338' } });
    expect(() => hasSecondaryJurisdictions(config)).toThrow('_FIELDS_INVALID');
    // Nothing writes an entry into a kept list, so waiting for it could only end in a timeout without a reason.
    await keep({ arrakis });
    expect(() => hasSecondaryJurisdictions(config)).toThrow('RPC2_JURISDICTION_NOT_CONFIGURED');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a chain with its own validators is checked and never cleared or deployed to', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xln-external-network-'));
  const path = join(root, 'jurisdictions.json');
  // A closed port: any reset or deployment that is tried fails with another error.
  const config: OrchestratorJurisdictionsConfig = { shardJurisdictionsPath: path, rpcUrls: { 3: 'http://127.0.0.1:1' } };
  try {
    await writeFile(path, safeStringify({ version: '1', jurisdictions: {
      home: { name: 'Home', chainId: CHAIN_ID, rpc: '/rpc', primary: true, status: 'active' },
      xln: { name: 'XLN', chainId: 391_337, mode: 'rpc', rpc: '/rpc3', status: 'pending', contracts: {} },
    } }));
    await resetLocalAnvilChains(config);
    await expect(deploySecondaryJurisdictionStacks(config)).rejects.toThrow('RPC3_NATIVE_CONFIGURED_CONTRACTS_INVALID');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
