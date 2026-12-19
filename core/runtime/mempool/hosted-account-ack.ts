import { accountInputAck, accountInputProposal } from '../../account/consensus/flush';
import { getAccountInputEnvelopeError } from '../../account/input';
import { isLeftEntity } from '../../account/utils';
import type { EntityInput } from '../../entity/types';
import type { AccountAckFrame, AccountReplica } from '../../types/account';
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
  const proposal = accountInputProposal(tx.data);
  if (!ack && !proposal) return;
  return { tx, input: tx.data, ack, proposal };
};

/** Restore the individual signing units of a coalesced transport lane. */
export const splitHostedAccountAckInputs = <T extends EntityInput>(env: RuntimeReplica, input: T): T[] => {
  if (input.signerId.toLowerCase() !== env.infrastructure?.hostedWalletSignerId ||
    !input.entityTxs || input.entityTxs.length <= 1) return [input];
  const inputs = input.entityTxs.map(tx => ({ ...input, entityTxs: [tx] }));
  return inputs.every(candidate => readHostedAccountAck(env, candidate)) ? inputs : [input];
};

export const isAwaitingHostedAccountAck = (env: RuntimeReplica, input: EntityInput): boolean =>
  Boolean(input.from && readHostedAccountAck(env, input));

const matchesCurrentAck = (account: AccountReplica, ack: AccountAckFrame): boolean => {
  const dispute = ack.disputeHanko;
  return account.currentHeight === ack.height && account.currentFrame.stateHash === ack.frameHash &&
    ack.frameHanko === account.counterpartyFrameHanko && (!dispute ||
      (dispute.hanko === account.counterpartyDisputeProofHanko && dispute.hash === account.counterpartyDisputeHash &&
        dispute.proofBodyHash === account.counterpartyDisputeProofBodyHash && dispute.proofNonce === account.counterpartyDisputeProofNonce &&
        dispute.proposerIsLeft === account.counterpartyDisputeProofProposerIsLeft));
};

export const hostedAccountAckDisposition = (env: RuntimeReplica, input: EntityInput) => {
  const hosted = readHostedAccountAck(env, input);
  if (!hosted) return;
  const replica = env.state.eReplicas.get(`${input.entityId}:${input.signerId.toLowerCase()}`);
  const account = replica?.state.accounts.get(hosted.input.fromEntityId);
  if (!account || getAccountInputEnvelopeError(account.state, hosted.input)) return;
  const { ack, proposal } = hosted;
  if (ack && account.pendingFrame?.height === ack.height && account.pendingFrame.stateHash === ack.frameHash) return 'pending';
  if (proposal) {
    // The local RIGHT proposal may commit to the live envelope after LEFT's
    // packet has arrived. Retain LEFT's exact frame for wallet certification so
    // Account consensus can authenticate it and roll back the losing proposal.
    const pending = account.pendingFrame;
    const peerWinsCollision = pending?.height === proposal.frame.height &&
      isLeftEntity(hosted.input.fromEntityId, hosted.input.toEntityId);
    // A native proposer may carry the last ACK alongside its next proposal.
    // The carried proof must equal the committed peer evidence in that slot.
    if ((!ack || matchesCurrentAck(account, ack)) && (!pending || peerWinsCollision) &&
      account.currentFrame.height + 1 === proposal.frame.height &&
      account.currentFrame.stateHash === proposal.frame.prevFrameHash) return 'pending';
    if (account.currentHeight === proposal.frame.height && account.currentFrame.stateHash === proposal.frame.stateHash &&
      (!ack || account.currentFrame.prevFrameHash === ack.frameHash) &&
      account.counterpartyFrameHanko === proposal.frameHanko) return 'committed';
    return;
  }
  if (ack && matchesCurrentAck(account, ack)) return 'committed';
  return undefined;
};
