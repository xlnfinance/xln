import { toEntityId, toRuntimeId } from '@xln/core/protocol/identity';
import { useMemo } from 'react';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';

import { getAdapter } from './adapter';
import { useAdapterRead } from './hooks';
import { useApp } from './store';
import { useReceipts } from './financial/receipt-state';
import { shortId } from './format';

/** One entity of the connected runtime, as the switcher and the palette present it. */
export type ServedEntity = {
	entityId: string;
	label: string;
	isHub: boolean;
	/** The chain this entity was created on; empty when the summary carries no jurisdiction. */
	jurisdiction: string;
	height: number;
	/** Who signs for it here. */
	signerId: string;
};

/**
 * `read('entities')` merges the runtime's own replicas with every gossip
 * profile it has heard, so the peers have to be filtered out. Only a live local
 * replica carries a `signerId` (`listLiveEntitySummaries` sets it from the
 * replica; `summaryFromProfile` has none), and its `runtimeId` is this
 * runtime's. Both must agree before we offer an entity we could sign for.
 */
function servedByRuntime(summary: RuntimeAdapterEntitySummary, runtimeId: string): boolean {
	if (!String(summary.signerId || '').trim()) return false;
	const owner = summary.runtimeId ? toRuntimeId(summary.runtimeId) : null;
	return !owner || !runtimeId || owner === runtimeId;
}

/** Opening a remote wallet requires a confirmed owner, even before the local switcher is mounted. */
export function ownedRemoteEntities(summaries: readonly RuntimeAdapterEntitySummary[], runtimeId: string): RuntimeAdapterEntitySummary[] {
	if (!runtimeId) return [];
	return summaries.filter(summary => summary.signerId?.trim() && summary.runtimeId?.toLowerCase() === runtimeId.toLowerCase());
}

/**
 * Every entity this runtime can sign for, best first: hubs, then by label.
 *
 * A wallet booted against a multi-jurisdiction stack has one entity per chain,
 * and a granted or newly created entity appears as soon as its replica exists.
 *
 * The read costs one round trip per committed frame, so it is asked for only
 * while a list is actually on screen: the palette is mounted for its shortcut
 * but closed almost always, and so is the switcher's menu. Pass `false` and the
 * hook reads nothing.
 */
export function useServedEntities(enabled = true): ServedEntity[] {
	const read = useAdapterRead<RuntimeAdapterEntitySummary[]>(enabled ? 'entities' : null);
	const status = useApp(s => s.adapterStatus);
	const summaries = read.data;

	return useMemo<ServedEntity[]>(
		() => (status === 'connected' && Array.isArray(summaries) ? servedEntities(summaries) : []),
		[summaries, status],
	);
}

/** The same from summaries that a screen has already read with its frame. */
export function servedEntities(summaries: readonly RuntimeAdapterEntitySummary[]): ServedEntity[] {
	const adapterRuntimeId = getAdapter()?.runtimeId;
	const runtimeId = adapterRuntimeId ? toRuntimeId(adapterRuntimeId) : '';
	const served = summaries
		.filter(summary => servedByRuntime(summary, runtimeId))
		.map(summary => {
			const entityId = toEntityId(String(summary.entityId || ''));
			const label = String(summary.label || '').trim();
			return {
				entityId,
				label: label && label !== entityId ? label : shortId(entityId),
				isHub: summary.isHub === true,
				jurisdiction: String(summary.jurisdiction?.name || '').trim(),
				height: Math.max(0, Math.floor(Number(summary.height ?? 0))),
				signerId: String(summary.signerId || '').trim().toLowerCase(),
			};
		})
		.filter(entity => entity.entityId.length > 0);
	served.sort((left, right) => (left.isHub === right.isHub ? left.label.localeCompare(right.label) : left.isHub ? -1 : 1));
	return served;
}

/**
 * Point the whole wallet at another entity of the same runtime.
 *
 * Every screen renders from `activeEntityId`, so the switch is the store write
 * plus dropping what belonged to the entity we are leaving: the signer's
 * on-chain rows (read per entity, and refreshed independently of Runtime frames), the
 * toasts the screen we were on raised, and any receipt drained from the old
 * entity's frames. Callers own navigation: the screen we land on is theirs.
 */
export function switchActiveEntity(entityId: string): void {
	const next = toEntityId(String(entityId || ''));
	const app = useApp.getState();
	if (app.activeEntityId === next) return;
	app.setExternalWallet(null);
	app.clearToasts();
	useReceipts.getState().dismiss();
	app.setActiveEntityId(next);
	const vault = app.vaults.find(entry => entry.id === app.activeVaultId);
	if (vault) app.addVault({ ...vault, entityId: next });
}
