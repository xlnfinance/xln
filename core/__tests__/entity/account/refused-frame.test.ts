/**
 * A receiver may refuse a signed frame by its own clock. The refusal must be
 * typed, must never start a dispute for an honest peer, and must leave both
 * sides a way to keep using the Account.
 */
import { describe, expect, test } from 'bun:test';

import { LIMITS } from '../../../config/constants';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { deriveDelta } from '../../../account/utils';
import { signEntityHashes } from '../../../hanko/signing';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import { selectFinalProof } from '../../../entity/tx/handlers/dispute/finalize-proof';
import { classifyEntityInputApplyFailure } from '../../../entity/tx/processing/invariant-errors';
import { buildRuntimeActivityEvents } from '../../../node/api/public/activity-history';
import { safeStringify } from '../../../protocol/serialization';
import type { AccountDisputeHanko, AccountFrame, AccountReplica, AccountTx } from '../../../types/account';
import {
  accountOf, balance, createParty, deliver, expectActive, expectBothDirectionsPay, forged, HASHLOCK, heights, hubPolicy, local, lockTx,
  type Net, openNet, type Party, pay, propose, putAccount, resend, restart, SECRET, type Sent, settle, START, storedAccount, wake,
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

/** What Activity of `reader` shows for the frames that it received, beside the facts that its engine recorded. */
const activityOf = (reader: Party, sent: readonly Sent[]) => buildRuntimeActivityEvents({
  height: 1,
  timestamp: START,
  runtimeInput: { runtimeTxs: [], entityInputs: sent.filter(({ to }) => to === reader.id)
    .map(({ txs }) => ({ entityId: reader.id, signerId: reader.signer, entityTxs: txs })) },
  logs: reader.events.map(({ eventName, data }, id) => ({
    id, timestamp: START, level: 'info' as const, category: 'account' as const, message: eventName, data,
  })),
}, { entityId: reader.id, types: ['payment'] })
  .flatMap(({ source, rawType, amount }) => source === 'runtime_input' ? [[rawType, amount]] : []);

const onlyAck = (sent: readonly Sent[]): Sent[] => sent.map(({ to, txs }) => ({ to, txs: txs.map(tx => {
  if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') return tx;
  const { proposal: _proposal, ...ack } = tx.data;
  return { ...tx, data: { ...ack, kind: 'ack' } } as typeof tx;
}) }));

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
    await deliver(net, onlyAck(answer), START);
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
/** One Entity input with every message for that recipient, in order. */
const inOneFrame = (sent: readonly Sent[]): Sent[] => {
  const merged = new Map<string, Sent>();
  for (const { to, txs } of sent) merged.set(to, { to, txs: [...merged.get(to)?.txs ?? [], ...txs] });
  return [...merged.values()];
};
const toUser = (net: Net, sent: readonly Sent[]): Sent[] => sent.filter(message => message.to === net.user.id);
const frameTypes = (frame: AccountFrame | undefined): string[] => frame?.accountTxs.map(tx => tx.type) ?? [];

/** The Hub announces worse terms, so the user is owed a full notice by its own clock. */
const announce = async (net: Net): Promise<Sent[]> => {
  await settle(net, await hubPolicy(net, 1n, START), START);
  return toUser(net, await hubPolicy(net, 9n, START + 1));
};
const fundTx = ({ hub, user }: Net, saver: Party = user): AccountTx => ({ type: 'lending_fund', data: {
  positionId: 'lend-1111111111111111', lenderEntityId: saver.id, hubEntityId: hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
} });

/** What both replicas agree on, and nothing is left over. */
const expectConverged = (net: Net): void => {
  const [hub, user] = [accountOf(net.hub, net.user), accountOf(net.user, net.hub)];
  expect(hub.currentFrame.stateHash).toBe(user.currentFrame.stateHash);
  expect([hub.pendingFrame, user.pendingFrame, hub.mempool, user.mempool]).toEqual([undefined, undefined, [], []]);
  expectActive(net);
};

// The arguments of a dispute have room for every order of one Account, because no Account holds more of them than this.
test.each(SIDES)('a $side peer cannot sign one order more than an Account may hold', async ({ userIsLeft }) => {
  const net = await openNet(userIsLeft, 400_000n);
  const { hub, user } = net;
  const limit = LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS;
  const order = (index: number): AccountTx => ({ type: 'swap_offer', data: {
    offerId: `order-${index}`, giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 2_500n, wantTokenId: 2, wantTokenDecimals: 18, wantAmount: 10n ** 12n, maxFee: 0n, minNetReceive: 1n,
  } });
  await settle(net, await propose(net, user, hub, [
    { type: 'add_delta', data: { tokenId: 2 } }, { type: 'set_credit_limit', data: { tokenId: 2, amount: 10n ** 15n } },
    ...Array.from({ length: limit }, (_, index) => order(index)),
  ], START + 1), START + 1);
  expect(accountOf(hub, user).state.swapOffers.size).toBe(limit);
  const { stateHash } = accountOf(hub, user).currentFrame;
  const sent = await forged(net, user, await pay(net, user, hub, 1n, START + 2), () => [order(limit)]);
  const outcome = await refusalKind(net, sent, START + 3);
  const after = accountOf(hub, user);
  expect([after.state.swapOffers.size, after.currentFrame.stateHash]).toEqual([limit, stateHash]);
  expect(outcome + safeStringify([after.disputePrepare, hub.events, hub.replica.state])).toContain(`Too many open same-j swap offers: max ${limit}`);
});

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
      starterCounterProofbodyHash: `0x${'00'.repeat(32)}`, observedOnChain: true, finalizeQueued: false,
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

// The saver cannot take a signed deposit back alone. Unanswered, it would block every payment of the Account.
describe.each(SIDES)('a savings deposit of a $side user that the bank refuses', ({ userIsLeft }) => {
  /** The bank publishes another rate than the 500 that the saver signs. */
  const setRate = async ({ env, hub }: Net, savingsInterestBps: number, timestamp: number): Promise<void> => {
    const [terms] = hub.replica.state.lending!.terms!.values();
    await local(env, hub, [{ type: 'lendingSetTerms', data: { ...terms!, savingsInterestBps } }], timestamp);
  };
  const expectNoDeposit = ({ hub, user }: Net): void => {
    expect([accountOf(hub, user), accountOf(user, hub)].map(account => account.state.subcontracts?.size ?? 0)).toEqual([0, 0]);
    expect(hub.replica.state.lending!.savings.size).toBe(0);
  };

  test.each([{ arrives: 'at once', at: START + 3 }, { arrives: 'late', at: LATE }])('is signed once more and then dropped when it arrives $arrives', async ({ at }) => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const before = balance(user, hub);
    let wave = await propose(net, user, hub, [fundTx(net)], START + 1);
    await setRate(net, 400, START + 2);
    const signed: string[][] = [];
    for (let round = 0; wave.length > 0; round += 1) {
      expect(round).toBeLessThan(8);
      signed.push(...frames(wave).map(frameTypes));
      wave = await deliver(net, wave, at);
    }
    expect(signed).toEqual([['lending_fund'], ['lending_fund']]);
    expect(balance(user, hub)).toBe(before);
    expectNoDeposit(net);
    expectConverged(net);
    await expectBothDirectionsPay(net, at + 1);
  });

  test('does not take back the payment that the same input acknowledges', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const before = balance(user, hub);
    const payment = await pay(net, hub, user, 5n, START + 1);
    await setRate(net, 400, START + 2);
    putAccount(user, hub, { ...accountOf(user, hub), mempool: [fundTx(net)] });
    const sent = await deliver(net, payment, START + 3);
    expect([frames(sent).map(frameTypes), heights(net)]).toEqual([[['lending_fund']], [1, 2]]);
    const answer = await deliver(net, sent, START + 4);
    expect([refusals(answer).length, heights(net), accountOf(hub, user).pendingFrame]).toEqual([1, [2, 2], undefined]);
    await settle(net, answer, START + 5);
    expect(balance(user, hub)).toBe(before + 5n);
    expectNoDeposit(net);
    expectConverged(net);
    await expectBothDirectionsPay(net, START + 6);
  });

  test('leaves the loan request of the same frame to the next one', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const loan: AccountTx = { type: 'lending_borrow_request', data: {
      requestId: 'borrow-1111111111111111', hubEntityId: hub.id, borrowerEntityId: user.id, tokenId: 1, amount: 10n, termId: '1d',
      maxInterestBps: 500, maxLateMs: 0, expiresAt: START + DAY,
    } };
    const first = await propose(net, user, hub, [fundTx(net), loan], START + 1);
    await setRate(net, 400, START + 2);
    const again = await deliver(net, await deliver(net, first, START + 3), START + 4);
    const last = await deliver(net, await deliver(net, again, START + 5), START + 6);
    // Every validator signs this text, in Rust too.
    expect(readEntityFrameEventMessages(user.replica.state))
      .toContain('🚫 REFUSED: Discarded our frame 2, evicted 1 credit tx(s), restored 1 tx(s) to mempool');
    const both = ['lending_fund', 'lending_borrow_request'];
    expect([first, again, last].map(sent => frames(sent).map(frameTypes))).toEqual([[both], [both], [['lending_borrow_request']]]);
    await settle(net, last, START + 7);
    expectNoDeposit(net);
    expectConverged(net);
    await expectBothDirectionsPay(net, START + 8);
  });

  // Counterexample: the bank commits the copy below its own refusal, or disputes an honest saver over it.
  test('stays refused when the bank takes the old rate back, and only the fresh signature commits', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const sent = await propose(net, user, hub, [fundTx(net)], START + 1);
    await setRate(net, 400, START + 2);
    const lost = await deliver(net, sent, START + 3);
    expect(refusals(lost)).toHaveLength(1);
    await setRate(net, 500, START + 4);
    expect(await deliver(net, sent, START + 5)).toEqual(lost);
    await settle(net, lost, START + 6);
    expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
    expectConverged(net);
    await expectBothDirectionsPay(net, START + 7);
  });

  test('because another deposit opens its position id in the same Entity frame', async () => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    const first = await propose(net, payer, hub, [fundTx(net, payer)], START + 1);
    const second = await propose(net, user, hub, [fundTx(net)], START + 1);
    const answer = await deliver(net, inOneFrame([...first, ...second]), START + 2);
    expect(refusals(answer)).toHaveLength(1);
    await settle(net, answer, START + 3);
    expect(hub.replica.state.lending!.savings.size).toBe(1);
    expect([accountOf(payer, hub).pendingFrame, accountOf(payer, hub).mempool]).toEqual([undefined, []]);
    expectConverged(net);
    await expectBothDirectionsPay(net, START + 4);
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
  expect(user.events.filter(({ eventName }) => eventName === 'AccountFrameReceived').map(({ data }) => data['accountFrameHash']))
    .not.toContain(frames(sent)[0]!.stateHash);
  await settle(net, delayed, LATE + 1);
  expect(balance(user, hub)).toBe(before - 5n);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 2);
});

