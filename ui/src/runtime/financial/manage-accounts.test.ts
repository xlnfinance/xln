import { describe, expect, test } from 'bun:test';
import { rebalanceFeeFor } from '@xln/core/account/tx/handlers/rebalance/request-collateral';
import { DEFAULT_DESIGN, DESIGN_KEY, readDesign } from '../design';
import type { AccountView } from '../views';
import { buildRequestCollateralTx, collateralFee, counterpartyFeePolicy } from './manage';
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

describe('collateralFee, buildRequestCollateralTx, and readDesign validation', () => {
	test('collateralFee delegates identically to core rebalanceFeeFor across edge amounts', () => {
		const policy = { policyVersion: 2, baseFee: 100n, gasFee: 50n, liquidityFeeBps: 15n };
		for (const amount of [0n, 1n, 9_999n, 10_000n, 10_001n, 5_000_000_000n]) {
			expect(collateralFee(policy, amount)).toBe(rebalanceFeeFor(policy, amount));
		}
	});

	test('buildRequestCollateralTx enforces non-negative policy and fee < amount', () => {
		const validPolicy = { policyVersion: 3, baseFee: 100n, gasFee: 50n, liquidityFeeBps: 10n };
		const cp = `0x${'ab'.repeat(32)}`;
		const built = buildRequestCollateralTx(cp, 1, 10_000n, validPolicy);
		expect(built).toEqual({
			type: 'requestCollateral',
			data: {
				counterpartyEntityId: cp,
				tokenId: 1,
				amount: 10_000n,
				feeTokenId: 1,
				feeAmount: 160n,
				policyVersion: 3,
			},
		});

		expect(() => buildRequestCollateralTx(cp, 1, 150n, validPolicy)).toThrow(
			'The fee must be lower than the amount requested',
		);
		expect(buildRequestCollateralTx(cp, 1, 151n, validPolicy)).toEqual({
			type: 'requestCollateral',
			data: {
				counterpartyEntityId: cp,
				tokenId: 1,
				amount: 151n,
				feeTokenId: 1,
				feeAmount: 150n,
				policyVersion: 3,
			},
		});
		expect(() => buildRequestCollateralTx(cp, 1, 10_000n, { ...validPolicy, baseFee: -1n })).toThrow(
			'The counterparty fee policy contains negative values',
		);
		expect(() => buildRequestCollateralTx(cp, 1, 10_000n, { ...validPolicy, gasFee: -1n })).toThrow(
			'The counterparty fee policy contains negative values',
		);
		expect(() => buildRequestCollateralTx(cp, 1, 10_000n, { ...validPolicy, liquidityFeeBps: -1n })).toThrow(
			'The counterparty fee policy contains negative values',
		);
	});

	test('counterpartyFeePolicy honors effectiveRebalanceTerms during notice window and manual requests allow >= 50 bps quotes', () => {
		const cp = `0x${'ab'.repeat(32)}`;
		const previous = {
			policyVersion: 2,
			baseFee: 100n,
			gasFee: 50n,
			liquidityFeeBps: 200n, // 2% > 0.50% auto-rebalance cap
			updatedAt: 1_000,
			noticePeriodSeconds: 86_400,
		};
		const doc = {
			currentFrame: { timestamp: 2_000 },
			state: {
				rebalanceFeePolicies: new Map([[
					1,
					{
						right: {
							policyVersion: 3,
							baseFee: 500n,
							gasFee: 100n,
							liquidityFeeBps: 300n,
							updatedAt: 1_500,
							noticePeriodSeconds: 86_400,
							effectiveAt: 100_000,
							previous,
						},
					},
				]]),
			},
		};
		const active = counterpartyFeePolicy(doc, true, 1);
		expect(active).toEqual({ policyVersion: 2, baseFee: 100n, gasFee: 50n, liquidityFeeBps: 200n });
		if (!active) throw new Error('expected active policy');
		expect(buildRequestCollateralTx(cp, 1, 100_000n, active)).toEqual({
			type: 'requestCollateral',
			data: {
				counterpartyEntityId: cp,
				tokenId: 1,
				amount: 100_000n,
				feeTokenId: 1,
				feeAmount: 2_150n,
				policyVersion: 2,
			},
		});
		const afterEffective = counterpartyFeePolicy({ ...doc, currentFrame: { timestamp: 100_000 } }, true, 1);
		expect(afterEffective?.policyVersion).toBe(3);
	});

	test('readDesign rejects corrupt/non-object JSON and invalid enums, while preserving valid custom values', () => {
		const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
		let stored: string | null = null;
		(globalThis as { localStorage: Pick<Storage, 'getItem'> }).localStorage = {
			getItem: key => (key === DESIGN_KEY ? stored : null),
		};
		try {
			expect(readDesign()).toEqual(DEFAULT_DESIGN);
			for (const bad of ['{not-json', 'null', '123', '["obsidian"]', '"terminal"']) {
				stored = bad;
				expect(readDesign()).toEqual(DEFAULT_DESIGN);
			}
			stored = JSON.stringify({
				material: 'gold',
				accent: 'rainbow',
				accentHex: 'not-a-hex',
				numbers: 'comic',
				risk: 'green',
			});
			expect(readDesign()).toEqual(DEFAULT_DESIGN);

			stored = JSON.stringify({
				material: 'terminal',
				accent: 'custom',
				accentHex: '#ABCDEF',
				numbers: 'tight',
				risk: 'navy',
			});
			expect(readDesign()).toEqual({
				material: 'terminal',
				accent: 'custom',
				accentHex: '#abcdef',
				numbers: 'tight',
				risk: 'navy',
			});
		} finally {
			if (prevStorage === undefined) {
				delete (globalThis as { localStorage?: Storage }).localStorage;
			} else {
				(globalThis as { localStorage: Storage }).localStorage = prevStorage;
			}
		}
	});
});
