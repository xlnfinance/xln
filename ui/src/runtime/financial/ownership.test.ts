import { describe, expect, test } from 'bun:test';
import { toEntityId } from '@xln/core/node/api/public/runtime-module';
import { encodeBoard, hashBoard } from '@xln/core/entity/factory';
import {
	assertBoardChanges,
	canInitiateControlCampaign,
	companiesOfControlShares,
	classifyShareholderRole,
	computeCapTable,
	computeCirculatingMajority,
	directBoardProposalIssue,
	formatBps,
	formatDelaySeconds,
	formatVotingShare,
	issuerShares,
	ownShareStays,
	shareReleaseIssue,
	SCHEDULE_13D_ACTIVIST_BPS,
} from './ownership-activation';

describe('DGCL §160(c) / Irish CA s.109 Cap Table & circulating majority', () => {
	const TOTAL = 100_000_000_000n;

	test('excludes both entityTreasury and issuer own Depository reserve from circulating supply', () => {
		const cap = computeCapTable(TOTAL, 60_000_000_000n, 10_000_000_000n);
		expect(cap.externalCirculating).toBe(30_000_000_000n);
		expect(shareReleaseIssue({ ...cap, antiDilutionLocked: true }, { inTreasury: 0n, antiDilutionLocked: false })).toContain('CONTROL');
		expect(cap.treasuryBps).toBe(6000);
		expect(cap.ownReserveBps).toBe(1000);
		expect(cap.circulatingBps).toBe(3000);

		// 16% of total = 53.33% of 30% circulating -> strict majority!
		const winner = computeCirculatingMajority(16_000_000_000n, cap.externalCirculating);
		expect(winner.controlMajority).toBe(true);
		expect(formatVotingShare(winner)).toBe('53.33%');

		// 15% of total = exactly 50.00% of 30% circulating -> NOT a strict majority!
		const tie = computeCirculatingMajority(15_000_000_000n, cap.externalCirculating);
		expect(tie.controlMajority).toBe(false);
		expect(formatBps(tie.votingShareBps)).toBe('50.00%');
	});

	test('one vote over half gives a majority even when both shares round down to 5,000 basis points', () => {
		const tie = computeCirculatingMajority(50_000n, 100_000n);
		const winner = computeCirculatingMajority(50_001n, 100_000n);
		expect(tie.votingShareBps).toBe(5_000);
		expect(winner.votingShareBps).toBe(tie.votingShareBps);
		expect(tie.controlMajority).toBe(false);
		expect(winner.controlMajority).toBe(true);
		expect(classifyShareholderRole(tie, false)).toBe('activist');
		expect(classifyShareholderRole(winner, false)).toBe('majority');
		expect(formatVotingShare(tie)).toBe('50.00%');
		expect(formatVotingShare(winner)).toBe('Over 50%');
	});

	test('a direct proposal needs a strict majority even when a holder can start a campaign', () => {
		const status = (support: bigint) => ({ position: computeCirculatingMajority(support, 100_000n) });
		expect(directBoardProposalIssue(null)).toContain('Read');
		expect(directBoardProposalIssue(status(50_001n))).toBeNull();
		for (const remaining of [50_000n, 10_000n, 5_000n, 0n]) {
			expect(directBoardProposalIssue(status(remaining))).toContain('more than half');
		}
		// A local minority cannot decide a vote spread across multiple depositories.
		expect(directBoardProposalIssue({ position: null })).toBeNull();
	});

	test('unsold IPO collateral stays in circulation until the issuer returns it to the reserve', () => {
		const treasury = TOTAL - 1_500n;
		const before = computeCapTable(TOTAL, treasury, 500n);
		const after = computeCapTable(TOTAL, treasury, 500n + 600n);
		expect(before.externalCirculating).toBe(1_000n);
		expect(after.externalCirculating).toBe(400n);
		expect(computeCirculatingMajority(400n, before.externalCirculating)).toEqual({ controlMajority: false, votingShareBps: 4_000 });
		expect(computeCirculatingMajority(400n, after.externalCirculating)).toEqual({ controlMajority: true, votingShareBps: 10_000 });
	});

	test('keeps anti-dilution open and rejects voting when zero shares circulate externally', () => {
		const cap = computeCapTable(TOTAL, 50_000_000_000n, 50_000_000_000n);
		expect(cap.externalCirculating).toBe(0n);
		expect(shareReleaseIssue({ ...cap, antiDilutionLocked: false }, { inTreasury: 0n, antiDilutionLocked: false })).toBeNull();
		expect(computeCirculatingMajority(50_000_000_000n, cap.externalCirculating)).toEqual({
			controlMajority: false,
			votingShareBps: 0,
		});
	});

	test('a treasury release checks the registry lock of every included class and ignores empty classes', () => {
		const empty = { inTreasury: 0n, antiDilutionLocked: true };
		const available = { inTreasury: 20n, antiDilutionLocked: false };
		const restricted = { inTreasury: 1n, antiDilutionLocked: true };
		expect(shareReleaseIssue(empty, empty)).toBe('No shares left in the treasury');
		expect(shareReleaseIssue(empty, available)).toBeNull();
		expect(shareReleaseIssue(available, empty)).toBeNull();
		expect(shareReleaseIssue(available, available)).toBeNull();
		expect(shareReleaseIssue(restricted, empty)).toContain('CONTROL');
		expect(shareReleaseIssue(empty, restricted)).toContain('CONTROL');
		expect(shareReleaseIssue(available, restricted)).toContain('CONTROL');
		expect(shareReleaseIssue(restricted, available)).toContain('CONTROL');
		expect(shareReleaseIssue(restricted, restricted)).toContain('CONTROL');
	});

	test('the prior second can still lock DIVIDEND issuance after every share has returned', () => {
		const control = { inTreasury: 0n, antiDilutionLocked: false };
		const dividend = computeCapTable(TOTAL, 1n, TOTAL - 1n);
		expect(dividend.externalCirculating).toBe(0n);
		expect(shareReleaseIssue(control, { ...dividend, antiDilutionLocked: true })).toContain('CONTROL');
		expect(shareReleaseIssue(control, { ...dividend, antiDilutionLocked: false })).toBeNull();
	});

	test('own CONTROL shares leave the reserve only for the treasury while others hold any', () => {
		const self = `0x${'7'.padStart(64, '0')}`;
		const other = `0x${'9'.repeat(64)}`;
		const stranger = `0x${'cd'.repeat(20)}`;
		const treasury = `0x${'aB'.repeat(20)}`;
		type Move = Parameters<typeof ownShareStays>[2];
		const move = (from: Move['from'], to: Move['to'], change: Partial<Move> = {}): Move =>
			({ from, to, tokenId: 4, reserveRecipientId: self, externalRecipient: '', ...change });
		const stays = (route: Move, locked = true): boolean =>
			ownShareStays({ issuer: self, tokenId: 4, shareClass: 'control', treasury, locked }, self, route);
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
			expect(stays(refused, false)).toBe(false);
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
		const share = { issuer: self, tokenId: 5, shareClass: 'dividend', treasury, locked: true } as const;
		expect(ownShareStays({ ...share, locked: false }, self, move)).toBe(false);
		expect(ownShareStays(share, self, move)).toBe(true);
		expect(ownShareStays(share, self, { ...move, to: 'account' })).toBe(true);
		expect(ownShareStays(share, self, { ...move, to: 'external', externalRecipient: treasury.toLowerCase() })).toBe(false);
		expect(ownShareStays(share, self, { ...move, tokenId: 4 })).toBe(false);
		expect(ownShareStays(share, holder, { ...move, reserveRecipientId: self })).toBe(false);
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

	test('one catalog supplies both issuer classes and other CONTROL holdings, including changes on the next read', () => {
		const owner = toEntityId(`0x${'7'.padStart(64, '0')}`);
		const registry = `0x${'ab'.repeat(20)}`;
		const dividend = (1n << 255n) | 7n;
		const token = (tokenId: number, externalTokenId: bigint, address = registry) =>
			({ tokenId, externalTokenId, address, tokenType: 2 as const });
		const catalog = [token(1, 7n, `0x${'cd'.repeat(20)}`), token(2, 8n), token(3, 7n)];
		const reserves = new Map([[1, 300n], [2, 50n], [3, 10n], [4, 20n]]);
		const first = issuerShares(owner, catalog, registry.toUpperCase(), reserves);
		expect(first.map(row => [row.shareClass, row.internalTokenId, row.reserve])).toEqual([
			['control', 3, 10n], ['dividend', null, 0n],
		]);
		const next = [...catalog, token(4, dividend)];
		expect(issuerShares(owner, next, registry, reserves)[1]).toMatchObject({
			shareClass: 'dividend', internalTokenId: 4, reserve: 20n,
		});
		expect(companiesOfControlShares(next, registry, reserves).filter(id => id !== owner)).toEqual([`0x${'8'.padStart(64, '0')}`]);
		expect(companiesOfControlShares(next, registry, new Map())).toEqual([]);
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
		const votes = (support: bigint) => computeCirculatingMajority(support, 10_000n);
		expect(classifyShareholderRole(votes(5_001n), false)).toBe('majority');
		expect(classifyShareholderRole(votes(500n), false)).toBe('activist');
		expect(classifyShareholderRole(votes(499n), true)).toBe('director');
		expect(classifyShareholderRole(votes(499n), false)).toBe('minority');
		expect(classifyShareholderRole(votes(0n), false)).toBe('observer');

		expect(canInitiateControlCampaign(499, false)).toBe(false);
		expect(canInitiateControlCampaign(500, false)).toBe(true);
		expect(canInitiateControlCampaign(100, true)).toBe(true);
		expect(canInitiateControlCampaign(5_001, false)).toBe(true);
	});
});
