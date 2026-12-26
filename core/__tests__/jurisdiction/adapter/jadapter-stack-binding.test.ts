import { expect, test } from 'bun:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';

import { encodeSingleSignerFoundationBoardPayload } from '../../../hanko/onchain-domain';
import {
  Depository__factory,
  EntityRegistry__factory,
  EntityRegistryOps__factory,
  HankoVerifier__factory,
  ERC20Mock__factory,
  ERC721Mock__factory,
  SupplyLivenessHarness__factory,
  type Depository,
  type EntityRegistry,
} from '../../../../jurisdictions/typechain-types/index.ts';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../jurisdiction/adapter';
import { createRpcReadMethods } from '../../../jurisdiction/adapter/rpc/rpc-reads';
import { decodeAuthenticatedWatcherEvents } from '../../../jurisdiction/adapter/rpc-watcher-events';
import { DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter/kernel/factory';
import { foundationRegisterExternalToken } from '../../../jurisdiction/adapter/operations/foundation-token-listing';
import { createEmptyEnv } from '../../../runtime';
import { createTokenCatalogController } from '../../../node/api/server/catalog/tokens';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { attachValidatedJurisdictionAdapter } from '../../../node/orchestrator/hub/node/hub-jurisdiction-binding';
import { applyTrustedJurisdictionRpcBindings } from '../../../runtime/recovery/j-adapter-restore';
import { getJurisdictionIdentityRef } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { buildReplayVerifiableRuntimePostStateView } from '../../../node/storage/wal/snapshot';
import { computeRuntimePostStateComponentDigests } from '../../../node/storage/hashes';
import { reservePort } from '../../helpers/process/free-port';
import { spawnChain } from '../../../support/process/owned-chain';

const CHAIN_ID = 31_337;

const deployEntityRegistry = async (signer: ethers.Signer) => {
  const verifier = await new HankoVerifier__factory(signer).deploy({ gasLimit: 15_000_000n });
  await verifier.waitForDeployment();
  const registryOps = await new EntityRegistryOps__factory(signer).deploy({ gasLimit: 15_000_000n });
  await registryOps.waitForDeployment();
  // Hardhat 3 prefixes project sources with "project/" in link references.
  const bytecode = EntityRegistry__factory.linkBytecode({
    'project/solidity/HankoVerifier.sol:HankoVerifier': await verifier.getAddress(),
    'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': await registryOps.getAddress(),
  });
  const recipient = await signer.getAddress();
  const provider = await new ethers.ContractFactory(
    EntityRegistry__factory.abi,
    bytecode,
    signer,
  ).deploy(recipient, encodeSingleSignerFoundationBoardPayload(recipient), { gasLimit: 15_000_000n });
  await provider.waitForDeployment();
  return provider;
};

type ManagedAnvil = {
  child: ChildProcessWithoutNullStreams;
  rpcUrl: string;
  tmpRoot: string;
  stderr: string;
};

const startAnvil = async (): Promise<ManagedAnvil> => {
  const port = await reservePort();
  const tmpRoot = await mkdtemp(join(tmpdir(), 'xln-j-stack-binding-'));
  const managed: ManagedAnvil = {
    child: spawnChain([
      '--host', '127.0.0.1',
      '--port', String(port),
      '--chain-id', String(CHAIN_ID),
      '--block-gas-limit', '60000000',
      '--prune-history', '256',
      '--silent',
      '--state', join(tmpRoot, 'state.json'),
    ], { env: { ...process.env, TMPDIR: tmpRoot } }),
    rpcUrl: `http://127.0.0.1:${port}`,
    tmpRoot,
    stderr: '',
  };
  managed.child.stderr.on('data', (chunk) => { managed.stderr += chunk.toString(); });
  const provider = createXlnJsonRpcProvider(managed.rpcUrl);
  try {
    let lastError = 'not ready';
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        if ((await provider.getNetwork()).chainId === BigInt(CHAIN_ID)) return managed;
        lastError = 'wrong chain';
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await Bun.sleep(50);
    }
    throw new Error(`J_STACK_BINDING_RPC_NOT_READY:${lastError}:${managed.stderr}`);
  } finally {
    await provider.destroy();
  }
};

const stopAnvil = async (managed: ManagedAnvil): Promise<void> => {
  if (managed.child.exitCode === null && managed.child.signalCode === null) {
    managed.child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((resolve) => managed.child.once('exit', () => resolve())),
      Bun.sleep(3_000).then(() => managed.child.kill('SIGKILL')),
    ]);
  }
  await rm(managed.tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
};

