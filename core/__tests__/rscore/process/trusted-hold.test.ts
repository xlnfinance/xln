/**
 * The Rust Hub holds, sends and refuses Trusted payments exactly as the TypeScript Hub does. The twin compares the
 * roots, the owned sections and the whole Account after every step, and restarts both Hubs from what they stored.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { LIMITS } from '../../../config/constants';
import { deriveDelta } from '../../../account/utils';
import {
  accountOf, balance, deliver, forged, join, local, type Net, openNet, type Party, pay, putAccount, type Sent, settle, START,
} from '../../helpers/consensus/entity-net';
import { BINARY, proofOf, TwinHub } from './twin-hub';

const room = (owner: Party, peer: Party): bigint => {
  const { state } = accountOf(owner, peer);
  return deriveDelta(state.deltas.get(1)!, owner.id === state.leftEntity).outCapacity;
};
const held = ({ hub, user }: Net): bigint[] =>
  accountOf(hub, user).mempool.flatMap(tx => tx.type === 'direct_payment' ? [tx.data.amount] : []);
const trusted = ({ env, hub, user, payer }: Net, amount: bigint, timestamp: number, senderAmount = amount): Promise<Sent[]> => local(env, payer, [{
  type: 'directPayment',
  data: {
    targetEntityId: user.id, tokenId: 1, amount, senderAmount, route: [payer.id, hub.id, user.id],
    deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
  },
}], timestamp);

describe.skipIf(!existsSync(BINARY))('a Rust Hub that holds Trusted payments', () => {
  const withTwin = async (net: Net, run: (twin: TwinHub) => Promise<void>): Promise<void> => {
    const twin = new TwinHub(net);
    try {
      await twin.open();
      await run(twin);
    } finally {
      await twin.close();
    }
  };
  /** Every message for the Hub reaches both engines, until all sides are silent. */
  const settleTwin = async (net: Net, twin: TwinHub, first: readonly Sent[], timestamp: number): Promise<void> => {
    for (let [wave, round] = [[...first], 0]; wave.length > 0; round += 1) {
      expect(round).toBeLessThan(12);
      const replies = await deliver(net, wave.filter(({ to }) => to !== net.hub.id), timestamp);
      for (const message of wave.filter(({ to }) => to === net.hub.id)) replies.push(...await twin.receive([message], timestamp));
      wave = replies;
    }
  };

  test.each([{ userIsLeft: true }, { userIsLeft: false }])('without room towards the payee it keeps the payment and sends it once: %p', async ({ userIsLeft }) => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    await settle(net, await pay(net, hub, user, room(hub, user), START + 1), START + 1);
    const before = [balance(payer, hub), balance(user, hub)] as const;
    await withTwin(net, async twin => {
      await settleTwin(net, twin, await trusted(net, 500n, START + 2), START + 2);
      expect([balance(payer, hub), balance(user, hub), held(net)]).toEqual([before[0] - 500n, before[1], [500n]]);
      await settleTwin(net, twin, await pay(net, user, hub, 499n, START + 3), START + 3);
      expect(held(net)).toEqual([500n]);
      await settleTwin(net, twin, await pay(net, user, hub, 1n, START + 4), START + 4);
      expect([balance(payer, hub), balance(user, hub), held(net)]).toEqual([before[0] - 500n, before[1], []]);
    });
  });

  test.each([
    { ppm: 0, baseFee: 0n, amount: 100_000_000n, fee: 0n },
    { ppm: 1, baseFee: 0n, amount: 999_999n, fee: 0n },
    { ppm: 1, baseFee: 0n, amount: 1_000_000n, fee: 1n },
    { ppm: 1, baseFee: 0n, amount: 100_000_000n, fee: 100n },
    { ppm: 1, baseFee: 3n, amount: 1n, fee: 3n },
    { ppm: 100, baseFee: 0n, amount: 100_000_000n, fee: 15_002n },
  ])('keeps exactly its fee and refuses one unit less: $ppm ppm + $baseFee of $amount', async ({ ppm, baseFee, amount, fee }) => {
    for (const userIsLeft of [true, false]) {
      const net = await openNet(userIsLeft, 2_000_000_000_000n);
      const { hub, user, payer } = net;
      await settle(net, await local(net.env, hub, [{ type: 'setHubConfig', data: { routingFeePPM: ppm, baseFee } }], START + 1), START + 1);
      const before = [balance(payer, hub), balance(user, hub), balance(hub, payer) + balance(hub, user)] as const;
      await withTwin(net, async twin => {
        await settleTwin(net, twin, await trusted(net, amount, START + 2, amount + fee), START + 2);
        const paid = [before[0] - amount - fee, before[1] + amount, before[2] + fee];
        expect([balance(payer, hub), balance(user, hub), balance(hub, payer) + balance(hub, user)]).toEqual(paid);
        if (fee === 0n) return;
        const refused = await twin.receive(await trusted(net, amount, START + 3, amount + fee - 1n), START + 3);
        expect(proofOf(refused)).toHaveLength(1);
        await settle(net, await deliver(net, refused, START + 3).then(sent => sent.filter(({ to }) => to !== hub.id)), START + 3);
        expect([balance(payer, hub), balance(user, hub), balance(hub, payer) + balance(hub, user)]).toEqual(paid);
      });
    }
  });

  test.each([{ userIsLeft: true }, { userIsLeft: false }])('with a full list it refuses the next one, and the payer loses nothing: %p', async ({ userIsLeft }) => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    await settle(net, await pay(net, hub, user, room(hub, user), START + 1), START + 1);
    await settle(net, await trusted(net, 1n, START + 2), START + 2);
    const [one] = accountOf(hub, user).mempool;
    const last = LIMITS.MAX_HELD_TRUSTED_PAYMENTS;
    putAccount(hub, user, { ...accountOf(hub, user), mempool: Array.from({ length: last - 1 }, () => one!) });
    const before = balance(payer, hub);
    await withTwin(net, async twin => {
      await settleTwin(net, twin, await trusted(net, 2n, START + 3), START + 3);
      expect([balance(payer, hub), held(net).length]).toEqual([before - 2n, last]);
      const refused = await twin.receive(await trusted(net, 3n, START + 4), START + 4);
      expect(proofOf(refused)).toHaveLength(1);
      await settleTwin(net, twin, refused, START + 4);
      expect([balance(payer, hub), held(net).length, accountOf(payer, hub).mempool]).toEqual([before - 2n, last, []]);
      await settleTwin(net, twin, await pay(net, payer, hub, 4n, START + 5), START + 5);
      expect(balance(payer, hub)).toBe(before - 6n);
    });
  }, 60_000);

  test('a refused frame takes no place in the list from the next payer', async () => {
    const net = await openNet(true);
    const { env, hub, user, payer } = net;
    const second = await join(net, '4', hub);
    await settle(net, await pay(net, hub, user, room(hub, user), START + 1), START + 1);
    await settle(net, await trusted(net, 1n, START + 2), START + 2);
    const [one] = accountOf(hub, user).mempool;
    const last = LIMITS.MAX_HELD_TRUSTED_PAYMENTS;
    putAccount(hub, user, { ...accountOf(hub, user), mempool: Array.from({ length: last - 1 }, () => one!) });
    // One leg that fits and one to a stranger: the whole frame is refused, so nobody is owed anything for it.
    const both = await forged(net, payer, await trusted(net, 2n, START + 3), txs => txs.flatMap(tx => tx.type !== 'direct_payment' ? [tx]
      : [tx, { ...tx, data: { ...tx.data, route: [hub.id, `0x${'77'.repeat(32)}`] } }]));
    const next = await local(env, second, [{ type: 'directPayment', data: {
      targetEntityId: user.id, tokenId: 1, amount: 3n, senderAmount: 3n, route: [second.id, hub.id, user.id],
      deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
    } }], START + 3);
    await withTwin(net, async twin => {
      const answers = await twin.receive([{ to: hub.id, txs: [...both, ...next].flatMap(({ txs }) => txs) }], START + 3);
      expect(answers.filter(answer => proofOf([answer]).length > 0).map(({ to }) => to)).toEqual([payer.id]);
      expect(held(net)).toEqual([...Array.from({ length: last - 1 }, () => 1n), 3n]);
    });
  }, 60_000);
});
