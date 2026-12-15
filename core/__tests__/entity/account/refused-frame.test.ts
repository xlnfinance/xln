/**
 * A receiver may refuse a signed frame by its own clock. The refusal must be
 * typed, must never start a dispute for an honest peer, and must leave both
 * sides a way to keep using the Account.
 */
import { describe, expect, test } from 'bun:test';

import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { selectFinalProof } from '../../../entity/tx/handlers/dispute/finalize-proof';
import { classifyEntityInputApplyFailure } from '../../../entity/tx/processing/invariant-errors';
import { safeStringify } from '../../../protocol/serialization';
import type { AccountDisputeHanko, AccountFrame, AccountTx } from '../../../types/account';
import {
  accountOf, balance, createParty, deliver, expectActive, expectBothDirectionsPay, HASHLOCK, heights, hubPolicy, local, lockTx,
  type Net, openNet, type Party, pay, propose, putAccount, resend, restart, SECRET, type Sent, settle, START,
} from '../../helpers/consensus/entity-net';

const TIMELOCK = START + 70_000;
const revealTx: AccountTx = { type: 'htlc_resolve', data: { lockId: HASHLOCK, outcome: 'secret', secret: SECRET } };

/** How the Runtime would treat this delivery: `local-bug` halts it. */
const refusalKind = async (net: Net, sent: readonly Sent[], timestamp: number): Promise<string> => {
  try {
    await deliver(net, sent, timestamp);
    return 'applied';
  } catch (error) {
    return `${classifyEntityInputApplyFailure(error)}:${(error as Error).message}`;
  }
};

describe.each([
  { side: 'RIGHT', userIsLeft: false }, { side: 'LEFT', userIsLeft: true },
])('a payer reveals the secret of its own lock to a $side user', ({ userIsLeft }) => {
  // 45 s: the timelock has not passed, but the enforcement reserve has.
  test('a lock opened and revealed in one late frame is refused without a dispute', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n), revealTx], START);
    expect(accountOf(hub, user).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_lock', 'htlc_resolve']);
    expect(await refusalKind(net, sent, START + 45_000)).toMatch(/^malformed-ingress:.*HTLC_SECRET_REVEALED_BY_PAYER/);
    expectActive(net);
  });

  test('a late reveal of a committed lock by its payer is refused without a dispute', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const answer = await deliver(net, await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n)], START), START);
    // The user's answer carries its ACK and its own reveal. Keep only the ACK,
    // so the lock stays committed and the payer is the first to reveal.
    const bare = answer.map(({ to, txs }) => ({ to, txs: txs.map(tx => {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') return tx;
      const { proposal: _proposal, ...ack } = tx.data;
      return { ...tx, data: { ...ack, kind: 'ack' } } as typeof tx;
    }) }));
    await deliver(net, bare, START);
    expect(accountOf(hub, user).state.locks.size).toBe(1);
    const sent = await propose(net, hub, user, [revealTx], START + 1);
    expect(sent).toHaveLength(1);
    expect(await refusalKind(net, sent, START + 45_000)).toMatch(/^malformed-ingress:.*HTLC_SECRET_REVEALED_BY_PAYER/);
    expectActive(net);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const SIDES = [{ side: 'RIGHT', userIsLeft: false }, { side: 'LEFT', userIsLeft: true }];
/** First receiver clock that refuses a policy or a clock-priced tx signed at START + 1. */
const LATE = START + 1 + 30_001;

const refusals = (sent: readonly Sent[]): AccountDisputeHanko[] => sent.flatMap(({ txs }) => txs.flatMap(tx =>
  tx.type === 'accountInput' && tx.data.kind === 'dispute' ? [tx.data.disputeHanko] : []));
const frames = (sent: readonly Sent[]): AccountFrame[] => sent.flatMap(({ txs }) => txs.flatMap(tx =>
  tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data.proposal.frame] : []));
const toUser = (net: Net, sent: readonly Sent[]): Sent[] => sent.filter(message => message.to === net.user.id);
const frameTypes = (frame: AccountFrame | undefined): string[] => frame?.accountTxs.map(tx => tx.type) ?? [];

