import type { RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import { openSwapOffers, type SwapOfferView } from '../views';

/** An order of this Entity inside one network. */
export type OwnOrder = Pick<
	SwapOfferView,
	'counterpartyId' | 'offerId' | 'giveTokenId' | 'giveAmount' | 'wantTokenId' | 'wantAmount'
> & {
	/** Signed here, and the hub has not signed it: since when. */
	unsignedSince: number | null;
	/** Cancelled here, and the hub has not closed it: since when. */
	cancelSince: number | null;
};

/** An Account whose last step the hub has not signed, and how many commands wait behind that step. */
type WaitingHub = { counterpartyId: string; since: number; queued: number };

/** Open orders, and those that still wait for the hub's signature. */
export function ownOrders(
	frame: RuntimeAdapterViewFrame | null,
	entityId: string,
	askedAt: Readonly<Record<string, number>>,
): { orders: OwnOrder[]; waitingHubs: WaitingHub[] } {
	const self = entityId.toLowerCase();
	const orders: OwnOrder[] = openSwapOffers(frame, entityId)
		.filter(offer => offer.mine)
		.map(offer => ({ ...offer, unsignedSince: null, cancelSince: askedAt[offer.offerId] ?? null }));
	const waitingHubs: WaitingHub[] = [];
	for (const { state, pendingFrame, mempoolCount } of frame?.activeEntity?.accounts?.items ?? []) {
		// The pending frame of an Account is the one that this side proposed.
		if (!pendingFrame) continue;
		const left = state.leftEntity.toLowerCase();
		const counterpartyId = left === self ? state.rightEntity.toLowerCase() : left;
		const since = pendingFrame.timestamp;
		if (mempoolCount > 0) waitingHubs.push({ counterpartyId, since, queued: mempoolCount });
		for (const tx of pendingFrame.accountTxs) {
			if (tx.type === 'swap_offer') {
				const { offerId, giveTokenId, giveAmount, wantTokenId, wantAmount } = tx.data;
				orders.unshift({
					counterpartyId, offerId, giveTokenId, giveAmount, wantTokenId, wantAmount, unsignedSince: since, cancelSince: null,
				});
			}
			if (tx.type === 'swap_cancel_request') {
				const order = orders.find(({ offerId }) => offerId === tx.data.offerId);
				if (order) order.cancelSince ??= since;
			}
		}
	}
	return { orders, waitingHubs };
}
