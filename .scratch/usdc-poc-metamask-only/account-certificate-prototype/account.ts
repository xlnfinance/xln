// Exercise the production Account signing manifests and admission with wallet signatures.
import { strict as assert } from 'node:assert';
import { TypedDataEncoder, Wallet, type HDNodeWallet } from 'ethers';
import { makeAccount } from '../../../core/__tests__/helpers/cross-j';
import { applyAccountInput } from '../../../core/account/consensus';
import { hashAccountFrameCertificate } from '../../../core/account/consensus/frame/certificate';
import { computeFrameHash } from '../../../core/account/consensus/frame/hash';
import { proposeAccountFrame } from '../../../core/account/consensus/proposal/propose';
import { accountInputPeerRejectionCode, isProposedAccountFrame, proposeAccountFrameMessage } from '../../../core/account/consensus/result';
import { createAccountConsensusContext } from '../../../core/entity/account/account-consensus-context';
import { attachHankoWitnessesToState, type HankoWitnessEntry } from '../../../core/entity/consensus/input/hanko-witness';
import { computeEntityAccountValueHash } from '../../../core/entity/consensus/state-root';
import { EntityAccountCandidateMap, PersistentEntityAccountMap } from '../../../core/entity/state/persistent-account-map';
import type { JAdapter } from '../../../core/jurisdiction/adapter';
import { safeStringify } from '../../../core/protocol/serialization';
import { createEmptyEnv } from '../../../core/runtime';
import { hydrateAccountDocFromStorage } from '../../../core/storage/read/hydration';
import { projectAccountDoc } from '../../../core/storage/read/projections';
import type { AccountDisputeHanko, AccountFrame, AccountInput, AccountReplica } from '../../../core/types/account';
import { entityOf, makeVector, wrapHanko } from '../signature-prototype/vectors';

const primaryType = 'AccountFrameCertificate';
const fields = [
  { name: 'entityId', type: 'bytes32' }, { name: 'counterpartyEntityId', type: 'bytes32' },
  { name: 'height', type: 'uint256' }, { name: 'frameHash', type: 'bytes32' },
];
type Context = ReturnType<typeof createAccountConsensusContext>;

function certificateDomain(domain: AccountReplica['state']['domain']) {
  return { name: 'XLN', version: '1', chainId: domain.chainId, verifyingContract: domain.depositoryAddress };
}

function certificateMessage(account: AccountReplica, frame: AccountFrame, entityId: string) {
  const { leftEntity, rightEntity } = account.state;
  const target = entityId.toLowerCase();
  assert(target === leftEntity.toLowerCase() || target === rightEntity.toLowerCase());
  const counterpartyEntityId = target === leftEntity.toLowerCase() ? rightEntity : leftEntity;
  return { entityId: target, counterpartyEntityId, height: frame.height, frameHash: frame.stateHash };
}

function signFixtureDispute(draft: AccountDisputeHanko, wallet: HDNodeWallet, weight: bigint) {
  return { ...draft, hanko: wrapHanko(entityOf(wallet.address, weight), wallet.signingKey.sign(draft.hash).serialized, weight) };
}

export async function prepareExchange(adapter: JAdapter, rpc: string, wallet: HDNodeWallet) {
  const env = createEmptyEnv(null);
  env.state.timestamp = 1000;
  env.quietRuntimeLogs = true;
  const domain = { chainId: adapter.chainId, depositoryAddress: adapter.addresses.depository };
  env.state.jReplicas.set('Anvil', { name: 'Anvil', chainId: domain.chainId, rpcs: [rpc], contracts: adapter.addresses,
    blockNumber: 0n, stateRoot: null, mempool: [], blockDelayMs: 1000, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 } });
  const sender = entityOf(wallet.address);
  const receiver = entityOf(wallet.address, 2n);
  assert.notEqual(sender, receiver);
  const author = makeAccount(sender, receiver, domain);
  author.mempool = [{ type: 'add_delta', data: { tokenId: 2 } }];
  const context = createAccountConsensusContext(env);
  const drafted = await proposeAccountFrame(context, author, context.runtimeTimestamp);
  assert(isProposedAccountFrame(drafted), proposeAccountFrameMessage(drafted));
  assert(drafted.accountInput.kind === 'ack_frame');
  const { frame, disputeHanko } = drafted.accountInput.proposal;
  assert(disputeHanko);
  const vectors = [
    makeVector('proposal', 'Sign Account proposal certificate', primaryType, certificateDomain(domain), fields, certificateMessage(author, frame, sender)),
    makeVector('ack', 'Sign Account ACK certificate', primaryType, certificateDomain(domain), fields, certificateMessage(author, frame, receiver)),
  ] as const;
  assert.deepEqual(drafted.hashesToSign?.filter(entry => entry.type === 'accountFrame').map(entry => entry.hash),
    [vectors[0].digest], 'Proposal signing manifest must use the MetaMask digest');
  return { author, newReceiver: () => makeAccount(receiver, sender, domain), context, sender, receiver, frame, vectors,
    proposal: { ...drafted.accountInput, proposal: { frame, disputeHanko: signFixtureDispute(disputeHanko, wallet, 1n) } } };
}

