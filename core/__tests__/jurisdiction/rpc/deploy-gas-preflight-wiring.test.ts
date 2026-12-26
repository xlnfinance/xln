import { afterEach, expect, test } from 'bun:test';
import { AbiCoder, JsonRpcProvider, Transaction, Wallet, getBytes, getCreateAddress } from 'ethers';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ClauseEvaluator__factory,
  Court__factory,
  DepositoryOps__factory,
  Depository__factory,
  ERC20Mock__factory,
  EntityRegistry__factory,
  EntityRegistryOps__factory,
  HankoVerifier__factory,
  HashLadderRegistry__factory,
} from '../../../../jurisdictions/typechain-types/index.ts';
import { createRpcAdapter } from '../../../jurisdiction/adapter/rpc/rpc-adapter';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { createRpcContractStack } from '../../../jurisdiction/adapter/rpc/rpc-contract-stack';
import { linkArtifactBytecode } from '../../../jurisdiction/adapter/rpc-utils';
import { deployJurisdictionStack } from '../../../jurisdiction/adapter/stack-manager/deploy';
import { decodeDeployJurisdictionStackRequest } from '../../../jurisdiction/adapter/stack-manager/validation';
import { safeStringify } from '../../../protocol/serialization';

// Both deploy paths must refuse an over-cap stack before the first creation is
// sent, and must send exactly what the preflight checked. The chain here is a
// JSON-RPC double that answers like Sepolia. It prices a creation by the
// bytecode it carries, linked to the planned CREATE addresses, so a unit linked
// to any other address is an unknown creation and fails the estimate. It
// decodes every transaction it is asked to broadcast.
const SEPOLIA = 11_155_111;
const EIP_7825_CAP = 16_777_216n;
const OVER_CAP = EIP_7825_CAP + 1n;
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const DEPLOYER = new Wallet(DEPLOYER_KEY).address;
const FIRST_NONCE = 5;
const WORD = `0x${'11'.repeat(32)}`;
const quantity = (value: bigint | number): string => `0x${value.toString(16)}`;
const planned = (offset: number): string => getCreateAddress({ from: DEPLOYER, nonce: FIRST_NONCE + offset });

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

/** The seven creations in send order: the exact bytecode each must carry and the estimate the chain answers. */
const UNITS = [
  { unit: 'Court', code: Court__factory.bytecode, gas: 1_000_000n },
  { unit: 'HankoVerifier', code: HankoVerifier__factory.bytecode, gas: 1_100_000n },
  { unit: 'EntityRegistryOps', code: EntityRegistryOps__factory.bytecode, gas: 1_200_000n },
  {
    unit: 'EntityRegistry',
    code: linkArtifactBytecode(EntityRegistry__factory.bytecode, {
      'project/solidity/HankoVerifier.sol:HankoVerifier': planned(1),
      'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': planned(2),
    }),
    gas: 5_600_000n,
  },
  { unit: 'ClauseEvaluator', code: ClauseEvaluator__factory.bytecode, gas: 1_300_000n },
  { unit: 'DepositoryOps', code: DepositoryOps__factory.bytecode, gas: 1_400_000n },
  { unit: 'HashLadderRegistry', code: HashLadderRegistry__factory.bytecode, gas: 1_500_000n },
  {
    unit: 'Depository',
    // The whole creation: the constructor takes the planned EntityRegistry and ClauseEvaluator.
    code: linkArtifactBytecode(Depository__factory.bytecode, {
      'project/solidity/Court.sol:Court': planned(0),
      'project/solidity/DepositoryOps.sol:DepositoryOps': planned(5),
      'project/solidity/HashLadderRegistry.sol:HashLadderRegistry': planned(6),
    }) + AbiCoder.defaultAbiCoder().encode(['address', 'address'], [planned(3), planned(4)]).slice(2),
    // 15M + 20% is over the cap: the headroom is cut to the cap, the estimate fits.
    gas: 15_000_000n,
  },
  // The faucet token of the deploy script: estimated with the stack, sent last.
  { unit: 'TestStablecoin', code: ERC20Mock__factory.bytecode, gas: 900_000n },
  // The one call both paths send after the creations, recognised by its selector and argument.
  {
    unit: 'bindShareDepository',
    code: EntityRegistry__factory.createInterface().encodeFunctionData('bindShareDepository', [planned(7)]),
    gas: 60_000n,
  },
].map(row => ({ ...row, code: row.code.toLowerCase() }));
const CREATIONS = UNITS.slice(0, 8);

