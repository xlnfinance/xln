import { expect, test } from 'bun:test';
import { encodeRlp, toBeHex, ZeroHash } from 'ethers';
import { DEV_CHAIN_IDS, VALUELESS_CHAIN_IDS } from '../../core/jurisdiction/adapter/chain-ids';
import { executionBlock } from './deployment-evidence';
import {
  BLOCK_PERIOD_SECONDS,
  CHAIN_ID,
  fullNodeArgs,
  GAS_LIMIT,
  GAS_TARGET,
  generatorConfig,
  MIN_PRIORITY_FEE,
  nextBaseFee,
  OBSERVER,
  p2pPort,
  QUORUM,
  REQUEST_TIMEOUT_SECONDS,
  rpcPort,
  validateGenesis,
  VALIDATOR_COUNT,
  VALIDATOR_INDEXES,
  XLNC,
  XLNC_SMOKE,
} from './network';

test('XLNC devnet fixes four validators, a 3/4 quorum, a 10M gas limit and a floating base fee', () => {
  const { genesis, blockchain } = generatorConfig('0x0000000000000000000000000000000000000001', XLNC);
  expect([VALIDATOR_COUNT, QUORUM, CHAIN_ID, GAS_LIMIT, GAS_TARGET]).toEqual([4, 3, 391337, 10_000_000, 5_000_000]);
  expect(VALUELESS_CHAIN_IDS.has(CHAIN_ID)).toBe(true);
  expect(DEV_CHAIN_IDS.has(CHAIN_ID)).toBe(false);
  expect(blockchain.nodes).toEqual({ generate: true, count: VALIDATOR_COUNT });
  // Either key pins the fee and keeps the same genesis hash; the client refuses to start with them.
  expect(genesis.config).not.toHaveProperty('fixedBaseFee');
  expect(genesis.config).not.toHaveProperty('zeroBaseFee');
  expect(Number(genesis.baseFeePerGas)).toBe(1_000_000_000);
  expect(genesis.config.chainId).toBe(CHAIN_ID);
  expect(Number(genesis.gasLimit)).toBe(GAS_LIMIT);
  expect(genesis.config.blobSchedule.cancun).toMatchObject({ max: 0, target: 0 });
  expect(genesis.config.qbft).toEqual({ blockperiodseconds: 30, requesttimeoutseconds: 60, epochlength: 30000 });
  expect(REQUEST_TIMEOUT_SECONDS).toBe(genesis.config.qbft.requesttimeoutseconds);
  expect(86400 / BLOCK_PERIOD_SECONDS).toBe(2880);
});

test('the base fee follows EIP-1559 around the 5M target and never leaves 7 wei by itself', () => {
  const gwei = 1_000_000_000n;
  expect(nextBaseFee(gwei, GAS_TARGET)).toBe(gwei);
  const raised = 10_500_000;
  expect(nextBaseFee(gwei, raised / 2, raised)).toBe(gwei);
  expect(nextBaseFee(gwei, raised, raised)).toBe(1_125_000_000n);
  for (const limit of [GAS_LIMIT - 2, raised + 1, Infinity, 0]) {
    expect(() => nextBaseFee(gwei, 0, limit)).toThrow('BASE_FEE_PARENT_INVALID');
  }
  expect(() => nextBaseFee(gwei, raised + 1, raised)).toThrow('BASE_FEE_PARENT_INVALID');
  expect(nextBaseFee(gwei, GAS_LIMIT)).toBe(1_125_000_000n);
  expect(nextBaseFee(gwei, 0)).toBe(875_000_000n);
  expect(nextBaseFee(gwei, 7_500_000)).toBe(1_062_500_000n);
  expect(nextBaseFee(gwei, GAS_TARGET + 1)).toBe(gwei + 25n);
  expect(nextBaseFee(gwei, GAS_TARGET - 1)).toBe(gwei - 25n);
  // Integer division: below 8 wei an empty block no longer lowers the fee, and a busy one adds at least 1 wei.
  expect(nextBaseFee(8n, 0)).toBe(7n);
  expect(nextBaseFee(7n, 0)).toBe(7n);
  expect(nextBaseFee(7n, GAS_TARGET + 1)).toBe(8n);
  let fee = gwei;
  for (let block = 0; block < 200; block++) fee = nextBaseFee(fee, 0);
  expect(fee).toBe(7n);
  // One hour of full blocks multiplies the fee by more than a million: a full-gas day cannot be bought.
  fee = gwei;
  for (let block = 0; block < 120; block++) fee = nextBaseFee(fee, GAS_LIMIT);
  expect(fee > 1_000_000n * gwei).toBe(true);
  expect(() => nextBaseFee(gwei, GAS_LIMIT + 1)).toThrow('XLNC_BASE_FEE_PARENT_INVALID');
  expect(() => nextBaseFee(-1n, 0)).toThrow('XLNC_BASE_FEE_PARENT_INVALID');
});