test.each([{ signed: 'before', payAt: START + 2 }, { signed: 'after', payAt: LATE + 1 }])('a RIGHT user keeps the payment it signed $signed a lost refusal', async ({ signed, payAt }) => {
  const net = await openNet(false);
  const { hub, user } = net;
  const before = balance(user, hub);
  const sent = await announce(net);
  if (signed === 'before') await pay(net, user, hub, 5n, payAt);
  const lost = await deliver(net, sent, LATE);
  if (signed === 'after') await pay(net, user, hub, 5n, payAt);
  const pending = safeStringify(accountOf(user, hub));
  const payment = accountOf(user, hub).pendingFrame;
  const repeated = await deliver(net, await resend(net, LATE + 2), LATE + 2);
  expect([refusals(repeated), frames(repeated).map(frame => frame.stateHash)]).toEqual([refusals(lost), [payment!.stateHash]]);
  expect(safeStringify(accountOf(user, hub))).toBe(pending);
  await settle(net, repeated, LATE + 3);
  expect(balance(user, hub)).toBe(before - 5n);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 4);
});

// An old refusal of LEFT arrives after LEFT's next frame was refused in turn.
test('a device whose wallet was used on another one refuses the next payment and tells nothing of it', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const old = storedAccount(user, hub);
  await settle(net, await pay(net, hub, user, 100n, START + 1), START + 1);
  putAccount(user, hub, old);
  const [before, told] = [balance(user, hub), user.events.length];
  const kind = await refusalKind(net, await pay(net, hub, user, 100n, START + 2), START + 2);
  // The Runtime discards such an input before its journal, so Activity has no row for this payment.
  expect(kind).toMatch(/^malformed-ingress:.*ACCOUNT_INPUT_FRAME_CHAIN_INVALID/);
  expect(balance(user, hub)).toBe(before);
  expect(user.events.slice(told)).toEqual([]);
  expectActive(net);
});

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
  // Savings are a row of Activity once they moved, for the person alone, and in the amount that moved.
  const settled = ({ events }: typeof user) => events.flatMap(({ eventName, data }) => eventName === 'LendingSettled' ? [[data['txType'], data['amount']]] : []);
  expect([settled(user), settled(hub)]).toEqual([[['lending_fund', 100n]], []]);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 30_103);
});

