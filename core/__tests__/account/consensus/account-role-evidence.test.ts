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
  )).toEqual({ leftResponseSeconds: 86_400, rightResponseSeconds: 3_600 });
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

  const certifyProposal = (account: typeof peerAccount, input: NonNullable<typeof peerAccount.pendingAccountInput>) => {
    const wire = structuredClone(input);
    wire.proposal.frameHanko = ACK_HANKO;
    if (wire.proposal.disputeHanko) wire.proposal.disputeHanko.hanko = ACK_HANKO;
    account.currentFrameHanko = ACK_HANKO;
    if (wire.proposal.disputeHanko) account.currentDisputeProofHanko = ACK_HANKO;
    account.pendingAccountInput = structuredClone(wire);
    return wire;
  };
  const certifyAck = (account: typeof localAccount, response: Extract<AccountInput, { kind: 'ack' }>) => {
    const wire = structuredClone(response);
    wire.ack.frameHanko = ACK_HANKO;
    if (wire.ack.disputeHanko) wire.ack.disputeHanko.hanko = ACK_HANKO;
    account.currentFrameHanko = ACK_HANKO;
    if (wire.ack.disputeHanko) account.currentDisputeProofHanko = ACK_HANKO;
    if (account.lastOutboundAckFrame) account.lastOutboundAckFrame.response = structuredClone(wire);
    return wire;
  };

  const preimage = `0x${'61'.repeat(32)}`;
  const hashlock = hashHtlcSecret(preimage);
  peerAccount.mempool = [{
    type: 'htlc_lock',
    data: { lockId: hashlock, hashlock, timelock: BigInt(ACK_TS + 600_000), revealBeforeHeight: 10_000, amount: 1_000n, tokenId: 1 },
  }];
  await proposeAccountFrame(peerCtx, peerAccount, ACK_TS, 0);
  if (!peerAccount.pendingAccountInput) throw new Error('TEST_FRAME1_PROPOSAL_MISSING');
  const frame1 = certifyProposal(peerAccount, peerAccount.pendingAccountInput);

  const applied1 = await applyAccountInput(localCtx, localAccount, frame1);
  if (!applied1.ok || !applied1.response || applied1.response.kind !== 'ack') {
    throw new Error('TEST_FRAME1_ACK_MISSING');
  }
  const ack1 = certifyAck(localAccount, applied1.response);
  const acked1 = await applyAccountInput(peerCtx, peerAccount, ack1);
  expect(acked1.ok).toBe(true);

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
