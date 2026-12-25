import { sendRuntimeInput } from '../commands';
import { withPerfWatchdog } from '../perf-watchdog';
import type { AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import type {
	AccountReplica,
	AccountState,
	CrossJurisdictionSwapRoute,
	RuntimeAdapterEntitySummary,
	RuntimeAdapterViewFrame,
	RuntimeInput,
	XLNModule,
} from '@xln/core/node/api/public/runtime-module';
import { getJurisdictionStackId } from '@xln/core/node/api/public/runtime-module';
import type { SwapCommandPlan, SwapCommandPlanInput } from '@xln/core/runtime/swap-cmd/swap-command-plan';

import { getEmbeddedEnv, requireAdapter } from '../adapter';
import { waitFor } from '../tx';
import { getXLN } from '../xln-loader';
import { prepareAccountRoutes } from '../account-routes';
import { knownHubRole } from './roles';
import type { OrderSide } from './waiting-orders';
import type { EntityCore } from '../views';

const normalizeId = (value: unknown): string => String(value || '').trim().toLowerCase();

export type SwapParty = {
	entityId: string;
	signerId: string;
	hubEntityId: string;
	/** Jurisdiction stack id of the entity's configured jurisdiction. */
	jurisdiction: string;
	account: SwapCommandPlanInput['source']['account'];
};

export function jurisdictionRef(frame: RuntimeAdapterViewFrame | null): string {
	const config = frame?.activeEntity?.core?.config?.jurisdiction;
	return config ? getJurisdictionStackId(config) : '';
}

/** Adapter summaries carry the same published policy in embedded and remote wallets.
 * The hub's published taker fee. No fee policy means no order: the runtime would reject an unauthorized net. */
export function hubTakerFeeBps(hubEntityId: string, summaries: readonly RuntimeAdapterEntitySummary[]): number {
	const feeBps = summaries.find(summary => normalizeId(summary.entityId) === normalizeId(hubEntityId))?.swapTakerFeeBps;
	if (!Number.isSafeInteger(feeBps)) throw new Error('SWAP_FEE_POLICY_UNAVAILABLE');
	return Number(feeBps);
}

export function compatibleSwapHubs(sourceHubId: string, targetHubId: string, summaries: readonly RuntimeAdapterEntitySummary[]): boolean {
	const sourceRuntime = normalizeId(summaries.find(summary => normalizeId(summary.entityId) === normalizeId(sourceHubId))?.runtimeId);
	const targetRuntime = normalizeId(summaries.find(summary => normalizeId(summary.entityId) === normalizeId(targetHubId))?.runtimeId);
	return Boolean(sourceRuntime && sourceRuntime === targetRuntime);
}

/** Keep the bilateral frame with its state so the receiving tariff uses its own notice clock. */
export async function readSwapAccount(
	entityId: string,
	counterpartyId: string,
	adapter: RuntimeAdapter = requireAdapter(),
): Promise<(Pick<AccountReplica, 'state' | 'currentFrame' | 'status' | 'activeDispute' | 'disputePrepare'> & { creditorPolicy?: AccountCreditorEvaluation }) | null> {
	try {
		const doc = await adapter.read<AccountReplica & { creditorPolicy?: AccountCreditorEvaluation }>(
			`entity/${encodeURIComponent(normalizeId(entityId))}/account/${encodeURIComponent(normalizeId(counterpartyId))}`,
		);
		if (doc && (doc.status !== 'active' || doc.activeDispute)) {
			throw new Error(`ACCOUNT_FROZEN:${counterpartyId}`);
		}
		return doc ?? null;
	} catch (error) {
		if (error instanceof Error && /E_NOT_FOUND|account not found/i.test(error.message)) return null;
		throw error;
	}
}

export async function readAccountState(
	entityId: string,
	counterpartyId: string,
	adapter: RuntimeAdapter = requireAdapter(),
): Promise<AccountState | null> {
	return (await readSwapAccount(entityId, counterpartyId, adapter))?.state ?? null;
}

export type SwapPlanRequest = {
	mode: 'same' | 'cross';
	frame: RuntimeAdapterViewFrame;
	source: SwapParty;
	target?: SwapParty;
	giveTokenId: number;
	giveTokenDecimals: number;
	wantTokenId: number;
	wantTokenDecimals: number;
	giveAmount: bigint;
	priceTicks: bigint;
	expectedWantAmount: bigint;
	routeValue: string;
};

type SwapPlanner = Pick<XLNModule, 'deriveSwapNetAuthorization' | 'planSwapCommand' | 'resolveEntityProposerId'>;

/**
 * Cross-J signs both hub identities into the intent. Ask the active Runtime for its verified peer route
 * when the aggregate entity view only provides the hub's public profile.
 */
async function hubSignerIdFor(
	xln: SwapPlanner,
	hubEntityId: string,
	summary: RuntimeAdapterEntitySummary | undefined,
): Promise<string> {
	const fromSummary = normalizeId(summary?.signerId || '');
	if (fromSummary) return fromSummary;
	const entityId = normalizeId(hubEntityId);
	const env = getEmbeddedEnv();
	if (!env) {
		const adapter = requireAdapter();
		if (adapter.mode !== 'remote' || adapter.authLevel !== 'admin') return '';
		const replicas = await adapter.read<RuntimeAdapterEntitySummary[]>('entities', { entityId });
		if (requireAdapter() !== adapter) throw new Error('Wallet changed. Reopen the swap form.');
		const hub = replicas.find(entry => normalizeId(entry.entityId) === entityId && entry.isHub === true);
		return normalizeId(hub?.signerId);
	}
	try {
		return normalizeId(xln.resolveEntityProposerId(env, entityId, 'swap-plan'));
	} catch {
		return '';
	}
}

const requireHub = (party: SwapParty, summaries: readonly RuntimeAdapterEntitySummary[], label: 'SOURCE' | 'TARGET'): void => {
	if (knownHubRole(party.hubEntityId, summaries) !== true)
		throw new Error(`SWAP_${label}_PARTY_ROLE_UNAVAILABLE:${normalizeId(party.entityId)}:${normalizeId(party.hubEntityId)}`);
};

/**
 * One canonical planner for both modes, the runtime's planSwapCommand. The plan
 * carries the exact RuntimeInput (same network) or the cross-network intent plus
 * an optional target setup input. Mirrors the SvelteKit SwapPanel submission.
 */
export async function planSwap(xln: SwapPlanner, request: SwapPlanRequest): Promise<SwapCommandPlan> {
	const summaries = request.frame.entities;
	const committedTimestamp = Number(request.frame.activeEntity?.core?.timestamp ?? 0);
	const logicalHeight = Number(request.frame.activeEntity?.core?.height ?? 0);
	if (committedTimestamp <= 0 || logicalHeight <= 0) throw new Error('Swap runtime clock is unavailable');
	// An idle Entity commits no frame, so its own time stands still, and an order dated by it would open too late.
	const logicalTimestamp = Math.max(committedTimestamp, Date.now());

	requireHub(request.source, summaries, 'SOURCE');
	const net =
		request.mode === 'same'
			? xln.deriveSwapNetAuthorization(request.expectedWantAmount, hubTakerFeeBps(request.source.hubEntityId, summaries))
			: { maxFee: 0n, minNetReceive: request.expectedWantAmount };

	let source: SwapCommandPlanInput['source'] = {
		entityId: request.source.entityId,
		signerId: request.source.signerId,
		hubEntityId: request.source.hubEntityId,
		jurisdiction: request.source.jurisdiction,
		account: request.source.account,
	};

	let target: SwapCommandPlanInput['target'] | undefined;
	if (request.mode === 'cross') {
		if (!request.target) throw new Error('Select the account on the other network.');
		requireHub(request.target, summaries, 'TARGET');
		const sourceHub = summaries.find(summary => normalizeId(summary.entityId) === normalizeId(request.source.hubEntityId));
		const targetHub = summaries.find(summary => normalizeId(summary.entityId) === normalizeId(request.target?.hubEntityId));
		const [sourceHubSignerId, targetHubSignerId] = await Promise.all([
			hubSignerIdFor(xln, request.source.hubEntityId, sourceHub),
			hubSignerIdFor(xln, request.target.hubEntityId, targetHub),
		]);
		if (!sourceHubSignerId) throw new Error(`SWAP_HUB_SIGNER_UNAVAILABLE:${request.source.hubEntityId}`);
		if (!targetHubSignerId) throw new Error(`SWAP_HUB_SIGNER_UNAVAILABLE:${request.target.hubEntityId}`);
		source = { ...source, hubSignerId: sourceHubSignerId };
		target = {
			entityId: request.target.entityId,
			signerId: request.target.signerId,
			hubEntityId: request.target.hubEntityId,
			hubSignerId: targetHubSignerId,
			jurisdiction: request.target.jurisdiction,
			account: request.target.account,
		};
	}

	const plan = xln.planSwapCommand({
		mode: request.mode,
		logicalTimestamp,
		logicalHeight,
		routeValue: request.routeValue,
		giveTokenId: request.giveTokenId,
		giveTokenDecimals: request.giveTokenDecimals,
		wantTokenId: request.wantTokenId,
		wantTokenDecimals: request.wantTokenDecimals,
		giveAmount: request.giveAmount,
		priceTicks: request.priceTicks,
		...net,
		source,
		...(target ? { target, allowOpenTargetAccount: target.account === null } : {}),
	});
	if (plan.mode !== request.mode) throw new Error(`SWAP_COMMAND_PLAN_MODE_MISMATCH:${plan.mode}`);
	return plan;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Opening the target Account is a bilateral proposal; the readiness check is side-effect free, so retrying is safe. */
async function submitCrossIntent(adapter: RuntimeAdapter, route: CrossJurisdictionSwapRoute, waitForTargetReady: boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		if (requireAdapter() !== adapter) throw new Error('RUNTIME_SESSION_CHANGED');
		try {
			await adapter.submitCrossJurisdictionIntent(route);
			return;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!waitForTargetReady || !(message.startsWith('CROSS_J_TARGET_INBOUND_NOT_READY:') || message.startsWith('RECEIVE_CAPACITY_ACCOUNT_MISSING:'))) throw error;
			if (Date.now() >= deadline) throw new Error(`CROSS_J_TARGET_READINESS_TIMEOUT:${message}`, { cause: error });
			await sleep(100);
		}
	}
}

