import { expect, test } from 'bun:test';

import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { beatsDisputeProof, replaceLocalDisputeDraft } from '../../../account/consensus/dispute/hanko';
import type { AccountInput } from '../../../types/account';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { createEmptyEnv } from '../../../runtime';
import { entity, installJurisdictions, makeAccount, makeJurisdiction } from '../../helpers/cross-j';

const ACK_TS = 120_000;
const ACK_HANKO = `0x${'44'.repeat(65)}` as const;

const createAckRankStubContext = (name: string) => {
  const env = createEmptyEnv(name);
  env.quietRuntimeLogs = true;
  installJurisdictions(env, makeJurisdiction('ack-rank', 31_337, 'dd', 'ee'));
  return {
    ...createAccountConsensusContext(env),
    runtimeTimestamp: ACK_TS,
    entityClock: { timestamp: ACK_TS, finalizedJHeight: 0 },
    verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) => ({
      valid: true,
      entityId: expectedEntityId,
    }),
  };
};

const certifyProposal = (
  account: ReturnType<typeof makeAccount>,
  input: NonNullable<ReturnType<typeof makeAccount>['pendingAccountInput']>,
) => {
  const wire = structuredClone(input);
  wire.proposal.frameHanko = ACK_HANKO;
  if (wire.proposal.disputeHanko) wire.proposal.disputeHanko.hanko = ACK_HANKO;
  account.currentFrameHanko = ACK_HANKO;
  if (wire.proposal.disputeHanko) account.currentDisputeProofHanko = ACK_HANKO;
  account.pendingAccountInput = structuredClone(wire);
  return wire;
};

const certifyAck = (
  account: ReturnType<typeof makeAccount>,
  response: Extract<AccountInput, { kind: 'ack' }>,
) => {
  const wire = structuredClone(response);
  wire.ack.frameHanko = ACK_HANKO;
  if (wire.ack.disputeHanko) wire.ack.disputeHanko.hanko = ACK_HANKO;
  account.currentFrameHanko = ACK_HANKO;
  if (wire.ack.disputeHanko) account.currentDisputeProofHanko = ACK_HANKO;
  if (account.lastOutboundAckFrame) account.lastOutboundAckFrame.response = structuredClone(wire);
  return wire;
};

const runCertifiedProposal = async (
  proposerCtx: ReturnType<typeof createAckRankStubContext>,
  proposer: ReturnType<typeof makeAccount>,
  accepterCtx: ReturnType<typeof createAckRankStubContext>,
  accepter: ReturnType<typeof makeAccount>,
  timestamp: number,
) => {
  await proposeAccountFrame(proposerCtx, proposer, timestamp, 0);
  if (!proposer.pendingAccountInput) throw new Error('TEST_PROPOSAL_MISSING');
  const frame = certifyProposal(proposer, proposer.pendingAccountInput);
  const applied = await applyAccountInput(accepterCtx, accepter, frame);
  if (!applied.ok || !applied.response || applied.response.kind !== 'ack') {
    throw new Error('TEST_ACK_MISSING');
  }
  const ack = certifyAck(accepter, applied.response);
  const committed = await applyAccountInput(proposerCtx, proposer, ack);
  // An ACK signs exactly the proof that it accepts, so both sides hold one digest.
  expect(ack.ack.disputeHanko).toEqual(frame.proposal.disputeHanko);
  return { frame, ack, committed };
};

