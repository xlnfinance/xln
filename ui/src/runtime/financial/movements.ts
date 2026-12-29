import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { batchCoverage } from './movement-coverage';
import { getAdapter } from '../adapter';
import { useAdapterRead } from '../hooks';
import { useApp } from '../store';

/** Record types read for this wallet; `movement.technical` separates money from protocol records. */
export const USER_ACTIVITY_TYPES = ['payment', 'htlc', 'swap', 'cross_swap', 'lending', 'settlement', 'account', 'j_event', 'j_batch'];

export { walletMovements } from './movement-projection';
export type { Movement } from './movement-projection';
import { walletMovements, type ExternalBatchMarks, type Movement } from './movement-projection';
import { batchMarks, mergeBatchMarks } from './movement-batch';
import { useDirectTransfers, withDirectTransfers } from './direct-transfers';

type ActivityPage = RuntimeAdapterActivityPage & { availability: 'complete' | 'partial'; unavailableThroughHeight: number };
type Cursored = { events: RuntimeActivityEvent[]; limit: number; nextBeforeHeight: number | null };

const MAX_BACKFILL_PAGES = 6;
const RESERVE_MOVE_RAW_TYPES = new Set(['e2r', 'r2c', 'r2r', 'r2e', 'settle_propose']);

/** Build the live head-anchored unfiltered batch/settlement marks query (no beforeHeight or time cut, ui-2-001). */
export function buildMarksQuery(entityId: string | null): RuntimeAdapterReadQuery {
	return {
		...(entityId ? { entityId } : {}),
		types: ['j_event', 'j_batch', 'settlement'],
		limit: 500,
		scanLimit: 1000,
	};
}

/**
 * Strip the potentially truncated lowest frame when a marks page hits its event limit
 * so reserve moves inside that frame are never resolved against incomplete marks (ui-2-001).
 */
