import type { JAdapter } from '../../../../jurisdiction/adapter/types';
import { HostedWalletRequestError } from '../session';

export const jWalletSnapshotAllowance = async (
  adapter: JAdapter,
  owner: string,
  tokenAddress: string,
  spender: string,
) => {
  const snapshot = await adapter.readWalletSnapshot({
    owner,
    tokenAddresses: [],
    allowances: [{ tokenAddress, spender }],
    includeNativeBalance: false,
  });
  const allowance = snapshot.allowances[0];
  if (snapshot.allowanceErrors?.length || allowance === undefined)
    throw new HostedWalletRequestError(503, 'HOSTED_WALLET_ALLOWANCE_UNAVAILABLE');
  return allowance;
};
