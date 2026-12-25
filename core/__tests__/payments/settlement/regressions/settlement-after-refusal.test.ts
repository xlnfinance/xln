/**
 * A Hub signs the first step of a settlement while the user waits for the answer to a frame that the
 * Hub refuses. The first step hands over no money, so it must not silence the refusal.
 */
import { expect, test } from 'bun:test';
import type { AccountTx } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';
import { signAccountFrame } from '../../../../account/crypto';
import { buildQuorumHanko } from '../../../../hanko/signing';
import { safeStringify } from '../../../../protocol/serialization';
import {
  accountOf, deliver, expectActive, local, type Net, openNet, type Party, pay, propose, restart, type Sent, settle, START,
} from '../../../helpers/consensus/entity-net';

const LATE = START + 600_000;

const fund = ({ user, hub }: Net): AccountTx => ({ type: 'lending_fund', data: {
  positionId: 'lend-1111111111111111', lenderEntityId: user.id, hubEntityId: hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
} });
const proposeSettlement = (signer: Party, executorIsLeft: boolean): EntityTx => ({ type: 'settle_propose', data: {
  counterpartyEntityId: signer.id, executorIsLeft,
  ops: [{ type: 'rawDiff', tokenId: 1, leftDiff: 4n, rightDiff: -4n, collateralDiff: 0n, ondeltaDiff: 0n }],
} });
const approve = (party: Party, peer: Party): EntityTx => ({ type: 'settle_approve', data: {
  counterpartyEntityId: peer.id, workspaceHash: accountOf(party, peer).state.settlementWorkspace!.workspaceHash,
} });
// `expect(promise).rejects` waits inside the call. If the test goes on from the reply of a crypto worker,
// Bun hands over no further reply of that worker until the call returns, so the wait never ends.
const refusalOf = (sent: Promise<unknown>): Promise<string> => sent.then(() => 'delivered', String);
const message = (timestamp: number): EntityTx => ({ type: 'chatMessage', data: { message: 'wake', timestamp } });

/** The reconnect of one device: it sends again what waits for an answer. */
const back = (net: Net, party: Party, peer: Party, at: number): Promise<Sent[]> => deliver(net, [{ to: party.id, txs: [{
  type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: party.signer, counterparties: [peer.id] },
}] }], at);

/** The numbers of the refusals in these messages. */
const refusals = (sent: readonly Sent[]): number[] => sent.flatMap(({ txs }) => txs.flatMap(tx =>
  tx.type === 'accountInput' && tx.data.kind === 'dispute' ? [tx.data.disputeHanko.proofNonce] : []));

const refusedFrames = {
  /** Signed again with the time of now, and then taken. */
  'a late deposit': async (net: Net) => propose(net, net.user, net.hub, [fund(net)], START + 1_001),
  /** Signed once more and then dropped for good. */
  'a deposit at an old rate': async (net: Net) => {
    const sent = await propose(net, net.user, net.hub, [fund(net)], START + 1_001);
    const [terms] = net.hub.replica.state.lending!.terms!.values();
    await local(net.env, net.hub, [{ type: 'lendingSetTerms', data: { ...terms!, savingsInterestBps: 400 } }], START + 1_002);
    return sent;
  },
  /** Dropped for good at once: LEFT sends nothing back. */
  'a payment above the credit limit': async (net: Net) => {
    const limit = (usdCreditLimitMinor: bigint): EntityTx => ({ type: 'setAccountCreditPolicy', data: {
      counterpartyEntityId: net.user.id, usdCreditLimitMinor, tokenHardLimits: { 1: 1_000n },
    } });
    await settle(net, await local(net.env, net.hub, [limit(100n)], START + 1_001), START + 1_001);
    await settle(net, await pay(net, net.user, net.hub, 20_101n, START + 1_001), START + 1_001);
    await settle(net, await local(net.env, net.hub, [limit(0n)], START + 1_002), START + 1_002);
    return pay(net, net.user, net.hub, 1n, START + 1_002);
  },
};
type Frame = keyof typeof refusedFrames;
const frames = Object.keys(refusedFrames) as Frame[];
const arrivals = ['refused before the Hub signs', 'late, after the Hub signed'] as const;
const works = ['a settlement', 'a payment'] as const;

