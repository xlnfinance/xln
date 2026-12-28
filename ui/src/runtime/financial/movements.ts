import { useMemo } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { useAdapterRead } from '../hooks';

/** Record types read for this wallet; `movement.technical` separates money from protocol records. */
export const USER_ACTIVITY_TYPES = ['payment', 'htlc', 'swap', 'cross_swap', 'lending', 'settlement', 'account', 'j_event', 'j_batch'];

export { walletMovements } from './movement-projection';
export type { Movement } from './movement-projection';
import { walletMovements, type Movement } from './movement-projection';
import { batchMarks } from './movement-batch';
import { useDirectTransfers, withDirectTransfers } from './direct-transfers';

type ActivityPage = RuntimeAdapterActivityPage & { availability: 'complete' | 'partial'; unavailableThroughHeight: number };
type Cursored = { events: RuntimeActivityEvent[]; limit: number; nextBeforeHeight: number | null };

/**
 * A full page can end in the middle of a frame, and the next page starts below that frame, so the rest of it would be
 * in neither. The cut frame goes to the next page whole.
 */
export function wholeFrames<T extends Cursored>(page: T): T {
	const cut = page.events.at(-1)?.height;
	if (cut === undefined || page.events.length < page.limit) return page;
	const events = page.events.filter(event => event.height > cut);
	// One frame alone fills the page, so there is nothing to keep back.
	return events.length === 0 ? page : { ...page, events, nextBeforeHeight: cut };
}

export function useMovements(
	entityId: string | null,
	types: readonly string[],
	limit: number,
	accountIds: readonly string[],
	filters: RuntimeAdapterReadQuery = {},
): {
	nextBeforeHeight: number | null;
	/** Frames through this height are not on this device (e.g. before a restore). */
	unavailableThroughHeight: number;
	partial: boolean;
	movements: Movement[];
	loading: boolean;
	error: string | null;
	refresh: () => void;
} {
	const query = useMemo(() => ({ ...filters, limit, types: [...types], ...(entityId ? { entityId } : {}) }), [entityId, limit, types, filters]);
	const page = useAdapterRead<ActivityPage>(entityId ? 'activity' : null, query);
	const isFiltered = Boolean(
		filters.q
		|| filters.query
		|| filters.beforeHeight !== undefined
		|| filters.toTimestamp !== undefined
		|| filters.fromTimestamp !== undefined
		|| filters.toHeight !== undefined
		|| filters.fromHeight !== undefined,
	);
	const needsExternalMarks = Boolean(entityId && isFiltered && (types.includes('j_batch') || types.includes('settlement')));
	// Fetch batch/settlement marks without search or upper height/time cut so finished withdrawals never read "not sent yet" (ui-2-001).
	const marksQuery = useMemo<RuntimeAdapterReadQuery>(
		() => ({ ...(entityId ? { entityId } : {}), types: ['j_event', 'j_batch', 'settlement'], limit: 1000 }),
		[entityId],
	);
	const marksPage = useAdapterRead<ActivityPage>(needsExternalMarks ? 'activity' : null, marksQuery);
	const externalMarks = useMemo(() => {
		if (!needsExternalMarks) return undefined;
		if (!marksPage.data) return null;
		const self = entityId?.toLowerCase();
		return batchMarks(marksPage.data.events.filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self));
	}, [needsExternalMarks, marksPage.data, entityId]);
	const data = useMemo(() => page.data && wholeFrames(page.data), [page.data]);
	const accountsKey = accountIds.join(',');
	const recorded = useMemo(
		() => walletMovements(data?.events ?? [], entityId, accountsKey ? accountsKey.split(',') : [], externalMarks),
		[data, entityId, accountsKey, externalMarks],
	);
	const direct = useDirectTransfers(types.includes('j_batch') ? entityId : null);
	const movements = useMemo(
		() => (data ? withDirectTransfers(recorded, direct, query, data.nextBeforeHeight) : recorded),
		[data, recorded, direct, query],
	);
	return {
		movements,
		loading: page.loading,
		error: page.error,
		refresh: page.refresh,
		nextBeforeHeight: data?.nextBeforeHeight ?? null,
		unavailableThroughHeight: data?.unavailableThroughHeight ?? 0,
		partial: data?.availability === 'partial',
	};
}
