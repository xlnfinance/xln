import { describe, expect, test } from 'bun:test';
import type { AccountView } from '../views';
import {
	accountStatusCounts,
	filterAccountViews,
	isFullEntityIdQuery,
	mergeAccountViews,
} from './manage-accounts';

const makeAccount = (index: number, overrides: Partial<AccountView> = {}): AccountView => ({
	counterpartyId: `0x${index.toString(16).padStart(64, '0')}`,
	isLeft: true,
	label: index === 0 ? 'Hub-1' : `User-${String(index).padStart(4, '0')}`,
	isHub: index === 0,
	tokens: [],
	disputed: false,
	dispute: 'none',
	settlement: 'none',
	frameHeight: index + 1,
	doc: {} as AccountView['doc'],
	...overrides,
});

describe('Hub admin manage accounts directory helpers', () => {
	test('deduplicates base + paginated + O(1) lookup and keeps base version newest', () => {
		const stale = makeAccount(1, { frameHeight: 4 });
		const fresh = makeAccount(1, { frameHeight: 12 });
		const pageTwo = makeAccount(2);
		const lookup = makeAccount(999, { settlement: 'awaiting_you' });
		const hub = makeAccount(0);

		const merged = mergeAccountViews([fresh], [stale, pageTwo], lookup);
		expect(merged).toHaveLength(3);
		expect(merged[0]?.counterpartyId).toBe(fresh.counterpartyId);
		expect(merged.find(item => item.counterpartyId === fresh.counterpartyId)?.frameHeight).toBe(12);

		const withHub = mergeAccountViews([fresh, hub], [stale, pageTwo], lookup);
		expect(withHub[0]?.counterpartyId).toBe(hub.counterpartyId);
	});

	test('filters 1,500 accounts by status chip, label, and 32-byte entity ID quickly', () => {
		const all = Array.from({ length: 1_500 }, (_, i) =>
			makeAccount(i, {
				settlement: i % 100 === 0 ? 'awaiting_you' : i % 250 === 0 ? 'submitted' : 'none',
				dispute: i === 777 ? 'active' : 'none',
				disputed: i === 777,
			}),
		);
		const target = all[1_342];
		if (!target) throw new Error('TEST_TARGET_MISSING');
		expect(isFullEntityIdQuery(target.counterpartyId)).toBe(true);
		expect(isFullEntityIdQuery('0x1234')).toBe(false);

		const counts = accountStatusCounts(all);
		expect(counts.all).toBe(1_500);
		expect(counts.hubs).toBe(1);
		expect(counts.disputed).toBe(1);
		expect(counts.attention).toBeGreaterThanOrEqual(15);

		const t0 = performance.now();
		const disputed = filterAccountViews(all, 'disputed', '');
		const exact = filterAccountViews(all, 'all', target.counterpartyId.toUpperCase());
		const elapsedMs = performance.now() - t0;

		expect(disputed.map(a => a.counterpartyId)).toEqual([all[777]?.counterpartyId ?? '']);
		expect(exact.map(a => a.counterpartyId)).toEqual([target.counterpartyId]);
		expect(elapsedMs).toBeLessThan(100);
	});
});
