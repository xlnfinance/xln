/** Lengths and words for amounts. Every amount comes from the core; here it is only measured and written. */

import type { RecordingCatalog } from './recordings';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { formatLedgerAmount } from '@xln/frontend/lib/network3d/timeline/presentationStage';
import { moneyScale } from '@xln/frontend/lib/view/panels/graph3d/graph3d-stage';
import { graphReserveValue } from '@xln/frontend/lib/view/panels/graph3d/graph3d-helpers';
import { deriveShown, type Replicas } from './crowd';
import { must } from './must';

const COMPACT = [[1_000_000_000_000n, 'T'], [1_000_000_000n, 'B'], [1_000_000n, 'M']] as const;

/** Token numbers belong to a Depository. Without a confirmed unit, keep the raw amount. */
export function amountsFor(catalog: RecordingCatalog | undefined) {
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
		return spokenAmount(amount, tokenId);
	};

	/** A limit nobody can reach is no limit: scenarios write a hundred billion for "as much as you like". */
	const unlimited = (amount: bigint, tokenId: number): boolean => hasUnit(tokenId) && amount >= 100_000_000_000n * 10n ** BigInt(tokenOf(tokenId).decimals);

	/** In a sentence: the whole number and what is behind the point, cut to hundredths when it is long; less than one is written to the sixth place. */
	const spokenAmount = (amount: bigint, tokenId: number): string => {
		const { symbol, decimals } = tokenOf(tokenId);
		const [digits = '', fraction = ''] = formatLedgerAmount(amount, { symbol, decimals }).split('.');
		const exact = fraction.replace(/0+$/, '');
		// Thousandths are written where they are all there is, so that two parts add up to their sum.
		const rounded = /[1-9]/.test(digits) && exact.length > 3 ? exact.slice(0, 2).replace(/0+$/, '') : exact.slice(0, 6);
		const cut = /[1-9]/.test(rounded) ? rounded : exact;
		return `${digits}${cut ? `.${cut.padEnd(2, '0')}` : ''} ${symbol}`;
	};

	const fullAmount = (amount: bigint, tokenId: number): string => {
		const token = tokenOf(tokenId);
		return `${formatLedgerAmount(amount, token)} ${token.symbol}`;
	};

	return { hasUnit, tokenOf, shortAmount, unlimited, spokenAmount, fullAmount };
}

export type Amounts = ReturnType<typeof amountsFor>;

/** The usual account fills so much of the room between its two balls: a slider from one end to the other. */
const USUAL_SHARE = 0.66;

export type Scale = {
	lengthPerMinor: Map<number, number>;
	/** The largest reserve anybody ever holds: it fills a ball. */
	fullReserve: bigint;
};

/**
 * One scale for the whole recording, chosen so that the accounts whose money moves can be read.
 * `room`: how far apart the balls of an account stand. An account longer than its room is drawn cut.
 */
export const scaleFor = ({ tokenOf }: Amounts, moments: readonly Replicas[], moving: ReadonlySet<string>, reserveToken: number, room: (account: string) => number): Scale => {
	const tokens = new Set<number>([1]);
	let fullReserve = 0n;
	for (const replicas of moments) {
		for (const { state } of replicas.values()) {
			if (state?.reserves instanceof Map) for (const token of state.reserves.keys()) tokens.add(Number(token));
			for (const account of state?.accounts?.values() ?? []) {
				for (const token of account.state.deltas.keys()) tokens.add(token);
			}
			const reserve = graphReserveValue(state?.reserves, String(reserveToken));
			if (reserve > fullReserve) fullReserve = reserve;
		}
	}
	const natural = moneyScale([...tokens].map(tokenId => ({ tokenId, ...tokenOf(tokenId) })), 1, false);
	const shares: number[] = [];
	let longest = 0;
	for (const replicas of moments) {
		for (const [key, { entityId, state }] of replicas) {
			const holder = String(entityId || key.split(':')[0]).toLowerCase();
			for (const [peer, account] of state?.accounts ?? []) {
				const id = [holder, peer].sort().join(':');
				for (const [token, delta] of account.state.deltas) {
					const { left, right } = accountParts(deriveShown(delta, true), delta);
					const parts = [...left, ...right];
					const money = parts.filter(({ kind, held }) => held || kind !== 'credit').reduce((sum, { amount }) => sum + Number(amount), 0) * must(natural.get(token), 'scale');
					longest = Math.max(longest, money / room(id));
					if (money > 0 && (moving.size === 0 || moving.has(id))) shares.push(money / room(id));
				}
			}
		}
	}
	shares.sort((a, b) => a - b);
	const usual = shares[Math.floor(shares.length * 0.85)] ?? 1;
	return { lengthPerMinor: new Map([...natural].map(([token, length]) => [token, (length * USUAL_SHARE) / usual])), fullReserve };
};
