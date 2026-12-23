import type { PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';

export type TakeoverStatus = {
	targetEntityId: string;
	currentBoardHash: string;
	pendingBoard: PendingBoard | null;
	/** People who sit on the target board now. */
	currentValidators: readonly string[];
	externalCirculating: bigint;
	votingShareBps: number;
};

export type CapTableBreakdown = {
	totalSupply: bigint;
	inTreasury: bigint;
	ownReserve: bigint;
	externalCirculating: bigint;
	antiDilutionLocked: boolean;
	treasuryBps: number;
	ownReserveBps: number;
	circulatingBps: number;
};

export type CorporatePassport = {
	entityNumber: bigint;
	isFoundation: boolean;
	boardEpoch: bigint;
	currentBoardHash: string;
	pendingBoard: PendingBoard | null;
	previousBoardHash: string;
	previousBoardValidUntil: bigint;
	previousBoardHash2: string;
	previousBoardValidUntil2: bigint;
	controlDelay: bigint;
	dividendDelay: bigint;
	foundationDelay: bigint;
	currentUnix: bigint;
	controlCapTable: CapTableBreakdown;
	dividendCapTable: CapTableBreakdown;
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
		antiDilutionLocked: externalCirculating > 0n,
		treasuryBps: toBps(inTreasury, totalSupply),
		ownReserveBps: toBps(ownReserve, totalSupply),
		circulatingBps: toBps(externalCirculating, totalSupply),
	};
}

/** Exact strict-majority check against external circulating CONTROL supply (`> circulating / 2`). */
export function computeCirculatingMajority(
	support: bigint,
	externalCirculating: bigint,
): { hasMajority: boolean; votingShareBps: number } {
	if (externalCirculating <= 0n || support <= 0n) {
		return { hasMajority: false, votingShareBps: 0 };
	}
	const capped = support > externalCirculating ? externalCirculating : support;
	return {
		hasMajority: support > externalCirculating / 2n,
		votingShareBps: toBps(capped, externalCirculating),
	};
}

export const SCHEDULE_13D_ACTIVIST_BPS = 500;

export type ShareholderSeatRole = 'majority' | 'activist' | 'director' | 'minority' | 'observer';

/** Delaware/SEC Schedule 13D role: >50% majority, >=5% activist filer, board director, <5% minority co-signer, or observer. */
export function classifyShareholderRole(votingShareBps: number, isDirector: boolean): ShareholderSeatRole {
	if (votingShareBps > 5_000) return 'majority';
	if (votingShareBps >= SCHEDULE_13D_ACTIVIST_BPS) return 'activist';
	if (isDirector) return 'director';
	if (votingShareBps > 0) return 'minority';
	return 'observer';
}

/** Initiating a §228 control campaign requires at least 5.00% circulating CONTROL (Schedule 13D) or an active director seat. */
export function canInitiateControlCampaign(votingShareBps: number, isDirector: boolean): boolean {
	return votingShareBps >= SCHEDULE_13D_ACTIVIST_BPS || isDirector;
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
