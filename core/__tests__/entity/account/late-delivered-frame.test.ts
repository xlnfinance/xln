/**
 * A peer that returns from offline receives an Account frame signed earlier.
 * The frame is honest and byte-identical; only the receiver's clock moved.
 * Both Entities run their full signed consensus; nothing is delivered early.
 */
import { describe, expect, test } from 'bun:test';

import { lendingCovenantHash, assertLendingCovenant } from '../../../protocol/dispute/lending-covenant';
import { HTLC, HTLC_ENFORCEMENT_RESERVE_MS } from '../../../config/constants';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import { safeStringify } from '../../../protocol/serialization';
import type { AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import {
  accountOf, balance, deliver, expectActive, expectBothDirectionsPay, HASHLOCK, heights, hubPolicy, local, lockTx,
  type Net, openNet, pay, propose, SECRET, type Sent, settle, START,
} from '../../helpers/consensus/entity-net';

const DAY = 24 * 60 * 60 * 1000;
const POSITION = 'lend-1111111111111111';
const HOP_MS = HTLC.MIN_TIMELOCK_DELTA_MS;

const expectLockReleased = ({ hub, user, payer }: Net): void => {
  for (const [owner, peer] of [[hub, user], [user, hub], [hub, payer], [payer, hub]] as const) {
    const { locks, deltas } = accountOf(owner, peer).state;
    expect([locks.size, deltas.get(1)!.leftHold ?? 0n, deltas.get(1)!.rightHold ?? 0n]).toEqual([0, 0n, 0n]);
  }
};

const expectSecretKept = ({ user }: Net): void => {
  expect(user.sent).not.toContain(SECRET.slice(2));
  expect(user.replica.state.paybook.entries.size).toBe(0);
};

describe.each([
  { side: 'RIGHT', userIsLeft: false }, { side: 'LEFT', userIsLeft: true },
])('htlc_lock delivered late to a $side user', ({ userIsLeft }) => {
  const TIMELOCK = START + 70_000;

  // 45 s: inside the enforcement reserve. 71 s and a day: past the timelock itself.
  test.each([{ delay: 45_000 }, { delay: 71_000 }, { delay: DAY }])('after $delay ms the user ACKs it, cancels unrevealed and the Account keeps paying', async ({ delay }) => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n)], START);
    const before = balance(user, hub);
    await settle(net, sent, START + delay);
    expect(heights(net)[0]).toBe(heights(net)[1]);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before, -before]);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, START + delay + 1);
  });

  test('a payment signed while the late lock waited still commits', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const lock = await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n)], START);
    const before = balance(user, hub);
    const payment = await pay(net, user, hub, 5n, START + 45_000);
    await settle(net, [...lock, ...payment], START + 45_001);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before - 5n, 5n - before]);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, START + 45_002);
  });

  test('the reveal margin leaves one hop for the secret: no accepted lock can end in a dispute', async () => {
    const lastSafe = TIMELOCK - HTLC_ENFORCEMENT_RESERVE_MS - HOP_MS - 1;
    const paid = await openNet(userIsLeft);
    const reveal = await deliver(paid, await propose(paid, paid.hub, paid.user,
      [await lockTx([paid.hub, paid.user], TIMELOCK, 100n)], START), lastSafe);
    expect(paid.user.sent).toContain(SECRET.slice(2));
    // The secret needs a whole hop delta to travel and still lands before the payer's reserve.
    await settle(paid, reveal, lastSafe + HOP_MS);
    expect([balance(paid.hub, paid.user), balance(paid.user, paid.hub)].map(value => value < 0n ? -value : value)).toEqual([101n, 101n]);
    await expectBothDirectionsPay(paid, lastSafe + HOP_MS + 1);

    // One millisecond later the payer must enforce it, so a smaller margin is unsafe.
    const raced = await openNet(userIsLeft);
    const tooLate = await deliver(raced, await propose(raced, raced.hub, raced.user,
      [await lockTx([raced.hub, raced.user], TIMELOCK, 100n)], START), lastSafe);
    await deliver(raced, tooLate, lastSafe + HOP_MS + 1);
    expect(accountOf(raced.hub, raced.user).status).not.toBe('active');

    const refused = await openNet(userIsLeft);
    await settle(refused, await propose(refused, refused.hub, refused.user,
      [await lockTx([refused.hub, refused.user], TIMELOCK, 100n)], START), lastSafe + 1);
    expectLockReleased(refused);
    expectSecretKept(refused);
  });

  test('a lock whose reveal height already passed at the user is cancelled unrevealed', async () => {
    const net = await openNet(userIsLeft);
    net.user.replica.state.lastFinalizedJHeight = 1_000;
    await settle(net, await propose(net, net.hub, net.user, [await lockTx([net.hub, net.user], TIMELOCK, 100n)], START), START + 1);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, START + 2);
  });

  test('a route whose last hop arrives late refunds the payer', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    const before = balance(payer, hub);
    const toHub = await propose(net, payer, hub, [await lockTx([payer, hub, user], TIMELOCK + HOP_MS, 110n, 100n)], START);
    const forwarded = await deliver(net, toHub, START + 1);
    expect(accountOf(hub, payer).state.locks.size).toBe(1);
    const toUser = forwarded.filter(message => message.to === user.id);
    expect(toUser).toHaveLength(1);
    await settle(net, forwarded.filter(message => message.to !== user.id), START + 2);
    await settle(net, toUser, START + 45_000);
    expectLockReleased(net);
    expectSecretKept(net);
    expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
    expect(hub.replica.state.paybook.entries.size).toBe(0);
    await expectBothDirectionsPay(net, START + 45_001);
  });

  test('a payer that backdates a frame around an expired lock learns nothing and moves nothing', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const now = START + DAY;
    // Hub signs an old clock on purpose: valid at frame time, dead for the user.
    const sent = await propose(net, hub, user, [await lockTx([hub, user], START + 2, 100n)], START + 1);
    const before = balance(user, hub);
    const replies = await deliver(net, sent, now);
    // Lock counted in the user's state: the hold sits on the payer side only.
    const locked = accountOf(user, hub).state;
    const lock = locked.locks.get(HASHLOCK)!;
    expect(lock.senderIsLeft).toBe(!userIsLeft);
    expect(locked.deltas.get(1)!).toMatchObject(userIsLeft ? { leftHold: 0n, rightHold: 100n } : { leftHold: 100n, rightHold: 0n });
    expectSecretKept(net);
    await settle(net, replies, now + 1);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before, -before]);
    expectLockReleased(net);
    expectSecretKept(net);
    await expectBothDirectionsPay(net, now + 2);
  });
});

