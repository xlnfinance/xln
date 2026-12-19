import assert from 'node:assert/strict';
import { JsonRpcProvider, toQuantity } from 'ethers';
import { createUsdcFixture } from '../../../../../core/__tests__/market/startup/usdc-session/fixture';
import { inheritedStandLock } from '../../../../../tools/stand-lock';
import { estimateTip } from '../../../../../usdc-poc-web/tests/journey/publication/fee-history';

async function tip(provider: JsonRpcProvider) {
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_maxPriorityFeePerGas', params: [] });
  const result = await estimateTip(provider, request);
  assert(result?.ok);
  return BigInt((await result.json()).result);
}

// One signed offer can outlive an entire 256-block fee history page.
// The paid transaction from the local deployment remains the latest sample.
async function idle(chainId: number, url: string) {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const rpc = new JsonRpcProvider(url, chainId, { cacheTimeout: -1 });
  try {
    assert.match(await rpc.send('web3_clientVersion', []), /anvil/i);
    await rpc.send('evm_setIntervalMining', [0]);
    await rpc.send('evm_setAutomine', [false]);
    const initial = await rpc.getBlockNumber();
    const paid = await tip(rpc);
    for (const empty of [256, 513]) {
      const current = await rpc.getBlockNumber();
      await rpc.send('anvil_mine', [toQuantity(initial + empty - current)]);
      assert.equal(await rpc.getBlockNumber(), initial + empty);
      assert.equal(await tip(rpc), paid);
      console.log('IDLE_TIP_VERIFIED', chainId, initial, empty, String(paid));
    }
  } finally {
    rpc.destroy();
  }
}

assert(inheritedStandLock());
const fixture = await createUsdcFixture({ reserves: [0n, 0n], operators: 'defer', sepoliaFees: true });
try {
  for (const chain of fixture.chains) await idle(chain.chainId, chain.rpc);
} finally {
  await fixture.close();
}
