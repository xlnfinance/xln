import { crossJOpeningEnd, isCrossJOpeningLate } from '@xln/core/extensions/cross-j/deadlines';
import type { CrossJurisdictionSwapLeg } from '@xln/core/types/cross-jurisdiction';
import { formatAmount, formatMoment } from '../format';
import type { TokenCatalogEntry } from '../token-meta';
import type { AccountDoc } from './manage';
import type { AccountView, EntityCore } from '../views';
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
export type WaitingOrder = { orderId: string; give: OrderSide; receive: OrderSide; openUntil: number; late: boolean };

const orderSide = (
	{ jurisdiction, tokenId, amount }: CrossJurisdictionSwapLeg,
	entityId: string,
	hubId: string,
	signerId = '',
): OrderSide => ({ entityId, signerId, hubId, jurisdiction, tokenId, amount });

/** Newest first. Both Entities of an order hold the same record, so each of them can tell. */
export function waitingOrders(
	core: Pick<EntityCore, 'timestamp' | 'crossJurisdictionAuthorizations' | 'crossJurisdictionSwaps'> | null | undefined,
	deviceTime = Date.now(),
): WaitingOrder[] {
	if (!core) return [];
	// An idle Entity commits no frame, so its own time stands still.
	const now = Math.max(core.timestamp, deviceTime);
	return [...(core.crossJurisdictionAuthorizations?.values() ?? [])]
		.filter(route => !core.crossJurisdictionSwaps?.has(route.orderId))
		.map(route => ({
			orderId: route.orderId,
			give: orderSide(route.source, route.source.entityId, route.source.counterpartyEntityId, route.sourceSignerId),
			// On this side the hub pays, so its Entity stands first in the leg.
			receive: orderSide(route.target, route.target.counterpartyEntityId, route.target.entityId, route.targetSignerId),
			openUntil: crossJOpeningEnd(route),
			late: isCrossJOpeningLate(route, now),
		}))
		.sort((left, right) => right.openUntil - left.openUntil);
}

/** What the orders that can still open will take from one token of one Account, or bring into it. */
export const promised = (
	orders: readonly WaitingOrder[],
	side: 'give' | 'receive',
	lane: Pick<OrderSide, 'entityId' | 'hubId' | 'tokenId'>,
): bigint =>
	orders
		.filter(order => !order.late)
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

/** What a person reads under a waiting order. It names a reason only when this wallet itself can see one. */
export function waitingOrderText(order: WaitingOrder, give: SideView, receive: SideView): string {
	const accounts = [give.account, receive.account];
	const held = accounts.some(account =>
		[...(account?.doc.state.pulls?.values() ?? [])].some(pull => pull.crossJurisdiction.orderId === order.orderId));
	const unlocked = !held && accounts.every(account => account !== null);
	if (order.late) return `Did not open.${unlocked ? ' Nothing was locked.' : ''}`;
	// The hold of its own Pull would look like a missing balance.
	const reasons = held ? [] : [missingBalance(order.give, give), missingRoom(order.receive, receive)];
	return [
		reasons.filter(Boolean).join(' ') || 'Waiting for the hub.',
		unlocked && 'Nothing is locked.',
		`It can open until ${formatMoment(order.openUntil)}.`,
	].filter(Boolean).join(' ');
}