const unitOf = (data: unknown): (typeof UNITS)[number] | undefined =>
  typeof data === 'string' ? UNITS.find(({ code }) => data.toLowerCase().startsWith(code)) : undefined;

type RpcCall = Readonly<{ id: unknown; method: string; params?: readonly unknown[] }>;
type SeenSend = { unit: string; nonce: number; gasLimit: bigint; to: string | null };
const chains: Array<{ stop(force: boolean): Promise<void> }> = [];

const startChainDouble = (
  options: { gasOf?: (unit: string, gas: bigint) => bigint; refuseBroadcast?: boolean; noLatestBlock?: boolean } = {},
) => {
  const seen = { estimates: [] as string[], sends: [] as SeenSend[], unanswered: [] as string[] };
  const mined = new Map<string, Transaction>();
  const fail = (id: unknown, message: string) => ({ jsonrpc: '2.0', id, error: { code: -32000, message } });
  const minedFields = (hash: string) => ({ blockHash: WORD, blockNumber: LATEST_BLOCK.number, transactionIndex: '0x0', hash });
  const answer = ({ id, method, params = [] }: RpcCall) => {
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'eth_chainId': return reply(quantity(SEPOLIA));
      case 'net_version': return reply(String(SEPOLIA));
      case 'eth_blockNumber': return reply(LATEST_BLOCK.number);
      case 'eth_getBlockByNumber': return reply(options.noLatestBlock ? null : LATEST_BLOCK);
      case 'eth_getBalance': return reply(quantity(10n ** 18n));
      case 'eth_getTransactionCount': return reply(quantity(FIRST_NONCE + mined.size));
      // Both paths read the binding back right after sending it; the double ends the deploy there.
      case 'eth_call': return fail(id, 'TEST_CHAIN_STOPS_AT_FIRST_READ');
      case 'eth_gasPrice': return reply('0x9');
      case 'eth_maxPriorityFeePerGas': return reply('0x1');
      case 'eth_getCode': return reply('0x00');
      case 'eth_estimateGas': {
        const request = params[0] as { data?: unknown; input?: unknown };
        const known = unitOf(request.data ?? request.input);
        seen.estimates.push(known?.unit ?? 'unknown');
        if (!known) return fail(id, 'TEST_CHAIN_UNKNOWN_CREATION');
        return reply(quantity(options.gasOf?.(known.unit, known.gas) ?? known.gas));
      }
      case 'eth_sendRawTransaction': {
        const transaction = Transaction.from(String(params[0]));
        seen.sends.push({
          unit: unitOf(transaction.data)?.unit ?? 'unknown',
          nonce: transaction.nonce,
          gasLimit: transaction.gasLimit,
          to: transaction.to,
        });
        if (options.refuseBroadcast || !transaction.hash) return fail(id, 'TEST_CHAIN_REFUSES_BROADCAST');
        mined.set(transaction.hash, transaction);
        return reply(transaction.hash);
      }
      case 'eth_getTransactionByHash': {
        const transaction = mined.get(String(params[0]));
        if (!transaction?.hash || !transaction.signature) return reply(null);
        return reply({
          ...minedFields(transaction.hash),
          type: '0x2',
          chainId: quantity(SEPOLIA),
          from: DEPLOYER,
          to: transaction.to,
          nonce: quantity(transaction.nonce),
          gas: quantity(transaction.gasLimit),
          value: '0x0',
          input: transaction.data,
          maxFeePerGas: quantity(transaction.maxFeePerGas ?? 0n),
          maxPriorityFeePerGas: quantity(transaction.maxPriorityFeePerGas ?? 0n),
          accessList: [],
          yParity: quantity(transaction.signature.yParity),
          v: quantity(transaction.signature.yParity),
          r: transaction.signature.r,
          s: transaction.signature.s,
        });
      }
      case 'eth_getTransactionReceipt': {
        const transaction = mined.get(String(params[0]));
        if (!transaction?.hash) return reply(null);
        return reply({
          ...minedFields(transaction.hash),
          transactionHash: transaction.hash,
          from: DEPLOYER,
          to: transaction.to,
          contractAddress: transaction.to ? null : getCreateAddress({ from: DEPLOYER, nonce: transaction.nonce }),
          cumulativeGasUsed: '0x1',
          gasUsed: '0x1',
          effectiveGasPrice: '0x9',
          logs: [],
          logsBloom: LATEST_BLOCK.logsBloom,
          status: '0x1',
          type: '0x2',
        });
      }
      default:
        seen.unanswered.push(method);
        return fail(id, `TEST_CHAIN_METHOD_UNANSWERED:${method}`);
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

const overCap = (target: string) => (unit: string, gas: bigint): bigint => unit === target ? OVER_CAP : gas;
const overCapError = (unit: string): string =>
  `STACK_DEPLOY_GAS_OVER_CAP:unit=${unit}:estimate=${OVER_CAP}:cap=${EIP_7825_CAP}:chainId=${SEPOLIA}`;
const names = (rows: readonly { unit: string }[]): string[] => rows.map(({ unit }) => unit);
/** What was checked: estimate plus 20%, never above the cap. */
const limitOf = (gas: bigint): bigint => gas * 12n / 10n > EIP_7825_CAP ? EIP_7825_CAP : gas * 12n / 10n;
/** Each creation at the nonce its address was planned from, then the binding at the next one. */
const CREATION_SENDS: SeenSend[] = CREATIONS.map(({ unit, gas }, offset) => ({
  unit,
  nonce: FIRST_NONCE + offset,
  gasLimit: limitOf(gas),
  to: null,
}));
const BINDING_SEND: SeenSend = { unit: 'bindShareDepository', nonce: FIRST_NONCE + 8, gasLimit: limitOf(60_000n), to: planned(3) };
/** The script also estimates its faucet token with the stack; the in-process deploy has none on Sepolia. */
const SCRIPT_PREFLIGHT = names(UNITS.slice(0, 9));

const deployInProcess = async (rpcUrl: string): Promise<void> => {
  const config = { mode: 'rpc' as const, chainId: SEPOLIA, rpcUrl };
  const provider = new JsonRpcProvider(rpcUrl, SEPOLIA, { staticNetwork: true });
  try {
    const signer = new Wallet(DEPLOYER_KEY, provider);
    const stack = await createRpcContractStack(config, provider, signer, createRpcChainIo(config, provider, signer));
    await stack.deploy();
  } finally {
    provider.destroy();
  }
};

const deployWithScript = async (rpcUrl: string): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'xln-deploy-gas-preflight-'));
  const previous = process.env['XLN_JURISDICTIONS_PATH'];
  process.env['XLN_JURISDICTIONS_PATH'] = join(directory, 'jurisdictions.json');
  try {
    const request = decodeDeployJurisdictionStackRequest({
      stackVersion: 'V1',
      name: 'Gas preflight chain',
      key: 'gas-preflight',
      rpcUrl,
      expectedChainId: SEPOLIA,
      blockTimeMs: 250,
      currency: 'ETH',
      explorer: '',
      signerId: DEPLOYER,
      foundationRecipient: DEPLOYER,
      stablecoin: { kind: 'test' },
      publication: 'local',
      confirmations: 1,
    });
    await deployJurisdictionStack(request, { signerPrivateKey: getBytes(DEPLOYER_KEY) });
  } finally {
    if (previous === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
    else process.env['XLN_JURISDICTIONS_PATH'] = previous;
    await rm(directory, { recursive: true, force: true });
  }
};

