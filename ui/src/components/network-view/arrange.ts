/** Where everybody stands: the busiest hub of a network in the middle, its people around it, other hubs behind. */

import type { Crowd } from './crowd';
import { must } from './must';

export type Spot = { x: number; y: number };
type Standing = { id: string; name: string; peers: readonly string[]; hub: boolean; network: string };

const PIECE = 13;
const BETWEEN_NETWORKS = 46;

/** Points on an arc, evenly, `from` and `to` in turns counted from the right, against the clock. */
const onArc = (count: number, radius: number, from: number, to: number): Spot[] => Array.from({ length: count }, (_, index) => {
	const angle = (from + ((to - from) * (index + 0.5)) / count) * Math.PI * 2;
	return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
});

/** So much of the ring a row of money needs where it is closest to the hub. */
const LANE = 6.2;
/** A ring wide enough for every account on it to lie free of its neighbours. */
const ringFor = (count: number, turn: number, reach: number): number => Math.max(reach, 2 * ((count * LANE) / (turn * Math.PI * 2) + reach / 4));
const around = (count: number, reach: number, from: number, to: number): Spot[] => onArc(count, ringFor(count, to - from, reach), from, to);

const arrangeNetwork = (standing: readonly Standing[], reach: number): Map<string, Spot> => {
	const spots = new Map<string, Spot>();
	const here = new Set(standing.map(({ id }) => id));
	const leavesOf = (hub: string): Standing[] => standing.filter(({ peers, hub: isHub }) => !isHub && peers.length === 1 && peers[0] === hub);
	const [middle, ...others] = standing.filter(member => member.hub || member.peers.length !== 1 || !here.has(member.peers[0] ?? ''))
		.map(member => ({ member, leaves: leavesOf(member.id) }))
		.sort((a, b) => b.leaves.length - a.leaves.length || Number(b.member.hub) - Number(a.member.hub) || b.member.peers.length - a.member.peers.length || (a.member.name < b.member.name ? -1 : 1));
	if (!middle) {
		// Two participants with one account between them have no middle.
		standing.forEach(({ id }, index) => spots.set(id, { x: (index - (standing.length - 1) / 2) * reach, y: 0 }));
		return spots;
	}
	spots.set(middle.member.id, { x: 0, y: 0 });
	const open = others.length > 0 ? { from: 0.46, to: 1.04 } : { from: 0, to: 1 };
	const leaves = around(middle.leaves.length, reach, open.from, open.to);
	middle.leaves.forEach(({ id }, index) => spots.set(id, must(leaves[index], 'place')));
	const behind = middle.leaves.length > 0 ? onArc(others.length, ringFor(middle.leaves.length, open.to - open.from, reach), 0.06, 0.44).reverse() : around(others.length, reach, 0, 1);
	others.forEach(({ member, leaves: own }, index) => {
		const spot = must(behind[index], 'place');
		spots.set(member.id, spot);
		const away = Math.atan2(spot.y, spot.x) / (Math.PI * 2);
		around(own.length, reach, away - 0.25, away + 0.25).forEach((leaf, at) => spots.set(must(own[at], 'leaf').id, { x: spot.x + leaf.x, y: spot.y + leaf.y }));
	});
	return spots;
};

/**
 * Places the author of a scenario gave, moved apart until every piece and every account has its room:
 * first along the rows, only as far as needed, then the rows from each other.
 */
export const spreadOut = (spots: ReadonlyMap<string, Spot>, accounts: ReadonlyArray<readonly [string, string]>, reach: number): Map<string, Spot> => {
	const all = [...spots.values()];
	const tall = Math.max(...all.map(({ y }) => y)) - Math.min(...all.map(({ y }) => y));
	const level = (from: Spot, to: Spot): boolean => Math.abs(from.y - to.y) <= tall * 0.05;
	const apart = (from: Spot, to: Spot, room: number): number => (from.x === to.x ? 0 : room / Math.abs(from.x - to.x));
	const lines = accounts.flatMap(([first, second]): Array<[Spot, Spot]> => {
		const [from, to] = [spots.get(first), spots.get(second)];
		return from && to ? [[from, to]] : [];
	});
	const wide = Math.max(
		...all.flatMap((from, index) => all.slice(index + 1).filter(to => level(from, to)).map(to => apart(from, to, PIECE * (all.length > 6 ? 2 : 4.2)))),
		...lines.filter(([from, to]) => level(from, to)).map(([from, to]) => apart(from, to, reach)), 0,
	) || 1;
	const high = Math.max(0, ...lines.filter(([from, to]) => !level(from, to)).map(([from, to]) =>
		Math.sqrt(Math.max(0, reach ** 2 - (wide * (from.x - to.x)) ** 2)) / Math.abs(from.y - to.y))) || wide;
	return new Map([...spots].map(([id, { x, y }]) => [id, { x: x * wide, y: y * high }]));
};

/** `reach`: room between the middles of two neighbours, for the longest account between them. `tall`: networks one under the other. */
export const arrange = ({ alone, piles }: Crowd, reach: number, tall: boolean): Map<string, Spot> => {
	const standing: Standing[] = [...alone, ...piles.map(pile => ({ ...pile, name: pile.id, hub: false }))];
	const networks = [...new Set(standing.map(({ network }) => network))]
		.map(network => arrangeNetwork(standing.filter(member => member.network === network), reach))
		.sort((a, b) => b.size - a.size);
	const placed = new Map<string, Spot>();
	let edge = 0;
	for (const spots of networks) {
		// Growing away from the first network: to the right, or down with the Depository of the next one between.
		const along = [...spots.values()].map(({ x, y }) => (tall ? -y : x));
		const middle = tall ? ([...spots.values()].reduce((sum, { x }) => sum + x, 0)) / spots.size : 0;
		const shift = placed.size === 0 ? 0 : edge + BETWEEN_NETWORKS * (tall ? 2 : 1) - Math.min(...along);
		for (const [id, { x, y }] of spots) placed.set(id, tall ? { x: x - middle, y: y - shift } : { x: x + shift, y });
		edge = Math.max(...along) + shift;
	}
	return placed;
};