// Counterexample: LEFT keeps the forwarded lock that RIGHT signed and answers
// with a stale frame. If RIGHT dropped the lock here, it would refund the payer
// while LEFT still enforces that lock on chain with the secret.
test('a forwarded lock is refunded only with a proof of LEFT above it', async () => {
  const net = await openNet(true);
  const { hub, user, payer } = net;
  const before = balance(payer, hub);
  const stale = await propose(net, user, hub, [fundTx(net)], START + 1);
  const upstream = await propose(net, payer, hub, [await lockTx([payer, hub, user], TIMELOCK + 60_000, 110n, 100n)], START + 1);
  const forwarded = await deliver(net, upstream, START + 2);
  const lockProof = accountOf(hub, user).currentDisputeProofNonce!;
  const lockFrame = accountOf(hub, user).pendingFrame!;
  expect(frameTypes(lockFrame)).toEqual(['htlc_lock']);
  await settle(net, forwarded.filter(message => message.to === payer.id), START + 3);
  const deadAt = Number(lockFrame.accountTxs.flatMap(tx => tx.type === 'htlc_lock' ? [tx.data.timelock] : [])[0]);
  const refusal = await deliver(net, stale, deadAt + 1);
  expect([refusals(refusal).length, frames(refusal).map(frame => frame.stateHash)]).toEqual([1, [lockFrame.stateHash]]);
  expect(accountOf(hub, user).pendingFrame?.stateHash).toBe(lockFrame.stateHash);
  // The kept frame must not lend its Hanko to the newer proof.
  expect([accountOf(hub, user).currentDisputeHash, accountOf(hub, user).currentDisputeProofHanko]).toEqual([refusals(refusal)[0]!.hash, undefined]);
  expect(await deliver(net, stale, deadAt + 2)).toEqual(refusal);
  await wake(net, hub, deadAt + 3);
  expect(accountOf(payer, hub).state.locks.size).toBe(1);
  for (let wave = refusal, round = 0; wave.length > 0; round += 1) {
    expect(round).toBeLessThan(8);
    wave = await deliver(net, wave, deadAt + 4 + round);
    if (accountOf(hub, user).pendingFrame?.stateHash === lockFrame.stateHash) continue;
    expect(accountOf(hub, user).counterpartyDisputeProofNonce).toBeGreaterThan(lockProof);
  }
  expect([accountOf(payer, hub).state.locks.size, accountOf(user, hub).state.locks.size]).toEqual([0, 0]);
  expect([balance(payer, hub), balance(hub, payer)]).toEqual([before, -before]);
  expect(hub.replica.state.paybook.entries.size).toBe(0);
  expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
  expectConverged(net);
  await expectBothDirectionsPay(net, deadAt + 20);
});

test('RIGHT signs its frame again when LEFT has nothing left to propose', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const before = balance(user, hub);
  const sent = await announce(net);
  await pay(net, user, hub, 5n, START + 2);
  const refusal = await deliver(net, sent, LATE);
  const withdrawn = accountOf(user, hub).pendingFrame!;
  // The frame of LEFT is gone and its transactions with it.
  const [answer, payment] = refusal.flatMap(({ to, txs }) => txs.map(tx => ({ to, txs: [tx] })));
  await deliver(net, [answer!], LATE + 1);
  const { pendingFrame: _frame, pendingAccountInput: _input, ...idle } = accountOf(hub, user);
  putAccount(hub, user, { ...idle, mempool: [] });
  const above = await deliver(net, [payment!], LATE + 2);
  expect(refusals(above)).toHaveLength(1);
  expect(await deliver(net, [payment!], LATE + 2)).toEqual(above);
  const again = await deliver(net, above, LATE + 3);
  expect(frames(again).map(frameTypes)).toEqual([['direct_payment']]);
  expect(frames(again)[0]!.stateHash).not.toBe(withdrawn.stateHash);
  await settle(net, again, LATE + 4);
  expect(balance(user, hub)).toBe(before - 5n);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 5);
});

