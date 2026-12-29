/** Lengths and words for amounts. Every amount comes from the core; here it is only measured and written. */

import type { OpenRecording, RecordingCatalog } from './recordings';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { formatLedgerAmount } from '@xln/frontend/lib/network3d/timeline/presentationStage';
import { graphReserveValue } from '@xln/frontend/lib/view/panels/graph3d/graph3d-helpers';
import { deriveShown, type Replicas } from './crowd';
import { debtsOf } from './sums';
import { must } from './must';

/** Local pure copy of `moneyScale` from `graph3d-stage.ts` so `network-view` never imports `three`. */
const FULL_LENGTH = 36;
const FULL_AMOUNT: Readonly<Record<string, number>> = { USDC: 1_000_000, USDT: 1_000_000, DAI: 1_000_000, WETH: 1_000_000 / 3_000 };
const moneyScale = (tokens: readonly { tokenId: number; symbol: string; decimals: number }[]): Map<number, number> =>
	new Map(tokens.map(token => {
		const amount = FULL_AMOUNT[token.symbol.toUpperCase()] ?? 1_000_000;
		return [token.tokenId, FULL_LENGTH / (amount * 10 ** token.decimals)];
	}));

const COMPACT = [[1_000_000_000_000n, 'T'], [1_000_000_000n, 'B'], [1_000_000n, 'M']] as const;

/** Token numbers belong to a Depository. Without a confirmed unit, keep the raw amount. */
export function amountsFor(catalog: RecordingCatalog | undefined, catalogFor?: OpenRecording['catalogFor']) {
	const hasUnit = (tokenId: number): boolean => catalog?.has(tokenId) === true;
	const tokenOf = (tokenId: number) => catalog?.get(tokenId) ?? { symbol: `base units (#${tokenId})`, decimals: 0 };

	/** On the table a word is short: 2.5M. The inspector writes every digit. */
	const shortAmount = (amount: bigint, tokenId: number): string => {
		const { symbol, decimals } = tokenOf(tokenId);
		const whole = (amount < 0n ? -amount : amount) / 10n ** BigInt(decimals);
		const step = COMPACT.find(([size]) => whole >= size);
		if (step) {
			const hundredths = (whole * 100n) / step[0];
			const rest = String(hundredths % 100n).padStart(2, '0').replace(/0+$/, '');
			return `${amount < 0n ? '−' : ''}${hundredths / 100n}${rest ? `.${rest}` : ''}${step[1]} ${symbol}`;
		}
		return spokenAmount(amount, tokenId, 2);
	};

	/** A limit nobody can reach is no limit: scenarios write a hundred billion for "as much as you like". */
	const unlimited = (amount: bigint, tokenId: number): boolean => hasUnit(tokenId) && amount >= 100_000_000_000n * 10n ** BigInt(tokenOf(tokenId).decimals);

	/** In a sentence: the whole number and what is behind the point, cut to hundredths when it is long; less than one is written to the sixth place. */
	const spokenAmount = (amount: bigint, tokenId: number, exactTo = 3): string => {
		const { symbol, decimals } = tokenOf(tokenId);
		const [digits = '', fraction = ''] = formatLedgerAmount(amount, { symbol, decimals }).split('.');
		const exact = fraction.replace(/0+$/, '');
		// Thousandths are written where they are all there is, so that two parts add up to their sum.
		const rounded = /[1-9]/.test(digits) && exact.length > exactTo ? exact.slice(0, 2).replace(/0+$/, '') : exact.slice(0, 6);
		const cut = /[1-9]/.test(rounded) ? rounded : exact;
		return `${digits}${cut ? `.${cut.padEnd(2, '0')}` : ''} ${symbol}`;
	};

	const fullAmount = (amount: bigint, tokenId: number, source?: string): string => {
		const token = (source ? catalogFor?.(source)?.get(tokenId) : undefined) ?? tokenOf(tokenId);
		return `${formatLedgerAmount(amount, token)} ${token.symbol}`;
	};

	return { hasUnit, tokenOf, shortAmount, unlimited, spokenAmount, fullAmount };
}

export type Amounts = ReturnType<typeof amountsFor>;

/** At most so many bars are the largest reserve. */
const MOST_BARS = 12;
/** What one bar is worth: a round amount, the same for everybody, so that bars can be counted. */
export const barWorth = (full: bigint): bigint => {
	for (let power = 1n; ; power *= 10n) for (const step of [1n, 2n, 5n]) if (step * power * BigInt(MOST_BARS) >= full) return step * power;
};

