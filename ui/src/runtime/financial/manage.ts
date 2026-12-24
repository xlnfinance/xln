/**
 * Account management: the same entity txs the SvelteKit "Configure" panel
 * sends (collateral request, add token, dispute prepare/finalize, settlement
 * signature, credit request). Pure helpers over the account document the
 * view-frame already carries; nothing here reads the env.
 */
import type { TokenDecimals } from '@xln/core/account/tx/units';
import type { EntityTx, JBatch, RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import type { SettlementOp } from '@xln/core/types/account';
import { rebalanceFeeFor, type RebalanceFeePolicy } from '@xln/core/account/tx/handlers/rebalance/request-collateral';
export { counterpartyFeePolicy, buildRequestCollateralTx } from '@xln/frontend/lib/components/Entity/account/collateral-quote';
import type { TokenCatalogEntry } from '../token-meta';
import { tokenCatalogMeta } from './swap-assets/metadata';

/** One account as the view-frame carries it (native maps instead of persistent collections). */
export type AccountDoc = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
type DisputeAccountDoc = Pick<AccountDoc, 'status' | 'activeDispute' | 'disputePrepare'> & {
	state: Pick<AccountDoc['state'], 'leftEntity' | 'rightEntity'>;
};
type DisputeBatch = { disputeStarts: ReadonlyArray<Pick<JBatch['disputeStarts'][number], 'counterentity'>> };

export type FeePolicy = RebalanceFeePolicy;

export const collateralFee = rebalanceFeeFor;

/** Adds a token lane with zero credit; "Extend credit" sets the line afterwards. */
export function buildAddTokenTx(counterpartyEntityId: string, tokenId: number): EntityTx {
	return { type: 'extendCredit', data: { counterpartyEntityId, tokenId, amount: 0n } };
}

export function buildPrepareDisputeTx(counterpartyEntityId: string, description = 'dispute-prepare-from-configure'): EntityTx {
	return { type: 'prepareDispute', data: { counterpartyEntityId, description } };
}

export function buildDisputeFinalizeTx(counterpartyEntityId: string, description = 'dispute-finalize-from-configure'): EntityTx {
	return { type: 'disputeFinalize', data: { counterpartyEntityId, description } };
}

/** Clears a settlement that nobody has signed; the Account keeps its money as it was. */
export function buildSettleRejectTx(counterpartyEntityId: string): EntityTx {
	return { type: 'settle_reject', data: { counterpartyEntityId } };
}

export function buildSettleApproveTx(counterpartyEntityId: string, workspaceHash: string): EntityTx {
	return { type: 'settle_approve', data: { counterpartyEntityId, workspaceHash } };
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
	core: Pick<NonNullable<RuntimeAdapterViewFrame['activeEntity']>['core'], 'timestamp' | 'crontabState'> | null | undefined,
	counterpartyId: string,
	timeout: number,
): number | null {
	const now = Number(core?.timestamp ?? 0);
	if (timeout <= 0 || now < timeout * 1000) return null;
	const wakeAt = core?.crontabState?.hooks.get(`dispute-deadline:${counterpartyId.toLowerCase()}`)?.triggerAt ?? 0;
	return wakeAt > now + ENTITY_RETRY_MS ? wakeAt : null;
}

export type SettlementPhase = 'none' | 'awaiting_you' | 'awaiting_them' | 'ready' | 'submitted' | 'draft';

export type SettlementView = {
	phase: SettlementPhase;
	label: string;
	workspaceHash: string;
	memo: string;
	ops: SettlementOp[];
	/** Operations beyond the ones in `ops`; what is not shown must not be signed. */
	hiddenOps: number;
	/** We proposed (or last edited) the workspace. */
	proposedByUs: boolean;
	/** We are the side that submits the batch on-chain. */
	weExecute: boolean;
	signedByUs: boolean;
	signedByThem: boolean;
	revision: number;
	/** Our last step waits for the other side to sign its Account frame; the next one must wait too. */
	stepPending: boolean;
	/** Nobody has signed, so either side may still clear it. */
	cancellable: boolean;
};

/** Same reading of the workspace as the SvelteKit account preview: sign only when it is our turn. */
export function settlementView(doc: Pick<AccountDoc, 'settlement' | 'settlementPending'> | null | undefined, isLeft: boolean): SettlementView | null {
	const workspace = doc?.settlement;
	const stepPending = doc?.settlementPending === true;
	// Our proposal left, but the other side has not signed the Account frame that carries it.
	if (!workspace) return stepPending ? {
		phase: 'awaiting_them', label: 'Awaiting counterparty signature', workspaceHash: '', memo: '', ops: [], hiddenOps: 0,
		proposedByUs: true, weExecute: true, signedByUs: false, signedByThem: false, revision: 0, stepPending, cancellable: false,
	} : null;
	const proposedByUs = workspace.lastModifiedByLeft === isLeft;
	const signedByUs = isLeft ? workspace.leftSigned : workspace.rightSigned;
	const signedByThem = isLeft ? workspace.rightSigned : workspace.leftSigned;
	const status = String(workspace.status || '');
	let phase: SettlementPhase = 'none';
	let label = status.replace(/_/g, ' ');
	if (status === 'awaiting_counterparty') {
		if (!proposedByUs && !signedByUs) {
			phase = 'awaiting_you';
			label = 'Awaiting your signature';
		} else {
			phase = 'awaiting_them';
			label = proposedByUs ? 'Awaiting counterparty signature' : 'Awaiting signature';
		}
	} else if (status === 'ready_to_submit') {
		phase = 'ready';
		label = 'Both signed · going on-chain';
	} else if (status === 'submitted') {
		phase = 'submitted';
		label = 'Pending on-chain confirmation';
	} else if (status === 'draft') {
		phase = 'draft';
		label = 'Draft';
	}
	return {
		phase,
		label,
		workspaceHash: String(workspace.workspaceHash || ''),
		memo: String(workspace.memo || ''),
		ops: workspace.ops,
		hiddenOps: workspace.opCount - workspace.ops.length,
		proposedByUs,
		weExecute: workspace.executorIsLeft === isLeft,
		signedByUs,
		signedByThem,
		revision: Number(workspace.revision || 0),
		stepPending,
		cancellable: workspace.cancellable,
	};
}

export function unverifiedSettlementTokenIds(
	ops: readonly SettlementOp[],
	catalog: readonly TokenCatalogEntry[],
): number[] {
	const missing = new Set<number>();
	for (const op of ops) {
		if (tokenCatalogMeta(catalog, op.tokenId).verified !== true) {
			missing.add(op.tokenId);
		}
	}
	return [...missing].sort((left, right) => left - right);
}

export function formatSettlementAmount(
	tokenId: number,
	amount: bigint,
	catalog: readonly TokenCatalogEntry[],
	formatMoneyFn: (amount: bigint, decimals: TokenDecimals) => string,
): string {
	const meta = tokenCatalogMeta(catalog, tokenId);
	if (meta.verified !== true) {
		return `${amount.toString()} base units (token #${tokenId}, unverified decimals)`;
	}
	return `${formatMoneyFn(amount, meta.decimals)} ${meta.symbol} (#${tokenId})`;
}

export function describeSettlementOp(op: SettlementOp, money: (tokenId: number, amount: bigint) => string, proposedByUs: boolean, isLeft?: boolean): string {
	const who = proposedByUs ? 'your' : 'their';
	switch (op.type) {
		case 'r2c':
			return `${money(op.tokenId, op.amount)} from ${who} reserve into collateral`;
		case 'c2r':
			return `${money(op.tokenId, op.amount)} of collateral to ${who} reserve`;
		case 'r2r':
			return `${money(op.tokenId, op.amount)} reserve to reserve`;
		case 'forgive': {
			const debtorSide = isLeft === undefined ? (op.leftIsDebtor ? 'left' : 'right') : op.leftIsDebtor === isLeft ? 'your' : 'their';
			return `forgive ${debtorSide} debt #${op.debtIndex} (seq ${op.createdSeq}) in token ${op.tokenId}`;
		}
		case 'rawDiff': {
			const signedDelta = (value: bigint): string => `${value > 0n ? '+' : ''}${money(op.tokenId, value)}`;
			if (isLeft === undefined) {
				return `raw diff · left reserve ${signedDelta(op.leftDiff)} · right reserve ${signedDelta(op.rightDiff)} · collateral ${signedDelta(op.collateralDiff)} · left share ${signedDelta(op.ondeltaDiff)}`;
			}
			const yourReserve = isLeft ? op.leftDiff : op.rightDiff;
			const theirReserve = isLeft ? op.rightDiff : op.leftDiff;
			const yourShare = isLeft ? op.ondeltaDiff : op.collateralDiff - op.ondeltaDiff;
			return `raw diff · your reserve ${signedDelta(yourReserve)} · their reserve ${signedDelta(theirReserve)} · collateral ${signedDelta(op.collateralDiff)} · your share ${signedDelta(yourShare)}`;
		}
		default:
			return 'settlement operation';
	}
}

/** 'credit-<16 hex>': the Account replay id of one credit request. */
export function newCreditRequestId(): string {
	const bytes = new Uint8Array(8);
	crypto.getRandomValues(bytes);
	return `credit-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function buildRequestCreditTx(counterpartyEntityId: string, tokenId: number, amount: bigint): EntityTx {
	if (amount <= 0n) throw new Error('Enter a positive amount');
	return { type: 'requestCredit', data: { counterpartyEntityId, tokenId, amount, requestId: newCreditRequestId() } };
}

/**
 * Ask the hub for a credit line inside bilateral Account consensus. A user
 * cannot set the hub's own limit: our signed `credit_request` commits in the
 * account, then the hub answers with its own credit line (the smaller of the
 * request and the protocol cap; it never lowers a larger existing line).
 */
export async function requestCreditFromHub(input: { entityId: string; signerId: string; hubEntityId: string; tokenId: number; amount: bigint }): Promise<void> {
	const tx = buildRequestCreditTx(input.hubEntityId, input.tokenId, input.amount);
	const { sendEntityTxs } = await import('../tx');
	await sendEntityTxs(input.entityId, input.signerId, [tx]);
}
