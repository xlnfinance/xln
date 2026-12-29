import { expect, test } from 'bun:test';
import { proposalNeedsHtlcInfra } from '../../../../entity/consensus/proposal/infra-context';
import { fitEntityProposalToWireBudget } from '../../../../entity/consensus/proposal/wire-budget';
import { MalformedEntityFrameInputError } from '../../../../entity/tx/processing/invariant-errors';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { FailedEntityProposal } from '../../../../types/entity/infra-context';
import {
  beginAttempts, command, commitDraft, expectSameFrameAfterRestart, lead, payingBoard,
  proposalBytes, replayEnv, vote, withWireBudget, type PayingBoard,
} from './paying-board';

// Two distinct Account inputs, both addressed to a different Entity. The proposer
// refuses them together before running the otherwise unrelated commands.
const misdirectedAcks = ({ board, leader, target }: PayingBoard): EntityTx[] => {
  const { domain, disputeConfig } = leader.replica.state.accounts.get(target)!.state;
  return [1, 2].map((height): EntityTx => ({
    type: 'accountInput',
    data: {
      kind: 'ack', fromEntityId: board.entityId, toEntityId: target, domain, disputeConfig,
      ack: { height, frameHash: '0x' + String(height).repeat(64) },
    },
  }));
};

test('a grouped Account refusal followed by a missing vote uses no journal and keeps the chat', async () => {
  const paying = await payingBoard('grouped-refusal-without-payment');
  const second = paying.seats[1];
  const chat = command(second, { type: 'chat', data: { from: second.signerId, message: 'keep me' } });
  const input = [...misdirectedAcks(paying), chat, vote(paying.leader, '0x' + '77'.repeat(32))];
  expect(proposalNeedsHtlcInfra(paying.leader.replica.state, input)).toBe(false);
  const live = await lead(paying, input);
  expect(live.failed.recorded).toEqual([]);
  expect(live.frame?.txs).toEqual([chat]);
  await expectSameFrameAfterRestart(paying, input, live);
});

test('each grouped refusal is journaled while the payment still belongs to the attempt', async () => {
  const paying = await payingBoard('grouped-refusal-with-payment');
  const draft = commitDraft(paying, paying.seats[1], [paying.payment(10n)]);
  const approve = vote(paying.leader, draft);
  const input = [...misdirectedAcks(paying), approve];
  const live = await lead(paying, input);
  expect(live.failed.recorded).toMatchObject([{ txCount: 3, rejectedIndex: 0 }, { txCount: 2, rejectedIndex: 0 }]);
  expect(live.frame?.txs).toEqual([approve]);
  expect(live.frame?.entityContext.htlc.originated).toHaveLength(1);
  await expectSameFrameAfterRestart(paying, input, live);
});