/** The Runtime in this page only queues a command, and a queue is lost with the page. A remote node answers after its own save. */
async function sendUntilSaved(input: RuntimeInput, expectedAdapter: RuntimeAdapter): Promise<void> {
	const env = getEmbeddedEnv();
	const xln = await getXLN();
	let saved = env === null;
	const stop = env && xln.registerRuntimeFrameCommitCallback(env, frame => {
		saved ||= xln.runtimeFrameContainsSubmittedInput(frame.runtimeInput, input);
	});
	try {
		await sendRuntimeInput(input, { expectedAdapter });
		await waitFor(() => saved, 'swap order saved');
	} finally {
		stop?.();
	}
}

export async function submitSwapPlan(plan: SwapCommandPlan): Promise<void> {
	return withPerfWatchdog(`swap_${plan.mode}`, async mark => {
		const adapter = requireAdapter();
		if (plan.mode === 'same') {
			mark('sendSameJ');
			await sendUntilSaved(plan.runtimeInput, adapter);
			return;
		}
		const route = plan.crossJurisdictionIntent;
		if (plan.targetSetupInput) {
			mark('targetSetup');
			const env = getEmbeddedEnv();
			if (env) {
				const targets = plan.targetSetupInput.entityInputs.flatMap(input =>
					(input.entityTxs ?? []).flatMap(tx => (tx.type === 'openAccount' ? [tx.data.targetEntityId] : [])),
				);
				await prepareAccountRoutes(await getXLN(), env, targets);
				if (getEmbeddedEnv() !== env) throw new Error('RUNTIME_SESSION_CHANGED');
			} else {
				// The daemon owns the outbox. Recheck the live, verified destination
				// before allowing the setup command to change receive capacity.
				const signer = await hubSignerIdFor(await getXLN(), route.target.entityId, undefined);
				if (!signer || signer !== normalizeId(route.targetHubSignerId)) {
					throw new Error('The destination hub changed. Reopen the swap form.');
				}
			}
			await sendRuntimeInput(plan.targetSetupInput, { expectedAdapter: adapter });
		}
		mark('submitCrossIntent');
		await submitCrossIntent(adapter, route, plan.targetSetupInput !== null);
	});
}