/** RIGHT refused a frame of LEFT and keeps its own payment, which now can never commit. */
const refusedAboveOwnPayment = async (sameNonce = false): Promise<{ net: Net; payment: AccountFrame; toLeft: Sent[]; ack: Sent[] }> => {
  const net = await openNet(false);
  const { hub, user } = net;
  await settle(net, await hubPolicy(net, 1n, START), START);
  const beforeOwnFrame = accountOf(hub, user);
  // One nonce lower, so that our refusal and our payment meet at one nonce.
  const last = Math.max(beforeOwnFrame.currentDisputeProofNonce!, beforeOwnFrame.counterpartyDisputeProofNonce!) - 1;
  if (sameNonce) putAccount(hub, user, {
    ...beforeOwnFrame, currentDisputeProofNonce: last, counterpartyDisputeProofNonce: last,
    proofHeader: { ...beforeOwnFrame.proofHeader, nextProofNonce: last + 1 },
  });
  const sent = toUser(net, await hubPolicy(net, 9n, START + 1));
  const own = await pay(net, user, hub, 5n, START + 2);
  // A lying LEFT signs both: its own frame, and an ACK as if it had none.
  const honest = accountOf(hub, user);
  putAccount(hub, user, beforeOwnFrame);
  const ack = await deliver(net, own, START + 3);
  expect(ack).toHaveLength(1);
  putAccount(hub, user, honest);
  const toLeft = await deliver(net, sent, LATE);
  const signed = accountOf(user, hub).pendingAccountInput;
  const paymentNonce = signed?.kind === 'ack_frame' ? signed.proposal.disputeHanko!.proofNonce : 0;
  expect(refusals(toLeft).map(proof => proof.proofNonce)).toEqual([paymentNonce + (sameNonce ? 0 : 1)]);
  return { net, payment: accountOf(user, hub).pendingFrame!, toLeft, ack };
};
/** LEFT won the height with a frame we cannot defend: we dispute and never commit it. */
const expectDisputedBelow = (account: AccountReplica, signed: AccountFrame): void =>
  expect([account.status, account.currentHeight]).toEqual(['disputed', signed.height - 1]);
const withAckProof = (sent: Sent[], disputeHanko?: AccountDisputeHanko): Sent[] => structuredClone(sent).map(({ to, txs }) => ({ to, txs: txs.map(tx => {
  if (tx.type !== 'accountInput' || tx.data.kind !== 'ack') throw new Error('TEST_ACK_REQUIRED');
  const { disputeHanko: _proof, ...ack } = tx.data.ack;
  return { ...tx, data: { ...tx.data, ack: { ...ack, ...(disputeHanko ? { disputeHanko } : {}) } } };
}) }));

// Counterexample: LEFT holds our newer Hanko for the old state. If we commit the
// payment now, LEFT disputes with the old state and our proof is the older one.
test.each([
  ['its own', false], ['no', false], ['an old-state', false], ['no', true], ['an old-state', true],
] as const)('an ACK with %s proof never commits a frame below our refusal (same nonce: %p)', async (kind, sameNonce) => {
  const { net, payment, toLeft, ack } = await refusedAboveOwnPayment(sameNonce);
  const { hub, user } = net;
  let forged = ack;
  if (kind === 'no') forged = withAckProof(ack);
  if (kind === 'an old-state') {
    await deliver(net, toLeft.slice(0, 1), LATE + 1);
    const { pendingFrame: _frame, pendingAccountInput: _input, ...idle } = accountOf(hub, user);
    putAccount(hub, user, { ...idle, mempool: [] });
    const [above] = refusals(await deliver(net, toLeft.slice(1), LATE + 1));
    forged = withAckProof(ack, above!);
  }
  const before = safeStringify(accountOf(user, hub));
  expect(await refusalKind(net, forged, LATE + 2)).toMatch(/^malformed-ingress:/);
  expect(safeStringify(accountOf(user, hub))).toBe(before);
  expect(accountOf(user, hub).pendingFrame?.stateHash).toBe(payment.stateHash);
});

// Counterexample: a policy frame changes no balance, so it may carry no proof.
// LEFT would replace our lock with it and still enforce the lock on chain.
test('a frame of LEFT without a proof never replaces our frame below a refusal', async () => {
  const { net, payment, toLeft } = await refusedAboveOwnPayment();
  const { hub, user } = net;
  const fresh = (await deliver(net, toLeft.slice(0, 1), LATE + 1)).filter(message => frames([message]).length > 0);
  expect(frames(fresh).map(frameTypes)).toEqual([['rebalance_policy']]);
  const stripped = structuredClone(fresh);
  for (const tx of stripped.flatMap(({ txs }) => txs)) {
    if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') delete tx.data.proposal.disputeHanko;
  }
  await deliver(net, stripped, LATE + 2);
  expectDisputedBelow(accountOf(user, hub), payment);
});

