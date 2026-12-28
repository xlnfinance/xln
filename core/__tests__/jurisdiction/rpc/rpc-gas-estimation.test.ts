import { expect, test } from 'bun:test';
import { JsonRpcProvider, Wallet } from 'ethers';

import { TRANSACTION_GAS_CAPS, XLNC_CHAIN_ID, XLNC_MAINNET_CHAIN_ID, XLNC_GAS_LIMIT, transactionGasCap } from '../../../jurisdiction/adapter/chain-ids';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { checkDeployGas, preflightDeployGas } from '../../../jurisdiction/adapter/stack-manager/artifacts';

const ETHEREUM = { chainId: 1, blockGasLimit: 60_000_000n };
const TEMPO = { chainId: 42431, blockGasLimit: 500_000_000n };
const XLNC = { chainId: XLNC_CHAIN_ID, blockGasLimit: BigInt(XLNC_GAS_LIMIT) };

test('every listed chain has one positive per-transaction gas cap', () => {
  expect(Object.fromEntries(TRANSACTION_GAS_CAPS)).toEqual({
    1: 16_777_216n,
    11155111: 16_777_216n,
    8453: 16_777_216n,
    84532: 16_777_216n,
    56: 16_777_216n,
    4217: 30_000_000n,
    42431: 30_000_000n,
    [XLNC_CHAIN_ID]: 10_000_000n,
  });
});

test('a voted block increase applies to 2050 while the local rehearsal stays capped', () => {
  expect(transactionGasCap(XLNC_MAINNET_CHAIN_ID, 10_000_000n)).toBe(10_000_000n);
  expect(transactionGasCap(XLNC_MAINNET_CHAIN_ID, 10_500_000n)).toBe(10_500_000n);
  expect(transactionGasCap(XLNC_CHAIN_ID, 10_500_000n)).toBe(10_000_000n);
});

test('deploy preflight reports each unit as a share of the chain cap', () => {
  // Measured: EntityRegistry is the largest unit on every schedule.
  expect(checkDeployGas(ETHEREUM, [{ unit: 'EntityRegistry', gas: 5_648_142n }])).toEqual([
    { unit: 'EntityRegistry', gas: 5_648_142n, gasLimit: 6_777_771n, cap: 16_777_216n, percentOfCap: '33.7' },
  ]);
  // The headroom of a unit near the cap is cut to the cap; the unit is still sent above its estimate.
  expect(checkDeployGas(TEMPO, [{ unit: 'EntityRegistry', gas: 27_600_000n }])[0]).toMatchObject({
    gasLimit: 30_000_000n,
    cap: 30_000_000n,
    percentOfCap: '92.0',
  });
  expect(checkDeployGas(XLNC, [{ unit: 'EntityRegistry', gas: 5_648_142n }])[0]?.percentOfCap).toBe('56.5');
  expect(checkDeployGas(XLNC, [{ unit: 'Depository', gas: 10_000_000n }])[0]?.percentOfCap).toBe('100.0');
});

test('deploy preflight refuses a unit over the cap and names it', () => {
  const units = [{ unit: 'Court', gas: 24_600_000n }, { unit: 'EntityRegistry', gas: 31_000_000n }];
  expect(() => checkDeployGas(TEMPO, units)).toThrow(
    'STACK_DEPLOY_GAS_OVER_CAP:unit=EntityRegistry:estimate=31000000:cap=30000000:chainId=42431',
  );
  expect(() => checkDeployGas(XLNC, [{ unit: 'Depository', gas: 10_000_001n }])).toThrow('cap=10000000');
  expect(() => checkDeployGas(XLNC, [{ unit: 'Depository', gas: 0n }])).toThrow('STACK_DEPLOY_GAS_ESTIMATE_INVALID');
});