/** The user waits for `frame`, and its refusal is lost, or the frame itself comes late. The Hub signs a frame of its own. */
const open = async (userIsLeft: boolean, frame: Frame, arrival: typeof arrivals[number], work: typeof works[number], hubSignsHead = false, sharedHub = false) => {
  const net = await openNet(userIsLeft, undefined, sharedHub);
  const { hub, user } = net;
  const at = START + 1_000;
  await settle(net, await local(net.env, user, [proposeSettlement(hub, userIsLeft)], at), at);
  // The Hub proposes the head itself, so it holds no ACK of it. A dropped frame then took its Hanko of the head.
  if (hubSignsHead) await settle(net, await pay(net, hub, user, 1n, at + 1), at + 1);
  const sent = await refusedFrames[frame](net);
  const lost = arrival === arrivals[0] ? await deliver(net, sent, LATE) : [];
  // The signature of the Entity is in the queue after the approval, and leaves with the next step.
  const own = work === 'a payment' ? await pay(net, hub, user, 5n, LATE + 1) : [
    ...await local(net.env, hub, [approve(hub, user)], LATE + 1),
    ...await local(net.env, hub, [message(LATE + 2)], LATE + 2),
  ];
  expect(accountOf(hub, user).pendingFrame).toBeDefined();
  return { net, sent, lost, own };
};

/** Nothing waits, nobody disputes, and the settlement or the next payments go through. */
const expectBothGoOn = async (net: Net, work: typeof works[number], at: number): Promise<void> => {
  const { hub, user, env } = net;
  for (const party of [hub, user]) await settle(net, await local(env, party, [message(at)], at), at);
  expectActive(net);
  const [one, other] = [accountOf(hub, user), accountOf(user, hub)];
  expect([one.pendingFrame, other.pendingFrame]).toEqual([undefined, undefined]);
  // A signed settlement holds all other work back until it ends.
  if (work === 'a payment') expect([one.mempool.length, other.mempool.length]).toEqual([0, 0]);
  expect(one.currentFrame.stateHash).toBe(other.currentFrame.stateHash);
  expect(one.state.settlementWorkspace).toEqual(other.state.settlementWorkspace!);
  if (work === 'a settlement') expect(one.state.settlementWorkspace?.nonceAtSign).toBeDefined();
  else await settle(net, await pay(net, hub, user, 7n, at + 1), at + 1);
  expectActive(net);
};

const cases = frames.flatMap(frame => arrivals.flatMap(arrival => works.flatMap(work =>
  (['user', 'hub'] as const).flatMap(first => ([undefined, 'user', 'hub'] as const).map(restarted => ({ frame, arrival, work, first, restarted }))))));

test.each(cases)('both sides go on after a LEFT user reconnects: %o', async ({ frame, arrival, work, first, restarted }) => {
  const { net, own } = await open(true, frame, arrival, work);
  const { hub, user } = net;
  // LEFT waits for its own frame and passes over that of the Hub.
  await settle(net, own, LATE + 3);
  if (restarted === 'user') restart(user, hub);
  if (restarted === 'hub') restart(hub, user);
  const [one, other] = first === 'user' ? [user, hub] : [hub, user];
  await settle(net, await back(net, one, other, LATE + 10), LATE + 11);
  await settle(net, await back(net, other, one, LATE + 20), LATE + 21);
  await expectBothGoOn(net, work, LATE + 30);
}, 60_000);

// The Hub is LEFT: its frame reaches a user that still waits, and carries the refusal that was lost.
test.each(frames.flatMap(frame => arrivals.flatMap(arrival => works.flatMap(work => [false, true].flatMap(hubSignsHead =>
  ([undefined, 'user', 'hub'] as const).map(restarted => ({ frame, arrival, work, hubSignsHead, restarted })))))))('a RIGHT user takes the next frame of the Hub after a lost answer: %o', async ({ frame, arrival, work, hubSignsHead, restarted }) => {
  const { net, own } = await open(false, frame, arrival, work, hubSignsHead);
  const { hub, user } = net;
  if (restarted === 'user') restart(user, hub);
  if (restarted === 'hub') restart(hub, user);
  await settle(net, own, LATE + 3);
  expectActive(net);
  await expectBothGoOn(net, work, LATE + 30);
}, 60_000);

test.each(frames.flatMap(frame => arrivals.map(arrival => ({ frame, arrival }))))('repeats get one answer each and raise no number: %o', async ({ frame, arrival }) => {
  const { net, sent, lost } = await open(true, frame, arrival, 'a settlement');
  const account = () => accountOf(net.hub, net.user);
  const { proofNonce } = account().pendingAccountInput!.proposal.disputeHanko!;
  const answers: Sent[][] = [];
  const numbers: unknown[] = [];
  for (let repeat = 0; repeat < 4; repeat += 1) {
    answers.push(await deliver(net, sent, LATE + 10 + repeat));
    numbers.push([account().currentDisputeProofNonce, account().proofHeader.nextProofNonce]);
  }
  expect(answers.map(refusals)).toEqual(Array(4).fill([refusals(answers[0]!)[0]!]));
  expect(numbers).toEqual(Array(4).fill(numbers[0]));
  if (lost.length > 0) {
    // The refusal from before the step, byte for byte, and the step still stands above it.
    const refusalOf = (messages: readonly Sent[]) => messages.flatMap(({ txs }) => txs.filter(tx => tx.type === 'accountInput' && tx.data.kind === 'dispute'));
    expect(refusalOf(answers[0]!)).toEqual(refusalOf(lost));
    expect(account().currentDisputeProofNonce).toBe(proofNonce);
  } else {
    // Above the dispute proof that the step itself carries.
    const [step] = account().pendingFrame!.accountTxs;
    const own = step?.type === 'settle_transition' && step.data.kind === 'hanko' ? step.data.postProof.nonce : NaN;
    expect(refusals(answers[0]!)).toEqual([own + 1]);
  }
}, 60_000);

