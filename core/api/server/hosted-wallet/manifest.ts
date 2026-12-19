import { TypedDataEncoder } from 'ethers';
import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { getAccountFrameCertificateTypedData } from '../../../account/consensus/frame/certificate';
import { getEntityFrameCertificateTypedData } from '../../../entity/consensus/frame/phase-views';
import type { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import type { EntityReplica } from '../../../entity/types';
import { getEntityProfileCertificateTypedData } from '../../../entity/profile/profile-descriptor';
import { getAccountDisputeProofTypedData, getDepositoryBatchTypedData } from '../../../hanko/onchain-domain';
import { getCanonicalAccountKey } from '../../../protocol/dispute/proof-builder';
import { normalizeAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';
import type { AccountAckFrame, AccountInput, AccountReplica } from '../../../types/account';
import { HostedWalletRequestError } from './session';

const accountFrameTypedData = (input: AccountInput, frame: AccountAckFrame) => {
  const { domain, fromEntityId, toEntityId } = input;
  const { disputeHanko } = frame;
  const certificate = getAccountFrameCertificateTypedData(domain, fromEntityId, toEntityId, frame.height, frame.frameHash);
  if (!disputeHanko || disputeHanko.hanko) return [certificate];
  const accountKey = getCanonicalAccountKey({ leftEntity: fromEntityId, rightEntity: toEntityId });
  const { proofNonce, proposerIsLeft, proofBodyHash } = disputeHanko;
  const watchSeed = normalizeAccountWatchSeed(input.watchSeed, 'HOSTED_ACCOUNT_DISPUTE');
  return [certificate, getAccountDisputeProofTypedData(domain, accountKey, proofNonce, proposerIsLeft, proofBodyHash, watchSeed)];
};

const settlementProofs = (account: AccountReplica | undefined) => {
  if (!account) return [];
  const { domain, watchSeed } = account.state;
  const accountKey = getCanonicalAccountKey(account.state);
  // An executor only signs post-settlement dispute evidence. Its peer signs
  // the cooperative update before this witness can enter an Account proposal.
  return account.mempool.flatMap(tx => {
    if (tx.type !== 'settle_transition' || tx.data.kind !== 'hanko' || tx.data.postProof.hanko) return [];
    const { proofBodyHash, nonce, proposerIsLeft } = tx.data.postProof;
    return [getAccountDisputeProofTypedData(domain, accountKey, nonce, proposerIsLeft, proofBodyHash, watchSeed)];
  });
};

const accountTypedData = (input: AccountInput) => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  return [
    ...(ack ? accountFrameTypedData(input, ack) : []),
    ...(proposal ? accountFrameTypedData(input, {
      ...proposal, height: proposal.frame.height, frameHash: proposal.frame.stateHash,
    }) : []),
  ];
};

export const buildHostedFrameManifest = (
  replica: EntityReplica,
  targetEntityId: string | undefined,
  prepared: Extract<Awaited<ReturnType<typeof prepareEntityTransactionForSigning>>, { kind: 'prepared' }>,
) => {
  const { frame, state, outputs } = prepared;
  const entityId = replica.entityId;
  const inputs = outputs.flatMap(output =>
    (output.entityTxs ?? []).flatMap(tx => tx.type === 'accountInput' ? [tx.data] : []),
  );
  if (inputs.some(input => input.fromEntityId !== entityId || input.toEntityId !== targetEntityId)) {
    throw new HostedWalletRequestError(409, 'HOSTED_FRAME_ACCOUNT_CONTEXT_MISMATCH');
  }
  const batch = state.jBatchState?.sentBatch;
  const jurisdiction = state.config.jurisdiction;
  const batchProof = frame.hashesToSign.some(entry => entry.type === 'jBatch') && batch &&
    jurisdiction?.chainId && jurisdiction.depositoryAddress ? [getDepositoryBatchTypedData(
      { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress }, batch.encodedBatch, batch.entityNonce,
    )] : [];
  const payloads = [
    getEntityFrameCertificateTypedData(entityId, frame.height, frame.hash),
    ...inputs.flatMap(accountTypedData),
    ...settlementProofs(targetEntityId ? state.accounts.get(targetEntityId) : undefined),
    ...(frame.hashesToSign.some(entry => entry.type === 'profile') ? [getEntityProfileCertificateTypedData(state)] : []),
    ...batchProof,
  ];
  const byHash = new Map(payloads.map(({ domain, types, message }) => [
    TypedDataEncoder.hash(domain, types, message), TypedDataEncoder.getPayload(domain, types, message),
  ]));
  const manifest = frame.hashesToSign.map(entry => ({
    ...entry, typedData: byHash.get(entry.hash) ?? null,
  }));
  const status = manifest.some(entry => entry.typedData === null)
    ? 'frameSigningUnavailable'
    : 'awaitingFrameSignatures';
  return { status, frame, manifest, ...(batchProof.length && batch ? { encodedBatch: batch.encodedBatch } : {}) };
};
