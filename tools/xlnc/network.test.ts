import { expect, test } from 'bun:test';
import { encodeRlp, toBeHex, ZeroHash } from 'ethers';
import { DEV_CHAIN_IDS, VALUELESS_CHAIN_IDS } from '../../core/jurisdiction/adapter/chain-ids';
import { executionBlock } from './deployment-evidence';
import {
  BLOCK_PERIOD_SECONDS,
  CHAIN_ID,
  fullNodeArgs,
  GAS_LIMIT,
  generatorConfig,
  OBSERVER,
  P2P_PORTS,
  QUORUM,
  REQUEST_TIMEOUT_SECONDS,
  RPC_PORTS,
  validateGenesis,
  VALIDATOR_COUNT,
  VALIDATOR_INDEXES,
} from './network';

test('XLNC devnet fixes four validators, a 3/4 quorum and a separately budgeted Cancun gas limit', () => {
  const { genesis, blockchain } = generatorConfig('0x0000000000000000000000000000000000000001', 'devnet');
  expect([VALIDATOR_COUNT, QUORUM, CHAIN_ID, GAS_LIMIT]).toEqual([4, 3, 391337, 6_000_000]);
  expect(VALUELESS_CHAIN_IDS.has(CHAIN_ID)).toBe(true);
  expect(DEV_CHAIN_IDS.has(CHAIN_ID)).toBe(false);
  expect(blockchain.nodes).toEqual({ generate: true, count: VALIDATOR_COUNT });
  expect(genesis.config.fixedBaseFee).toBe(true);
  expect(Number(genesis.baseFeePerGas)).toBe(1_000_000_000);
  expect(genesis.config.chainId).toBe(CHAIN_ID);
  expect(Number(genesis.gasLimit)).toBe(GAS_LIMIT);
  expect(genesis.config.blobSchedule.cancun).toMatchObject({ max: 0, target: 0 });
  expect(genesis.config.qbft).toEqual({ blockperiodseconds: 30, requesttimeoutseconds: 60, epochlength: 30000 });
  expect(REQUEST_TIMEOUT_SECONDS).toBe(genesis.config.qbft.requesttimeoutseconds);
  expect(86400 / BLOCK_PERIOD_SECONDS).toBe(2880);
});

test('genesis pins QBFT encoding, four distinct validators, a separate deployer and the precise fork profile', () => {
  const deployer = toBeHex(5, 20);
  const validators = [1, 2, 3, 4].map(i => toBeHex(i, 20));
  const make = (set: string[]) => ({
    ...generatorConfig(deployer, 'devnet').genesis,
    extraData: encodeRlp([ZeroHash, set, [], '0x', []]),
  });
  const genesis = make(validators);
  expect({ validators, deployer, extraData: genesis.extraData }).toEqual(validateGenesis(genesis, 'devnet'));
  expect(() => validateGenesis(genesis, 'smoke')).toThrow('XLNC_GENESIS_PROFILE_MISMATCH');
  expect(() => validateGenesis(make([...validators.slice(1), deployer]), 'devnet')).toThrow(
    'XLNC_GENESIS_VALIDATOR_SET',
  );
  expect(() => validateGenesis(make([...validators].fill(toBeHex(1, 20))), 'devnet')).toThrow(
    'XLNC_GENESIS_VALIDATOR_SET',
  );
  genesis.config.blobSchedule.cancun.max = 1;
  expect(() => validateGenesis(genesis, 'devnet')).toThrow('XLNC_GENESIS_PROFILE_MISMATCH');
});

test('smoke timing never changes validator count, fork rules, target gas or allocation', () => {
  const deployer = '0x0000000000000000000000000000000000000001';
  const devnet = generatorConfig(deployer, 'devnet');
  const smoke = generatorConfig(deployer, 'smoke');
  devnet.genesis.config.qbft.blockperiodseconds = 1;
  devnet.genesis.config.qbft.requesttimeoutseconds = 2;
  expect(smoke).toEqual(devnet);
});

test('all five nodes have isolated local state, explicit peer permissioning and only FULL sync', () => {
  const ports = new Set([...RPC_PORTS, ...P2P_PORTS]);
  expect(ports.size).toBe(10);
  for (const i of [...VALIDATOR_INDEXES, OBSERVER] as const) {
    const dir = i === OBSERVER ? '/chain/observer' : `/chain/validator-${i + 1}`;
    const args = fullNodeArgs('/chain', i);
    expect(args.filter(arg => arg.startsWith('--sync-mode'))).toEqual(['--sync-mode=FULL']);
    expect(args).toEqual(
      expect.arrayContaining([
        `--data-path=${dir}`,
        `--node-private-key-file=${dir}/key`,
        '--genesis-file=/chain/network/genesis.json',
        '--data-storage-format=FOREST',
        '--target-gas-limit=6000000',
        '--discovery-enabled=false',
        '--permissions-nodes-config-file-enabled',
        '--p2p-host=127.0.0.1',
        '--rpc-http-host=127.0.0.1',
        `--p2p-port=${P2P_PORTS[i]}`,
        `--rpc-http-port=${RPC_PORTS[i]}`,
      ]),
    );
  }
});

test('missing QBFT blob metadata still requires complete non-blob transactions', () => {
  const hash = `0x${'11'.repeat(32)}` as const;
  const tx = { hash, type: '0x2' };
  const block = {
    number: '0x1',
    hash,
    stateRoot: '0x' + '22'.repeat(32),
    gasLimit: '0x' + GAS_LIMIT.toString(16),
    gasUsed: '0x5208',
    transactions: [tx],
  };
  expect(executionBlock(block, 1).transactions).toEqual([hash]);
  expect(executionBlock({ ...block, blobGasUsed: '0x0' }, 1).transactions).toEqual([hash]);
  for (const invalid of [hash, { hash }, { hash, type: '0x3' }, { hash, type: '0x4' }]) {
    expect(() => executionBlock({ ...block, transactions: [tx, invalid] }, 1)).toThrow('XLNC_TX_TYPE_INVALID');
  }
  expect(() => executionBlock({ ...block, blobGasUsed: '0x20000' }, 1)).toThrow('XLNC_BLOB_GAS_MISMATCH');
  expect(() => executionBlock({ ...block, gasLimit: '0x5b8d81' }, 1)).toThrow('XLNC_DEPLOY_BLOCK_INVALID');
  expect(() => executionBlock({ ...block, gasUsed: '0x5b8d81' }, 1)).toThrow('XLNC_DEPLOY_BLOCK_INVALID');
  expect(() => executionBlock(block, 2)).toThrow('XLNC_DEPLOY_BLOCK_INVALID');
});

test('XLNC refuses remote, forwarded and simulated wallet endpoints', async () => {
  const { createJAdapter } = await import('../../core/jurisdiction/adapter/kernel/factory');
  for (const rpcUrl of [
    'https://example.invalid:19455',
    'http://127.0.0.1:19455@other.invalid/',
    'http://127.0.0.1:19455/proxy',
    'http://127.0.0.1:8545',
  ]) {
    await expect(createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchOnly: true })).rejects.toThrow(
      'XLNC_LOCAL_FULL_NODE_REQUIRED',
    );
  }
  await expect(createJAdapter({ mode: 'browservm', chainId: CHAIN_ID, watchOnly: true })).rejects.toThrow(
    'XLNC_LOCAL_FULL_NODE_REQUIRED',
  );
});