type Exchange = Awaited<ReturnType<typeof prepareExchange>>;
type Proposal = Extract<AccountInput, { kind: 'ack_frame' }>;

async function assertRejectedProposal(exchange: Exchange, input: Proposal, reason: string) {
  const account = exchange.newReceiver();
  const previous = computeEntityAccountValueHash(account);
  const rejected = await applyAccountInput(exchange.context, account, input);
  assert.equal(accountInputPeerRejectionCode(rejected), 'ACCOUNT_INPUT_FRAME_HANKO_INVALID', reason);
  assert.equal(account.currentHeight, 0, reason);
  assert.equal(computeEntityAccountValueHash(account), previous, reason);
}

async function verifyInvalidProposals(exchange: Exchange, proposal: Proposal, signature: string, wallet: HDNodeWallet) {
  const { context, sender, receiver } = exchange;
  const original = proposal.proposal;
  const rawHanko = wrapHanko(sender, wallet.signingKey.sign(original.frame.stateHash).serialized);
  assert((await context.verifyHanko(rawHanko, original.frame.stateHash, sender)).valid);

  const changedFrame = { ...original.frame, timestamp: original.frame.timestamp - 1 };
  changedFrame.stateHash = computeFrameHash(changedFrame);
  const substitutions = {
    rawDigest: { ...original, frameHanko: rawHanko },
    swappedEntity: { ...original, frameHanko: wrapHanko(receiver, signature, 2n) },
    changedFrame: { ...original, frame: changedFrame },
  };
  for (const [reason, attempted] of Object.entries(substitutions)) {
    await assertRejectedProposal(exchange, { ...proposal, proposal: attempted }, reason);
  }
  return Object.keys(substitutions);
}

async function verifyTypedBindingRejections(exchange: Exchange, proposal: Proposal, wallet: HDNodeWallet) {
  const [{ domain, types, message }] = exchange.vectors;
  const { sender, receiver } = exchange;
  const mutations = {
    chain: TypedDataEncoder.hash({ ...domain, chainId: domain.chainId + 1 }, types, message),
    depository: TypedDataEncoder.hash({ ...domain, verifyingContract: `0x${'af'.repeat(20)}` }, types, message),
    entity: TypedDataEncoder.hash(domain, types, { ...message, entityId: receiver }),
    counterparty: TypedDataEncoder.hash(domain, types, { ...message, counterpartyEntityId: `0x${'0b'.repeat(32)}` }),
    height: TypedDataEncoder.hash(domain, types, { ...message, height: proposal.proposal.frame.height + 1 }),
  };
  for (const [reason, digest] of Object.entries(mutations)) {
    const frameHanko = wrapHanko(sender, wallet.signingKey.sign(digest).serialized);
    await assertRejectedProposal(exchange, { ...proposal, proposal: { ...proposal.proposal, frameHanko } }, reason);
  }
  const wrongSigner = Wallet.createRandom();
  const frameHanko = wrapHanko(sender, wrongSigner.signingKey.sign(exchange.vectors[0].digest).serialized);
  await assertRejectedProposal(exchange, { ...proposal, proposal: { ...proposal.proposal, frameHanko } }, 'signer');
  return [...Object.keys(mutations), 'signer'];
}

async function recoverAck(context: Context, destination: AccountReplica, proposal: AccountInput, ack: Extract<AccountInput, { kind: 'ack' }>) {
  const { fromEntityId, toEntityId } = ack;
  const { height, frameHash, frameHanko, disputeHanko } = ack.ack;
  assert(frameHanko && disputeHanko?.hanko);
  const digest = hashAccountFrameCertificate(ack.domain, fromEntityId, toEntityId, height, frameHash);
  const accounts = new EntityAccountCandidateMap(PersistentEntityAccountMap.empty(fromEntityId, computeEntityAccountValueHash));
  accounts.set(toEntityId, destination);
  const witnesses = new Map<string, HankoWitnessEntry>([
    [digest, { type: 'accountFrame', hanko: frameHanko, entityHeight: 1, createdAt: context.runtimeTimestamp }],
    [disputeHanko.hash, { type: 'dispute', hanko: disputeHanko.hanko, entityHeight: 1, createdAt: context.runtimeTimestamp }],
  ]);
  attachHankoWitnessesToState({ entityId: fromEntityId, accounts }, witnesses, 1, [toEntityId]);
  const certified = accounts.get(toEntityId)!;
  assert.equal(certified.currentFrameHanko, frameHanko);
  const restored = hydrateAccountDocFromStorage(projectAccountDoc(certified));
  delete restored.lastOutboundAckFrame;
  const retry = await applyAccountInput(context, restored, proposal);
  assert(retry.ok && retry.response?.kind === 'ack' && !retry.hashesToSign?.length, safeStringify(retry));
  assert.deepEqual(retry.response.ack, ack.ack);
  assert.equal(restored.currentHeight, 1);
}

