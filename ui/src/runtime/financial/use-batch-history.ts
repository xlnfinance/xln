import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import {
	advanceBatchWindow, attachBatchWindow, buildMarksQuery, earlierBatchCursor, historicalBatchCursor,
	readEarlierBatchWindow, safeMarksSlice, type ActivityPage, type BatchWindow,
} from './movement-coverage';
import { getAdapterReadCache } from '../read-cache';
import { getAdapter } from '../adapter';
import { useAdapterRead } from '../hooks';
import { useApp } from '../store';
import type { ExternalBatchMarks } from './movement-projection';
import { batchMarks, needsEarlierBatchMark } from './movement-batch';

const RESERVE_MOVE_RAW_TYPES = new Set(['e2r', 'r2c', 'r2r', 'r2e', 'settle_propose']);

/** Read the batch evidence separately so a delayed read cannot disable movement paging. */
export function useBatchHistory(
	entityId: string | null,
	types: readonly string[],
	filters: RuntimeAdapterReadQuery,
	page: ActivityPage | null,
	events: readonly RuntimeActivityEvent[] | undefined,
	pageRefreshing: boolean,
) {
	const status = useApp(s => s.adapterStatus);
	const vaultId = useApp(s => s.activeVaultId);
	const height = useApp(s => s.height);
	const [backfillTick, setBackfillTick] = useState(0);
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
	const marksHead = useAdapterRead<ActivityPage>(needsExternalMarks ? 'activity' : null, marksQuery);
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
	const waiting = pageRefreshing || marksHead.refreshing;
	const liveSlice = useMemo(() => head && !waiting ? safeMarksSlice(head) : null, [head, waiting]);
	const target = historicalBatchCursor(liveSlice?.nextBeforeHeight ?? null, page?.toHeight ?? 0, minMoveHeight);
	const source = target === null && liveSlice?.valid ? liveSlice : null;
	const ownSlice = useMemo(() => needsExternalMarks && allowOwnFallback && page && !pageRefreshing ? safeMarksSlice(page) : null,
		[needsExternalMarks, allowOwnFallback, page, pageRefreshing]);
	const marksOf = useCallback((rows: readonly RuntimeActivityEvent[]) => {
		const self = entityId?.toLowerCase();
		return batchMarks(rows.filter(event => !self || event.entityId?.toLowerCase() === self));
	}, [entityId]);
	const adapter = getAdapter();
	const generation = adapter && status === 'connected' ? getAdapterReadCache(adapter).generation() : -1;
	const scope = JSON.stringify([generation, vaultId, entityId, status, backfillTick, head?.runtimeId, head?.unavailableThroughHeight, target]);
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
	const firstCursor = earlierBatchCursor(history, minMoveHeight);
	useEffect(() => {
		if (!adapter || minMoveHeight === null || firstCursor === null || status !== 'connected') return;
		let cancelled = false;
		void readEarlierBatchWindow(scope, firstCursor, minMoveHeight, async beforeHeight => {
			const raw = await adapter.read<ActivityPage>('activity', { ...marksQuery, beforeHeight });
			if (cancelled) return null;
			if (raw.runtimeId !== head?.runtimeId) throw new Error('The wallet changed. Refresh Activity to read its history.');
			return raw;
		}, marksOf).then(older => {
			if (!cancelled && older) setRetained(current => attachBatchWindow(current, older));
		});
		return () => { cancelled = true; };
	}, [adapter, minMoveHeight, firstCursor, head?.runtimeId, status, marksQuery, marksOf, scope]);

	// Both cached pages can still show the previous height while the next read is pending.
	const tip = Math.max(height, page?.latestHeight ?? 0, head?.latestHeight ?? 0);
	const externalMarks = useMemo<ExternalBatchMarks | undefined>(() => {
		if (!tracksBatches) return undefined;
		// The local unfiltered page can still prove a terminal outcome during a head read or after a failure.
		return {
			marks: history?.marks ?? [],
			fromHeight: history?.fromHeight ?? Number.POSITIVE_INFINITY,
			toHeight: history?.toHeight ?? 0,
			allowOwnFallback: !!ownSlice?.valid,
			...(ownSlice?.valid ? { ownFromHeight: ownSlice.fromHeight } : {}),
			newest: !!history && target === null && history.toHeight >= tip,
		};
	}, [tracksBatches, history, ownSlice, target, tip]);
	const refreshMarks = useCallback(() => {
		if (needsExternalMarks) marksHead.refresh();
		if (tracksBatches) setBackfillTick(t => t + 1);
	}, [needsExternalMarks, marksHead.refresh, tracksBatches]);
	const marksLoading = tracksBatches && minMoveHeight !== null &&
		(waiting || marksHead.loading || (firstCursor !== null && adapter !== null && status === 'connected'));
	const readError = history?.error && minMoveHeight !== null && needsEarlierBatchMark(history.marks, history.fromHeight, minMoveHeight)
		? history.error : null;
	const marksError = !waiting && tracksBatches && minMoveHeight !== null
		? marksHead.error ?? (liveSlice && !liveSlice.valid ? 'Batch history is incomplete.' : readError) : null;
	return { externalMarks, marksLoading, marksError, refreshMarks };
}
