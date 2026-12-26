/**
 * What makes this wallet sovereign, as facts the runtime can prove: where the
 * keys are, which frames both sides signed, what a counterparty could walk
 * away with, and how long a dispute can be answered. Everything here
 * is read from the account documents.
 */
import type { AccountTokenView, AccountView } from '../views';
import { usdOf } from './prices';

export type AccountSafety = {
	counterpartyId: string;
	label: string;
	isHub: boolean;
	frameHeight: number;
	/** Both hankos on the latest frame: the state is enforceable as is. */
	frameCosigned: boolean;
	/** Their dispute-proof hanko is on file: we can go on-chain without asking them. */
	canDisputeAlone: boolean;
	/** The two times that both sides signed for this Account, in seconds. */
	ourResponseSeconds: number;
	theirResponseSeconds: number;
	/** Seconds in which a dispute can be answered. The contract adds both signed times and takes an answer until their end. */
	answerSeconds: number;
	/** USD they owe us with nothing on-chain behind it. */
	riskUsd: number;
	/** USD they owe us that collateral covers. */
	securedUsd: number;
	/** USD we owe them. */
	owedUsd: number;
	/** Active on-chain dispute deadline (unix seconds) or 0. */
	disputeTimeout: number;
	disputePhase: AccountView['dispute'];
};

/** What the other side owes in this token without collateral behind it. */
export const unsecuredOf = ({ signed, derived }: Pick<AccountTokenView, 'signed' | 'derived'>): bigint =>
	signed <= 0n ? 0n : derived.outPeerCredit < signed ? derived.outPeerCredit : signed;

export function accountSafety(account: AccountView): AccountSafety {
	const doc = account.doc;
	const config = doc.state?.disputeConfig;
	const left = Number(config?.leftResponseSeconds ?? 0);
	const right = Number(config?.rightResponseSeconds ?? 0);
	let riskUsd = 0;
	let securedUsd = 0;
	let owedUsd = 0;
	for (const token of account.tokens) {
		if (token.signed > 0n) {
			const unsecured = unsecuredOf(token);
			riskUsd += usdOf(token.tokenId, unsecured);
			securedUsd += usdOf(token.tokenId, token.signed - unsecured);
		} else if (token.signed < 0n) owedUsd += usdOf(token.tokenId, -token.signed);
	}
	return {
		counterpartyId: account.counterpartyId,
		label: account.label,
		isHub: account.isHub,
		frameHeight: account.frameHeight,
		frameCosigned: Boolean(doc.currentFrameHanko) && Boolean(doc.counterpartyFrameHanko),
		canDisputeAlone: Boolean(doc.counterpartyDisputeProofHanko),
		ourResponseSeconds: account.isLeft ? left : right,
		theirResponseSeconds: account.isLeft ? right : left,
		answerSeconds: left + right,
		riskUsd,
		securedUsd,
		owedUsd,
		disputeTimeout: Number(doc.activeDispute?.disputeTimeout || 0),
		disputePhase: account.dispute,
	};
}

/** The two agreed times in short, beside the time to answer that they add up to. */
export const agreedTimes = ({ theirResponseSeconds, ourResponseSeconds }: AccountSafety): string =>
	`${formatDuration(theirResponseSeconds)} theirs, ${formatDuration(ourResponseSeconds)} yours`;

export function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return '—';
	const [size, unit] = seconds % 86_400 === 0 ? [86_400, 'day'] : seconds % 3_600 === 0 ? [3_600, 'hour'] : seconds % 60 === 0 ? [60, 'minute'] : [1, 'second'];
	return `${seconds / size} ${unit}${seconds === size ? '' : 's'}`;
}

/** True when no account or cross-Jurisdiction swap requires keeping the wallet online. */
export function walletCanCloseSafely(
	accounts: ReadonlyArray<Pick<AccountView, 'isLeft' | 'dispute' | 'doc'>>,
	crossSwaps: ReadonlyMap<string, { status: string }> | null | undefined,
): boolean {
	for (const account of accounts) {
		if ((account.doc.state?.pulls?.size ?? 0) + (account.doc.state?.locks?.size ?? 0) > 0) return false;
		if (account.dispute !== 'none' && account.dispute !== 'closed') {
			const active = account.doc.activeDispute;
			if (!(active?.observedOnChain === true && active.startedByLeft === account.isLeft)) return false;
		}
	}
	if (crossSwaps) {
		for (const route of crossSwaps.values()) {
			if (route.status !== 'settled' && route.status !== 'cancelled') return false;
		}
	}
	return true;
}