/** The Hub announces worse terms, so the user is owed a full notice by its own clock. */
const announce = async (net: Net): Promise<Sent[]> => {
  await settle(net, await hubPolicy(net, 1n, START), START);
  return toUser(net, await hubPolicy(net, 9n, START + 1));
};
const fundTx = ({ hub, user }: Net): AccountTx => ({ type: 'lending_fund', data: {
  positionId: 'lend-1111111111111111', lenderEntityId: user.id, hubEntityId: hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
} });

/** What both replicas agree on, and nothing is left over. */
const expectConverged = (net: Net): void => {
  const [hub, user] = [accountOf(net.hub, net.user), accountOf(net.user, net.hub)];
  expect(hub.currentFrame.stateHash).toBe(user.currentFrame.stateHash);
  expect([hub.pendingFrame, user.pendingFrame, hub.mempool, user.mempool]).toEqual([undefined, undefined, [], []]);
  expectActive(net);
};

describe.each(SIDES)('a stale frame sent to a $side user', ({ userIsLeft }) => {
  test('is refused one nonce above it, with the same proof after a lost answer', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await announce(net);
    const n = accountOf(hub, user).currentDisputeProofNonce!;
    const [height] = heights(net);
    const lost = await deliver(net, sent, LATE);
    expect(refusals(lost).map(proof => proof.proofNonce)).toEqual([n + 1]);
    const afterFirst = safeStringify(accountOf(user, hub));
    const repeated = await deliver(net, await resend(net, LATE + 1), LATE + 1);
    expect(repeated).toEqual(lost);
    expect(safeStringify(accountOf(user, hub))).toBe(afterFirst);
    expect(heights(net)).toEqual([height, height]);
    await settle(net, repeated, LATE + 2);
    expect([heights(net), frameTypes(accountOf(user, hub).currentFrame)]).toEqual([[height + 1, height + 1], ['rebalance_policy']]);
    expectConverged(net);
    await expectBothDirectionsPay(net, LATE + 3);
  });

  test('a repeated or late refusal changes nothing and never halts the Hub', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await announce(net);
    const refusal = await deliver(net, sent, LATE);
    const again = await deliver(net, refusal, LATE + 1);
    expect(frames(again).map(frame => frame.timestamp)).toEqual([LATE + 1]);
    const pending = safeStringify(accountOf(hub, user));
    expect(await deliver(net, [...refusal, ...refusal], LATE + 20_000)).toEqual([]);
    expect(safeStringify(accountOf(hub, user))).toBe(pending);
    await settle(net, again, LATE + 20_001);
    const committed = safeStringify(accountOf(hub, user));
    expect(await deliver(net, refusal, LATE + 20_002)).toEqual([]);
    expect(safeStringify(accountOf(hub, user))).toBe(committed);
    // The withdrawn frame itself, late: refused like any loser of a collision.
    const settled = safeStringify(accountOf(user, hub));
    expect(await refusalKind(net, sent, LATE + 20_003)).toMatch(/^malformed-ingress:.*ACCOUNT_INPUT_FRAME_CHAIN_INVALID/);
    expect(safeStringify(accountOf(user, hub))).toBe(settled);
    expectConverged(net);
    await expectBothDirectionsPay(net, LATE + 20_004);
  });

  test('is withdrawn although both sides restart after every step', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    let wave = await announce(net);
    const [height] = heights(net);
    for (let round = 0; wave.length > 0; round += 1) {
      expect(round).toBeLessThan(8);
      restart(hub, user);
      restart(user, hub);
      wave = await deliver(net, wave, LATE + round);
    }
    expect(heights(net)).toEqual([height + 1, height + 1]);
    expectConverged(net);
    await expectBothDirectionsPay(net, LATE + 100);
  });

  // The peer still holds the withdrawn frame and can start a dispute with it.
  test('loses on chain to the proof that withdrew it', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user, env } = net;
    const sent = await propose(net, user, hub, [fundTx(net)], START + 1);
    const signed = accountOf(user, hub);
    const started = { nonce: signed.currentDisputeProofNonce!, body: signed.currentDisputeProofBodyHash! };
    await deliver(net, await deliver(net, sent, LATE), LATE + 1);
    const account = { ...accountOf(user, hub) };
    const committedBody = buildAccountProofBodyFromJurisdictions(env.state, account).proofBodyHash;
    expect(committedBody).not.toBe(started.body);
    account.activeDispute = {
      startedByLeft: !userIsLeft, initialNonce: started.nonce, initialProposerIsLeft: userIsLeft, initialProofbodyHash: started.body, jNonce: 0,
      disputeTimeout: LATE + DAY, disputeStartTimestamp: LATE, starterInitialArguments: '0x', starterCounterArguments: '0x',
      starterCounterProofCommitment: `0x${'00'.repeat(32)}`, observedOnChain: true, finalizeQueued: false,
    };
    const { state } = user.replica;
    expect(selectFinalProof(state, state, account, hub.id, env)).toMatchObject({
      shouldUseCounterProof: true, finalNonce: started.nonce + 1, finalProofbodyHash: committedBody,
    });
  });

  // Counterexample to a blind re-sign: each side would replace its frame and
  // the two replicas would commit different frames at one height.
  test.each([{ first: 'Hub' }, { first: 'user' }])('both sides signed a stale frame and the $first frame arrives first', async ({ first }) => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const fromHub = await announce(net);
    const fromUser = await propose(net, user, hub, [fundTx(net)], START + 1);
    await settle(net, first === 'Hub' ? [...fromHub, ...fromUser] : [...fromUser, ...fromHub], LATE);
    expectConverged(net);
    expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
    expect(accountOf(hub, user).state.rebalanceFeePolicies?.get(1)?.[userIsLeft ? 'right' : 'left']?.previous).toBeDefined();
    await expectBothDirectionsPay(net, LATE + 1);
  });

  test('is never signed again before the committed clock', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    await settle(net, await hubPolicy(net, 1n, START), START);
    // The user's clock runs 20 s ahead and sets the committed watermark.
    const committedAt = START + 20_000;
    const ack = await deliver(net, await pay(net, user, hub, 5n, committedAt), START + 100);
    await deliver(net, ack, committedAt + 200);
    const sent = toUser(net, await hubPolicy(net, 9n, START + 300));
    expect(frames(sent).map(frame => frame.timestamp)).toEqual([committedAt]);
    const refusal = await deliver(net, sent, committedAt + 30_001);
    const [again] = frames(await deliver(net, refusal, START + 30_100));
    expect(again?.timestamp).toBe(START + 30_100);
  });

  test('clocks more than 30 s apart cost one refusal per resend, never a loop', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const SKEW = 31_000;
    const sent = await announce(net);
    const refused = await deliver(net, sent, START + 1 + SKEW);
    expect(refusals(refused)).toHaveLength(1);
    expect(await deliver(net, refused, START + 100)).toEqual([]);
    expect(frameTypes(accountOf(hub, user).pendingFrame)).toEqual(['rebalance_policy']);
    // The peer comes online again: one fresh signature, one refusal, silence.
    const retryAt = START + 60_000;
    const resent = await deliver(net, await resend(net, retryAt), retryAt + SKEW);
    const again = await deliver(net, resent, retryAt + 100);
    expect(frames(again).map(frame => frame.timestamp)).toEqual([retryAt + 100]);
    const refusedAgain = await deliver(net, again, retryAt + 100 + SKEW);
    expect(refusals(refusedAgain)).toHaveLength(1);
    expect(await deliver(net, refusedAgain, retryAt + 200)).toEqual([]);
    expectActive(net);
  });

  // The refused frame is never replayed, so its nonce is only a claim.
  test.each([
    { name: 'the last usable nonce', next: () => Number.MAX_SAFE_INTEGER - 2 },
    { name: 'a nonce whose successors are exhausted', next: () => Number.MAX_SAFE_INTEGER - 3 },
    { name: 'a jump of 5000', next: (honest: number) => honest + 5_000 },
  ])('with $name is a typed reject that moves no nonce', async ({ next }) => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    await settle(net, await hubPolicy(net, 1n, START), START);
    const account = accountOf(hub, user);
    const claimed = next(account.proofHeader.nextProofNonce);
    putAccount(hub, user, { ...account, proofHeader: { ...account.proofHeader, nextProofNonce: claimed } });
    const sent = toUser(net, await hubPolicy(net, 9n, START + 1));
    expect(accountOf(hub, user).currentDisputeProofNonce).toBe(claimed);
    const before = safeStringify(accountOf(user, hub));
    expect(await refusalKind(net, sent, LATE)).toMatch(/^malformed-ingress:/);
    expect(safeStringify(accountOf(user, hub))).toBe(before);
    expectActive(net);
  });

  test('never shares a frame with work that no clock can refuse', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await announce(net);
    const policy = accountOf(hub, user).pendingFrame!.accountTxs[0]!;
    const payment: AccountTx = { type: 'direct_payment', data: {
      tokenId: 1, amount: 3n, route: [user.id], fromEntityId: hub.id, toEntityId: user.id, deliveryMode: 'direct',
    } };
    // A peer that mixes them is refused before any signature work.
    const mixed = structuredClone(sent);
    for (const { txs } of mixed) for (const tx of txs) {
      if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') tx.data.proposal.frame.accountTxs.push(payment);
    }
    expect(await refusalKind(net, mixed, LATE)).toMatch(/^malformed-ingress:.*ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID:.*REFUSABLE/);
    expectActive(net);

    // Our own proposer keeps the queue order and splits it into frames.
    const clean = await openNet(userIsLeft);
    let wave = await propose(clean, clean.hub, clean.user, [payment, policy, policy, payment].map((tx, index) => tx.type === 'rebalance_policy'
      ? { ...tx, data: { ...tx.data, policyVersion: index } } : tx).map(tx => retarget(tx, clean)), START + 1);
    const order: string[][] = [];
    for (let round = 0; wave.length > 0; round += 1) {
      expect(round).toBeLessThan(16);
      order.push(...frames(wave).map(frameTypes));
      wave = await deliver(clean, wave, START + 2 + round);
    }
    expect(order).toEqual([['direct_payment'], ['rebalance_policy', 'rebalance_policy'], ['direct_payment']]);
    expectConverged(clean);
  });
});

