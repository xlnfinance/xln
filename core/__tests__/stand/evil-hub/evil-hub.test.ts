/** A person with 100 USDC of collateral against a Hub that breaks its word. Each case ends with the exact money. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { recoveryReplica } from '../../../scenarios/payments/htlc-recovery-network';
import { milliWeth, MINE, openEvilStand, USDC, usdc, WETH, type EvilStand } from './stand';

const LIMIT = 60_000;
let stand: EvilStand;

/** The Hub owes the person all of the collateral, and both signed it, in two payments with a kept state between them. */
let old: ReturnType<EvilStand['keepState']>;
beforeEach(async () => {
  stand = await openEvilStand();
  const { person, payFromHub, until, agrees, money } = stand;
  await payFromHub(person, usdc(60));
  await until('the first payment', () => agrees(person) && money().total === usdc(60));
  old = stand.keepState();
  await payFromHub(person, usdc(40));
  await until('the second payment', () => agrees(person) && money().total === MINE);
  expect(money()).toEqual({ total: MINE, secured: MINE });
}, LIMIT);

afterEach(async () => {
  try {
    // Whatever the Hub did, the Runtime of the person still commits work.
    const { person } = stand;
    const height = person.env.state.height;
    await stand.act(person, { type: 'chatMessage', data: { message: 'still here', timestamp: person.env.state.timestamp } });
    expect([person.env.infrastructure?.halted ?? false, person.env.state.height > height]).toEqual([false, true]);
  } finally {
    await stand.close();
  }
}, LIMIT);

const startDispute = async (): Promise<number> => {
  const { person, hub, act, until, account } = stand;
  await act(person, { type: 'prepareDispute', data: { counterpartyEntityId: hub.id, description: 'the Hub is silent' } });
  await act(person, { type: 'j_broadcast', data: {} });
  await until('the dispute is on chain', () => account(person, hub).activeDispute?.observedOnChain === true, [person]);
  return account(person, hub).activeDispute!.disputeTimeout;
};
const endOfDispute = (working: Parameters<EvilStand['until']>[2]) =>
  stand.until('the dispute is over', () => stand.account(stand.person, stand.hub).activeDispute === undefined, working, 300);
const reserves = async () => [await stand.reserve(stand.person), await stand.reserve(stand.other)];
const exits = () => recoveryReplica(stand.person).state.jBatchState?.batch.disputeFinalizations ?? [];
const payOther = (amount: bigint) => stand.act(stand.person, { type: 'htlcPayment', data: {
  targetEntityId: stand.other.id, tokenId: USDC, amount, maxSenderDebit: amount,
  route: [stand.person.id, stand.hub.id, stand.other.id], deliveryMode: 'async',
} });

