import { describe, expect, test } from 'bun:test';
import { encodeBoard, hashBoard } from '@xln/core/entity/factory';
import {
	assertBoardChanges,
	canInitiateControlCampaign,
	classifyShareholderRole,
	computeCapTable,
	computeCirculatingMajority,
	formatBps,
	formatDelaySeconds,
	SCHEDULE_13D_ACTIVIST_BPS,
} from './ownership-activation';

describe('DGCL §160(c) / Irish CA s.109 Cap Table & circulating majority', () => {
	const TOTAL = 100_000_000_000n;

	test('excludes both entityTreasury and issuer own Depository reserve from circulating supply', () => {
		const cap = computeCapTable(TOTAL, 60_000_000_000n, 10_000_000_000n);
		expect(cap.externalCirculating).toBe(30_000_000_000n);
		expect(cap.antiDilutionLocked).toBe(true);
		expect(cap.treasuryBps).toBe(6000);
		expect(cap.ownReserveBps).toBe(1000);
		expect(cap.circulatingBps).toBe(3000);

		// 16% of total = 53.33% of 30% circulating -> strict majority!
		const winner = computeCirculatingMajority(16_000_000_000n, cap.externalCirculating);
		expect(winner.hasMajority).toBe(true);
		expect(formatBps(winner.votingShareBps)).toBe('53.33%');

		// 15% of total = exactly 50.00% of 30% circulating -> NOT a strict majority!
		const tie = computeCirculatingMajority(15_000_000_000n, cap.externalCirculating);
		expect(tie.hasMajority).toBe(false);
		expect(formatBps(tie.votingShareBps)).toBe('50.00%');
	});

	test('keeps anti-dilution open and rejects voting when zero shares circulate externally', () => {
		const cap = computeCapTable(TOTAL, 50_000_000_000n, 50_000_000_000n);
		expect(cap.externalCirculating).toBe(0n);
		expect(cap.antiDilutionLocked).toBe(false);
		expect(computeCirculatingMajority(50_000_000_000n, cap.externalCirculating)).toEqual({
			hasMajority: false,
			votingShareBps: 0,
		});
	});

	test('the board that already stands is refused before it is sent', () => {
		const alice = `0x${'11'.repeat(20)}`;
		const bob = `0x${'22'.repeat(20)}`;
		const board = { threshold: 1n, validators: [alice, bob], shares: { [alice]: 1n, [bob]: 1n } };
		const current = hashBoard(encodeBoard({ mode: 'proposer-based', ...board }));
		expect(() => assertBoardChanges(board, current)).toThrow('already has exactly this board');
		for (const other of [
			{ ...board, threshold: 2n },
			{ ...board, validators: [bob, alice] },
			{ ...board, shares: { [alice]: 2n, [bob]: 1n } },
		]) expect(() => assertBoardChanges(other, current)).not.toThrow();
	});

	test('formats Foundation constitutional delays deterministically', () => {
		expect(formatDelaySeconds(0n)).toBe('0s · Sovereign (disabled)');
		expect(formatDelaySeconds(86_400n)).toBe('1d');
		expect(formatDelaySeconds(864_000n)).toBe('10d');
		expect(formatDelaySeconds(90_000n)).toBe('1d 1h');
	});

	test('enforces Schedule 13D 5.00% threshold for §228 campaign initiation', () => {
		expect(SCHEDULE_13D_ACTIVIST_BPS).toBe(500);
		expect(classifyShareholderRole(5_001, false)).toBe('majority');
		expect(classifyShareholderRole(500, false)).toBe('activist');
		expect(classifyShareholderRole(499, true)).toBe('director');
		expect(classifyShareholderRole(499, false)).toBe('minority');
		expect(classifyShareholderRole(0, false)).toBe('observer');

		expect(canInitiateControlCampaign(499, false)).toBe(false);
		expect(canInitiateControlCampaign(500, false)).toBe(true);
		expect(canInitiateControlCampaign(100, true)).toBe(true);
		expect(canInitiateControlCampaign(5_001, false)).toBe(true);
	});
});
