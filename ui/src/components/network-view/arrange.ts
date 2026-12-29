/** Where everybody stands: the busiest hub of a network in the middle, its people around it, other hubs behind. */

import type { Crowd } from './crowd';
import { must } from './must';

export type Spot = { x: number; y: number };
type Standing = { id: string; name: string; peers: readonly string[]; hub: boolean; network: string; /** Many people drawn as one. */ many?: boolean };

const PIECE = 13;
const BETWEEN_NETWORKS = 110;
/** Two networks one under the other, each with its title, leave each other a strip this much wider than high. */
const STRIP = 1.9;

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

/** `groupLast`: the group ends the fan instead of standing in its middle. */
const arrangeNetwork = (standing: readonly Standing[], reach: number, groupLast = false): Map<string, Spot> => {
	const spots = new Map<string, Spot>();
	// Without accounts nothing has to fit between them: they stand side by side.
	if (standing.length <= 6 && standing.every(({ peers }) => peers.length === 0)) return new Map(standing.map(({ id }, index) => [id, { x: (index - (standing.length - 1) / 2) * reach * 0.5, y: 0 }]));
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
	const open = others.length > 0 ? { from: 0.49, to: 1.01 } : { from: 0, to: 1 };
	const leaves = around(middle.leaves.length, reach, open.from, open.to);
	// The rest of the people hang in the middle of the fan, where there is room for their words.
	const people = middle.leaves.filter(({ many }) => !many);
	const before = groupLast ? people.length : Math.floor(people.length / 2);
	const row = [...people.slice(0, before), ...middle.leaves.filter(({ many }) => many), ...people.slice(before)];
	row.forEach(({ id }, index) => spots.set(id, must(leaves[index], 'place')));
	const behind = middle.leaves.length > 0 ? onArc(others.length, ringFor(middle.leaves.length, open.to - open.from, reach), 0.07, 0.42).reverse() : around(others.length, reach, 0, 1);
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

/** A table is wider than it is high: a narrow arrangement is drawn apart, so that words fit between its accounts. */
export const widened = (spots: ReadonlyMap<string, Spot>): Map<string, Spot> => {
	const { wide, high } = spanOf(spots);
	const by = Math.min(1.9, Math.max(1, (high * 1.8 - PIECE * 2) / Math.max(1, wide - PIECE * 2)));
	return new Map([...spots].map(([id, { x, y }]) => [id, { x: x * by, y }]));
};

type Account = readonly [string, string];

/** How often accounts run over each other or over a participant who has no part in them. */
export const tangles = (spots: ReadonlyMap<string, Spot>, accounts: readonly Account[]): number => {
	const lines = accounts.flatMap(([a, b]) => { const [from, to] = [spots.get(a), spots.get(b)]; return from && to ? [{ a, b, from, to }] : []; });
	const turn = (p: Spot, q: Spot, r: Spot): number => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
	let count = 0;
	lines.forEach((one, index) => {
		for (const other of lines.slice(index + 1)) {
			if (new Set([one.a, one.b, other.a, other.b]).size < 4) continue;
			if (turn(one.from, one.to, other.from) !== turn(one.from, one.to, other.to) && turn(other.from, other.to, one.from) !== turn(other.from, other.to, one.to)) count += 1;
		}
		const [dx, dy] = [one.to.x - one.from.x, one.to.y - one.from.y];
		for (const [id, { x, y }] of spots) {
			if (id === one.a || id === one.b) continue;
			const share = Math.min(1, Math.max(0, ((x - one.from.x) * dx + (y - one.from.y) * dy) / (dx * dx + dy * dy)));
			if (Math.hypot(one.from.x + dx * share - x, one.from.y + dy * share - y) < PIECE * 0.8) count += 2;
		}
	});
	return count;
};

/** Hubs at the corners; whoever banks with two of them stands between those two, whoever banks with one beyond it. */
const arrangeBetween = (standing: readonly Standing[], reach: number): Map<string, Spot> | null => {
	const hubs = standing.filter(({ hub }) => hub);
	if (hubs.length < 2) return null;
	const side = reach * 1.7;
	const corner = side / (2 * Math.sin(Math.PI / hubs.length));
	const spots = new Map(hubs.map(({ id }, index): [string, Spot] => {
		const angle = Math.PI * (hubs.length === 2 ? 1 : 0.5) + (index * Math.PI * 2) / hubs.length;
		return [id, { x: Math.cos(angle) * corner, y: Math.sin(angle) * corner }];
	}));
	const groups = new Map<string, Standing[]>();
	for (const member of standing) if (!member.hub) {
		if (member.peers.length > 2 || member.peers.length === 0 || member.peers.some(peer => !spots.has(peer))) return null;
		const key = [...member.peers].sort().join();
		groups.set(key, [...(groups.get(key) ?? []), member]);
	}
	for (const [key, members] of groups) {
		const [first, second] = key.split(',').map(id => spots.get(id));
		if (!first || members.length > 6) return null;
		members.forEach(({ id }, index) => {
			if (second) {
				const middle = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
				const outward = hubs.length === 2 ? 1 : Math.sign((first.y - second.y) * middle.x + (second.x - first.x) * middle.y) || 1;
				const away = (outward * (index % 2 === 0 ? 1 : -1) * reach * (0.55 + Math.floor(index / 2) * 0.5)) / side;
				spots.set(id, { x: middle.x + (first.y - second.y) * away, y: middle.y + (second.x - first.x) * away });
			} else {
				const angle = Math.atan2(first.y, first.x) + (index - (members.length - 1) / 2) * Math.min(0.75, 3.6 / members.length);
				spots.set(id, { x: first.x + Math.cos(angle) * reach, y: first.y + Math.sin(angle) * reach });
			}
		});
	}
	return spots;
};

const turnedBy = (spots: ReadonlyMap<string, Spot>): Map<string, Spot> => new Map([...spots].map(([id, { x, y }]) => [id, { x: y, y: -x }]));
const spanOf = (spots: ReadonlyMap<string, Spot>): { wide: number; high: number } => {
	const all = [...spots.values()];
	const span = (axis: 'x' | 'y'): number => Math.max(...all.map(spot => spot[axis])) - Math.min(...all.map(spot => spot[axis]));
	return { wide: span('x') + PIECE * 2, high: span('y') + PIECE * 2 };
};

/** The same numbers every time: a picture is not a throw of dice. */
const dice = (): (() => number) => { let seed = 7; return () => { seed = (seed * 48_271) % 2_147_483_647; return seed / 2_147_483_647; }; };

/** Moves the `loose` until no account runs across another one, everybody has room and the whole stays small. Below `lowest` is the fan of a busy hub. `room`: how much further apart than needed, for the words between them. */
const untangled = (spots: ReadonlyMap<string, Spot>, accounts: readonly Account[], loose: readonly string[], reach: number, aspect: number, lowest: number, room: number): Map<string, Spot> => {
	const ids = [...spots.keys()];
	const [xs, ys] = [[...spots.values()].map(({ x }) => x), [...spots.values()].map(({ y }) => y)];
	const free = loose.map(id => ids.indexOf(id));
	const moves = ids.map((_, index) => free.includes(index));
	const lines = accounts.map(([a, b]) => [ids.indexOf(a), ids.indexOf(b)] as const).filter(([a, b]) => a >= 0 && b >= 0);
	const mobile = lines.map(([a, b]) => Boolean(moves[a] || moves[b]));
	/** The accounts of a busy hub begin well away from it, so the others need more room there. */
	const further = ids.map((_, index) => (lines.filter(line => line.includes(index)).length > 10 ? reach * 0.6 : 0));
	const everybody = ids.map((_, index) => index);
	const swinging = lines.flatMap((_, index) => (mobile[index] ? [index] : []));
	const at = (index: number): Spot => ({ x: must(xs[index], 'x'), y: must(ys[index], 'y') });
	const turn = (p: Spot, q: Spot, r: Spot): number => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
	const short = (length: number, wanted: number): number => (length < wanted ? (wanted - length) ** 2 : 0);
	const cost = (): number => {
		const places = ids.map((_, index) => at(index));
		const spot = (index: number): Spot => must(places[index], 'place');
		let sum = Math.max((Math.max(...xs) - Math.min(...xs)) / aspect, Math.max(...ys) - Math.min(...ys)) * 3;
		for (const one of free) sum += short(spot(one).y, lowest) * 40;
		for (const one of free) places.forEach((to, other) => { if (other !== one) sum += short(Math.hypot(spot(one).x - to.x, spot(one).y - to.y), reach * (lines.length > 20 ? 0.95 : 0.62) * room); });
		lines.forEach(([a, b], index) => {
			const [from, to] = [spot(a), spot(b)];
			const [dx, dy] = [to.x - from.x, to.y - from.y];
			const length = Math.max(1e-6, Math.hypot(dx, dy));
			// About as long as any other account, neither squeezed nor drawn across the room.
			if (mobile[index]) { const more = (further[a] ?? 0) + (further[b] ?? 0); sum += short(length, reach * 0.8 * room + more) + short(reach * 1.5 * room + more, length) * 0.6; }
			for (const id of mobile[index] ? everybody : free) {
				if (id === a || id === b) continue;
				const { x, y } = spot(id);
				const share = Math.min(1, Math.max(0, ((x - from.x) * dx + (y - from.y) * dy) / length ** 2));
				const beside = Math.hypot(from.x + dx * share - x, from.y + dy * share - y);
				sum += short(beside, PIECE * 2.1) * 4 + (beside < PIECE * 0.8 ? 20_000 : 0);
			}
			// Every pair once; two accounts that both stay are no concern of the moves.
			for (const next of swinging) {
				if (next === index || (mobile[index] && next < index)) continue;
				const [c, d] = must(lines[next], 'line');
				const shared = a === c || a === d ? a : b === c || b === d ? b : -1;
				if (shared < 0) {
					if (turn(from, to, spot(c)) !== turn(from, to, spot(d)) && turn(spot(c), spot(d), from) !== turn(spot(c), spot(d), to)) sum += 10_000;
					continue;
				}
				// Two accounts of one participant that leave it the same way lie on each other.
				const [one, other] = [spot(shared === a ? b : a), spot(shared === c ? d : c)];
				const [px, py, qx, qy] = [one.x - spot(shared).x, one.y - spot(shared).y, other.x - spot(shared).x, other.y - spot(shared).y];
				const angle = Math.abs(Math.atan2(px * qy - py * qx, px * qx + py * qy));
				sum += short(angle * reach, reach * 0.35) * 4 + (angle < 0.12 ? 10_000 : 0);
			}
		});
		return sum;
	};
	const next = dice();
	const rounds = 14;
	const [startX, startY] = [[...xs], [...ys]];
	const { wide, high } = spanOf(spots);
	let [bestX, bestY, least] = [startX, startY, cost()];
	for (let round = 0; round < rounds; round += 1) {
		// Nothing runs across anything any more: a few more tries for the shape, no more.
		if (round >= (lines.length > 20 ? 3 : 8) && least < 10_000) break;
		// The first time from where they stand, then from anywhere.
		ids.forEach((_, index) => {
			const away = round > 0 && moves[index];
			xs[index] = must(startX[index], 'x') + (away ? (next() - 0.5) * wide : 0);
			ys[index] = must(startY[index], 'y') + (away ? (next() - 0.5) * high : 0);
		});
		let price = cost();
		for (let step = 0; step < 1_200; step += 1) {
			const heat = (1 - step / 1_200) ** 2;
			const index = must(free[Math.floor(next() * free.length)], 'loose');
			const { x, y } = at(index);
			xs[index] = x + (next() - 0.5) * (reach * 3 * heat + 4);
			ys[index] = y + (next() - 0.5) * (reach * 3 * heat + 4);
			const asked = cost();
			// While it is hot a worse place is taken now and then: the way out of a tangle leads through one.
			if (asked < price || next() < Math.exp((price - asked) / (4_000 * heat ** 2 + 0.01))) price = asked;
			else [xs[index], ys[index]] = [x, y];
			if (price < least) [bestX, bestY, least] = [[...xs], [...ys], price];
		}
	}
	return new Map(ids.map((id, index) => [id, { x: must(bestX[index], 'x'), y: must(bestY[index], 'y') }]));
};

/**
 * `aspect`: width by height of the room there is. Where there is more width than height the fan of a busy hub lies on its side, people left and
 * hubs right: one above the other they would be as small as the height makes them. A phone has no room for words left of the fan, so there its
 * group stands lowest.
 */
const arrangeBest = (standing: readonly Standing[], reach: number, aspect: number, tall: boolean): Map<string, Spot> =>
	aspect > 0.8 && isFan(standing) ? turnedBy(arrangeUpright(standing, reach, 1 / aspect, tall, tall)) : arrangeUpright(standing, reach, aspect, tall);
/** A crowd is read around its hub, as it was gathered, however few of it stand alone; a few are free to turn. */
const isFan = (standing: readonly Standing[]): boolean => standing.length > 12 || standing.some(({ many, peers }) => many && peers.length === 1);
const arrangeUpright = (standing: readonly Standing[], reach: number, aspect: number, tall: boolean, groupLast = false): Map<string, Spot> => {
	// Both ends are asked: the peers of a hub are people, not the group they are drawn as.
	const here = new Set(standing.map(({ id }) => id));
	const accounts = [...new Map(standing.flatMap(({ id, peers }) => peers.filter(peer => here.has(peer)).map((peer): [string, Account] => { const pair = [id, peer].sort() as [string, string]; return [pair.join(), pair]; }))).values()];
	const [usual, between] = [arrangeNetwork(standing, reach, groupLast), arrangeBetween(standing, reach)];
	const cost = (spots: ReadonlyMap<string, Spot>): number => { const { wide, high } = spanOf(spots); return tangles(spots, accounts) * 10_000 + Math.max(wide / aspect, high); };
	const fan = isFan(standing);
	const choices = fan ? [usual] : [usual, turnedBy(usual), ...(between ? [between, turnedBy(between)] : [])];
	const best = choices.reduce((chosen, next) => (cost(next) < cost(chosen) - 1 ? next : chosen));
	if (tangles(best, accounts) === 0) return best;
	// People with one account stay around their hub; whoever has several may move.
	// The hub in the middle of a fan stays there, wherever the list names it.
	const isMiddle = (id: string): boolean => { const spot = best.get(id); return fan && spot?.x === 0 && spot.y === 0; };
	const loose = standing.filter(({ id, peers }) => (!fan || peers.length > 1) && !isMiddle(id)).map(({ id }) => id);
	return loose.length > 1 && loose.length <= 10 ? untangled(best, accounts, loose, reach, aspect, fan ? reach * 0.3 : -Infinity, !fan ? 1 : tall ? 1.2 : 1.12) : best;
};

/** Networks beside each other, or on a narrow screen one under the other. */
const inRow = (networks: ReadonlyArray<ReadonlyMap<string, Spot>>, tall: boolean): Map<string, Spot> => {
	const placed = new Map<string, Spot>();
	let edge = 0;
	for (const spots of networks) {
		// Growing away from the first network: to the right, or down with the Depository of the next one between.
		const along = [...spots.values()].map(({ x, y }) => (tall ? -y : x));
		const across = [...spots.values()].map(({ x, y }) => (tall ? x : y));
		// They share a middle, whichever way they follow each other.
		const middle = networks.length === 1 ? 0 : (Math.min(...across) + Math.max(...across)) / 2;
		const shift = placed.size === 0 ? 0 : edge + BETWEEN_NETWORKS * (!tall ? 1 : spots.size > 8 || placed.size > 8 ? 1.78 : 1.5) - Math.min(...along);
		for (const [id, { x, y }] of spots) placed.set(id, tall ? { x: x - middle, y: y - shift } : { x: x + shift, y: y - middle });
		edge = Math.max(...along) + shift;
	}
	return placed;
};

/** `reach`: room between the middles of two neighbours, for the longest account between them. `tall`: networks one under the other. */
export const arrange = ({ alone, piles }: Crowd, reach: number, tall: boolean, nameOf: (name: string) => string): Map<string, Spot> => {
	const standing: Standing[] = [...alone.map(member => ({ ...member, name: nameOf(member.name) })), ...piles.map(pile => ({ ...pile, name: pile.id, hub: false, many: true }))];
	const networks = [...new Set(standing.map(({ network }) => network))]
		.map((network, _, all) => arrangeBest(standing.filter(member => member.network === network), reach, tall ? (all.length > 1 ? STRIP : 0.7) : 1.8 / all.length, tall))
		.sort((a, b) => b.size - a.size);
	const laid = inRow(networks, tall);
	// Whoever stands on two networks looks across at itself: a network is mirrored where that brings the two closer.
	const twins = standing.filter(({ hub }) => !hub).flatMap((one, index, people) => people.slice(index + 1)
		.filter(other => other.name === one.name && other.network !== one.network).map(other => [one.id, other.id] as const));
	if (twins.length === 0) return laid;
	const apart = (spots: ReadonlyMap<string, Spot>): number => twins.reduce((sum, [one, other]) => {
		const [from, to] = [must(spots.get(one), 'twin'), must(spots.get(other), 'twin')];
		return sum + Math.hypot(from.x - to.x, from.y - to.y);
	}, 0);
	return networks.reduce((best, _, index) => {
		// The fan of a busy hub stays below it.
		const flips = networks[index] && networks[index].size > 12 ? [[-1, 1]] : [[-1, 1], [1, -1], [-1, -1]];
		const now = networks[index];
		if (!now) return best;
		for (const [across = 1, up = 1] of flips) {
			const before = networks[index];
			networks[index] = new Map([...now].map(([id, { x, y }]) => [id, { x: x * across, y: y * up }]));
			const next = inRow(networks, tall);
			if (apart(next) < apart(best) - 1) best = next;
			else networks[index] = must(before, 'network');
		}
		return best;
	}, laid);
};

/**
 * How far each network moves so that, seen from another side of the table, they stand beside each other again
 * and not one behind the other. `turns`: quarter turns of the viewer round the table, against the clock; half of one is a corner.
 */
export const besideFrom = (turns: number, standees: ReadonlyArray<{ network: string; spot: Spot }>, tall: boolean): Map<string, Spot> => {
	const names = [...new Set(standees.map(({ network }) => network))];
	const still = new Map(names.map((name): [string, Spot] => [name, { x: 0, y: 0 }]));
	if (names.length < 2) return still;
	if (turns % 4 === 0) {
		if (tall) return still;
		// Whoever has come so far stands in the middle of its ground; it moves over when others come.
		return new Map(names.map((name): [string, Spot] => {
			const ys = standees.filter(({ network }) => network === name).map(({ spot }) => spot.y);
			return [name, { x: 0, y: -(Math.min(...ys) + Math.max(...ys)) / 2 }];
		}));
	}
	const [cos, sin] = [Math.cos((turns * Math.PI) / 2), Math.sin((turns * Math.PI) / 2)];
	/** From a corner a ground shows its own corners, so they need the room. */
	const cornersOf = (spots: readonly Spot[]): Spot[] => {
		const [xs, ys] = [spots.map(({ x }) => x), spots.map(({ y }) => y)];
		return [Math.min(...xs), Math.max(...xs)].flatMap(x => [Math.min(...ys), Math.max(...ys)].map(y => ({ x, y })));
	};
	// What is right and what is up for whoever looks from there.
	const seen = ({ x, y }: Spot): Spot => ({ x: x * cos + y * sin, y: y * cos - x * sin });
	const rows = names.map(name => {
		const spots = standees.filter(({ network }) => network === name).map(({ spot }) => spot);
		return new Map((turns % 1 === 0 ? spots : cornersOf(spots)).map((spot, index): [string, Spot] => [`${name}|${index}`, seen(spot)]));
	});
	const placed = inRow(rows, tall);
	return new Map(rows.map((row, index): [string, Spot] => {
		const [id, was] = must([...row][0], 'first');
		const now = must(placed.get(id), 'placed');
		const [right, up] = [now.x - was.x, now.y - was.y];
		return [must(names[index], 'network'), { x: right * cos - up * sin, y: right * sin + up * cos }];
	}));
};
