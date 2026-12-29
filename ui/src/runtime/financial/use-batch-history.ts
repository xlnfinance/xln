import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import {
	advanceBatchWindow, attachedBatchHistory, buildMarksQuery, historicalBatchCursor,
	MAX_BACKFILL_PAGES, safeMarksSlice, type BatchWindow,
} from './movement-coverage';
import { getAdapterReadCache } from '../read-cache';
import { getAdapter } from '../adapter';
import { useAdapterRead } from '../hooks';
import { useApp } from '../store';
import type { ExternalBatchMarks } from './movement-projection';
import { batchMarks, mergeBatchMarks, needsEarlierBatchMark, type BatchMarks } from './movement-batch';

const RESERVE_MOVE_RAW_TYPES = new Set(['e2r', 'r2c', 'r2r', 'r2e', 'settle_propose']);

/** Read the batch evidence separately so a delayed read cannot disable movement paging. */
export function useBatchHistory(
	entityId: string | null,
	types: readonly string[],
	filters: RuntimeAdapterReadQuery,
	page: RuntimeAdapterActivityPage | null,
	events: readonly RuntimeActivityEvent[] | undefined,
) {
	const status = useApp(s => s.adapterStatus);
	const vaultId = useApp(s => s.activeVaultId);
	const [backfillTick, setBackfillTick] = useState(0);
	const [refreshing, setRefreshing] = useState<RuntimeAdapterActivityPage | null>(null);
	const hasSearchOrTimeCut = Boolean(
		filters.q
		|| filters.query
		|| (filters.kind && filters.kind !== 'all')
		|| filters.toTimestamp !== undefined
		|| filters.fromTimestamp !== undefined
		|| filters.toHeight !== undefined
		|| filters.fromHeight !== undefined,
	);
	const allTypes = ['j_event', 'j_batch', 'settlement'].every(type => types.includes(type));
	const isFiltered = hasSearchOrTimeCut || filters.beforeHeight !== undefined || !allTypes;
	const tracksBatches = Boolean(entityId && (types.includes('j_batch') || types.includes('settlement')));
	const split = !!page && page.events.length >= page.limit && events?.length === page.events.length;
	const needsExternalMarks = tracksBatches && (isFiltered || split);
	const allowOwnFallback = !hasSearchOrTimeCut && allTypes && !split;
	// The unfiltered first page already starts at the head. A filtered, split or older page needs a separate marks query.
	const marksQuery = useMemo<RuntimeAdapterReadQuery>(() => buildMarksQuery(entityId), [entityId]);
	const marksHead = useAdapterRead<RuntimeAdapterActivityPage>(needsExternalMarks ? 'activity' : null, marksQuery);
	const head = needsExternalMarks ? marksHead.data : tracksBatches ? page : null;
	const minMoveHeight = useMemo(() => {
		let min: number | null = null;
		for (const event of events ?? []) {
			if (RESERVE_MOVE_RAW_TYPES.has(String(event.rawType || ''))) {
				min = min === null ? event.height : Math.min(min, event.height);
			}
		}
		return min;
	}, [events]);
	// Manual refresh leaves the previous value visible in useAdapterRead until the new response arrives.
	const waiting = head !== null && refreshing === head;
	useEffect(() => {
		if (refreshing && !waiting) setRefreshing(null);
	}, [refreshing, waiting]);
	const liveSlice = useMemo(() => head && !waiting ? safeMarksSlice(head) : null, [head, waiting]);
	const target = historicalBatchCursor(liveSlice?.nextBeforeHeight ?? null, page?.toHeight ?? 0, minMoveHeight);
	const source = target === null && liveSlice?.valid ? liveSlice : null;
	const ownSlice = useMemo(() => needsExternalMarks && allowOwnFallback && page ? safeMarksSlice(page) : null,
		[needsExternalMarks, allowOwnFallback, page]);
	const marksOf = useCallback((rows: readonly RuntimeActivityEvent[]) => {
		const self = entityId?.toLowerCase();
		return batchMarks(rows.filter(event => !self || event.entityId?.toLowerCase() === self));
	}, [entityId]);
	const adapter = getAdapter();
	const generation = adapter && status === 'connected' ? getAdapterReadCache(adapter).generation() : -1;
	const scope = JSON.stringify([generation, vaultId, entityId, status, backfillTick, head?.runtimeId, target]);
	const latest = useMemo<BatchWindow | null>(() => {
		// A distant read starts with an empty interval, separate from the live head.
		const top = source?.toHeight ?? target;
		if (top === null) return null;
		return {
			scope, toHeight: top, fromHeight: source?.fromHeight ?? top + 1,
			nextBeforeHeight: source ? source.nextBeforeHeight : top,
			marks: marksOf(source?.events ?? []), attemptedFor: null, error: null,
		};
	}, [source, target, scope, marksOf]);
	const [retained, setRetained] = useState<BatchWindow | null>(null);
	const history = useMemo(() => latest && advanceBatchWindow(retained, latest), [latest, retained]);
	useEffect(() => {
		setRetained(previous => latest && advanceBatchWindow(previous, latest));
	}, [latest]);

	// Depend on the lower edge only. A new height at the top must not cancel an in-flight read.
	const missing = history && minMoveHeight !== null && needsEarlierBatchMark(history.marks, history.fromHeight, minMoveHeight);
	const firstCursor = missing && history?.attemptedFor !== minMoveHeight ? history?.nextBeforeHeight ?? null : null;
	const headFrom = history?.fromHeight;
	useEffect(() => {
		if (!adapter || minMoveHeight === null || firstCursor === null || headFrom === undefined || status !== 'connected') return;
		let cancelled = false;
		void (async () => {
			let cursor: number | null = firstCursor;
			let coveredFrom = headFrom;
			let previous: BatchMarks = [];
			let error: string | null = null;
			try {
				for (let i = 0; i < MAX_BACKFILL_PAGES && cursor !== null; i += 1) {
					if (cursor !== coveredFrom - 1) break;
					const raw: RuntimeAdapterActivityPage = await adapter.read<RuntimeAdapterActivityPage>('activity', { ...marksQuery, beforeHeight: cursor });
					if (cancelled) return;
					const slice = safeMarksSlice(raw);
					if (!slice.valid || slice.toHeight !== cursor || slice.fromHeight >= coveredFrom) break;
					previous = mergeBatchMarks(previous, marksOf(slice.events));
					coveredFrom = slice.fromHeight;
					cursor = slice.nextBeforeHeight;
					if (!needsEarlierBatchMark(previous, coveredFrom, minMoveHeight)) break;
				}
			} catch (cause) {
				error = cause instanceof Error ? cause.message : String(cause);
			}
			if (cancelled) return;
			setRetained(current => {
				if (!current || !attachedBatchHistory({ scope, toHeight: headFrom - 1 }, current.scope, current)) return current;
				return {
					...current, fromHeight: coveredFrom, nextBeforeHeight: cursor, attemptedFor: minMoveHeight, error,
					marks: mergeBatchMarks(current.marks, previous),
				};
			});
		})();
		return () => { cancelled = true; };
	}, [adapter, minMoveHeight, firstCursor, headFrom, status, marksQuery, marksOf, scope]);

	const externalMarks = useMemo<ExternalBatchMarks | undefined>(() => {
		if (!tracksBatches) return undefined;
		// The local unfiltered page can still prove a terminal outcome during a head read or after a failure.
		return {
			marks: history?.marks ?? [],
			fromHeight: history?.fromHeight ?? Number.POSITIVE_INFINITY,
			toHeight: history?.toHeight ?? 0,
			allowOwnFallback: !!ownSlice?.valid,
			...(ownSlice?.valid ? { ownFromHeight: ownSlice.fromHeight } : {}),
			newest: !!history && target === null && history.toHeight >= Math.max(page?.latestHeight ?? 0, head?.latestHeight ?? 0),
		};
	}, [tracksBatches, history, ownSlice, target, page?.latestHeight, head?.latestHeight]);
	const refreshMarks = useCallback(() => {
		if (needsExternalMarks) marksHead.refresh();
		if (tracksBatches) {
			setRefreshing(head);
			setBackfillTick(t => t + 1);
		}
	}, [needsExternalMarks, marksHead.refresh, tracksBatches, head]);
	const marksLoading = tracksBatches && minMoveHeight !== null &&
		(waiting || marksHead.loading || (firstCursor !== null && adapter !== null && status === 'connected'));
	const marksError = tracksBatches ? marksHead.error ?? (missing ? history?.error ?? null : null) : null;
	return { externalMarks, marksLoading, marksError, refreshMarks };
}