const replicaForAddresses = (
  adapter: JAdapter,
  entityRegistry: string,
  entityRegistryDeploymentBlock = adapter.entityRegistryDeploymentBlock,
): JReplica => ({
  chainId: CHAIN_ID,
  depositoryAddress: adapter.addresses.depository,
  entityRegistryAddress: entityRegistry,
  entityRegistryDeploymentBlock,
  contracts: { ...adapter.addresses, entityRegistry },
}) as JReplica;

test('RPC fromReplica rejects a live EntityRegistry not bound to the Depository', async () => {
  const anvil = await startAnvil();
  let deployed: JAdapter | null = null;
  try {
    deployed = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: anvil.rpcUrl });
    expect(() => deployed?.startWatching(createEmptyEnv('unverified-rpc-stack'))).toThrow(
      'J_STACK_BINDING_UNVERIFIED',
    );
    await deployed.deployStack();
    await expect(deployed.revert('0xdeadbeef')).rejects.toThrow('RPC_REVERT_REJECTED');
    expect(() => deployed?.startWatching(createEmptyEnv('failed-rpc-revert'))).toThrow(
      'J_STACK_BINDING_UNVERIFIED',
    );
    await deployed.deployStack();

    const secondProvider = await deployEntityRegistry(deployed.signer);
    const secondProviderAddress = await secondProvider.getAddress();
    const secondDeployment = await secondProvider.deploymentTransaction()?.wait();
    if (!secondDeployment) throw new Error('SECOND_ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_MISSING');
    expect(await deployed.provider.getCode(secondProviderAddress)).not.toBe('0x');
    expect((await deployed.depository.entityRegistry()).toLowerCase()).toBe(
      deployed.addresses.entityRegistry.toLowerCase(),
    );

    const result = await createJAdapter({
      mode: 'rpc',
      chainId: CHAIN_ID,
      rpcUrl: anvil.rpcUrl,
      fromReplica: replicaForAddresses(deployed, secondProviderAddress, secondDeployment.blockNumber),
    }).then(async (adapter) => {
      await adapter.close();
      return 'accepted';
    }, (error: unknown) => error);

    expect(result).toBeInstanceOf(Error);
    expect(result instanceof Error ? result.message : '').toContain('J_STACK_ENTITY_REGISTRY_MISMATCH');
  } finally {
    await deployed?.close();
    await stopAnvil(anvil);
  }
}, 120_000);

