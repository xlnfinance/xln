import { describe, expect, test } from 'bun:test';

import { JsonRpcProvider, Wallet } from 'ethers';

import { XLNC_CHAIN_ID, gasLimitWithinCap, transactionGasCap } from '../../../jurisdiction/adapter/chain-ids';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { createEmptyBatch } from '../../../jurisdiction/machine/batch';
import {
  PROCESS_BATCH_TRANSFORMER_GAS_LIMIT,
  processBatchGasFloor,
} from '../../../jurisdiction/adapter/rpc-public';

const ETHEREUM_CAP = 1n << 24n;
const HEADROOM = 12_000;
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const finalization = (withTransformer = true) => ({
  counterentity: ZERO_BYTES32,
  initialNonce: 1,
  finalNonce: 1,
  initialProofbodyHash: ZERO_BYTES32,
  finalProofbody: {
    watchSeed: ZERO_BYTES32,
    offdeltas: [],
    tokenIds: [],
    transformers: withTransformer
      ? [{
        transformerAddress: '0x0000000000000000000000000000000000000001',
        encodedBatch: '0x',
        allowances: [],
      }]
      : [],
  },
  starterArguments: '0x',
  otherArguments: '0x',
  sig: '0x',
  startedByLeft: true,
  cooperative: false,
});

const batchWith = (...finalizations: ReturnType<typeof finalization>[]) => {
  const batch = createEmptyBatch();
  batch.disputeFinalizations.push(...finalizations);
  return batch;
};

/** A provider whose latest block reports the given gas limit; every other call is refused. */
const chainIoOn = (config: { mode: 'rpc' | 'tron'; chainId: number }, blockGasLimit: bigint) => {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', config.chainId, { staticNetwork: true });
  provider.send = async (method: string) => {
    if (method !== 'eth_getBlockByNumber') throw new Error(`TEST_PROVIDER_UNANSWERED:${method}`);
    return { gasLimit: `0x${blockGasLimit.toString(16)}` };
  };
  return createRpcChainIo({ ...config, rpcUrl: 'http://127.0.0.1:1' }, provider, Wallet.createRandom().connect(provider));
};

