import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { normalizeId } from './movement-projection';
import {
	followTransfer,
	readTransfers,
	subscribeDirectTransfers,
	type DirectTransfer,
} from './direct-transfers-core';

export {
	directTransferMovement,
	sendDirectTransfer,
	withDirectTransfers,
	type DirectTransfer,
} from './direct-transfers-core';

const ASK_AGAIN_MS = 5_000;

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

export function useDirectTransfers(entityId: string | null): readonly DirectTransfer[] {
	const all = useSyncExternalStore(subscribeDirectTransfers, readTransfers, readTransfers);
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
