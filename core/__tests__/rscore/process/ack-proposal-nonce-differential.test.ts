/**
 * Real TypeScript vs real Rust (`xlnrs`) differential parity for superseding
 * ACK and Proposal dispute proof nonces across both Left and Right orientations.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import type { AccountDisputeHanko, AccountTx } from '../../../types/account';
import { accountOf, deliver, openNet, propose, putAccount, resend, START } from '../../helpers/consensus/entity-net';
import { accountInputs, BINARY, TwinHub, type TwinRoundCheck } from './twin-hub';

type ProofKey = readonly [number, boolean, string, string] | null;

const proofKey = (
  proof: AccountDisputeHanko | { nonce: number; proposerIsLeft: boolean; hash: string; proofBodyHash: string } | null | undefined,
): ProofKey => {
  if (!proof) return null;
  const nonce = 'proofNonce' in proof ? proof.proofNonce : proof.nonce;
  return [nonce, proof.proposerIsLeft, proof.hash, proof.proofBodyHash];
};

const credit = (amount: bigint): AccountTx[] => [{ type: 'set_credit_limit', data: { tokenId: 1, amount } }];

describe.skipIf(!existsSync(BINARY))('TS vs Rust ACK and Proposal superseding proof nonce parity', () => {
  test.each([
    { userIsLeft: false, role: 'ack' as const },
    { userIsLeft: false, role: 'proposal' as const },
    { userIsLeft: true, role: 'ack' as const },
    { userIsLeft: true, role: 'proposal' as const },
  ])('matches on $role with userIsLeft=$userIsLeft', async ({ userIsLeft, role }) => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;

    const initial = await propose(net, user, hub, credit(20_000n), START + 1_000);
    await deliver(net, await deliver(net, initial, START + 1_001), START + 1_002);

    const second = await propose(net, hub, user, credit(30_000n), START + 2_000);
    await deliver(net, await deliver(net, second, START + 2_001), START + 2_002);

    if (role === 'proposal') {
      putAccount(hub, user, { ...accountOf(hub, user), mempool: credit(30_000n) });
    }

    const beforeAccount = accountOf(hub, user);
    const peerNonce = beforeAccount.counterpartyDisputeProofNonce;
    expect(peerNonce).toBeDefined();
    expect(beforeAccount.currentDisputeProofNonce).toBeLessThanOrEqual(peerNonce!);

    const check: TwinRoundCheck = ({ before, round, replies }) => {
      const rust = role === 'ack'
        ? round.inbound.applied.flatMap(({ verdict }) => {
            if (verdict.kind === 'frameCommitted') return [proofKey(verdict.ackDispute)];
            if (verdict.kind === 'ackFrameApplied' && verdict.frameVerdict.kind === 'frameCommitted') {
              return [proofKey(verdict.frameVerdict.ackDispute)];
            }
            return [];
          })
        : round.outbound.proposals.map(proposal => proofKey(proposal.dispute));
      const ts = accountInputs(replies.flatMap(reply => reply.txs)).map(input =>
        proofKey((role === 'ack' ? accountInputAck(input) : accountInputProposal(input))?.disputeHanko),
      );
      expect(rust).toEqual(ts);
      expect(rust.length).toBe(1);
      expect(rust[0]![0]).toBeGreaterThan(before.accounts.get(user.id)!.counterpartyDisputeProofNonce!);
    };

    const twin = new TwinHub(net);
    try {
      await twin.open();
      const result = role === 'ack'
        ? await twin.receive(await propose(net, user, hub, credit(40_000n), START + 3_000), START + 3_001, check)
        : await twin.step(() => resend(net, START + 3_001), [], START + 3_001, check);
      expect(result.length).toBeGreaterThan(0);
    } finally {
      await twin.close();
    }
  });
});
