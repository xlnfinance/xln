import { encodeBoard, hashBoard } from '@xln/core/entity/factory';
import type { JTokenInfo } from '@xln/core/jurisdiction/adapter/types';
import {
	ENTITY_DIVIDEND_TOKEN_FLAG,
	getEntityShareExternalTokenIds,
	projectEntityShareTokens,
	type BoardSeats,
	type EntityShareClass,
	type PendingBoard,
} from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import type { MoveIntent } from './move';

/** The registry cancels a proposal only for a stronger vote than the one that made it, so a board cannot cancel its own. */
export const BOARD_CHANGE_IS_FINAL =
	'The board cannot take this change back. Only holders of more than half of the control shares can stop it.';

/** The registry refuses the board that already stands, and the fee is paid by then. */
export function assertBoardChanges(board: BoardSeats, currentBoardHash: string): void {
	if (hashBoard(encodeBoard({ mode: 'proposer-based', ...board })) === currentBoardHash.toLowerCase()) {
		throw new Error('The organization already has exactly this board. Change a person, the votes or their order first.');
	}
}

type ShareCatalog = readonly Pick<JTokenInfo, 'tokenId' | 'tokenType' | 'address' | 'externalTokenId'>[];

/** Use the same issuer token IDs for the displayed local reserve and the on-chain cap table. */
export function issuerShares(
	issuer: Parameters<typeof projectEntityShareTokens>[0],
	tokens: ShareCatalog,
	entityRegistry: string,
	reserves: ReadonlyMap<number, bigint>,
) {
	const registry = entityRegistry.toLowerCase();
	const ids = getEntityShareExternalTokenIds(issuer);
	const catalog = tokens
		.filter(token => token.tokenType === 2 && (token.externalTokenId === ids.control || token.externalTokenId === ids.dividend)
			&& token.address.toLowerCase() === registry)
		.map(({ tokenId, tokenType, externalTokenId }) => ({ tokenId, tokenType, externalTokenId: externalTokenId.toString() }));
	return projectEntityShareTokens(issuer, catalog, reserves);
}

/** Shares are tokens of the registry itself, and the number of a CONTROL token is the number of its organization. */
export function companiesOfControlShares(
	tokens: ShareCatalog,
	entityRegistry: string,
	reserves: ReadonlyMap<number, bigint>,
): string[] {
	const registry = entityRegistry.toLowerCase();
	return tokens
		.filter(token => token.tokenType === 2 && token.address.toLowerCase() === registry
			&& token.externalTokenId < ENTITY_DIVIDEND_TOKEN_FLAG && (reserves.get(token.tokenId) ?? 0n) > 0n)
		.map(token => `0x${token.externalTokenId.toString(16).padStart(64, '0')}`);
}

type VotingShare = {
	controlMajority: boolean;
	votingShareBps: number;
};

export type TakeoverStatus = {
	shareholderId: string;
	targetEntityId: string;
	currentBoardHash: string;
	pendingBoard: PendingBoard | null;
	position: (VotingShare & { externalCirculating: bigint }) | null;
};

/** This form submits one shareholder's vote, without collecting other supporters. */
export function directBoardProposalIssue(status: { position: VotingShare | null } | null): string | null {
	if (!status) return 'Read the voting share before proposing a new board.';
	// Only the registry can decide when this wallet cannot see the entire vote.
	if (!status.position || status.position.controlMajority) return null;
	return 'To propose a board on your own, you need more than half the circulating CONTROL shares.';
}

export type CapTableBreakdown = {
	totalSupply: bigint;
	inTreasury: bigint;
	ownReserve: bigint;
	externalCirculating: bigint;
	treasuryBps: number;
	ownReserveBps: number;
	circulatingBps: number;
};

type TreasuryClass = { inTreasury: bigint; antiDilutionLocked: boolean };

/** The board releases both remaining amounts together. A class left out of the release cannot block it. */
export function shareReleaseIssue(control: TreasuryClass, dividend: TreasuryClass): string | null {
	if (control.inTreasury === 0n && dividend.inTreasury === 0n) return 'No shares left in the treasury';
	if ((control.inTreasury > 0n && control.antiDilutionLocked) ||
		(dividend.inTreasury > 0n && dividend.antiDilutionLocked)) {
		return 'Holders of more than half the CONTROL shares must agree';
	}
	return null;
}

export type CorporatePassport = {
	entityNumber: bigint;
	isFoundation: boolean;
	boardEpoch: bigint;
	currentBoardHash: string;
	pendingBoard: PendingBoard | null;
	previousBoardHash: string;
	previousBoardValidUntil: bigint;
	controlDelay: bigint;
	dividendDelay: bigint;
	foundationDelay: bigint;
	currentUnix: bigint;
	/** Number of the CONTROL token in the Depository, if registered there. */
	controlTokenId: number | null;
	treasury: string;
	controlCapTable: CapTableBreakdown & TreasuryClass;
	dividendCapTable: CapTableBreakdown & TreasuryClass;
};

