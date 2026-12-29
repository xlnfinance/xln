import type { RuntimeActivityEvent, RuntimeAdapterReadQuery } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';

type Page = Pick<RuntimeAdapterActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'latestHeight'>;

/** Only complete, scanned frames can say whether an action was sent. */
export function batchCoverage(page: Page, activityTip: number) {
	const { events, limit, fromHeight, toHeight, latestHeight } = page;
	const cut = events.length >= limit ? events.at(-1)?.height : undefined;
	return {
		events: cut === undefined ? events : events.filter(event => event.height > cut),
		fromHeight: fromHeight > 0 ? Math.max(fromHeight, cut === undefined ? 0 : cut + 1) : Number.POSITIVE_INFINITY,
		newest: toHeight >= Math.max(latestHeight, activityTip),
	};
}

/** A rollback can replace history at the same height. Reuse only contiguous pages from this read generation. */
export function attachedBatchHistory<T extends { scope: string; toHeight: number }>(
	older: T | null, scope: string, head: Pick<Page, 'fromHeight' | 'toHeight'> | null,
): T | null {
	return older && older.scope === scope && head && older.toHeight === head.fromHeight - 1 && older.toHeight <= head.toHeight
		? older
		: null;
}

export const MAX_BACKFILL_PAGES = 6;
const SCAN_HEIGHTS = 1_000;

/** Build the live head-anchored unfiltered batch/settlement marks query (no beforeHeight or time cut, ui-2-001). */
export function buildMarksQuery(entityId: string | null): RuntimeAdapterReadQuery {
	return {
		...(entityId ? { entityId } : {}),
		types: ['j_event', 'j_batch', 'settlement'],
		limit: 500,
		scanLimit: SCAN_HEIGHTS,
	};
}

/**
 * Strip the potentially truncated lowest frame when a marks page hits its event limit
 * so reserve moves inside that frame are never resolved against incomplete marks (ui-2-001).
 */
export function safeMarksSlice(page: Pick<RuntimeAdapterActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'nextBeforeHeight'>): {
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

/** If even six full scans cannot reach the oldest move, read around this activity page instead.
 * A gap to the head means that only a terminal result in this separate window can be shown. */
export function historicalBatchCursor(headCursor: number | null, pageTop: number, oldestMove: number | null): number | null {
	if (headCursor === null || oldestMove === null || headCursor - oldestMove < MAX_BACKFILL_PAGES * SCAN_HEIGHTS) return null;
	const target = pageTop + Math.floor(SCAN_HEIGHTS / 2);
	return target < headCursor ? target : null;
}