async function verifyRefresh(context: Context, author: AccountReplica, ackInput: Extract<AccountInput, { kind: 'ack' }>) {
  const { ack, ...envelope } = ackInput;
  assert(ack.frameHanko);
  const refresh: Extract<AccountInput, { kind: 'board_hanko_refresh' }> = { ...envelope, kind: 'board_hanko_refresh', boardHankoRefresh: {
    height: ack.height, frameHash: ack.frameHash, frameHanko: ack.frameHanko, boardEpoch: 1,
  } };
  // Supply the certified epoch at the existing boundary, as in the Account refresh vectors.
  const securityContext = { entityTimestamp: context.runtimeTimestamp, finalizedJHeight: 0,
    owningEntityIsHub: false, verifyHanko: context.verifyHanko,
    counterpartyCertifiedBoard: { boardHash: refresh.fromEntityId, boardEpoch: 1 } };
  const staleEpoch: AccountInput = { ...refresh, boardHankoRefresh: { ...refresh.boardHankoRefresh, boardEpoch: 2 } };
  const rejected = await applyAccountInput(context, author, staleEpoch, securityContext);
  assert.equal(accountInputPeerRejectionCode(rejected), 'ACCOUNT_INPUT_BOARD_HANKO_REFRESH_INVALID');
  const applied = await applyAccountInput(context, author, refresh, securityContext);
  assert(applied.ok, safeStringify(applied));
  assert.equal(author.counterpartyBoardHankoRefresh?.boardEpoch, 1);
  assert.equal(author.counterpartyFrameHanko, ack.frameHanko);
  assert.equal(author.currentFrame.stateHash, ack.frameHash);
  assert.equal(author.currentHeight, ack.height);
}

export async function finishExchange(exchange: Awaited<ReturnType<typeof prepareExchange>>, signatures: [string, string], wallet: HDNodeWallet) {
  const { author, context, sender, receiver, frame, vectors } = exchange;
  const proposalProof = wrapHanko(sender, signatures[0]);
  const ackProof = wrapHanko(receiver, signatures[1], 2n);
  const proposal = { ...exchange.proposal, proposal: { ...exchange.proposal.proposal, frameHanko: proposalProof } };
  const rejections = await verifyInvalidProposals(exchange, proposal, signatures[0], wallet);
  const rejectedBindings = await verifyTypedBindingRejections(exchange, proposal, wallet);
  const destination = exchange.newReceiver();
  const received = await applyAccountInput(context, destination, proposal);
  assert(received.ok && received.response?.kind === 'ack', safeStringify(received));
  assert.deepEqual(received.hashesToSign?.filter(entry => entry.type === 'accountFrame').map(entry => entry.hash),
    [vectors[1].digest], 'ACK signing manifest must use the MetaMask digest');
  assert(received.response.ack.disputeHanko);
  const dispute = signFixtureDispute(received.response.ack.disputeHanko, wallet, 2n);
  const ack = { ...received.response, ack: { ...received.response.ack, frameHanko: ackProof, disputeHanko: dispute } };
  const attemptedSwap = { ...ack, ack: { ...ack.ack, frameHanko: proposalProof } };
  const pending = computeEntityAccountValueHash(author);
  assert.equal(accountInputPeerRejectionCode(await applyAccountInput(context, author, attemptedSwap)), 'ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID');
  assert.equal(author.currentHeight, 0);
  assert.equal(computeEntityAccountValueHash(author), pending);
  const committed = await applyAccountInput(context, author, ack);
  assert(committed.ok && committed.committedFrames?.length === 1, safeStringify(committed));
  assert.equal(author.currentHeight, 1);
  assert.equal(destination.currentHeight, 1);
  assert.equal(author.currentFrame.stateHash, destination.currentFrame.stateHash);
  assert.equal(author.counterpartyFrameHanko, ackProof);
  assert.equal(destination.counterpartyFrameHanko, proposalProof);
  const duplicate = await applyAccountInput(context, author, ack);
  assert(duplicate.ok && !duplicate.committedFrames?.length && !duplicate.hashesToSign?.length, safeStringify(duplicate));
  await recoverAck(context, destination, proposal, ack);
  await verifyRefresh(context, author, ack);
  return { frameHeight: author.currentHeight, frameHash: frame.stateHash, proposer: sender, acknowledger: receiver,
    walletDigests: vectors.map(vector => vector.digest), proposalAndAckCommitted: true, exactAckRetry: true,
    restoredProposalRetryReusedAck: true, boardHankoRefreshAccepted: true,
    rejections: [...rejections, ...rejectedBindings, 'swappedAck'] };
}
