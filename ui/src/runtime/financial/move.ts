import { concat, dataSlice, encodeBase58, isAddress, MaxUint256, sha256 } from 'ethers';
import { asTokenDecimals, type TokenDecimals } from '@xln/core/account/tx/units';
import { isTronChainId, type EntityTx, type JBatch, type RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import {
	buildBroadcastTx,
	buildExternalToReserveTx,
	buildMoveSettlementContinuation,
	buildReserveToCollateralTx,
	buildReserveToExternalEoaTx,
	buildReserveToReserveTx,
	type MovePostSettleOp,
} from '@xln/frontend/lib/components/Entity/account/entity-action-txs';
import {
	withdrawableCollateral,
	MOVE_ENDPOINT_LABEL,
	MOVE_ENDPOINTS,
	buildMoveRouteSteps,
	getMoveRouteKey,
	isExternalTransferMoveRoute,
	isMoveRouteSupported,
	moveNeedsExternalRecipient,
	moveNeedsReserveRecipient,
	routeRequiresExplicitExternalAllowance,
	type MoveEndpoint,
} from '@xln/frontend/lib/components/Entity/move-routes';
import { normalizeExternalRecipient } from '@xln/frontend/lib/components/Entity/move/external-recipient';
import { getXLN } from '../xln-loader';
import type { WalletView } from '../views';

export { MOVE_ENDPOINT_LABEL, MOVE_ENDPOINTS, buildMoveRouteSteps, getMoveRouteKey, isMoveRouteSupported, type MoveEndpoint };

const normalizeId = (value: unknown): string => String(value || '').trim().toLowerCase();

/** Same three places Home draws: the signer's on-chain wallet, the Depository reserve, bilateral accounts. */
export type MoveIntent = {
	from: MoveEndpoint;
	to: MoveEndpoint;
	tokenId: number;
	amount: bigint;
	/** from = account: the counterparty whose account the money leaves. */
	sourceAccountId: string;
	/** to = account: who receives (default self) and through which counterparty. */
	targetEntityId: string;
	targetHubId: string;
	/** to = reserve: whose reserve (default self). */
	reserveRecipientId: string;
	/** to = external: EOA address. */
	externalRecipient: string;
	/** from = external: ERC20 contract of the token being deposited. */
	tokenAddress: string;
};

export type ExternalTokenRow = { tokenAddress: string; tokenId: number; balance: bigint; allowance: bigint | null };

/** Reserve movement already queued in the draft batch, so "available" never double-spends. */
export function draftReserveDelta(entityId: string, batch: JBatch | null | undefined, tokenId: number): bigint {
	if (!batch) return 0n;
	const self = normalizeId(entityId);
	let delta = 0n;
	for (const op of batch.externalTokenToReserve ?? []) {
		if ((op.entity ? normalizeId(op.entity) : self) === self && op.internalTokenId === tokenId) delta += op.amount;
	}
	for (const op of batch.collateralToReserve ?? []) if (op.tokenId === tokenId) delta += op.amount;
	for (const settlement of batch.settlements ?? []) {
		for (const diff of settlement.diffs ?? []) {
			if (diff.tokenId !== tokenId) continue;
			if (normalizeId(settlement.leftEntity) === self) delta += diff.leftDiff;
			else if (normalizeId(settlement.rightEntity) === self) delta += diff.rightDiff;
		}
	}
	for (const op of batch.reserveToReserve ?? []) {
		if (op.tokenId !== tokenId) continue;
		delta -= op.amount;
		if (normalizeId(op.receivingEntity) === self) delta += op.amount;
	}
	for (const op of batch.reserveToExternalToken ?? []) if (op.tokenId === tokenId) delta -= op.amount;
	for (const op of batch.reserveToCollateral ?? []) {
		if (op.tokenId !== tokenId) continue;
		for (const pair of op.pairs ?? []) delta -= pair.amount;
	}
	return delta;
}

/** What can leave each place right now, for one token. */
export function availableAt(place: MoveEndpoint, wallet: Pick<WalletView, 'entityId' | 'frame' | 'accounts'>, tokenId: number, sourceAccountId: string, external: ExternalTokenRow[]): bigint {
	const core = wallet.frame?.activeEntity?.core;
	switch (place) {
		case 'external':
			return external.find(row => row.tokenId === tokenId)?.balance ?? 0n;
		case 'reserve': {
			const reserve = (core?.reserves?.get(tokenId) ?? 0n) + draftReserveDelta(wallet.entityId, core?.jBatchState?.batch, tokenId);
			// Detail rows are bounded; the runtime totals include every outstanding debt.
			const debt = core?.debtTotals.outgoing.get(tokenId) ?? 0n;
			return reserve > debt ? reserve - debt : 0n;
		}
		case 'account': {
			const account = wallet.accounts.find(entry => entry.counterpartyId === normalizeId(sourceAccountId));
			if (!account || account.disputed) return 0n;
			const token = account.tokens.find(token => token.tokenId === tokenId);
			return token ? withdrawableCollateral(token.derived) : 0n;
		}
	}
}

export function awaitingCounterparty(frame: RuntimeAdapterViewFrame | null): boolean {
	return (frame?.activeEntity?.core?.settlementContinuations?.size ?? 0) > 0;
}

export function hasSentBatch(frame: RuntimeAdapterViewFrame | null): boolean {
	const sent = frame?.activeEntity?.core?.jBatchState?.sentBatch?.batch;
	return Boolean(sent && countBatchOps(sent) > 0);
}

export function countBatchOps(batch: JBatch | null | undefined): number {
	if (!batch) return 0;
	return (
		(batch.reserveToCollateral?.length || 0) +
		(batch.collateralToReserve?.length || 0) +
		(batch.settlements?.length || 0) +
		(batch.reserveToReserve?.length || 0) +
		(batch.disputeStarts?.length || 0) +
		(batch.counterDisputes?.length || 0) +
		(batch.disputeFinalizations?.length || 0) +
		(batch.externalTokenToReserve?.length || 0) +
		(batch.reserveToExternalToken?.length || 0) +
		(batch.revealSecrets?.length || 0) +
		(batch.hashLadderRegistrations?.length || 0)
	);
}

export type MoveMode = 'draft' | 'now';

/**
 * The canonical wallet-boundary recipient: hex lowercased, TRON Base58 only on a TRON
 * J-adapter. Input that does not normalize is returned as typed, so validateMove
 * rejects it instead of a guess being sent.
 */
export function nativeGasAsset(chainId: number | undefined): { symbol: 'TRX' | 'ETH'; decimals: TokenDecimals } {
	return isTronChainId(Number(chainId ?? 0))
		? { symbol: 'TRX', decimals: asTokenDecimals(6) }
		: { symbol: 'ETH', decimals: asTokenDecimals(18) };
}

/** The form of a blockchain address its own network accepts: exchanges and wallets send TRC-20 only to a T address. */
export function networkAddress(address: string, chainId: number | undefined): string {
	if (!isTronChainId(Number(chainId ?? 0)) || !isAddress(address)) return address;
	const payload = concat(['0x41', address]);
	return encodeBase58(concat([payload, dataSlice(sha256(sha256(payload)), 0, 4)]));
}

export function resolveMoveJurisdictionMode(
	env: Parameters<NonNullable<Awaited<ReturnType<typeof getXLN>>['getEntityJAdapter']>>[0] | null,
	xln: { getEntityJAdapter?: (env: never, entityId: string, signerId: string) => { mode?: string } | null } | null,
	entityId: string,
	signerId: string,
	chainId?: number | null,
): string | undefined {
	if (env && xln?.getEntityJAdapter && entityId) {
		try {
			const mode = xln.getEntityJAdapter(env as never, entityId, signerId)?.mode;
			if (mode) return mode;
		} catch (error) {
			if (!(error instanceof Error && error.message.startsWith('ENTITY_JURISDICTION_MISSING'))) throw error;
		}
	}
	return isTronChainId(Number(chainId ?? 0)) ? 'tron' : undefined;
}

export function normalizeMoveRecipient(input: string, jurisdictionMode: string | undefined): string {
	try {
		return normalizeExternalRecipient(input, jurisdictionMode);
	} catch {
		return input.trim();
	}
}

/** Same rules the SvelteKit move workspace enforces before a route is queued. */
export function validateMove(input: {
	intent: MoveIntent;
	mode: MoveMode;
	self: string;
	available: bigint;
	awaiting: boolean;
	sentBatch: boolean;
	allowance: bigint | null;
	/** Local target account must have a counterparty-signed frame before R2C funding. */
	targetAccountSigned?: boolean;
	/** Local target account must already include this tokenId in signed deltas before R2C funding. */
	targetAccountHasToken?: boolean;
}): string | null {
	const { intent, mode } = input;
	if (!isMoveRouteSupported(intent.from, intent.to)) return 'This route is not available';
	if (isExternalTransferMoveRoute(intent.from, intent.to) && mode === 'draft') {
		return 'Direct jurisdiction transfer sends immediately (cannot add to batch)';
	}
	if ((intent.from === 'account' || intent.to === 'account') && input.awaiting) return 'Wait for the current account settlement to finish';
	if (mode === 'draft' && input.sentBatch) return 'A batch is already on its way; wait for it or clear it first';
	if (intent.amount <= 0n) return 'Enter an amount';
	if (intent.amount > input.available) return 'Amount exceeds what is available here';
	const self = normalizeId(input.self);
	if (intent.from === 'account' && !intent.sourceAccountId) return 'Choose the account the money leaves';
	if (intent.to === 'account' && (!intent.targetEntityId || !intent.targetHubId)) return 'Choose who receives and through whom';
	if (intent.to === 'account' && normalizeId(intent.targetEntityId) === self && input.targetAccountSigned === false) {
		return 'Wait for the counterparty to sign this account before funding it';
	}
	if (intent.to === 'account' && normalizeId(intent.targetEntityId) === self && input.targetAccountHasToken === false) {
		return 'Add this token to the account before funding it';
	}
	if (moveNeedsReserveRecipient(intent.from, intent.to) && !intent.reserveRecipientId) return 'Choose whose reserve receives';
	if (moveNeedsExternalRecipient(intent.from, intent.to)) {
		if (!intent.externalRecipient) return 'Enter the receiving wallet address';
		if (!isAddress(intent.externalRecipient)) return 'That is not a valid wallet address';
	}
	if (intent.from === 'account' && intent.to === 'account' && normalizeId(intent.targetEntityId) === self && normalizeId(intent.targetHubId) === normalizeId(intent.sourceAccountId)) {
		return 'Same account on both sides';
	}
	if (intent.from === 'reserve' && intent.to === 'reserve' && normalizeId(intent.reserveRecipientId) === self) return 'Your reserve to your reserve moves nothing';
	if (intent.from === 'external' && !intent.tokenAddress) return 'This token has no contract in this jurisdiction';
	if (mode === 'draft' && routeRequiresExplicitExternalAllowance(intent.from, intent.to) && (input.allowance === null || input.allowance < intent.amount)) {
		return 'Allow xln to take this token from your wallet first';
	}
	return null;
}

/** The exact entity transactions the SvelteKit workspace queues for a route. */
export function buildMoveTxs(self: string, intent: MoveIntent, mode: MoveMode): EntityTx[] {
	const selfId = normalizeId(self);
	const broadcast = mode === 'now';
	const txs: EntityTx[] = [];
	const target = normalizeId(intent.targetEntityId) || selfId;
	switch (getMoveRouteKey(intent.from, intent.to)) {
		case 'external->reserve': {
			const reserveRecipient = normalizeId(intent.reserveRecipientId);
			txs.push(buildExternalToReserveTx({
				contractAddress: intent.tokenAddress,
				amount: intent.amount,
				...(reserveRecipient && reserveRecipient !== selfId ? { targetEntityId: reserveRecipient } : {}),
				internalTokenId: intent.tokenId,
			}));
			break;
		}
		case 'external->account':
			txs.push(buildExternalToReserveTx({ contractAddress: intent.tokenAddress, amount: intent.amount, internalTokenId: intent.tokenId }));
			txs.push(buildReserveToCollateralTx({ counterpartyEntityId: normalizeId(intent.targetHubId), selfEntityId: selfId, receivingEntityId: target, tokenId: intent.tokenId, amount: intent.amount }));
			break;
		case 'reserve->reserve':
			txs.push(buildReserveToReserveTx(normalizeId(intent.reserveRecipientId), intent.tokenId, intent.amount));
			break;
		case 'reserve->account':
			txs.push(buildReserveToCollateralTx({ counterpartyEntityId: normalizeId(intent.targetHubId), selfEntityId: selfId, receivingEntityId: target, tokenId: intent.tokenId, amount: intent.amount }));
			break;
		case 'reserve->external':
			txs.push(buildReserveToExternalEoaTx(intent.externalRecipient, intent.tokenId, intent.amount));
			break;
		case 'account->reserve':
		case 'account->external':
		case 'account->account': {
			const counterparty = normalizeId(intent.sourceAccountId);
			const post: MovePostSettleOp =
				intent.to === 'external'
					? { type: 'r2e', recipientEoa: intent.externalRecipient }
					: intent.to === 'account'
						? { type: 'reserve_to_collateral', targetEntityId: target, counterpartyEntityId: normalizeId(intent.targetHubId) }
						: normalizeId(intent.reserveRecipientId) && normalizeId(intent.reserveRecipientId) !== selfId
							? { type: 'r2r', recipientEntityId: normalizeId(intent.reserveRecipientId) }
							: { type: 'none' };
			txs.push({
				type: 'settle_propose',
				data: {
					counterpartyEntityId: counterparty,
					executorIsLeft: selfId < counterparty,
					memo: 'asset-c2r',
					ops: [{ type: 'c2r', tokenId: intent.tokenId, amount: intent.amount }],
					continuation: buildMoveSettlementContinuation(selfId, intent.tokenId, intent.amount, post, broadcast),
				},
			});
			// The settlement carries its own broadcast flag; nothing else to queue now.
			return txs;
		}
		default:
			throw new Error(`MOVE_ROUTE_UNSUPPORTED:${intent.from}->${intent.to}`);
	}
	if (broadcast) txs.push(buildBroadcastTx());
	return txs;
}

export async function submitMove(entityId: string, signerId: string, intent: MoveIntent, mode: MoveMode): Promise<void> {
	const { withPerfWatchdog } = await import('../perf-watchdog');
	return withPerfWatchdog(`move_${intent.from}_to_${intent.to}`, async () => {
		if (isExternalTransferMoveRoute(intent.from, intent.to)) {
			if (mode === 'draft') throw new Error('DIRECT_JURISDICTION_TRANSFER_NO_DRAFT');
			const jadapter = await hostedJAdapter(entityId, signerId);
			await jadapter.transferErc20(await signerPrivateKey(signerId), intent.tokenAddress, intent.externalRecipient, intent.amount);
			return;
		}
		const { sendEntityTxs } = await import('../tx');
		await sendEntityTxs(entityId, signerId, buildMoveTxs(entityId, intent, mode));
	});
}

export { isExternalTransferMoveRoute, routeRequiresExplicitExternalAllowance };

// ---------------------------------------------------------------------------
// On-chain signer actions: only where this runtime holds the jurisdiction
// adapter and the vault seed (the sandbox, an embedded runtime).
// ---------------------------------------------------------------------------

async function signerPrivateKey(signerId: string): Promise<Uint8Array> {
	const { getEmbeddedEnv } = await import('../adapter');
	const env = getEmbeddedEnv();
	if (!env) throw new Error('ONCHAIN_ACTIONS_NEED_A_LOCAL_RUNTIME');
	// Hosted boot and recovery register the exact signer keys, including the
	// jurisdiction-derived HD paths. Never guess a path or another vault's key.
	// Direct on-chain signing obeys the same j-catchup fence as Runtime commands.
	const xln = await getXLN();
	xln.assertRuntimeCommandReady(env);
	const key = xln.getCachedSignerPrivateKey(env, signerId);
	if (!key) throw new Error('SIGNER_KEY_NOT_IN_VAULT');
	return key;
}

export async function hostedJAdapter(entityId: string, signerId: string) {
	const { getEmbeddedEnv } = await import('../adapter');
	const env = getEmbeddedEnv();
	if (!env) throw new Error('ONCHAIN_ACTIONS_NEED_A_LOCAL_RUNTIME');
	const xln = await getXLN();
	const jadapter = xln.getEntityJAdapter(env, entityId, signerId);
	if (!jadapter) throw new Error('JURISDICTION_ADAPTER_UNAVAILABLE');
	return jadapter;
}

/** ERC20 approval for the Depository, as the signer; waits until the chain reports it. */
export async function approveDepository(entityId: string, signerId: string, tokenAddress: string, amount: bigint, tokenId: number): Promise<bigint> {
	const jadapter = await hostedJAdapter(entityId, signerId);
	const spender = jadapter.addresses.depository;
	const targetAmount = amount === MaxUint256 ? MaxUint256 : amount;
	await jadapter.approveErc20(await signerPrivateKey(signerId), tokenAddress, spender, targetAmount, { entityId, tokenId });
	const deadline = Date.now() + 5_000;
	for (;;) {
		const allowance = await jadapter.getErc20Allowance(tokenAddress, signerId, spender);
		if (allowance >= targetAmount) return allowance;
		if (Date.now() > deadline) throw new Error('APPROVAL_NOT_CONFIRMED');
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}

export const approveDepositoryMax = (
	entityId: string,
	signerId: string,
	tokenAddress: string,
	tokenId: number,
): Promise<bigint> => approveDepository(entityId, signerId, tokenAddress, MaxUint256, tokenId);