test('RPC fromReplica proves the exact EntityRegistry deployment block', async () => {
  const anvil = await startAnvil();
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const payload = JSON.parse(body) as typeof calls | (typeof calls)[number];
      calls.push(...(Array.isArray(payload) ? payload : [payload]));
      return fetch(anvil.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    },
  });
  const rpcUrl = `http://127.0.0.1:${proxy.port}`;
  let deployed: JAdapter | null = null;
  let restored: JAdapter | null = null;
  try {
    deployed = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: anvil.rpcUrl });
    await deployed.deployStack();
    restored = await createJAdapter({
      mode: 'rpc',
      chainId: CHAIN_ID,
      rpcUrl,
      fromReplica: replicaForAddresses(deployed, deployed.addresses.entityRegistry),
    });
    const restoredAdapter = restored;
    expect(restored.addresses).toEqual(deployed.addresses);
    expect(restored.entityRegistryDeploymentBlock).toBe(deployed.entityRegistryDeploymentBlock);
    expect(calls.filter(call => call.method === 'eth_getBlockReceipts').map(call => call.params))
      .toEqual([[ethers.toQuantity(deployed.entityRegistryDeploymentBlock)]]);
    expect(calls.filter(call => call.method === 'eth_getTransactionReceipt')).toHaveLength(0);
    const env = createEmptyEnv('hub-trusted-rpc-attachment');
    const name = 'restored-stack';
    const replica: JReplica = {
      ...replicaForAddresses(deployed, deployed.addresses.entityRegistry),
      name,
      blockNumber: 0n,
      stateRoot: null,
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      position: { x: 0, y: 0, z: 0 },
      rpcs: [anvil.rpcUrl],
    };
    env.state.jReplicas.set(name, replica);
    const before = computeRuntimePostStateComponentDigests(buildReplayVerifiableRuntimePostStateView(env));
    expect(() => attachValidatedJurisdictionAdapter(env, restoredAdapter, rpcUrl))
      .toThrow('HUB_JADAPTER_IDENTITY_MISMATCH');
    expect(getLiveJAdapter(env, name)).toBeUndefined();
    applyTrustedJurisdictionRpcBindings(env, [{
      jurisdictionRef: getJurisdictionIdentityRef({ ...replica, chainId: CHAIN_ID + 1 }), rpcUrl,
    }]);
    expect(() => attachValidatedJurisdictionAdapter(env, restoredAdapter, rpcUrl))
      .toThrow('HUB_JADAPTER_IDENTITY_MISMATCH');
    applyTrustedJurisdictionRpcBindings(env, [{ jurisdictionRef: getJurisdictionIdentityRef(replica), rpcUrl }]);
    attachValidatedJurisdictionAdapter(env, restored, rpcUrl);
    expect(getLiveJAdapter(env, name)).toBe(restored);
    expect(replica.rpcs).toEqual([anvil.rpcUrl]);
    expect(computeRuntimePostStateComponentDigests(buildReplayVerifiableRuntimePostStateView(env))).toEqual(before);
    env.state.jReplicas.set(name, { ...replica, chainId: CHAIN_ID + 1 });
    expect(() => attachValidatedJurisdictionAdapter(env, restoredAdapter, anvil.rpcUrl))
      .toThrow('HUB_JADAPTER_IDENTITY_MISMATCH');
    for (const contract of ['account', 'depository', 'entityRegistry', 'clauseEvaluator'] as const) {
      const changed = { ...replica, contracts: { ...replica.contracts, [contract]: `0x${'11'.repeat(20)}` } };
      env.state.jReplicas.set(name, changed);
      applyTrustedJurisdictionRpcBindings(env, [{ jurisdictionRef: getJurisdictionIdentityRef(changed), rpcUrl }]);
      expect(() => attachValidatedJurisdictionAdapter(env, restoredAdapter, rpcUrl))
        .toThrow('J_STACK_CONNECTED_ADDRESS_MISMATCH');
      expect(getLiveJAdapter(env, name)).toBe(restored);
    }
    env.state.jReplicas.set(name, replica);
    calls.length = 0;
    const claimedLaterBlock = deployed.entityRegistryDeploymentBlock + 1;
    const result = await createJAdapter({
      mode: 'rpc',
      chainId: CHAIN_ID,
      rpcUrl,
      fromReplica: replicaForAddresses(
        deployed,
        deployed.addresses.entityRegistry,
        claimedLaterBlock,
      ),
    }).then(async (adapter) => {
      await adapter.close();
      return 'accepted';
    }, (error: unknown) => error);

    expect(result).toBeInstanceOf(Error);
    expect(result instanceof Error ? result.message : '').toContain(
      `RPC_ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_MISSING:${claimedLaterBlock}`,
    );
    expect(calls.filter(call => call.method === 'eth_getBlockReceipts').map(call => call.params))
      .toEqual([[ethers.toQuantity(claimedLaterBlock)]]);
    expect(calls.filter(call => call.method === 'eth_getTransactionReceipt')).toHaveLength(0);
  } finally {
    await restored?.close();
    await deployed?.close();
    await proxy.stop(true);
    await stopAnvil(anvil);
  }
}, 120_000);

test('RPC token registry fails loud when canonical ERC20 metadata is unavailable', async () => {
  const anvil = await startAnvil();
  let adapter: JAdapter | null = null;
  try {
    adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: anvil.rpcUrl });
    await adapter.deployStack();

    const signerAddress = await adapter.signer.getAddress();
    const malformedErc20 = await new ethers.ContractFactory(
      ERC721Mock__factory.abi,
      ERC721Mock__factory.bytecode,
      adapter.signer,
    ).deploy('Missing Decimals', 'NODEC');
    await malformedErc20.waitForDeployment();
    const malformedAddress = await malformedErc20.getAddress();
    await (await malformedErc20.mint(signerAddress, 1n)).wait();
    await (await malformedErc20.setApprovalForAll(adapter.addresses.depository, true)).wait();
    await (await adapter.depository.adminRegisterExternalToken({
      entity: ethers.ZeroHash,
      contractAddress: malformedAddress,
      externalTokenId: 1,
      tokenType: 1,
      internalTokenId: 0,
      amount: 1n,
    })).wait();
    const nftEntry = (await adapter.getTokenRegistry()).find(
      (token) => token.address === ethers.getAddress(malformedAddress),
    );
    expect(nftEntry).toMatchObject({
      tokenType: 1,
      externalTokenId: 1n,
      decimals: 0,
      symbol: expect.stringMatching(/^ERC721-/),
      name: 'ERC721 asset #1',
    });

    // Registration now rejects ERC20s without a bounded fixed supply before
    // catalog reads. This existing harness has a valid fixed supply but no
    // ERC20 display metadata, so the real RPC path still reaches the metadata
    // boundary without weakening the on-chain token admission fence.
    const missingMetadata = await new ethers.ContractFactory(
      SupplyLivenessHarness__factory.abi,
      SupplyLivenessHarness__factory.bytecode,
      adapter.signer,
    ).deploy(2n);
    await missingMetadata.waitForDeployment();
    // Depository.registerExternalToken is EntityRegistry-only; list through the
    // Foundation lane (the dev deployer key is the genesis Foundation signer).
    await foundationRegisterExternalToken(adapter.entityRegistry, {
      depository: adapter.addresses.depository,
      tokenType: 0,
      contractAddress: await missingMetadata.getAddress(),
      externalTokenId: 0n,
    }, DEFAULT_PRIVATE_KEY);

    await expect(adapter.getTokenRegistry()).rejects.toThrow('TOKEN_METADATA_UNAVAILABLE');
  } finally {
    await adapter?.close();
    await stopAnvil(anvil);
  }
}, 120_000);