// RIGHT (Hub) signs F with a forwarded lock; LEFT (user) wins the same height
// with L, which takes away the credit F needed. The Hub then refunds upstream.
describe('RIGHT rollback of a signed lock', () => {
  const cross = async () => {
    const net = await openNet(true);
    const { hub, user, payer } = net;
    const toHub = await propose(net, payer, hub, [await lockTx([payer, hub, user], START + 80_000, 25_100n, 25_000n)], START);
    const forwarded = await deliver(net, toHub, START + 1);
    await settle(net, forwarded.filter(message => message.to !== user.id), START + 2);
    const signedF = accountOf(hub, user);
    expect(signedF.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_lock']);
    const proofF = { nonce: signedF.currentDisputeProofNonce!, proposerIsLeft: signedF.currentDisputeProofProposerIsLeft };
    const winning = await local(net.env, user, [{ type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: 1, amount: 0n } }], START + 2);
    return { net, proofF, winning, lateF: forwarded.filter(message => message.to === user.id) };
  };

  test('the refund leaves only after LEFT signed a proof that beats F on chain', async () => {
    const { net, proofF, winning, lateF } = await cross();
    const { hub, user, payer } = net;
    const before = balance(payer, hub);
    const replies = await deliver(net, winning, START + 3);
    expect(replies.some(message => message.to === payer.id && safeStringify(message.txs).includes('forward_failed'))).toBe(true);
    // Court accepts LEFT over RIGHT at an equal nonce, so F can be countered.
    const held = accountOf(hub, user);
    expect(proofF.proposerIsLeft).toBe(false);
    expect([held.counterpartyDisputeProofNonce, held.counterpartyDisputeProofProposerIsLeft]).toEqual([proofF.nonce, true]);
    expect(held.counterpartyDisputeProofHanko).toBeDefined();
    await settle(net, [...lateF, ...replies], START + 4);
    expectLockReleased(net);
    expectSecretKept(net);
    expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
  });

  test('an attempt without a frame signs no reason beside the ACK, and the refund still leaves', async () => {
    const { net, winning } = await cross();
    const { hub, user, payer } = net;
    const cap = 10n ** 30n;
    // The raise waits for F. The cap set meanwhile keeps it waiting and names a reason.
    const waiting: EntityTx[] = [
      { type: 'extendCredit', data: { counterpartyEntityId: user.id, tokenId: 1, amount: cap + 1n } },
      { type: 'setAccountCreditPolicy', data: { counterpartyEntityId: user.id, usdCreditLimitMinor: null, tokenHardLimits: { 1: cap } } },
    ];
    for (const tx of waiting) await local(net.env, hub, [tx], START + 2);
    const replies = await deliver(net, winning, START + 3);
    const { mempool, pendingFrame } = accountOf(hub, user);
    expect([mempool.map(tx => tx.type), pendingFrame]).toEqual([['set_credit_limit'], undefined]);
    expect(replies.flatMap(({ to, txs }) => to === user.id ? txs.map(tx => tx.type === 'accountInput' && tx.data.kind) : [])).toEqual(['ack']);
    expect(readEntityFrameEventMessages(hub.replica.state).filter(message => message.includes('ACCOUNT_CREDIT_POLICY'))).toEqual([]);
    expect(replies.some(message => message.to === payer.id && safeStringify(message.txs).includes('forward_failed'))).toBe(true);
  });

  test('a winning frame without that proof opens a dispute and refunds nobody', async () => {
    const { net, winning } = await cross();
    const { hub, user, payer } = net;
    const tx = winning[0]!.txs[0]!;
    if (tx.type !== 'accountInput' || !('proposal' in tx.data)) throw new Error('TEST_PROPOSAL_MISSING');
    const { disputeHanko, ...proposal } = tx.data.proposal;
    expect(disputeHanko).toBeDefined();
    const stripped = { ...tx, data: { ...tx.data, proposal } } as EntityTx;
    const before = accountOf(hub, user);
    await deliver(net, [{ to: hub.id, txs: [stripped] }], START + 3);
    // The Hub disputes instead: F stays the newest proof LEFT can use, so the
    // forwarded lock still counts and the payer gets no refund.
    expect(accountOf(hub, user).status).toBe('disputed');
    expect(accountOf(hub, user).counterpartyDisputeProofNonce).toBe(before.counterpartyDisputeProofNonce);
    const upstream = accountOf(hub, payer);
    expect([upstream.state.locks.size, upstream.mempool.length, upstream.pendingFrame]).toEqual([1, 0, undefined]);
  });
});

