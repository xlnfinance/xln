/** How a wallet starts, follows and ends a dispute. Every wallet, also the console, uses these. */
import type { JBatch } from '../../../jurisdiction/machine/batch';
import type { RuntimeAdapterViewFrame } from '../runtime-adapter/read/view-frame';
import type { EntityTx } from '../../../types/entity-tx';

type ViewedEntity = NonNullable<RuntimeAdapterViewFrame['activeEntity']>;
type ViewedAccount = ViewedEntity['accounts']['items'][number];
type DisputeAccountDoc = Pick<ViewedAccount, 'status' | 'activeDispute' | 'disputePrepare'> & {
	state: Pick<ViewedAccount['state'], 'leftEntity' | 'rightEntity'>;
};
type DisputeBatch = { disputeStarts: ReadonlyArray<Pick<JBatch['disputeStarts'][number], 'counterentity'>> };
type DisputeClock = Pick<ViewedEntity['core'], 'timestamp' | 'crontabState'>;

/** What the contract pays after a dispute, in the order in which it pays. Every place that offers a dispute says this. */
export const PAYOUT_RULE =
  'The part secured by collateral is paid to your Reserve. What the other side owes you beyond it is paid only from what they have in Reserve, and the rest stays their debt to you.';

export function buildPrepareDisputeTx(counterpartyEntityId: string, description = 'dispute-prepare-from-configure'): EntityTx {
	return { type: 'prepareDispute', data: { counterpartyEntityId, description } };
}

export function buildDisputeFinalizeTx(counterpartyEntityId: string, description = 'dispute-finalize-from-configure'): EntityTx {
	return { type: 'disputeFinalize', data: { counterpartyEntityId, description } };
}

/** Only an observed DisputeStarted opens the response window; a local placeholder still needs submission. */
export type DisputePhase = 'none' | 'preparing' | 'queued' | 'sent' | 'active' | 'closed';

export type DisputeView = {
	phase: DisputePhase;
	/** True when we started the on-chain dispute. */
	startedByUs: boolean;
	/** Unix seconds when the challenge window closes; 0 when not on-chain yet. */
	timeout: number;
	observedOnChain: boolean;
	finalizeQueued: boolean;
	reason: string;
};

export function disputeView(doc: DisputeAccountDoc | null | undefined, isLeft: boolean, draftBatch?: DisputeBatch | null): DisputeView {
	const active = doc?.activeDispute;
	if (active?.observedOnChain === true) {
		return {
			phase: 'active',
			startedByUs: active.startedByLeft === isLeft,
			timeout: Number(active.disputeTimeout || 0),
			observedOnChain: active.observedOnChain === true,
			finalizeQueued: active.finalizeQueued === true,
			reason: String(doc?.disputePrepare?.reason || ''),
		};
	}
	if (active) {
		const counterpartyId = isLeft ? doc?.state.rightEntity : doc?.state.leftEntity;
		const queued = draftBatch?.disputeStarts.some(start => start.counterentity === counterpartyId) ?? false;
		return { phase: queued ? 'queued' : 'sent', startedByUs: true, timeout: 0, observedOnChain: false, finalizeQueued: false, reason: String(doc?.disputePrepare?.reason || '') };
	}
	if (String(doc?.status || '') === 'dispute_preparing' || doc?.disputePrepare) {
		return { phase: 'preparing', startedByUs: true, timeout: 0, observedOnChain: false, finalizeQueued: false, reason: String(doc?.disputePrepare?.reason || '') };
	}
	// Account J-finality clears activeDispute but retains disputed status: the account is permanently closed.
	if (doc?.status === 'disputed') {
		return { phase: 'closed', startedByUs: false, timeout: 0, observedOnChain: false, finalizeQueued: false, reason: '' };
	}
	return { phase: 'none', startedByUs: false, timeout: 0, observedOnChain: false, finalizeQueued: false, reason: '' };
}

/** The Entity retries within 30 seconds while a batch or a reveal is on its way. Only a later wake is the contract's own delay. */
const ENTITY_RETRY_MS = 30_000;

/**
 * Unix milliseconds until which the contract refuses our finalization although the challenge window is over, or null.
 * The starter waits longer when the other side answered or a locked payment may still be claimed. The Entity knows the
 * exact moment and wakes itself at it.
 */
export function finalizeWaitsUntil(
	core: DisputeClock | null | undefined,
	counterpartyId: string,
	timeout: number,
): number | null {
	const now = Number(core?.timestamp ?? 0);
	if (timeout <= 0 || now < timeout * 1000) return null;
	const wakeAt = core?.crontabState?.hooks.get(`dispute-deadline:${counterpartyId.toLowerCase()}`)?.triggerAt ?? 0;
	return wakeAt > now + ENTITY_RETRY_MS ? wakeAt : null;
}