test('RPC token registry transport failure rejects instead of returning an empty catalog', async () => {
  const anvil = await startAnvil();
  let adapter: JAdapter | null = null;
  let anvilStopped = false;
  try {
    adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: anvil.rpcUrl });
    await adapter.deployStack();
    const catalog = createTokenCatalogController({ getAdapter: () => adapter });
    await stopAnvil(anvil);
    anvilStopped = true;

    await expect(adapter.getTokenRegistry()).rejects.toThrow('TOKEN_REGISTRY_FETCH_FAILED');
    await expect(catalog.ensureTokenCatalog()).rejects.toThrow('TOKEN_CATALOG_READ_FAILED');
  } finally {
    await adapter?.close();
    if (!anvilStopped) await stopAnvil(anvil);
  }
}, 120_000);

test('BrowserVM restore rejects state metadata pointing at a second live EntityRegistry', async () => {
  const source = await createJAdapter({ mode: 'browservm', chainId: CHAIN_ID });
  try {
    await source.deployStack();
    const secondProvider = await deployEntityRegistry(source.signer);
    const secondProviderAddress = await secondProvider.getAddress();
    expect(await source.provider.getCode(secondProviderAddress)).not.toBe('0x');
    expect((await source.depository.entityRegistry()).toLowerCase()).toBe(
      source.addresses.entityRegistry.toLowerCase(),
    );

    const state = await source.dumpState();
    if (typeof state === 'string') throw new Error('BROWSERVM_STATE_OBJECT_REQUIRED');
    const mismatchedState = {
      ...state,
      addresses: { ...state.addresses, entityRegistry: secondProviderAddress },
    };
    await expect(source.loadState(mismatchedState)).rejects.toThrow('J_STACK_CONNECTED_ADDRESS_MISMATCH');
    expect(() => source.startWatching(createEmptyEnv('invalid-browservm-stack'))).toThrow(
      'J_STACK_BINDING_UNVERIFIED',
    );
    const result = await createJAdapter({
      mode: 'browservm',
      chainId: CHAIN_ID,
      browserVMState: mismatchedState,
    }).then(async (adapter) => {
      await adapter.close();
      return 'accepted';
    }, (error: unknown) => error);

    expect(result).toBeInstanceOf(Error);
    expect(result instanceof Error ? result.message : '').toContain('J_STACK_ENTITY_REGISTRY_MISMATCH');
  } finally {
    await source.close();
  }
}, 120_000);

