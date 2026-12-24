import { expect, test } from 'bun:test';
import { deriveSwapNetAuthorization } from '@xln/core/account/swap/swap-net-authorization';
import { crossJOpeningTimeError } from '@xln/core/extensions/cross-j/deadlines';
import type { RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import { resolveEntityProposerId } from '@xln/core/runtime/delivery/entity-output-signer';
import { planSwapCommand } from '@xln/core/runtime/swap-cmd/swap-command-plan';
import type { CrossJurisdictionSwapRoute } from '@xln/core/types/cross-jurisdiction';
import { entity, makeAccount, putTestAccountDelta } from '../../../../core/__tests__/helpers/cross-j';
import { ownOrders } from './own-orders';
import { liveCrossOrders, planSwap } from './swap';

type AccountItem = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
type AccountTx = NonNullable<AccountItem['pendingFrame']>['accountTxs'][number];

const offer = (offerId: string) => ({ offerId, giveTokenId: 1, giveAmount: 60n, wantTokenId: 2, wantAmount: 30n });

/** One Account of `me` with `hub`: what both signed, what only `me` signed, and what waits behind that. */
const frameWith = (open: string[], unsigned: AccountTx[], mempoolCount = 0) => ({
	activeEntity: { accounts: { items: [{
		state: {
			leftEntity: 'hub', rightEntity: 'me',
			swapOffers: new Map(open.map((id, index) => [id, { ...offer(id), makerIsLeft: false, createdHeight: index, priceTicks: 1n }])),
		},
		mempoolCount,
		...(unsigned.length > 0 ? { pendingFrame: { timestamp: 500, accountTxs: unsigned } } : {}),
	}] } },
}) as unknown as RuntimeAdapterViewFrame;

const placed = (offerId: string): AccountTx => ({
	type: 'swap_offer',
	data: { ...offer(offerId), giveTokenDecimals: 6, wantTokenDecimals: 18, maxFee: 0n, minNetReceive: 30n },
}) as AccountTx;
const cancelled = (offerId: string): AccountTx => ({ type: 'swap_cancel_request', data: { offerId } });

test('an order that the hub has not signed is listed as waiting, with the commands behind it', () => {
	expect(ownOrders(frameWith(['a'], []), 'me', {})).toMatchObject({
		orders: [{ offerId: 'a', counterpartyId: 'hub', unsignedSince: null, cancelSince: null }], waitingHubs: [],
	});
	expect(ownOrders(frameWith(['a'], [placed('b')], 2), 'me', {})).toMatchObject({
		orders: [{ offerId: 'b', counterpartyId: 'hub', giveAmount: 60n, unsignedSince: 500 }, { offerId: 'a', unsignedSince: null }],
		waitingHubs: [{ counterpartyId: 'hub', since: 500, queued: 2 }],
	});
	expect(ownOrders(null, 'me', {})).toEqual({ orders: [], waitingHubs: [] });
});

test('a cancel without an answer keeps its time, also after the wallet was opened again', () => {
	const [asked] = ownOrders(frameWith(['a'], []), 'me', { a: 400 }).orders;
	expect(asked?.cancelSince).toBe(400);
	const [unsigned, other] = ownOrders(frameWith(['b', 'a'], [cancelled('a')]), 'me', {}).orders;
	expect([unsigned?.offerId, unsigned?.cancelSince]).toEqual(['a', 500]);
	expect([other?.offerId, other?.cancelSince]).toEqual(['b', null]);
});

test('an order across networks is listed on both networks, and only the paying Entity closes it', () => {
	const route = (status: CrossJurisdictionSwapRoute['status']): CrossJurisdictionSwapRoute => ({
		orderId: 'x1',
		source: { jurisdiction: 'stack:1', entityId: 'me', counterpartyEntityId: 'hub', tokenId: 2, amount: 60n },
		target: { jurisdiction: 'stack:2', entityId: 'hub-2', counterpartyEntityId: 'me-2', tokenId: 2, amount: 30n },
		sourceSignerId: 'signer-1',
		targetSignerId: 'signer-2',
		status,
		createdAt: 100,
		updatedAt: 200,
	});
	const seenBy = (entityId: string, status: CrossJurisdictionSwapRoute['status']) =>
		liveCrossOrders({ crossJurisdictionSwaps: new Map([['x1', route(status)]]) }, entityId);
	for (const entityId of ['me', 'me-2']) {
		expect(seenBy(entityId, 'resting')).toMatchObject([{
			orderId: 'x1', status: 'open', closingSince: null,
			give: { entityId: 'me', signerId: 'signer-1', hubId: 'hub', jurisdiction: 'stack:1', amount: 60n },
			receive: { entityId: 'me-2', signerId: 'signer-2', hubId: 'hub-2', jurisdiction: 'stack:2', amount: 30n },
		}]);
		expect(seenBy(entityId, 'settled')).toEqual([]);
	}
	expect(seenBy('hub', 'resting')).toEqual([]);
	expect(seenBy('me', 'clear_requested')).toMatchObject([{ status: 'closing', closingSince: 200 }]);
});

test('a wallet that did nothing for two days dates its order with the device clock, so the order can open', async () => {
	const address = (byte: string) => `0x${byte.repeat(20)}`;
	const [user, hub, targetUser, targetHub] = [entity('11'), entity('22'), entity('33'), entity('44')];
	const account = makeAccount(user, hub);
	const token = account.state.deltas.get(1);
	if (!token) throw new Error('TEST_SOURCE_TOKEN_MISSING');
	putTestAccountDelta(account, { ...token, offdelta: 1_000n });
	const createdAt = async (timestamp: number) => {
		const plan = await planSwap({ deriveSwapNetAuthorization, planSwapCommand, resolveEntityProposerId }, {
			mode: 'cross',
			frame: {
				activeEntity: { core: { timestamp, height: 42 } },
				entities: [
					{ entityId: hub, signerId: address('52'), isHub: true },
					{ entityId: targetHub, signerId: address('54'), isHub: true },
				],
			} as unknown as RuntimeAdapterViewFrame,
			source: {
				entityId: user, signerId: address('51'), hubEntityId: hub,
				jurisdiction: `stack:11155111:${address('61')}`, account: account.state,
			},
			target: {
				entityId: targetUser, signerId: address('53'), hubEntityId: targetHub,
				jurisdiction: `stack:728126428:${address('62')}`, account: null,
			},
			giveTokenId: 1, giveTokenDecimals: 6, wantTokenId: 3, wantTokenDecimals: 6,
			giveAmount: 1_000n, priceTicks: 10_000n, expectedWantAmount: 1_000n, routeValue: 'cross',
		});
		if (plan.mode !== 'cross') throw new Error('TEST_CROSS_PLAN_MISSING');
		return plan.crossJurisdictionIntent;
	};
	const now = Date.now();
	expect(crossJOpeningTimeError(await createdAt(now - 2 * 86_400_000), now)).toBeNull();
	// A device clock that is behind never dates an order before the Entity's own last frame.
	expect((await createdAt(now + 3_600_000)).createdAt).toBe(now + 3_600_000);
});
