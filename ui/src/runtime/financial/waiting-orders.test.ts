import { expect, test } from 'bun:test';
import type { AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import type { CrossJurisdictionSwapRoute } from '@xln/core/types/cross-jurisdiction';
import { catalog, lane, limitsOf, usdReferenceTokens } from '../../testing/account';
import { formatMoment } from '../format';
import type { AccountTokenView } from '../views';
import { promised, unopenedOrder, waitingOrders, waitingOrderText, type SideView } from './waiting-orders';

const DAY = 24 * 60 * 60 * 1_000;
const weth = 10n ** 18n;
const signedAt = Date.UTC(2026, 11, 24, 12);
const paid = { entityId: 'me-1', hubId: 'hub-1', tokenId: 2 };
const received = { entityId: 'me-2', hubId: 'hub-2', tokenId: 2 };

const route = (orderId: string, { createdAt = signedAt, amount = weth } = {}): CrossJurisdictionSwapRoute => ({
	orderId,
	source: { jurisdiction: 'stack:1', entityId: 'me-1', counterpartyEntityId: 'hub-1', tokenId: 2, amount },
	target: { jurisdiction: 'stack:2', entityId: 'hub-2', counterpartyEntityId: 'me-2', tokenId: 2, amount },
	sourceSignerId: 'signer-1',
	targetSignerId: 'signer-2',
	status: 'intent',
	createdAt,
	updatedAt: createdAt,
});

const byId = (routes: CrossJurisdictionSwapRoute[]) => new Map(routes.map(entry => [entry.orderId, entry]));

/** What one Entity of the wallet holds. Its time is the time of its last frame. */
const entity = (signed: CrossJurisdictionSwapRoute[], opened: CrossJurisdictionSwapRoute[] = [], timestamp = signedAt) => ({
	entityId: 'me-1',
	timestamp,
	crossJurisdictionAuthorizations: byId(signed),
	crossJurisdictionSwaps: byId(opened),
});

test('after a day an order did not open and its money is free again, also in a wallet that did nothing since', () => {
	const at = (deviceTime: number) => waitingOrders(entity([route('a')]), deviceTime);
	const lastMoment = at(signedAt + DAY - 1);
	expect(lastMoment).toMatchObject([{ orderId: 'a', openUntil: signedAt + DAY, ended: false }]);
	expect(promised(lastMoment, 'give', paid)).toBe(weth);
	expect(promised(lastMoment, 'receive', received)).toBe(weth);
	for (const later of [at(signedAt + DAY), at(signedAt + 2 * DAY)]) {
		expect(later).toMatchObject([{ orderId: 'a', ended: true }]);
		expect(promised(later, 'give', paid)).toBe(0n);
		expect(promised(later, 'receive', received)).toBe(0n);
	}
});

test('a device clock that is behind does not bring back an order that the Entity already refuses', () => {
	expect(waitingOrders(entity([route('a')], [], signedAt + DAY), signedAt)).toMatchObject([{ ended: true }]);
});

test('an order that is open is not waiting, whatever the record of its signature says', () => {
	const orders = waitingOrders(entity([route('a'), route('b')], [route('a')]), signedAt + 2 * DAY);
	expect(orders.map(order => order.orderId)).toEqual(['b']);
	expect(waitingOrders(null)).toEqual([]);
	expect(waitingOrders({ entityId: 'me-1', timestamp: signedAt })).toEqual([]);
});

test('Activity says of an order without a state of its own what Swap says, and calls only a forgotten order closed', () => {
	const wallet = entity([route('a')]);
	expect(unopenedOrder(wallet, 'a', signedAt)).toEqual({
		title: 'Waiting for the hub', text: `Nothing is swapped yet. The order can open until ${formatMoment(signedAt + DAY)}.`,
	});
	expect(unopenedOrder(wallet, 'a', signedAt + DAY)).toEqual({
		title: 'Did not open', text: `It could open until ${formatMoment(signedAt + DAY)}.`,
	});
	expect(unopenedOrder(wallet, 'forgotten', signedAt)).toMatchObject({ title: 'Closed' });
});

test('orders add up only for the same Entity, hub and token, and the newest stands first', () => {
	const orders = waitingOrders(entity([route('old'), route('new', { createdAt: signedAt + 1, amount: 2n * weth })]), signedAt);
	expect(orders.map(order => order.orderId)).toEqual(['new', 'old']);
	expect(orders[0]).toMatchObject({
		give: { ...paid, signerId: 'signer-1', jurisdiction: 'stack:1' },
		receive: { ...received, signerId: 'signer-2', jurisdiction: 'stack:2' },
	});
	expect(promised(orders, 'give', paid)).toBe(3n * weth);
	expect(promised(orders, 'receive', received)).toBe(3n * weth);
	for (const other of [{ ...paid, entityId: 'me-2' }, { ...paid, hubId: 'hub-2' }, { ...paid, tokenId: 1 }, received]) {
		expect(promised(orders, 'give', other)).toBe(0n);
	}
});

type SeenAccount = NonNullable<SideView['account']>;
const pullsOf = (orderId: string): SeenAccount['doc']['state'] => ({
	pulls: new Map([['pull', {
		pullId: 'pull', tokenId: 2, amount: weth, fullHash: '0x', partialRoot: '0x', createdHeight: 1, createdTimestamp: 1,
		crossJurisdiction: { orderId, routeHash: '0x', leg: 'source' },
	}]]),
});
const side = (
	hub: string,
	tokens: AccountTokenView[],
	creditorPolicy: AccountCreditorEvaluation = limitsOf(tokens, null),
	state: SeenAccount['doc']['state'] = {},
): SideView => ({ hub, catalog, referenceTokens: usdReferenceTokens, account: { tokens, creditorPolicy, doc: { state } } });

const until = `It can open until ${formatMoment(signedAt + DAY)}.`;
const read = (give: SideView, receive: SideView, { amount = weth, deviceTime = signedAt } = {}): string => {
	const [order] = waitingOrders(entity([route('a', { amount })]), deviceTime);
	if (!order) throw new Error('the order is missing');
	return waitingOrderText(order, give, receive);
};
// The hub owes us 21 WETH on the first network, and we accept 21 WETH from the hub on the second one.
const funded = side('H1 on Ethereum', [lane(2, { offdelta: 21n * weth, rightCreditLimit: 21n * weth })]);
const line = lane(2, { rightCreditLimit: 21n * weth });
const ready = side('H2 on Tron', [line]);

test('a waiting order invents no reason and says that nothing is locked only when the wallet can see it', () => {
	expect(read(funded, ready)).toBe(`Waiting for the hub. Nothing is locked. ${until}`);
	const other = side('H2 on Tron', [line], undefined, pullsOf('other'));
	expect(read(funded, other)).toBe(`Waiting for the hub. Nothing is locked. ${until}`);
	const notRead = `Waiting for the hub. ${until}`;
	expect(read({ ...funded, account: null }, ready)).toBe(notRead);
	expect(read(funded, { ...ready, account: null })).toBe(notRead);
	// Without the names of the tokens there is nothing to say about them.
	expect(read({ ...side('H1 on Ethereum', []), catalog: [] }, { ...side('H2 on Tron', []), catalog: [] }))
		.toBe(`Waiting for the hub. Nothing is locked. ${until}`);
});

test('the own hold of an order that opens right now is not a missing balance', () => {
	const held = side('H1 on Ethereum', [lane(2, { offdelta: weth, rightCreditLimit: weth, leftHold: weth })], undefined, pullsOf('a'));
	expect(read(held, ready)).toBe(`Waiting for the hub. ${until}`);
	expect(read(held, ready, { deviceTime: signedAt + DAY })).toBe('Did not open.');
});

test('a reason that the wallet can see comes with what to do', () => {
	const short = side('H1 on Ethereum', [lane(2, { offdelta: (4n * weth) / 10n, rightCreditLimit: weth })]);
	const noBalance = 'It needs 1 WETH, and you have 0.4 WETH free with H1 on Ethereum. Add WETH there.';
	expect(read(short, ready)).toBe(`${noBalance} Nothing is locked. ${until}`);

	const small = side('H2 on Tron', [lane(2, { rightCreditLimit: (4n * weth) / 10n })]);
	const noRoom = 'It brings 1 WETH, and you can receive 0.4 WETH from H2 on Tron. Raise the limit there.';
	expect(read(funded, small)).toBe(`${noRoom} Nothing is locked. ${until}`);
	expect(read(short, small)).toBe(`${noBalance} ${noRoom} Nothing is locked. ${until}`);

	const dollars = side('H2 on Tron', [line], limitsOf([line], 50_000_000_000n));
	expect(read(funded, dollars, { amount: 21n * weth }))
		.toBe(`H2 on Tron would owe you more than your limit of $50,000. Raise the limit. Nothing is locked. ${until}`);
	const cap = side('H2 on Tron', [line], limitsOf([line], null, { caps: { 2: weth / 2n } }));
	expect(read(funded, cap)).toBe(`H2 on Tron would owe you more than your limit of 0.5 WETH. Raise the limit. Nothing is locked. ${until}`);
});

test('an order that did not open says so and names no reason', () => {
	const late = { deviceTime: signedAt + DAY };
	expect(read(side('H1 on Ethereum', []), ready, late)).toBe('Did not open. Nothing was locked.');
	expect(read({ ...funded, account: null }, ready, late)).toBe('Did not open.');
});

test('an order that one side refused names the reason, frees its money and is not taken for a closed one', () => {
	const ended = (openingRefusal?: CrossJurisdictionSwapRoute['openingRefusal']) =>
		({ ...route('a'), status: 'cancelled' as const, ...(openingRefusal ? { openingRefusal } : {}) });
	const orders = waitingOrders(entity([], [ended('above-limit')]), signedAt);
	expect(orders).toMatchObject([{ orderId: 'a', ended: true, refusal: 'above-limit' }]);
	expect(promised(orders, 'give', paid)).toBe(0n);
	expect(waitingOrderText(orders[0]!, funded, ready))
		.toBe('Did not open. The hub would owe you more than your limit. Raise the limit and swap again. Nothing was locked.');
	expect(waitingOrders(entity([], [ended()]), signedAt)).toEqual([]);
	expect(waitingOrders({ ...entity([], [ended('refused')]), entityId: 'hub-1' }, signedAt)).toEqual([]);
});