test.each([
  ['local LEFT', 'aa', 'bb'],
  ['local RIGHT', 'bb', 'aa'],
])('S1-5: ACK commit rejects lower/non-superseding or role-mismatched dispute witness (%s)', async (_label, localByte, peerByte) => {
  const local = entity(localByte);
  const peer = entity(peerByte);
  const localAccount = makeAccount(local, peer);
  const peerAccount = makeAccount(peer, local);
  const localCtx = createAckRankStubContext(`ack-rank-local-${localByte}`);
  const peerCtx = createAckRankStubContext(`ack-rank-peer-${peerByte}`);

  const preimage = `0x${'61'.repeat(32)}`;
  const hashlock = hashHtlcSecret(preimage);
  peerAccount.mempool = [{
    type: 'htlc_lock',
    data: { lockId: hashlock, hashlock, timelock: BigInt(ACK_TS + 600_000), revealBeforeHeight: 10_000, amount: 1_000n, tokenId: 1 },
  }];
  const step1 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS);
  expect(step1.committed.ok).toBe(true);

  localAccount.mempool = [{ type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret: preimage } }];
  await proposeAccountFrame(localCtx, localAccount, ACK_TS + 1_000, 0);
  if (!localAccount.pendingAccountInput) throw new Error('TEST_FRAME2_PROPOSAL_MISSING');
  const frame2 = certifyProposal(localAccount, localAccount.pendingAccountInput);
  const frame2Dispute = frame2.proposal.disputeHanko;
  if (!frame2Dispute) throw new Error('TEST_FRAME2_DISPUTE_MISSING');

  const honest = await applyAccountInput(peerCtx, peerAccount, frame2);
  if (!honest.ok || !honest.response || honest.response.kind !== 'ack') {
    throw new Error('TEST_FRAME2_HONEST_ACK_MISSING');
  }
  const lowAck = certifyAck(peerAccount, honest.response);
  const lowNonce = frame2Dispute.proofNonce - 1;
  lowAck.ack.disputeHanko = {
    hanko: ACK_HANKO,
    proofBodyHash: frame2Dispute.proofBodyHash,
    proofNonce: lowNonce,
    proposerIsLeft: false,
    hash: createDisputeProofHashWithNonce(
      localAccount.state,
      frame2Dispute.proofBodyHash,
      localAccount.state.domain,
      lowNonce,
      false,
    ),
  };

  const committed = await applyAccountInput(localCtx, localAccount, lowAck);
  expect(committed.ok).toBe(false);
  expect(localAccount.currentHeight).toBe(1);
});

test.each([
  ['local LEFT', 'aa', 'bb'],
  ['local RIGHT', 'bb', 'aa'],
])('an ACK of a frame with the same proof body signs that frame and not an older proof (%s)', async (_label, localByte, peerByte) => {
  const local = entity(localByte);
  const peer = entity(peerByte);
  const localAccount = makeAccount(local, peer);
  const peerAccount = makeAccount(peer, local);
  const localCtx = createAckRankStubContext(`ack-supersede-local-${localByte}`);
  const peerCtx = createAckRankStubContext(`ack-supersede-peer-${peerByte}`);

  // Frame 1 (local proposes delta): both sides move proofBodyHash -> nonce 1.
  localAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 10_000n } }];
  const f1 = await runCertifiedProposal(localCtx, localAccount, peerCtx, peerAccount, ACK_TS);
  expect(f1.committed.ok).toBe(true);

  // Frame 2 (peer proposes zero-proofBody tx): proofBodyHash unchanged, proposer side flips.
  peerAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  const f2 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS + 1_000);
  expect(f2.committed.ok).toBe(true);

  // Frame 3 (local proposes same-proofBody tx): the peer must not repeat its proof of frame 2.
  localAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 30_000n } }];
  const f3 = await runCertifiedProposal(localCtx, localAccount, peerCtx, peerAccount, ACK_TS + 2_000);
  expect(f3.committed.ok).toBe(true);
  expect(f3.ack.ack.disputeHanko?.proofNonce).toBeGreaterThan(f2.ack.ack.disputeHanko?.proofNonce ?? 0);
  expect(localAccount.currentHeight).toBe(3);
  expect(peerAccount.currentHeight).toBe(3);
});