test('the in-process RPC deploy refuses an over-cap unit before it sends anything', async () => {
  const { rpcUrl, seen } = startChainDouble({ gasOf: overCap('EntityRegistry') });
  await expect(deployInProcess(rpcUrl)).rejects.toThrow(overCapError('EntityRegistry'));
  expect(seen).toEqual({ estimates: names(CREATIONS.slice(0, 4)), sends: [], unanswered: [] });
});

test('the Stack Manager deploy script refuses an over-cap unit before it sends anything', async () => {
  const { rpcUrl, seen } = startChainDouble({ gasOf: overCap('EntityRegistry') });
  await expect(deployWithScript(rpcUrl)).rejects.toThrow(overCapError('EntityRegistry'));
  expect(seen).toEqual({ estimates: names(CREATIONS.slice(0, 4)), sends: [], unanswered: [] });
}, 180_000);

// Counterexample: the faucet token was estimated only when it was sent, after
// seven creations and the binding had been paid for.
test('the Stack Manager deploy script refuses an over-cap faucet token before it sends anything', async () => {
  const { rpcUrl, seen } = startChainDouble({ gasOf: overCap('TestStablecoin') });
  await expect(deployWithScript(rpcUrl)).rejects.toThrow(overCapError('TestStablecoin'));
  expect(seen).toEqual({ estimates: SCRIPT_PREFLIGHT, sends: [], unanswered: [] });
}, 180_000);

