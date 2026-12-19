import { Transaction } from 'ethers';
import type { RuntimeReplica } from '../../../../runtime/types';
import { readEvmWalletApproval } from '../../../../runtime/j-submit/evm/wallet-approval';
import { holdJourney } from '../journey/market';
import { findHostedIngressAttempts } from '../e2r-wire';
import { readCoverReceipt, readWithdrawalReceipt } from './chain';
import { payoutPosition, type PayoutContext } from './context';

export const readPayoutProgress = async (env: RuntimeReplica, wallet: string, context: PayoutContext) => {
  const { target, source, route } = context;
  const position = payoutPosition(target);
  const sourcePosition = payoutPosition(source);
  const cover = await readCoverReceipt(target, route.target.amount);
  const request = position.account.state.requestedRebalanceFeeState.get(1);
  if (cover && request && cover.amount !== request.requestedAmount)
    return holdJourney('HOSTED_PAYOUT_COVER_REQUEST_MISMATCH');
  const withdrawal = cover && await readWithdrawalReceipt(env, target, wallet, cover);
  const attempt = findHostedIngressAttempts(env, wallet, target.chainId)
    .find(row => row.entityId === target.entityId && row.operation === 'withdrawal')?.attempt;
  const withdrawalHash = attempt?.rawTransaction ? Transaction.from(attempt.rawTransaction).hash :
    withdrawal?.hash ?? target.replica.state.jBatchState?.sentBatch?.txHash;
  const certified = (receipt: NonNullable<typeof cover>, height: number) =>
    target.replica.state.lastFinalizedJHeight >= receipt.blockNumber && height >= receipt.blockNumber;
  const finalHeight = position.account.state.lastFinalizedJHeight;
  const coverCertified = Boolean(cover && certified(cover, finalHeight) &&
    (withdrawal || (position.view.outCollateral === cover.amount && position.view.outPeerCredit === 0n)));
  const withdrawalCertified = Boolean(withdrawal && target.replica.state.lastFinalizedJHeight >= withdrawal.blockNumber &&
    finalHeight >= withdrawal.blockNumber);
  const complete = Boolean(coverCertified && withdrawalCertified && position.drained && sourcePosition.drained &&
    position.reserve === 0n && sourcePosition.reserve === 0n && position.view.outCollateral === 0n &&
    position.view.outPeerCredit === 0n && sourcePosition.view.outCollateral === 0n && sourcePosition.view.outPeerCredit === 0n);
  const requested = Boolean(cover || request ||
    position.account.pendingFrame?.accountTxs.some(tx => tx.type === 'request_collateral') ||
    position.account.mempool.some(tx => tx.type === 'request_collateral'));
  const settlementPending = Boolean(position.account.state.settlementWorkspace ||
    position.account.pendingFrame?.accountTxs.some(tx => tx.type === 'settle_transition') ||
    position.account.mempool.some(tx => tx.type === 'settle_transition') ||
    target.replica.state.settlementContinuations?.size || target.replica.state.jBatchState?.sentBatch);
  return {
    cover: cover ? { ...cover, certified: coverCertified } : null,
    withdrawal: withdrawal ? { ...withdrawal, certified: withdrawalCertified } : null,
    withdrawalHash, complete, requested, settlementPending, awaitingWire: Boolean(attempt && !withdrawalHash),
  };
};

export const readHostedApprovalCandidate = async (
  env: RuntimeReplica, wallet: string, runId: string, leg: Pick<PayoutContext['source'], 'chainId' | 'entityId' | 'provider'>,
) => {
  const record = readEvmWalletApproval(env, leg.chainId);
  if (!record || record.payer !== wallet || record.hosted?.runId !== runId || record.hosted.entityId !== leg.entityId) return null;
  const hash = Transaction.from(record.rawTransaction).hash;
  if (!hash) return holdJourney('HOSTED_APPROVAL_HASH_MISSING');
  const receipt = await leg.provider.getTransactionReceipt(hash);
  return receipt ? { hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, status: receipt.status } : null;
};
