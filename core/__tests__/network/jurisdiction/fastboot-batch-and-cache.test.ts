import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import {
  Depository__factory,
  EntityRegistry__factory,
} from '../../../../jurisdictions/typechain-types/index.ts';
import { attachRpcReplicaContracts } from '../../../jurisdiction/adapter/rpc/rpc-contract-attachment';
import { readBatchedErc20TokenInfos } from '../../../jurisdiction/adapter/rpc/rpc-reads';
import { decodeRpcResponse, sendRpcBatch } from '../../../jurisdiction/adapter/rpc-utils';
import { createXlnJsonRpcProvider } from '../../../jurisdiction/adapter/kernel/factory';
import type { BatchCapableRpcProvider, RpcBatchRequest, RpcBatchResponse } from '../../../jurisdiction/adapter/rpc-utils';
import type { JAdapterAddresses, JAdapterConfig } from '../../../jurisdiction/adapter/types';
import { RpcAnswerError, RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { safeStringify } from '../../../protocol/serialization';
import { seedBrowserJurisdictionsCache } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';

const ADDR_ACCOUNT = '0x0000000000000000000000000000000000000001';
const ADDR_DEPOSITORY = '0x0000000000000000000000000000000000000002';
const ADDR_REGISTRY = '0x0000000000000000000000000000000000000003';
const ADDR_EVALUATOR = '0x0000000000000000000000000000000000000004';
const TOKEN_A = '0x0000000000000000000000000000000000000011';
const TOKEN_B = '0x0000000000000000000000000000000000000012';
const BLOCK_HASH = `0x${'ab'.repeat(32)}`;

const depIface = Depository__factory.createInterface();
const regIface = EntityRegistry__factory.createInterface();
const erc20Iface = new ethers.Interface([
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function decimals() view returns (uint8)',
]);

const makeBaseWave1Responses = (overrides: Record<number, RpcBatchResponse> = {}) => {
  const map = new Map<number, RpcBatchResponse>([
    [1, { id: 1, result: '0x7a69' }],
    [2, { id: 2, result: '0x6000' }],
    [3, { id: 3, result: '0x6000' }],
    [4, { id: 4, result: '0x6000' }],
    [5, { id: 5, result: '0x6000' }],
    [6, { id: 6, result: [{ contractAddress: ADDR_REGISTRY, blockNumber: '0xa', status: '0x1' }] }],
    [7, { id: 7, result: depIface.encodeFunctionResult('entityRegistry', [ADDR_REGISTRY]) }],
    [8, { id: 8, result: regIface.encodeFunctionResult('shareDepository', [ADDR_DEPOSITORY]) }],
    [9, { id: 9, result: { number: '0x10', hash: BLOCK_HASH } }],
  ]);
  for (const [id, response] of Object.entries(overrides)) {
    map.set(Number(id), response);
  }
  return map;
};

const runWave1 = async (responses: Map<number, RpcBatchResponse>) => {
  const sent: RpcBatchRequest[][] = [];
  const provider = {
    sendJsonRpcBatch: async (batch: RpcBatchRequest[]) => {
      sent.push(batch);
      return responses;
    },
  } as unknown as ethers.JsonRpcProvider;
  const signer = new ethers.Wallet(`0x${'11'.repeat(32)}`);
  const config: JAdapterConfig = {
    mode: 'rpc',
    chainId: 31337,
    watchOnly: true,
    fromReplica: {
      contracts: {
        account: ADDR_ACCOUNT,
        depository: ADDR_DEPOSITORY,
        entityRegistry: ADDR_REGISTRY,
        clauseEvaluator: ADDR_EVALUATOR,
      },
    } as JAdapterConfig['fromReplica'],
  };
  const addresses: JAdapterAddresses = {
    account: ADDR_ACCOUNT,
    depository: ADDR_DEPOSITORY,
    entityRegistry: ADDR_REGISTRY,
    clauseEvaluator: ADDR_EVALUATOR,
  };
  const state = { deployed: false, bindingVerified: false, entityRegistryDeploymentBlock: 10 };
  let verifiedChainId: number | undefined;
  let latestHeader: unknown;
  await attachRpcReplicaContracts(config, provider, signer, addresses, state, {
    onChainIdVerified: id => { verifiedChainId = id; },
    onInitialLatestHeader: raw => { latestHeader = raw; },
  });
  return { sent, state, addresses, verifiedChainId, latestHeader };
};

describe('FastBoot W2 batched RPC and cache seeding', () => {
  test('Wave 1 attaches replica contracts in a single JSON-RPC batch', async () => {
    const { sent, state, verifiedChainId, latestHeader } = await runWave1(makeBaseWave1Responses());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(9);
    expect(verifiedChainId).toBe(31337);
    expect(state.deployed).toBe(true);
    expect(state.bindingVerified).toBe(true);
    expect(latestHeader).toEqual({ number: '0x10', hash: BLOCK_HASH });
  });

  test('Wave 1 batched attach rejects chainId, bytecode, origin, and binding mismatches', async () => {
    await expect(runWave1(makeBaseWave1Responses({ 1: { id: 1, result: '0x1' } }))).rejects.toThrow('chainId mismatch');
    await expect(runWave1(makeBaseWave1Responses({
      3: { id: 3, result: '0x' },
      7: { id: 7, result: '0x' },
    }))).rejects.toThrow('no code on chain');
    await expect(runWave1(makeBaseWave1Responses({
      7: { id: 7, error: { message: 'too many requests' } },
    }))).rejects.toBeInstanceOf(RpcAnswerError);
    await expect(runWave1(makeBaseWave1Responses({
      6: { id: 6, error: { message: 'header not found' } },
    }))).rejects.toBeInstanceOf(RpcAnswerError);
    await expect(runWave1(makeBaseWave1Responses({
      2: { id: 2, result: '0x123' },
    }))).rejects.toBeInstanceOf(RpcTransportUnavailableError);
    await expect(runWave1(makeBaseWave1Responses({
      1: { id: 1, result: '31337' },
    }))).rejects.toThrow('chainId invalid');
    expect(() => decodeRpcResponse({ id: 1, result: '0x1', error: { message: 'boom' } })).toThrow(
      'RPC_BATCH_ITEM_BOTH_RESULT_AND_ERROR',
    );
    await expect(runWave1(makeBaseWave1Responses({ 6: { id: 6, result: [] } }))).rejects.toThrow(
      'RPC_ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_MISSING:10',
    );
    await expect(runWave1(makeBaseWave1Responses({
      7: { id: 7, result: depIface.encodeFunctionResult('entityRegistry', [ADDR_EVALUATOR]) },
    }))).rejects.toThrow('J_STACK_ENTITY_REGISTRY_MISMATCH');
    await expect(runWave1(makeBaseWave1Responses({
      8: { id: 8, result: regIface.encodeFunctionResult('shareDepository', [ADDR_EVALUATOR]) },
    }))).rejects.toThrow('J_STACK_SHARE_DEPOSITORY_MISMATCH');
  });

  test('readBatchedErc20TokenInfos batches 3 calls per token and matches FinTS placeholder/error policy', async () => {
    const sent: RpcBatchRequest[][] = [];
    const entries = [
      { tokenId: 1, contractAddress: TOKEN_A, externalTokenId: 0n },
      { tokenId: 2, contractAddress: TOKEN_B, externalTokenId: 0n },
    ];
    const ok = await readBatchedErc20TokenInfos(async batch => {
      sent.push(batch);
      return new Map<number, RpcBatchResponse>([
        [1, { id: 1, result: erc20Iface.encodeFunctionResult('symbol', ['USDC']) }],
        [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['USD Coin']) }],
        [3, { id: 3, result: erc20Iface.encodeFunctionResult('decimals', [6]) }],
        // Reverting symbol/name fall back to placeholders without dropping the token.
        [4, { id: 4, error: { message: 'execution reverted' } }],
        [5, { id: 5, result: '0x' }],
        [6, { id: 6, result: erc20Iface.encodeFunctionResult('decimals', [18]) }],
      ]);
    }, BLOCK_HASH, entries);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(6);
    expect(ok.get(1)?.symbol).toBe('USDC');
    expect(ok.get(1)?.decimals).toBe(6);
    expect(ok.get(2)?.symbol).toBe('TKN-2');
    expect(ok.get(2)?.name).toBe('Token #2');
    expect(ok.get(2)?.decimals).toBe(18);

    await expect(readBatchedErc20TokenInfos(async () => new Map<number, RpcBatchResponse>([
      [1, { id: 1, error: { message: 'too many requests' } }],
      [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['X']) }],
      [3, { id: 3, result: erc20Iface.encodeFunctionResult('decimals', [6]) }],
    ]), BLOCK_HASH, [entries[0]!])).rejects.toBeInstanceOf(RpcAnswerError);

    await expect(readBatchedErc20TokenInfos(async () => new Map<number, RpcBatchResponse>([
      [1, { id: 1, error: { message: 'header not found' } }],
      [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['X']) }],
      [3, { id: 3, result: erc20Iface.encodeFunctionResult('decimals', [6]) }],
    ]), BLOCK_HASH, [entries[0]!])).rejects.toBeInstanceOf(RpcAnswerError);

    await expect(readBatchedErc20TokenInfos(async () => new Map<number, RpcBatchResponse>([
      [1, { id: 1, result: '0xZZZZ' }],
      [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['X']) }],
      [3, { id: 3, result: erc20Iface.encodeFunctionResult('decimals', [6]) }],
    ]), BLOCK_HASH, [entries[0]!])).rejects.toThrow('ERC20_CALL_INVALID:1:symbol');

    await expect(readBatchedErc20TokenInfos(async () => new Map<number, RpcBatchResponse>([
      [1, { id: 1, result: null }],
      [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['X']) }],
      [3, { id: 3, result: erc20Iface.encodeFunctionResult('decimals', [6]) }],
    ]), BLOCK_HASH, [entries[0]!])).rejects.toThrow('ERC20_CALL_INVALID:1:symbol');

    await expect(readBatchedErc20TokenInfos(async () => new Map<number, RpcBatchResponse>([
      [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['X']) }],
      [3, { id: 3, result: erc20Iface.encodeFunctionResult('decimals', [6]) }],
    ]), BLOCK_HASH, [entries[0]!])).rejects.toBeInstanceOf(RpcTransportUnavailableError);

    await expect(readBatchedErc20TokenInfos(async () => new Map<number, RpcBatchResponse>([
      [1, { id: 1, result: erc20Iface.encodeFunctionResult('symbol', ['USDC']) }],
      [2, { id: 2, result: erc20Iface.encodeFunctionResult('name', ['USD Coin']) }],
      [3, { id: 3, error: { message: 'execution reverted' } }],
    ]), BLOCK_HASH, [entries[0]!])).rejects.toThrow('TOKEN_METADATA_UNAVAILABLE:1:decimals');
  });

  test('seedBrowserJurisdictionsCache is a safe no-op in Node and validates in browser', () => {
    expect(() => seedBrowserJurisdictionsCache({ invalid: true })).not.toThrow();
    const loaderPath = new URL('../../../jurisdiction/adapter/kernel/jurisdiction-loader.ts', import.meta.url).pathname;
    const probe = Bun.spawnSync({
      cmd: ['bun', '-e', `
        globalThis.window = {};
        let fetches = 0;
        globalThis.fetch = async () => { fetches += 1; throw new Error('SHOULD_NOT_FETCH'); };
        const { seedBrowserJurisdictionsCache, loadJurisdictionsAsync } = await import(${safeStringify(loaderPath)});
        try { seedBrowserJurisdictionsCache({ bad: true }); process.exit(2); } catch {}
        const t0 = Date.now();
        // Future timestamp before seeding must leave cache empty; expired must also be ignored.
        seedBrowserJurisdictionsCache({
          version: '1',
          lastUpdated: '2026-12-28T00:00:00.000Z',
          jurisdictions: {
            arrakis: {
              name: 'Future testnet',
              chainId: 31340,
              blockTimeMs: 1000,
              rpc: '/rpc',
              explorer: '',
              currency: 'ETH',
              status: 'active',
              contracts: { depository: '0x${'a'.repeat(40)}', entityRegistry: '0x${'b'.repeat(40)}' },
            },
          },
          defaults: { timeout: 30000, retryAttempts: 3, gasLimit: 1000000 },
        }, t0 + 60_000);
        seedBrowserJurisdictionsCache({
          version: '1',
          lastUpdated: '2026-12-28T00:00:00.000Z',
          jurisdictions: {
            arrakis: {
              name: 'Ethereum testnet',
              chainId: 31337,
              blockTimeMs: 1000,
              rpc: '/rpc',
              explorer: '',
              currency: 'ETH',
              status: 'active',
              contracts: { depository: '0x${'a'.repeat(40)}', entityRegistry: '0x${'b'.repeat(40)}' },
            },
          },
          defaults: { timeout: 30000, retryAttempts: 3, gasLimit: 1000000 },
        }, t0);
        const loaded = await loadJurisdictionsAsync();
        if (fetches !== 0 || loaded.jurisdictions.arrakis.chainId !== 31337) process.exit(3);
        // Expired and older fetchedAt must never replace the newer cached payload at t0.
        seedBrowserJurisdictionsCache({
          version: '1',
          lastUpdated: '2026-12-28T00:00:00.000Z',
          jurisdictions: {
            arrakis: {
              name: 'Stale testnet',
              chainId: 31338,
              blockTimeMs: 1000,
              rpc: '/rpc',
              explorer: '',
              currency: 'ETH',
              status: 'active',
              contracts: { depository: '0x${'a'.repeat(40)}', entityRegistry: '0x${'b'.repeat(40)}' },
            },
          },
          defaults: { timeout: 30000, retryAttempts: 3, gasLimit: 1000000 },
        }, t0 - 20_000);
        seedBrowserJurisdictionsCache({
          version: '1',
          lastUpdated: '2026-12-28T00:00:00.000Z',
          jurisdictions: {
            arrakis: {
              name: 'Older testnet',
              chainId: 31339,
              blockTimeMs: 1000,
              rpc: '/rpc',
              explorer: '',
              currency: 'ETH',
              status: 'active',
              contracts: { depository: '0x${'a'.repeat(40)}', entityRegistry: '0x${'b'.repeat(40)}' },
            },
          },
          defaults: { timeout: 30000, retryAttempts: 3, gasLimit: 1000000 },
        }, t0 - 1);
        const stillFresh = await loadJurisdictionsAsync();
        if (fetches !== 0 || stillFresh.jurisdictions.arrakis.chainId !== 31337) process.exit(4);
      `],
      stderr: 'pipe',
      stdout: 'pipe',
    });
    expect(probe.stderr.toString()).toBe('');
    expect(probe.exitCode).toBe(0);
  });

  test('sendRpcBatch rejects missing, unexpected, and duplicate IDs and closed provider rejects batch', async () => {
    let payload: unknown = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => Response.json(payload),
    });
    try {
      const req: RpcBatchRequest[] = [{ id: 1, jsonrpc: '2.0', method: 'eth_chainId', params: [] }];
      payload = [{ jsonrpc: '2.0', result: '0x1' }];
      await expect(sendRpcBatch(server.url.href, req)).rejects.toThrow('RPC_BATCH_ITEM_ID_MISSING');
      payload = [{ id: 99, jsonrpc: '2.0', result: '0x1' }];
      await expect(sendRpcBatch(server.url.href, req)).rejects.toThrow('RPC_BATCH_ITEM_ID_UNEXPECTED:99');
      payload = [{ id: 1, jsonrpc: '2.0', result: '0x1' }, { id: 1, jsonrpc: '2.0', result: '0x2' }];
      await expect(sendRpcBatch(server.url.href, req)).rejects.toThrow('RPC_BATCH_ITEM_ID_DUPLICATE:1');
      const provider = createXlnJsonRpcProvider(server.url.href, 31337) as BatchCapableRpcProvider;
      await provider.destroy();
      await expect(provider.sendJsonRpcBatch(req)).rejects.toThrow('RPC_PROVIDER_CLOSED');
    } finally {
      await server.stop(true);
    }
  });
});