test('RPC getTokenRegistry caches verified entries incrementally and picks up newly registered share classes', async () => {
  const EP_ADDRESS = '0x00000000000000000000000000000000000000E1';
  const DIVIDEND_BIT = 1n << 255n;
  const entries: Array<[string, bigint, bigint]> = [[EP_ADDRESS, 2n, 2n]];
  const readIds: number[] = [];
  const depository = {
    getTokensLength: async () => BigInt(entries.length + 1),
    _tokens: async (id: number) => {
      readIds.push(id);
      return entries[id - 1];
    },
  } as unknown as Depository;
  const entityRegistry = { getAddress: async () => EP_ADDRESS } as unknown as EntityRegistry;
  const reads = createRpcReadMethods({
    config: { mode: 'rpc', chainId: CHAIN_ID, rpcUrl: 'http://127.0.0.1:8545' },
    provider: {} as ethers.Provider,
    depository,
    entityRegistry,
    hasProcessedBatch: async () => false,
    readEntityRegistryActionReceipt: async () => null,
  });

  const [first, parallel] = await Promise.all([reads.getTokenRegistry(), reads.getTokenRegistry()]);
  expect(first.map(t => t.symbol)).toEqual(['CONTROL-2']);
  expect(parallel).toEqual(first);
  expect(parallel).not.toBe(first);
  expect(readIds).toEqual([1]);

  // Unchanged length reuses cached entries without re-reading _tokens.
  expect((await reads.getTokenRegistry()).map(t => t.symbol)).toEqual(['CONTROL-2']);
  expect(readIds).toEqual([1]);

  // Newly registered share class appends incrementally.
  entries.push([EP_ADDRESS, DIVIDEND_BIT | 2n, 2n]);
  const [grown, concurrent] = await Promise.all([reads.getTokenRegistry(), reads.getTokenRegistry()]);
  expect(grown.map(t => t.symbol)).toEqual(['CONTROL-2', 'DIVIDEND-2']);
  expect(concurrent).toEqual(grown);
  expect(concurrent).not.toBe(grown);
  expect(first).toHaveLength(1);
  expect(readIds).toEqual([1, 2]);

  // Shrinking length (chain reset) clears cache and reloads cleanly.
  entries.splice(0, entries.length, [EP_ADDRESS, 3n, 2n]);
  expect((await reads.getTokenRegistry()).map(t => t.symbol)).toEqual(['CONTROL-3']);
  expect(readIds).toEqual([1, 2, 1]);

  // A failed refresh must not publish a partial suffix or block the next read.
  entries.push([EP_ADDRESS, 4n, 2n], [ethers.ZeroAddress, 5n, 2n]);
  await expect(reads.getTokenRegistry()).rejects.toThrow('TOKEN_REGISTRY_ENTRY_ADDRESS_INVALID:3');
  entries[2] = [EP_ADDRESS, 5n, 2n];
  expect((await reads.getTokenRegistry()).map(t => t.symbol)).toEqual(['CONTROL-3', 'CONTROL-4', 'CONTROL-5']);
  expect(readIds).toEqual([1, 2, 1, 2, 3, 2, 3]);
});

test('a reorged TokenRegistered row is re-read instead of stopping the watcher', async () => {
  const registry = `0x${'e1'.repeat(20)}`;
  const depositoryAddress = `0x${'d1'.repeat(20)}`;
  let row: [string, bigint, bigint] = [registry, 2n, 2n];
  const reads = createRpcReadMethods({
    config: { mode: 'rpc', chainId: CHAIN_ID, rpcUrl: 'http://127.0.0.1:8545' },
    provider: {} as ethers.Provider,
    depository: {
      getTokensLength: async () => 2n,
      _tokens: async () => row,
    } as unknown as Depository,
    entityRegistry: { getAddress: async () => registry } as unknown as EntityRegistry,
    hasProcessedBatch: async () => false,
    readEntityRegistryActionReceipt: async () => null,
  });
  // A wallet read caches the row from an unconfirmed block that the chain drops.
  expect((await reads.getTokenRegistry()).map(token => token.symbol)).toEqual(['CONTROL-2']);
  row = [registry, 3n, 2n];

  const env = createEmptyEnv('reorged-token-registration');
  const event = Depository__factory.createInterface().encodeEventLog('TokenRegistered', [1n, 2n, registry, 3n]);
  const decode = (readTokenRegistry: (refresh?: boolean) => ReturnType<typeof reads.getTokenRegistry>) =>
    decodeAuthenticatedWatcherEvents({
      env,
      watcherReplica: { name: 'reorg', chainId: CHAIN_ID, contracts: { depository: depositoryAddress } } as unknown as JReplica,
      depositoryAddress,
      entityRegistryAddress: registry,
      tokenByAddress: new Map(),
      trackedOwners: new Map(),
      observedThroughHeight: 10,
      observedTipBlockHash: `0x${'81'.repeat(32)}`,
      observedHeadHeight: 10,
      confirmationDepth: 0,
      readTokenRegistry,
      logs: [{
        address: depositoryAddress, blockNumber: 10, blockHash: `0x${'81'.repeat(32)}`,
        transactionHash: `0x${'82'.repeat(32)}`, index: 0, ...event,
      }],
    });
  const decoded = await decode(reads.getTokenRegistry);
  expect(decoded.authorityTxsByBlock.get(10)).toEqual([expect.objectContaining({
    data: expect.objectContaining({ registeredTokens: [expect.objectContaining({ tokenId: 1, symbol: 'CONTROL-3' })] }),
  })]);
  // A fresh read that still contradicts the event is a contradiction in our own contract.
  const stale = await reads.getTokenRegistry(true);
  await expect(decode(async () => stale.map(token => ({ ...token, externalTokenId: 9n }))))
    .rejects.toThrow('J_TOKEN_REGISTERED_METADATA_MISMATCH');
});