test.each([
  ['local LEFT', 'aa', 'bb'],
  ['local RIGHT', 'bb', 'aa'],
])('a proposal with the same proof body goes above every known proof (%s)', async (_label, localByte, peerByte) => {
  const local = entity(localByte);
  const peer = entity(peerByte);
  const localAccount = makeAccount(local, peer);
  const peerAccount = makeAccount(peer, local);
  const localCtx = createAckRankStubContext(`proposal-supersede-local-${localByte}`);
  const peerCtx = createAckRankStubContext(`proposal-supersede-peer-${peerByte}`);

  // Frame 1 (local proposes delta): both sides establish proofBodyHash at nonce 1.
  localAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 10_000n } }];
  const f1 = await runCertifiedProposal(localCtx, localAccount, peerCtx, peerAccount, ACK_TS);
  expect(f1.committed.ok).toBe(true);

  // Frame 2 (peer proposes same-proofBody tx): both sides now hold this one proof.
  peerAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  const f2 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS + 1_000);
  expect(f2.committed.ok).toBe(true);
  const localAckNonce = f2.ack.ack.disputeHanko?.proofNonce ?? 0;
  expect(peerAccount.counterpartyDisputeProofNonce).toBe(localAckNonce);

  // Frame 3 (peer proposes the same proof body again): its proof must not repeat frame 2.
  peerAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 30_000n } }];
  const f3 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS + 2_000);
  expect(f3.committed.ok).toBe(true);
  expect(f3.frame.proposal.disputeHanko?.proofNonce).toBeGreaterThan(localAckNonce);
  expect(localAccount.currentHeight).toBe(3);
  expect(peerAccount.currentHeight).toBe(3);
});

const openPair = async (name: string, localByte = 'aa', peerByte = 'bb') => {
  const [local, peer] = [entity(localByte), entity(peerByte)];
  const pair = {
    left: makeAccount(local, peer), right: makeAccount(peer, local),
    leftCtx: createAckRankStubContext(`${name}-left`), rightCtx: createAckRankStubContext(`${name}-right`),
  };
  pair.left.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 10_000n } }];
  const first = await runCertifiedProposal(pair.leftCtx, pair.left, pair.rightCtx, pair.right, ACK_TS);
  expect(first.committed.ok).toBe(true);
  return pair;
};

const lock = (byte: string) => {
  const hashlock = hashHtlcSecret(`0x${byte.repeat(32)}`);
  return {
    type: 'htlc_lock' as const,
    data: { lockId: hashlock, hashlock, timelock: BigInt(ACK_TS + 600_000), revealBeforeHeight: 10_000, amount: 1_000n, tokenId: 1 },
  };
};

const signProposal = async (
  ctx: ReturnType<typeof createAckRankStubContext>, account: ReturnType<typeof makeAccount>, timestamp: number,
) => {
  await proposeAccountFrame(ctx, account, timestamp, 0);
  if (!account.pendingAccountInput) throw new Error('TEST_PROPOSAL_MISSING');
  return certifyProposal(account, account.pendingAccountInput);
};

test('RIGHT signs the frame of LEFT at the nonce that its own losing frame already used', async () => {
  const { left, right, leftCtx, rightCtx } = await openPair('ack-collision');
  left.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  right.mempool = [lock('62')];
  const losing = await signProposal(rightCtx, right, ACK_TS + 1_000);
  const winning = await signProposal(leftCtx, left, ACK_TS + 1_000);
  const [lost, won] = [losing.proposal.disputeHanko!, winning.proposal.disputeHanko!];
  expect(lost.proofNonce).toBe(won.proofNonce);
  expect(lost.proofBodyHash).not.toBe(won.proofBodyHash);

  const applied = await applyAccountInput(rightCtx, right, winning);
  if (!applied.ok || applied.response?.kind !== 'ack') throw new Error('TEST_ACK_MISSING');
  const ack = certifyAck(right, applied.response);
  expect(ack.ack.disputeHanko).toEqual(won);
  // LEFT still holds the frame that RIGHT gave up, but RIGHT now holds a proof that beats it on chain.
  expect(right.counterpartyDisputeHash).toBe(won.hash);
  expect(beatsDisputeProof({ ...won, nonce: won.proofNonce }, { ...lost, nonce: lost.proofNonce })).toBe(true);
  expect((await applyAccountInput(leftCtx, left, ack)).ok).toBe(true);
  expect(left.currentHeight).toBe(2);

  // The rolled-back frame goes out again above both, never at the used nonce.
  const again = await runCertifiedProposal(rightCtx, right, leftCtx, left, ACK_TS + 2_000);
  expect(again.committed.ok).toBe(true);
  expect(again.frame.proposal.disputeHanko!.proofNonce).toBe(won.proofNonce + 1);
});

