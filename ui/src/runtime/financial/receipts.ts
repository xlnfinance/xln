import { observeTourPayment } from '../../tour/observations';
import { useReceipts } from './receipt-state';
import { routeTimings } from './route-timings';
import { PAYMENT_FAILED_DETAIL } from './movement-projection';
import type { RuntimeNotificationPage } from '@xln/core/node/api/runtime-adapter/read/notification-feed';
import {
	createPaymentTerminalMonitor,
	PAYMENT_TERMINAL_EVENT_NAMES,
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
	const response = await adapter.read<RuntimeNotificationPage>('notification-feed', {
		fromHeight: request.fromHeight,
		toHeight: request.toHeight,
		limit: 500,
		entityId: request.entityId,
		eventNames: [...PAYMENT_TERMINAL_EVENT_NAMES, 'HtlcInitiated'],
	});
	for (const receipt of response.receipts) for (const log of receipt.logs) {
		if (log.message === 'HtlcInitiated' && log.data) {
			routeTimings.initiated(request.runtimeId, receipt.height, log.data);
			observeTourPayment({
				runtimeId: request.runtimeId, height: receipt.height, name: 'HtlcInitiated', data: log.data,
			});
		}
	}
	return { scannedThroughHeight: response.toHeight, receipts: response.receipts, incoming: response.incoming };
}

/**
 * Follow the connected runtime and the active entity; every committed height
 * drains the durable frame journals for terminal payment events.
 */
export function startPaymentTerminal(): () => void {
	const monitor = createPaymentTerminalMonitor({
		readPage: readReceipts,
		onEvent: event => {
			routeTimings.terminal(event);
			observeTourPayment(event);
			if (event.name === 'HtlcFailed') {
				useApp.getState().toast(`Payment failed. ${PAYMENT_FAILED_DETAIL}`, 'danger');
				return;
			}
			useReceipts.getState().show(event);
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