// Counterexample: LEFT copies the reveal that RIGHT just signed, so both frames
// have one proof body, and signs it no higher than the old state it already holds
// from us. After the timelock LEFT disputes with that old state and takes the lock.
test('LEFT never replaces our frame with the same state under a weaker proof', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const answer = await deliver(net, await propose(net, hub, user, [await lockTx([hub, user], TIMELOCK, 100n)], START), START);
  expect(frames(answer).map(frameTypes)).toEqual([['htlc_resolve']]);
  await deliver(net, onlyAck(answer), START);
  const oldState = accountOf(hub, user).counterpartyDisputeProofNonce!;
  const lock = accountOf(hub, user);
  putAccount(hub, user, {
    ...lock, currentDisputeProofNonce: oldState - 1, counterpartyDisputeProofNonce: oldState - 1,
    proofHeader: { ...lock.proofHeader, nextProofNonce: oldState },
  });
  const copy = await propose(net, hub, user, [revealTx], START + 2);
  expect(frames(copy).map(frameTypes)).toEqual([['htlc_resolve']]);
  const signed = accountOf(user, hub).pendingFrame!;
  await deliver(net, copy, START + 3);
  expectDisputedBelow(accountOf(user, hub), signed);
});

// Runtime may place every queued input of one peer in one Entity frame. A frame
// that is sent again and then withdrawn there must not stay the owed response.
test('a frame resent and withdrawn in one Entity frame leaves only the fresh one', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const before = balance(user, hub);
  const sent = await announce(net);
  await pay(net, user, hub, 5n, START + 2);
  const withdrawn = accountOf(user, hub).pendingFrame!;
  const refusal = inOneFrame(await deliver(net, sent, LATE));
  const above = await deliver(net, refusal, LATE + 1);
  expect(refusals(above)).toHaveLength(1);
  const again = await deliver(net, inOneFrame([...sent, ...sent, ...above.filter(({ txs }) => refusals([{ to: user.id, txs }]).length > 0)]), LATE + 2);
  expect(refusals(again)).toEqual(refusals(refusal));
  expect(frames(again).map(frameTypes)).toEqual([['direct_payment']]);
  expect(frames(again)[0]!.stateHash).not.toBe(withdrawn.stateHash);
  await settle(net, [...again, ...above], LATE + 3);
  expect(balance(user, hub)).toBe(before - 5n);
  expectConverged(net);
  await expectBothDirectionsPay(net, LATE + 4);
});

// An old copy is refused again. That must never take the nonce of a frame that
// the peer has signed in the meantime: neither proof would beat the other.
describe('an old copy between a refusal and the next frame', () => {
  const cross = async () => {
    const net = await openNet(false);
    const { hub, user } = net;
    const before = balance(user, hub);
    const old = await announce(net);
    const payment = await pay(net, user, hub, 5n, START + 2);
    const refusal = await deliver(net, old, LATE);
    const answer = await deliver(net, inOneFrame(refusal), LATE + 1);
    const finish = async (sent: readonly Sent[], timestamp: number): Promise<void> => {
      expectActive(net);
      await settle(net, sent, timestamp);
      expect(balance(user, hub)).toBe(before - 5n);
      expectConverged(net);
      await expectBothDirectionsPay(net, timestamp + 1);
    };
    return { net, old, payment, refusal, answer, finish };
  };
  const around = (copy: readonly Sent[], [refusal, frame]: readonly Sent[]): Sent[] => inOneFrame([refusal!, ...copy, frame!]);

  test('LEFT frame: RIGHT repeats its first refusal and signs nothing above it', async () => {
    const { net, old, refusal, answer, finish } = await cross();
    const sent = await deliver(net, around(old, answer), LATE + 2);
    expect(refusals(sent)).toEqual(refusals(refusal));
    await finish(sent, LATE + 3);
  });

  test('RIGHT frame: LEFT refuses the next one too and does not dispute', async () => {
    const { net, payment, answer, finish } = await cross();
    const later = LATE + 1 + 30_001;
    const again = await deliver(net, inOneFrame(answer), later);
    await finish(await deliver(net, around(payment, again), later + 1), later + 2);
  });
});

describe('RIGHT waits with a settlement Hanko in its frame and gets a late frame of LEFT', () => {
  const withStep = async (step: { settlementHash?: string }) => {
    const net = await openNet(false);
    const { hub, user } = net;
    const sent = await announce(net);
    await pay(net, user, hub, 5n, START + 2);
    const account = accountOf(user, hub);
    putAccount(user, hub, { ...account, pendingFrame: { ...account.pendingFrame!, accountTxs: [{ type: 'settle_transition', data: {
      kind: 'hanko', revision: 1, workspaceHash: `0x${'11'.repeat(32)}`, settlementNonce: account.currentDisputeProofNonce!, ...step,
    } } as unknown as AccountTx] } });
    return { net, sent };
  };

  // Counterexample: LEFT submits the settlement and then disputes with the old
  // balances that RIGHT signed above it.
  test('RIGHT never signs the old state above its own settlement Hanko', async () => {
    const { net, sent } = await withStep({ settlementHash: `0x${'22'.repeat(32)}` });
    const before = safeStringify(accountOf(net.user, net.hub));
    expect(await refusalKind(net, sent, LATE)).toMatch(/^malformed-ingress:.*ACCOUNT_INPUT_FRAME_DEADLINE_INVALID/);
    expect(safeStringify(accountOf(net.user, net.hub))).toBe(before);
  });

  // The first step hands over nothing to submit. Without an answer both sides wait for ever.
  // settlement-after-refusal-chain.test.ts takes every paper of this case to the contract.
  test('RIGHT refuses above the dispute proof that its first step carries', async () => {
    const { net, sent } = await withStep({});
    const own = accountOf(net.user, net.hub).currentDisputeProofNonce!;
    expect(refusals(await deliver(net, sent, LATE)).map(({ proofNonce }) => proofNonce)).toEqual([own + 2]);
  });
});

