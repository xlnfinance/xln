import { strict as assert } from 'node:assert';
import { Interface } from 'ethers';
import type { JAdapter } from '../../../core/jurisdiction/adapter/types';

const ERC20 = new Interface(['function transfer(address to, uint256 amount)']);

/** Sends test tokens as the wallets do: sign first, then broadcast these bytes. Resolves when they are mined. */
export const sendTestTokens = async (
  adapter: JAdapter, signerKey: Uint8Array, tokenAddress: string, to: string, amount: bigint,
): Promise<string> => {
  const { rawTransaction, transactionHash } = await adapter.prepareDurableTransaction(
    signerKey, { to: tokenAddress, data: ERC20.encodeFunctionData('transfer', [to, amount]), value: 0n }, async () => 'accepted',
  );
  await adapter.broadcastPreparedTransaction(rawTransaction);
  const receipt = await adapter.provider.waitForTransaction(transactionHash, 1, 60_000);
  assert.equal(receipt?.status, 1, `Test tokens did not arrive: ${transactionHash}`);
  return transactionHash;
};