test('replay of a wire-cut Account refusal leaves the next failure at the same height for its own input', async () => {
  const paying = await payingBoard('grouped-refusal-wire-cut');
  const { leader, board, target } = paying;
  const { replica } = leader;
  const second = paying.seats[1];
  const valid = commitDraft(paying, second, [paying.payment(10n)]);
  const noRoute = paying.payment(11n, [board.entityId, '0x' + '77'.repeat(32), target]);
  const refused = commitDraft(paying, paying.seats[2], [noRoute]);
  const acks = misdirectedAcks(paying);
  const first = [...acks, vote(leader, valid)];
  const chat = command(second, { type: 'chat', data: { from: second.signerId, message: 'second input' } });
  const next = [vote(leader, refused), chat];
  const fit = (proposalTxs: EntityTx[]) => fitEntityProposalToWireBudget({ env: leader.env, replica, proposalTxs });
  const full = await fit(first);
  expect(full.entityContext.htlc.originated).toHaveLength(1);
  // Force the three transactions down to the two ACKs before the proposal is applied.
  const limit = proposalBytes(paying, full) - 1;
  await withWireBudget(limit, async () => {
    const fitted = await fit(first);
    expect(fitted.txs).toEqual(acks);
    expect(proposalNeedsHtlcInfra(replica.state, first)).toBe(true);
    expect(proposalNeedsHtlcInfra(replica.state, fitted.txs)).toBe(false);
  });

  // Both inputs use one journal and the same parent. Only the second produces a proposal.
  const run = async (env: RuntimeReplica, journaled: FailedEntityProposal[]) => {
    const { apply, failed } = beginAttempts(paying, env, journaled);
    await withWireBudget(limit, async () => {
      try {
        await apply(structuredClone(first));
      } catch (error) {
        if (!(error instanceof MalformedEntityFrameInputError)) throw error;
        expect(error.rejection).toBe('ACCOUNT_INPUT_RECIPIENT_MISMATCH');
        expect(error.refusedInputs?.size).toBe(2);
        return;
      }
      throw new Error('ACCOUNT_REFUSAL_MISSING');
    });
    expect(failed.recorded).toMatchObject([{ height: 1, txCount: 2, rejectedIndex: 0 }]);
    expect(failed.journaled).toHaveLength(env === leader.env ? 0 : 1);
    const { workingReplica } = await apply(structuredClone(next));
    expect(failed.journaled).toEqual([]);
    expect(failed.recorded).toMatchObject([
      { height: 1, txCount: 2, rejectedIndex: 0 }, { height: 1, txCount: 2, rejectedIndex: 0 },
    ]);
    // The vote stands, the draft closes with a refusal, and the sibling command survives.
    expect(workingReplica.candidate?.state.proposals.get(refused)?.refused).toBeDefined();
    expect(workingReplica.proposal?.txs).toEqual(next);
    return { recorded: failed.recorded, frame: workingReplica.proposal! };
  };

  const live = await run(leader.env, []);
  const env = replayEnv(paying, live.frame.entityContext);
  const replay = await run(env, structuredClone(live.recorded));
  expect(replay.recorded).toEqual(live.recorded);
  expect(replay.frame.hash).toBe(live.frame.hash);
});

test.each(['preparation', 'apply'] as const)('an Account refusal leaves the deciding vote when its draft fails during %s', async phase => {
  const paying = await payingBoard(`account-before-vote-${phase}`);
  const { board, leader, target } = paying;
  const second = paying.seats[1];
  // Right parties, wrong chain. Only the existing Account can disprove this ACK.
  const { domain, disputeConfig } = leader.replica.state.accounts.get(target)!.state;
  const ack: EntityTx = {
    type: 'accountInput',
    data: {
      kind: 'ack', fromEntityId: target, toEntityId: board.entityId, disputeConfig,
      domain: { ...domain, chainId: domain.chainId + 1 },
      ack: { height: 1, frameHash: '0x' + '11'.repeat(32) },
    },
  };
  const duringApply = phase === 'apply';
  const draft = commitDraft(paying, second, duringApply
    ? [paying.payment(10n), { type: 'requestCrossJurisdictionClear', data: { orderId: 'absent' } }]
    : [paying.payment(10n, [board.entityId, '0x' + '77'.repeat(32), target])]);
  const approve = vote(leader, draft);
  const chat = command(second, { type: 'chat', data: { from: second.signerId, message: 'keep me' } });
  const input = [ack, approve, chat];
  const live = await lead(paying, input);

  // Preparation precedes the ACK check. A failure there retains the vote at its original position.
  // After successful preparation, the ACK leaves alone and the draft rolls back inside the vote.
  expect(live.failed.recorded.map(({ txCount, rejectedIndex }) => [txCount, rejectedIndex]))
    .toEqual(duringApply ? [[3, 0]] : [[3, 1], [3, 0]]);
  expect(live.frame?.txs).toEqual([approve, chat]);
  expect(live.frame?.entityContext.htlc.originated).toHaveLength(duringApply ? 1 : 0);
  const closed = live.candidate?.state.proposals.get(draft);
  expect(closed?.votes.get(leader.signerId)).toBe('yes');
  expect(closed?.refused).toStartWith(duringApply ? 'CROSS_J_CLEAR_ROUTE_MISSING' : 'HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED');
  expect(live.candidate?.state.paybook.entries.size).toBe(0);
  await expectSameFrameAfterRestart(paying, input, live);
});
