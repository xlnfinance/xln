import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { getAdapter } from '../adapter';
import { getAdapterReadCache } from '../read-cache';
import { useAdapterRead } from '../hooks';
import { useApp } from '../store';

/** Record types read for this wallet; `movement.technical` separates money from protocol records. */
export const USER_ACTIVITY_TYPES = ['payment', 'htlc', 'swap', 'cross_swap', 'lending', 'settlement', 'account', 'j_event', 'j_batch'];

export { walletMovements } from './movement-projection';
export type { Movement } from './movement-projection';
import { walletMovements, type ExternalBatchMarks, type Movement } from './movement-projection';
import { batchMarks, hasPreMoveBatchMark, mergeBatchMarks } from './movement-batch';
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

export type SafeMarksSlice = {
	events: RuntimeActivityEvent[];
	fromHeight: number;
	toHeight: number;
	nextBeforeHeight: number | null;
	valid: boolean;
};

/**
 * Strip the potentially truncated lowest frame when a marks page hits its event limit
 * and reject zero-frame / inverted ranges so incomplete or missing history never claims coverage (ui-2-001).
 */
export function safeMarksSlice(
	page: Pick<ActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'nextBeforeHeight'> & { scannedFrames?: number },
): SafeMarksSlice {
	if (
		(page.scannedFrames !== undefined && page.scannedFrames <= 0)
		|| page.fromHeight <= 0
		|| page.fromHeight > page.toHeight
	) {
		return {
			events: [],
			fromHeight: 0,
			toHeight: page.toHeight,
			nextBeforeHeight: null,
			valid: false,
		};
	}
	if (page.events.length < page.limit) {
		return {
			events: page.events,
			fromHeight: page.fromHeight,
			toHeight: page.toHeight,
			nextBeforeHeight: page.nextBeforeHeight,
			valid: true,
		};
	}
	const cut = page.events.at(-1)?.height;
	if (cut === undefined) {
		return {
			events: page.events,
			fromHeight: page.fromHeight,
			toHeight: page.toHeight,
			nextBeforeHeight: page.nextBeforeHeight,
			valid: true,
		};
	}
	const fromHeight = Math.max(page.fromHeight, cut + 1);
	return {
		events: page.events.filter(event => event.height > cut),
		fromHeight,
		toHeight: page.toHeight,
		nextBeforeHeight: cut,
		valid: fromHeight <= page.toHeight,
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

type OlderMarksState = {
	key: string;
	events: RuntimeActivityEvent[];
	fromHeight: number;
	toHeight: number;
	reachedFloor: boolean;
	exhausted: boolean;
	error: string | null;
};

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
	/** True while unfiltered marks or backward stitching are still loading for visible reserve moves. */
	marksLoading: boolean;
	error: string | null;
	/** Separate from `error` so a marks-read failure never disables paging on a loaded activity page. */
	marksError: string | null;
	refresh: () => void;
} {
	const status = useApp(s => s.adapterStatus);
	const vaultId = useApp(s => s.activeVaultId);
	const [backfillTick, setBackfillTick] = useState(0);
	const [awaitingRefreshHead, setAwaitingRefreshHead] = useState(false);
	const query = useMemo(() => ({ ...filters, limit, types: [...types], ...(entityId ? { entityId } : {}) }), [entityId, limit, types, filters]);
	const page = useAdapterRead<ActivityPage>(entityId ? 'activity' : null, query);
	const data = useMemo(() => page.data && wholeFrames(page.data), [page.data]);
	const singleFrameTruncated = Boolean(
		page.data && data && page.data.events.length >= page.data.limit && data.events.length === page.data.events.length,
	);
	const hasSearchOrTimeCut = Boolean(
		filters.q
		|| filters.query
		|| (filters.kind && filters.kind !== 'all')
		|| filters.toTimestamp !== undefined
		|| filters.fromTimestamp !== undefined
		|| filters.toHeight !== undefined
		|| filters.fromHeight !== undefined,
	);
	const isFiltered = hasSearchOrTimeCut || filters.beforeHeight !== undefined;
	const needsExternalMarks = Boolean(entityId && isFiltered && (types.includes('j_batch') || types.includes('settlement')));
	const allowOwnFallback = !hasSearchOrTimeCut
		&& !singleFrameTruncated
		&& types.includes('j_event')
		&& types.includes('j_batch')
		&& types.includes('settlement');
	// Head-anchored live marks query so older pages still follow newly settled batches (ui-2-001).
	const marksQuery = useMemo<RuntimeAdapterReadQuery>(() => buildMarksQuery(entityId), [entityId]);
	const marksHead = useAdapterRead<ActivityPage>(needsExternalMarks ? 'activity' : null, marksQuery);
	const headSlice = useMemo(() => (marksHead.data ? safeMarksSlice(marksHead.data) : null), [marksHead.data]);
	const self = entityId?.toLowerCase();
	const headMarks = useMemo(
		() => (headSlice && headSlice.valid
			? batchMarks(headSlice.events.filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self))
			: []),
		[headSlice, self],
	);
	const minMoveHeight = useMemo(() => {
		let min: number | null = null;
		for (const event of data?.events ?? []) {
			if (RESERVE_MOVE_RAW_TYPES.has(String(event.rawType || ''))) {
				min = min === null ? event.height : Math.min(min, event.height);
			}
		}
		return min;
	}, [data]);
	const adapter = getAdapter();
	const cacheGen = adapter ? getAdapterReadCache(adapter).generation() : 0;
	const backfillKey = `${entityId ?? ''}:${vaultId ?? ''}:${status}:${cacheGen}:${backfillTick}`;

	const headSliceRef = useRef<SafeMarksSlice | null>(null);
	const prevHeadRef = useRef<{ key: string; slice: SafeMarksSlice } | null>(null);
	const [older, setOlder] = useState<OlderMarksState | null>(null);
	const olderRef = useRef<OlderMarksState | null>(null);
	const inFlightRef = useRef<string | null>(null);
	const [backfilling, setBackfilling] = useState(false);
	olderRef.current = older;
	headSliceRef.current = headSlice;

	// Clear waiting-for-refresh flag once the head read settles after refresh().
	useEffect(() => {
		if (awaitingRefreshHead && !marksHead.loading) setAwaitingRefreshHead(false);
	}, [awaitingRefreshHead, marksHead.loading]);

	// Preserve marks that slide out of headSlice as new frames advance headSlice.fromHeight (prevents flicker & livelock).
	useEffect(() => {
		if (!headSlice || !headSlice.valid) return;
		const prev = prevHeadRef.current;
		prevHeadRef.current = { key: backfillKey, slice: headSlice };
		if (!prev || prev.key !== backfillKey || !prev.slice.valid) return;
		if (headSlice.fromHeight <= prev.slice.fromHeight) return;
		const evicted = prev.slice.events.filter(event => event.height < headSlice.fromHeight);
		const currentOlder = olderRef.current;
		if (currentOlder && currentOlder.key === backfillKey && currentOlder.toHeight >= prev.slice.fromHeight - 1) {
			setOlder({
				...currentOlder,
				events: [...mergeBatchMarks(currentOlder.events, evicted)],
				toHeight: Math.max(currentOlder.toHeight, headSlice.fromHeight - 1),
			});
		} else if (evicted.length > 0 || prev.slice.fromHeight < headSlice.fromHeight) {
			setOlder({
				key: backfillKey,
				events: evicted,
				fromHeight: prev.slice.fromHeight,
				toHeight: headSlice.fromHeight - 1,
				reachedFloor: prev.slice.nextBeforeHeight === null,
				exhausted: prev.slice.nextBeforeHeight === null,
				error: null,
			});
		}
	}, [headSlice, backfillKey]);

	const headReachedFloor = Boolean(headSlice && headSlice.valid && headSlice.nextBeforeHeight === null);
	const headCoversMinMove = Boolean(
		headSlice
		&& headSlice.valid
		&& minMoveHeight !== null
		&& headSlice.fromHeight <= minMoveHeight
		&& (headReachedFloor || hasPreMoveBatchMark(headMarks, minMoveHeight)),
	);
	const needsBackfill = Boolean(
		needsExternalMarks
		&& minMoveHeight !== null
		&& headSlice
		&& headSlice.valid
		&& !headCoversMinMove,
	);
	const headReady = Boolean(headSlice && headSlice.valid && !marksHead.loading && !awaitingRefreshHead);

	useEffect(() => {
		if (!needsBackfill || !headReady || minMoveHeight === null || status !== 'connected') return;
		const latestHead = headSliceRef.current;
		if (!latestHead || !latestHead.valid) return;
		const existing = olderRef.current && olderRef.current.key === backfillKey ? olderRef.current : null;
		const stitched = existing && existing.toHeight >= latestHead.fromHeight - 1 ? existing : null;
		const allKnownMarks = batchMarks([
			...latestHead.events,
			...(stitched ? stitched.events : []),
		].filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self));
		if (
			stitched
			&& (
				stitched.exhausted
				|| stitched.error !== null
				|| stitched.reachedFloor
				|| (stitched.fromHeight <= minMoveHeight && hasPreMoveBatchMark(allKnownMarks, minMoveHeight))
			)
		) {
			return;
		}
		if (inFlightRef.current === backfillKey) return;
		const liveAdapter = getAdapter();
		if (!liveAdapter) return;
		let cancelled = false;
		inFlightRef.current = backfillKey;
		setBackfilling(true);
		void (async () => {
			try {
				let cursor: number | null = stitched
					? (stitched.fromHeight > 1 ? stitched.fromHeight - 1 : null)
					: latestHead.nextBeforeHeight;
				let coveredFrom = stitched ? stitched.fromHeight : latestHead.fromHeight;
				let merged: RuntimeActivityEvent[] = stitched ? [...stitched.events] : [];
				const topHeight = stitched ? stitched.toHeight : latestHead.fromHeight - 1;
				let reachedFloor = stitched?.reachedFloor ?? latestHead.nextBeforeHeight === null;
				let pagesFetched = 0;
				while (pagesFetched < MAX_BACKFILL_PAGES && cursor !== null && !reachedFloor) {
					const known = batchMarks([
						...latestHead.events,
						...merged,
					].filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self));
					if (coveredFrom <= minMoveHeight && hasPreMoveBatchMark(known, minMoveHeight)) break;
					const raw = await liveAdapter.read<ActivityPage>('activity', { ...marksQuery, beforeHeight: cursor });
					if (cancelled) return;
					pagesFetched += 1;
					const slice = safeMarksSlice(raw);
					// Enforce strict contiguity BEFORE merging or lowering coveredFrom.
					if (!slice.valid || slice.toHeight < coveredFrom - 1 || slice.fromHeight >= coveredFrom) {
						reachedFloor = slice.nextBeforeHeight === null && slice.valid;
						break;
					}
					merged = [...merged, ...slice.events];
					coveredFrom = slice.fromHeight;
					cursor = slice.nextBeforeHeight;
					if (cursor === null) reachedFloor = true;
				}
				const finalKnown = batchMarks([
					...latestHead.events,
					...merged,
				].filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self));
				const satisfied = reachedFloor || (coveredFrom <= minMoveHeight && hasPreMoveBatchMark(finalKnown, minMoveHeight));
				const exhausted = reachedFloor || !satisfied || pagesFetched >= MAX_BACKFILL_PAGES;
				if (!cancelled) {
					setOlder({
						key: backfillKey,
						events: merged,
						fromHeight: coveredFrom,
						toHeight: topHeight,
						reachedFloor,
						exhausted,
						error: null,
					});
				}
			} catch (cause) {
				if (!cancelled) {
					const message = cause instanceof Error ? cause.message : String(cause);
					setOlder({
						key: backfillKey,
						events: stitched ? stitched.events : [],
						fromHeight: stitched ? stitched.fromHeight : latestHead.fromHeight,
						toHeight: stitched ? stitched.toHeight : latestHead.fromHeight - 1,
						reachedFloor: false,
						exhausted: false,
						error: message,
					});
				}
			} finally {
				if (inFlightRef.current === backfillKey) inFlightRef.current = null;
				if (!cancelled) setBackfilling(false);
			}
		})();
		return () => {
			cancelled = true;
			if (inFlightRef.current === backfillKey) inFlightRef.current = null;
			setBackfilling(false);
		};
	}, [needsBackfill, headReady, minMoveHeight, status, backfillKey, marksQuery, self]);

	const activeOlder = older && older.key === backfillKey && headSlice && headSlice.valid && older.toHeight >= headSlice.fromHeight - 1
		? older
		: null;
	const externalMarks = useMemo<ExternalBatchMarks | undefined>(() => {
		if (!needsExternalMarks) return undefined;
		if (marksHead.error || !headSlice || !headSlice.valid) {
			// Pass allowOwnFallback through even while head is loading or failed (never drop unfiltered own-page proof).
			return {
				marks: [],
				fromHeight: Number.POSITIVE_INFINITY,
				toHeight: 0,
				reachedFloor: false,
				allowOwnFallback,
			};
		}
		const filterSelf = (events: readonly RuntimeActivityEvent[]) =>
			events.filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self);
		const clippedOlder = activeOlder && !activeOlder.error
			? activeOlder.events.filter(event => event.height <= headSlice.toHeight)
			: [];
		const marks = clippedOlder.length > 0
			? mergeBatchMarks(headMarks, batchMarks(filterSelf(clippedOlder)))
			: headMarks;
		const fromHeight = activeOlder && !activeOlder.error
			? Math.min(headSlice.fromHeight, activeOlder.fromHeight)
			: headSlice.fromHeight;
		const reachedFloor = activeOlder && !activeOlder.error ? activeOlder.reachedFloor : headReachedFloor;
		return {
			marks,
			fromHeight,
			toHeight: headSlice.toHeight,
			reachedFloor,
			allowOwnFallback,
		};
	}, [needsExternalMarks, marksHead.error, headSlice, headMarks, headReachedFloor, activeOlder, self, allowOwnFallback]);
	const refresh = useCallback(() => {
		page.refresh();
		if (needsExternalMarks) {
			setOlder(null);
			prevHeadRef.current = null;
			setAwaitingRefreshHead(true);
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
	const marksLoading = Boolean(
		needsExternalMarks
		&& minMoveHeight !== null
		&& (marksHead.loading || (needsBackfill && backfilling)),
	);
	return {
		movements,
		loading: page.loading,
		marksLoading,
		error: page.error,
		marksError: needsExternalMarks ? (marksHead.error ?? (needsBackfill ? activeOlder?.error ?? null : null)) : null,
		refresh,
		nextBeforeHeight: data?.nextBeforeHeight ?? null,
		unavailableThroughHeight: data?.unavailableThroughHeight ?? 0,
		partial: data?.availability === 'partial',
	};
}
