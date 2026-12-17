import { describe, expect, test } from 'bun:test';
import { clearSignerKeys, getCachedSignerPrivateKey, prewarmNumericSigners, signAccountFrame } from '@xln/core/account/crypto';
import { generateLazyEntityId } from '@xln/core/entity/factory';
import { buildQuorumHanko, verifyHankoForHash } from '@xln/core/hanko/signing';
import { createEmptyEnv } from '@xln/core/runtime';
import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import { assertFormationNetwork, MAX_BOARD_DIRECTORS, parseBoardDraft, parseFormationBoard, projectBoardroomProposals } from './boardroom-view';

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

describe('Registered entity creation', () => {
	const alice = { address: ALICE, weight: '1' };
	const bob = { address: BOB, weight: '1' };

	test('multi-signer registration requires a known valueless network, regardless of threshold', () => {
		expect(() => assertFormationNetwork(1, 1)).not.toThrow();
		expect(() => assertFormationNetwork(31_337, 2)).not.toThrow();
		expect(() => assertFormationNetwork(11_155_111, 3)).not.toThrow();
		expect(() => assertFormationNetwork(1, 2)).toThrow(/test networks/);
		expect(() => assertFormationNetwork(undefined, 2)).toThrow(/test networks/);
	});

	test('one director and two equal directors preserve exactly the selected quorum', () => {
		expect(parseFormationBoard(ALICE, [alice], '1')).toEqual({
			members: [{ name: ALICE, weight: 1 }],
			threshold: 1,
		});
		expect(parseFormationBoard(BOB, [bob, alice], '2')).toEqual({
			members: [{ name: BOB, weight: 1 }, { name: ALICE, weight: 1 }],
			threshold: 2,
		});
	});

	test('two independent runtimes must both sign for the board hash submitted by the wallet', async () => {
		const digest = '0x' + 'ab'.repeat(32);
		function device(seed: string) {
			const env = createEmptyEnv(seed);
			const [signerId] = prewarmNumericSigners(seed, ['1']);
			if (!signerId) throw new Error('Missing device signer');
			return { env, vote: { signerId, signature: signAccountFrame(env, signerId, digest) } };
		}
		const mac = device('formation-mac');
		const phone = device('formation-phone');
		try {
			const seats = [mac, phone].map(({ vote }) => ({ address: vote.signerId, weight: '1' }));
			const board = parseFormationBoard(mac.vote.signerId, seats, '2');
			const id = generateLazyEntityId(board.members, BigInt(board.threshold));
			const config = parseBoardDraft('proposer-based', seats, '2');
			expect(getCachedSignerPrivateKey(mac.env, phone.vote.signerId)).toBeNull();
			expect(getCachedSignerPrivateKey(phone.env, mac.vote.signerId)).toBeNull();
			for (const { vote } of [mac, phone]) {
				await expect(buildQuorumHanko(mac.env, id, digest, [vote], config)).rejects.toThrow('INSUFFICIENT_QUORUM');
			}
			const proof = await buildQuorumHanko(mac.env, id, digest, [phone.vote, mac.vote], config);
			expect((await verifyHankoForHash(proof, digest, id, phone.env)).valid).toBe(true);
		} finally {
			clearSignerKeys(mac.env);
			clearSignerKeys(phone.env);
		}
	});

	test('the local signer must be first and each additional seat needs a different address', () => {
		expect(() => parseFormationBoard(ALICE, [bob], '1')).toThrow(/first/i);
		expect(() => parseFormationBoard(ALICE, [bob, alice], '2')).toThrow(/first/i);
		expect(() => parseFormationBoard(ALICE, [alice, { ...alice, address: ALICE.toUpperCase() }], '2')).toThrow(/duplicate/i);
	});

	test('creation and board amendments reject zero addresses and invalid checksums', () => {
		for (const address of ['0x' + '0'.repeat(40), '0x52908400098527886E0F7030069857D2E4169Ee7']) {
			const seats = [alice, { ...bob, address }];
			expect(() => parseFormationBoard(ALICE, seats, '2')).toThrow(/address/i);
			expect(() => parseBoardDraft('proposer-based', seats, '2')).toThrow(/address/i);
		}
	});

	test('the registry encodes decimal weights and thresholds as uint16, even with a larger total', () => {
		const seats = [{ ...alice, weight: '65535' }, bob];
		expect(parseFormationBoard(ALICE, seats, '65535').threshold).toBe(65535);
		for (const input of ['0', '-1', '0x1', '1.5', '1e1', '65536']) {
			expect(() => parseFormationBoard(ALICE, [{ ...alice, weight: input }, bob], '1')).toThrow(/weight/i);
			expect(() => parseFormationBoard(ALICE, seats, input)).toThrow(/threshold/i);
		}
	});
});
