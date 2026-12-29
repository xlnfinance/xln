import { useApp } from '../store';
import { getJurisdictionStackId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import { getAssetUsdPrice } from '$lib/utils/assetPricing';
import { DEBT_ENFORCEMENT_CHUNK } from '@xln/core/jurisdiction/machine/batch/reserve-simulation';
import { appendCandidate } from '@xln/core/jurisdiction/machine/batch/reserve-candidate';
import { ordinaryCalls } from '@xln/core/jurisdiction/machine/batch/partition';
import { chargeable, mayChargeMove } from '@xln/core/jurisdiction/machine/batch/fee';
import { countBatchOps, projectPendingBatchReserves } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { reserveMoveMax } from '@xln/frontend/lib/components/Entity/move/move-balance';
import { concat, dataSlice, encodeBase58, isAddress, MaxUint256, sha256 } from 'ethers';
import { asTokenDecimals, type TokenDecimals } from '@xln/core/account/tx/units';
import { isTronChainId, type EntityTx, type JBatch, type JGasCheck, type RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import {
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
import { normalizeId } from './movement-projection';
import type { WalletView } from '../views';

export { MOVE_ENDPOINT_LABEL, MOVE_ENDPOINTS, buildMoveRouteSteps, getMoveRouteKey, isMoveRouteSupported, type MoveEndpoint };

const ENTITY_ID = /^0x[0-9a-f]{64}$/;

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

type MoveFeeInput = Pick<MoveIntent, 'to' | 'tokenId' | 'targetEntityId' | 'targetHubId'> & {
	quote: JGasCheck['foundationFee'];
};

/** The amount occupies one ABI word. Only a new top-level row can cross the threshold. */
function moveFee(wallet: Pick<WalletView, 'entityId' | 'frame'>, batch: JBatch, move: MoveFeeInput) {
	const core = wallet.frame?.activeEntity?.core;
	if (core?.jBatchState?.sentBatch || core?.jBatchState?.recoveryBatches?.length) return 'unavailable' as const;
	if (!mayChargeMove(wallet.entityId, batch)) return null;
	const { to, tokenId, quote } = move;
	const candidate = structuredClone(batch);
	const row = { tokenId, amount: 1n, receivingEntity: normalizeId(move.targetEntityId) || wallet.entityId };
	appendCandidate(candidate, to === 'account'
		? { ...row, type: 'reserveToCollateral', counterparty: normalizeId(move.targetHubId) }
		: { ...row, type: to === 'reserve' ? 'reserveToReserve' : 'reserveToExternalToken' });
	const calls = ordinaryCalls(candidate);
	if (calls.length !== 1) return 'unavailable' as const;
	if (!calls.some(chargeable)) return null;
	if (!quote || quote.entityId !== wallet.entityId || quote.height !== core?.height || quote.estimate === 'unavailable') {
		return 'unavailable' as const;
	}
	return quote.unit ?? null;
}

/**
 * A transfer can clear the debts of one token in one sweep. After slot zero closes the scan
 * starts at least at 1 and at most at the first open debt. A partial payment pins it there.
 * Empty slots also use a step, but crossing them emits no event for this wallet.
 */
export function reserveDebtNotice(wallet: Pick<WalletView, 'entityId' | 'frame'>, tokenId: number | undefined): string | null {
	const core = wallet.frame?.activeEntity?.core;
	if (tokenId === undefined || !core || core.entityId?.toLowerCase() !== wallet.entityId) return null;
	const bucket = core.outDebtsByToken?.get(tokenId);
	if (!bucket?.size || core.debtTotals?.outgoing.size !== 1) return null;
	const rows = [...bucket.values()].sort((a, b) => a.currentDebtIndex - b.currentDebtIndex);
	const first = rows[0];
	const last = rows.at(-1);
	if (!first || !last || first.currentDebtIndex <= 1 || first.paidAmount > 0n) return null;
	if (rows.reduce((sum, row) => sum + row.remainingAmount, 0n) !== core.debtTotals.outgoing.get(tokenId)) return null;
	// Warn only if the last debt fits from the latest possible start but might miss from the earliest.
	if (last.currentDebtIndex <= DEBT_ENFORCEMENT_CHUNK || last.currentDebtIndex - first.currentDebtIndex >= DEBT_ENFORCEMENT_CHUNK) return null;
	return 'The transfer may fail if the Jurisdiction needs more than one step to clear your debts.';
}

export function reservePreview(
	wallet: Pick<WalletView, 'entityId' | 'frame'>,
	batch = wallet.frame?.activeEntity?.core?.jBatchState?.batch,
	move?: MoveFeeInput,
) {
	const core = wallet.frame?.activeEntity?.core;
	if (!core?.reserves || !core.debtTotals?.outgoing) return null;
	const preview = projectPendingBatchReserves({
		entityId: wallet.entityId,
		batch,
		onchainReserves: core.reserves,
		openDebtByToken: new Map(core.debtTotals.outgoing),
		outDebtsByToken: core.outDebtsByToken,
	});
	const fee = move && batch ? moveFee(wallet, batch, move) : null;
	const debtNotice = move?.to === 'reserve' && !preview.issue ? reserveDebtNotice(wallet, move.tokenId) : null;
	return { ...preview, fee, feeForToken: move?.tokenId, debtNotice };
}

export function reserveWarning(preview: ReturnType<typeof reservePreview>): string | null {
	if (!preview) return 'Waiting for account data.';
	if (!preview.issue) return null;
	if (preview.issue.blockedByActiveDebt) return 'An unpaid debt blocks this transfer. Check all tokens and settle the remaining debts before signing.';
	return preview.issue.unresolvedDebtIndex !== undefined
		? 'Cannot verify the debt release. Refresh the debt list before signing.'
		: 'This J-batch takes more than your Reserve has. Remove something before you sign.';
}

/** What can leave each place right now, for one token. */
export function availableAt(
	place: MoveEndpoint,
	wallet: Pick<WalletView, 'entityId' | 'frame' | 'accounts'>,
	tokenId: number,
	sourceAccountId: string,
	external: ExternalTokenRow[],
	to: MoveEndpoint,
	preview = reservePreview(wallet),
): bigint {
	const core = wallet.frame?.activeEntity?.core;
	switch (place) {
		case 'external':
			return external.find(row => row.tokenId === tokenId)?.balance ?? 0n;
		case 'reserve': {
			if (!core || !preview) return 0n;
			const { fee, feeForToken } = preview;
			const hold = fee && fee !== 'unavailable' && feeForToken === tokenId && fee.tokenId === tokenId ? fee.amount : 0n;
			return reserveMoveMax({ to, reservePreview: preview, reserveBalance: id => (core.reserves.get(id) ?? 0n) - hold }, tokenId);
		}
		case 'account': {
			const account = wallet.accounts.find(entry => entry.counterpartyId === normalizeId(sourceAccountId));
			if (!account || account.disputed) return 0n;
			const token = account.tokens.find(token => token.tokenId === tokenId);
			return token ? withdrawableCollateral(token.derived) : 0n;
		}
	}
}

/** An Account holds one settlement at a time; the Accounts with other hubs are independent of it. */
export function awaitingCounterparty(wallet: Pick<WalletView, 'accounts'>, from: MoveEndpoint, sourceAccountId: string): boolean {
	return from === 'account'
		&& wallet.accounts.some(account => account.counterpartyId === normalizeId(sourceAccountId) && account.settlement !== 'none');
}

export function hasSentBatch(frame: RuntimeAdapterViewFrame | null): boolean {
	const sent = frame?.activeEntity?.core?.jBatchState?.sentBatch?.batch;
	return Boolean(sent && countBatchOps(sent) > 0);
}

/** Only a label is put in invitations. Its spelling cannot grant the coin a USD rate. */
export function localNetworkTicker(chainId: number | undefined, depositoryAddress: string | undefined): string | undefined {
	if (!chainId || !depositoryAddress) return;
	const { activeVaultId, vaults } = useApp.getState();
	const key = getJurisdictionStackId({ chainId, depositoryAddress });
	const ticker = vaults.find(vault => vault.id === activeVaultId)?.networkTickers?.[key];
	return typeof ticker === 'string' && /^[A-Z0-9]{1,12}$/.test(ticker) ? ticker : undefined;
}

type GasAsset = { symbol: string; decimals: TokenDecimals; unpriced?: true };

export function nativeGasAsset(chainId: number | undefined, depository?: string | null): GasAsset {
	const { externalWallet, networks } = useApp.getState();
	const current = externalWallet?.chainId === chainId ? externalWallet?.depository : undefined;
	const manual = localNetworkTicker(chainId, depository === undefined ? current : depository ?? undefined);
	const tron = isTronChainId(Number(chainId ?? 0));
	const decimals = asTokenDecimals(tron ? 6 : 18);
	if (manual) return { symbol: manual, decimals, unpriced: true };
	const listed = [...networks.values()].find(entry => entry.chainId === chainId);
	// Remote wallets can lack a catalog. Only name ETH on known Ethereum networks and the local test chain.
	const ether = chainId === 1 || chainId === 11155111 || chainId === 31337;
	const symbol = listed?.currency ?? (tron ? 'TRX' : ether ? 'ETH' : 'native coin');
	return getAssetUsdPrice(symbol) > 0 ? { symbol, decimals } : { symbol, decimals, unpriced: true };
}

/** The form of a jurisdiction address its own network accepts: exchanges and wallets send TRC-20 only to a T address. */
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

/** Keep unrecognized input for the form to reject. Only a native TRON adapter accepts Base58. */
export function normalizeMoveRecipient(input: string, jurisdictionMode: string | undefined): string {
	try {
		return normalizeExternalRecipient(input, jurisdictionMode);
	} catch {
		return input.trim();
	}
}

/** The Entity that receives a move when it is not our own; null when the money stays ours or leaves for an address. */
export function foreignRecipient(self: string, intent: MoveIntent): string | null {
	const recipient = intent.to === 'reserve' ? normalizeId(intent.reserveRecipientId) : intent.to === 'account' ? normalizeId(intent.targetEntityId) : '';
	return recipient && recipient !== normalizeId(self) ? recipient : null;
}

/** A full entity ID that this wallet has never heard of; an incomplete one is refused by validateMove. */
export function isUnknownEntity(wallet: Pick<WalletView, 'summaries'>, entityId: string): boolean {
	return ENTITY_ID.test(entityId) && !wallet.summaries.some(summary => normalizeId(summary.entityId) === entityId);
}

/** True only when Account -> Account targets this exact Entity's own Account on the same hub. */
export const isSameOwnAccountRoute = (
	self: string,
	intent: Pick<MoveIntent, 'from' | 'to' | 'sourceAccountId' | 'targetEntityId' | 'targetHubId'>,
): boolean => {
	const source = normalizeId(intent.sourceAccountId);
	return (
		intent.from === 'account' &&
		intent.to === 'account' &&
		Boolean(source) &&
		normalizeId(intent.targetEntityId) === normalizeId(self) &&
		normalizeId(intent.targetHubId) === source
	);
};

/** Same rules the SvelteKit move workspace enforces before a route is queued. */
export function validateMove(input: {
	intent: MoveIntent;
	self: string;
	available: bigint;
	/** The Account the money leaves already has an open settlement. */
	awaiting: boolean;
	sentBatch: boolean;
	allowance: bigint | null;
	/** Local target account must have a counterparty-signed frame before R2C funding. */
	targetAccountSigned?: boolean;
	/** Local target account must already include this tokenId in signed deltas before R2C funding. */
	targetAccountHasToken?: boolean;
}): string | null {
	const { intent } = input;
	if (!isMoveRouteSupported(intent.from, intent.to)) return 'This route is not available';
	if (input.awaiting) return 'This account has a settlement that is not finished. Your money stays in the account until it is. If it waits in your J-batch, sign it there. Otherwise wait, or choose another account.';
	if (input.sentBatch && !isExternalTransferMoveRoute(intent.from, intent.to)) {
		return 'Wait until the network confirms your J-batch.';
	}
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
	const recipient = foreignRecipient(input.self, intent);
	if (recipient && !ENTITY_ID.test(recipient)) return 'That is not a full entity ID: 0x and 64 characters';
	if (moveNeedsExternalRecipient(intent.from, intent.to)) {
		if (!intent.externalRecipient) return 'Enter the receiving wallet address';
		if (!isAddress(intent.externalRecipient)) return 'That is not a valid wallet address';
	}
	if (isSameOwnAccountRoute(input.self, intent)) {
		return 'Same account on both sides';
	}
	if (intent.from === 'reserve' && intent.to === 'reserve' && normalizeId(intent.reserveRecipientId) === self) return 'Your reserve to your reserve moves nothing';
	if (intent.from === 'external' && !intent.tokenAddress) return 'This token has no contract in this jurisdiction';
	if (routeRequiresExplicitExternalAllowance(intent.from, intent.to) && (input.allowance === null || input.allowance < intent.amount)) {
		return 'Allow xln to take this token from your wallet first';
	}
	return null;
}

/** What a route adds to the J-batch. Only the J-batch page signs, so nothing here is ever sent. */
export function buildMoveTxs(self: string, intent: MoveIntent): EntityTx[] {
	const selfId = normalizeId(self);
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
					continuation: buildMoveSettlementContinuation(selfId, intent.tokenId, intent.amount, post, false),
				},
			});
			return txs;
		}
		default:
			throw new Error(`MOVE_ROUTE_UNSUPPORTED:${intent.from}->${intent.to}`);
	}
	return txs;
}