test('only watchOnly fromReplica adapters cache the initial latest header, and writes clear it', async () => {
  const anvil = await startAnvil();
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const payload = JSON.parse(body) as typeof calls | (typeof calls)[number];
      calls.push(...(Array.isArray(payload) ? payload : [payload]));
      return fetch(anvil.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    },
  });
  const rpcUrl = `http://127.0.0.1:${proxy.port}`;
  const countLatestHeaderCalls = () =>
    calls.filter(call => call.method === 'eth_getBlockByNumber' && call.params[0] === 'latest').length;
  let deployed: JAdapter | null = null;
  let writer: JAdapter | null = null;
  let watcher: JAdapter | null = null;
  let refreshedWatcher: JAdapter | null = null;
  let postBroadcastWatcher: JAdapter | null = null;
  let revertedWatcher: JAdapter | null = null;
  try {
    deployed = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: anvil.rpcUrl });
    await deployed.deployStack();
    const fromReplica = replicaForAddresses(deployed, deployed.addresses.entityRegistry);

    // Non-watchOnly writer must neither prefetch nor serve a pre-write latest header.
    calls.length = 0;
    writer = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, fromReplica });
    expect(countLatestHeaderCalls()).toBe(0);
    const token = await new ethers.ContractFactory(
      ERC20Mock__factory.abi,
      ERC20Mock__factory.bytecode,
      writer.signer,
    ).deploy('Fresh Token', 'FRESH', 6, 1_000_000n);
    await token.waitForDeployment();
    const tokenAddress = await token.getAddress();
    await foundationRegisterExternalToken(
      writer.entityRegistry,
      {
        depository: writer.addresses.depository,
        tokenType: 0,
        contractAddress: tokenAddress,
        externalTokenId: 0n,
      },
      DEFAULT_PRIVATE_KEY,
    );
    const listed = await writer.getTokenRegistry();
    expect(listed.some(entry => entry.address === ethers.getAddress(tokenAddress))).toBe(true);

    // watchOnly adapter prefetches once and reuses it on the first getTokenRegistry().
    calls.length = 0;
    watcher = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchOnly: true, fromReplica });
    const prefetched = countLatestHeaderCalls();
    expect(prefetched).toBe(1);
    expect((await watcher.getTokenRegistry()).some(entry => entry.address === ethers.getAddress(tokenAddress))).toBe(true);
    expect(countLatestHeaderCalls()).toBe(prefetched);

    // Explicit refresh bypasses the prefetched header.
    calls.length = 0;
    refreshedWatcher = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchOnly: true, fromReplica });
    expect(countLatestHeaderCalls()).toBe(1);
    await refreshedWatcher.getTokenRegistry(true);
    expect(countLatestHeaderCalls()).toBe(2);

    // broadcastPreparedTransaction clears the prefetched header even before broadcast settles.
    calls.length = 0;
    postBroadcastWatcher = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchOnly: true, fromReplica });
    expect(countLatestHeaderCalls()).toBe(1);
    await expect(postBroadcastWatcher.broadcastPreparedTransaction('0x01')).rejects.toThrow();
    await postBroadcastWatcher.getTokenRegistry();
    expect(countLatestHeaderCalls()).toBe(2);

    // revert() / loadState() clear the prefetched header via markStackBindingUnverified.
    calls.length = 0;
    revertedWatcher = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchOnly: true, fromReplica });
    expect(countLatestHeaderCalls()).toBe(1);
    const snapshotId = await revertedWatcher.snapshot();
    await revertedWatcher.revert(snapshotId);
    await revertedWatcher.getTokenRegistry();
    expect(countLatestHeaderCalls()).toBe(2);
  } finally {
    await revertedWatcher?.close();
    await postBroadcastWatcher?.close();
    await refreshedWatcher?.close();
    await watcher?.close();
    await writer?.close();
    await deployed?.close();
    await proxy.stop(true);
    await stopAnvil(anvil);
  }
}, 120_000);
