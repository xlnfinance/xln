import { create } from 'zustand';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import type { SwapReceiptEvent } from './swap-receipt-view';
import {
	paymentReceiptFacts,
	paymentSubmissionKey,
	resolveSettlementElapsedMs,
} from './payment-receipt-view';

export type PaymentReceipt = {
	id: string;
	runtimeId: string;
	height: number;
	name: PaymentTerminalEvent['name'];
	data: Record<string, unknown>;
	observedAt: number;
	elapsedMs: number | null;
};

type PendingSubmission = { id: number; atMs: number; ambiguous: boolean };

type ReceiptState = {
	latest: PaymentReceipt | null;
	opened: PaymentReceipt | SwapReceiptEvent | null;
	pendingSubmissions: Record<string, PendingSubmission[]>;
	markSubmitted: (key: string, atMs?: number) => number;
	clearSubmitted: (key: string, id: number) => void;
	/** Without an event it opens the notice on screen; with one, the receipt of that committed event. */
	open: (event?: PaymentTerminalEvent) => void;
	/** A swap keeps its record in its notice, so a later payment never takes the receipt away. */
	openSwap: (event: SwapReceiptEvent) => void;
	close: () => void;
	dismissNotification: () => void;
	show: (event: PaymentTerminalEvent) => void;
	dismiss: () => void;
};

let receiptSeq = 0;
let submissionSeq = 0;
export const RECEIPT_NOTICE_MS = 15_000;

export const useReceipts = create<ReceiptState>((set, get) => ({
	latest: null,
	opened: null,
	pendingSubmissions: {},
	markSubmitted: (key, atMs) => {
		const id = ++submissionSeq;
		const now = atMs ?? Date.now();
		set(state => {
			const existing = state.pendingSubmissions[key] ?? [];
			// Preserve every unfinished entry so an overdue (>60s) send cannot be pruned before finality and let B steal its timing.
			const overlaps = existing.length > 0;
			const nextList: PendingSubmission[] = [
				...existing.map(entry => (overlaps ? { ...entry, ambiguous: true } : entry)),
				{ id, atMs: now, ambiguous: overlaps },
			];
			return {
				// Retire the previous notice before the first await. Only a committed event
				// can offer another receipt. Leave any document already open untouched.
				latest: null,
				pendingSubmissions: {
					...state.pendingSubmissions,
					[key]: nextList,
				},
			};
		});
		return id;
	},
	clearSubmitted: (key, id) => {
		set(state => {
			const existing = state.pendingSubmissions[key];
			if (!existing) return state;
			const rest = existing.filter(entry => entry.id !== id);
			const next = { ...state.pendingSubmissions };
			if (rest.length > 0) next[key] = rest;
			else delete next[key];
			return { pendingSubmissions: next };
		});
	},
	open: event => set(event
		? { opened: { ...event, id: `receipt-${++receiptSeq}`, observedAt: Date.now(), elapsedMs: null } }
		: { opened: get().latest, latest: null }),
	openSwap: opened => set({ opened }),
	close: () => set({ opened: null }),
	dismissNotification: () => set({ latest: null }),
	show: event => {
		const id = `receipt-${++receiptSeq}`;
		const observedAt = Date.now();
		let matchedSubmittedAtMs: number | null = null;
		let nextPending: Record<string, PendingSubmission[]> | undefined;
		if (event.name === 'HtlcFinalized' || event.name === 'HtlcFailed') {
			const facts = paymentReceiptFacts(event.name, event.data);
			const fromEntity = String(event.data['fromEntity'] ?? event.data['entityId'] ?? '');
			const toEntity = String(event.data['toEntity'] ?? '');
			const key = paymentSubmissionKey(fromEntity, toEntity, facts.tokenId, facts.amount?.toString() ?? '');
			const existing = get().pendingSubmissions[key] ?? [];
			const consumed = existing[0];
			const rest = existing.slice(1);
			if (event.name === 'HtlcFinalized' && consumed && !consumed.ambiguous) {
				matchedSubmittedAtMs = consumed.atMs;
			}
			if (key in get().pendingSubmissions) {
				nextPending = { ...get().pendingSubmissions };
				if (rest.length > 0) nextPending[key] = rest;
				else delete nextPending[key];
			}
		}
		const elapsedMs = resolveSettlementElapsedMs(event.data, matchedSubmittedAtMs, observedAt, event.name);
		set({
			...(nextPending ? { pendingSubmissions: nextPending } : {}),
			latest: {
				id,
				runtimeId: event.runtimeId,
				height: event.height,
				name: event.name,
				data: event.data,
				observedAt,
				elapsedMs,
			},
		});
		// A short notice: it leaves on its own unless a newer receipt replaced it.
		setTimeout(() => {
			if (get().latest?.id === id) set({ latest: null });
		}, RECEIPT_NOTICE_MS);
	},
	dismiss: () => set({ latest: null, opened: null, pendingSubmissions: {} }),
}));
