import type { AccountDisputeHanko, AccountFrame, AccountInput, AccountReplica } from '../../../types/account';
import { removeCommittedTxsFromMempool } from '../../../protocol/state/tx-multiset';
import {
  cloneIsolatedAccountAckFrame,
  cloneIsolatedAccountFrame,
  cloneIsolatedAccountInput,
} from '../../../protocol/state/account-input-clone';
import type { ProposeAccountFrameProposed } from '../types';
import { nonEmptyLists, proposeAccountFrameProposed } from '../result';
import type { ValidatedProposalTransactions } from './transactions';
import { outboundEnvelope } from '../outbound-ack';

const buildOutboundAccountInput = (
  account: AccountReplica,
  frame: AccountFrame,
  disputeHanko: AccountDisputeHanko,
): Extract<AccountInput, { kind: 'ack_frame' }> => {
  const reusableAck = account.lastOutboundAckFrame;
  const bundleAck =
    reusableAck !== undefined &&
    reusableAck.counterpartyEntityId.toLowerCase() === account.proofHeader.toEntity.toLowerCase() &&
    Number(reusableAck.height) === Number(frame.height) - 1 &&
    Number(account.currentHeight) === Number(reusableAck.height);
  if (reusableAck && Number(reusableAck.height) < Number(account.currentHeight)) {
    delete account.lastOutboundAckFrame;
  }
  return {
    kind: 'ack_frame',
    ...outboundEnvelope(account, account.proofHeader.toEntity),
    proposal: {
      frame: cloneIsolatedAccountFrame(frame),
      disputeHanko,
    },
    ...(bundleAck ? { ack: cloneIsolatedAccountAckFrame(reusableAck.response.ack) } : {}),
  };
};

export const finalizeAccountProposal = (
  account: AccountReplica,
  validation: ValidatedProposalTransactions,
  frame: AccountFrame,
  disputeHanko: AccountDisputeHanko,
  counterparty: string,
): ProposeAccountFrameProposed => {
  // Pending commitment and frame install are one Account-candidate mutation.
  // Late mempool arrivals survive because removal is by exact transaction
  // multiplicity, never by the proposal window's old array position.
  account.pendingFrame = frame;
  account.mempool = removeCommittedTxsFromMempool(
    account.mempool,
    [...validation.txsToRemove, ...validation.validTxs],
  );
  const accountInput = buildOutboundAccountInput(account, frame, disputeHanko);
  // Without a Hanko the proof is new, and its nonce is spent from now on.
  if (!disputeHanko.hanko) account.proofHeader.nextProofNonce = disputeHanko.proofNonce + 1;
  account.pendingAccountInput = cloneIsolatedAccountInput(accountInput);

  const peerTag = `account:${counterparty.slice(-8)}`;
  return proposeAccountFrameProposed({
    accountChanged: true,
    accountInput,
    events: [`🚀 Proposed frame ${frame.height} with ${frame.accountTxs.length} transactions`],
    proposalDroppedTransactions: validation.droppedTransactions,
    hashesToSign: [
      { hash: frame.stateHash, type: 'accountFrame', context: `${peerTag}:frame:${frame.height}` },
      ...(disputeHanko.hanko
        ? []
        : [{ hash: disputeHanko.hash, type: 'dispute' as const, context: `${peerTag}:dispute` }]),
    ],
    ...nonEmptyLists(validation.failed),
  });
};
