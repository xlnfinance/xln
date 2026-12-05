import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import type { ControlTakeoverBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';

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

/** Validate 1..15 unique director addresses, positive weights, and quorum threshold for board rotation. */
export function parseBoardDraft(
	mode: ConsensusConfig['mode'],
	directors: readonly BoardDirectorDraft[],
	thresholdText: string,
): ControlTakeoverBoard {
	if (directors.length === 0 || directors.length > MAX_BOARD_DIRECTORS) {
		throw new Error(`Board must have between 1 and ${MAX_BOARD_DIRECTORS} directors.`);
	}
	const validators: string[] = [];
	const shares: Record<string, bigint> = {};
	const seen = new Set<string>();
	let totalWeight = 0n;
	for (const director of directors) {
		const address = normalize(director.address);
		if (!/^0x[0-9a-f]{40}$/.test(address)) {
			throw new Error(`Invalid director address: ${director.address || 'empty'}`);
		}
		if (seen.has(address)) {
			throw new Error(`Duplicate director address: ${address}`);
		}
		seen.add(address);
		let weight: bigint;
		try {
			weight = BigInt(director.weight.trim());
		} catch {
			throw new Error(`Invalid voting weight for ${address}`);
		}
		if (weight <= 0n) {
			throw new Error(`Director weight must be positive for ${address}`);
		}
		validators.push(address);
		shares[address] = weight;
		totalWeight += weight;
	}
	let threshold: bigint;
	try {
		threshold = BigInt(thresholdText.trim());
	} catch {
		throw new Error('Threshold must be a positive integer.');
	}
	if (threshold <= 0n || threshold > totalWeight) {
		throw new Error(`Threshold (${threshold.toString()}) must be between 1 and ${totalWeight.toString()}.`);
	}
	return { mode, threshold, validators, shares };
}
