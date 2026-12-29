import { describe, expect, test } from 'bun:test';
import { encodeBoard, hashBoard } from '@xln/core/entity/factory';
import {
	assertBoardChanges,
	canInitiateControlCampaign,
	companiesOfControlShares,
	classifyShareholderRole,
	computeCapTable,
	computeCirculatingMajority,
	formatBps,
	formatDelaySeconds,
	ownControlStays,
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

	test('own CONTROL shares leave the reserve only for the treasury while others hold any', () => {
		const self = `0x${'7'.padStart(64, '0')}`;
		const other = `0x${'9'.repeat(64)}`;
		const stranger = `0x${'cd'.repeat(20)}`;
		const treasury = `0x${'aB'.repeat(20)}`;
		type Move = Parameters<typeof ownControlStays>[2];
		const move = (from: Move['from'], to: Move['to'], change: Partial<Move> = {}): Move =>
			({ from, to, tokenId: 4, reserveRecipientId: self, externalRecipient: '', ...change });
		const stays = (route: Move, outside = 1n): boolean =>
			ownControlStays({ controlTokenId: 4, treasury, controlCapTable: computeCapTable(TOTAL, 0n, TOTAL - outside) }, self, route);
		for (const refused of [
			move('reserve', 'account'),
			move('account', 'account'),
			move('external', 'account'),
			move('reserve', 'reserve', { reserveRecipientId: other }),
			move('account', 'reserve', { reserveRecipientId: other }),
			move('reserve', 'external'),
			move('reserve', 'external', { externalRecipient: stranger }),
			move('account', 'external', { externalRecipient: stranger }),
		]) {
			expect(stays(refused)).toBe(true);
			// Nobody else holds a share yet, or it is another token: the network takes both.
			expect(stays(refused, 0n)).toBe(false);
			expect(stays({ ...refused, tokenId: 5 })).toBe(false);
		}
		for (const taken of [
			move('account', 'reserve'),
			move('external', 'reserve', { reserveRecipientId: other }),
			move('external', 'external', { externalRecipient: stranger }),
			move('reserve', 'external', { externalRecipient: treasury.toLowerCase() }),
			move('account', 'external', { externalRecipient: treasury }),
		]) expect(stays(taken)).toBe(false);
	});

	test('the first DIVIDEND transfer is allowed, then only that class of the issuer is restricted', () => {
		const self = `0x${'7'.padStart(64, '0')}`;
		const holder = `0x${'8'.padStart(64, '0')}`;
		const treasury = `0x${'aB'.repeat(20)}`;
		const move = { from: 'reserve', to: 'reserve', tokenId: 5, reserveRecipientId: holder, externalRecipient: '' } as const;
		const company = {
			treasury, controlTokenId: 4, dividendTokenId: 5,
			controlCapTable: computeCapTable(TOTAL, 0n, TOTAL),
			dividendCapTable: computeCapTable(TOTAL, 0n, TOTAL),
		};
		expect(ownControlStays(company, self, move)).toBe(false);
		company.dividendCapTable = computeCapTable(TOTAL, 0n, TOTAL - 500_000n);
		expect(ownControlStays(company, self, move)).toBe(true);
		expect(ownControlStays(company, self, { ...move, to: 'account' })).toBe(true);
		expect(ownControlStays(company, self, { ...move, to: 'external', externalRecipient: treasury.toLowerCase() })).toBe(false);
		expect(ownControlStays(company, self, { ...move, tokenId: 4 })).toBe(false);
		expect(ownControlStays(company, self, { ...move, tokenId: 6 })).toBe(false);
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

	test('a holder of CONTROL shares finds the organization without a seat on its board', () => {
		const registry = '0xAb00000000000000000000000000000000000000';
		const share = (tokenId: number, externalTokenId: bigint, address = registry, tokenType: 0 | 2 = 2) => ({ tokenId, externalTokenId, address, tokenType });
		const tokens = [
			share(1, 0n, '0xcc00000000000000000000000000000000000000', 0), share(5, 7n), share(6, 7n | (1n << 255n)), share(7, 8n),
			share(8, 9n, '0xdd00000000000000000000000000000000000000'),
		];
		const reserves = new Map([[1, 100n], [5, 1n], [6, 50n], [7, 0n], [8, 3n]]);
		expect(companiesOfControlShares(tokens, registry.toLowerCase(), reserves)).toEqual([`0x${'7'.padStart(64, '0')}`]);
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