/** The usual account fills so much of the room between its two balls: a slider from one end to the other. */
const USUAL_SHARE = 0.66;

/** A currency whose largest account would be shorter than this has a scale of its own, on which that account is so long. */
const [TOO_SHORT, OWN_SHARE] = [0.05, 0.45];

export type Scale = {
	lengthPerMinor: Map<number, number>;
	/** Unscaled natural length per minor unit (used for recording-wide reserve/debt column scale). */
	naturalPerMinor: Map<number, number>;
	/** Currencies of which there is so little that they have a scale of their own. */
	ownScale: ReadonlySet<number>;
	/** The largest reserve anybody ever holds: it fills a ball / column. */
	fullReserve: bigint;
	/** Linear world height per natural unit for reserve & debt columns across all tokens. */
	columnPerNatural: number;
	/** Maximum reserve or debt in natural units across all tokens and moments. */
	maxColumnNatural: number;
};

/**
 * One scale for the whole recording, chosen so that the accounts whose money moves can be read.
 * `room`: how far apart the balls of an account stand. An account longer than its room is drawn cut.
 */
export const scaleFor = (
	{ tokenOf }: Amounts, moments: readonly Replicas[], moving: ReadonlySet<string>,
	reserveToken: number, room: (account: string) => number, tokenIds: ReadonlySet<number>,
): Scale => {
	const tokens = new Set(tokenIds).add(reserveToken);
	let fullReserve = 0n;
	for (const replicas of moments) {
		for (const { state } of replicas.values()) {
			if (state?.reserves instanceof Map) for (const token of state.reserves.keys()) tokens.add(Number(token));
			for (const debt of debtsOf(state)) tokens.add(debt.tokenId);
			for (const account of state?.accounts?.values() ?? []) {
				for (const token of account.state.deltas.keys()) tokens.add(token);
			}
			const reserve = graphReserveValue(state?.reserves, String(reserveToken));
			if (reserve > fullReserve) fullReserve = reserve;
		}
	}
	const natural = moneyScale([...tokens].map(tokenId => ({ tokenId, ...tokenOf(tokenId) })));
	let maxColumnNatural = 0;
	const shares: number[] = [];
	const longest = new Map<number, number>();
	for (const replicas of moments) {
		for (const [key, { entityId, state }] of replicas) {
			const holder = String(entityId || key.split(':')[0]).toLowerCase();
			if (state?.reserves instanceof Map) {
				for (const [rawTok, rawAmt] of state.reserves) {
					const amt = typeof rawAmt === 'bigint' ? rawAmt : 0n;
					if (amt <= 0n) continue;
					const unit = natural.get(Number(rawTok)) ?? 0;
					maxColumnNatural = Math.max(maxColumnNatural, Number(amt) * unit);
				}
			}
			const debtByToken = new Map<number, bigint>();
			for (const debt of debtsOf(state)) {
				debtByToken.set(debt.tokenId, (debtByToken.get(debt.tokenId) ?? 0n) + debt.remaining);
			}
			for (const [tok, sum] of debtByToken) {
				maxColumnNatural = Math.max(maxColumnNatural, Number(sum) * (natural.get(tok) ?? 0));
			}
			for (const [peer, account] of state?.accounts ?? []) {
				const id = [holder, peer].sort().join(':');
				for (const [token, delta] of account.state.deltas) {
					const { left, right } = accountParts(deriveShown(delta, true), delta);
					const parts = [...left, ...right];
					const money = parts.filter(({ kind, held }) => held || kind !== 'credit').reduce((sum, { amount }) => sum + Number(amount), 0) * must(natural.get(token), 'scale');
					longest.set(token, Math.max(longest.get(token) ?? 0, money / room(id)));
					if (money > 0 && (moving.size === 0 || moving.has(id))) shares.push(money / room(id));
				}
			}
		}
	}
	shares.sort((a, b) => a - b);
	const usual = shares[Math.floor(shares.length * 0.85)] ?? 1;
	// A hundred of one currency beside a hundred thousand of another could not be seen on the same scale.
	const own = new Map([...longest].filter(([, share]) => share > 0 && (share * USUAL_SHARE) / usual < TOO_SHORT).map(([token, share]) => [token, OWN_SHARE / share]));
	const columnPerNatural = maxColumnNatural > 0 ? 1.8 / maxColumnNatural : 0;
	return { lengthPerMinor: new Map([...natural].map(([token, length]) => [token, length * (own.get(token) ?? USUAL_SHARE / usual)])), naturalPerMinor: new Map(natural), ownScale: new Set(own.keys()), fullReserve, columnPerNatural, maxColumnNatural };
};