describe('processBatch gas limit', () => {
  test('one transformer finalization is given the admission budget, never the cheap estimate', () => {
    expect(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT).toBe(5_000_000n);
    expect(processBatchGasFloor(batchWith(finalization()))).toBe(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT);
    expect(processBatchGasFloor(batchWith(finalization(false)))).toBe(0n);
    expect(processBatchGasFloor(createEmptyBatch())).toBe(0n);
    const floor = PROCESS_BATCH_TRANSFORMER_GAS_LIMIT;
    expect(gasLimitWithinCap({ estimate: 267_000n, cap: ETHEREUM_CAP, headroomBps: HEADROOM, floor })).toBe(floor);
    expect(gasLimitWithinCap({ estimate: 267_000n, cap: ETHEREUM_CAP, headroomBps: HEADROOM })).toBe(320_400n);
  });

  test('rejects multiple transformer finalizations that cannot fit the tx gas cap', () => {
    expect(() => processBatchGasFloor(batchWith(finalization(), finalization()))).toThrow(
      'J_TRANSFORMER_FINALIZATION_BATCH_LIMIT',
    );
  });

  // Hostile starter evidence raised the measured finalization above the 5M
  // admission budget; refusing to send it left the Account locked.
  test('a finalization whose estimate exceeds the admission budget is sent with its headroom', () => {
    const floor = PROCESS_BATCH_TRANSFORMER_GAS_LIMIT;
    expect(gasLimitWithinCap({ estimate: 8_600_000n, cap: ETHEREUM_CAP, headroomBps: HEADROOM, floor })).toBe(10_320_000n);
  });

  test('headroom is clamped to the cap, and an estimate over the cap is refused by name', () => {
    // 15M + 20% = 18M: the margin is cut to the cap, the estimate still fits.
    expect(gasLimitWithinCap({ estimate: 15_000_000n, cap: ETHEREUM_CAP, headroomBps: HEADROOM })).toBe(ETHEREUM_CAP);
    expect(gasLimitWithinCap({ estimate: ETHEREUM_CAP, cap: ETHEREUM_CAP, headroomBps: HEADROOM })).toBe(ETHEREUM_CAP);
    expect(() => gasLimitWithinCap({ estimate: ETHEREUM_CAP + 1n, cap: ETHEREUM_CAP, headroomBps: HEADROOM }))
      .toThrow('J_GAS_ESTIMATE_OVER_CAP:estimate=16777217:cap=16777216');
    expect(() => gasLimitWithinCap({ estimate: 0n, cap: ETHEREUM_CAP })).toThrow('J_GAS_ESTIMATE_INVALID:0');
    // A floor the chain cannot grant is cut to the cap: it is a margin, not the estimate.
    expect(gasLimitWithinCap({ estimate: 267_000n, cap: 4_000_000n, floor: PROCESS_BATCH_TRANSFORMER_GAS_LIMIT }))
      .toBe(4_000_000n);
  });

  test('the cap is the chain\'s own: Tempo admits 30M, an XLNC block holds 6M, an unlisted chain its block', () => {
    const tempo = transactionGasCap(42431, 500_000_000n);
    expect(gasLimitWithinCap({ estimate: 20_000_000n, cap: tempo, headroomBps: HEADROOM })).toBe(24_000_000n);
    expect(gasLimitWithinCap({ estimate: 26_000_000n, cap: tempo, headroomBps: HEADROOM })).toBe(30_000_000n);
    expect(() => gasLimitWithinCap({ estimate: 31_000_000n, cap: tempo })).toThrow('cap=30000000');
    const xlnc = transactionGasCap(XLNC_CHAIN_ID, 6_000_000n);
    expect(() => gasLimitWithinCap({ estimate: 7_000_000n, cap: xlnc })).toThrow('cap=6000000');
    expect(transactionGasCap(31337, 8_000_000n)).toBe(8_000_000n);
    // No rule is assumed for a chain that published none: a 20M dispute response fits a 30M block.
    const polygon = transactionGasCap(137, 30_000_000n);
    expect(polygon).toBe(30_000_000n);
    expect(gasLimitWithinCap({ estimate: 20_000_000n, cap: polygon, headroomBps: HEADROOM })).toBe(24_000_000n);
    expect(() => gasLimitWithinCap({ estimate: 30_000_001n, cap: polygon })).toThrow('cap=30000000');
    expect(transactionGasCap(31337, 60_000_000n)).toBe(60_000_000n);
    expect(() => transactionGasCap(31337, 0n)).toThrow('J_BLOCK_GAS_LIMIT_INVALID:0');
  });

  test('an ordinary XLNC batch never asks for more gas than the 6M block holds', async () => {
    const chainIo = chainIoOn({ mode: 'rpc', chainId: XLNC_CHAIN_ID }, 6_000_000n);
    const ordinary = processBatchGasFloor(createEmptyBatch());
    // 5,200,000 + 20% = 6,240,000 was sent as is; no validator could include it.
    await expect(chainIo.estimateGas(async () => 5_200_000n, ordinary)).resolves.toBe(6_000_000n);
    await expect(chainIo.estimateGas(async () => 4_000_000n, ordinary)).resolves.toBe(4_800_000n);
    await expect(chainIo.estimateGas(async () => 6_000_001n, ordinary)).rejects.toThrow(
      'J_GAS_ESTIMATE_OVER_CAP:estimate=6000001:cap=6000000',
    );
  });

  test('the cap follows the block of the connected chain, and a dispute over it is refused, not cut', async () => {
    const dispute = processBatchGasFloor(batchWith(finalization()));
    const smallBlock = chainIoOn({ mode: 'rpc', chainId: 31337 }, 8_000_000n);
    await expect(smallBlock.estimateGas(async () => 267_000n, dispute)).resolves.toBe(5_000_000n);
    await expect(smallBlock.estimateGas(async () => 7_000_000n, dispute)).resolves.toBe(8_000_000n);
    await expect(smallBlock.estimateGas(async () => 8_600_000n, dispute)).rejects.toThrow(
      'J_GAS_ESTIMATE_OVER_CAP:estimate=8600000:cap=8000000',
    );
    const ethereum = chainIoOn({ mode: 'rpc', chainId: 1 }, 60_000_000n);
    await expect(ethereum.estimateGas(async () => 20_000_000n, dispute)).rejects.toThrow('cap=16777216');
    const tempo = chainIoOn({ mode: 'rpc', chainId: 42431 }, 500_000_000n);
    await expect(tempo.estimateGas(async () => 20_000_000n, dispute)).resolves.toBe(24_000_000n);
  });

  test('a chain that reports no block gas limit is refused before a gas limit is chosen', async () => {
    const chainIo = chainIoOn({ mode: 'rpc', chainId: 1 }, 0n);
    await expect(chainIo.estimateGas(async () => 100_000n)).rejects.toThrow('J_BLOCK_GAS_LIMIT_INVALID:0');
  });

  test('native TRON spends energy: headroom and the floor apply, the EVM cap does not', async () => {
    const tron = chainIoOn({ mode: 'tron', chainId: 728126428 }, 1n);
    const dispute = processBatchGasFloor(batchWith(finalization()));
    await expect(tron.estimateGas(async () => 267_000n, dispute)).resolves.toBe(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT);
    await expect(tron.estimateGas(async () => 20_000_000n, dispute)).resolves.toBe(24_000_000n);
  });

  test('every reachable RPC processBatch path takes its gas limit from the one capped estimator', async () => {
    const read = (path: string) => Bun.file(new URL(`../../../jurisdiction/adapter/rpc/write/${path}`, import.meta.url)).text();
    const writeMethods = await read('rpc-write-methods.ts');
    const submission = await read('rpc-submission.ts');
    // The import plus one floor per processBatch send.
    expect(writeMethods.match(/processBatchGasFloor/g)).toHaveLength(3);
    expect(submission.match(/processBatchGasFloor/g)).toHaveLength(2);
    // No write path computes a gas limit of its own.
    expect(`${writeMethods}${submission}`).not.toMatch(/transactionGasCap|applyGasHeadroom|gasLimitWithinCap/);
    // Count the batch paths independently of the two hash-ladder calls.
    expect(writeMethods.match(/txMethod\.estimateGas\(\.\.\.args\)|processBatch\.estimateGas\(/g)).toHaveLength(2);
    expect(submission.match(/processBatch\.estimateGas\(/g)).toHaveLength(1);
    expect(submission.match(/registerSourceHashLadderReveal\.estimateGas\(\.\.\.args\)/g)).toHaveLength(1);
    expect(submission.match(/registerTargetHashLadderReveal\.estimateGas\(\.\.\.args\)/g)).toHaveLength(1);
    expect(`${writeMethods}${submission}`.match(/\.estimateGas\(\.\.\.args\)|processBatch\.estimateGas\(/g)).toHaveLength(5);
  });
});