const retarget = (tx: AccountTx, { hub, user }: Net): AccountTx => tx.type === 'direct_payment'
  ? { ...tx, data: { ...tx.data, route: [user.id], fromEntityId: hub.id, toEntityId: user.id } } : tx;

// Counterexample A2: LEFT must not replace its own frame X as an answer to F.
// RIGHT already accepted X, so a second LEFT frame would never commit.
test('a LEFT user with its own frame in flight ignores the stale frame of RIGHT', async () => {
  const net = await openNet(true);
  const { hub, user } = net;
  const sent = await announce(net);
  const before = balance(user, hub);
  const delayed = await deliver(net, await pay(net, user, hub, 5n, START + 2), START + 2);
  const pending = safeStringify(accountOf(user, hub));
  expect(await deliver(net, sent, LATE)).toEqual([]);
  expect(safeStringify(accountOf(user, hub))).toBe(pending);
  await settle(net, delayed, LATE + 1);
  expect(balance(user, hub)).toBe(before - 5n);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 2);
});

// RIGHT signed its payment above a refusal that was lost. If the resent frame
// rolled that payment back again, RIGHT would sign a third proof above the next
// frame of LEFT, which then supersedes nothing and reads as a dispute.
test('a RIGHT user keeps the payment it signed after a lost refusal', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const before = balance(user, hub);
  const sent = await announce(net);
  await pay(net, user, hub, 5n, START + 2);
  const lost = await deliver(net, sent, LATE);
  expect([refusals(lost).length, frames(lost).map(frameTypes)]).toEqual([1, [['direct_payment']]]);
  const pending = safeStringify(accountOf(user, hub));
  const repeated = await deliver(net, await resend(net, LATE + 1), LATE + 1);
  expect([refusals(repeated), frames(repeated)]).toEqual([refusals(lost), []]);
  expect(safeStringify(accountOf(user, hub))).toBe(pending);
  await settle(net, repeated, LATE + 2);
  expect(balance(user, hub)).toBe(before - 5n);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 3);
});

