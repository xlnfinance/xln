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
	reachedGenesis: boolean;
};

/**
 * Strip the potentially truncated lowest frame when a marks page hits its event limit
 * and reject zero-frame / inverted ranges so incomplete or missing history never claims coverage (ui-2-001).
 * `reachedGenesis` is true ONLY when the slice is valid, availability is complete from height 1,
 * and no frames were unavailable through a restore boundary.
 */
export function safeMarksSlice(
	page: Pick<ActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'nextBeforeHeight'> & {
		scannedFrames?: number;
		availability?: 'complete' | 'partial';
		unavailableThroughHeight?: number;
	},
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
			reachedGenesis: false,
		};
	}
	const completeFromGenesis = page.availability === 'complete' && (page.unavailableThroughHeight ?? 0) === 0;
	if (page.events.length < page.limit) {
		return {
			events: page.events,
			fromHeight: page.fromHeight,
			toHeight: page.toHeight,
			nextBeforeHeight: page.nextBeforeHeight,
			valid: true,
			reachedGenesis: completeFromGenesis && page.fromHeight === 1 && page.nextBeforeHeight === null,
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
			reachedGenesis: completeFromGenesis && page.fromHeight === 1 && page.nextBeforeHeight === null,
		};
	}
	const fromHeight = Math.max(page.fromHeight, cut + 1);
	const valid = fromHeight <= page.toHeight;
	return {
		events: page.events.filter(event => event.height > cut),
		fromHeight,
		toHeight: page.toHeight,
		nextBeforeHeight: cut,
		valid,
		reachedGenesis: false,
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

export type OlderMarksState = {
	key: string;
	events: RuntimeActivityEvent[];
	fromHeight: number;
	toHeight: number;
	reachedFloor: boolean;
	/** Min move height for which backfill hit MAX_BACKFILL_PAGES or a discontinuity without satisfying prior context. */
	exhaustedForMinHeight: number | null;
	error: string | null;
};

/**
 * Pure transition when a newer headSlice slides upward past `prev.fromHeight`.
 * Preserves evicted marks ONLY when `next.fromHeight <= prev.toHeight + 1`; if the head jumped
 * across unexamined frames, drops `currentOlder` so backfill restarts cleanly without hiding a gap.
 */
export function applyEvictedHeadMarks(
	prev: SafeMarksSlice,
	next: SafeMarksSlice,
	currentOlder: OlderMarksState | null,
	backfillKey: string,
): { changed: boolean; nextOlder: OlderMarksState | null } {
	if (!prev.valid || !next.valid || next.fromHeight <= prev.fromHeight) {
		return { changed: false, nextOlder: currentOlder };
	}
	if (next.fromHeight > prev.toHeight + 1) {
		return { changed: currentOlder !== null, nextOlder: null };
	}
	const evicted = prev.events.filter(event => event.height < next.fromHeight);
	if (currentOlder && currentOlder.key === backfillKey && currentOlder.toHeight >= prev.fromHeight - 1) {
		return {
			changed: true,
			nextOlder: {
				...currentOlder,
				events: [...mergeBatchMarks(currentOlder.events, evicted)],
				toHeight: Math.max(currentOlder.toHeight, next.fromHeight - 1),
			},
		};
	}
	if (evicted.length > 0 || prev.fromHeight < next.fromHeight) {
		return {
			changed: true,
			nextOlder: {
				key: backfillKey,
				events: evicted,
				fromHeight: prev.fromHeight,
				toHeight: next.fromHeight - 1,
				reachedFloor: prev.reachedGenesis,
				exhaustedForMinHeight: null,
				error: null,
			},
		};
	}
	return { changed: false, nextOlder: currentOlder };
}

/**
 * Pure merger for an async backfill result finishing after the live head may have moved.
 * Preserves any newly evicted marks in `currentOlder` that touch/extend `topHeight`, checks
 * contiguity against `liveHead`, and scopes exhaustion strictly to `minMoveHeight`.
 */
export function mergeCompletedBackfill(params: {
	backfillKey: string;
	merged: RuntimeActivityEvent[];
	coveredFrom: number;
	topHeight: number;
	reachedFloor: boolean;
	hitDiscontinuity: boolean;
	cursor: number | null;
	pagesFetched: number;
	maxPages: number;
	minMoveHeight: number;
	self: string | undefined;
	liveHead: SafeMarksSlice | null;
	fallbackHeadEvents: readonly RuntimeActivityEvent[];
	currentOlder: OlderMarksState | null;
}): OlderMarksState {
	let finalEvents = params.merged;
	let finalTo = params.topHeight;
	if (
		params.currentOlder
		&& params.currentOlder.key === params.backfillKey
		&& params.currentOlder.toHeight >= params.topHeight
		&& params.currentOlder.fromHeight <= params.topHeight + 1
	) {
		finalEvents = [...mergeBatchMarks(params.merged, params.currentOlder.events)];
		finalTo = Math.max(params.topHeight, params.currentOlder.toHeight);
	}
	const liveEvents = params.liveHead && params.liveHead.valid ? params.liveHead.events : params.fallbackHeadEvents;
	const finalKnown = batchMarks([
		...liveEvents,
		...finalEvents,
	].filter(event => !params.self || (event.entityId?.toLowerCase() ?? '') === params.self));
	const connectedToHead = Boolean(params.liveHead && params.liveHead.valid && finalTo >= params.liveHead.fromHeight - 1);
	const satisfied = connectedToHead && (
		params.reachedFloor || (params.coveredFrom <= params.minMoveHeight && hasPreMoveBatchMark(finalKnown, params.minMoveHeight))
	);
	const exhaustedForMinHeight = !satisfied && (params.hitDiscontinuity || params.cursor === null || params.pagesFetched >= params.maxPages)
		? params.minMoveHeight
		: null;
	return {
		key: params.backfillKey,
		events: finalEvents,
		fromHeight: params.coveredFrom,
		toHeight: finalTo,
		reachedFloor: connectedToHead && params.reachedFloor,
		exhaustedForMinHeight,
		error: null,
	};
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
	const [backfillRestartNonce, setBackfillRestartNonce] = useState(0);
	const [awaitingRefreshHead, setAwaitingRefreshHead] = useState(false);
	const refreshHeadSettledTickRef = useRef<number | null>(null);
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
	const ownPageReachedGenesis = Boolean(
		data
		&& data.availability === 'complete'
		&& data.unavailableThroughHeight === 0
		&& data.fromHeight === 1
		&& data.nextBeforeHeight === null,
	);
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
	headSliceRef.current = headSlice;

	const commitOlder = useCallback((next: OlderMarksState | null) => {
		olderRef.current = next;
		setOlder(next);
	}, []);

	// Clear waiting-for-refresh flag once useAdapterRead settles a new read (even with an identical error message).
	useEffect(() => {
		if (!awaitingRefreshHead) return;
		const startTick = refreshHeadSettledTickRef.current;
		if (startTick === null || (marksHead.settledTick ?? 0) !== startTick) {
			refreshHeadSettledTickRef.current = null;
			setAwaitingRefreshHead(false);
		}
	}, [awaitingRefreshHead, marksHead.settledTick]);

	// Preserve marks that slide out of headSlice ONLY when the new head stays contiguous with the previous window.
	useEffect(() => {
		if (awaitingRefreshHead || !headSlice || !headSlice.valid) return;
		const prev = prevHeadRef.current;
		prevHeadRef.current = { key: backfillKey, slice: headSlice };
		if (!prev || prev.key !== backfillKey || !prev.slice.valid) return;
		const jumped = headSlice.fromHeight > prev.slice.toHeight + 1;
		const transition = applyEvictedHeadMarks(prev.slice, headSlice, olderRef.current, backfillKey);
		if (transition.changed) commitOlder(transition.nextOlder);
		if (jumped) setBackfillRestartNonce(n => n + 1);
	}, [awaitingRefreshHead, headSlice, backfillKey, commitOlder]);

	const headReachedGenesis = Boolean(headSlice && headSlice.valid && headSlice.reachedGenesis);
	const headCoversMinMove = Boolean(
		headSlice
		&& headSlice.valid
		&& minMoveHeight !== null
		&& headSlice.fromHeight <= minMoveHeight
		&& (headReachedGenesis || hasPreMoveBatchMark(headMarks, minMoveHeight)),
	);
	const needsBackfill = Boolean(
		needsExternalMarks
		&& minMoveHeight !== null
		&& headSlice
		&& headSlice.valid
		&& !headCoversMinMove,
	);
	const headReady = Boolean(headSlice && headSlice.valid && !marksHead.loading && !awaitingRefreshHead);

	const activeOlder = older && older.key === backfillKey && headSlice && headSlice.valid && older.toHeight >= headSlice.fromHeight - 1
		? older
		: null;
	const activeOlderSatisfies = useMemo(() => {
		if (!activeOlder || activeOlder.error !== null || minMoveHeight === null || !headSlice || !headSlice.valid) return false;
		if (activeOlder.reachedFloor) return true;
		if (activeOlder.fromHeight > minMoveHeight) return false;
		const combined = batchMarks([
			...headSlice.events,
			...activeOlder.events,
		].filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self));
		return hasPreMoveBatchMark(combined, minMoveHeight);
	}, [activeOlder, minMoveHeight, headSlice, self]);
	const activeOlderExhausted = Boolean(
		activeOlder
		&& minMoveHeight !== null
		&& activeOlder.exhaustedForMinHeight !== null
		&& minMoveHeight >= activeOlder.exhaustedForMinHeight,
	);
	const backfillCursor = headSlice?.nextBeforeHeight ?? null;
	const backfillPending = Boolean(
		needsBackfill
		&& headReady
		&& status === 'connected'
		&& !activeOlderSatisfies
		&& !activeOlderExhausted
		&& activeOlder?.error === null
		&& (activeOlder ? activeOlder.fromHeight > 1 : backfillCursor !== null),
	);
	const backfillNeededFromScratch = Boolean(
		needsBackfill
		&& headReady
		&& status === 'connected'
		&& !activeOlder
		&& backfillCursor !== null,
	);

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
				stitched.error !== null
				|| stitched.reachedFloor
				|| (stitched.exhaustedForMinHeight !== null && minMoveHeight >= stitched.exhaustedForMinHeight)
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
		const topHeight = stitched ? stitched.toHeight : latestHead.fromHeight - 1;
		void (async () => {
			try {
				let cursor: number | null = stitched
					? (stitched.fromHeight > 1 ? stitched.fromHeight - 1 : null)
					: latestHead.nextBeforeHeight;
				let coveredFrom = stitched ? stitched.fromHeight : latestHead.fromHeight;
				let merged: RuntimeActivityEvent[] = stitched ? [...stitched.events] : [];
				let reachedFloor = stitched?.reachedFloor ?? latestHead.reachedGenesis;
				let pagesFetched = 0;
				let hitDiscontinuity = false;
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
					// Enforce strict contiguity BEFORE merging or lowering coveredFrom; never set reachedFloor on rejection.
					if (!slice.valid || slice.toHeight < coveredFrom - 1 || slice.fromHeight >= coveredFrom) {
						hitDiscontinuity = true;
						break;
					}
					merged = [...merged, ...slice.events];
					coveredFrom = slice.fromHeight;
					cursor = slice.nextBeforeHeight;
					if (slice.reachedGenesis) reachedFloor = true;
					else if (cursor === null) break;
				}
				if (cancelled) return;
				// Re-read latest head & older state so marks evicted during the async fetch are never overwritten.
				const currentOlder = olderRef.current && olderRef.current.key === backfillKey ? olderRef.current : null;
				const liveHead = headSliceRef.current;
				const nextOlder = mergeCompletedBackfill({
					backfillKey,
					merged,
					coveredFrom,
					topHeight,
					reachedFloor,
					hitDiscontinuity,
					cursor,
					pagesFetched,
					maxPages: MAX_BACKFILL_PAGES,
					minMoveHeight,
					self,
					liveHead,
					fallbackHeadEvents: latestHead.events,
					currentOlder,
				});
				if (liveHead && liveHead.valid && nextOlder.toHeight < liveHead.fromHeight - 1) {
					commitOlder(null);
					setBackfillRestartNonce(n => n + 1);
				} else {
					commitOlder(nextOlder);
				}
			} catch (cause) {
				if (!cancelled) {
					const message = cause instanceof Error ? cause.message : String(cause);
					const liveHead = headSliceRef.current;
					const existingOlder = olderRef.current && olderRef.current.key === backfillKey ? olderRef.current : null;
					const contiguousOlder = existingOlder && existingOlder.toHeight >= topHeight && existingOlder.fromHeight <= topHeight + 1
						? existingOlder
						: (stitched && liveHead && liveHead.valid && stitched.toHeight >= liveHead.fromHeight - 1 ? stitched : null);
					const nextTo = contiguousOlder ? contiguousOlder.toHeight : latestHead.fromHeight - 1;
					if (liveHead && liveHead.valid && nextTo < liveHead.fromHeight - 1) {
						commitOlder(null);
						setBackfillRestartNonce(n => n + 1);
					} else {
						commitOlder({
							key: backfillKey,
							events: contiguousOlder ? contiguousOlder.events : [],
							fromHeight: contiguousOlder ? contiguousOlder.fromHeight : latestHead.fromHeight,
							toHeight: nextTo,
							reachedFloor: contiguousOlder?.reachedFloor ?? false,
							exhaustedForMinHeight: null,
							error: message,
						});
					}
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
	}, [needsBackfill, headReady, minMoveHeight, status, backfillKey, backfillRestartNonce, marksQuery, self, commitOlder]);

	const externalMarks = useMemo<ExternalBatchMarks | undefined>(() => {
		if (!needsExternalMarks) return undefined;
		if (marksHead.error || !headSlice || !headSlice.valid) {
			// Pass allowOwnFallback + ownPageReachedGenesis through even while head is loading or failed.
			return {
				marks: [],
				fromHeight: Number.POSITIVE_INFINITY,
				toHeight: 0,
				reachedFloor: false,
				allowOwnFallback,
				ownPageReachedGenesis,
			};
		}
		const filterSelf = (events: readonly RuntimeActivityEvent[]) =>
			events.filter(event => !self || (event.entityId?.toLowerCase() ?? '') === self);
		const clippedOlder = activeOlder
			? activeOlder.events.filter(event => event.height <= headSlice.toHeight)
			: [];
		const marks = clippedOlder.length > 0
			? mergeBatchMarks(headMarks, batchMarks(filterSelf(clippedOlder)))
			: headMarks;
		const fromHeight = activeOlder
			? Math.min(headSlice.fromHeight, activeOlder.fromHeight)
			: headSlice.fromHeight;
		const reachedFloor = activeOlder ? activeOlder.reachedFloor : headReachedGenesis;
		return {
			marks,
			fromHeight,
			toHeight: headSlice.toHeight,
			reachedFloor,
			allowOwnFallback,
			ownPageReachedGenesis,
		};
	}, [needsExternalMarks, marksHead.error, headSlice, headMarks, headReachedGenesis, activeOlder, self, allowOwnFallback, ownPageReachedGenesis]);
	const refresh = useCallback(() => {
		page.refresh();
		if (needsExternalMarks) {
			commitOlder(null);
			prevHeadRef.current = null;
			refreshHeadSettledTickRef.current = marksHead.settledTick ?? 0;
			setAwaitingRefreshHead(true);
			marksHead.refresh();
			setBackfillTick(t => t + 1);
		}
	}, [page.refresh, needsExternalMarks, marksHead.refresh, marksHead.settledTick, commitOlder]);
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
		&& (marksHead.loading || awaitingRefreshHead || backfilling || backfillPending || backfillNeededFromScratch),
	);
	const invalidHeadError = headSlice && !headSlice.valid ? 'Activity marks window was empty or invalid.' : null;
	const marksError = needsExternalMarks && minMoveHeight !== null
		? (marksHead.error ?? invalidHeadError ?? (needsBackfill ? activeOlder?.error ?? null : null))
		: null;
	return {
		movements,
		loading: page.loading,
		marksLoading,
		error: page.error,
		marksError,
		refresh,
		nextBeforeHeight: data?.nextBeforeHeight ?? null,
		unavailableThroughHeight: data?.unavailableThroughHeight ?? 0,
		partial: data?.availability === 'partial',
	};
}
