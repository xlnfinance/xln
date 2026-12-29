import { useMemo } from 'react';
import { displayEntityName } from './format';
export { displayEntityName };
import type { Delta, DerivedDelta, JBatchState, RuntimeAdapterEntitySummary, RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import { useAdapterRead, type ReadState } from './hooks';
import { useApp, type PlaceVisibility } from './store';
import { peekXLN } from './xln-loader';
import { usdOf } from './financial/prices';
import { nativeGasAsset } from './financial/move';
import { getAssetValueUsd } from '@xln/frontend/lib/components/Entity/assets/entity-asset-values';
import { receiveUsdBreakdown, type CreditWindow } from './financial/receive-capacity';
import { walletTokenTotals } from './financial/token-totals';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { normalizeId } from './financial/movement-projection';
import { disputeView, settlementView, type AccountDoc, type DisputePhase, type SettlementPhase } from './financial/manage';

/**
 * One projection read per committed frame, the same `view-frame` the SvelteKit
 * frontend renders from (`readRuntimeEntityProjectionFrame`). Everything on
 * Home, Pay and Swap derives from this single frame.
 */
export const VIEW_FRAME_QUERY = { accountsLimit: 50, booksLimit: 10 } as const;

export function useViewFrame(entityId: string | null): ReadState<RuntimeAdapterViewFrame> {
	const query = useMemo(() => (entityId ? { entityId, ...VIEW_FRAME_QUERY } : undefined), [entityId]);
	return useAdapterRead<RuntimeAdapterViewFrame>(entityId ? 'view-frame' : null, query);
}

export type AccountTokenView = {
	tokenId: number;
	delta: Delta;
	derived: DerivedDelta;
	/** Net bilateral position from our perspective: positive means they owe us. */
	signed: bigint;
};

export type AccountView = {
	counterpartyId: string;
	isLeft: boolean;
	label: string;
	isHub: boolean;
	tokens: AccountTokenView[];
	disputed: boolean;
	dispute: DisputePhase;
	/** 'none' when no settlement workspace is open on this account. */
	settlement: SettlementPhase;
	frameHeight: number;
	/** Only the committed evaluation for this exact creditor and counterparty. */
	creditorPolicy?: CreditWindow;
	/** The full account document, for management screens that need policy and workspace detail. */
	doc: AccountDoc;
};

/** Money that lives outside bilateral accounts: on-chain wallet or Depository reserve. */
export type PlaceRow = {
	tokenId: number;
	amount: bigint;
	/** Reserve deposits accepted into a J-batch but not yet observed on-chain. */
	pending: bigint;
	jurisdiction: string;
};

export type TokenTotals = {
	tokenId: number;
	onchain: bigint;
	reserve: bigint;
	pending: bigint;
	/** Positive Account positions. Unpaid post-dispute claims are reported separately. */
	receivable: bigint;
	accountAvailable: bigint;
	inDispute: bigint;
	/** The debt in disputed Accounts. `owed` holds it too. */
	owedInDispute: bigint;
	awaitingRepayment: bigint;
	/** The part of `receivable` backed by collateral on-chain. */
	secured: bigint;
	/** The part of `receivable` backed by nothing but the counterparty's signature. */
	risk: bigint;
	/** Account liabilities plus unresolved on-chain debts we owe. Never positive. */
	owed: bigint;
	net: bigint;
	/** Instant send / receive room across every account holding this token. */
	sendCapacity: bigint;
	receiveCapacity: bigint;
	/** False when nothing about this token is non-zero: no money, no debt, no credit room. */
	active: boolean;
	jurisdictions: string[];
};

export type WalletAccountPage = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts'];
export type EntityCore = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['core'];

/** Any Entity of this wallet, not only the active one. */
export const useEntityCore = (entityId: string | null): EntityCore | null =>
	useAdapterRead<EntityCore>(entityId && `entity/${entityId}`).data;

/** One Account of any Entity of this wallet, with the limits that this Entity set. */
export const useAccountDoc = (entityId: string | null, counterpartyId: string | null): AccountDoc | null =>
	useAdapterRead<AccountDoc>(entityId && counterpartyId && `entity/${entityId}/account/${counterpartyId}`).data;

export type WalletView = {
	frame: RuntimeAdapterViewFrame | null;
	entityId: string;
	signerId: string;
	name: string;
	jurisdiction: string;
	frameHeight: number;
	summaries: RuntimeAdapterEntitySummary[];
	names: Map<string, string>;
	hubs: Set<string>;
	accounts: AccountView[];
	accountsPage?: {
		totalItems: number;
		nextCursor: string | null;
		pageCount: number;
	};
	onchain: PlaceRow[];
	reserves: PlaceRow[];
	totals: TokenTotals[];
	usd: {
		onchain: number;
		reserve: number;
		pending: number;
		receivable: number;
		accountAvailable: number;
		inDispute: number;
		owedInDispute: number;
		awaitingRepayment: number;
		secured: number;
		risk: number;
		owed: number;
		net: number;
		sendCapacity: number;
		receiveCapacity: number;
		feesEarned: number | null;
		mmlExposure: number;
	};
	paybookFeesEarned: bigint;
	loading: boolean;
	error: string | null;
	refresh: () => void;
};

/** Label the same incomplete snapshot consistently in Home, Desk and Manage. */
export function usePartialBalance(wallet: WalletView, places?: PlaceVisibility, tokenId?: number): boolean {
	const external = useApp(s => s.externalWallet);
	const page = wallet.accountsPage;
	if (places?.accounts !== false && page && (page.nextCursor != null || page.totalItems !== wallet.accounts.length)) return true;
	if (places?.onchain === false) return false;
	if (!external) return true;
	if (tokenId === undefined && (external.native == null ||
		(external.native > 0n && nativeGasAsset(external.chainId, external.depository).unpriced))) return true;
	return external.rows.some(row => row.error && (tokenId === undefined || row.tokenId === tokenId));
}

function readPendingReserveByToken(entityId: string, jBatchState: JBatchState | undefined): Map<number, bigint> {
	const pending = new Map<number, bigint>();
	if (!jBatchState) return pending;
	const batches = [jBatchState.batch, jBatchState.sentBatch?.batch].filter(Boolean) as Array<JBatchState['batch']>;
	for (const batch of batches) {
		for (const deposit of batch.externalTokenToReserve ?? []) {
			if (normalizeId(deposit.entity) !== entityId) continue;
			const tokenId = Number(deposit.internalTokenId);
			pending.set(tokenId, (pending.get(tokenId) ?? 0n) + deposit.amount);
		}
	}
	return pending;
}

export function projectAccountView(
	doc: AccountDoc,
	self: string,
	names: Map<string, string>,
	hubs: Set<string>,
	jBatch: JBatchState['batch'] | null,
): AccountView | null {
	const xln = peekXLN();
	const left = normalizeId(doc.state?.leftEntity);
	const right = normalizeId(doc.state?.rightEntity);
	if (!left || !right || !xln) return null;
	const counterpartyId = left === self ? right : left;
	const isLeft = left === self;
	const tokens: AccountTokenView[] = [];
	for (const [tokenId, delta] of doc.state.deltas.entries()) {
		const derived = xln.deriveDelta(delta, isLeft);
		tokens.push({ tokenId: Number(tokenId), delta, derived, signed: accountNetBalance(derived) });
	}
	tokens.sort((a, b) => a.tokenId - b.tokenId);
	const dispute = disputeView(doc, isLeft, jBatch);
	const policy = doc.creditorPolicy;
	return {
		counterpartyId,
		...(policy?.entityId === self && policy.counterpartyId === counterpartyId ? { creditorPolicy: policy } : {}),
		isLeft,
		label: displayEntityName(names, counterpartyId),
		isHub: hubs.has(counterpartyId),
		tokens,
		disputed: dispute.phase !== 'none',
		dispute: dispute.phase,
		settlement: settlementView(doc, isLeft)?.phase ?? 'none',
		frameHeight: Number(doc.currentFrame?.height ?? 0),
		doc,
	};
}

export function useWallet(entityId: string | null): WalletView {
	const read = useViewFrame(entityId);
	const frame = read.data;
	const externalWallet = useApp(s => s.externalWallet);

	return useMemo<WalletView>(() => {
		const self = normalizeId(entityId);
		const summaries = frame?.entities ?? [];
		const names = new Map<string, string>();
		const hubs = new Set<string>();
		for (const summary of summaries) {
			const id = normalizeId(summary.entityId);
			if (!id) continue;
			if (summary.label) names.set(id, summary.label);
			if (summary.isHub) hubs.add(id);
		}

		const active = frame?.activeEntity ?? null;
		const core = active?.core ?? null;
		const jurisdiction = String(core?.config?.jurisdiction?.name || active?.summary?.jurisdiction?.name || '').trim();
		const profileName = String(core?.profile?.name || active?.summary?.label || '').trim();
		if (profileName && self) names.set(self, profileName);

		const accounts: AccountView[] = [];
		const jBatch = core?.jBatchState?.batch ?? null;
		for (const doc of active?.accounts?.items ?? []) {
			const projected = projectAccountView(doc, self, names, hubs, jBatch);
			if (projected) accounts.push(projected);
		}
		accounts.sort((a, b) => (a.isHub === b.isHub ? a.label.localeCompare(b.label) : a.isHub ? -1 : 1));
		const accountsPage = {
			totalItems: Number(active?.accounts?.totalItems ?? accounts.length),
			nextCursor: active?.accounts?.nextCursor ?? null,
			pageCount: Number(active?.accounts?.pageCount ?? (accounts.length > 0 ? 1 : 0)),
		};

		const onchainByToken = new Map<number, bigint>();
		// Signer balances use the same current chain snapshot as Assets and Move.
		for (const row of externalWallet?.rows ?? []) {
			if (!row.error && row.balance > 0n && row.tokenId > 0) onchainByToken.set(row.tokenId, row.balance);
		}
		const onchain: PlaceRow[] = Array.from(onchainByToken.entries())
			.map(([tokenId, amount]) => ({ tokenId, amount, pending: 0n, jurisdiction }))
			.sort((a, b) => a.tokenId - b.tokenId);

		const pendingByToken = readPendingReserveByToken(self, core?.jBatchState);
		const reserveTokens = new Set<number>([...(core?.reserves?.keys() ?? []), ...pendingByToken.keys()].map(Number));
		const reserves: PlaceRow[] = Array.from(reserveTokens)
			.map(tokenId => ({
				tokenId,
				amount: core?.reserves?.get(tokenId) ?? 0n,
				pending: pendingByToken.get(tokenId) ?? 0n,
				jurisdiction,
			}))
			.filter(row => row.amount > 0n || row.pending > 0n)
			.sort((a, b) => a.tokenId - b.tokenId);

		const debtTotals = core ? core.debtTotals : { incoming: new Map<number, bigint>(), outgoing: new Map<number, bigint>() };
		if (!debtTotals) throw new Error('WALLET_DEBT_TOTALS_MISSING');
		const totals = walletTokenTotals({ onchain, reserves, accounts, jurisdiction, debtTotals });

		const paybookFeesEarned = core?.paybook?.feesEarned ?? 0n;
		const gas = nativeGasAsset(externalWallet?.chainId, externalWallet?.depository);
		const usd = {
			// Native gas is not an ERC-20 row and must never be added to the wrapped token.
			onchain: externalWallet?.native != null && !gas.unpriced
				? getAssetValueUsd(externalWallet.native, gas)
				: 0,
			reserve: 0,
			pending: 0,
			receivable: 0,
			accountAvailable: 0,
			inDispute: 0,
			owedInDispute: 0,
			awaitingRepayment: 0,
			secured: 0,
			risk: 0,
			owed: 0,
			net: 0,
			sendCapacity: 0,
			receiveCapacity: receiveUsdBreakdown(accounts, usdOf).receiveUsd,
			// The paybook adds raw units of every token without naming them, so only zero has a dollar value.
			feesEarned: paybookFeesEarned === 0n ? 0 : null,
			mmlExposure: 0,
		};
		for (const total of totals) {
			usd.onchain += usdOf(total.tokenId, total.onchain);
			usd.reserve += usdOf(total.tokenId, total.reserve);
			usd.pending += usdOf(total.tokenId, total.pending);
			usd.receivable += usdOf(total.tokenId, total.receivable);
			usd.accountAvailable += usdOf(total.tokenId, total.accountAvailable);
			usd.inDispute += usdOf(total.tokenId, total.inDispute);
			usd.owedInDispute += usdOf(total.tokenId, total.owedInDispute);
			usd.awaitingRepayment += usdOf(total.tokenId, total.awaitingRepayment);
			usd.sendCapacity += usdOf(total.tokenId, total.sendCapacity);
			usd.secured += usdOf(total.tokenId, total.secured);
			usd.risk += usdOf(total.tokenId, total.risk);
			usd.owed += usdOf(total.tokenId, -total.owed);
		}
		usd.net = usd.onchain + usd.reserve + usd.receivable - usd.owed;
		for (const account of accounts) {
			if (account.disputed || account.isHub) continue;
			for (const token of account.tokens) {
				if (token.signed !== 0n) {
					const absPos = token.signed > 0n ? token.signed : -token.signed;
					const unsecuredPart = token.signed > 0n
						? (token.derived.outPeerCredit < absPos ? token.derived.outPeerCredit : absPos)
						: (token.derived.inOwnCredit < absPos ? token.derived.inOwnCredit : absPos);
					const securedPart = absPos - unsecuredPart;
					usd.mmlExposure += usdOf(token.tokenId, securedPart) + 0.5 * usdOf(token.tokenId, unsecuredPart);
				}
			}
		}

		return {
			frame,
			entityId: self,
			signerId: normalizeId(core?.signerId || active?.summary?.signerId || ''),
			name: profileName || displayEntityName(names, self),
			jurisdiction,
			frameHeight: Number(frame?.height ?? 0),
			summaries,
			names,
			hubs,
			accounts,
			accountsPage,
			onchain,
			reserves,
			totals,
			usd,
			paybookFeesEarned,
			loading: read.loading,
			error: read.error,
			refresh: read.refresh,
		};
	}, [frame, entityId, externalWallet, read.loading, read.error, read.refresh]);
}

export type SwapOfferView = {
	counterpartyId: string;
	offerId: string;
	giveTokenId: number;
	giveAmount: bigint;
	wantTokenId: number;
	wantAmount: bigint;
	priceTicks: bigint;
	createdHeight: number;
	mine: boolean;
};

/** Open swap offers across every bilateral account in the frame, newest first. */
export function openSwapOffers(frame: RuntimeAdapterViewFrame | null, entityId: string): SwapOfferView[] {
	const self = normalizeId(entityId);
	const out: SwapOfferView[] = [];
	for (const doc of frame?.activeEntity?.accounts?.items ?? []) {
		const left = normalizeId(doc.state?.leftEntity);
		const right = normalizeId(doc.state?.rightEntity);
		if (!left || !right) continue;
		const counterpartyId = left === self ? right : left;
		const isLeft = left === self;
		for (const offer of doc.state.swapOffers?.values() ?? []) {
			out.push({
				counterpartyId,
				offerId: offer.offerId,
				giveTokenId: offer.giveTokenId,
				giveAmount: offer.giveAmount,
				wantTokenId: offer.wantTokenId,
				wantAmount: offer.wantAmount,
				priceTicks: offer.priceTicks,
				createdHeight: offer.createdHeight,
				mine: offer.makerIsLeft === isLeft,
			});
		}
	}
	out.sort((a, b) => b.createdHeight - a.createdHeight);
	return out;
}