// Both paths read the binding back right after it is mined, and the double
// refuses that first read, so each run ends after exactly eight transactions.
test('the in-process RPC deploy sends every transaction with a gas limit that was checked against the cap', async () => {
  const { rpcUrl, seen } = startChainDouble();
  // Ethers reports the refused read as a call exception naming shareDepository().
  await expect(deployInProcess(rpcUrl)).rejects.toThrow(/action="call"[^]*"data": "0x0bb18d3f"/);
  expect(seen.sends).toEqual([...CREATION_SENDS, BINDING_SEND]);
  // Seven preflight estimates and the binding: no creation is estimated again at send time.
  expect(seen.estimates).toEqual([...names(CREATIONS), 'bindShareDepository']);
  expect(seen.unanswered).toEqual([]);
});

test('the Stack Manager deploy script sends every transaction with a gas limit that was checked against the cap', async () => {
  const { rpcUrl, seen } = startChainDouble();
  await expect(deployWithScript(rpcUrl)).rejects.toThrow(
    /STACK_MANAGER_HARDHAT_DEPLOY_FAILED:exit=1[^]*TEST_CHAIN_STOPS_AT_FIRST_READ/,
  );
  expect(seen.sends).toEqual([...CREATION_SENDS, BINDING_SEND]);
  expect(seen.estimates).toEqual([...SCRIPT_PREFLIGHT, 'bindShareDepository']);
  expect(seen.unanswered).toEqual([]);
}, 180_000);

// The binding cannot be estimated before the creations exist. It is refused by
// name when its estimate arrives, and it is never broadcast.
test('the in-process RPC deploy refuses an over-cap binding before it broadcasts it', async () => {
  const { rpcUrl, seen } = startChainDouble({ gasOf: overCap('bindShareDepository') });
  await expect(deployInProcess(rpcUrl)).rejects.toThrow(`J_GAS_ESTIMATE_OVER_CAP:estimate=${OVER_CAP}:cap=${EIP_7825_CAP}`);
  expect(seen.sends).toEqual(CREATION_SENDS);
});

test('the Stack Manager deploy script refuses an over-cap binding before it broadcasts it', async () => {
  const { rpcUrl, seen } = startChainDouble({ gasOf: overCap('bindShareDepository') });
  await expect(deployWithScript(rpcUrl)).rejects.toThrow(
    new RegExp(`STACK_MANAGER_HARDHAT_DEPLOY_FAILED:exit=1[^]*J_GAS_ESTIMATE_OVER_CAP:estimate=${OVER_CAP}:cap=${EIP_7825_CAP}`),
  );
  expect(seen.sends).toEqual(CREATION_SENDS);
}, 180_000);

test('both deploy paths name the missing latest block instead of failing on a null', async () => {
  const inProcess = startChainDouble({ noLatestBlock: true });
  await expect(deployInProcess(inProcess.rpcUrl)).rejects.toThrow('STACK_DEPLOY_LATEST_BLOCK_UNAVAILABLE');
  expect(inProcess.seen.sends).toEqual([]);
  const script = startChainDouble({ noLatestBlock: true });
  await expect(deployWithScript(script.rpcUrl)).rejects.toThrow(
    /STACK_MANAGER_HARDHAT_DEPLOY_FAILED:exit=1[^]*STACK_DEPLOY_LATEST_BLOCK_UNAVAILABLE/,
  );
  expect(script.seen.sends).toEqual([]);
}, 180_000);

// A transaction of the deployer that lands between two creations leaves the
// next pinned nonce stale. The node refuses it; nothing is sent at a new nonce.
test('a refused creation stops the deploy at its pinned nonce', async () => {
  const { rpcUrl, seen } = startChainDouble({ refuseBroadcast: true });
  await expect(deployInProcess(rpcUrl)).rejects.toThrow('TEST_CHAIN_REFUSES_BROADCAST');
  expect(seen.sends).toEqual(CREATION_SENDS.slice(0, 1));
});

test('the adapter refuses a chain whose eth_chainId is not the configured id, so the cap table is keyed by a verified id', async () => {
  const { rpcUrl, seen } = startChainDouble();
  // Configured as Ethereum mainnet, connected to the Sepolia double.
  const provider = new JsonRpcProvider(rpcUrl, 1, { staticNetwork: true });
  try {
    await expect(createRpcAdapter({ mode: 'rpc', chainId: 1, rpcUrl }, provider, new Wallet(DEPLOYER_KEY, provider)))
      .rejects.toThrow(`chainId mismatch: config=1 rpc=${SEPOLIA}`);
    expect(seen).toEqual({ estimates: [], sends: [], unanswered: [] });
  } finally {
    provider.destroy();
  }
});
