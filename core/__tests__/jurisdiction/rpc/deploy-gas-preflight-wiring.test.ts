import { afterEach, expect, test } from 'bun:test';
import { JsonRpcProvider, Wallet, getBytes } from 'ethers';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { createRpcContractStack } from '../../../jurisdiction/adapter/rpc/rpc-contract-stack';
import { deployJurisdictionStack } from '../../../jurisdiction/adapter/stack-manager/deploy';
import { decodeDeployJurisdictionStackRequest } from '../../../jurisdiction/adapter/stack-manager/validation';
import { safeStringify } from '../../../protocol/serialization';

// Both deploy paths must refuse an over-cap stack before the first creation is
// sent. The chain here is a JSON-RPC double that answers like Sepolia, prices
// the third creation (EntityRegistry) one gas above the EIP-7825 cap and counts
// every transaction it is asked to broadcast.
const SEPOLIA = 11_155_111;
const OVER_CAP = 16_777_217n;
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const WORD = `0x${'11'.repeat(32)}`;
const quantity = (value: bigint | number): string => `0x${value.toString(16)}`;

const LATEST_BLOCK = {
  number: '0x10',
  hash: WORD,
  parentHash: WORD,
  nonce: '0x0000000000000000',
  sha3Uncles: WORD,
  logsBloom: `0x${'00'.repeat(256)}`,
  transactionsRoot: WORD,
  stateRoot: WORD,
  receiptsRoot: WORD,
  miner: `0x${'00'.repeat(20)}`,
  difficulty: '0x0',
  totalDifficulty: '0x0',
  extraData: '0x',
  size: '0x1',
  gasLimit: quantity(60_000_000),
  gasUsed: '0x0',
  timestamp: '0x6500000',
  transactions: [],
  uncles: [],
  baseFeePerGas: '0x7',
  mixHash: WORD,
};

type RpcCall = Readonly<{ id: unknown; method: string }>;
const chains: Array<{ stop(force: boolean): Promise<void> }> = [];

const startChainDouble = () => {
  const seen = { estimates: 0, sends: 0, unanswered: [] as string[] };
  const answer = ({ id, method }: RpcCall) => {
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'eth_chainId': return reply(quantity(SEPOLIA));
      case 'net_version': return reply(String(SEPOLIA));
      case 'eth_blockNumber': return reply(LATEST_BLOCK.number);
      case 'eth_getBlockByNumber': return reply(LATEST_BLOCK);
      case 'eth_getBalance': return reply(quantity(10n ** 18n));
      case 'eth_getTransactionCount': return reply('0x0');
      case 'eth_gasPrice': return reply('0x9');
      case 'eth_maxPriorityFeePerGas': return reply('0x1');
      case 'eth_estimateGas':
        seen.estimates += 1;
        return reply(quantity(seen.estimates === 3 ? OVER_CAP : 5_000_000n));
      case 'eth_sendRawTransaction':
      case 'eth_sendTransaction':
        seen.sends += 1;
        return { jsonrpc: '2.0', id, error: { code: -32000, message: 'TEST_CHAIN_REFUSES_BROADCAST' } };
      default:
        seen.unanswered.push(method);
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `TEST_CHAIN_METHOD_UNANSWERED:${method}` } };
    }
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const body = await request.json() as RpcCall | RpcCall[];
      return new Response(safeStringify(Array.isArray(body) ? body.map(answer) : answer(body)), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  chains.push(server);
  return { rpcUrl: `http://127.0.0.1:${server.port}`, seen };
};

afterEach(async () => {
  for (const chain of chains.splice(0)) await chain.stop(true);
});

test('the in-process RPC deploy refuses an over-cap unit before it sends anything', async () => {
  const { rpcUrl, seen } = startChainDouble();
  const config = { mode: 'rpc' as const, chainId: SEPOLIA, rpcUrl };
  const provider = new JsonRpcProvider(rpcUrl, SEPOLIA, { staticNetwork: true });
  try {
    const signer = new Wallet(DEPLOYER_KEY, provider);
    const stack = await createRpcContractStack(config, provider, signer, createRpcChainIo(config, provider, signer));
    await expect(stack.deploy()).rejects.toThrow(
      `STACK_DEPLOY_GAS_OVER_CAP:unit=EntityRegistry:estimate=${OVER_CAP}:cap=16777216:chainId=${SEPOLIA}`,
    );
    expect(seen).toEqual({ estimates: 7, sends: 0, unanswered: [] });
  } finally {
    provider.destroy();
  }
});

test('the Stack Manager deploy script refuses an over-cap unit before it sends anything', async () => {
  const { rpcUrl, seen } = startChainDouble();
  const directory = await mkdtemp(join(tmpdir(), 'xln-deploy-gas-preflight-'));
  const previous = process.env['XLN_JURISDICTIONS_PATH'];
  process.env['XLN_JURISDICTIONS_PATH'] = join(directory, 'jurisdictions.json');
  const wallet = new Wallet(DEPLOYER_KEY);
  try {
    const request = decodeDeployJurisdictionStackRequest({
      stackVersion: 'V1',
      name: 'Over-cap chain',
      key: 'over-cap',
      rpcUrl,
      expectedChainId: SEPOLIA,
      blockTimeMs: 250,
      currency: 'ETH',
      explorer: '',
      signerId: wallet.address,
      foundationRecipient: wallet.address,
      stablecoin: { kind: 'test' },
      publication: 'local',
      confirmations: 1,
    });
    await expect(deployJurisdictionStack(request, { signerPrivateKey: getBytes(DEPLOYER_KEY) })).rejects.toThrow(
      `STACK_DEPLOY_GAS_OVER_CAP:unit=EntityRegistry:estimate=${OVER_CAP}:cap=16777216:chainId=${SEPOLIA}`,
    );
    expect(seen).toEqual({ estimates: 7, sends: 0, unanswered: [] });
  } finally {
    if (previous === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
    else process.env['XLN_JURISDICTIONS_PATH'] = previous;
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);