const forgeProof = async (
  { env }: Net, from: Party, to: Party, proofBodyHash: string, proofNonce: number, proposerIsLeft: boolean,
): Promise<AccountDisputeHanko> => {
  const { state } = accountOf(from, to);
  const hash = createDisputeProofHashWithNonce(state, proofBodyHash, state.domain, proofNonce, proposerIsLeft);
  const [hanko] = await signEntityHashes(env, from.id, from.signer, [hash]);
  return { hanko: hanko!, hash, proofBodyHash, proofNonce, proposerIsLeft };
};
const standalone = (from: Party, to: Party, disputeHanko: AccountDisputeHanko): Sent[] => {
  const { state: { domain, disputeConfig, watchSeed } } = accountOf(from, to);
  return [{ to: to.id, txs: [{ type: 'accountInput', data: {
    kind: 'dispute', fromEntityId: from.id, toEntityId: to.id, domain, disputeConfig, watchSeed, disputeHanko,
  } }] }];
};

// Counterexample: a peer signs the committed state at the last nonce. We can
// answer once; the next frame, sent without any proof, halts our Runtime.
test('a peer cannot spend the nonces of its Account with one proof', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const { currentDisputeProofBodyHash: body } = accountOf(hub, user);
  for (const nonce of [Number.MAX_SAFE_INTEGER - 3, 5_000]) {
    const before = safeStringify(accountOf(hub, user));
    expect(await refusalKind(net, standalone(user, hub, await forgeProof(net, user, hub, body!, nonce, false)), START + 1))
      .toMatch(/^malformed-ingress:.*DISPUTE_HANKO_NONCE_SKIPS_AHEAD/);
    expect(safeStringify(accountOf(hub, user))).toBe(before);
  }
  await expectBothDirectionsPay(net, START + 2);
});

// Counterexample: the peer refuses F, then signs the state of the dropped F. We
// stored that as our exit proof, so a later frame that reaches the same state
// could commit below our own Hanko on the old one.
test('a proof of a dropped frame never replaces the proof of the committed state', async () => {
  const net = await openNet(true);
  const { hub, user } = net;
  const sent = await propose(net, user, hub, [fundTx(net)], START + 1);
  const { pendingFrame: _frame, pendingAccountInput: _input, ...proposed } = accountOf(user, hub);
  const [refusal] = refusals(await deliver(net, sent, LATE));
  expect(refusal!.proofBodyHash).not.toBe(proposed.currentDisputeProofBodyHash!);
  // The user has withdrawn F and proposes nothing new yet.
  putAccount(user, hub, { ...proposed, mempool: [], counterpartyDisputeProofHanko: refusal!.hanko!, counterpartyDisputeHash: refusal!.hash,
    counterpartyDisputeProofNonce: refusal!.proofNonce, counterpartyDisputeProofBodyHash: refusal!.proofBodyHash, counterpartyDisputeProofProposerIsLeft: refusal!.proposerIsLeft });
  const before = safeStringify(accountOf(user, hub));
  const dropped = standalone(hub, user, await forgeProof(net, hub, user, proposed.currentDisputeProofBodyHash!, refusal!.proofNonce + 1, false));
  expect(await refusalKind(net, dropped, LATE + 1)).toMatch(/^malformed-ingress:.*DISPUTE_HANKO_PROOFBODY_MISMATCH/);
  expect(safeStringify(accountOf(user, hub))).toBe(before);
});

// Counterexample: RIGHT loses a collision to LEFT at nonce N and holds LEFT's
// proof (N, LEFT), which beats its own dropped (N, RIGHT). LEFT then signs the
// same state as (N, RIGHT). Stored, that one no longer beats the dropped frame.
test('a frame whose proof names the other side as its proposer is refused', async () => {
  const net = await openNet(false);
  const { hub, user } = net;
  const sent = toUser(net, await hubPolicy(net, 1n, START + 1));
  const before = safeStringify(accountOf(user, hub));
  for (const { data } of sent.flatMap(({ txs }) => txs.filter(tx => tx.type === 'accountInput'))) {
    if (data.kind !== 'ack_frame') throw new Error('TEST_FRAME_EXPECTED');
    const { proofBodyHash, proofNonce } = data.proposal.disputeHanko!;
    const forged = { ...data, proposal: { ...data.proposal, disputeHanko: await forgeProof(net, hub, user, proofBodyHash, proofNonce, false) } };
    expect(await refusalKind(net, [{ to: user.id, txs: [{ type: 'accountInput', data: forged }] }], START + 2))
      .toMatch(/^malformed-ingress:.*DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH/);
  }
  expect(safeStringify(accountOf(user, hub))).toBe(before);
  await settle(net, sent, START + 3);
  await expectBothDirectionsPay(net, START + 4);
});

test('an opening frame holds nothing a clock can refuse, so an offline peer can open later', async () => {
  const base = await openNet(true);
  const { env, hub } = base;
  await hubPolicy(base, 1n, START);
  const guest: Party = createParty(env, '4');
  const net: Net = { ...base, user: guest };
  const sent = toUser(net, await local(env, hub, [{ type: 'openAccount', data: {
    targetEntityId: guest.id, tokenId: 1, creditAmount: 1_000n,
    disputeConfig: defaultAccountDisputeConfig(),
  } }], START + 1));
  expect(new Set(frames(sent).flatMap(frameTypes))).toEqual(new Set(['add_delta', 'set_credit_limit']));
  await settle(net, sent, START + DAY);
  expect(heights(net)).toEqual([2, 2]);
  expect(accountOf(guest, hub).state.rebalanceFeePolicies?.size).toBeGreaterThan(0);
  expectConverged(net);
});