// An old refusal of LEFT arrives after LEFT's next frame was refused in turn.
test('a refusal overtaken by a later round is ignored', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  await settle(net, await hubPolicy(net, 1n, START), START);
  const before = balance(hub, user);
  const overtaken = await deliver(net, await propose(net, user, hub, [fundTx(net)], START + 1), LATE);
  expect(refusals(overtaken)).toHaveLength(1);
  const policy = toUser(net, await hubPolicy(net, 9n, LATE + 1));
  const answer = await deliver(net, policy, LATE + 30_100);
  expect([refusals(answer).length, frames(answer).map(frameTypes)]).toEqual([1, [['lending_fund']]]);
  const pending = safeStringify(accountOf(user, hub));
  expect(await deliver(net, overtaken, LATE + 30_101)).toEqual([]);
  expect(safeStringify(accountOf(user, hub))).toBe(pending);
  await settle(net, answer, LATE + 30_102);
  expect([balance(hub, user), accountOf(hub, user).state.subcontracts?.size]).toEqual([before + 100n, 1]);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 30_103);
});

// RIGHT rolls its own frame back before it refuses. A forwarded lock in that
// frame may expire meanwhile: its payer must get the refund, not silence.
test('a payment rolled back by a refusal and dead by then refunds its payer', async () => {
  const net = await openNet(true);
  const { hub, user, payer } = net;
  const before = balance(payer, hub);
  const stale = await propose(net, user, hub, [fundTx(net)], START + 1);
  const upstream = await propose(net, payer, hub, [await lockTx([payer, hub, user], TIMELOCK + 60_000, 110n, 100n)], START + 1);
  const forwarded = await deliver(net, upstream, START + 2);
  expect(frameTypes(accountOf(hub, user).pendingFrame)).toEqual(['htlc_lock']);
  await settle(net, forwarded.filter(message => message.to === payer.id), START + 3);
  expect(accountOf(payer, hub).state.locks.size).toBe(1);
  const deadAt = Number(accountOf(hub, user).pendingFrame!.accountTxs.flatMap(tx => tx.type === 'htlc_lock' ? [tx.data.timelock] : [])[0]);
  await settle(net, stale, deadAt + 1);
  expect([accountOf(payer, hub).state.locks.size, accountOf(user, hub).state.locks.size]).toEqual([0, 0]);
  expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
  expect(hub.replica.state.paybook.entries.size).toBe(0);
  expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
  expectConverged(net);
  await expectBothDirectionsPay(net, deadAt + 2);
});

test('an opening frame holds nothing a clock can refuse, so an offline peer can open later', async () => {
  const base = await openNet(true);
  const { env, hub } = base;
  await hubPolicy(base, 1n, START);
  const guest: Party = createParty(env, '4');
  const net: Net = { ...base, user: guest };
  const sent = toUser(net, await local(env, hub, [{ type: 'openAccount', data: {
    targetEntityId: guest.id, tokenId: 1, creditAmount: 1_000n,
    disputeConfig: defaultAccountDisputeConfigForParties(hub.id, true, guest.id, false),
  } }], START + 1));
  expect(new Set(frames(sent).flatMap(frameTypes))).toEqual(new Set(['add_delta', 'set_credit_limit']));
  await settle(net, sent, START + DAY);
  expect(heights(net)).toEqual([2, 2]);
  expect(accountOf(guest, hub).state.rebalanceFeePolicies?.size).toBeGreaterThan(0);
  expectConverged(net);
});
