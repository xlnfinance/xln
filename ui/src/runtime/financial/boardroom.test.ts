import { describe, expect, test } from 'bun:test';
import { clearSignerKeys, getCachedSignerPrivateKey, prewarmNumericSigners, signAccountFrame } from '@xln/core/account/crypto';
import { generateLazyEntityId } from '@xln/core/entity/factory';
import { buildQuorumHanko, verifyHankoForHash } from '@xln/core/hanko/signing';
import { createEmptyEnv } from '@xln/core/runtime';
import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import { LIMITS } from '@xln/core/config/constants';
import type { EntityTx } from '@xln/core/types/entity-tx';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { describeDraft, draftWords } from './board-draft-text';
import {
	assertFormationNetwork, boardNotices, MAX_BOARD_DIRECTORS, membersWithFullState, parseBoardDraft, parseFormationBoard, projectBoardroomProposals, withObserver,
} from './boardroom-view';

const ALICE = '0x1111111111111111111111111111111111111111';
const BOB = '0x2222222222222222222222222222222222222222';
const CAROL = '0x3333333333333333333333333333333333333333';
const [COMPANY, HUB, SHOP] = ['11', '22', '33'].map(byte => `0x${byte.repeat(32)}`) as [string, string, string];
const words = draftWords(
	{ entityId: COMPANY, jurisdiction: 'Testnet', stack: 'stack:1', names: new Map([[HUB, 'H1']]), accounts: [] },
	[
		{ tokenId: 1 as never, symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
		{ tokenId: 2 as never, symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) },
	],
	'',
);

