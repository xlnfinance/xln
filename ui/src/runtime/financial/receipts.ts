import { observeTourPayment } from '../../tour/observations';
import { useReceipts } from './receipt-state';
import { settlementRefusedDetail } from './movement-batch';
import { routeTimings } from './route-timings';
import { paymentFailedDetail } from './movement-projection';
import { outcomeNotice } from './outcomes';
import { isSwapReceipt } from './swap-receipt-view';
import { useCancelRequests } from './cancel-requests';
import { formatAmount } from '../format';
import { getTokenMeta } from '../token-meta';
import {
	createPaymentTerminalMonitor,
	readTerminalPage,
	sharedPaymentTerminalCursorStore,
	sharedPaymentTerminalSeenEventStore,
	type PaymentTerminalReadRequest,
	type PaymentTerminalReceiptPage,
} from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { getAdapter } from '../adapter';
import { useApp } from '../store';

/**
 * A settled payment surfaces as a receipt the moment its terminal frame log is
 * durable. Same monitor, same event names and the same durable cursor as the
 * SvelteKit View: no polling of live state, no optimistic toasts.
 */
const normalizeId = (value: unknown): string =>
	String(value || '')
		.trim()
		.toLowerCase();

async function readReceipts(request: PaymentTerminalReadRequest): Promise<PaymentTerminalReceiptPage> {
	const adapter = getAdapter();
	if (!adapter || adapter.status !== 'connected') throw new Error('PAYMENT_TERMINAL_ADAPTER_DISCONNECTED');
	if (normalizeId(adapter.runtimeId) !== request.runtimeId) {
		throw new Error(`PAYMENT_TERMINAL_ADAPTER_MISMATCH:${request.runtimeId}`);
	}
	const response = await readTerminalPage(adapter, request, true);
	for (const receipt of response.receipts) for (const log of receipt.logs) {
		if (log.message === 'HtlcInitiated' && log.data) {
			routeTimings.initiated(request.runtimeId, receipt.height, log.data);
			observeTourPayment({
				runtimeId: request.runtimeId, height: receipt.height, name: 'HtlcInitiated', data: log.data,
			});
		}
	}
	return response;
}

/**
 * Follow the connected runtime and the active entity; every committed height
 * drains the durable frame journals for terminal payment events.
 */
export function startPaymentTerminal(): () => void {
	const monitor = createPaymentTerminalMonitor({
		readPage: readReceipts,
		onEvent: event => {
			if (event.name === 'SettlementRefused') {
				useApp.getState().toast(settlementRefusedDetail(String(event.data['reason'] ?? '')), 'danger', `settlement:${event.height}`);
				return;
			}
			routeTimings.terminal(event);
			observeTourPayment(event);
			if (event.name === 'HtlcFailed') {
				useApp.getState().toast(`Payment failed. ${paymentFailedDetail(event.data['reason'])}`, 'danger', `failed:${event.height}`);
				return;
			}
			useReceipts.getState().show(event);
		},
		onOutcome: event => {
			// A refused cancel leaves the order as it was, so its row offers the cancel again.
			if (event.name === 'CommandRefused') {
				useCancelRequests.getState().forget(String(event.data['offerId'] ?? event.data['orderId'] ?? ''));
			}
			const notice = outcomeNotice(event, (tokenId, amount) => {
				const { decimals, symbol } = getTokenMeta(tokenId);
				return `${formatAmount(amount, decimals, decimals)} ${symbol}`;
			});
			if (notice) useApp.getState().toast(notice.text, notice.kind, notice.key, isSwapReceipt(event) ? event : undefined);
		},
		onError: error => {
			const message = error instanceof Error ? error.message : String(error);
			// The toast is for the user; the console line is for whoever debugs a missing receipt.
			console.error('[payment-terminal]', message);
			useApp.getState().toast(message, 'danger');
		},
		cursorStore: sharedPaymentTerminalCursorStore,
		seenEventStore: sharedPaymentTerminalSeenEventStore,
	});

	let lastKey = '';
	const sync = (): void => {
		const state = useApp.getState();
		const adapter = getAdapter();
		const observation = {
			runtimeId: adapter?.runtimeId ?? '',
			entityId: state.activeEntityId ?? '',
			height: state.height,
			connected: Boolean(adapter) && state.adapterStatus === 'connected' && !state.booting,
		};
		const key = `${observation.runtimeId}|${observation.entityId}|${observation.height}|${observation.connected ? 1 : 0}`;
		if (key === lastKey) return;
		lastKey = key;
		monitor.observe(observation);
	};
	sync();
	const unsubscribe = useApp.subscribe(sync);
	return () => {
		unsubscribe();
		monitor.stop();
	};
}
