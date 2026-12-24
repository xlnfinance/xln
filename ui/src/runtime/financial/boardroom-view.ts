import { isAddress, ZeroAddress } from 'ethers';
import { LIMITS } from '@xln/core/config/constants';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import type { ConsensusConfig, EntityState, Proposal } from '@xln/core/entity/types';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import type { BoardSeats } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { displayEntityName } from '../format';
import type { WalletView } from '../views';
import { describeDraft, type DraftWords } from './board-draft-text';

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
	/** What a yes makes the company do, one text for every step. */
	steps: string[];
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
	/** Approved, but refused when it ran: closed. */
	refused?: string;
};

const normalize = (value: string): string => value.trim().toLowerCase();

const pctOf = (part: bigint, total: bigint): number =>
	total <= 0n ? 0 : Math.min(100, Number((part * 10_000n) / total) / 100);

/** Project live EntityState.proposals into TradFi Boardroom tallies using exact board weights. */
export function projectBoardroomProposals(
	proposals: ReadonlyMap<string, Proposal> | undefined,
	config: Pick<ConsensusConfig, 'validators' | 'shares' | 'threshold'> | undefined,
	mySignerId: string,
	words: DraftWords,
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
			steps: describeDraft(proposal.action, words),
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
			...(proposal.refused === undefined ? {} : { refused: proposal.refused }),
		});
	}
	return out.sort((left, right) => right.created - left.created);
}

/** What waits for a vote, for every screen: a draft does nothing until enough directors have said yes. */
export function boardNotices(
	{ entityId, signerId, names, summaries }: Pick<WalletView, 'entityId' | 'signerId' | 'names'> & {
		summaries: readonly Pick<RuntimeAdapterEntitySummary, 'entityId' | 'votesWanted'>[];
	},
	{ config, proposals }: Pick<EntityState, 'config' | 'proposals'>,
): { entityId: string; text: string; button?: string }[] {
	const lines: { entityId: string; text: string; button?: string }[] = [];
	for (const { entityId: company, votesWanted } of summaries) {
		if (votesWanted) lines.push({
			entityId: company,
			text: `${displayEntityName(names, company)}: ${votesWanted === 1 ? 'one request waits' : `${votesWanted} requests wait`} for your vote.`,
			button: 'Read and vote',
		});
	}
	const seat = config.validators.find(validator => normalize(validator) === signerId);
	if (seat && (config.shares[seat] ?? 0n) < config.threshold) {
		const own = [...proposals.values()].find(({ proposer }) => normalize(proposer) === signerId);
		lines.push(own
			? own.refused === undefined
				? { entityId, text: 'Your request waits for the yes of other directors. Nothing has been done yet.', button: 'See it' }
				: { entityId, text: 'Your request was approved, but it could not run. Nothing was done.', button: 'Read why' }
			: { entityId, text: 'Your signature alone is not enough here: what you send is done after other directors have said yes.' });
	}
	return lines;
}

// Both new and replacement boards are encoded with uint16 votes in the registry.
function votingUnits(text: string, field: string): bigint {
	const value = text.trim();
	if (!/^[0-9]{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
		throw new Error(`${field} must be a whole number from 1 to 65535.`);
	}
	return BigInt(value);
}

/** A signer address the way an Entity stores it. */
function parseSignerAddress(text: string, problem: string): string {
	const raw = text.trim().replace(/^0X/, '0x');
	if (!/^0x[0-9a-f]{40}$/i.test(raw) || !isAddress(raw) || raw === ZeroAddress) throw new Error(problem);
	return raw.toLowerCase();
}

/** The board always signs the whole list of observers, so this is the present one with one more person. */
export function withObserver(observers: readonly string[], text: string): string[] {
	const address = parseSignerAddress(text, 'Enter the signer address of this person.');
	if (observers.includes(address)) throw new Error('This person is already an observer.');
	if (observers.length >= LIMITS.MAX_OBSERVERS) throw new Error(`There can be ${LIMITS.MAX_OBSERVERS} observers at most. Remove one first.`);
	return [...observers, address].sort();
}

type FullStateHolders = Readonly<{
	config: Pick<ConsensusConfig, 'validators'>;
	confirmedObservers?: readonly string[];
}>;

/** Everybody whose device is known to have the full state: a new board of these people can sign at once. */
export function membersWithFullState({ config, confirmedObservers = [] }: FullStateHolders): string[] {
	return [...new Set([...config.validators.map(normalize), ...confirmedObservers])];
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
		const address = parseSignerAddress(director.address, `Enter a valid signer address for seat ${validators.length + 1}.`);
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
