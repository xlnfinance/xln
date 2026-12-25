import { Transaction, type JsonRpcApiProvider } from 'ethers';
import { sleep } from '../../../../support/boundary-guards';
import { HostedWalletRequestError } from '../session';

// Watcher authentication can outlast the initial visibility probe. A different
// transaction consuming the nonce never proves publication of this signed wire.
export const observeCommittedWire = async (provider: JsonRpcApiProvider, raw: string, expiresAt: number | undefined) => {
  const tx = Transaction.from(raw);
  if (!tx.isSigned() || !tx.hash) throw new HostedWalletRequestError(400, 'HOSTED_E2R_WIRE_INVALID');
  const { hash } = tx;
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    const visible = await provider.getTransaction(hash);
    if (visible) {
      if (visible.hash !== hash || Transaction.from(visible).serialized !== raw)
        throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
      return hash;
    }
    await sleep(50);
  }
  // RPC publication alone cannot certify the journey or authorize another send.
  while (expiresAt !== undefined && Date.now() < expiresAt) {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt) {
      if (receipt.hash !== hash || receipt.from.toLowerCase() !== tx.from.toLowerCase() ||
          receipt.to?.toLowerCase() !== tx.to?.toLowerCase() ||
          (await provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash)
        throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
      if (receipt.status !== 1) throw new HostedWalletRequestError(409, 'HOSTED_E2R_TRANSACTION_FAILED');
      return hash;
    }
    await sleep(500);
  }
  throw new HostedWalletRequestError(503, 'HOSTED_E2R_PUBLICATION_PENDING');
};
