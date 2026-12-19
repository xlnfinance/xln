import type { JsonRpcProvider } from 'ethers';
import { broadcastPreparedRpcTransaction } from '../../../../jurisdiction/adapter/rpc/write/prepared/prepared-broadcast';
import type { readEvmWalletApproval } from '../../../../runtime/j-submit/evm/wallet-approval';
import { HostedWalletRequestError } from '../session';

type Approval = NonNullable<ReturnType<typeof readEvmWalletApproval>>;

export const readApprovalNonce = async (provider: JsonRpcProvider, wallet: string, tag: 'latest' | 'pending') =>
  Number(BigInt(await provider.send('eth_getTransactionCount', [wallet, tag])));

export const quoteApproval = async (provider: JsonRpcProvider, wallet: string, token: string, data: string) => {
  const [nonce, estimate, fees] = await Promise.all([
    readApprovalNonce(provider, wallet, 'pending'),
    provider.estimateGas({ from: wallet, to: token, data }),
    provider.getFeeData(),
  ]);
  if (fees.maxFeePerGas === null || fees.maxPriorityFeePerGas === null)
    throw new HostedWalletRequestError(503, 'HOSTED_APPROVAL_FEE_QUOTE_UNAVAILABLE');
  return {
    nonce,
    gas: estimate * 2n,
    minGas: estimate,
    limits: { maxFeePerGasWei: String(fees.maxFeePerGas), maxPriorityFeePerGasWei: String(fees.maxPriorityFeePerGas) },
  };
};

export const submitCommittedApproval = async (provider: JsonRpcProvider, approval: Approval): Promise<string> => {
  const { hash, payer, nonce, chainId, hosted, rawTransaction } = approval;
  if (await provider.send('eth_getTransactionByHash', [hash])) return hash;
  if (!hosted || Date.now() >= hosted.expiresAt)
    throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_AUTHORITY_EXPIRED');
  const [confirmed, pending] = await Promise.all([
    readApprovalNonce(provider, payer, 'latest'),
    readApprovalNonce(provider, payer, 'pending'),
  ]);
  if (confirmed !== nonce || pending !== nonce)
    throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_NONCE_UNRESOLVED');
  if (Date.now() >= hosted.expiresAt) throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_AUTHORITY_EXPIRED');
  return broadcastPreparedRpcTransaction({ mode: 'rpc', chainId }, provider, rawTransaction);
};
