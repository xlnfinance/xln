/**
 * The Rust Hub refuses a frame that came too late exactly as the TypeScript Hub
 * does: same signed answer, same roots, and the same Account after a restart.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import type { AccountTx } from '../../../types/account';
import { accountOf, balance, deliver, expectActive, local, type Net, openNet, pay, propose, type Sent, settle, START } from '../../helpers/consensus/entity-net';
import { BINARY, proofOf, TwinHub, type TwinRoundCheck } from './twin-hub';

/** First receiver clock that refuses a lending offer signed at START + 1. */
const LATE = START + 1 + 30_001;

const checkRefused: TwinRoundCheck = ({ round, replies }) => {
  expect(round.inbound.applied.flatMap(({ verdict }) => {
    const frame = verdict.kind === 'ackFrameApplied' ? verdict.frameVerdict : verdict;
    return frame.kind === 'frameRefused' ? [frame.hash] : [];
  })).toEqual(proofOf(replies).map(({ hash }) => hash));
};

describe.skipIf(!existsSync(BINARY))('a Rust Hub that refuses a stale frame', () => {
  const fundTx = ({ hub, user }: Net, interestBps = 500, saver = user): AccountTx => ({ type: 'lending_fund', data: {
    positionId: 'lend-1111111111111111', lenderEntityId: saver.id, hubEntityId: hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps,
  } });

  const withTwin = async (userIsLeft: boolean, run: (net: Net, twin: TwinHub) => Promise<void>): Promise<void> => {
    const net = await openNet(userIsLeft);
    const twin = new TwinHub(net);
    try {
      await twin.open();
      await run(net, twin);
    } finally {
      await twin.close();
    }
  };
  /** Every later message reaches both Hubs, until all sides are silent. */
  const settleTwin = async (net: Net, twin: TwinHub, first: readonly Sent[], timestamp: number): Promise<void> => {
    for (let [wave, round] = [[...first], 0]; wave.length > 0; round += 1) {
      expect(round).toBeLessThan(12);
      const [forHub, others] = [wave.filter(({ to }) => to === net.hub.id), wave.filter(({ to }) => to !== net.hub.id)];
      const replies = await deliver(net, others, timestamp + round);
      for (const message of forHub) replies.push(...await twin.receive([message], timestamp + round, checkRefused));
      wave = replies;
    }
  };

  test.each([{ userIsLeft: false }, { userIsLeft: true }])('and has no frame of its own commits the next one: %p', ({ userIsLeft }) =>
    withTwin(userIsLeft, async (net, twin) => {
      const { hub, user } = net;
      const refused = await twin.receive(await propose(net, user, hub, [fundTx(net)], START + 1), LATE, checkRefused);
      expect([refused.length, proofOf(refused).length]).toEqual([1, 1]);
      // The next frame carries this proof, so the Hub keeps its Hanko.
      expect(accountOf(hub, user).currentDisputeProofHanko).toBe(proofOf(refused)[0]!.hanko!);
      await settleTwin(net, twin, refused, LATE + 1);
      expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
    }));

  const routed = ({ env, payer, hub, user }: Net, amount: bigint, timestamp: number): Promise<Sent[]> => local(env, payer, [{ type: 'directPayment', data: {
    targetEntityId: user.id, tokenId: 1, amount, senderAmount: amount, route: [payer.id, hub.id, user.id], deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
  } }], timestamp);
  const carried = (sent: readonly Sent[]) => sent.flatMap(({ txs }) => txs.flatMap(tx =>
    tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data.ack?.disputeHanko] : []));

  // A Hub that proposed the head itself holds no ACK of it, and signs it once more.
  test.each([false, true].flatMap(userIsLeft => [false, true].map(hubSignsHead => ({ userIsLeft, hubSignsHead }))))(
    'carries its lost answer in the next frame: %p', async ({ userIsLeft, hubSignsHead }) => {
      const net = await openNet(userIsLeft);
      const { hub, user, env } = net;
      if (!hubSignsHead) await settle(net, await pay(net, user, hub, 1n, START), START);
      const twin = new TwinHub(net);
      try {
        await twin.open();
        const [lost] = proofOf(await twin.receive(await propose(net, user, hub, [fundTx(net)], START + 1), LATE, checkRefused));
        const sent = await twin.receive(await routed(net, 5n, LATE + 1), LATE + 2);
        expect(carried(sent)).toEqual([lost]);
        // LEFT passes over the frame of RIGHT while its own waits.
        if (!userIsLeft) {
          await settleTwin(net, twin, sent, LATE + 3);
          await settleTwin(net, twin, await local(env, user, [{ type: 'chatMessage', data: { message: 'wake', timestamp: LATE + 20 } }], LATE + 20), LATE + 20);
          expect([accountOf(hub, user).pendingFrame, accountOf(user, hub).pendingFrame]).toEqual([undefined, undefined]);
          expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
        }
        expectActive(net);
      } finally {
        await twin.close();
      }
    });

  test.each([{ userIsLeft: false }, { userIsLeft: true }])('takes a lost answer to its own frame out of the next frame of the user: %p', ({ userIsLeft }) =>
    withTwin(userIsLeft, async (net, twin) => {
      const { hub, user, env } = net;
      // Only the user changes, so the Hub of the other engine still holds the same state.
      const limit = async (amount: bigint, at: number) => settle(net, await local(env, user, [{ type: 'setAccountCreditPolicy', data: {
        counterpartyEntityId: hub.id, usdCreditLimitMinor: null, tokenHardLimits: { 1: amount },
      } }], at), at);
      await limit(0n, START);
      const forwarded = await twin.receive(await routed(net, 20_500n, START + 1), START + 2);
      const own = accountOf(hub, user).pendingFrame!;
      expect(own.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);
      const lost = proofOf(await deliver(net, forwarded.filter(({ to }) => to === user.id), START + 3));
      expect(lost).toHaveLength(1);
      const next = await pay(net, user, hub, 5n, START + 4);
      expect(carried(next)).toEqual(lost);
      const answer = await twin.receive(next, START + 5);
      expect(accountOf(hub, user).pendingFrame?.stateHash).not.toBe(own.stateHash);
      expect(accountOf(hub, user).currentFrame.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);
      await limit(1_000_000n, START + 5);
      await settleTwin(net, twin, answer.filter(({ to }) => to === user.id), START + 6);
      expect(accountOf(hub, user).pendingFrame).toBeUndefined();
      expectActive(net);
    }));

  test.each([{ userIsLeft: false }, { userIsLeft: true }])('answers a deposit at a rate that the bank never published: %p', ({ userIsLeft }) =>
    withTwin(userIsLeft, async (net, twin) => {
      const { hub, user } = net;
      const before = balance(hub, user);
      const refused = await twin.receive(await propose(net, user, hub, [fundTx(net, 501)], START + 1), START + 2, checkRefused);
      expect([refused.length, proofOf(refused).length]).toEqual([1, 1]);
      await settleTwin(net, twin, refused, START + 3);
      expect([balance(hub, user), accountOf(hub, user).state.subcontracts?.size ?? 0]).toEqual([before, 0]);
      expect([accountOf(user, hub).pendingFrame, accountOf(user, hub).mempool]).toEqual([undefined, []]);
    }));

  test('opens one position id once, although two savers name it in one Entity frame', () =>
    withTwin(true, async (net, twin) => {
      const { hub, user, payer } = net;
      const sent = [
        ...await propose(net, payer, hub, [fundTx(net, 500, payer)], START + 1),
        ...await propose(net, user, hub, [fundTx(net)], START + 1),
      ];
      const answer = await twin.receive([{ to: hub.id, txs: sent.flatMap(({ txs }) => txs) }], START + 2, checkRefused);
      expect(proofOf(answer)).toHaveLength(1);
      await settleTwin(net, twin, answer, START + 3);
      expect(hub.replica.state.lending!.savings.size).toBe(1);
      for (const saver of [payer, user]) expect([accountOf(saver, hub).pendingFrame, accountOf(saver, hub).mempool]).toEqual([undefined, []]);
    }));

  // The Hub is RIGHT here. The payment that it forwarded is in flight.
  test('keeps its own frame, and gives it up only to a higher proof of LEFT', () =>
    withTwin(true, async (net, twin) => {
      const { hub, user, payer } = net;
      const stale = await propose(net, user, hub, [fundTx(net)], START + 1);
      const routed = await local(net.env, payer, [{ type: 'directPayment', data: {
        targetEntityId: user.id, tokenId: 1, amount: 5n, senderAmount: 5n, route: [payer.id, hub.id, user.id], deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
      } }], START + 2);
      const before = balance(hub, user);
      const forwarded = await twin.receive(routed, START + 3, checkRefused);
      const own = accountOf(hub, user).pendingFrame!;
      expect(own.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);
      const refused = await twin.receive(stale, LATE, checkRefused);
      expect([proofOf(refused).length, accountOf(hub, user).pendingFrame?.stateHash]).toEqual([1, own.stateHash]);
      await settleTwin(net, twin, [...forwarded.filter(({ to }) => to === payer.id), ...refused], LATE + 1);
      expect([balance(hub, user), accountOf(hub, user).state.subcontracts?.size]).toEqual([before - 5n + 100n, 1]);
      expect(accountOf(hub, user).pendingFrame).toBeUndefined();
    }));
});
