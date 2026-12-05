import { describe, expect, test } from 'bun:test';
import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import { MAX_BOARD_DIRECTORS, parseBoardDraft, projectBoardroomProposals } from './boardroom-view';

const ALICE = '0x1111111111111111111111111111111111111111';
const BOB = '0x2222222222222222222222222222222222222222';
const CAROL = '0x3333333333333333333333333333333333333333';

describe('TradFi Boardroom projections & 1-15 director slate builder', () => {
	test('projects weighted yes/no/abstain tallies and sorts newest first', () => {
		const config: ConsensusConfig = {
			mode: 'proposer-based',
			threshold: 60n,
			validators: [ALICE, BOB, CAROL],
			shares: { [ALICE]: 50n, [BOB]: 30n, [CAROL]: 20n },
		};
		const proposals = new Map<string, Proposal>([
			[
				'p-older',
				{
					id: 'p-older',
					proposer: ALICE,
					boardHash: `0x${'aa'.repeat(32)}`,
					boardEpoch: 0,
					action: { type: 'collective_message', data: { message: 'Approve Q4 treasury dividend' } },
					actionHash: `0x${'bb'.repeat(32)}`,
					votes: new Map<string, Proposal['votes'] extends Map<string, infer V> ? V : never>([
						[ALICE, 'yes'],
						[BOB, { choice: 'abstain', comment: 'Recused due to conflict' }],
					]),
					created: 100,
				},
			],
			[
				'p-newer',
				{
					id: 'p-newer',
					proposer: BOB,
					boardHash: `0x${'aa'.repeat(32)}`,
					boardEpoch: 0,
					action: { type: 'collective_message', data: { message: 'Appoint CFO' } },
					actionHash: `0x${'cc'.repeat(32)}`,
					votes: new Map([[CAROL, 'no']]),
					created: 200,
				},
			],
		]);

		const projected = projectBoardroomProposals(proposals, config, BOB);
		expect(projected.map(item => item.id)).toEqual(['p-newer', 'p-older']);
		expect(projected[0]?.noWeight).toBe(20n);
		expect(projected[0]?.myVote).toBeNull();
		expect(projected[1]?.yesWeight).toBe(50n);
		expect(projected[1]?.abstainWeight).toBe(30n);
		expect(projected[1]?.myVote).toBe('abstain');
		expect(projected[1]?.votes[1]?.comment).toBe('Recused due to conflict');
	});

	test('validates 1..15 unique directors and quorum threshold bounds', () => {
		const valid = parseBoardDraft(
			'proposer-based',
			[
				{ address: ALICE.toUpperCase(), weight: '60' },
				{ address: BOB, weight: '40' },
			],
			'61',
		);
		expect(valid.validators).toEqual([ALICE, BOB]);
		expect(valid.threshold).toBe(61n);

		expect(() => parseBoardDraft('proposer-based', [], '1')).toThrow();
		const tooMany = Array.from({ length: MAX_BOARD_DIRECTORS + 1 }, (_, index) => ({
			address: `0x${(index + 1).toString(16).padStart(40, '0')}`,
			weight: '1',
		}));
		expect(() => parseBoardDraft('proposer-based', tooMany, '1')).toThrow();
		expect(() =>
			parseBoardDraft(
				'proposer-based',
				[
					{ address: ALICE, weight: '10' },
					{ address: ALICE, weight: '10' },
				],
				'10',
			),
		).toThrow();
		expect(() => parseBoardDraft('proposer-based', [{ address: ALICE, weight: '10' }], '11')).toThrow();
	});
});