test('a frame below our own unanswered proof is not acknowledged', async () => {
  const { left, right, leftCtx, rightCtx } = await openPair('ack-below-pending');
  right.proofHeader.nextProofNonce += 1;
  left.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  right.mempool = [lock('62')];
  const own = await signProposal(rightCtx, right, ACK_TS + 1_000);
  const lower = await signProposal(leftCtx, left, ACK_TS + 1_000);
  expect(lower.proposal.disputeHanko!.proofNonce).toBe(own.proposal.disputeHanko!.proofNonce - 1);
  expect((await applyAccountInput(rightCtx, right, lower)).ok).toBe(false);
  expect(right.currentDisputeHash).toBe(own.proposal.disputeHanko!.hash);
  expect(right.currentHeight).toBe(1);
});

test('an ACK at the nonce of the frame must sign the same body', async () => {
  const { left, right, leftCtx, rightCtx } = await openPair('ack-same-nonce');
  const before = right.currentDisputeProofBodyHash!;
  left.mempool = [lock('63')];
  const frame = await signProposal(leftCtx, left, ACK_TS + 1_000);
  const applied = await applyAccountInput(rightCtx, right, frame);
  if (!applied.ok || applied.response?.kind !== 'ack') throw new Error('TEST_ACK_MISSING');
  const ack = certifyAck(right, applied.response);
  const other = structuredClone(ack);
  other.ack.disputeHanko = {
    ...other.ack.disputeHanko!,
    proofBodyHash: before,
    hash: createDisputeProofHashWithNonce(left.state, before, left.state.domain, frame.proposal.disputeHanko!.proofNonce, true),
  };
  expect((await applyAccountInput(leftCtx, left, other)).ok).toBe(false);
  expect(left.currentHeight).toBe(1);
  expect((await applyAccountInput(leftCtx, left, ack)).ok).toBe(true);
});

test('a stronger proof of the same state that we already signed is sent again', async () => {
  const { left, right, leftCtx, rightCtx } = await openPair('ack-after-refusal');
  left.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  const frame = await signProposal(leftCtx, left, ACK_TS + 1_000);
  const { proofBodyHash, proofNonce } = frame.proposal.disputeHanko!;
  // RIGHT refused an earlier copy: it signed the committed state, which has the same body, once more.
  const hash = createDisputeProofHashWithNonce(right.state, proofBodyHash, right.state.domain, proofNonce + 1, true);
  replaceLocalDisputeDraft(right, { hash, proofNonce: proofNonce + 1, proofBodyHash, proposerIsLeft: true });
  right.currentDisputeProofHanko = ACK_HANKO;
  const applied = await applyAccountInput(rightCtx, right, frame);
  if (!applied.ok || applied.response?.kind !== 'ack') throw new Error('TEST_ACK_MISSING');
  const ack = certifyAck(right, applied.response);
  expect(ack.ack.disputeHanko?.proofNonce).toBe(proofNonce + 1);
  expect((await applyAccountInput(leftCtx, left, ack)).ok).toBe(true);
  expect(left.counterpartyDisputeProofNonce).toBe(proofNonce + 1);
});