type ClockPriced = { name: string; signedAt: number; prepare(net: Net): Promise<void>; queue(net: Net): Promise<Sent[]> };

const rateTx = ({ hub, user }: Net): AccountTx => {
  const claim = accountOf(hub, user).state.subcontracts?.get(POSITION);
  assertLendingCovenant(claim);
  return { type: 'lending_rate', data: {
    positionId: POSITION, hubEntityId: hub.id, lenderEntityId: user.id, tokenId: 1, claimHash: lendingCovenantHash(claim), interestBps: 100,
  } };
};

const CLOCK_PRICED: ClockPriced[] = [{
  name: 'lending_rate', signedAt: START + 1,
  prepare: async net => settle(net, await propose(net, net.user, net.hub, [{ type: 'lending_fund', data: {
    positionId: POSITION, lenderEntityId: net.user.id, hubEntityId: net.hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
  } }], START), START),
  queue: net => propose(net, net.hub, net.user, [rateTx(net)], START + 1),
}, {
  name: 'rebalance_policy', signedAt: START + 1,
  prepare: async net => settle(net, await hubPolicy(net, 1n, START), START),
  // The Hub announces to every Account; only the offline user's frame is late.
  queue: async net => (await hubPolicy(net, 9n, START + 1)).filter(message => message.to === net.user.id),
}];

// The receiver refuses these frames by its own clock. Its fresh proof of the
// committed state withdraws the frame, and the Hub signs the same work again.
describe.each(CLOCK_PRICED)('$name delivered 31 s late', ({ name, signedAt, prepare, queue }) => {
  const late = signedAt + 31_000;

  const expectCommitted = (net: Net, height: number, timestamp: number): void => {
    expect(heights(net)).toEqual([height, height]);
    for (const { currentFrame } of [accountOf(net.hub, net.user), accountOf(net.user, net.hub)]) {
      expect([currentFrame.timestamp, ...currentFrame.accountTxs.map(tx => tx.type)]).toEqual([timestamp, name]);
    }
    expectActive(net);
  };

  describe.each([{ side: 'RIGHT', userIsLeft: false }, { side: 'LEFT', userIsLeft: true }])('to a $side user', ({ userIsLeft }) => {
    test('is withdrawn and committed with a fresh timestamp', async () => {
      const net = await openNet(userIsLeft);
      await prepare(net);
      const [height] = heights(net);
      await settle(net, await queue(net), late);
      expectCommitted(net, height + 1, late);
      await expectBothDirectionsPay(net, late + 1);
    });

    test('does not hold back payments signed in either direction while it waited', async () => {
      const net = await openNet(userIsLeft);
      const { hub, user } = net;
      await prepare(net);
      const before = balance(user, hub);
      const waiting = [
        ...await queue(net),
        ...await pay(net, user, hub, 5n, late - 1),
        ...await pay(net, hub, user, 7n, late - 1),
      ];
      await settle(net, waiting, late);
      expect([balance(user, hub), balance(hub, user)]).toEqual([before + 2n, -before - 2n]);
      await expectBothDirectionsPay(net, late + 1);
    });
  });

  test('keeps the ACK it carries: the payment commits exactly once', async () => {
    const net = await openNet(true);
    const { hub, user } = net;
    await prepare(net);
    const before = balance(user, hub);
    await queue(net); // F itself never arrives.
    // The user pays while F is in flight: LEFT wins, the Hub signs F again with the ACK.
    const reply = await deliver(net, await pay(net, user, hub, 5n, signedAt + 1), signedAt + 1);
    const [height] = heights(net);
    expect(heights(net)).toEqual([height, height - 1]);
    const refusal = await deliver(net, reply, late + 1);
    expect(heights(net)).toEqual([height, height]);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before - 5n, 5n - before]);
    // The same bytes again: the ACK is a duplicate, the refusal is the same proof.
    expect(await deliver(net, reply, late + 2)).toEqual(refusal);
    await settle(net, refusal, late + 3);
    expectCommitted(net, height + 1, late + 3);
    expect([balance(user, hub), balance(hub, user)]).toEqual([before - 5n, 5n - before]);
    await expectBothDirectionsPay(net, late + 4);
  });
});