describe.each(SIDES)('local USD credit-policy refusal and repayment for a $side user', ({ userIsLeft }) => {
  const DEBT_PAY = 20_101n; // Spends user's 20_001n collateral in openNet plus 100n debt.

  test.each([{ reload: false }, { reload: true }])(
    'refuses duplicate over-cap debt and settles repayment once (reload=$reload)',
    async ({ reload }) => {
      const debt = 1_000_000n;
      const tokenHardLimits = { 1: 10n * debt };
      const net = await openNet(userIsLeft);
      const { env, hub, user } = net;
      await settle(net, await local(env, hub, [{
        type: 'setAccountCreditPolicy',
        data: { counterpartyEntityId: user.id, usdCreditLimitMinor: debt, tokenHardLimits },
      }], START), START);
      const position = () => deriveDelta(accountOf(user, hub).state.deltas.get(1)!, userIsLeft);
      const collateral = position().outCollateral;
      const afterCollateral = balance(user, hub) - collateral;
      await settle(net, await pay(net, user, hub, collateral + debt, START + 1), START + 1);
      expect(position().inOwnCredit).toBe(debt);
      const paid = accountOf(hub, user).currentFrame;
      await settle(net, await local(env, hub, [{
        type: 'setAccountCreditPolicy',
        data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 0n, tokenHardLimits },
      }], START + 2), START + 2);
      if (reload) {
        restart(hub, user);
        restart(user, hub);
      }
      const sent = await pay(net, user, hub, 1n, START + 3);
      const known = activityOf(hub, sent);
      expect(known).toContainEqual(['direct_payment', `${collateral + debt}`]);
      const refused = await deliver(net, sent, START + 4);
      expect(refusals(refused)).toHaveLength(1);
      expect(await deliver(net, sent, START + 5)).toEqual(refused);
      expect(activityOf(hub, sent)).toEqual(known);
      expect(accountOf(hub, user).currentFrame.stateHash).toBe(paid.stateHash);
      // Repeated refusal + withdrawal must evict the over-cap intent without re-queueing
      // (RIGHT retries once in case LEFT answered an earlier nonce via isBelowRefusal).
      await settle(net, refused, START + 6);
      expect(accountOf(user, hub).pendingFrame).toBeUndefined();
      expect(accountOf(user, hub).mempool).toEqual([]);
      expect(accountOf(user, hub).currentFrame.stateHash).toBe(paid.stateHash);
      expect(position().inOwnCredit).toBe(debt);
      const repayment = await pay(net, hub, user, debt, START + 7);
      await settle(net, repayment, START + 7);
      await settle(net, repayment, START + 8);
      expect(activityOf(user, repayment).filter(([, amount]) => amount === `${debt}`)).toEqual([['direct_payment', `${debt}`]]);
      expect(position().inOwnCredit).toBe(0n);
      expect([balance(user, hub), balance(hub, user)]).toEqual([afterCollateral, -afterCollateral]);
      expect(heights(net)).toEqual([paid.height + 1, paid.height + 1]);
      expectConverged(net);
    },
  );

  test('refuses over-cap HTLC lock without requeue and clears pending state', async () => {
    const net = await openNet(userIsLeft);
    const { env, hub, user } = net;
    await settle(net, await local(env, hub, [{
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 100n, tokenHardLimits: { 1: 1_000n } },
    }], START), START);
    await settle(net, await pay(net, user, hub, DEBT_PAY, START + 1), START + 1);
    const paid = accountOf(hub, user).currentFrame;
    await settle(net, await local(env, hub, [{
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 0n, tokenHardLimits: { 1: 1_000n } },
    }], START + 2), START + 2);
    const locked = await propose(net, user, hub, [await lockTx([user, hub], TIMELOCK, 1n)], START + 3);
    const known = activityOf(hub, locked);
    const refused = await deliver(net, locked, START + 4);
    expect(refusals(refused)).toHaveLength(1);
    // The payee would otherwise wait for ever for a payment that its own limit refused.
    expect(activityOf(hub, locked)).toEqual(known);
    await settle(net, refused, START + 5);
    expect(accountOf(user, hub).pendingFrame).toBeUndefined();
    expect(accountOf(user, hub).mempool).toEqual([]);
    expect(accountOf(user, hub).currentFrame.stateHash).toBe(paid.stateHash);
    expectConverged(net);
  });

  test('preserves a committed ACK when the bundled proposal is rejected by the local credit policy', async () => {
    const net = await openNet(userIsLeft);
    const { env, hub, user } = net;
    await settle(net, await local(env, hub, [{
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 100n, tokenHardLimits: { 1: 1_000n } },
    }], START), START);
    await settle(net, await pay(net, user, hub, DEBT_PAY, START + 1), START + 1);
    await settle(net, await local(env, hub, [{
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 0n, tokenHardLimits: { 1: 1_000n } },
    }], START + 2), START + 2);
    const repayment = await pay(net, hub, user, 100n, START + 3);
    const userAttempt = await pay(net, user, hub, 1n, START + 3);
    // Deliver both in opposite orders so collision + bundled ack_frame both fire cleanly.
    const hubWave = userIsLeft ? await deliver(net, userAttempt, START + 4) : await deliver(net, repayment, START + 4);
    await settle(net, userIsLeft ? [...repayment, ...hubWave] : [...userAttempt, ...hubWave], START + 5);
    expectConverged(net);
    expect(accountOf(hub, user).currentHeight).toBe(accountOf(user, hub).currentHeight);
  });

  test('mixed frame breaching local credit policy evicts only credit tx and preserves add_delta', async () => {
    const net = await openNet(userIsLeft);
    const { env, hub, user } = net;
    await settle(net, await local(env, hub, [{
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 100n, tokenHardLimits: { 1: 1_000n } },
    }], START), START);
    await settle(net, await pay(net, user, hub, DEBT_PAY, START + 1), START + 1);
    const paid = accountOf(hub, user).currentFrame;
    await settle(net, await local(env, hub, [{
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: user.id, usdCreditLimitMinor: 0n, tokenHardLimits: { 1: 1_000n } },
    }], START + 2), START + 2);
    const addDeltaTx: AccountTx = { type: 'add_delta', data: { tokenId: 2 } };
    const overCapPay: AccountTx = {
      type: 'direct_payment',
      data: { tokenId: 1, amount: 1n, route: [hub.id], fromEntityId: user.id, toEntityId: hub.id, deliveryMode: 'direct' },
    };
    const mixed = await propose(net, user, hub, [addDeltaTx, overCapPay], START + 3);
    const refused = await deliver(net, mixed, START + 4);
    expect(refusals(refused)).toHaveLength(1);
    await settle(net, refused, START + 5);
    expect(accountOf(user, hub).state.deltas.has(2)).toBe(true);
    expect(accountOf(hub, user).state.deltas.has(2)).toBe(true);
    expect(accountOf(user, hub).currentHeight).toBeGreaterThan(paid.height);
    expect(accountOf(user, hub).mempool).toEqual([]);
    expectConverged(net);
  });
});