// The refused frame and the next committed frame share one height and one parent. So once another frame commits,
// no copy of the refused one is judged again, and one number never signs two states.
test.each(frames.flatMap(frame => [false, true].flatMap(userIsLeft => [false, true].map(restarted => ({ frame, userIsLeft, restarted })))))(
  'a copy that comes after the next commit gets no second refusal: %o', async ({ frame, userIsLeft, restarted }) => {
    const { net, sent, lost, own } = await open(userIsLeft, frame, arrivals[0], 'a payment');
    const { hub, user, env } = net;
    const parent = accountOf(hub, user).currentHeight;
    // The user drops its frame. RIGHT then takes the payment that the Hub signed above its refusal. LEFT signs its
    // deposit again at the same height and wins, or takes the payment too when its frame ended for good.
    const again = await deliver(net, lost, LATE + 2);
    const [pending] = own.flatMap(({ txs }) => txs.flatMap(tx => tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data.proposal.frame] : []));
    await settle(net, [...again, ...await deliver(net, own, LATE + 3)], LATE + 3);
    await settle(net, await local(env, user, [message(LATE + 4)], LATE + 4), LATE + 4);
    expect(accountOf(hub, user).currentHeight).toBeGreaterThan(parent);
    expect(pending?.height).toBe(parent + 1);
    if (restarted) restart(hub, user);
    const before = safeStringify(accountOf(hub, user));
    for (const at of [LATE + 5, LATE + 6]) {
      const answer = await deliver(net, sent, at).catch((error: Error) => {
        expect(error.message).toMatch(/Frame chain broken/);
        return [] as Sent[];
      });
      expect(refusals(answer)).toEqual([]);
      expect(safeStringify(accountOf(hub, user))).toBe(before);
    }
    await expectBothGoOn(net, 'a payment', LATE + 30);
  }, 60_000);

test('an old proof beside a new late frame gets no answer, because its number already signed another state', async () => {
  const net = await openNet(true);
  const { hub, user } = net;
  const terms = (policyVersion: number): AccountTx =>
    ({ type: 'rebalance_policy', data: { tokenId: 1, policyVersion, baseFee: BigInt(policyVersion ** 2), liquidityFeeBps: 0n, gasFee: 0n, noticePeriodSeconds: 86_400 } });
  const proposalOf = (sent: readonly Sent[]) => sent.flatMap(({ txs }) => txs.flatMap(tx =>
    tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data.proposal] : []))[0]!;
  await settle(net, await propose(net, user, hub, [terms(1)], START + 1), START + 1);
  const stale = await propose(net, user, hub, [terms(2)], START + 2);
  const lost = await deliver(net, stale, LATE);
  expect(refusals(lost)).toEqual([proposalOf(stale).disputeHanko!.proofNonce + 1]);
  // The Hub pays above its refusal, so the state changes. LEFT signs its terms again, and they come late too.
  const own = await pay(net, hub, user, 5n, LATE + 1);
  const again = await deliver(net, lost, LATE + 2);
  await settle(net, [...again, ...await deliver(net, own, LATE + 3)], LATE + 3);
  await settle(net, await local(net.env, hub, [message(LATE + 4)], LATE + 4), LATE + 4);
  const late = await propose(net, user, hub, [terms(3)], LATE + 5);
  const old = proposalOf(stale).disputeHanko!;
  const forged = late.map(({ to, txs }) => ({ to, txs: txs.map((tx): EntityTx =>
    tx.type === 'accountInput' && tx.data.kind === 'ack_frame'
      ? { ...tx, data: { ...tx.data, proposal: { ...tx.data.proposal, disputeHanko: old } } } : tx) }));
  const before = safeStringify(accountOf(hub, user));
  expect(await refusalOf(deliver(net, forged, LATE + 600_000))).toContain('REBALANCE_POLICY_NOTICE_TOO_SHORT');
  expect(safeStringify(accountOf(hub, user))).toBe(before);
  // The honest message with the same frame still gets its refusal.
  expect(refusals(await deliver(net, late, LATE + 600_000))).toEqual([proposalOf(late).disputeHanko!.proofNonce + 1]);
}, 60_000);

