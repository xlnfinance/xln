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