test('an ACK is the same after a lost answer and after a restore from an older copy', async () => {
  const { left, right, leftCtx, rightCtx } = await openPair('ack-lost');
  left.mempool = [lock('64')];
  // The same steps give the same Account: the copy that a restore brings back.
  const restored = (await openPair('ack-lost')).right;
  const frame = await signProposal(leftCtx, left, ACK_TS + 1_000);
  const first = await applyAccountInput(rightCtx, right, structuredClone(frame));
  if (!first.ok || first.response?.kind !== 'ack') throw new Error('TEST_ACK_MISSING');
  const lost = certifyAck(right, first.response);
  delete right.lastOutboundAckFrame;
  const rebuilt = await applyAccountInput(rightCtx, right, structuredClone(frame));
  if (!rebuilt.ok || rebuilt.response?.kind !== 'ack') throw new Error('TEST_REBUILT_ACK_MISSING');
  expect(rebuilt.response).toEqual(lost);

  const again = await applyAccountInput(rightCtx, restored, structuredClone(frame));
  if (!again.ok || again.response?.kind !== 'ack') throw new Error('TEST_RESTORED_ACK_MISSING');
  expect(certifyAck(restored, again.response)).toEqual(lost);
  expect((await applyAccountInput(leftCtx, left, lost)).ok).toBe(true);
});

// INVARIANT: we never sign two bodies at one rank (nonce, proposer side). The chain has no order between them, so the
// peer would choose. This peer signs its next frame at a rank that already carries our Hanko.
const used = ['our ACK', 'our refusal'] as const;
const chain = ['as before', 'risen below that rank', 'risen to that rank'] as const;
test.each(['LEFT', 'RIGHT'].flatMap(side => used.flatMap(by => chain.map(nonce => [side, by, nonce] as const))))(
  'a %s peer cannot get another body signed at the rank of %s, chain nonce %s', async (side, by, chainNonce) => {
    const peerIsLeft = side === 'LEFT';
    const { left, right, leftCtx, rightCtx } = await openPair(`ack-reuse-${side}`);
    const [peer, own, peerCtx, ownCtx] = peerIsLeft ? [left, right, leftCtx, rightCtx] : [right, left, rightCtx, leftCtx];
    peer.mempool = [lock('65')];
    const signed = (await runCertifiedProposal(peerCtx, peer, ownCtx, own, ACK_TS + 1_000)).ack.ack.disputeHanko!;
    let rank = signed.proofNonce;
    if (by === 'our refusal') {
      rank += 1;
      replaceLocalDisputeDraft(own, {
        proofNonce: rank, proofBodyHash: signed.proofBodyHash, proposerIsLeft: peerIsLeft,
        hash: createDisputeProofHashWithNonce(own.state, signed.proofBodyHash, own.state.domain, rank, peerIsLeft),
      });
      own.currentDisputeProofHanko = ACK_HANKO;
      own.proofHeader.nextProofNonce = rank + 1;
    }
    if (chainNonce !== 'as before') {
      for (const account of [peer, own]) account.state.jNonce = chainNonce === 'risen to that rank' ? rank : rank - 1;
    }
    peer.mempool = [lock('66')];
    const honest = await signProposal(peerCtx, peer, ACK_TS + 2_000);
    const { proofBodyHash } = honest.proposal.disputeHanko!;
    expect(proofBodyHash).not.toBe(signed.proofBodyHash);
    const reused = structuredClone(honest);
    reused.proposal.disputeHanko = {
      ...reused.proposal.disputeHanko!, proofNonce: rank,
      hash: createDisputeProofHashWithNonce(peer.state, proofBodyHash, peer.state.domain, rank, peerIsLeft),
    };
    const answer = await applyAccountInput(ownCtx, own, reused);
    expect(answer.ok && answer.response?.kind).not.toBe('ack');
    expect(own.currentHeight).toBe(2);
    expect(own.currentDisputeProofBodyHash).toBe(signed.proofBodyHash);
    expect(own.counterpartyDisputeProofBodyHash).toBe(signed.proofBodyHash);
    // Only the rank was wrong: the same frame above it commits.
    if (answer.ok) return;
    const free = structuredClone(honest);
    free.proposal.disputeHanko = {
      ...free.proposal.disputeHanko!, proofNonce: rank + 1,
      hash: createDisputeProofHashWithNonce(peer.state, proofBodyHash, peer.state.domain, rank + 1, peerIsLeft),
    };
    const accepted = await applyAccountInput(ownCtx, own, free);
    expect(accepted.ok && accepted.response?.kind).toBe('ack');
    expect(own.currentDisputeHash).toBe(free.proposal.disputeHanko.hash);
  },
);
