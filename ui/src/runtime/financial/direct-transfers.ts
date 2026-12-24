import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Interface } from 'ethers';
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
	/** The signed bytes. They can be mined once, so sending them again never pays twice. */
	rawTransaction: string;
	/** The number of the transaction at its address. TRON has none: there the bytes expire instead. */
	nonce: number;
	entityId: string;
	/** The own chain address that paid. */
	signerId: string;
	/** The address that received. */
	address: string;
	tokenId: number;
	amount: bigint;
	/** Committed Runtime height at the signature: it names the page of Activity that shows the record. */
	height: number;
	timestamp: number;
	state: 'sent' | 'confirmed' | 'failed' | 'lost';
};

const KEY = 'xln-ui-signed-transfers';
const ASK_AGAIN_MS = 5_000;
const OUTCOME = {
	sent: { tone: 'inflight', state: 'confirming', detail: 'Waiting for the network to confirm. Do not send it again: this device keeps trying, and the transfer stays in Activity.' },
	confirmed: { tone: 'settled', state: 'done', detail: '' },
	failed: { tone: 'failed', state: 'failed', detail: 'The network refused it. The money is still at your address; only the gas is spent.' },
	lost: { tone: 'failed', state: 'failed', detail: 'The network never took it. The money is still at your address.' },
} as const satisfies Record<DirectTransfer['state'], Pick<Movement, 'tone' | 'state' | 'detail'>>;

const isStoredTransfer = (value: unknown): value is Omit<DirectTransfer, 'amount'> & { amount: string } =>
	isRecord(value) &&
	['txHash', 'rawTransaction', 'entityId', 'signerId', 'address', 'amount', 'state'].every(field => typeof value[field] === 'string') &&
	['nonce', 'tokenId', 'height', 'timestamp'].every(field => Number.isSafeInteger(value[field])) &&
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

/** One record per transaction: written before it leaves, and again with the answer of the chain. */
function recordTransfer(transfer: DirectTransfer): void {
	const transfers = [transfer, ...readTransfers().filter(entry => entry.txHash !== transfer.txHash)];
	localStorage.setItem(KEY, JSON.stringify(transfers.map(entry => ({ ...entry, amount: entry.amount.toString() }))));
	for (const notify of listeners) notify();
}

type TransferChain = Pick<JAdapter, 'mode' | 'broadcastPreparedTransaction' | 'getTronExpiryEvidence'> & {
	provider: Pick<JAdapter['provider'], 'getTransactionCount' | 'getTransactionReceipt'>;
};

/** Another transaction took the number of this one, or its time ran out: it can no longer be mined. */
const isTooLate = async (chain: TransferChain, { rawTransaction, signerId, nonce }: DirectTransfer): Promise<boolean> =>
	chain.mode === 'tron'
		? Boolean(await chain.getTronExpiryEvidence?.(rawTransaction))
		: (await chain.provider.getTransactionCount(signerId)) > nonce;

/**
 * Only the chain says what became of a signed transfer. An answer that got lost is no refusal, so until the chain
 * knows it the same bytes go out again. "Too late" is read first: a transfer that was mined in between has a receipt.
 */
async function followTransfer(chain: TransferChain, transfer: DirectTransfer): Promise<void> {
	const tooLate = await isTooLate(chain, transfer);
	const receipt = await chain.provider.getTransactionReceipt(transfer.txHash);
	if (receipt) recordTransfer({ ...transfer, state: receipt.status === 1 ? 'confirmed' : 'failed' });
	else if (tooLate) recordTransfer({ ...transfer, state: 'lost' });
	else await chain.broadcastPreparedTransaction(transfer.rawTransaction);
}

/** Goes on with the transfers that were still on their way when this device last looked. */
async function followDirectTransfers(entityId: string): Promise<void> {
	const { getEmbeddedEnv } = await import('../adapter');
	// Only a Runtime on this device can ask its chain, and only it sends such transfers.
	if (!getEmbeddedEnv()) return;
	const { hostedJAdapter } = await import('./move');
	for (const transfer of readTransfers()) {
		if (transfer.entityId !== normalizeId(entityId) || transfer.state !== 'sent') continue;
		await followTransfer(await hostedJAdapter(transfer.entityId, transfer.signerId), transfer);
	}
}

const ERC20 = new Interface(['function transfer(address to, uint256 amount)']);

/**
 * Resolves with the transaction hash. From the moment the signed transfer is written down the money may be gone, so a
 * send without an answer is no failed send. It rejects only while nothing has left this device.
 */
export async function sendDirectTransfer(
	chain: TransferChain & Pick<JAdapter, 'prepareDurableTransaction'>,
	signerKey: Uint8Array,
	tokenAddress: string,
	draft: Omit<DirectTransfer, 'txHash' | 'rawTransaction' | 'nonce' | 'timestamp' | 'state'>,
): Promise<string> {
	const request = { to: tokenAddress, data: ERC20.encodeFunctionData('transfer', [draft.address, draft.amount]), value: 0n };
	const { transactionHash } = await chain.prepareDurableTransaction(signerKey, request, async prepared => {
		const transfer: DirectTransfer = {
			...draft,
			txHash: prepared.transactionHash,
			rawTransaction: prepared.rawTransaction,
			nonce: prepared.transactionNonce,
			timestamp: Date.now(),
			state: 'sent',
		};
		try {
			recordTransfer(transfer);
		} catch (error) {
			console.error('[direct-transfers] this browser could not save the transfer, so it was not sent', error);
			return 'rejected';
		}
		// It leaves while its number is still held: the next transaction of this address asks the network for the next one.
		await followTransfer(chain, transfer).catch(error => {
			console.error('[direct-transfers] the network did not answer, the same transfer goes out again', error);
		});
		return 'accepted';
	});
	return transactionHash;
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
	// The page may have closed before the receipt came, and a block may still be missing when it opens again.
	useEffect(() => {
		if (!open || !entityId) return;
		const ask = (): void => {
			followDirectTransfers(entityId).catch(error => console.error('[direct-transfers] the chain did not answer', error));
		};
		ask();
		const timer = setInterval(ask, ASK_AGAIN_MS);
		return () => clearInterval(timer);
	}, [open, entityId]);
	return own;
}
