/**
 * Two phones lose the same network and come back together. Each sends its unanswered frame again, and the answer to
 * one and the repeat of the other can meet in one Entity frame. No frame may be left waiting for other work.
 */
import { afterEach, expect, test } from 'bun:test';
import { enqueuePeerReadyProposeAccountsNow } from '../../../runtime/mempool/propose-accounts-now';
import { closeDevices } from '../../helpers/consensus/board-devices';
import { credit, loseMessages, openPair, settle } from '../../helpers/consensus/settlement-race';

afterEach(closeDevices);

const sides = ['left', 'right'] as const;
const losses = ['both frames', 'the ACK', 'the ACK and the next frame'] as const;

test.each(losses.flatMap(lost => sides.flatMap(sender => sides.map(first => ({ lost, sender, first })))),
)('$lost lost, $sender sent first, $first runs first after the reconnect', async ({ lost, sender, first }) => {
  const { left, right, devices, accounts } = await openPair();
  const [one, two] = sender === 'left' ? [left, right] as const : [right, left] as const;
  const height = accounts()[0].currentHeight;
  const restore = loseMessages(lost === 'both frames' ? devices : [two]);
  await credit(one, two, 2_000n);
  if (lost !== 'both frames') await settle(devices);
  if (lost !== 'the ACK') await credit(two, one, 3_000n);
  await settle(devices);
  restore();
  expect(accounts().some(account => account.pendingFrame)).toBe(true);

  const order = first === 'left' ? [left, right] as const : [right, left] as const;
  enqueuePeerReadyProposeAccountsNow(order[0].env, order[1].env.runtimeId!, true);
  enqueuePeerReadyProposeAccountsNow(order[1].env, order[0].env.runtimeId!, true);
  await settle(order);
  const committed = height + (lost === 'the ACK' ? 1 : 2);
  expect(accounts().map(account => [account.currentHeight, account.pendingFrame?.height, account.mempool.length]))
    .toEqual([[committed, undefined, 0], [committed, undefined, 0]]);
  expect(accounts()[0].currentFrame.stateHash).toBe(accounts()[1].currentFrame.stateHash);
}, 60_000);