const toBps = (part: bigint, total: bigint): number =>
	total <= 0n ? 0 : Number((part * 10_000n) / total);

/**
 * Mirrors EntityRegistry.sol statutory treasury exclusion (DGCL §160(c) / Irish CA s.109):
 * both `entityTreasury(N)` and the issuer's own Depository reserve are non-voting and
 * excluded from the circulating denominator.
 */
export function computeCapTable(
	totalSupply: bigint,
	inTreasury: bigint,
	ownReserve: bigint,
): CapTableBreakdown {
	const excluded = inTreasury + ownReserve;
	const externalCirculating = totalSupply > excluded ? totalSupply - excluded : 0n;
	return {
		totalSupply,
		inTreasury,
		ownReserve,
		externalCirculating,
		treasuryBps: toBps(inTreasury, totalSupply),
		ownReserveBps: toBps(ownReserve, totalSupply),
		circulatingBps: toBps(externalCirculating, totalSupply),
	};
}

export type OwnShareLock = Readonly<{
	issuer: string;
	tokenId: number;
	shareClass: EntityShareClass;
	treasury: string;
	locked: boolean;
}>;

/** Depository checks each share class separately. An Account withdrawal passes through the reserve first. */
export function ownShareStays(
	share: OwnShareLock,
	self: string,
	move: Pick<MoveIntent, 'from' | 'to' | 'tokenId' | 'reserveRecipientId' | 'externalRecipient'>,
): boolean {
	if (!share.locked || move.tokenId !== share.tokenId || share.issuer.toLowerCase() !== self.toLowerCase()) return false;
	if (move.to === 'account') return true;
	if (move.from === 'external') return false;
	return move.to === 'external'
		? move.externalRecipient.toLowerCase() !== share.treasury.toLowerCase()
		: move.reserveRecipientId.toLowerCase() !== self.toLowerCase();
}

/** Exact strict-majority check against external circulating CONTROL supply (`> circulating / 2`). */
export function computeCirculatingMajority(
	support: bigint,
	externalCirculating: bigint,
): VotingShare {
	if (externalCirculating <= 0n || support <= 0n) {
		return { controlMajority: false, votingShareBps: 0 };
	}
	const capped = support > externalCirculating ? externalCirculating : support;
	return {
		controlMajority: support > externalCirculating / 2n,
		votingShareBps: toBps(capped, externalCirculating),
	};
}

export const SCHEDULE_13D_ACTIVIST_BPS = 500;

export type ShareholderSeatRole = 'majority' | 'activist' | 'director' | 'minority' | 'observer';

/** Delaware/SEC Schedule 13D role: >50% majority, >=5% activist filer, board director, <5% minority co-signer, or observer. */
export function classifyShareholderRole({ controlMajority, votingShareBps }: VotingShare, isDirector: boolean): ShareholderSeatRole {
	if (controlMajority) return 'majority';
	if (votingShareBps >= SCHEDULE_13D_ACTIVIST_BPS) return 'activist';
	if (isDirector) return 'director';
	if (votingShareBps > 0) return 'minority';
	return 'observer';
}

/** Initiating a §228 control campaign requires at least 5.00% circulating CONTROL (Schedule 13D) or an active director seat. */
export function canInitiateControlCampaign(votingShareBps: number, isDirector: boolean): boolean {
	return votingShareBps >= SCHEDULE_13D_ACTIVIST_BPS || isDirector;
}

/** One vote over half can still round down to 5,000 basis points. */
export function formatVotingShare({ controlMajority, votingShareBps }: VotingShare): string {
	return controlMajority && votingShareBps === 5_000 ? 'Over 50%' : formatBps(votingShareBps);
}

export function formatBps(bps: number): string {
	const whole = Math.floor(bps / 100);
	const frac = String(bps % 100).padStart(2, '0');
	return `${whole}.${frac}%`;
}

export function formatDelaySeconds(seconds: bigint): string {
	if (seconds <= 0n) return '0s · Sovereign (disabled)';
	const days = seconds / 86_400n;
	const remHours = (seconds % 86_400n) / 3_600n;
	if (days > 0n && remHours > 0n) return `${days.toString()}d ${remHours.toString()}h`;
	if (days > 0n) return `${days.toString()}d`;
	const mins = (seconds % 3_600n) / 60n;
	if (remHours > 0n) return `${remHours.toString()}h ${mins.toString()}m`;
	return `${seconds.toString()}s`;
}
