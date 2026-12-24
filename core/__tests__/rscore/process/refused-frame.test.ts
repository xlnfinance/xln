/**
 * The Rust Hub refuses a frame that came too late exactly as the TypeScript Hub
 * does: same signed answer, same roots, and the same Account after a restart.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import type { AccountTx } from '../../../types/account';
import { accountOf, balance, deliver, local, type Net, openNet, propose, type Sent, START } from '../../helpers/consensus/entity-net';
import { BINARY, proofOf, TwinHub, type TwinRoundCheck } from './twin-hub';

/** First receiver clock that refuses a lending offer signed at START + 1. */
const LATE = START + 1 + 30_001;

const checkRefused: TwinRoundCheck = ({ round, replies }) => {
  expect(round.inbound.applied.flatMap(({ verdict }) =>
    verdict.kind === 'ackFrameApplied' && verdict.frameVerdict.kind === 'frameRefused' ? [verdict.frameVerdict.hash] : [],
  )).toEqual(proofOf(replies).map(({ hash }) => hash));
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
      expect(accountOf(hub, user).currentDisputeProofHanko).toBeUndefined();
      await settleTwin(net, twin, refused, LATE + 1);
      expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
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
