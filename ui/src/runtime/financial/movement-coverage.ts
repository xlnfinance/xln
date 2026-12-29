import type { RuntimeActivityEvent, RuntimeAdapterReadQuery } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { mergeBatchMarks, needsEarlierBatchMark, type BatchMarks } from './movement-batch';

type Page = Pick<RuntimeAdapterActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'latestHeight'>;
export type ActivityPage = RuntimeAdapterActivityPage & { availability: 'complete' | 'partial'; unavailableThroughHeight: number };
type MarksPage = Pick<ActivityPage, 'events' | 'limit' | 'fromHeight' | 'toHeight' | 'nextBeforeHeight'>
	& Partial<Pick<ActivityPage, 'scannedFrames' | 'availability' | 'unavailableThroughHeight'>>;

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
export function safeMarksSlice(page: MarksPage): {
	valid: boolean;
	events: RuntimeActivityEvent[];
	fromHeight: number;
	toHeight: number;
	nextBeforeHeight: number | null;
} {
	const complete = batchCoverage({ ...page, latestHeight: page.toHeight }, page.toHeight);
	const unavailable = page.unavailableThroughHeight ?? 0;
	const fromHeight = Math.max(complete.fromHeight, unavailable + 1);
	const next = complete.events === page.events ? page.nextBeforeHeight : page.events.at(-1)?.height ?? null;
	// Height one substitutes for an earlier mark only when the entire prefix is on this device.
	const uncertainStart = fromHeight === 1 && (page.availability !== 'complete' || page.unavailableThroughHeight !== 0 || next !== null);
	if (uncertainStart || (page.scannedFrames !== undefined && page.scannedFrames <= 0) || fromHeight > page.toHeight) {
		return { valid: false, events: [], fromHeight: Number.POSITIVE_INFINITY, toHeight: page.toHeight, nextBeforeHeight: null };
	}
	return {
		valid: true,
		events: complete.events.filter(event => event.height >= fromHeight && event.height <= page.toHeight),
		fromHeight,
		toHeight: page.toHeight,
		nextBeforeHeight: next !== null && next > unavailable ? next : null,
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

/** A newer move cannot need more of the same history than the oldest one we already tried. */
export function earlierBatchCursor(window: BatchWindow | null, move: number | null): number | null {
	if (!window || move === null || move > window.toHeight || window.nextBeforeHeight !== window.fromHeight - 1) return null;
	if (window.attemptedFor !== null && move >= window.attemptedFor) return null;
	return needsEarlierBatchMark(window.marks, window.fromHeight, move) ? window.nextBeforeHeight : null;
}

/** Stop at the first missing frame. A cancelled read returns null and commits no evidence. */
export async function readEarlierBatchWindow(
	scope: string, top: number, move: number,
	read: (cursor: number) => Promise<MarksPage | null>,
	marksOf: (events: RuntimeActivityEvent[]) => BatchMarks,
): Promise<BatchWindow | null> {
	const result: BatchWindow = {
		scope, fromHeight: top + 1, toHeight: top, nextBeforeHeight: top, attemptedFor: move, marks: [], error: null,
	};
	try {
		for (let i = 0; i < MAX_BACKFILL_PAGES; i++) {
			const cursor: number | null = result.nextBeforeHeight;
			if (cursor === null || cursor !== result.fromHeight - 1) break;
			const page = await read(cursor);
			if (!page) return null;
			const slice = safeMarksSlice(page);
			if (!slice.valid || slice.toHeight !== cursor) break;
			result.marks = mergeBatchMarks(result.marks, marksOf(slice.events));
			result.fromHeight = slice.fromHeight;
			result.nextBeforeHeight = slice.nextBeforeHeight;
			if (!needsEarlierBatchMark(result.marks, result.fromHeight, move)) break;
		}
	} catch (cause) {
		result.error = cause instanceof Error ? cause.message : String(cause);
	}
	return result;
}

/** Merge into the current head, including any frames that slid out while the read was pending. */
export function attachBatchWindow(current: BatchWindow | null, older: BatchWindow): BatchWindow | null {
	if (!current || !attachedBatchHistory(older, current.scope, current)) return current;
	return { ...older, toHeight: current.toHeight, marks: mergeBatchMarks(current.marks, older.marks) };
}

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