test('a: a Hub that never answers a payment and never forwards it gives everything back in a dispute', async () => {
  const { person, hub, account, be, money, passTime } = stand;
  be(() => undefined);
  await payOther(usdc(10));
  expect(account(person, hub).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_lock']);
  await stand.rounds(20, [person]);
  expect(money().total).toBe(MINE);
  await passTime(await startDispute(), [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE, 0n]);
}, LIMIT);

test('a: a Hub that paid the recipient and then hides from the payer costs the payer the payment alone', async () => {
  const { person, other, hub, be, passTime, money, until } = stand;
  be((to, message) => to === person ? undefined : message);
  await payOther(usdc(10));
  await until('the recipient is paid', () => money(other).total === usdc(10));
  const timeout = await startDispute();
  await stand.rounds(20);
  await passTime(timeout + 1, [person, hub, other]);
  await endOfDispute([person, hub, other]);
  expect([await stand.reserve(person), money(other).total]).toEqual([usdc(90), usdc(10)]);
}, LIMIT);

test('k: a Hub that answers with the unanswered proposal of the person and disappears', async () => {
  const { person, hub, other, be, passTime, account } = stand;
  be((to, message) => to === person ? undefined : message);
  await payOther(usdc(10));
  await stand.until('the recipient is paid', () => stand.money(other).total === usdc(10));
  await startDispute();
  await stand.until('the Hub answered', () => account(person, hub).activeDispute?.selectedCounterNonce !== undefined, [person, hub]);
  expect(exits().map(({ submitNotBeforeTimestamp }) => submitNotBeforeTimestamp! > account(person, hub).activeDispute!.disputeTimeout)).toEqual([true]);
  await stand.reopen();
  expect(exits()).toHaveLength(1);
  // The Hub has its own time to answer after the last reveal window. Until that ends the person sends nothing.
  await passTime(exits()[0]!.submitNotBeforeTimestamp! - 600, [person]);
  await stand.rounds(20, [person]);
  expect([account(person, hub).activeDispute === undefined, await stand.reserve(person)]).toEqual([false, 0n]);
  await passTime(await stand.now() + 601, [person]);
  await endOfDispute([person]);
  expect([await stand.reserve(person), stand.money(other).total, exits().length]).toEqual([usdc(90), usdc(10), 0]);
}, LIMIT);

test('k: a Hub that answers with that proposal and closes in its own time leaves nothing to send', async () => {
  const { person, hub, other, be, passTime, account, money, until, rounds } = stand;
  be((to, message) => to === person ? undefined : message);
  await payOther(usdc(10));
  await until('the recipient is paid', () => money(other).total === usdc(10));
  await startDispute();
  await until('the Hub answered', () => account(person, hub).activeDispute?.selectedCounterNonce !== undefined, [person, hub]);
  await passTime(exits()[0]!.submitNotBeforeTimestamp! - 600, [person, hub]);
  await endOfDispute([person, hub]);
  await stand.reopen();
  await passTime(await stand.now() + 86_400, [person]);
  await rounds(20, [person]);
  expect([await stand.reserve(person), money(other).total, exits().length]).toEqual([usdc(90), usdc(10), 0]);
}, LIMIT);

/** The wallet is restored from a copy that is older than the last payment of the Hub, within the credit of the person. */
const LATER = 5_000n;
const restoreOlderCopy = async (paidLater = LATER): Promise<ReturnType<EvilStand['keepState']>[]> => {
  const { person, hub, backup, payFromHub, until, agrees, money, keepState } = stand;
  const copy = await backup();
  await payFromHub(person, paidLater);
  await until('a payment after the copy', () => agrees(person) && money().total === MINE + paidLater);
  const newest = [keepState(), keepState(person, hub)];
  await stand.reopen(copy);
  expect(money().total).toBe(MINE);
  return newest;
};

test('l: a dispute from a state that a restored wallet does not know, by a Hub that disappears', async () => {
  const { person, hub, account, hubBatch, until, passTime } = stand;
  const [newest] = await restoreOlderCopy();
  await hubBatch({ disputeStarts: [newest!] });
  await until('the person sees the dispute', () => account(person, hub).activeDispute?.initialNonce === newest!.nonce, [person]);
  const [exit] = exits();
  expect(exit!.submitNotBeforeTimestamp! > account(person, hub).activeDispute!.disputeTimeout).toBe(true);
  await passTime(exit!.submitNotBeforeTimestamp! - 600, [person]);
  await stand.rounds(20, [person]);
  // A copy on another device or at a tower may still answer with something newer.
  expect([account(person, hub).activeDispute === undefined, await stand.reserve(person)]).toEqual([false, 0n]);
  await stand.reopen();
  await passTime(await stand.now() + 601, [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE + LATER, 0n]);
}, LIMIT);

test('l: the newer state of another device still wins after the time to answer', async () => {
  const { person, hub, account, hubBatch, until, passTime, payFromHub, agrees, money, keepState, backup, reopen } = stand;
  const copy = await backup();
  await payFromHub(person, LATER);
  await until('the first payment after the copy', () => agrees(person) && money().total === MINE + LATER);
  const started = keepState();
  await payFromHub(person, LATER - 1_000n);
  await until('the second payment after the copy', () => agrees(person) && money().total === MINE + 2n * LATER - 1_000n);
  const newest = keepState(person, hub);
  await reopen(copy);
  await hubBatch({ disputeStarts: [started] });
  await until('the person sees the dispute', () => account(person, hub).activeDispute?.initialNonce === started.nonce, [person]);
  await passTime(account(person, hub).activeDispute!.disputeTimeout + 600, [person]);
  await stand.rounds(20, [person]);
  await hubBatch({ disputeFinalizations: [{
    counterentity: hub.id, initialNonce: started.nonce, finalNonce: newest.nonce, proposerIsLeft: newest.proposerIsLeft,
    initialProofbodyHash: started.proofbodyHash, finalProofbody: newest.initialProofbody, starterArguments: '0x', otherArguments: '0x',
    sig: newest.sig, startedByLeft: account(person, hub).activeDispute!.startedByLeft, cooperative: false,
  }] }, person);
  await endOfDispute([person]);
  expect([await reserves(), exits().length]).toEqual([[MINE + 2n * LATER - 1_000n, 0n], 0]);
}, LIMIT);

test('n: the Hub closes in the block for which our own closing already waits', async () => {
  const { person, hub, other, be, account, until, passTime, money, holdBlocks, waitingTransactions, mineRace, act, rounds } = stand;
  be((to, message) => to === person ? undefined : message);
  await payOther(usdc(10));
  await until('the recipient is paid', () => money(other).total === usdc(10));
  await startDispute();
  await until('the Hub answered', () => account(person, hub).activeDispute?.selectedCounterNonce !== undefined, [person, hub]);
  const [{ submitNotBeforeTimestamp, ...closing }] = exits() as [ReturnType<typeof exits>[number]];
  await passTime(submitNotBeforeTimestamp!, [person]);
  await holdBlocks();
  const sentClosing = () => recoveryReplica(person).state.jBatchState?.sentBatch?.batch.disputeFinalizations.length;
  await until('our closing waits for a block', async () => sentClosing() === 1 && await waitingTransactions() === 1, [person]);
  const statuses = await mineRace({ disputeFinalizations: [{ ...closing, counterentity: person.id }] });
  // The Hub's closing first, then ours, which the contract refuses.
  expect(statuses).toEqual([1, 0]);
  await endOfDispute([person]);
  await rounds(20, [person]);
  expect([exits().length, recoveryReplica(person).state.jBatchState?.sentBatch]).toEqual([0, undefined]);
  expect([await stand.reserve(person), money(other).total]).toEqual([usdc(90), usdc(10)]);
  // The lane is free: the next batch of the person goes through.
  await act(person, { type: 'r2r', data: { toEntityId: other.id, tokenId: USDC, amount: usdc(1) } }, { type: 'j_broadcast', data: {} });
  await until('the next batch', async () => await stand.reserve(other) === usdc(1), [person]);
  expect(await stand.reserve(person)).toBe(usdc(89));
}, LIMIT);

const restingOrders = async (...orders: [string, number, number][]): Promise<void> => {
  const { person, hub, account, offer, until, agrees } = stand;
  for (const [index, [name, give, want]] of orders.entries()) {
    await offer(person, name, [USDC, usdc(give)], [WETH, milliWeth(want)]);
    await until(`the order ${name} rests`, () => agrees(person) && account(hub, person).state.swapOffers.size === index + 1);
  }
};
const work = (kind: string, where: 'pendingFrame' | 'mempool') => {
  const own = stand.account(stand.hub, stand.person);
  return (where === 'mempool' ? own.mempool : own.pendingFrame?.accountTxs ?? []).filter(tx => tx.type === kind).length;
};
const hubDispute = async (): Promise<void> => {
  const { person, hub, act, until, account } = stand;
  await act(hub, { type: 'prepareDispute', data: { counterpartyEntityId: person.id, description: 'the person is silent' } });
  await act(hub, { type: 'j_broadcast', data: {} });
  await until('the dispute of the Hub is on chain', () => account(hub, person).activeDispute?.observedOnChain === true, [hub]);
};

// The Hub fills no second order that pays the same token while its first fill waits for an ACK, but one that pays the other
// token waits behind it, in no signed state.
test('o: the person answers with the open proposal of an honest Hub and disappears, and both fills count', async () => {
  const { person, hub, other, account, until, offer, mutePerson, keepState, hubBatch, passTime, money, agrees } = stand;
  await trade(() => agrees(person) && money(person, WETH).total === milliWeth(20));
  await offer(person, 'sell-10', [WETH, milliWeth(10)], [USDC, usdc(30)]);
  await offer(person, 'buy-10', [USDC, usdc(25)], [WETH, milliWeth(10)]);
  await until('both orders rest', () => agrees(person) && account(hub, person).state.swapOffers.size === 2);
  mutePerson();
  await offer(other, 'takes-the-sale', [USDC, usdc(30)], [WETH, milliWeth(10)]);
  await until('the person has the first fill', () => work('swap_resolve', 'pendingFrame') === 1 && money().total === usdc(80));
  await offer(other, 'takes-the-purchase', [WETH, milliWeth(10)], [USDC, usdc(25)]);
  await until('the second fill waits behind it', () => work('swap_resolve', 'mempool') === 1);
  const answer = keepState(person, hub);
  await hubDispute();
  const start = account(hub, person).activeDispute!;
  await hubBatch({ counterDisputes: [{
    counterentity: hub.id, initialNonce: start.initialNonce, initialProofbodyHash: start.initialProofbodyHash, counterNonce: answer.nonce,
    proposerIsLeft: answer.proposerIsLeft, counterProofbody: answer.initialProofbody, sig: answer.sig,
  }] }, person);
  await until('the Hub sees the answer', () => account(hub, person).activeDispute?.selectedCounterNonce === answer.nonce, [hub]);
  await passTime(start.disputeTimeout + 30 * 86_400, [hub]);
  await until('the Hub closed it', () => account(hub, person).activeDispute === undefined, [hub], 300);
  // 80 USDC and 10 mWETH after the first fill, then 25 USDC for 10 mWETH.
  expect(await bothReserves()).toEqual([usdc(55), milliWeth(20)]);
}, LIMIT);

test('p: a restored wallet closes with an order that it does not know, and the fill of the Hub counts', async () => {
  const { person, hub, other, account, until, openMarket, offer, be, backup, reopen, passTime } = stand;
  await openMarket();
  const copy = await backup();
  await restingOrders(['first', 50, 20]);
  be((to, message) => to === person ? undefined : message);
  await offer(other, 'sell-1', [WETH, milliWeth(20)], [USDC, usdc(50)]);
  await until('the Hub filled it', () => work('swap_resolve', 'pendingFrame') === 1);
  await hubDispute();
  await reopen(copy);
  await until('the person sees the dispute', () => account(person, hub).activeDispute !== undefined, [person]);
  await passTime(exits()[0]!.submitNotBeforeTimestamp!, [person]);
  await endOfDispute([person]);
  expect(await bothReserves()).toEqual([usdc(50), milliWeth(20)]);
}, LIMIT);

test('p: a restored wallet closes with an answer whose open order it does not know, and gets its give leg back', async () => {
  const { person, hub, account, until, openMarket, backup, reopen, passTime, keepState, hubBatch } = stand;
  await openMarket();
  const copy = await backup();
  await restingOrders(['first', 50, 20]);
  const answer = keepState(person, hub);
  await reopen(copy);
  await hubBatch({ disputeStarts: [old] });
  await until('the person sees the dispute', () => account(person, hub).activeDispute !== undefined, [person]);
  const start = account(person, hub).activeDispute!;
  await hubBatch({ counterDisputes: [{
    counterentity: hub.id, initialNonce: start.initialNonce, initialProofbodyHash: start.initialProofbodyHash, counterNonce: answer.nonce,
    proposerIsLeft: answer.proposerIsLeft, counterProofbody: answer.initialProofbody, sig: answer.sig,
  }] }, person);
  await until('the person sees the answer', () => account(person, hub).activeDispute?.selectedCounterNonce === answer.nonce, [person]);
  const [exit] = exits();
  expect([exits().length, exit!.otherArguments]).toEqual([1, '0x']);
  await passTime(exit!.submitNotBeforeTimestamp!, [person]);
  await endOfDispute([person]);
  expect(await bothReserves()).toEqual([MINE, 0n]);
}, LIMIT);

// The one fill that settles as zero. The answer of the Hub, or the fill itself, was only in the store that it lost: the
// chain knows neither, and the person, who signed both, stays silent. The Hub does not lose the 20 mWETH, but the trade.
test('p: a restored Hub closes with an order whose fill it no longer knows', async () => {
  const { person, hub, other, account, until, openMarket, offer, backup, reopen, passTime, keepState, hubBatch, agrees, money } = stand;
  await openMarket();
  const copy = await backup(hub);
  await restingOrders(['first', 50, 20]);
  const open = keepState(person, hub);
  await offer(other, 'sell-1', [WETH, milliWeth(20)], [USDC, usdc(50)]);
  await until('the fill', () => agrees(person) && money(person, WETH).total === milliWeth(20));
  await reopen(copy, hub);
  await hubBatch({ disputeStarts: [{ ...open, counterentity: hub.id }] }, person);
  await until('the Hub sees the dispute', () => account(hub, person).activeDispute !== undefined, [hub]);
  await passTime(account(hub, person).activeDispute!.disputeTimeout + 30 * 86_400, [hub]);
  await until('the Hub closed it', () => account(hub, person).activeDispute === undefined, [hub], 300);
  expect(await bothReserves()).toEqual([MINE, 0n]);
}, LIMIT);

test('m: an answer for a restored wallet that does not know its state, to a Hub that disappears', async () => {
  const { person, hub, account, hubBatch, until, passTime } = stand;
  const [, newest] = await restoreOlderCopy();
  await hubBatch({ disputeStarts: [old] });
  await hubBatch({ counterDisputes: [{
    counterentity: hub.id, initialNonce: old.nonce, initialProofbodyHash: old.proofbodyHash, counterNonce: newest!.nonce,
    proposerIsLeft: newest!.proposerIsLeft, counterProofbody: newest!.initialProofbody, sig: newest!.sig,
  }] }, person);
  await until('the person sees the answer', () => account(person, hub).activeDispute?.selectedCounterNonce === newest!.nonce, [person]);
  await passTime(account(person, hub).activeDispute!.disputeTimeout + 30 * 86_400, [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE + LATER, 0n]);
}, LIMIT);

test('b: the second body at one rank is refused, whichever comes first', async () => {
  const { person, hub, account, money, snapshot, signFrame, sendAccountInput, rounds } = stand;
  const pay = (amount: bigint) => ({ type: 'direct_payment' as const, data: {
    tokenId: USDC, amount, route: [person.id], fromEntityId: hub.id, toEntityId: person.id, deliveryMode: 'direct' as const,
  } });
  const base = snapshot();
  const more = await signFrame(base, [pay(5n)]);
  const less = await signFrame(base, [pay(1n)]);
  sendAccountInput(more);
  await stand.until('the first body', () => money().total === MINE + 5n, [person]);
  const { stateHash } = account(person, hub).currentFrame;
  sendAccountInput(less);
  await rounds(20, [person]);
  expect([money().total, account(person, hub).currentFrame.stateHash]).toEqual([MINE + 5n, stateHash]);
}, LIMIT);

test('c: every old message again, forwards and backwards, changes nothing', async () => {
  const { person, hub, account, money, sent, send, rounds, agrees } = stand;
  const mine = sent.filter(({ to }) => to === person);
  expect(mine.length).toBeGreaterThan(4);
  const { stateHash, height } = account(person, hub).currentFrame;
  for (const { message } of [...mine, ...mine.reverse()]) send(person, message);
  await rounds(30);
  expect(account(person, hub).currentFrame).toMatchObject({ stateHash, height });
  expect([money(), agrees(person), account(person, hub).status]).toEqual([{ total: MINE, secured: MINE }, true, 'active']);
}, LIMIT);

test('d: a dispute from an old state ends with the newest one', async () => {
  const { person, hub, account, hubBatch, until } = stand;
  await hubBatch({ disputeStarts: [old] });
  await until('the person sees the dispute', () => account(person, hub).activeDispute?.initialNonce === old.nonce, [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE, 0n]);
}, LIMIT);

test('e: an old state is no answer to a dispute of the person', async () => {
  const { person, hub, account, hubBatch, passTime } = stand;
  const timeout = await startDispute();
  const dispute = account(person, hub).activeDispute!;
  await expect(hubBatch({ disputeFinalizations: [{
    counterentity: person.id, initialNonce: dispute.initialNonce, finalNonce: old.nonce, proposerIsLeft: old.proposerIsLeft,
    initialProofbodyHash: dispute.initialProofbodyHash, finalProofbody: old.initialProofbody, starterArguments: '0x', otherArguments: '0x',
    sig: old.sig, startedByLeft: dispute.startedByLeft, cooperative: false,
  }] })).rejects.toThrow();
  expect(await reserves()).toEqual([0n, 0n]);
  await passTime(timeout, [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE, 0n]);
}, LIMIT);

test('f: a Hub that takes a payment and never forwards it holds the money only until a dispute', async () => {
  const { person, other, hub, account, be, money, passTime, until, now } = stand;
  be((to, message) => to === other ? undefined : message);
  await payOther(usdc(10));
  await until('the Hub signed for the payment', () => stand.agrees(person) && account(person, hub).state.locks.size === 1);
  const [lock] = [...account(person, hub).state.locks.values()];
  await passTime(Math.max(await now(), Math.ceil(Number(lock!.timelock) / 1_000) + 3_600), [person, hub, other]);
  await stand.rounds(20);
  expect([account(person, hub).state.locks.size, account(person, hub).status]).toEqual([1, 'active']);
  // The clause of the payment keeps a dispute open for its reveal window and for the answer of the Hub.
  await passTime(await startDispute() + 30 * 86_400, [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE, 0n]);
  expect(money(other).total).toBe(0n);
}, LIMIT);

const trade = async (ready: () => boolean): Promise<void> => {
  await stand.openMarket();
  await stand.offer(stand.person, 'buy-weth', [USDC, usdc(50)], [WETH, milliWeth(20)]);
  await stand.until('the order rests', () => stand.account(stand.hub, stand.person).state.swapOffers.size === 1 && stand.agrees(stand.person));
  await stand.offer(stand.other, 'sell-weth', [WETH, milliWeth(20)], [USDC, usdc(50)]);
  await stand.until('the fill', ready);
};
const both = () => [stand.money().total, stand.money(stand.person, WETH).total];
const bothReserves = async () => [await stand.reserve(stand.person), await stand.reserve(stand.person, WETH)];

test('g: a fill that the Hub hides moves neither leg, and a dispute without the Hub returns the give leg', async () => {
  const { person, hub, account, be, passTime } = stand;
  await trade(() => {
    const filled = account(hub, person).pendingFrame?.accountTxs.some(tx => tx.type === 'swap_resolve') === true;
    if (account(hub, person).state.swapOffers.size === 1) be((to, message) => to === person ? undefined : message);
    return filled;
  });
  expect(both()).toEqual([MINE, 0n]);
  await passTime(await startDispute(), [person]);
  await endOfDispute([person]);
  expect(await bothReserves()).toEqual([MINE, 0n]);
}, LIMIT);

test('g: a fill that both signed holds against a dispute from the state before it', async () => {
  const { person, hub, account, until, hubBatch } = stand;
  await trade(() => stand.agrees(person) && stand.money(person, WETH).total > 0n);
  expect(both()).toEqual([usdc(50), milliWeth(20)]);
  await hubBatch({ disputeStarts: [old] });
  await until('the person sees the dispute', () => account(person, hub).activeDispute?.initialNonce === old.nonce, [person]);
  await endOfDispute([person]);
  expect(await bothReserves()).toEqual([usdc(50), milliWeth(20)]);
}, LIMIT);

test('h: a credit or a payment that the Hub takes for itself changes nothing', async () => {
  const { person, hub, account, money, snapshot, signFrame, sendAccountInput, rounds, until, agrees } = stand;
  const limits = () => {
    const { leftCreditLimit, rightCreditLimit } = account(person, hub).state.deltas.get(USDC)!;
    return [leftCreditLimit, rightCreditLimit];
  };
  const before = limits();
  await stand.act(hub, { type: 'requestCredit', data: { counterpartyEntityId: person.id, tokenId: USDC, amount: usdc(1_000), requestId: 'credit-1111111111111111' } } as never);
  await until('the wish is recorded', () => agrees(person));
  await rounds(10);
  expect([limits(), money().total]).toEqual([before, MINE]);
  const honest = await signFrame(snapshot(), [{ type: 'direct_payment', data: {
    tokenId: USDC, amount: 5n, route: [person.id], fromEntityId: hub.id, toEntityId: person.id, deliveryMode: 'direct' } }]);
  const { stateHash } = account(person, hub).currentFrame;
  for (const theft of [
    { fromEntityId: person.id, toEntityId: hub.id, route: [hub.id], amount: usdc(10) },
    { amount: -usdc(10) },
  ]) sendAccountInput(await stand.resign(honest, txs => txs.map(tx => ({ ...tx, data: { ...tx.data, ...theft } }) as typeof tx)));
  await rounds(10, [person]);
  expect([account(person, hub).currentFrame.stateHash, money().total]).toEqual([stateHash, MINE]);
}, LIMIT);

test('i: a thousand invalid frames are refused one by one, and an honest payment still arrives', async () => {
  const { person, other, hub, account, money, snapshot, signFrame, sendAccountInput, until, agrees } = stand;
  const honest = await signFrame(snapshot(), [{ type: 'direct_payment', data: {
    tokenId: USDC, amount: 5n, route: [person.id], fromEntityId: hub.id, toEntityId: person.id, deliveryMode: 'direct' } }]);
  if (honest.kind !== 'ack_frame') throw new Error('FRAME_KIND');
  const { stateHash } = account(person, hub).currentFrame;
  for (let index = 0; index < 1_000; index += 1) {
    const bad = structuredClone(honest);
    const { frame } = bad.proposal;
    if (index % 5 === 0) frame.height += index + 1;
    if (index % 5 === 1) frame.accountStateRoot = `0x${index.toString(16).padStart(64, '0')}`;
    if (index % 5 === 2) bad.proposal.frameHanko = `0x${'00'.repeat(index)}`;
    if (index % 5 === 3) frame.prevFrameHash = `0x${index.toString(16).padStart(64, 'f')}`;
    if (index % 5 === 4) frame.accountTxs = [{ type: 'no_such_work', data: { index } } as never];
    // Some carry a valid signature of the Hub, but none of those is the next frame.
    if (index % 100 === 50) await stand.payFromHub(other, 1_000n);
    sendAccountInput(index % 2 || index % 5 === 1 || index % 5 === 2 ? bad : await stand.resign(bad, txs => txs));
  }
  // The other Account of the same Hub works through it.
  await until('ten payments to the other customer', () => agrees(other) && money(other).total === 10_000n);
  expect([account(person, hub).currentFrame.stateHash, money().total, account(person, hub).status]).toEqual([stateHash, MINE, 'active']);
  await payOther(usdc(10));
  await until('an honest payment', () => agrees(person) && money(other).total === usdc(10) + 10_000n);
  expect(money().total).toBe(usdc(90));
}, LIMIT);

test('i: a next frame that the Hub signed over a false state starts the dispute of the person, who gets everything', async () => {
  const { person, hub, account, snapshot, signFrame, sendAccountInput, resign, until, passTime } = stand;
  const bad = await signFrame(snapshot(), [{ type: 'direct_payment', data: {
    tokenId: USDC, amount: 5n, route: [person.id], fromEntityId: hub.id, toEntityId: person.id, deliveryMode: 'direct' } }]);
  if (bad.kind !== 'ack_frame') throw new Error('FRAME_KIND');
  bad.proposal.frame.accountStateRoot = `0x${'5'.repeat(64)}`;
  sendAccountInput(await resign(bad, txs => txs));
  await until('the dispute is on chain', () => account(person, hub).activeDispute?.observedOnChain === true, [person]);
  await passTime(account(person, hub).activeDispute!.disputeTimeout, [person]);
  await endOfDispute([person]);
  expect(await reserves()).toEqual([MINE, 0n]);
}, LIMIT);

test('j: a Hub that comes back after three days without a word goes on from the same signed state', async () => {
  const { person, other, hub, account, be, money, until, passTime, now, agrees, rounds } = stand;
  be(() => undefined);
  await passTime(await now() + 3 * 86_400, [person, hub, other]);
  await rounds(10);
  expect([money().total, account(person, hub).status]).toEqual([MINE, 'active']);
  be((_to, message) => message);
  await payOther(usdc(10));
  await until('a payment after the silence', () => agrees(person) && money(other).total === usdc(10));
  expect([money().total, account(person, hub).status]).toEqual([usdc(90), 'active']);
}, LIMIT);

// A Hub forwards with a lock that ends 10 s (5 minutes on a public network) before the lock of its payer. Away past both,
// after it paid, it can no longer show the secret on chain, and that amount is its own loss. Back in time, it takes it.
test.each([
  { back: 'in time', late: false, left: 90 },
  { back: 'too late', late: true, left: 100 },
])('j: a Hub that comes back $back to a payment that it left without an answer', async ({ late, left }) => {
  const { person, other, hub, account, be, money, until, passTime, rounds, sent } = stand;
  be((to, message) => to === person ? undefined : message);
  await payOther(usdc(10));
  await until('the recipient is paid', () => money(other).total === usdc(10));
  const [lock] = [...account(hub, person).state.locks.values()];
  const forwarded = sent.flatMap(({ to, message }) => to !== other ? [] : message.entityInputs.flatMap(({ entityTxs = [] }) =>
    entityTxs.flatMap(tx => tx.type === 'accountInput' && tx.data.kind === 'ack_frame'
      ? tx.data.proposal.frame.accountTxs.flatMap(work => work.type === 'htlc_lock' ? [work.data.timelock] : []) : [])));
  expect(forwarded).toEqual([lock!.timelock - 10_000n]);
  const end = Math.floor(Number(lock!.timelock) / 1_000);
  await passTime(late ? end + 3 * 86_400 : end - 100, [person, hub, other]);
  await rounds(30);
  await until('the dispute is on chain', () => account(person, hub).activeDispute?.observedOnChain === true);
  await rounds(20);
  await passTime(account(person, hub).activeDispute!.disputeTimeout + 30 * 86_400, [person, hub, other]);
  await endOfDispute([person, hub, other]);
  expect([await stand.reserve(person), money(other).total]).toEqual([usdc(left), usdc(10)]);
}, LIMIT);
