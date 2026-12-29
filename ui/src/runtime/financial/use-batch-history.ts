import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { attachedBatchHistory, buildMarksQuery, historicalBatchCursor, MAX_BACKFILL_PAGES, safeMarksSlice } from './movement-coverage';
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
	const tracksBatches = Boolean(entityId && (types.includes('j_batch') || types.includes('settlement')));
	const needsExternalMarks = tracksBatches && isFiltered;
	const allowOwnFallback = !hasSearchOrTimeCut && allTypes;
	// The unfiltered first page already starts at the head. Only a filtered or older page needs a second read.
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
	const liveSlice = useMemo(() => head && safeMarksSlice(head), [head]);
	const target = historicalBatchCursor(liveSlice?.nextBeforeHeight ?? null, page?.toHeight ?? 0, minMoveHeight);
	// Never stitch the targeted read to the live head. Its covered interval starts empty.
	const source = target === null ? liveSlice : null;
	const headSlice = useMemo(() => target === null ? source : {
		events: [], fromHeight: target + 1, toHeight: target, nextBeforeHeight: target,
	}, [target, source]);
	const ownSlice = useMemo(() => needsExternalMarks && allowOwnFallback && page ? safeMarksSlice(page) : null,
		[needsExternalMarks, allowOwnFallback, page]);
	const marksOf = useCallback((events: readonly RuntimeActivityEvent[]) => {
		const self = entityId?.toLowerCase();
		return batchMarks(events.filter(event => !self || event.entityId?.toLowerCase() === self));
	}, [entityId]);
	const headMarks = useMemo(() => marksOf(headSlice?.events ?? []), [marksOf, headSlice]);
	const adapter = getAdapter();
	const generation = adapter && status === 'connected' ? getAdapterReadCache(adapter).generation() : -1;
	const scope = JSON.stringify([generation, vaultId, entityId, status, backfillTick, head?.runtimeId]);
	const [older, setOlder] = useState<{
		scope: string;
		marks: BatchMarks;
		fromHeight: number;
		toHeight: number;
		error: string | null;
	} | null>(null);
	const activeOlder = attachedBatchHistory(older, scope, headSlice);
	const marks = useMemo(() => activeOlder && !activeOlder.error ? mergeBatchMarks(headMarks, activeOlder.marks) : headMarks,
		[activeOlder, headMarks]);
	const fromHeight = activeOlder && !activeOlder.error ? activeOlder.fromHeight : headSlice?.fromHeight;
	const needsOlder = minMoveHeight !== null && fromHeight !== undefined && needsEarlierBatchMark(marks, fromHeight, minMoveHeight);
	const firstCursor = headSlice?.nextBeforeHeight ?? null;
	const headFrom = headSlice?.fromHeight;
	useEffect(() => {
		if (!adapter || !needsOlder || minMoveHeight === null || firstCursor === null || headFrom === undefined || status !== 'connected') return;
		let cancelled = false;
		void (async () => {
			try {
				let cursor: number | null = firstCursor;
				let coveredFrom = headFrom;
				let previous: BatchMarks = [];
				for (let i = 0; i < MAX_BACKFILL_PAGES && cursor !== null; i += 1) {
					if (cursor !== coveredFrom - 1) break;
					const raw: RuntimeAdapterActivityPage = await adapter.read<RuntimeAdapterActivityPage>('activity', { ...marksQuery, beforeHeight: cursor });
					if (cancelled) return;
					const slice = safeMarksSlice(raw);
					if (slice.toHeight !== cursor || slice.fromHeight >= coveredFrom) break;
					previous = mergeBatchMarks(previous, marksOf(slice.events));
					coveredFrom = slice.fromHeight;
					if (!needsEarlierBatchMark(mergeBatchMarks(headMarks, previous), coveredFrom, minMoveHeight)) break;
					cursor = slice.nextBeforeHeight;
				}
				if (!cancelled) setOlder({ scope, marks: previous, fromHeight: coveredFrom, toHeight: headFrom - 1, error: null });
			} catch (cause) {
				if (!cancelled) {
					const message = cause instanceof Error ? cause.message : String(cause);
					setOlder({ scope, marks: [], fromHeight: headFrom, toHeight: headFrom - 1, error: message });
				}
			}
		})();
		return () => { cancelled = true; };
	}, [adapter, needsOlder, minMoveHeight, firstCursor, headFrom, status, marksQuery, marksOf, headMarks, scope]);

	const externalMarks = useMemo<ExternalBatchMarks | null | undefined>(() => {
		if (!tracksBatches) return undefined;
		if (marksHead.error || !headSlice || fromHeight === undefined) return null;
		return {
			marks,
			fromHeight,
			toHeight: headSlice.toHeight,
			allowOwnFallback: !!ownSlice,
			...(ownSlice ? { ownFromHeight: ownSlice.fromHeight } : {}),
			newest: target === null && headSlice.toHeight >= Math.max(page?.latestHeight ?? 0, head?.latestHeight ?? 0),
		};
	}, [tracksBatches, marksHead.error, headSlice, marks, fromHeight, ownSlice, target, page?.latestHeight, head?.latestHeight]);
	const refreshMarks = useCallback(() => {
		if (needsExternalMarks) marksHead.refresh();
		if (tracksBatches) setBackfillTick(t => t + 1);
	}, [needsExternalMarks, marksHead.refresh, tracksBatches]);
	const marksError = tracksBatches ? marksHead.error ?? activeOlder?.error ?? null : null;
	return { externalMarks, marksError, refreshMarks };
}