export function safeMarksSlice(page: Pick<ActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'nextBeforeHeight'>): {
	events: RuntimeActivityEvent[];
	fromHeight: number;
	toHeight: number;
	nextBeforeHeight: number | null;
} {
	const complete = batchCoverage({ ...page, latestHeight: page.toHeight }, page.toHeight);
	return {
		events: complete.events,
		fromHeight: complete.fromHeight,
		toHeight: page.toHeight,
		nextBeforeHeight: complete.events === page.events ? page.nextBeforeHeight : page.events.at(-1)?.height ?? null,
	};
}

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
	/** Separate from `error` so a marks-read failure never disables paging on a loaded activity page. */
	marksError: string | null;
	refresh: () => void;
} {
	const status = useApp(s => s.adapterStatus);
	const vaultId = useApp(s => s.activeVaultId);
	const [backfillTick, setBackfillTick] = useState(0);
	const query = useMemo(() => ({ ...filters, limit, types: [...types], ...(entityId ? { entityId } : {}) }), [entityId, limit, types, filters]);
	const page = useAdapterRead<ActivityPage>(entityId ? 'activity' : null, query);
	const data = useMemo(() => page.data && wholeFrames(page.data), [page.data]);
	const hasSearchOrTimeCut = Boolean(
		filters.q
		|| filters.query
		|| filters.toTimestamp !== undefined
		|| filters.fromTimestamp !== undefined
		|| filters.toHeight !== undefined
		|| filters.fromHeight !== undefined,
	);
	const allTypes = ['j_event', 'j_batch', 'settlement'].every(type => types.includes(type));
	const isFiltered = hasSearchOrTimeCut || filters.beforeHeight !== undefined || !allTypes;
	const needsExternalMarks = Boolean(entityId && isFiltered && (types.includes('j_batch') || types.includes('settlement')));
	const allowOwnFallback = !hasSearchOrTimeCut && allTypes;
	// Head-anchored live marks query so older pages still follow newly settled batches (ui-2-001).
	const marksQuery = useMemo<RuntimeAdapterReadQuery>(() => buildMarksQuery(entityId), [entityId]);
	const marksHead = useAdapterRead<ActivityPage>(needsExternalMarks ? 'activity' : null, marksQuery);
	const headSlice = useMemo(() => (marksHead.data ? safeMarksSlice(marksHead.data) : null), [marksHead.data]);
	const minMoveHeight = useMemo(() => {
		let min: number | null = null;
		for (const event of data?.events ?? []) {
			if (RESERVE_MOVE_RAW_TYPES.has(String(event.rawType || ''))) {
				min = min === null ? event.height : Math.min(min, event.height);
			}
		}
		return min;
	}, [data]);
	type OlderMarksState = {
		key: string;
		events: RuntimeActivityEvent[];
		fromHeight: number;
		toHeight: number;
		error: string | null;
	};
	const backfillKey = JSON.stringify([vaultId, entityId, status, backfillTick, marksHead.data?.runtimeId]);
	const [older, setOlder] = useState<OlderMarksState | null>(null);
	const olderRef = useRef<OlderMarksState | null>(null);
	olderRef.current = older;

	useEffect(() => {
		if (!needsExternalMarks || !headSlice || minMoveHeight === null || status !== 'connected') return;
		if (headSlice.fromHeight <= minMoveHeight || headSlice.nextBeforeHeight === null) return;
		const existing = olderRef.current;
		if (
			existing
			&& existing.key === backfillKey
			&& existing.error === null
			&& existing.toHeight >= headSlice.fromHeight - 1
			&& existing.fromHeight <= minMoveHeight
		) {
			return;
		}
		const adapter = getAdapter();
		if (!adapter) return;
		let cancelled = false;
		void (async () => {
			try {
				let cursor: number | null = headSlice.nextBeforeHeight;
				let coveredFrom = headSlice.fromHeight;
				const merged: RuntimeActivityEvent[] = [];
				let topHeight = headSlice.fromHeight - 1;
				for (let i = 0; i < MAX_BACKFILL_PAGES && cursor !== null && coveredFrom > minMoveHeight; i += 1) {
					const raw = await adapter.read<ActivityPage>('activity', { ...marksQuery, beforeHeight: cursor });
					if (cancelled) return;
					const slice = safeMarksSlice(raw);
					if (slice.toHeight !== cursor || slice.fromHeight >= coveredFrom) break;
					if (i === 0) topHeight = slice.toHeight;
					merged.push(...slice.events);
					coveredFrom = slice.fromHeight;
					cursor = slice.nextBeforeHeight;
				}
				if (!cancelled) {
					setOlder({ key: backfillKey, events: merged, fromHeight: coveredFrom, toHeight: topHeight, error: null });
				}
			} catch (cause) {
				if (!cancelled) {
					const message = cause instanceof Error ? cause.message : String(cause);
					setOlder({ key: backfillKey, events: [], fromHeight: headSlice.fromHeight, toHeight: headSlice.toHeight, error: message });
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [needsExternalMarks, headSlice, minMoveHeight, status, backfillKey, marksQuery]);

	const activeOlder = older && older.key === backfillKey && headSlice && older.toHeight <= headSlice.toHeight && older.toHeight >= headSlice.fromHeight - 1
		? older
		: null;
	const externalMarks = useMemo<ExternalBatchMarks | null | undefined>(() => {
		if (!needsExternalMarks) return undefined;
		if (marksHead.error || !headSlice) return null;
		const self = entityId?.toLowerCase();
		const filterSelf = (events: readonly RuntimeActivityEvent[]) =>
			events.filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self);
		const headMarks = batchMarks(filterSelf(headSlice.events));
		const marks = activeOlder && !activeOlder.error
			? mergeBatchMarks(headMarks, batchMarks(filterSelf(activeOlder.events)))
			: headMarks;
		const fromHeight = activeOlder && !activeOlder.error
			? Math.min(headSlice.fromHeight, activeOlder.fromHeight)
			: headSlice.fromHeight;
		return {
			marks,
			fromHeight,
			toHeight: headSlice.toHeight,
			allowOwnFallback,
			newest: headSlice.toHeight >= Math.max(data?.latestHeight ?? 0, marksHead.data?.latestHeight ?? 0),
		};
	}, [needsExternalMarks, marksHead.error, headSlice, activeOlder, entityId, allowOwnFallback, data?.latestHeight, marksHead.data?.latestHeight]);
	const refresh = useCallback(() => {
		page.refresh();
		if (needsExternalMarks) {
			marksHead.refresh();
			setBackfillTick(t => t + 1);
		}
	}, [page.refresh, needsExternalMarks, marksHead.refresh]);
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
		marksError: needsExternalMarks ? (marksHead.error ?? activeOlder?.error ?? null) : null,
		refresh,
		nextBeforeHeight: data?.nextBeforeHeight ?? null,
		unavailableThroughHeight: data?.unavailableThroughHeight ?? 0,
		partial: data?.availability === 'partial',
	};
}