/**
 * Recovery drill: a Hub has lost its store and starts from a copy that is some Account frames old. No message brings
 * the later frames back, and the Hub cannot know that it has signed them. So it signs a second state at a height and a
 * proof nonce that it has used before. That is why the runbook forbids to serve from such a copy. What holds even then:
 * the user keeps the newer state, nobody halts, and the chain prefers the newer state.
 */
describe.each(SIDES)('a Hub that serves from an older copy of its store, with a $side user', ({ userIsLeft }) => {
  test.each([{ newer: 1 }, { newer: 2 }])('$newer frames behind, it cannot take a newer state from the user', async ({ newer }) => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer, env } = net;
    const copy = storedAccount(hub, user);
    const signedByHub = () => {
      const { pendingFrame, currentDisputeProofNonce, currentDisputeProofBodyHash } = accountOf(hub, user);
      if (!pendingFrame) throw new Error('TEST_HUB_FRAME_MISSING');
      return { height: pendingFrame.height, hash: pendingFrame.stateHash, nonce: currentDisputeProofNonce, body: currentDisputeProofBodyHash };
    };
    const signed: ReturnType<typeof signedByHub>[] = [];
    for (let index = 1; index <= newer; index += 1) {
      const sent = await pay(net, hub, user, 10n, START + index);
      signed.push(signedByHub());
      await settle(net, sent, START + index);
    }
    const [height] = heights(net);
    const now = START + 100;
    putAccount(hub, user, copy);
    expect(heights(net)).toEqual([height - newer, height]);

    const second = await pay(net, hub, user, 20n, now);
    const [first] = signed;
    const again = signedByHub();
    expect([again.height, again.nonce]).toEqual([first!.height, first!.nonce]);
    expect([again.hash === first!.hash, again.body === first!.body]).toEqual([false, false]);

    // The user neither signs the second state nor loses the newer one.
    const kept = safeStringify(accountOf(user, hub));
    expect(await refusalKind(net, second, now)).toMatch(/^(?:applied$|malformed-ingress:.*ACCOUNT_INPUT_FRAME_CHAIN_INVALID)/);
    expect(safeStringify(accountOf(user, hub))).toBe(kept);

    // The Hub starts a dispute with the newest proof that its copy holds. The user answers with the newer state.
    const account = { ...accountOf(user, hub) };
    account.activeDispute = {
      startedByLeft: !userIsLeft, initialNonce: copy.counterpartyDisputeProofNonce!,
      initialProposerIsLeft: copy.counterpartyDisputeProofProposerIsLeft!, initialProofbodyHash: copy.counterpartyDisputeProofBodyHash!,
      jNonce: 0, disputeTimeout: now + DAY, disputeStartTimestamp: now, starterInitialArguments: '0x', starterCounterArguments: '0x',
      starterCounterProofbodyHash: `0x${'00'.repeat(32)}`, observedOnChain: true, finalizeQueued: false,
    };
    const { state } = user.replica;
    expect(selectFinalProof(state, state, account, hub.id, env)).toMatchObject({
      shouldUseCounterProof: true, finalNonce: signed.at(-1)!.nonce, finalProofbodyHash: signed.at(-1)!.body,
    });

    // The user's next frame is refused alone: the Hub runs on and its other Accounts still pay.
    const fromUser = await pay(net, user, hub, 5n, now + 1);
    const held = safeStringify(accountOf(hub, user));
    expect(await refusalKind(net, fromUser, now + 1)).toMatch(/^malformed-ingress:.*ACCOUNT_INPUT_/);
    expect(safeStringify(accountOf(hub, user))).toBe(held);
    const before = balance(hub, payer);
    await settle(net, await pay(net, payer, hub, 3n, now + 2), now + 2);
    expect([balance(hub, payer), balance(payer, hub)]).toEqual([before + 3n, -before - 3n]);
  });
});