/**
 * This wallet's cross-jurisdiction orders that are still live.
 *
 * A cross order lives in the Entity's own committed state, not in a bilateral
 * book, so the same-network offer list never showed it. Without this a position
 * that stopped moving was invisible and therefore unclearable, which is how
 * money gets stranded across two chains.
 */
export type CrossOrderView = {
	orderId: string;
	status: 'opening' | 'open' | 'closing';
	/** Only the paying Entity can close the order. */
	give: OrderSide;
	receive: OrderSide;
	/** When the paying Entity asked for the close. The other Entity does not learn it. */
	closingSince: number | null;
};

const LIVE_CROSS_STATUSES: Partial<Record<CrossJurisdictionSwapRoute['status'], CrossOrderView['status']>> = {
	intent: 'opening',
	target_prepared: 'opening',
	resting: 'open',
	partially_filled: 'open',
	clear_requested: 'closing',
	clearing: 'closing',
};

/** Both Entities of an order hold its record, so the order is listed on either network. */
export function liveCrossOrders(
	core: Pick<EntityCore, 'crossJurisdictionSwaps'> | null | undefined,
	entityId: string,
): CrossOrderView[] {
	const self = normalizeId(entityId);
	const orders: CrossOrderView[] = [];
	for (const route of core?.crossJurisdictionSwaps?.values() ?? []) {
		const status = LIVE_CROSS_STATUSES[route.status];
		const { source, target } = route;
		if (!status || ![source.entityId, target.counterpartyEntityId].some(id => normalizeId(id) === self)) continue;
		orders.push({
			orderId: route.orderId,
			status,
			give: {
				entityId: normalizeId(source.entityId),
				signerId: normalizeId(route.sourceSignerId),
				hubId: normalizeId(source.counterpartyEntityId),
				jurisdiction: source.jurisdiction,
				tokenId: source.tokenId,
				amount: source.amount,
			},
			// On this side the hub pays, so its Entity stands first in the leg.
			receive: {
				entityId: normalizeId(target.counterpartyEntityId),
				signerId: normalizeId(route.targetSignerId),
				hubId: normalizeId(target.entityId),
				jurisdiction: target.jurisdiction,
				tokenId: target.tokenId,
				amount: target.amount,
			},
			closingSince: status === 'closing' ? route.updatedAt : null,
		});
	}
	return orders.sort((left, right) => left.orderId.localeCompare(right.orderId));
}
