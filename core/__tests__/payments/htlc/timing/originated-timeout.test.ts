/**
 * The originator of a payment never signs its timeout.
 *
 * Alice pays Bob through the Hub and Bob is offline. After the timelock Alice
 * could sign htlc_resolve(timeout), but the Hub must refuse it while Bob may
 * still hold a claim. Alice's frame would stay pending, and no other payment on
 * her Account with the Hub could commit. The Hub cancels by itself when its own
 * lock to Bob is gone, and only the Hub could have ACKed Alice's frame anyway.
 */
import { describe, expect, test } from 'bun:test';

import { PersistentEntityCollectionMap } from '../../../../entity/state/persistent-collection-map';
import {
  accountOf, balance, deliver, expectBothDirectionsPay, HASHLOCK, lockTx, type Net, openNet, type Party, propose,
  type Sent, settle, START, wake,
} from '../../../helpers/consensus/entity-net';

const TIMELOCK = START + 400_000;
const HOUR = 60 * 60 * 1000;

const originate = async (net: Net, route: Party[], amount: bigint, forward?: bigint): Promise<Sent[]> => {
  const { payer, hub } = net;
  const { paybook } = payer.replica.state;
  if (!(paybook.entries instanceof PersistentEntityCollectionMap)) throw new Error('TEST_PAYBOOK_NOT_COMMITTED');
  paybook.entries = paybook.entries.updated(HASHLOCK, {
    hashlock: HASHLOCK, tokenId: 1, amount: forward ?? amount, originated: true, outboundEntity: hub.id, createdTimestamp: START,
  });
  return propose(net, payer, hub, [await lockTx(route, TIMELOCK, amount, forward)], START + 1);
};

const expectRefunded = ({ payer, hub }: Net, before: bigint): void => {
  expect([accountOf(payer, hub).state.locks.size, accountOf(hub, payer).state.locks.size]).toEqual([0, 0]);
  expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
  expect([payer, hub].map(party => party.replica.state.paybook.entries.size)).toEqual([0, 0]);
};

describe.each([{ side: 'RIGHT', userIsLeft: false }, { side: 'LEFT', userIsLeft: true }])('recipient on the $side', ({ userIsLeft }) => {
  test('an offline recipient does not freeze the payer, and the refund comes without the payer', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    const before = balance(payer, hub);
    const forwarded = await deliver(net, await originate(net, [payer, hub, user], 110n, 100n), START + 2);
    const toRecipient = forwarded.filter(({ to }) => to === user.id);
    expect(toRecipient).toHaveLength(1);
    await settle(net, forwarded.filter(({ to }) => to === payer.id), START + 3);

    const late = TIMELOCK + HOUR;
    for (const party of [payer, hub]) await settle(net, await wake(net, party, late), late);
    expect(accountOf(payer, hub).pendingFrame).toBeUndefined();
    expect(accountOf(payer, hub).state.locks.size).toBe(1);
    await expectBothDirectionsPay({ ...net, user: payer }, late + 1);

    const paid = before + 2n;
    await settle(net, toRecipient, late + HOUR);
    for (const party of [user, hub]) await settle(net, await wake(net, party, late + HOUR + 1), late + HOUR + 1);
    expectRefunded(net, paid);
    expect([accountOf(hub, user).state.locks.size, accountOf(user, hub).state.locks.size]).toEqual([0, 0]);
    await expectBothDirectionsPay({ ...net, user: payer }, late + HOUR + 2);
  });
});

// The same rule when the peer is itself the recipient: it cancels on its own
// clock, so the payer gets the money back without signing or asking.
test('a direct recipient that never revealed cancels by itself', async () => {
  const net = await openNet(true);
  const { hub, payer } = net;
  const before = balance(payer, hub);
  const sent = await originate(net, [payer, hub], 50n);
  const late = TIMELOCK + HOUR;
  expect(await wake(net, payer, late)).toEqual([]);
  await settle(net, sent, late);
  await settle(net, await wake(net, hub, late + 1), late + 1);
  expectRefunded(net, before);
  await expectBothDirectionsPay({ ...net, user: payer }, late + 2);
});
