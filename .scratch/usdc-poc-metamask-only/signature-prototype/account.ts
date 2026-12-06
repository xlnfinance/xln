import { strict as assert } from 'node:assert';
import { TypedDataEncoder, Wallet, type HDNodeWallet } from 'ethers';
import { makeAccount } from '../../../core/__tests__/helpers/cross-j';
import { applyAccountInput } from '../../../core/account/consensus';
import { proposeAccountFrame } from '../../../core/account/consensus/proposal/propose';
import { isProposedAccountFrame, proposeAccountFrameMessage } from '../../../core/account/consensus/result';
import { createAccountConsensusContext } from '../../../core/entity/account/account-consensus-context';
import type { JAdapter } from '../../../core/jurisdiction/adapter';
import { safeStringify } from '../../../core/protocol/serialization';
import { createEmptyEnv } from '../../../core/runtime';
import type { AccountDisputeHanko, AccountInput, AccountReplica } from '../../../core/types/account';
import { checkTypedBindings, domainFor, entityOf, makeVector, wrapHanko } from './vectors';

type Context = ReturnType<typeof createAccountConsensusContext>;
type AccountVector = {
  vector: ReturnType<typeof makeVector>;
  context: Context;
  destination: AccountReplica;
  frameHash: string;
  signerEntity: `0x${string}`;
  weight: bigint;
  input: (frameSignature: string) => AccountInput;
  expectedRejection: string;
};

function rawDisputeWitness(draft: AccountDisputeHanko, signer: HDNodeWallet, weight: bigint): AccountDisputeHanko {
  return { ...draft, hanko: wrapHanko(entityOf(signer.address, weight), signer.signingKey.sign(draft.hash).serialized, weight) };
}

async function draftProposal(context: Context, from: AccountReplica) {
  from.mempool = [{ type: 'add_delta', data: { tokenId: 2 } }];
  const result = await proposeAccountFrame(context, from, context.runtimeTimestamp);
  assert(isProposedAccountFrame(result), proposeAccountFrameMessage(result));
  assert(result.accountInput.kind === 'ack_frame');
  return result.accountInput;
}

function accountSignatureVector(
  id: 'proposal' | 'ack', domain: ReturnType<typeof domainFor>,
  entity: string, counterparty: string, frameHash: string, height: number,
) {
  return makeVector(id, id === 'proposal' ? 'Sign AccountFrame proposal' : 'Sign AccountFrame ACK',
    id === 'proposal' ? 'AccountFrameProposal' : 'AccountFrameAck', domain,
    [{ name: 'entity', type: 'bytes32' }, { name: 'counterparty', type: 'bytes32' },
      { name: 'frameHash', type: 'bytes32' }, { name: 'height', type: 'uint256' }],
    { entity, counterparty, frameHash, height });
}

async function setupProposal(context: Context, domain: ReturnType<typeof domainFor>, fixture: HDNodeWallet, peer: HDNodeWallet): Promise<AccountVector> {
  const signerEntity = entityOf(fixture.address);
  const peerEntity = entityOf(peer.address);
  const jurisdiction = { chainId: domain.chainId, depositoryAddress: domain.verifyingContract };
  const authored = await draftProposal(context, makeAccount(signerEntity, peerEntity, jurisdiction));
  const { frame, disputeHanko } = authored.proposal;
  assert(disputeHanko);
  const dispute = rawDisputeWitness(disputeHanko, fixture, 1n);
  return { vector: accountSignatureVector('proposal', domain, signerEntity, peerEntity, frame.stateHash, frame.height),
    context, destination: makeAccount(peerEntity, signerEntity, jurisdiction), frameHash: frame.stateHash, signerEntity, weight: 1n,
    input: signature => ({ ...authored, proposal: { frame, disputeHanko: dispute, frameHanko: wrapHanko(signerEntity, signature) } }),
    expectedRejection: 'ACCOUNT_INPUT_FRAME_HANKO_INVALID' };
}

