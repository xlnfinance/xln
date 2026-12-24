import { crossJOpeningEnd, isCrossJOpeningLate } from '@xln/core/extensions/cross-j/deadlines';
import type { CrossJurisdictionOpeningRefusal, CrossJurisdictionSwapLeg } from '@xln/core/types/cross-jurisdiction';
import { formatAmount, formatMoment } from '../format';
import type { TokenCatalogEntry } from '../token-meta';
import type { AccountDoc } from './manage';
import type { AccountView, EntityCore } from '../views';
import { normalizeId } from './movement-projection';
import { passedLimit, receiveLane, type ReferenceTokens } from './receive-capacity';
import { tokenCatalogMeta } from './swap-assets/metadata';

/** What an order moves in one Account of this wallet. */
export type OrderSide = {
	entityId: string;
	signerId: string;
	hubId: string;
	jurisdiction: string;
	tokenId: number;
	amount: bigint;
};

/** An order the person signed and no hub has opened. It holds no money. */
export type WaitingOrder = {
	orderId: string;
	give: OrderSide;
	receive: OrderSide;
	openUntil: number;
	/** It opens no more: its day is over, or one side refused it. */
	ended: boolean;
	refusal: CrossJurisdictionOpeningRefusal | null;
};

const orderSide = (
	{ jurisdiction, tokenId, amount }: CrossJurisdictionSwapLeg,
	entityId: string,
	hubId: string,
	signerId = '',
): OrderSide => ({ entityId, signerId, hubId, jurisdiction, tokenId, amount });

/** Newest first. Both Entities of an order hold the same record, so each of them can tell. A refused one is told for a day. */
export function waitingOrders(
	core: Pick<EntityCore, 'entityId' | 'timestamp' | 'crossJurisdictionAuthorizations' | 'crossJurisdictionSwaps'> | null | undefined,
	deviceTime = Date.now(),
): WaitingOrder[] {
	if (!core) return [];
	// An idle Entity commits no frame, so its own time stands still.
	const now = Math.max(core.timestamp, deviceTime);
	const self = normalizeId(core.entityId);
	const unopened = [...(core.crossJurisdictionAuthorizations?.values() ?? [])]
		.filter(route => !core.crossJurisdictionSwaps?.has(route.orderId));
	// A hub also keeps the orders of others that did not open with it.
	const refused = [...(core.crossJurisdictionSwaps?.values() ?? [])].filter(route => route.openingRefusal !== undefined &&
		[route.source.entityId, route.target.counterpartyEntityId].some(id => normalizeId(id) === self));
	return [...unopened, ...refused]
		.map(route => ({
			orderId: route.orderId,
			give: orderSide(route.source, route.source.entityId, route.source.counterpartyEntityId, route.sourceSignerId),
			// On this side the hub pays, so its Entity stands first in the leg.
			receive: orderSide(route.target, route.target.counterpartyEntityId, route.target.entityId, route.targetSignerId),
			openUntil: crossJOpeningEnd(route),
			ended: route.openingRefusal !== undefined || isCrossJOpeningLate(route, now),
			refusal: route.openingRefusal ?? null,
		}))
		.sort((left, right) => right.openUntil - left.openUntil);
}

/** The order status knows only orders that a hub opened. Any other order is told from the record that Swap lists. */
export function unopenedOrder(core: Parameters<typeof waitingOrders>[0], orderId: string, deviceTime = Date.now()): { title: string; text: string } {
	const order = waitingOrders(core, deviceTime).find(entry => entry.orderId === orderId);
	// The Runtime forgets a closed order after a while. How it ended stays in the journal.
	if (!order) return { title: 'Closed', text: 'This order is no longer open. The entry below keeps how it ended.' };
	return order.ended
		? { title: 'Did not open', text: `It could open until ${formatMoment(order.openUntil)}.` }
		: { title: 'Waiting for the hub', text: `Nothing is swapped yet. The order can open until ${formatMoment(order.openUntil)}.` };
}

