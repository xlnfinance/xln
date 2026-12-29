/** Shared measurement helpers for Account bars (extracted from scene.ts). */

import type { AccountPart } from '@xln/frontend/lib/network3d/model/accountParts';
import { must } from './must';

/** One glass for everybody: the same money fills it as far, whoever holds it. */
export const BALL_RADIUS = { person: 4.6, crowd: 4.6, hub: 4.6 } as const;
/** A hub wears a ring this much wider than its ball. */
export const HUB_RING = 1.42;
/** Between a ball and the glass of its account. */
export const CLEARANCE = 4;

export type Measured = {
	part: AccountPart;
	length: number;
	cut: boolean;
	/** Unused credit longer than its room: the legend says so. */
	short?: boolean;
};

/**
 * How long an amount is drawn, by its true length. Short ones are drawn longer than they are, the shortest most: so they
 * are seen, more is still longer than less, and the same amount is as long in a debt as in an account.
 */
export const lengthOf = (real: number, least: number): number => {
	const short = least * 1.6;
	return real <= 0 ? 0 : real >= short ? real : Math.max(Math.sqrt(real * short), least * 0.12);
};

/**
 * An account is a slider between its balls. Money and unused credit keep one scale; credit longer than the room is cut to
 * it, each side by its share. Money that is too long for the room is cut to one common length and says so.
 */
export const fitRow = (parts: readonly AccountPart[], scale: number, room: number, least = 0): Measured[] => {
	const isGlass = ({ kind, held }: AccountPart): boolean => kind === 'credit' && !held;
	const lengths = parts.map(({ amount }) => lengthOf(Number(amount) * scale, least));
	const sumOfLengths = (from: readonly number[], glass: boolean): number =>
		from.reduce((sum, length, index) => (isGlass(must(parts[index], 'part')) === glass ? sum + length : sum), 0);
	const money = lengths.filter((_, index) => !isGlass(must(parts[index], 'part'))).sort((a, b) => a - b);
	// Of unused credit at least so much is seen, however long the money beside it is.
	let left = room - lengths.reduce((sum, length, index) => sum + (isGlass(must(parts[index], 'part')) ? Math.min(length, least) : 0), 0);
	let limit = Infinity;
	if (money.reduce((sum, length) => sum + length, 0) > left) {
		for (const [index, length] of money.entries()) {
			limit = left / (money.length - index);
			if (length > limit) break;
			left -= length;
		}
	}
	const drawn = lengths.map((length, index) => (isGlass(must(parts[index], 'part')) ? length : Math.min(length, limit)));
	const share = Math.min(1, Math.max(0, room - sumOfLengths(drawn, false)) / Math.max(1e-9, sumOfLengths(drawn, true)));
	return parts.map((part, index) => {
		const length = must(drawn[index], 'length');
		return isGlass(part)
			? { part, length: length * share, cut: false, ...(share < 0.999 ? { short: true } : {}) }
			: { part, length, cut: must(lengths[index], 'length') > limit * 1.0001 };
	});
};
