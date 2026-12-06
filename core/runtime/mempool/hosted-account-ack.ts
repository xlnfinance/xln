import { accountInputAck, accountInputProposal } from '../../account/consensus/flush';
import { getAccountInputEnvelopeError } from '../../account/input';
import type { EntityInput } from '../../entity/types';
import type { RuntimeReplica } from '../types';

/** Transport may deliver a peer certificate to the configured wallet replica.
 * Only the wallet's certified Entity frame can apply it to Account state. */
export const readHostedAccountAck = (env: RuntimeReplica, input: EntityInput) => {
  const signer = env.infrastructure?.hostedWalletSignerId;
  if (!signer || input.signerId.toLowerCase() !== signer || input.proposedFrame ||
    input.hashPrecommits || input.hashPrecommitFrame || input.jPrefixAttestations || input.leaderTimeoutVote ||
    input.entityTxs?.length !== 1) return;
  const [tx] = input.entityTxs;
  if (tx?.type !== 'accountInput' || tx.data.toEntityId !== input.entityId) return;
  const ack = accountInputAck(tx.data);
  if (!ack) return;
  return { tx, input: tx.data, ack, proposal: accountInputProposal(tx.data) };
};

export const isAwaitingHostedAccountAck = (env: RuntimeReplica, input: EntityInput): boolean =>
  Boolean(input.from && readHostedAccountAck(env, input));

export const hostedAccountAckDisposition = (env: RuntimeReplica, input: EntityInput) => {
  const hosted = readHostedAccountAck(env, input);
  if (!hosted) return;
  const replica = env.state.eReplicas.get(`${input.entityId}:${input.signerId.toLowerCase()}`);
  const account = replica?.state.accounts.get(hosted.input.fromEntityId);
  if (!account || getAccountInputEnvelopeError(account.state, hosted.input)) return;
  const { ack, proposal } = hosted;
  if (account.pendingFrame?.height === ack.height && account.pendingFrame.stateHash === ack.frameHash) return 'pending';
  if (proposal) {
    if (account.currentHeight === proposal.frame.height && account.currentFrame.stateHash === proposal.frame.stateHash &&
      account.currentFrame.prevFrameHash === ack.frameHash && account.counterpartyFrameHanko === proposal.frameHanko) return 'committed';
    return;
  }
  const dispute = ack.disputeHanko;
  if (account.currentHeight === ack.height && account.currentFrame.stateHash === ack.frameHash &&
    ack.frameHanko === account.counterpartyFrameHanko && (!dispute ||
      (dispute.hanko === account.counterpartyDisputeProofHanko && dispute.hash === account.counterpartyDisputeHash &&
        dispute.proofBodyHash === account.counterpartyDisputeProofBodyHash && dispute.proofNonce === account.counterpartyDisputeProofNonce &&
        dispute.proposerIsLeft === account.counterpartyDisputeProofProposerIsLeft))) return 'committed';
  return undefined;
};
