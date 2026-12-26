import type { AccountFrame, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import { removeCommittedTxsFromMempool } from '../../../protocol/state/tx-multiset';
import {
  cloneIsolatedAccountAckFrame,
  cloneIsolatedAccountFrame,
  cloneIsolatedAccountInput,
  copyAccountDisputeConfig,
  copyAccountStateDomain,
} from '../../../protocol/state/account-input-clone';
import type {
  AccountConsensusHashToSign,
  ProposalDroppedTransaction,
  ProposeAccountFrameResult,
} from '../types';
import { proposeAccountFrameProposed } from '../result';
import type {
  PreparedProposalProof,
} from './proof';
import type {
  ProposalTransactionEffects,
} from './transactions';
import { reuseCertifiedDisputeHanko } from '../dispute/proof-views';

type DisputeHanko = NonNullable<
  Extract<AccountInput, { kind: 'ack_frame' }>['proposal']['disputeHanko']
>;

const resolveDisputeHanko = (
  account: AccountReplica,
  candidate: AccountReplica,
  proof: PreparedProposalProof,
): DisputeHanko | undefined => {
  if (proof.disputeHash) {
    return {
      hash: proof.disputeHash,
      proofBodyHash: proof.proof.proofBodyHash,
      proofNonce: proof.signedProofNonce,
      proposerIsLeft: proof.proposerIsLeft,
    };
  }
  return reuseCertifiedDisputeHanko(
    account, proof.proof.proofBodyHash, proof.proposerIsLeft, Number(candidate.state.jNonce ?? 0),
  );
};

const buildOutboundAccountInput = (
  account: AccountReplica,
  candidate: AccountReplica,
  frame: AccountFrame,
  proof: PreparedProposalProof,
): Extract<AccountInput, { kind: 'ack_frame' }> => {
  const reusableAck = account.lastOutboundAckFrame;
  const bundleAck =
    reusableAck !== undefined &&
    reusableAck.counterpartyEntityId.toLowerCase() === account.proofHeader.toEntity.toLowerCase() &&
    Number(reusableAck.height) === Number(frame.height) - 1 &&
    Number(account.currentHeight) === Number(reusableAck.height);
  const disputeHanko = resolveDisputeHanko(account, candidate, proof);
  const proposal = {
    frame: cloneIsolatedAccountFrame(frame),
    ...(disputeHanko ? { disputeHanko } : {}),
  };
  const shared = {
    fromEntityId: account.proofHeader.fromEntity,
    toEntityId: account.proofHeader.toEntity,
    domain: copyAccountStateDomain(account.state.domain),
    disputeConfig: copyAccountDisputeConfig(account.state.disputeConfig),
    watchSeed: account.state.watchSeed,
    proposal,
  };
  if (reusableAck && bundleAck) {
    return {
      kind: 'ack_frame',
      ...shared,
      ack: cloneIsolatedAccountAckFrame(reusableAck.response.ack),
    };
  }
  if (reusableAck && Number(reusableAck.height) < Number(account.currentHeight)) {
    delete account.lastOutboundAckFrame;
  }
  return { kind: 'ack_frame', ...shared };
};

export const finalizeAccountProposal = (
  account: AccountReplica,
  candidate: AccountReplica,
  frame: AccountFrame,
  proof: PreparedProposalProof,
  counterparty: string,
  validTxs: readonly AccountTx[],
  txsToRemove: readonly AccountTx[],
  proposalDroppedTransactions: readonly ProposalDroppedTransaction[],
  effects: ProposalTransactionEffects,
  events: string[],
  checkpointProfile: (label: string) => void,
): ProposeAccountFrameResult => {
  // Pending commitment and frame install are one Account-candidate mutation.
  // Late mempool arrivals survive because removal is by exact transaction
  // multiplicity, never by the proposal window's old array position.
  account.pendingFrame = frame;
  account.mempool = removeCommittedTxsFromMempool(
    account.mempool,
    [...txsToRemove, ...validTxs],
  );
  events.push(`🚀 Proposed frame ${frame.height} with ${frame.accountTxs.length} transactions`);
  const accountInput = buildOutboundAccountInput(account, candidate, frame, proof);
  if (proof.disputeHash) {
    account.proofHeader.nextProofNonce = proof.signedProofNonce + 1;
  }
  account.pendingAccountInput = cloneIsolatedAccountInput(accountInput);
  checkpointProfile('finalize');

  const hashesToSign: AccountConsensusHashToSign[] = [{
    hash: frame.stateHash,
    type: 'accountFrame',
    context: `account:${counterparty.slice(-8)}:frame:${frame.height}`,
  }];
  if (proof.disputeHash) {
    hashesToSign.push({
      hash: proof.disputeHash,
      type: 'dispute',
      context: `account:${counterparty.slice(-8)}:dispute`,
    });
  }
  const result = proposeAccountFrameProposed({
    accountChanged: true,
    accountInput,
    events,
    proposalDroppedTransactions,
    hashesToSign,
    ...(effects.failedLendingDisbursements.length > 0
      ? { failedLendingDisbursements: effects.failedLendingDisbursements }
      : {}),
    ...(effects.failedDirectPayments.length > 0 ? { failedDirectPayments: effects.failedDirectPayments } : {}),
    ...(effects.failedHtlcLocks.length > 0 ? { failedHtlcLocks: effects.failedHtlcLocks } : {}),
    ...(effects.refusedTransactions.length > 0 ? { refusedTransactions: effects.refusedTransactions } : {}),
    ...(effects.endedOpenings.length > 0 ? { endedOpenings: effects.endedOpenings } : {}),
  });
  return result;
};
