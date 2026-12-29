import type { RuntimeActivityEvent, RuntimeAdapterReadQuery } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { mergeBatchMarks, type BatchMarks } from './movement-batch';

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
const MARKS_LIMIT = 500;

/** Build the live head-anchored unfiltered batch/settlement marks query (no beforeHeight or time cut, ui-2-001). */
export function buildMarksQuery(entityId: string | null): RuntimeAdapterReadQuery {
	return {
		...(entityId ? { entityId } : {}),
		types: ['j_event', 'j_batch', 'settlement'],
		limit: MARKS_LIMIT,
		scanLimit: SCAN_HEIGHTS,
	};
}

/**
 * Strip the potentially truncated lowest frame when a marks page hits its event limit
 * so reserve moves inside that frame are never resolved against incomplete marks (ui-2-001).
 */
export function safeMarksSlice(page: Pick<RuntimeAdapterActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'nextBeforeHeight'> & { scannedFrames?: number }): {
	valid: boolean;
	events: RuntimeActivityEvent[];
	fromHeight: number;
	toHeight: number;
	nextBeforeHeight: number | null;
} {
	const complete = batchCoverage({ ...page, latestHeight: page.toHeight }, page.toHeight);
	if ((page.scannedFrames !== undefined && page.scannedFrames <= 0) || complete.fromHeight > page.toHeight) {
		return { valid: false, events: [], fromHeight: Number.POSITIVE_INFINITY, toHeight: page.toHeight, nextBeforeHeight: null };
	}
	return {
		valid: true,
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

export type BatchWindow = {
	scope: string;
	marks: BatchMarks;
	fromHeight: number;
	toHeight: number;
	nextBeforeHeight: number | null;
	attemptedFor: number | null;
	error: string | null;
};

/** Retain the part that slid out of the live page. Never bridge a gap, rollback, refresh or a change of wallet. */
export function advanceBatchWindow(previous: BatchWindow | null, head: BatchWindow): BatchWindow {
	if (!previous || previous.scope !== head.scope || previous.toHeight < head.fromHeight - 1 ||
		previous.toHeight > head.toHeight || previous.fromHeight > head.fromHeight) return head;
	if (previous.toHeight === head.toHeight) return previous;

	const older = previous.marks.filter(mark => mark.height < head.fromHeight);
	// Bound retention to the read budget, dropping a split frame in full.
	const cut = older.at(-(MAX_BACKFILL_PAGES * MARKS_LIMIT + 1))?.height ?? 0;
	const fromHeight = Math.max(previous.fromHeight, head.fromHeight - MAX_BACKFILL_PAGES * SCAN_HEIGHTS, cut + 1);
	return {
		...previous,
		fromHeight,
		toHeight: head.toHeight,
		nextBeforeHeight: fromHeight > previous.fromHeight ? fromHeight - 1 : previous.nextBeforeHeight,
		marks: mergeBatchMarks(head.marks, older.filter(mark => mark.height >= fromHeight)),
	};
}
