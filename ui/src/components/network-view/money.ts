/** Lengths and words for amounts. Every amount comes from the core; here it is only measured and written. */

import { getTokenInfo } from '@xln/core/account/utils';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { formatLedgerAmount } from '@xln/frontend/lib/network3d/timeline/presentationStage';
import { FULL_LENGTH, moneyScale } from '@xln/frontend/lib/view/panels/graph3d/graph3d-stage';
import { deriveShown, type Replicas } from './crowd';
import { must } from './must';

export const tokenOf = (tokenId: number): { symbol: string; decimals: number } => getTokenInfo(tokenId);

const COMPACT = [[1_000_000_000_000n, 'T'], [1_000_000_000n, 'B'], [1_000_000n, 'M']] as const;

/** On the table a word is short: 2.5M. The inspector writes every digit. */
export const shortAmount = (amount: bigint, tokenId: number): string => {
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

/** In a sentence: the whole number and hundredths; less than one is written to the sixth place. */
export const spokenAmount = (amount: bigint, tokenId: number): string => {
	const { symbol, decimals } = tokenOf(tokenId);
	const [digits = '', fraction = ''] = formatLedgerAmount(amount, { symbol, decimals }).split('.');
	const cut = fraction.slice(0, /[1-9]/.test(digits) ? 2 : 6).replace(/0+$/, '');
	return `${digits}${cut ? `.${cut}` : ''} ${symbol}`;
};

export const fullAmount = (amount: bigint, tokenId: number): string => `${formatLedgerAmount(amount, tokenOf(tokenId))} ${tokenOf(tokenId).symbol}`;

const LONGEST = { few: 34, crowd: 15 } as const;
const USUAL = 24;

export type Scale = { lengthPerMinor: Map<number, number>; longest: number };

/**
 * One scale for the whole recording, chosen so that the accounts whose money moves can be read.
 * An account far larger than those is drawn broken, and says so.
 */
export const scaleFor = (moments: readonly Replicas[], moving: ReadonlySet<string>, crowded: boolean): Scale => {
	const tokens = new Set<number>([1]);
	for (const replicas of moments) {
		for (const { state } of replicas.values()) {
			if (state?.reserves instanceof Map) for (const token of state.reserves.keys()) tokens.add(Number(token));
			for (const account of state?.accounts?.values() ?? []) for (const token of account.state.deltas.keys()) tokens.add(token);
		}
	}
	const natural = moneyScale([...tokens].map(tokenId => ({ tokenId, ...tokenOf(tokenId) })), 1, false);
	const lengths: number[] = [];
	for (const replicas of moments) {
		for (const [key, { entityId, state }] of replicas) {
			const holder = String(entityId || key.split(':')[0]).toLowerCase();
			for (const [peer, account] of state?.accounts ?? []) {
				if (moving.size > 0 && !moving.has([holder, peer].sort().join(':'))) continue;
				for (const [token, delta] of account.state.deltas) {
					const { left, right } = accountParts(deriveShown(delta, true), delta);
					const length = [...left, ...right].reduce((sum, { amount }) => sum + Number(amount), 0) * must(natural.get(token), 'scale');
					if (length > 0) lengths.push(length);
				}
			}
		}
	}
	const usual = lengths.sort((a, b) => a - b)[Math.floor(lengths.length * 0.75)] ?? FULL_LENGTH;
	return { lengthPerMinor: new Map([...natural].map(([token, length]) => [token, (length * USUAL) / usual])), longest: LONGEST[crowded ? 'crowd' : 'few'] };
};

