import { sendRuntimeInput, WalletCommandsPausedError } from '../commands';
import { getXLN } from '../xln-loader';
import { withPerfWatchdog } from '../perf-watchdog';
import { paymentSubmissionKey } from './payment-receipt-view';
import { useReceipts } from './receipt-state';
import type { PaymentDeliveryMode } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterPaymentRoutesResponse, RuntimeAdapterSendResult } from '@xln/core/node/api/runtime-adapter/types';
import { buildPaymentRuntimeInput, type PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import { getEmbeddedEnv, requireAdapter } from '../adapter';
import { routeKey, routeTimings } from './route-timings';

export type { PaymentRouteQuote };

export type DeliveryOption = {
	value: PaymentDeliveryMode;
	label: string;
	description: string;
	recommended?: boolean;
};

/** Same four modes and default as the SvelteKit PaymentPanel, said in plain words. */
export const DELIVERY_OPTIONS: readonly DeliveryOption[] = [
	{ value: 'instant', label: 'Instant', description: 'Both wallets online', recommended: true },
	{ value: 'async', label: 'Async', description: 'Recipient can be offline' },
	{ value: 'direct', label: 'Direct', description: 'Shared account only' },
	{ value: 'trusted', label: 'Trusted', description: 'One hub holds the money until the payee is online' },
];

const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/;

export const isEntityId = (value: string): boolean => ENTITY_ID_RE.test(value.trim().toLowerCase());

/**
 * Routes come from the Runtime's own pathfinder through the adapter, identical in
 * embedded and remote mode (`payment-routes` mirrors the server rpc-ws
 * findPaymentRoutes). The UI never invents a route the Runtime would not sign.
 */
export async function quotePaymentRoutes(input: {
	sourceEntityId: string;
	targetEntityId: string;
	tokenId: number;
	amount: bigint;
	fundingAccountId?: string;
	discovery?: 'relay' | 'local';
}): Promise<PaymentRouteQuote[]> {
	const adapter = requireAdapter();
	if (input.discovery === 'local' && adapter.mode !== 'embedded') {
		throw new Error('Local search requires a wallet running on this device.');
	}
	const response = await adapter.read<RuntimeAdapterPaymentRoutesResponse>('payment-routes', {
		...(input.discovery ? { discovery: input.discovery } : {}),
		sourceEntityId: input.sourceEntityId,
		targetEntityId: input.targetEntityId,
		tokenId: input.tokenId,
		amount: input.amount.toString(),
		...(input.fundingAccountId ? { fundingAccountId: input.fundingAccountId } : {}),
	});
	const quotes: PaymentRouteQuote[] = response.routes.map(route => ({
		path: route.path.map(id => id.toLowerCase()),
		hops: route.hops.map(hop => ({
			from: hop.from.toLowerCase(),
			to: hop.to.toLowerCase(),
			fee: BigInt(hop.fee),
			feePPM: hop.feePPM,
		})),
		totalFee: BigInt(route.totalFee),
		senderAmount: BigInt(route.senderAmount),
		recipientAmount: BigInt(route.recipientAmount),
	}));
	return sortRoutes(quotes);
}

/** Cold start uses cost and stable path identity. Hop count is not a timing signal. */
export function sortRoutes(routes: readonly PaymentRouteQuote[]): PaymentRouteQuote[] {
	return [...routes].sort((a, b) => {
		if (a.totalFee !== b.totalFee) return a.totalFee < b.totalFee ? -1 : 1;
		const left = routeKey(a), right = routeKey(b);
		return left === right ? 0 : left < right ? -1 : 1;
	});
}

/** Direct needs a bilateral route; trusted needs exactly one gateway. */
export function eligibleRoutes(routes: readonly PaymentRouteQuote[], mode: PaymentDeliveryMode): PaymentRouteQuote[] {
	return routes.filter(route => {
		if (mode === 'direct') return route.path.length === 2;
		if (mode === 'trusted') return route.path.length === 3;
		return true;
	});
}

export function routeModeError(route: PaymentRouteQuote | null, mode: PaymentDeliveryMode): string | null {
	if (!route) return null;
	if (mode === 'direct' && route.path.length !== 2) return 'Direct delivery requires a bilateral route.';
	if (mode === 'trusted' && route.path.length !== 3) return 'Trusted delivery requires exactly one hub.';
	return null;
}

/** An open wallet reads every few seconds. Longer than this means that the page slept or its node was silent. */
const CHAIN_READ_RECENTLY_MS = 30_000;

/** Opening the wallet waits for the chain already. This is for a page that wakes up with its laptop. */
async function readChainAfterSleep(entityId: string): Promise<void> {
	const env = getEmbeddedEnv();
	const owner = env && Array.from(env.state.eReplicas.values())
		.find(replica => replica.entityId.toLowerCase() === entityId.toLowerCase());
	const network = owner?.state.config.jurisdiction?.name;
	if (!env || !network) return;
	try {
		await (await getXLN()).readChainBeforePaying(env, network, { unlessReadWithinMs: CHAIN_READ_RECENTLY_MS });
	} catch (error) {
		console.warn('[payment] the chain could not be read, so nothing was sent', error);
		throw new WalletCommandsPausedError('j-catchup');
	}
}

/** The exact RuntimeInput the SvelteKit PaymentPanel submits, through the same adapter command lane. */
export async function submitPayment(input: {
	entityId: string;
	signerId: string;
	targetEntityId: string;
	tokenId: number;
	deliveryMode: PaymentDeliveryMode;
	description: string;
	network?: string;
	route: PaymentRouteQuote;
}): Promise<RuntimeAdapterSendResult> {
	const runtimeInput = buildPaymentRuntimeInput(input);
	const adapter = requireAdapter();
	const firstHop = input.route.path[1] ?? input.targetEntityId;
	const key = paymentSubmissionKey(input.entityId, firstHop, input.tokenId, input.route.recipientAmount.toString());
	const submissionId = useReceipts.getState().markSubmitted(key);
	const dropTiming = input.deliveryMode === 'instant' && input.network
		? routeTimings.begin({
			runtimeId: adapter.runtimeId,
			network: input.network,
			tokenId: input.tokenId,
			route: input.route,
			description: input.description,
			height: adapter.currentHeight,
		})
		: null;
	try {
		if (input.deliveryMode === 'instant' || input.deliveryMode === 'async') await readChainAfterSleep(input.entityId);
		return await withPerfWatchdog('payment', () => sendRuntimeInput(runtimeInput, { expectedAdapter: adapter }));
	} catch (error) {
		dropTiming?.();
		useReceipts.getState().clearSubmitted(key, submissionId);
		throw error;
	}
}
