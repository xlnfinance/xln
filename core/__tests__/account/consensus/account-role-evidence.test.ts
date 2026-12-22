import { expect, test } from 'bun:test';

import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import type { AccountInput } from '../../../account/types';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { createEmptyEnv } from '../../../runtime';
import { entity, installJurisdictions, makeAccount, makeJurisdiction } from '../../helpers/cross-j';
import {
  canonicalAccountRoleEvidence,
  defaultAccountDisputeConfigForRoleEvidence,
} from '../../../account/config/dispute-config';

const USER = `0x${'11'.repeat(32)}`;
const HUB = `0x${'22'.repeat(32)}`;

test('account clocks bind one explicit role authority per party', () => {
  expect(defaultAccountDisputeConfigForRoleEvidence(
    { entityId: USER, isHub: false, source: 'committed-profile' },
    { entityId: HUB, isHub: true, source: 'verified-gossip-profile' },
    new Map([[USER, false]]),
  )).toEqual({ leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 });
});

test('the two account parties must differ after normalization', () => {
  const party = { entityId: HUB, isHub: true, source: 'operator-config' } as const;
  expect(() => defaultAccountDisputeConfigForRoleEvidence(
    party, { ...party, entityId: ` ${HUB.toUpperCase()} ` },
  )).toThrow('ACCOUNT_DISPUTE_PARTIES_INVALID');
});

test('available committed role vetoes conflicting gossip authority', () => {
  expect(() => canonicalAccountRoleEvidence(
    { entityId: HUB, isHub: true, source: 'verified-gossip-profile' },
    HUB,
    false,
  )).toThrow(`ACCOUNT_ROLE_EVIDENCE_COMMITTED_CONFLICT:${HUB}`);
});

test('committed authority cannot be asserted without committed state', () => {
  expect(() => canonicalAccountRoleEvidence(
    { entityId: USER, isHub: false, source: 'committed-profile' },
    USER,
  )).toThrow(`ACCOUNT_ROLE_EVIDENCE_COMMITTED_MISSING:${USER}`);
});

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
  const lowNonce = Number(localAccount.counterpartyDisputeProofNonce ?? 0) + 1;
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
])('ACK mints fresh superseding nonce when peer proof nonce exceeds reused local proof nonce (%s)', async (_label, localByte, peerByte) => {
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

  // Frame 2 (peer proposes zero-proofBody tx): proofBodyHash unchanged, proposer side flips,
  // so local mints nonce 2 while peer's currentDisputeProofNonce remains 1.
  peerAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  const f2 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS + 1_000);
  expect(f2.committed.ok).toBe(true);
  expect(peerAccount.counterpartyDisputeProofNonce).toBeGreaterThan(
    peerAccount.currentDisputeProofNonce ?? 0,
  );

  // Frame 3 (local proposes same-proofBody tx): peer must NOT reuse nonce 1 (<= local nonce 2).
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
])('Proposal mints fresh superseding nonce when peer proof nonce exceeds reused local proof nonce (%s)', async (_label, localByte, peerByte) => {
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

  // Frame 2 (peer proposes same-proofBody tx): local ACKs with a new proofNonce (3,
  // superseding peer's reused nonce 1) and peer commits with nonce 4, leaving peer
  // with currentDisputeProofNonce <= counterpartyDisputeProofNonce.
  peerAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 20_000n } }];
  const f2 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS + 1_000);
  expect(f2.committed.ok).toBe(true);
  const localAckNonce = f2.ack.ack.disputeHanko?.proofNonce ?? 0;
  expect(peerAccount.counterpartyDisputeProofNonce).toBe(localAckNonce);

  // Frame 3 (peer initiates same-proofBody proposal): peer must NOT emit stale nonce 1.
  peerAccount.mempool = [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 30_000n } }];
  const f3 = await runCertifiedProposal(peerCtx, peerAccount, localCtx, localAccount, ACK_TS + 2_000);
  expect(f3.committed.ok).toBe(true);
  expect(f3.frame.proposal.disputeHanko?.proofNonce).toBeGreaterThan(localAckNonce);
  expect(localAccount.currentHeight).toBe(3);
  expect(peerAccount.currentHeight).toBe(3);
});