async function setupAck(context: Context, domain: ReturnType<typeof domainFor>, fixture: HDNodeWallet, peer: HDNodeWallet): Promise<AccountVector> {
  const signerEntity = entityOf(fixture.address, 2n);
  const peerEntity = entityOf(peer.address);
  const jurisdiction = { chainId: domain.chainId, depositoryAddress: domain.verifyingContract };
  const destination = makeAccount(peerEntity, signerEntity, jurisdiction);
  const authored = await draftProposal(context, destination);
  const { frame, disputeHanko } = authored.proposal;
  assert(disputeHanko);
  authored.proposal.frameHanko = wrapHanko(peerEntity, peer.signingKey.sign(frame.stateHash).serialized);
  authored.proposal.disputeHanko = rawDisputeWitness(disputeHanko, peer, 1n);
  const accepted = await applyAccountInput(context, makeAccount(signerEntity, peerEntity, jurisdiction), authored);
  assert(accepted.ok && accepted.response?.kind === 'ack', safeStringify(accepted));
  const response = accepted.response;
  assert.equal(response.ack.frameHash, frame.stateHash);
  assert(response.ack.disputeHanko);
  const dispute = rawDisputeWitness(response.ack.disputeHanko, fixture, 2n);
  return { vector: accountSignatureVector('ack', domain, signerEntity, peerEntity, frame.stateHash, frame.height),
    context, destination, frameHash: frame.stateHash, signerEntity, weight: 2n,
    input: signature => ({ ...response, ack: { ...response.ack, disputeHanko: dispute, frameHanko: wrapHanko(signerEntity, signature, 2n) } }),
    expectedRejection: 'ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID' };
}

export async function accountCases(adapter: JAdapter, chainId: number, rpc: string, fixture: HDNodeWallet) {
  const env = createEmptyEnv(null);
  env.state.timestamp = 1000;
  env.quietRuntimeLogs = true;
  env.state.jReplicas.set('Anvil', { name: 'Anvil', chainId, rpcs: [rpc], contracts: adapter.addresses,
    blockNumber: 0n, stateRoot: null, mempool: [], blockDelayMs: 1000, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 } });
  const context = createAccountConsensusContext(env);
  const domain = domainFor(chainId, adapter.addresses.depository);
  const peer = Wallet.createRandom();
  const proposal = await setupProposal(context, domain, fixture, peer);
  const ack = await setupAck(context, domain, fixture, peer);
  assert.notEqual(proposal.signerEntity, ack.signerEntity);
  return [proposal, ack];
}

export async function checkAccountVector(current: AccountVector, signature: string, fixture: HDNodeWallet) {
  const { vector, context, destination, frameHash, signerEntity, weight, input, expectedRejection } = current;
  const hanko = wrapHanko(signerEntity, signature, weight);
  assert.notEqual(vector.digest, frameHash);
  const rejectedTypedMutations = await checkTypedBindings(vector, signerEntity, hanko, { frameHash: `0x${'ff'.repeat(32)}` });
  const otherWalletEntity = entityOf(fixture.address, weight === 1n ? 2n : 1n);
  assert.equal((await context.verifyHanko(hanko, vector.digest, otherWalletEntity)).valid, false);
  const otherPurpose = vector.id === 'proposal' ? 'AccountFrameAck' : 'AccountFrameProposal';
  const otherPurposeDigest = TypedDataEncoder.hash(vector.domain, { [otherPurpose]: Object.values(vector.types)[0]! }, vector.message);
  assert.equal((await context.verifyHanko(hanko, otherPurposeDigest, signerEntity)).valid, false);
  const rejected = await applyAccountInput(context, destination, input(signature));
  assert(!rejected.ok && rejected.disposition === 'rejected' && rejected.rejection.kind === 'input', safeStringify(rejected));
  assert.equal(rejected.rejection.code, expectedRejection, rejected.rejection.message);
  assert.equal(destination.currentHeight, 0);
  const control = await applyAccountInput(context, destination, input(fixture.signingKey.sign(frameHash).serialized));
  assert(control.ok, safeStringify(control));
  assert.equal(destination.currentHeight, 1);
  return { id: vector.id, entity: signerEntity, weight: weight.toString(), walletTypedDigest: vector.digest,
    canonicalFrameDigest: frameHash, typedHankoVerifiedInTs: true, canonicalAccountRejection: expectedRejection,
    rejectedTypedMutations: [...rejectedTypedMutations, 'other board for same wallet', 'purpose'], nativeControlCommittedHeight: 1 };
}