test('genesis pins QBFT encoding, four distinct validators, a separate deployer and the precise fork profile', () => {
  const deployer = toBeHex(5, 20);
  const validators = [1, 2, 3, 4].map(i => toBeHex(i, 20));
  const make = (set: string[]) => ({
    ...generatorConfig(deployer, XLNC).genesis,
    extraData: encodeRlp([ZeroHash, set, [], '0x', []]),
  });
  const genesis = make(validators);
  expect({ validators, deployer, extraData: genesis.extraData }).toEqual(validateGenesis(genesis, XLNC));
  expect(() => validateGenesis(genesis, XLNC_SMOKE)).toThrow('XLNC_GENESIS_PROFILE_MISMATCH');
  expect(() => validateGenesis(make([...validators.slice(1), deployer]), XLNC)).toThrow('XLNC_GENESIS_VALIDATOR_SET');
  expect(() => validateGenesis(make([...validators].fill(toBeHex(1, 20))), XLNC)).toThrow('XLNC_GENESIS_VALIDATOR_SET');
  genesis.config.blobSchedule.cancun.max = 1;
  expect(() => validateGenesis(genesis, XLNC)).toThrow('XLNC_GENESIS_PROFILE_MISMATCH');
  for (const pin of ['fixedBaseFee', 'zeroBaseFee']) {
    const pinned = make(validators);
    expect(() => validateGenesis({ ...pinned, config: { ...pinned.config, [pin]: true } }, XLNC)).toThrow(
      'XLNC_GENESIS_PROFILE_MISMATCH',
    );
  }
  expect(() => validateGenesis({ ...make(validators), gasLimit: '0x5b8d80' }, XLNC)).toThrow(
    'XLNC_GENESIS_PROFILE_MISMATCH',
  );
});

test('smoke timing never changes validator count, fork rules, target gas or allocation', () => {
  const deployer = '0x0000000000000000000000000000000000000001';
  const devnet = generatorConfig(deployer, XLNC);
  const smoke = generatorConfig(deployer, XLNC_SMOKE);
  devnet.genesis.config.qbft.blockperiodseconds = 1;
  devnet.genesis.config.qbft.requesttimeoutseconds = 2;
  expect(smoke).toEqual(devnet);
});

test('all five nodes have isolated local state, explicit peer permissioning and only FULL sync', () => {
  const ports = new Set(
    ([...VALIDATOR_INDEXES, OBSERVER] as const).flatMap(node => [rpcPort(XLNC, node), p2pPort(XLNC, node)]),
  );
  expect(ports.size).toBe(10);
  for (const i of [...VALIDATOR_INDEXES, OBSERVER] as const) {
    const dir = i === OBSERVER ? '/chain/observer' : `/chain/validator-${i + 1}`;
    const args = fullNodeArgs(XLNC, '/chain', i);
    expect(args.filter(arg => arg.startsWith('--sync-mode'))).toEqual(['--sync-mode=FULL']);
    expect(args).toEqual(
      expect.arrayContaining([
        `--data-path=${dir}`,
        `--node-private-key-file=${dir}/key`,
        '--genesis-file=/chain/network/genesis.json',
        '--data-storage-format=FOREST',
        '--target-gas-limit=10000000',
        '--min-gas-price=0',
        `--min-priority-fee=${MIN_PRIORITY_FEE}`,
        '--discovery-enabled=false',
        '--permissions-nodes-config-file-enabled',
        // No API that changes the list of allowed nodes at run time.
        '--rpc-http-api=ETH,NET,WEB3,ADMIN,QBFT',
        '--p2p-host=127.0.0.1',
        '--rpc-http-host=127.0.0.1',
        `--p2p-port=${p2pPort(XLNC, i)}`,
        `--rpc-http-port=${rpcPort(XLNC, i)}`,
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
  expect(() => executionBlock({ ...block, gasLimit: '0x989681' }, 1)).toThrow('XLNC_DEPLOY_BLOCK_INVALID');
  expect(() => executionBlock({ ...block, gasUsed: '0x989681' }, 1)).toThrow('XLNC_DEPLOY_BLOCK_INVALID');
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