// Counterexample: Polygon (30M block, no published rule) was held to EIP-7825 and a 20M send was refused.
test('an unlisted chain is held to its block gas limit and to nothing lower, for deploys and disputes', () => {
  const unlisted = 31_337;
  expect(transactionGasCap(unlisted, 60_000_000n)).toBe(60_000_000n);
  expect(transactionGasCap(137, 30_000_000n)).toBe(30_000_000n);
  expect(checkDeployGas({ chainId: 137, blockGasLimit: 30_000_000n }, [{ unit: 'Court', gas: 20_000_000n }])[0]?.gasLimit)
    .toBe(24_000_000n);
  expect(transactionGasCap(unlisted, 5_000_000n)).toBe(5_000_000n);
  expect(transactionGasCap(42431, 500_000_000n)).toBe(30_000_000n);
  expect(checkDeployGas({ chainId: unlisted, blockGasLimit: 60_000_000n }, [{ unit: 'Court', gas: 60_000_000n }])[0]?.cap)
    .toBe(transactionGasCap(unlisted, 60_000_000n));
  expect(() => checkDeployGas({ chainId: unlisted, blockGasLimit: 60_000_000n }, [{ unit: 'Court', gas: 60_000_001n }]))
    .toThrow('STACK_DEPLOY_GAS_OVER_CAP:unit=Court:estimate=60000001:cap=60000000:chainId=31337');
  expect(() => checkDeployGas({ chainId: 1, blockGasLimit: 5_000_000n }, [{ unit: 'Court', gas: 5_262_464n }]))
    .toThrow('cap=5000000');
  expect(() => checkDeployGas({ chainId: unlisted, blockGasLimit: 0n }, []))
    .toThrow('J_BLOCK_GAS_LIMIT_INVALID:0');
});

test('deploy preflight estimates every unit before any is sent and propagates a failed estimate', async () => {
  const asked: string[] = [];
  const units = [{ unit: 'Court', data: '0x01' }, { unit: 'EntityRegistry', data: '0x02' }];
  const estimate = async (data: string) => {
    asked.push(data);
    return data === '0x02' ? 31_000_000n : 24_600_000n;
  };
  await expect(preflightDeployGas(TEMPO, units, estimate)).rejects.toThrow('unit=EntityRegistry');
  expect(asked).toEqual(['0x01', '0x02']);
  await expect(preflightDeployGas(TEMPO, units, async () => {
    throw new Error('estimation reverted');
  })).rejects.toThrow('estimation reverted');
});

test('a voted block increase applies to 2050 while the local rehearsal stays capped', () => {
  expect(transactionGasCap(XLNC_MAINNET_CHAIN_ID, 10_000_000n)).toBe(10_000_000n);
  expect(transactionGasCap(XLNC_MAINNET_CHAIN_ID, 10_500_000n)).toBe(10_500_000n);
  expect(transactionGasCap(XLNC_CHAIN_ID, 10_500_000n)).toBe(10_000_000n);
});

test('deploy preflight reports an over-cap unit even when a later estimate fails', async () => {
  const units = [{ unit: 'EntityRegistry', data: '0x01' }, { unit: 'ClauseEvaluator', data: '0x02' }];
  await expect(preflightDeployGas(TEMPO, units, async data => {
    if (data === '0x02') throw new Error('estimation reverted');
    return 31_000_000n;
  })).rejects.toThrow('STACK_DEPLOY_GAS_OVER_CAP:unit=EntityRegistry:estimate=31000000:cap=30000000:chainId=42431');
});

test('RPC writes fail closed when gas estimation fails', async () => {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', 31_337, {
    staticNetwork: true,
  });
  const signer = Wallet.createRandom().connect(provider);
  const chainIo = createRpcChainIo(
    { mode: 'rpc', chainId: 31_337, rpcUrl: 'http://127.0.0.1:1' },
    provider,
    signer,
  );

  await expect(chainIo.estimateGas(async () => {
    throw new Error('execution reverted');
  })).rejects.toThrow('execution reverted');
  // The cap needs the latest block of the connected chain, so an unreachable node fails the estimate too.
  await expect(chainIo.estimateGas(async () => 100_000n)).rejects.toThrow();
  provider.send = async () => ({ gasLimit: '0x1c9c380' });
  await expect(chainIo.estimateGas(async () => 100_000n)).resolves.toBe(120_000n);
});
