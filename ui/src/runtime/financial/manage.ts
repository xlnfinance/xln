/**
 * Account management: the same entity txs the SvelteKit "Configure" panel
 * sends (collateral request, add token, dispute prepare/finalize, settlement
 * signature, credit request). Pure helpers over the account document the
 * view-frame already carries; nothing here reads the env.
 */
import type { TokenDecimals } from '@xln/core/account/tx/units';
import type { EntityTx, JBatch, JBatchState, RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import type { SettlementOp } from '@xln/core/types/account';
import { rebalanceFeeFor, type RebalanceFeePolicy } from '@xln/core/account/tx/handlers/rebalance/request-collateral';
export { counterpartyFeePolicy, buildRequestCollateralTx } from '@xln/frontend/lib/components/Entity/account/collateral-quote';
export {
	buildDisputeFinalizeTx, buildPrepareDisputeTx, disputeView, finalizeWaitsUntil, type DisputePhase, type DisputeView,
} from '@xln/core/node/api/disputes/wallet';
import type { TokenCatalogEntry } from '../token-meta';
import { tokenCatalogMeta } from './swap-assets/metadata';

/** One account as the view-frame carries it (native maps instead of persistent collections). */
export type AccountDoc = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
export type FeePolicy = RebalanceFeePolicy;

export const collateralFee = rebalanceFeeFor;

/** Adds a token lane with zero credit; "Extend credit" sets the line afterwards. */
export function buildAddTokenTx(counterpartyEntityId: string, tokenId: number): EntityTx {
	return { type: 'extendCredit', data: { counterpartyEntityId, tokenId, amount: 0n } };
}

/** Clears a settlement that nobody has signed; the Account keeps its money as it was. */
export function buildSettleRejectTx(counterpartyEntityId: string): EntityTx {
	return { type: 'settle_reject', data: { counterpartyEntityId } };
}

export function buildSettleApproveTx(counterpartyEntityId: string, workspaceHash: string): EntityTx {
	return { type: 'settle_approve', data: { counterpartyEntityId, workspaceHash } };
}

/** Re-queues a signed settlement into the J-batch draft if its batch entry was cleared. */
export function buildSettleExecuteTx(counterpartyEntityId: string): EntityTx {
	return { type: 'settle_execute', data: { counterpartyEntityId } };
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
	nonceAtSign?: number;
	/** Our last step waits for the other side to sign its Account frame; the next one must wait too. */
	stepPending: boolean;
	/** Nobody has signed, so either side may still clear it. */
	cancellable: boolean;
};

/** Same reading of the workspace as the SvelteKit account preview: sign only when it is our turn. */
export function settlementView(
	doc: (Pick<AccountDoc, 'settlement' | 'settlementPending'> & {
		state?: { jNonce?: number };
		shadow?: { observedSettledNonce?: number };
	}) | null | undefined,
	isLeft: boolean,
): SettlementView | null {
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
		const settledNonce = Math.max(Number(doc?.state?.jNonce ?? 0), Number(doc?.shadow?.observedSettledNonce ?? 0));
		const confirmed = typeof workspace.nonceAtSign === 'number' && settledNonce >= workspace.nonceAtSign;
		phase = 'submitted';
		label = confirmed ? 'Confirmed on-chain · awaiting peer claim' : 'Pending on-chain confirmation';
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
		...(workspace.nonceAtSign === undefined ? {} : { nonceAtSign: workspace.nonceAtSign }),
		stepPending,
		cancellable: workspace.cancellable,
	};
}

const batchHasSettlementFor = (
	batch: Pick<JBatch, 'settlements' | 'collateralToReserve'>,
	selfEntityId: string,
	counterpartyEntityId: string,
	nonce: number,
): boolean => {
	const self = selfEntityId.toLowerCase();
	const peer = counterpartyEntityId.toLowerCase();
	return batch.settlements.some(op => {
		if (op.nonce !== nonce) return false;
		const left = op.leftEntity.toLowerCase();
		const right = op.rightEntity.toLowerCase();
		return (left === self && right === peer) || (left === peer && right === self);
	}) || batch.collateralToReserve.some(op =>
		op.nonce === nonce && op.counterparty.toLowerCase() === peer,
	);
};

export function isSettlementQueuedInJBatch(
	jBatchState: JBatchState | undefined,
	selfEntityId: string,
	counterpartyEntityId: string,
	nonceAtSign: number | undefined,
): boolean {
	if (!jBatchState || typeof nonceAtSign !== 'number') return false;
	const batches = [
		jBatchState.batch,
		...(jBatchState.sentBatch ? [jBatchState.sentBatch.batch] : []),
		...(jBatchState.recoveryBatches ?? []),
	];
	return batches.some(batch => batchHasSettlementFor(batch, selfEntityId, counterpartyEntityId, nonceAtSign));
}

export function canRequeueSettlement(params: {
	selfEntityId: string;
	counterpartyEntityId: string;
	disputed: boolean;
	view: SettlementView;
	jNonce: number;
	observedSettledNonce?: number | undefined;
	jBatchState?: JBatchState | undefined;
}): boolean {
	const { selfEntityId, counterpartyEntityId, disputed, view, jNonce, observedSettledNonce, jBatchState } = params;
	const resumablePhase = view.phase === 'submitted' || (view.phase === 'ready' && view.stepPending);
	if (!resumablePhase || !view.weExecute || disputed) return false;
	if (typeof view.nonceAtSign !== 'number') return false;
	if (Math.max(jNonce, observedSettledNonce ?? 0) >= view.nonceAtSign) return false;
	if (jBatchState?.sentBatch) return false;
	return !isSettlementQueuedInJBatch(jBatchState, selfEntityId, counterpartyEntityId, view.nonceAtSign);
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
