import { deriveDelta, isLeftEntity } from '../../../../account/utils';
import type { EntityReplica } from '../../../../entity/types';
import { hostedDepositAmount } from '../../../../runtime/j-submit/evm/hosted-wallet-batch';
import { requireHostedWalletHash } from '../command';
import { HostedWalletRequestError } from '../session';

export const readHostedR2CCounterparty = (body: Record<string, unknown>) =>
  requireHostedWalletHash(body['counterpartyId'], 'HOSTED_COUNTERPARTY_ID_INVALID');

export const hostedR2CPosition = (replica: EntityReplica, counterpartyId: string, tokenId: number) => {
  const account = replica.state.accounts.get(counterpartyId);
  const delta = account?.state.deltas.get(tokenId);
  const collateral = delta ? deriveDelta(delta, isLeftEntity(replica.entityId, counterpartyId)).outCollateral : 0n;
  const reserve = replica.state.reserves.get(tokenId) ?? 0n;
  const ready = Boolean(account && account.status === 'active' && account.currentHeight > 0 &&
    account.currentFrameHanko && account.counterpartyFrameHanko && !account.pendingFrame && !account.mempool.length);
  return { collateral, reserve, account, ready };
};

export const requireHostedR2CPosition = (replica: EntityReplica, counterpartyId: string, tokenId: number, amount: bigint) => {
  const position = hostedR2CPosition(replica, counterpartyId, tokenId);
  if (!position.ready || !position.account?.state.deltas.has(tokenId)) {
    throw new HostedWalletRequestError(409, 'HOSTED_R2C_ACCOUNT_NOT_CERTIFIED');
  }
  if (amount !== hostedDepositAmount || position.reserve < amount || position.collateral !== 0n) {
    throw new HostedWalletRequestError(409, 'HOSTED_R2C_SOURCE_POSITION_INVALID');
  }
};
