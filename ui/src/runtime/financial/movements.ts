import { useCallback, useMemo } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { useAdapterRead } from '../hooks';

/** Record types read for this wallet; `movement.technical` separates money from protocol records. */
export const USER_ACTIVITY_TYPES = ['payment', 'htlc', 'swap', 'cross_swap', 'lending', 'settlement', 'account', 'j_event', 'j_batch'];

export { walletMovements } from './movement-projection';
export type { Movement } from './movement-projection';
import { walletMovements, type Movement } from './movement-projection';
import { useDirectTransfers, withDirectTransfers } from './direct-transfers';

type ActivityPage = RuntimeAdapterActivityPage & { availability: 'complete' | 'partial'; unavailableThroughHeight: number };
/** What the fate of a move is read from. A search, a time range or an older page leaves these records out. */
const FATE_TYPES = ['j_batch', 'j_event', 'settlement'];
const FATE_LIMIT = 200;
/** A batch usually ends within so many frames after its move. The read covers as many before the page as after it. */
const FATE_FRAMES = 500;
const NOTHING_KNOWN = { events: [], fromHeight: Number.POSITIVE_INFINITY, newest: false };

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
	const data = useMemo(() => page.data && wholeFrames(page.data), [page.data]);
	const cut = Object.keys(filters).some(key => key !== 'scanLimit') || FATE_TYPES.some(type => !types.includes(type));
	const fateBefore = filters.beforeHeight === undefined ? undefined : filters.beforeHeight + FATE_FRAMES;
	const fateQuery = useMemo(() => ({ limit: FATE_LIMIT, scanLimit: 2 * FATE_FRAMES, types: FATE_TYPES, ...(entityId ? { entityId } : {}), ...(fateBefore === undefined ? {} : { beforeHeight: fateBefore }) }), [entityId, fateBefore]);
	const fatePage = useAdapterRead<ActivityPage>(entityId && cut ? 'activity' : null, fateQuery);
	const fates = useMemo(() => {
		if (!cut) return undefined;
		const known = fatePage.data && wholeFrames(fatePage.data);
		if (!known) return NOTHING_KNOWN;
		return { events: known.events, fromHeight: known.nextBeforeHeight ?? 0, newest: fateBefore === undefined || known.toHeight < fateBefore - 1 };
	}, [cut, fatePage.data, fateBefore]);
	const refreshPage = page.refresh;
	const refreshFates = fatePage.refresh;
	const refresh = useCallback(() => { refreshPage(); if (cut) refreshFates(); }, [refreshPage, refreshFates, cut]);
	const accountsKey = accountIds.join(',');
	const recorded = useMemo(
		() => walletMovements(data?.events ?? [], entityId, accountsKey ? accountsKey.split(',') : [], fates),
		[data, entityId, accountsKey, fates],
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
		refresh,
		nextBeforeHeight: data?.nextBeforeHeight ?? null,
		unavailableThroughHeight: data?.unavailableThroughHeight ?? 0,
		partial: data?.availability === 'partial',
	};
}
