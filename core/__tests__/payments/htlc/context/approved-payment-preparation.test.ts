/**
 * Follow approved payments from the votes to the frame. Replay of the same queue must
 * produce the same frame even when the leader cannot prepare one of the payments.
 */
import { expect, test } from 'bun:test';
import { getEffectiveHtlcFrameTxs } from '../../../../books/pay/materialize-context';
import { applyEntityInput } from '../../../../entity/consensus';
import { fitEntityProposalToWireBudget } from '../../../../entity/consensus/proposal/wire-budget';
import type { EntityReplica } from '../../../../entity/types';
import type { EntityTx } from '../../../../types/entity-tx';
import {
  command, commitDraft, expectSameFrameAfterRestart, lead, payingBoard, proposalBytes,
  propose, replayEnv, vote, withWireBudget, type PayingBoard, type Seat,
} from './paying-board';

const expectAccepted = async (seat: Seat, frame: NonNullable<EntityReplica['proposal']>) => {
  const judged = await applyEntityInput(seat.env, seat.replica, {
    entityId: seat.replica.entityId, signerId: seat.signerId, proposedFrame: structuredClone(frame),
  });
  expect(judged.outcome.kind).not.toBe('rejected');
  expect(judged.workingReplica.lockedFrame?.hash ?? judged.workingReplica.proposal?.hash
    ?? judged.workingReplica.candidate?.frameHash).toBe(frame.hash);
};

test('a payment that is asked for and approved in one frame is prepared and leaves', async () => {
  const paying = await payingBoard('propose-and-vote');
  const [leader, second] = paying.seats;
  const payment = paying.payment(10n);
  const asked = propose(leader, [payment]);
  const entityTxs = [asked.command, vote(second, asked.id)];
  expect(getEffectiveHtlcFrameTxs(leader.replica.state, entityTxs)).toEqual([payment]);
  // An unknown proposal stays unknown.
  expect(getEffectiveHtlcFrameTxs(leader.replica.state, [vote(second, asked.id)])).toEqual([]);

  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toHaveLength(2);
  expect(live.frame?.entityContext.htlc.originated).toHaveLength(1);
  expect(live.candidate?.state.proposals.size).toBe(0);
  expect(live.candidate?.state.paybook.entries.size).toBe(1);
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

test.each(['no route', 'a forged Profile'] as const)('the deciding vote stands when its payment has %s', async trouble => {
  const paying = await payingBoard(`refused-draft-${trouble}`);
  const [leader, second] = paying.seats;
  const good = paying.payment(10n);
  const bad = trouble === 'no route'
    ? paying.payment(11n, [paying.board.entityId, `0x${'77'.repeat(32)}`, paying.target])
    : paying.payment(11n);
  if (trouble === 'a forged Profile') {
    const genuine = paying.profiles.get(paying.target)!;
    leader.env.gossip.restoreProfile({ ...genuine, name: 'somebody else', lastUpdated: genuine.lastUpdated + 1 });
  }
  const id = commitDraft(paying, second, trouble === 'no route' ? [good, bad] : [bad]);
  const entityTxs = [vote(leader, id)];
  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toEqual(entityTxs);
  // The draft is closed whole: its good payment left nothing behind.
  expect(live.frame?.entityContext.htlc.originated).toEqual([]);
  expect(live.candidate?.state.proposals.get(id)?.refused).toStartWith('HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED');
  expect(live.candidate?.state.paybook.entries.size).toBe(0);
  expect(live.failed.recorded).toHaveLength(1);
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

test('a draft that cannot be prepared does not take the payment of another draft along', async () => {
  const paying = await payingBoard('refused-beside-good');
  const [leader, second, third] = paying.seats;
  const badId = commitDraft(paying, second, [paying.payment(11n, [paying.board.entityId, `0x${'77'.repeat(32)}`, paying.target])]);
  const goodId = commitDraft(paying, third, [paying.payment(10n)]);
  const entityTxs = [vote(leader, badId), vote(second, goodId)];
  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toEqual(entityTxs);
  expect(live.frame?.entityContext.htlc.originated).toHaveLength(1);
  expect(live.failed.recorded).toMatchObject([{ txCount: 2, rejectedIndex: 0 }]);
  expect(live.candidate?.state.proposals.get(badId)?.refused).toBeDefined();
  expect(live.candidate?.state.proposals.has(goodId)).toBe(false);
  expect(live.candidate?.state.paybook.entries.size).toBe(1);
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

test('replay keeps the deciding vote of a refused draft after an unrelated command', async () => {
  const paying = await payingBoard('refused-after-chat');
  const [leader, second] = paying.seats;
  const bad = paying.payment(11n, [paying.board.entityId, `0x${'77'.repeat(32)}`, paying.target]);
  const id = commitDraft(paying, second, [bad]);
  const chat = command(second, { type: 'chat', data: { from: second.signerId, message: 'before the vote' } });
  const entityTxs = [chat, vote(leader, id)];
  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toEqual(entityTxs);
  expect(live.frame?.entityContext.htlc.originated).toEqual([]);
  expect(live.failed.recorded).toMatchObject([{ txCount: 2, rejectedIndex: 1 }]);
  expect(live.candidate?.state.proposals.get(id)?.refused).toBeDefined();
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

/** Live fit, then the fit of a restarted leader that has only the committed context. */
const fitTwice = async (paying: PayingBoard, proposalTxs: EntityTx[]) => {
  const { leader } = paying;
  const live = await fitEntityProposalToWireBudget({
    env: leader.env, replica: leader.replica, proposalTxs,
  });
  const replayed = await fitEntityProposalToWireBudget({
    env: replayEnv(paying, live.entityContext), replica: leader.replica, proposalTxs,
  });
  return { live, replayed };
};

test('live and replay cut the frame at one place', async () => {
  const paying = await payingBoard('cut-in-one-place');
  const { leader } = paying;
  const wide = (index: number): EntityTx =>
    ({ type: 'chat', data: { from: leader.signerId, message: `${index}:${'x'.repeat(900)}` } });
  const first = paying.payment(10n);
  const last = paying.payment(11n);
  const filler = Array.from({ length: 30 }, (_, index) => wide(index));
  const proposalTxs = [first, ...filler, last];
  const fitted = await fitTwice(paying, proposalTxs);
  const bytes = proposalBytes(paying, fitted.live);
  // One byte short of everything: the frame must end earlier, and the context of the last payment is gone with it.
  await withWireBudget(bytes - 1, async () => {
    const { live, replayed } = await fitTwice(paying, proposalTxs);
    expect(live.entityContext.htlc.originated).toHaveLength(1);
    expect(replayed.txs).toEqual(live.txs);
    // The candidate is halved once. Replay must make that same cut even with the smaller saved context.
    expect(live.txs).toEqual(proposalTxs.slice(0, 16));
  });
});

test('replay leaves the second copy of a payment to the next frame', async () => {
  const paying = await payingBoard('second-copy');
  const { live } = await fitTwice(paying, [paying.payment(10n)]);
  const proposalTxs = [paying.payment(10n), paying.payment(10n)];
  const replayed = await fitEntityProposalToWireBudget({
    env: replayEnv(paying, live.entityContext), replica: paying.leader.replica, proposalTxs,
  });
  expect(replayed.txs).toEqual([proposalTxs[0]!]);
});