/** The Hub's message with another Hanko in the ACK of its frame. */
const withHeadHanko = (sent: readonly Sent[], frameHanko: string): Sent[] => sent.map(message => ({ ...message, txs: message.txs.map(tx =>
  tx.type === 'accountInput' && tx.data.kind === 'ack_frame' && tx.data.ack ? { ...tx, data: { ...tx.data, ack: { ...tx.data.ack, frameHanko } } } : tx) }));

// The user holds the Hanko of the first quorum. The Hub signs the head once more, and other seats may answer.
test('the ACK of a refusal may come from another quorum of the same board, but only for the committed head', async () => {
  const { net, own } = await open(false, 'a late deposit', 'refused before the Hub signs', 'a settlement', true, true);
  const { env, hub, user } = net;
  const { config } = hub.replica.state;
  const byOthers = async (hash: string) => buildQuorumHanko(env, hub.id, hash, await Promise.all(config.validators.slice(1).map(async signerId => ({
    signerId, signature: await signAccountFrame(env, signerId, hash),
  }))), config, hub.replica.state);
  const { currentFrame, pendingFrame, counterpartyFrameHanko } = accountOf(user, hub);
  const before = safeStringify(accountOf(user, hub));
  for (const hash of [currentFrame.prevFrameHash, pendingFrame!.stateHash, accountOf(hub, user).pendingFrame!.stateHash]) {
    const other = await byOthers(hash);
    expect(await refusalOf(deliver(net, withHeadHanko(own, other), LATE + 3))).toContain('ACK current Hanko invalid');
    expect(safeStringify(accountOf(user, hub))).toBe(before);
  }
  const again = await byOthers(currentFrame.stateHash);
  expect(again).not.toBe(counterpartyFrameHanko!);
  await settle(net, withHeadHanko(own, again), LATE + 3);
  await expectBothGoOn(net, 'a settlement', LATE + 30);
}, 60_000);

// Alone, a refusal of a young frame waits for the next resend: signed again at once, it would be refused again.
// The settlement of the Hub cannot wait, because it counts from that refusal.
test('a refusal between two clocks that disagree does not end in a dispute over the next settlement', async () => {
  const net = await openNet(false);
  const { env, hub, user } = net;
  await settle(net, await local(env, user, [proposeSettlement(hub, false)], START + 1), START + 1);
  const terms = (policyVersion: number, baseFee: bigint): AccountTx =>
    ({ type: 'rebalance_policy', data: { tokenId: 1, policyVersion, baseFee, liquidityFeeBps: 0n, gasFee: 0n, noticePeriodSeconds: 86_400 } });
  await settle(net, await propose(net, user, hub, [terms(1, 1n)], START + 1), START + 1);
  // The clock of the user is 25 s behind and its message took 6 s: 31 s old to the Hub, 6 s old to the user.
  const behind = START + 6_002;
  const hubNow = behind + 25_000;
  const refusal = await deliver(net, await propose(net, user, hub, [terms(2, 9n)], START + 2), hubNow);
  expect(refusals(refusal)).toHaveLength(1);
  await settle(net, refusal, behind);
  const refused = accountOf(user, hub).pendingFrame;
  expect(refused?.accountTxs).toEqual([terms(2, 9n)]);
  const step = [...await local(env, hub, [approve(hub, user)], hubNow + 1), ...await local(env, hub, [message(hubNow + 2)], hubNow + 2)];
  const answer = await deliver(net, step, behind + 1);
  expectActive(net);
  // The refused frame ended, and the frame of the Hub took its height.
  expect(accountOf(user, hub).currentFrame.accountTxs.map(tx => tx.type)).toEqual(['settle_transition']);
  expect(accountOf(user, hub).pendingFrame?.stateHash).not.toBe(refused!.stateHash);
  await settle(net, answer, hubNow + 3);
  await expectBothGoOn(net, 'a settlement', LATE + 30);
}, 60_000);

test('a refusal stands when the frame that carries it is rejected, and the frame commits on its next arrival', async () => {
  const { net, own } = await open(false, 'a late deposit', 'refused before the Hub signs', 'a settlement');
  const { hub, user } = net;
  const refused = accountOf(user, hub).pendingFrame!.stateHash;
  const height = accountOf(user, hub).currentHeight;
  // Signed 31 s ahead of the user's clock: too early to judge the frame, not the refusal.
  const early = Math.max(...own.flatMap(({ txs }) => txs.flatMap(tx =>
    tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data.proposal.frame.timestamp] : []))) - 31_000;
  const answer = await deliver(net, own, early);
  expectActive(net);
  expect(accountOf(user, hub).currentHeight).toBe(height);
  expect(accountOf(user, hub).pendingFrame?.stateHash).not.toBe(refused);
  await settle(net, answer, LATE + 3);
  await settle(net, own, LATE + 4);
  await expectBothGoOn(net, 'a settlement', LATE + 30);
}, 60_000);
