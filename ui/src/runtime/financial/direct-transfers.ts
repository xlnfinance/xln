import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { JAdapter } from '@xln/core/jurisdiction/adapter/types';
import type { RuntimeAdapterReadQuery } from '@xln/core/node/api/public/runtime-module';
import { isRecord } from '@xln/core/support/boundary-guards';
import { normalizeId, type Movement } from './movement-projection';

/**
 * A transfer from the own chain address to another one is signed by the wallet key alone. No Entity takes part, so
 * the Runtime history never holds it: this device keeps the record, and the receipt and Activity read it from here.
 */
export type DirectTransfer = {
	txHash: string;
	entityId: string;
	/** The own chain address that paid. */
	signerId: string;
	/** The address that received. */
	address: string;
	tokenId: number;
	amount: bigint;
	/** Committed Runtime height at the broadcast: it names the page of Activity that shows the record. */
	height: number;
	timestamp: number;
	state: 'sent' | 'confirmed' | 'failed';
};

const KEY = 'xln-ui-direct-transfers';
const ASK_AGAIN_MS = 15_000;
const OUTCOME = {
	sent: { tone: 'inflight', state: 'confirming' },
	confirmed: { tone: 'settled', state: 'done' },
	failed: { tone: 'failed', state: 'failed' },
} as const satisfies Record<DirectTransfer['state'], Pick<Movement, 'tone' | 'state'>>;

const isStoredTransfer = (value: unknown): value is Omit<DirectTransfer, 'amount'> & { amount: string } =>
	isRecord(value) &&
	['txHash', 'entityId', 'signerId', 'address', 'amount', 'state'].every(field => typeof value[field] === 'string') &&
	['tokenId', 'height', 'timestamp'].every(field => Number.isSafeInteger(value[field])) &&
	/^\d+$/.test(String(value['amount'])) && Object.hasOwn(OUTCOME, String(value['state']));

let read: { text: string | null; transfers: readonly DirectTransfer[] } = { text: null, transfers: [] };
function readTransfers(): readonly DirectTransfer[] {
	const text = localStorage.getItem(KEY);
	if (text === read.text) return read.transfers;
	const stored: unknown = JSON.parse(text ?? '[]');
	if (!Array.isArray(stored) || !stored.every(isStoredTransfer)) throw new Error('DIRECT_TRANSFER_RECORD_INVALID');
	read = { text, transfers: stored.map(transfer => ({ ...transfer, amount: BigInt(transfer.amount) })) };
	return read.transfers;
}

const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

/** One record per transaction: written at the broadcast, and again with the answer of the chain. */
function recordTransfer(transfer: DirectTransfer): void {
	const transfers = [transfer, ...readTransfers().filter(entry => entry.txHash !== transfer.txHash)];
	localStorage.setItem(KEY, JSON.stringify(transfers.map(entry => ({ ...entry, amount: entry.amount.toString() }))));
	for (const notify of listeners) notify();
}

/** Asks the chain what became of the transfers that were still on their way when this device last looked. */
async function confirmDirectTransfers(entityId: string): Promise<void> {
	const { getEmbeddedEnv } = await import('../adapter');
	// Only a Runtime on this device can ask its chain, and only it sends such transfers.
	if (!getEmbeddedEnv()) return;
	const { hostedJAdapter } = await import('./move');
	for (const transfer of readTransfers()) {
		if (transfer.entityId !== normalizeId(entityId) || transfer.state !== 'sent') continue;
		const { provider } = await hostedJAdapter(transfer.entityId, transfer.signerId);
		const receipt = await provider.getTransactionReceipt(transfer.txHash);
		if (receipt) recordTransfer({ ...transfer, state: receipt.status === 1 ? 'confirmed' : 'failed' });
	}
}

/**
 * Resolves with the transaction hash as soon as the network has the transfer. From then on the money may be gone,
 * so a late receipt is not a failed send: the record stays on its way until the chain itself answers.
 */
export function sendDirectTransfer(
	chain: Pick<JAdapter, 'transferErc20'>,
	signerKey: Uint8Array,
	tokenAddress: string,
	draft: Omit<DirectTransfer, 'txHash' | 'timestamp' | 'state'>,
): Promise<string> {
	return new Promise((resolve, reject) => {
		let sent = false;
		const transfer = async (): Promise<void> => {
			try {
				await chain.transferErc20(signerKey, tokenAddress, draft.address, draft.amount, txHash => {
					sent = true;
					resolve(txHash);
					recordTransfer({ ...draft, txHash, timestamp: Date.now(), state: 'sent' });
				});
			} catch (error) {
				if (!sent) throw error;
				console.error('[direct-transfers] sent, but the receipt did not arrive', error);
			}
			await confirmDirectTransfers(draft.entityId);
		};
		transfer().catch(error => {
			if (sent) console.error('[direct-transfers] the chain did not say what became of a sent transfer', error);
			else reject(error);
		});
	});
}

export const directTransferMovement = (transfer: DirectTransfer): Movement => ({
	id: `direct-transfer:${transfer.txHash}`,
	kind: 'onchain',
	direction: 'out',
	title: 'Sent from your address',
	counterpartyId: null,
	viaId: null,
	hopOnly: false,
	tokenId: transfer.tokenId,
	amount: transfer.amount,
	fee: null,
	note: '',
	txHash: transfer.txHash,
	address: transfer.address,
	technical: false,
	...OUTCOME[transfer.state],
	detail: transfer.state === 'failed' ? 'The network refused it. The money is still at your address; only the gas is spent.' : '',
	height: transfer.height,
	timestamp: transfer.timestamp,
	hash: null,
	events: [],
});

/** Puts the records of this device into one page of the history: the same heights, dates and search words. */
export function withDirectTransfers(
	movements: Movement[],
	transfers: readonly DirectTransfer[],
	page: RuntimeAdapterReadQuery,
	nextBeforeHeight: number | null,
): Movement[] {
	const words = String(page.q ?? '').trim().toLowerCase();
	const shown = transfers.map(directTransferMovement).filter(({ height, timestamp, title, address, txHash }) =>
		height > (nextBeforeHeight ?? -1) && height <= (page.beforeHeight ?? Infinity) &&
		timestamp >= (page.fromTimestamp ?? 0) && timestamp <= (page.toTimestamp ?? Infinity) &&
		`${title} ${address} ${txHash}`.toLowerCase().includes(words));
	return shown.length === 0 ? movements : [...movements, ...shown].sort((left, right) => right.timestamp - left.timestamp);
}

export function useDirectTransfers(entityId: string | null): readonly DirectTransfer[] {
	const all = useSyncExternalStore(subscribe, readTransfers, readTransfers);
	const own = useMemo(() => all.filter(transfer => transfer.entityId === normalizeId(entityId)), [all, entityId]);
	const open = own.some(transfer => transfer.state === 'sent');
	// The page may have closed between the broadcast and the receipt, and a block may still be missing when it opens again.
	useEffect(() => {
		if (!open || !entityId) return;
		const ask = (): void => {
			confirmDirectTransfers(entityId).catch(error => console.error('[direct-transfers] the chain did not answer', error));
		};
		ask();
		const timer = setInterval(ask, ASK_AGAIN_MS);
		return () => clearInterval(timer);
	}, [open, entityId]);
	return own;
}
