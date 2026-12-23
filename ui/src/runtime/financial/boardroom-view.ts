import { isAddress, ZeroAddress } from 'ethers';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import type { BoardSeats } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';

export const MAX_BOARD_DIRECTORS = 15;
export const MAX_VOTE_COMMENT_CHARS = 280;

export type VoteChoice = 'yes' | 'no' | 'abstain';

export type BoardDirectorDraft = {
	address: string;
	weight: string;
};

export type BoardroomVoteView = {
	voter: string;
	choice: VoteChoice;
	weight: bigint;
	comment?: string;
};

export type BoardroomProposalView = {
	id: string;
	proposer: string;
	actionType: string;
	summary: string;
	created: number;
	yesWeight: bigint;
	noWeight: bigint;
	abstainWeight: bigint;
	totalWeight: bigint;
	threshold: bigint;
	yesPct: number;
	noPct: number;
	abstainPct: number;
	myVote: VoteChoice | null;
	votes: BoardroomVoteView[];
};

const normalize = (value: string): string => value.trim().toLowerCase();

function summarizeProposalAction(action: Proposal['action']): string {
	if (action.type === 'collective_message') return action.data.message;
	const firstTx = action.data.txs[0];
	if (!firstTx) return 'Board action';
	if (firstTx.type === 'entityRegistryProposeControlBoard') {
		const { board, authority } = firstTx.data;
		const total = board.validators.reduce((sum, seat) => sum + (board.shares[seat] ?? 0n), 0n);
		const seats = board.validators.map(seat => `${seat} (${board.shares[seat]})`).join(', ');
		return `${authority === 'board' ? 'Replace our board' : 'Replace the board of another company'}: ${seats}. Decisions need ${board.threshold} of ${total} votes.`;
	}
	if (firstTx.type === 'entityRegistryActivateBoard') return 'Complete the board replacement';
	return action.data.txs.length === 1
		? firstTx.type
		: `${firstTx.type} (+${action.data.txs.length - 1})`;
}

const pctOf = (part: bigint, total: bigint): number =>
	total <= 0n ? 0 : Math.min(100, Number((part * 10_000n) / total) / 100);

/** Project live EntityState.proposals into TradFi Boardroom tallies using exact board weights. */
export function projectBoardroomProposals(
	proposals: ReadonlyMap<string, Proposal> | undefined,
	config: Pick<ConsensusConfig, 'validators' | 'shares' | 'threshold'> | undefined,
	mySignerId: string,
): BoardroomProposalView[] {
	if (!proposals || !config) return [];
	const normalizedShares = new Map<string, bigint>();
	let totalWeight = 0n;
	for (const validator of config.validators) {
		const weight = config.shares[validator] ?? config.shares[normalize(validator)] ?? 0n;
		normalizedShares.set(normalize(validator), weight);
		totalWeight += weight;
	}
	const me = normalize(mySignerId);
	const out: BoardroomProposalView[] = [];
	for (const proposal of proposals.values()) {
		let yesWeight = 0n;
		let noWeight = 0n;
		let abstainWeight = 0n;
		let myVote: VoteChoice | null = null;
		const votes: BoardroomVoteView[] = [];
		for (const [rawVoter, rawVote] of proposal.votes.entries()) {
			const voter = normalize(rawVoter);
			const weight = normalizedShares.get(voter) ?? 0n;
			const choice: VoteChoice = typeof rawVote === 'string' ? rawVote : rawVote.choice;
			const comment = typeof rawVote === 'object' ? rawVote.comment : undefined;
			if (choice === 'yes') yesWeight += weight;
			else if (choice === 'no') noWeight += weight;
			else abstainWeight += weight;
			if (voter === me) myVote = choice;
			votes.push({ voter, choice, weight, ...(comment ? { comment } : {}) });
		}
		out.push({
			id: proposal.id,
			proposer: normalize(proposal.proposer),
			actionType: proposal.action.type,
			summary: summarizeProposalAction(proposal.action),
			created: proposal.created,
			yesWeight,
			noWeight,
			abstainWeight,
			totalWeight,
			threshold: config.threshold,
			yesPct: pctOf(yesWeight, totalWeight),
			noPct: pctOf(noWeight, totalWeight),
			abstainPct: pctOf(abstainWeight, totalWeight),
			myVote,
			votes,
		});
	}
	return out.sort((left, right) => right.created - left.created);
}

// Both new and replacement boards are encoded with uint16 votes in the registry.
function votingUnits(text: string, field: string): bigint {
	const value = text.trim();
	if (!/^[0-9]{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
		throw new Error(`${field} must be a whole number from 1 to 65535.`);
	}
	return BigInt(value);
}

export function parseBoardDraft(
	directors: readonly BoardDirectorDraft[],
	thresholdText: string,
): BoardSeats {
	if (directors.length === 0 || directors.length > MAX_BOARD_DIRECTORS) {
		throw new Error(`Board must have between 1 and ${MAX_BOARD_DIRECTORS} directors.`);
	}
	const validators: string[] = [];
	const shares: Record<string, bigint> = {};
	let totalWeight = 0n;
	for (const director of directors) {
		const raw = director.address.trim().replace(/^0X/, '0x');
		if (!/^0x[0-9a-f]{40}$/i.test(raw) || !isAddress(raw) || raw === ZeroAddress) {
			throw new Error(`Enter a valid signer address for seat ${validators.length + 1}.`);
		}
		const address = raw.toLowerCase();
		if (shares[address] !== undefined) throw new Error('Duplicate signer address. Use a different key for each seat.');
		const weight = votingUnits(director.weight, 'Voting weight');
		validators.push(address);
		shares[address] = weight;
		totalWeight += weight;
	}
	const threshold = votingUnits(thresholdText, 'Threshold');
	if (threshold > totalWeight) throw new Error(`Threshold cannot exceed the total weight of ${totalWeight}.`);
	return { threshold, validators, shares };
}

/** The wallet imports the proposing replica. Paying for an unrelated board would leave it with no local control. */
export function parseFormationBoard(
	signerId: string,
	directors: readonly BoardDirectorDraft[],
	thresholdText: string,
) {
	const board = parseBoardDraft(directors, thresholdText);
	if (board.validators[0] !== normalize(signerId)) throw new Error('This wallet must be the first signer.');
	return {
		members: board.validators.map(name => ({ name, weight: Number(board.shares[name]) })),
		threshold: Number(board.threshold),
	};
}

/** Registering other keys does not provision their replicas or establish a signing route. */
export function assertFormationNetwork(chainId: number | undefined, signerCount: number): void {
	if (signerCount > 1 && !isDemoNetwork([chainId])) {
		throw new Error('Multi-signer setup is available on test networks only.');
	}
}
