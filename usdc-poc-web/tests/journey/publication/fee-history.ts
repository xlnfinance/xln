import assert from 'node:assert/strict';
import { JsonRpcProvider, toQuantity, parseEther } from 'ethers';
import { safeStringify } from '../../../../core/protocol/serialization';

// The local Gateway prices a tip from the gas-weighted median in the latest
// non-empty block. Anvil's own recommendation has a 1 gwei floor. This estimator
// never receives the requested ceilings. Missing history is a hard failure.
async function observedTip(provider: JsonRpcProvider) {
  let height = await provider.getBlockNumber();
  // An idle review can span multiple empty pages. Only cross a complete
  // window of empty blocks. A gap could hide a newer paid transaction.
  while (height > 0) {
    const count = Math.min(height, 256);
    const history = await provider.send('eth_feeHistory', [toQuantity(count), toQuantity(height), [50]]);
    const ratios: number[] = history.gasUsedRatio;
    const oldest = Number(BigInt(history.oldestBlock));
    assert.equal(oldest, height - count + 1);
    assert.equal(ratios.length, count);
    assert.equal(history.reward.length, count);
    assert(ratios.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
    const index = ratios.findLastIndex(value => value > 0);
    if (index >= 0) return verifiedTip(provider, oldest + index, history.reward[index][0]);
    height = oldest - 1;
  }
  throw new Error('ANVIL_FEE_HISTORY_NO_PAID_BLOCK');
}

async function verifiedTip(provider: JsonRpcProvider, number: number, tip: string) {
  const block = await provider.getBlock(number, true);
  assert(block && block.baseFeePerGas !== null && block.transactions.length === 1);
  const receipt = await provider.getTransactionReceipt(block.transactions[0]!);
  assert(receipt && receipt.status === 1 && receipt.blockHash === block.hash);
  assert.equal(receipt.gasPrice - block.baseFeePerGas, BigInt(tip));
  return tip;
}

export async function estimateTip(provider: JsonRpcProvider, body: string) {
  const request = JSON.parse(body);
  const calls = Array.isArray(request) ? request : [request];
  const method = 'eth_maxPriorityFeePerGas';
  if (!calls.some(call => call.method === method)) return;
  assert(calls.every(call => call.method !== 'eth_sendRawTransaction'));
  const replies = await Promise.all(
    calls.map(async call => ({
      jsonrpc: '2.0',
      id: call.id,
      result: call.method === method ? await observedTip(provider) : await provider.send(call.method, call.params),
    })),
  );
  return new Response(safeStringify(Array.isArray(request) ? replies : replies[0]), {
    headers: { 'content-type': 'application/json' },
  });
}

export async function gatewayFees(url: string, chainId: number) {
  const rpc = new JsonRpcProvider(url, chainId, { batchMaxCount: 1, cacheTimeout: -1 });
  try {
    return await rpc.getFeeData();
  } finally {
    rpc.destroy();
  }
}

export async function checkLocalFees(
  provider: JsonRpcProvider,
  url: string,
  chainId: number,
  payer: string,
  priority: bigint,
) {
  const fees = await gatewayFees(url, chainId);
  const native = await provider.getFeeData();
  console.log('ANVIL_FEE_SAMPLE', chainId, fees.maxFeePerGas, fees.maxPriorityFeePerGas, native.maxPriorityFeePerGas);
  assert.equal(fees.maxPriorityFeePerGas, priority);
  assert.equal(await provider.getBalance(payer), parseEther('0.0001'));
}
