import { expect, test } from 'bun:test';
import { JsonRpcProvider, Wallet } from 'ethers';

import { XLNC_CHAIN_ID, XLNC_GAS_LIMIT } from '../../../jurisdiction/adapter/chain-ids';
import { createRpcChainIo } from '../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { resolveDepositoryDeployGas } from '../../../jurisdiction/adapter/rpc/rpc-contract-stack';

test('XLNC accepts full-block Depository estimates and propagates estimation failures', async () => {
  const config = { mode: 'rpc', chainId: XLNC_CHAIN_ID, rpcUrl: 'http://127.0.0.1:1' } as const;
  const provider = new JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });
  const resolve = (estimate: () => Promise<bigint>) => resolveDepositoryDeployGas(config, provider, estimate);
  const limit = BigInt(XLNC_GAS_LIMIT);
  try {
    await expect(resolve(async () => 5_500_000n)).resolves.toBe(5_500_000n);
    await expect(resolve(async () => limit)).resolves.toBe(limit);
    for (const gas of [0n, limit + 1n]) {
      await expect(resolve(async () => gas)).rejects.toThrow('XLNC_DEPOSITORY_DEPLOY_GAS_INVALID');
    }
    await expect(
      resolve(async () => {
        throw new Error('estimation reverted');
      }),
    ).rejects.toThrow('estimation reverted');
  } finally {
    provider.destroy();
  }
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
  await expect(chainIo.estimateGas(async () => 100_000n)).resolves.toBe(120_000n);
});