describe('TradFi Boardroom projections & 1-15 director slate builder', () => {
	test('the author reads that a request waits, and another director that a vote is wanted', () => {
		const config: ConsensusConfig = {
			mode: 'proposer-based', threshold: 2n, validators: [ALICE, BOB], shares: { [ALICE]: 1n, [BOB]: 1n },
		};
		const draft: Proposal = {
			id: 'p', proposer: ALICE, boardHash: `0x${'aa'.repeat(32)}`, boardEpoch: 0,
			action: { type: 'collective_message', data: { message: 'Appoint CFO' } },
			actionHash: `0x${'bb'.repeat(32)}`, votes: new Map([[ALICE, 'yes']]), created: 1,
		};
		const read = (signerId: string, proposals: Proposal[], votesWanted?: number, board = config): string[] => boardNotices(
			{ entityId: HUB, signerId, names: new Map([[COMPANY, 'Acme']]), summaries: [{ entityId: COMPANY, ...(votesWanted ? { votesWanted } : {}) }] },
			{ config: board, proposals: new Map(proposals.map(proposal => [proposal.id, proposal])) },
		).map(({ text }) => text);
		const alone = 'Your signature alone is not enough here: what you send is done after other directors have said yes.';
		expect(read(ALICE, [])).toEqual([alone]);
		expect(read(ALICE, [draft])).toEqual(['Your request waits for the yes of other directors. Nothing has been done yet.']);
		expect(read(ALICE, [{ ...draft, refused: 'SETTLEMENT_ACCOUNT_MISSING' }])).toEqual(['Your request was approved, but it could not run. Nothing was done.']);
		expect(read(BOB, [draft], 1)).toEqual(['Acme: one request waits for your vote.', alone]);
		// The same words reach a director who looks at another wallet, where one signature is enough.
		const own = { ...config, threshold: 1n, validators: [BOB], shares: { [BOB]: 1n } };
		expect(read(BOB, [], 2, own)).toEqual(['Acme: 2 requests wait for your vote.']);
		expect(read(CAROL, [draft])).toEqual([]);
	});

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

		const projected = projectBoardroomProposals(proposals, config, BOB, words);
		expect(projected.map(item => item.id)).toEqual(['p-newer', 'p-older']);
		expect(projected[0]?.noWeight).toBe(20n);
		expect(projected[0]?.steps).toEqual(['Appoint CFO']);
		expect(projected[0]?.myVote).toBeNull();
		expect(projected[1]?.yesWeight).toBe(50n);
		expect(projected[1]?.abstainWeight).toBe(30n);
		expect(projected[1]?.myVote).toBe('abstain');
		expect(projected[1]?.votes[1]?.comment).toBe('Recused due to conflict');
	});

	const retryWarning = 'Stop waiting for our last transaction on Testnet. The wallet may send these operations again automatically. Each batch of six or more fee-bearing operations may incur a Foundation fee from our reserve. The amount is unconfirmed for this vote.';
	// A director signs what this text says: action, amount, token, recipient, price or fee, network.
	test.each<[string, EntityTx[], string[]]>([
		['a payment', [{ type: 'htlcPayment', data: {
			targetEntityId: SHOP, tokenId: 1, amount: 5_000_000n, maxSenderDebit: 5_010_000n, route: [COMPANY, HUB, SHOP], description: 'Rent', deliveryMode: 'instant',
		} }], [`Pay 5.00 USDC (#1) to ${SHOP} through H1 · 0x2222…2222. With all fees it takes at most 5.01 USDC (#1). Note: “Rent”.`]],
		['a withdrawal', [
			{ type: 'r2e', data: { receivingEntity: `0x${'00'.repeat(12)}${BOB.slice(2)}`, tokenId: 1, amount: 7_000_000n } },
			{ type: 'j_broadcast', data: {} },
		], [`Withdraw 7.00 USDC (#1) from our reserve to the address ${BOB} on Testnet.`, 'Send the prepared transactions to Testnet. Each batch of six or more fee-bearing operations may incur a Foundation fee from our reserve. The amount is unconfirmed for this vote.']],
		['a batch retry by default', [{ type: 'j_abort_sent_batch', data: {} }], [retryWarning]],
		['an explicit batch retry', [{ type: 'j_abort_sent_batch', data: { requeueToCurrent: true } }], [retryWarning]],
		['a batch removed without retry', [{ type: 'j_abort_sent_batch', data: { requeueToCurrent: false } }],
			['Stop waiting for our last transaction on Testnet.']],
		['a swap', [{ type: 'placeSwapOffer', data: {
			counterpartyEntityId: HUB, offerId: 'o1', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 2_500_000_000n, wantTokenId: 2, wantTokenDecimals: 18,
			wantAmount: 10n ** 18n, maxFee: 10n ** 15n, minNetReceive: 999n * 10n ** 15n, priceTicks: 25_000_000n,
		} }], ['Swap 2,500.00 USDC (#1) for 1.00 WETH (#2) or more with H1 · 0x2222…2222. Limit price: 2,500.0000. Fee: at most 0.001 WETH (#2), so at least 0.999 WETH (#2) arrives.']],
		['a swap between networks where the company has the same number', [{ type: 'prepareCrossJurisdictionSwap', data: { route: {
			source: { jurisdiction: 'stack:1', entityId: COMPANY, counterpartyEntityId: HUB, tokenId: 1, amount: 5_000_000n },
			target: { jurisdiction: 'stack:2', entityId: HUB, counterpartyEntityId: COMPANY, tokenId: 1, amount: 4_000_000n },
		} } } as never], ['Swap 5.00 USDC (#1) on Testnet for 4000000 base units of token #1 on the other network or more through H1 · 0x2222…2222. our company receives it.']],
		['a settlement that pays out', [{ type: 'settle_propose', data: {
			counterpartyEntityId: HUB, ops: [{ type: 'c2r', tokenId: 1, amount: 9_000_000n }],
			continuation: { actions: [{ type: 'r2r', toEntityId: SHOP, tokenId: 1, amount: 9_000_000n }], broadcast: true },
		} }], [`Propose to H1 · 0x2222…2222: 9.00 USDC (#1) of collateral to your reserve. Then: Send 9.00 USDC (#1) from our reserve on Testnet to ${SHOP}.`]],
		['terms that the account no longer holds', [{ type: 'settle_approve', data: { counterpartyEntityId: HUB, workspaceHash: '0x01' } }],
			['Agree to the settlement with H1 · 0x2222…2222: its terms are not in this account any more, so do not approve it.']],
		['a kind that this wallet does not know', [{ type: 'later', data: { amount: 5n } } as never],
			['Unusual request, approve it only if you know why it is here: later {"amount":{"__xlnType":"BigInt","value":"5"}}']],
	])('the text of a draft names %s', (_, txs, texts) => {
		expect(describeDraft({ type: 'entity_transaction', data: { version: 1, actionHash: '', txs } }, words)).toEqual(texts);
	});

	test('validates 1..15 unique directors and quorum threshold bounds', () => {
		const valid = parseBoardDraft(
			[
				{ address: ALICE.toUpperCase(), weight: '60' },
				{ address: BOB, weight: '40' },
			],
			'61',
		);
		expect(valid.validators).toEqual([ALICE, BOB]);
		expect(valid.threshold).toBe(61n);

		expect(() => parseBoardDraft([], '1')).toThrow();
		const tooMany = Array.from({ length: MAX_BOARD_DIRECTORS + 1 }, (_, index) => ({
			address: `0x${(index + 1).toString(16).padStart(40, '0')}`,
			weight: '1',
		}));
		expect(() => parseBoardDraft(tooMany, '1')).toThrow();
		expect(() =>
			parseBoardDraft(
				[
					{ address: ALICE, weight: '10' },
					{ address: ALICE, weight: '10' },
				],
				'10',
			),
		).toThrow();
		expect(() => parseBoardDraft([{ address: ALICE, weight: '10' }], '11')).toThrow();
	});

	test('the board signs the whole list of observers, and it is readable in the proposal', () => {
		const config: ConsensusConfig = { mode: 'proposer-based', threshold: 2n, validators: [ALICE, BOB], shares: { [ALICE]: 1n, [BOB]: 1n } };
		const stepsOf = (observers: string[]) => projectBoardroomProposals(new Map<string, Proposal>([['p', {
			id: 'p', proposer: ALICE, boardHash: `0x${'aa'.repeat(32)}`, boardEpoch: 0,
			action: { type: 'entity_transaction', data: { version: 1, actionHash: `0x${'bb'.repeat(32)}`, txs: [{ type: 'setObservers', data: { observers } }] } },
			actionHash: `0x${'bb'.repeat(32)}`, votes: new Map([[ALICE, 'yes']]), created: 1,
		}]]), config, BOB, words)[0]?.steps;
		const observers = withObserver([CAROL], ` ${BOB.replace('0x', '0X')} `);
		expect(observers).toEqual([BOB, CAROL]);
		expect(stepsOf(observers)).toEqual([`The observers will be: ${BOB}, ${CAROL}.`]);
		expect(stepsOf([])).toEqual(['There will be no observers.']);

		expect(() => withObserver(observers, CAROL)).toThrow('already an observer');
		for (const text of ['', 'carol', '0x' + '0'.repeat(40), `${CAROL}33`]) expect(() => withObserver([], text)).toThrow('signer address');
		const full = Array.from({ length: LIMITS.MAX_OBSERVERS }, (_, index) => `0x${(index + 1).toString(16).padStart(40, '0')}`);
		expect(() => withObserver(full, ALICE)).toThrow('Remove one first');
	});

	test('a new board can be chosen from directors and from observers whose device confirmed the full state', () => {
		const director = `0x${'ab'.repeat(20)}`;
		const config = { validators: [`0x${'AB'.repeat(20)}`, BOB] };
		expect(membersWithFullState({ config })).toEqual([director, BOB]);
		expect(membersWithFullState({ config, confirmedObservers: [BOB, CAROL] })).toEqual([director, BOB, CAROL]);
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
			const config = { mode: 'proposer-based' as const, ...parseBoardDraft(seats, '2') };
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
			expect(() => parseBoardDraft(seats, '2')).toThrow(/address/i);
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