/** What the orders that can still open will take from one token of one Account, or bring into it. */
export const promised = (
	orders: readonly WaitingOrder[],
	side: 'give' | 'receive',
	lane: Pick<OrderSide, 'entityId' | 'hubId' | 'tokenId'>,
): bigint =>
	orders
		.filter(order => !order.ended)
		.map(order => order[side])
		.filter(({ entityId, hubId, tokenId }) =>
			entityId === lane.entityId && hubId === lane.hubId && tokenId === lane.tokenId)
		.reduce((total, { amount }) => total + amount, 0n);

/** What the wallet sees of one side. `account` is null until it is read. */
export type SideView = {
	hub: string;
	catalog: readonly TokenCatalogEntry[];
	referenceTokens: ReferenceTokens;
	account: (Pick<AccountView, 'tokens' | 'creditorPolicy'> & { doc: { state: Pick<AccountDoc['state'], 'pulls'> } }) | null;
};

const missingBalance = ({ tokenId, amount }: OrderSide, { hub, catalog, account }: SideView): string | null => {
	const { symbol, decimals, verified } = tokenCatalogMeta(catalog, tokenId);
	const free = account?.tokens.find(token => token.tokenId === tokenId)?.derived.outCapacity ?? 0n;
	if (!account || !verified || free >= amount) return null;
	return `It needs ${formatAmount(amount, decimals)} ${symbol}, and you have ${formatAmount(free, decimals)} ${symbol} free with ${hub}. Add ${symbol} there.`;
};

const missingRoom = ({ tokenId, amount }: OrderSide, side: SideView): string | null => {
	const { hub, catalog, account } = side;
	const { symbol, decimals, verified } = tokenCatalogMeta(catalog, tokenId);
	const token = account?.tokens.find(entry => entry.tokenId === tokenId);
	const room = token ? receiveLane(token, account?.creditorPolicy).incoming : 0n;
	if (!account || !verified || room >= amount) return null;
	const limit = passedLimit(account.creditorPolicy, token, tokenId, amount, side);
	return limit
		? `${hub} would owe you more than your limit of ${limit}. Raise the limit.`
		: `It brings ${formatAmount(amount, decimals)} ${symbol}, and you can receive ${formatAmount(room, decimals)} ${symbol} from ${hub}. Raise the limit there.`;
};

/** Why an order did not open, as its two sides answered it. */
export const OPENING_REFUSALS: Record<CrossJurisdictionOpeningRefusal, string> = {
	'no-permission': 'Your signature for it had already ended.',
	'too-late': 'The hub answered more than a day after you signed.',
	alone: 'Only one of the two networks answered, and a swap opens on both or on none.',
	invalid: 'The hub asked for something other than what you signed.',
	'no-money': 'The paying side did not have enough free balance.',
	'above-limit': 'The hub would owe you more than your limit. Raise the limit and swap again.',
	refused: 'The other side refused it.',
};

/** What a person reads under a waiting order. It names a reason only when this wallet itself can see one. */
export function waitingOrderText(order: WaitingOrder, give: SideView, receive: SideView): string {
	const accounts = [give.account, receive.account];
	const held = accounts.some(account =>
		[...(account?.doc.state.pulls?.values() ?? [])].some(pull => pull.crossJurisdiction.orderId === order.orderId));
	const unlocked = !held && accounts.every(account => account !== null);
	if (order.ended) {
		return ['Did not open.', order.refusal && OPENING_REFUSALS[order.refusal], unlocked && 'Nothing was locked.'].filter(Boolean).join(' ');
	}
	// The hold of its own Pull would look like a missing balance.
	const reasons = held ? [] : [missingBalance(order.give, give), missingRoom(order.receive, receive)];
	return [
		reasons.filter(Boolean).join(' ') || 'Waiting for the hub.',
		unlocked && 'Nothing is locked.',
		`It can open until ${formatMoment(order.openUntil)}.`,
	].filter(Boolean).join(' ');
}