/** From the own address to another one: a plain transaction of the signer, with its hash at once. */
export async function sendDirectMove(entityId: string, signerId: string, intent: MoveIntent): Promise<string> {
	const { withPerfWatchdog } = await import('../perf-watchdog');
	return withPerfWatchdog('move_external_to_external', async () => {
		const [{ sendDirectTransfer }, { getEmbeddedEnv }] = await Promise.all([import('./direct-transfers'), import('../adapter')]);
		const jadapter = await hostedJAdapter(entityId, signerId);
		return sendDirectTransfer(jadapter, await signerPrivateKey(entityId, signerId), intent.tokenAddress, {
			entityId: normalizeId(entityId),
			signerId,
			address: normalizeId(intent.externalRecipient),
			tokenId: intent.tokenId,
			amount: intent.amount,
			height: getEmbeddedEnv()?.state.height ?? 0,
		});
	});
}

export { isExternalTransferMoveRoute, routeRequiresExplicitExternalAllowance };

// ---------------------------------------------------------------------------
// On-chain signer actions: only where this runtime holds the jurisdiction
// adapter and the vault seed (the sandbox, an embedded runtime).
// ---------------------------------------------------------------------------

async function signerPrivateKey(entityId: string, signerId: string): Promise<Uint8Array> {
	const { getEmbeddedEnv } = await import('../adapter');
	const env = getEmbeddedEnv();
	if (!env) throw new Error('ONCHAIN_ACTIONS_NEED_A_LOCAL_RUNTIME');
	// Hosted boot and recovery register the exact signer keys, including the
	// jurisdiction-derived HD paths. Never guess a path or another vault's key.
	// Direct on-chain signing obeys the same fence as the commands of this Entity: its own network must have caught up.
	const xln = await getXLN();
	xln.assertRuntimeCommandReady(env, { runtimeTxs: [], entityInputs: [{ entityId, signerId, entityTxs: [] }] });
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
	await jadapter.approveErc20(await signerPrivateKey(entityId, signerId), tokenAddress, spender, targetAmount, { entityId, tokenId });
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
