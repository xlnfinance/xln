/** From money and places to balls, sliders and words: a pure function, so the picture holds nothing the state does not. */

import { reservesOf } from './sums';
import { accountParts, type AccountPart } from '@xln/frontend/lib/network3d/model/accountParts';
import { graphReserveValue } from '@xln/frontend/lib/view/panels/graph3d/graph3d-helpers';
import { collectGraphDebtEdges } from '@xln/frontend/lib/view/panels/graph3d/presentation/graph3d-debts';
import { deriveShown, type Replicas } from './crowd';
import type { Spot } from './arrange';
import type { Theme } from './look';
import { barWorth, type Amounts } from './money';
import { must } from './must';

export type ReserveShape = 'ingots' | 'sphere' | 'stick';
export type Standee = { id: string; name: string; look: 'person' | 'hub' | 'crowd'; spot: Spot; network: string };

export type Scene = {
	amounts: Amounts;
	/** Another recording or another arrangement is another table: nothing glides between them. */
	key: string;
	theme: Theme;
	reserves: ReserveShape;
	bars: 'close' | 'spread';
	standees: readonly Standee[];
	/** Seen from another side than the front: which side of a ground is its top is not known here. */
	turned?: boolean;
	replicas: Replicas;
	/** One scale for all money: length per minor unit, by token. */
	lengthPerMinor: ReadonlyMap<number, number>;
	/** Currencies of which there is so little that they have a scale of their own. */
	ownScale: ReadonlySet<number>;
	reserveToken: number;
	/** The largest reserve of the whole recording: it fills a ball. */
	fullReserve: bigint;
	crowded: boolean;
	/** Many on a narrow screen: a hub's reserve is the ball in it, not a line under its name. */
	tight: boolean;
	/** A narrow screen: an amount has a line of its own. */
	narrow: boolean;
	/** What the step is about; empty when it is about nothing in particular. */
	about: ReadonlySet<string>;
	/** Selection, pointer, disagreement. */
	marks: ReadonlyMap<string, readonly number[]>;
	/** Accounts whose amounts are written out. */
	speaks: ReadonlySet<string>;
	/** Accounts that only say how much money is in them. */
	tagged: ReadonlySet<string>;
	/** One person on two networks, both of them in this step. */
	links: ReadonlyArray<readonly [string, string]>;
	/** Of these, the accounts that also say how much credit is unused. */
	asked: ReadonlySet<string>;
	/** Whose names are written; a crowd's are not. */
	named: ReadonlySet<string>;
	/** A line under a name: what the step brought. */
	notes: ReadonlyMap<string, string>;
	/** What the step did to an account, in a few words, where no amount says it. */
	news: ReadonlyMap<string, string>;
	/** For a participant with a board: one entry for each member, true if it has the newest state. */
	boards: ReadonlyMap<string, readonly boolean[]>;
};

/** One glass for everybody: the same money fills it as far, whoever holds it. */
export const BALL_RADIUS = { person: 4.6, crowd: 4.6, hub: 4.6 } as const;
/** A hub wears a ring this much wider than its ball. */
export const HUB_RING = 1.42;
/** In a column a reserve is this wide, by the ball. */
export const COLUMN = 0.6;
const TUBE_RADIUS = { few: 1.75, crowd: 1.55, onPhone: 2 } as const;
const thickIn = ({ crowded, tight }: Pick<Scene, 'crowded' | 'tight'>): number => TUBE_RADIUS[tight ? 'onPhone' : crowded ? 'crowd' : 'few'];
/** From the middle of one row to the next, in radii. */
const ROW = 3.7;
/** The one account of a whole group is so much thicker than a person's beside it. */
const OF_MANY = 1.8;
const SMALLEST = 0.02;
/** Shorter than this, in radii, money could not be seen at all. */
const LEAST = 2;
/** Between a ball and the glass of its account. */
export const CLEARANCE = 4;
/** Accounts of a busy hub begin where they no longer touch each other. */
export const FAN = 10;
/** Said beside a bar that has a scale of its own. */
const LARGER = 'Bar enlarged ';
/** Less than one part in so many of the money in an account is written without weight: thirty cents beside 300,000. */
const SPEAKS_UP = 1000n;
/** The trace of a closed account. */
const [DASH, GAP] = [1.8, 2.2];
/** A debt is never so short that it looks like a ball, in radii. */
const SHORTEST_DEBT = 1.1;

export type Tone = 'ink' | 'plain' | 'quiet' | 'secured' | 'owed' | 'hold' | 'debt';
export type Line = { text: string; tone: Tone; /** Said before it; a line of its own where there is little room. */ who?: string; /** Said after it, likewise. */ how?: string; strong?: boolean; /** A little away from the line above: it is about somebody else. */ apart?: boolean };
export type Word = {
	id: string;
	lines: Line[];
	/** The middle of what the words are about, and its size in the world. */
	at: Spot; reach: number;
	/** For an account: which way it runs, so that its words stand beside it, and on which side of it. */
	along?: Spot;
	side?: 1 | -1;
	/** For a network: the edges of its ground; it is named above the highest. */
	edges?: Spot[];
	/** How long the account is: its words may slide along it. */
	span?: number;
	/** It speaks of one part of its account: a short line leads there. */
	points?: boolean;
	/** Not what the step is about. */
	aside?: boolean;
	/** Written on the line it names, not beside it. */
	on?: boolean;
	/** Smaller is written first. A name is always written; other words give way. */
	rank: number;
};
export type Ball = { id: string; look: Standee['look']; at: Spot; radius: number; /** Of a hub: its ring. */ ring: number; /** Of a busy hub: the disc from whose edge its accounts begin, else 0. */ disc: number; /** 0…1 of the largest reserve. */ reserve: number; /** The same in bars. */ bars: number; marks: readonly number[]; board: readonly boolean[]; };
/** `run`: from where to where money and credit follow each other without a gap; only there their ends are round. */
export type TubePart = { kind: AccountPart['kind'] | 'empty' | 'gap'; held: boolean; from: number; to: number; cut: boolean; run: readonly [number, number] };
export type Tube = {
	id: string; account: string; from: Spot; to: Spot;
	/** Distance from the middle of the first ball to the middle of the tube, and aside from the line between the balls. */
	middle: number; aside: number; radius: number; half: number; /** Its unused credit is longer than its room. */ short?: boolean;
	parts: TubePart[];
	/** The balance between the two, from the middle of the tube. */
	knob: number | null;
	disputed: boolean; debt: boolean; /** How far it steps back, 0…1: furthest in a crowd. */ dim: number; marks: readonly number[];
};
/** One dash of the trace of a closed account, or of the line between two halves of a swap. */
export type Rail = { id: string; from: Spot; to: Spot; aside: number; start: number; end: number; radius: number };
export type Plate = { name: string; x: number; y: number; width: number; depth: number };
/** Everybody stands one under the other. */
export const isPillar = (balls: readonly Ball[]): boolean => balls.length > 1 && Math.max(...balls.map(({ at }) => at.x)) - Math.min(...balls.map(({ at }) => at.x)) < 1;
export type Picture = { balls: Ball[]; tubes: Tube[]; rails: Rail[]; plates: Plate[]; words: Word[]; /** Money of two scales is drawn. */ scales: boolean };

/** Glass without money or credit, or the space between two ends. */
export const isOpen = ({ kind }: Pick<TubePart, 'kind'>): boolean => kind === 'empty' || kind === 'gap';

type Measured = { part: AccountPart; length: number; cut: boolean; /** Unused credit longer than its room: the legend says so. */ short?: boolean };
type Filling = { kind: TubePart['kind']; held: boolean; cut: boolean; length: number };
const emptyFor = (length: number): Filling => ({ kind: 'empty', held: false, cut: false, length });

/**
 * How long an amount is drawn, by its true length. Short ones are drawn longer than they are, the shortest most: so they
 * are seen, more is still longer than less, and the same amount is as long in a debt as in an account.
 */
export const lengthOf = (real: number, least: number): number => {
	const short = least * 1.6;
	return real <= 0 ? 0 : real >= short ? real : Math.max(Math.sqrt(real * short), least * 0.12);
};

/** Lays what is in an account into its glass, from one end to the other. */
const laid = (fillings: readonly Filling[], half: number): TubePart[] => {
	const filled = fillings.filter(({ length }) => length > 0);
	let edge = -half;
	const parts = filled.map(({ kind, held, cut, length }) => ({ kind, held, cut, from: edge, to: (edge += length) }));
	return parts.map((part, index): TubePart => {
		if (isOpen(part)) return { ...part, run: [part.from, part.to] };
		const [before, after] = [parts.slice(0, index).findLast(isOpen), parts.slice(index).find(isOpen)];
		// The last part ends where the glass does: rounding must not leave a slit there.
		return { ...part, from: index === 0 ? -half - 1 : part.from, to: index === parts.length - 1 ? half + 1 : part.to, run: [before?.to ?? -half, after?.from ?? half] };
	});
};

/**
 * An account is a slider between its balls. Money and unused credit keep one scale; credit longer than the room is cut to
 * it, each side by its share. Money that is too long for the room is cut to one common length and says so.
 */
export const fitRow = (parts: readonly AccountPart[], scale: number, room: number, least = 0): Measured[] => {
	const isGlass = ({ kind, held }: AccountPart): boolean => kind === 'credit' && !held;
	const lengths = parts.map(({ amount }) => lengthOf(Number(amount) * scale, least));
	const sumOfLengths = (from: readonly number[], glass: boolean): number => from.reduce((sum, length, index) => (isGlass(must(parts[index], 'part')) === glass ? sum + length : sum), 0);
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
		return isGlass(part) ? { part, length: length * share, cut: false, ...(share < 0.999 ? { short: true } : {}) } : { part, length, cut: must(lengths[index], 'length') > limit * 1.0001 };
	});
};

/** One of this is as long as so many of the first currency. */
const asLongAs = ({ lengthPerMinor, reserveToken, amounts }: Scene, token: number): string => {
	const longOf = (id: number): number => must(lengthPerMinor.get(id), 'scale') * 10 ** amounts.tokenOf(id).decimals;
	return `${Number((longOf(token) / longOf(reserveToken)).toPrecision(2)).toLocaleString('en-US')}`;
};

type Account = { id: string; left: Standee; right: Standee; deltas: ReadonlyMap<number, Parameters<typeof deriveShown>[0]>; disputed: boolean; /** Its dispute is over: nothing can be paid in it any more. */ closed: boolean };

const accountsOf = (scene: Scene, replicas: Replicas): Account[] => {
	const standing = new Map(scene.standees.map(standee => [standee.id, standee]));
	const accounts = new Map<string, Account>();
	for (const [key, replica] of replicas) {
		const holder = standing.get(String(replica.entityId || key.split(':')[0]).toLowerCase());
		for (const [peerId, account] of holder ? replica.state?.accounts ?? [] : []) {
			const peer = standing.get(String(peerId).toLowerCase());
			if (!holder || !peer) continue;
			const [left, right] = holder.id < peer.id ? [holder, peer] : [peer, holder];
			const id = `${left.id}:${right.id}`;
			const known = accounts.get(id);
			const [disputed, closed] = [Boolean(account.activeDispute), account.status === 'disputed' && !account.activeDispute];
			if (known) { known.disputed ||= disputed; known.closed ||= closed; } else accounts.set(id, { id, left, right, deltas: account.state.deltas, disputed, closed });
		}
	}
	return [...accounts.values()];
};

const sumOf = (parts: readonly AccountPart[], wanted: (part: AccountPart) => boolean): bigint => parts.filter(wanted).reduce((sum, { amount }) => sum + amount, 0n);

/** Everything an account has to say, on one card: nothing about it stands anywhere else. */
const accountLines = ({ shortAmount, unlimited }: Amounts, left: Standee, right: Standee, token: number, parts: readonly AccountPart[], whole: boolean, narrow: boolean, all = sumOf(parts, ({ kind }) => kind !== 'credit')): Line[] => {
	const amount = (minor: bigint): string => shortAmount(minor, token);
	const money = (['left', 'right'] as const).flatMap((side): Line[] => {
		const [own, other] = side === 'left' ? [left, right] : [right, left];
		const secured = sumOf(parts, part => part.side === side && part.kind === 'collateral' && !part.held);
		const owed = sumOf(parts, part => part.side === side && part.kind === 'owed' && !part.held);
		return [
			...(owed > 0n ? [{ text: `${other.name} owes ${own.name}${secured > 0n ? ` ${amount(secured + owed)}` : ''}`, tone: 'ink' as const, strong: true }] : []),
			...(secured > 0n ? (owed > 0n ? [`${amount(secured)} secured`] : narrow ? [`${own.name}, secured`, amount(secured)] : [`${own.name} has ${amount(secured)} secured`]).map((text, index): Line => ({ text, tone: 'secured', strong: secured * SPEAKS_UP > all, ...(narrow && side === 'right' && index === 0 ? { apart: true } : {}) })) : []),
			// Glass on somebody's own side of the balance is what they may still borrow.
			...(whole && secured > 0n && own.look !== 'hub' && sumOf(parts, part => part.side === side && part.kind === 'credit' && !part.held) > 0n ? [{ text: `and may borrow ${amount(sumOf(parts, part => part.side === side && part.kind === 'credit' && !part.held))}`, tone: 'plain' as const }] : []),
			...(owed > 0n ? [{ text: `${amount(owed)} unsecured`, tone: 'owed' as const, strong: true }] : []),
		];
	});
	const held = sumOf(parts, ({ held: onHold }) => onHold);
	const lines = [...money, ...(held > 0n ? [{ text: `${amount(held)} on hold`, tone: 'hold' as const, strong: true }] : [])];
	if (lines.length > 0) return lines;
	const room = (side: AccountPart['side']): bigint => sumOf(parts, part => part.side === side);
	const [first, second] = [room('left'), room('right')];
	if (first + second === 0n) return [];
	if (unlimited(first + second, token)) return [{ text: 'No limit in practice', tone: 'quiet' }];
	return [{ text: first === second ? `${amount(first)} credit each way` : `${amount(first + second)} unused credit`, tone: 'quiet' }];
};

/** Only how much and whose, in the colour of what it is: for the accounts beside the one in question. */
const amountLines = ({ shortAmount }: Amounts, left: Standee, right: Standee, token: number, parts: readonly AccountPart[]): Line[] => ([
	['secured', part => part.kind === 'collateral' && !part.held], ['owed', part => part.kind === 'owed' && !part.held], ['hold', part => part.held],
] as const satisfies ReadonlyArray<readonly [Tone, (part: AccountPart) => boolean]>).flatMap(([tone, wanted]): Line[] => {
	if (tone === 'hold') { const sum = sumOf(parts, wanted); return sum > 0n ? [{ text: `${shortAmount(sum, token)} on hold`, tone }] : []; }
	return ([['left', left], ['right', right]] as const).flatMap(([side, owner]): Line[] => {
		const sum = sumOf(parts, part => part.side === side && wanted(part));
		return sum > 0n ? [{ text: tone === 'owed' ? `${(owner === left ? right : left).name} owes ${owner.name} ${shortAmount(sum, token)}` : `${owner.name} ${shortAmount(sum, token)}`, tone }] : [];
	});
});

/** A figure for every colour of a bar beside the one in question, and who owes it: whom, the other end shows. Without money, which currency it is in. */
const figuresOf = ({ shortAmount, tokenOf }: Amounts, left: Standee, right: Standee, token: number, parts: readonly AccountPart[]): Line[] => {
	const money = ([['left', right], ['right', left]] as const).flatMap(([side, debtor]): Line[] => (['collateral', 'owed'] as const).flatMap((kind): Line[] => {
		const sum = sumOf(parts, part => part.side === side && part.kind === kind && !part.held);
		return sum > 0n ? [kind === 'owed' ? { who: `${debtor.name} owes `, text: shortAmount(sum, token), tone: 'owed' } : { text: shortAmount(sum, token), how: ' secured', tone: 'secured' }] : [];
	}));
	const held = sumOf(parts, part => part.held);
	const lines = [...money, ...(held > 0n ? [{ text: shortAmount(held, token), how: ' on hold', tone: 'hold' as const }] : [])];
	return lines.length > 0 ? lines : [{ text: tokenOf(token).symbol, tone: 'quiet' }];
};

const between = (from: Spot, to: Spot, share: number): Spot => ({ x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });

/** Where the room of an account begins: a hub's ring is a part of the hub. */
const bodyOf = ({ look }: Standee): number => BALL_RADIUS[look] * (look === 'hub' ? HUB_RING : 1);

const drawAccounts = (scene: Scene, replicas: Replicas, isAbout: (id: string) => boolean): Pick<Picture, 'tubes' | 'rails' | 'words'> & { owes: ReadonlyMap<string, bigint>; claims: ReadonlyMap<string, bigint>; collars: ReadonlyMap<string, number> } => {
	const { shortAmount, tokenOf } = scene.amounts;
	const tubes: Tube[] = [];
	const rails: Rail[] = [];
	const words: Word[] = [];
	/** What everybody owes without security, in the currency of the reserves. */
	const owes = new Map<string, bigint>();
	/** And what everybody is owed. */
	const claims = new Map<string, bigint>();
	const debts = collectGraphDebtEdges(replicas).map(debt => ({ ...debt, id: [debt.debtorId, debt.creditorId].sort().join(':') }));
	const standing = new Map(scene.standees.map(standee => [standee.id, standee]));
	const accounts = accountsOf(scene, replicas);
	/** With one currency on the table nobody has to ask which one a bar is in. */
	const several = new Set(accounts.flatMap(({ deltas }) => [...deltas].filter(([, delta]) => { const { left, right } = accountParts(deriveShown(delta, true), delta); return [...left, ...right].some(({ kind, held }) => held || kind !== 'credit'); }).map(([token]) => token))).size > 1;
	const known = new Set(accounts.map(({ id }) => id));
	// A debt can outlive the account it comes from.
	for (const { id } of debts) {
		const [left, right] = id.split(':').map(end => standing.get(end));
		if (!known.has(id) && left && right) { known.add(id); accounts.push({ id, left, right, deltas: new Map(), disputed: false, closed: false }); }
	}
	const many = new Map<string, number>();
	for (const { left, right } of accounts) for (const { id } of [left, right]) many.set(id, (many.get(id) ?? 0) + 1);
	const clearOf = (standee: Standee): number => { const count = many.get(standee.id) ?? 0; return count <= FAN ? 0 : Math.max(0, (count * thickIn(scene) * 2.2) / Math.PI - bodyOf(standee) - CLEARANCE); };
	// A hub with many accounts is as wide as the circle they begin on.
	const collars = new Map(accounts.flatMap(({ left, right }) => [left, right]).filter(standee => clearOf(standee) > 0).map(standee => [standee.id, bodyOf(standee) + clearOf(standee)]));
	for (const { id, left, right, deltas, disputed, closed } of accounts) {
		const [from, to] = [left.spot, right.spot];
		const distance = Math.hypot(to.x - from.x, to.y - from.y);
		const [start, end] = [bodyOf(left) + Math.min(distance * 0.4, clearOf(left)), distance - bodyOf(right) - Math.min(distance * 0.4, clearOf(right))];
		const room = Math.max(1, end - start - CLEARANCE * 2);
		const thick = thickIn(scene);
		const all = [...deltas].sort(([a], [b]) => a - b).flatMap(([token, delta]) => {
			const row = accountParts(deriveShown(delta, true), delta);
			const parts = [...row.left, ...row.right];
			// The account of many people is longer than any one's: it is shown whole and smaller, so its parts keep their proportions.
			const whole = left.look === 'crowd' || right.look === 'crowd' ? room / Math.max(1, Number(sumOf(parts, () => true))) : Infinity;
			const scale = Math.min(must(scene.lengthPerMinor.get(token), 'scale'), whole);
			if (token === scene.reserveToken) for (const { side, kind, amount, held } of parts) if (kind === 'owed' && !held) { const [debtor, creditor] = side === 'left' ? [right.id, left.id] : [left.id, right.id]; owes.set(debtor, (owes.get(debtor) ?? 0n) + amount); claims.set(creditor, (claims.get(creditor) ?? 0n) + amount); }
			// On a smaller scale than everybody else its money is shortened too.
			const measured = fitRow(parts, scale, room, LEAST * thick).map(row => (whole < must(scene.lengthPerMinor.get(token), 'scale') && (row.part.held || row.part.kind !== 'credit') ? { ...row, cut: true } : row));
			const total = parts.length === 0 ? 0 : measured.reduce((sum, { length }) => sum + length, 0);
			return total < SMALLEST ? [] : [{ token, parts, measured, total }];
		});
		// Empty glass is drawn once: a second currency gets its own when there is money in it. The figures list them all.
		const filled = all.filter(({ parts }) => parts.some(({ kind, held }) => held || kind !== 'credit'));
		const rows = filled.length > 0 ? filled : closed ? [] : all.slice(0, 1);
		const owed = debts.filter(debt => debt.id === id);
		const count = rows.length + owed.length;
		const radius = Math.min(thick, (BALL_RADIUS.person * 2.4) / (Math.max(1, count) * ROW));
		// The first currency lies above the others, as in the reserves.
		const upwards = Math.abs(to.x - from.x) < 1 || to.x > from.x ? 1 : -1;
		const asideOf = (index: number): number => upwards * ((count - 1) / 2 - index) * radius * ROW;
		const shared = { account: id, from, to, radius: [left, right].some(({ id: end, look }) => look === 'crowd' && many.get(end) === 1) ? radius * OF_MANY : scene.crowded && (scene.marks.get(id) ?? []).length > 0 ? radius * 1.35 : radius, dim: closed || !isAbout(id) ? (scene.crowded ? 0.65 : 0.4) : 0, marks: scene.marks.get(id) ?? [] };
		const [half, middle] = [Math.max(room / 2, radius), (start + end) / 2];
		const fillingOf = ({ part: { kind, held }, length, cut }: Measured): Filling => ({ kind, held, cut, length });
		rows.forEach(({ token, measured, total }, index) => {
			const open = Math.max(0, half * 2 - total);
			const [ours, theirs] = (['left', 'right'] as const).map(side => measured.filter(({ part }) => part.side === side).map(fillingOf)) as [Filling[], Filling[]];
			const parts = laid(scene.bars === 'close' ? [emptyFor(open / 2), ...ours, ...theirs, emptyFor(open / 2)] : [...ours, { ...emptyFor(open), kind: 'gap' }, ...theirs], half);
			const balance = ours.reduce((sum, { length }) => sum + length, 0) - total / 2;
			tubes.push({ ...shared, id: `${id}:${token}`, aside: asideOf(index), half, middle, parts, disputed, debt: false, short: measured.some(({ short }) => short === true), knob: scene.bars === 'close' && !closed ? Math.min(half - radius * 0.5, Math.max(radius * 0.5 - half, balance)) : null });
		});
		// Nothing agreed in it yet: the glass is there, and empty.
		if (count === 0 && !closed) tubes.push({ ...shared, id: `${id}:empty`, aside: 0, half, middle, parts: laid([emptyFor(half * 2)], half), disputed, debt: false, knob: null });
		owed.forEach((debt, index) => {
			const length = Math.max(Math.min(room, lengthOf(Number(debt.remaining) * must(scene.lengthPerMinor.get(debt.tokenId), 'scale'), LEAST * thick)), radius * 1.4 * SHORTEST_DEBT);
			// Every claim stands at the end of whoever it belongs to, before a dispute and after it.
			const atRight = debt.debtorId === left.id;
			const claim = { kind: 'owed', held: false, cut: false, length } as const;
			const aside = asideOf(rows.length + index);
			const debtOf = { ...shared, dim: 0, id: `${id}:debt:${debt.debtorId}:${debt.tokenId}`, aside, disputed: false, debt: true, knob: null };
			if (!closed) { tubes.push({ ...debtOf, half, middle, parts: laid(atRight ? [emptyFor(half * 2 - length), claim] : [claim, emptyFor(half * 2 - length)], half) }); return; }
			tubes.push({ ...debtOf, radius: radius * 0.7, half: length / 2, middle: atRight ? end - CLEARANCE - length / 2 : start + CLEARANCE + length / 2, parts: laid([claim], length / 2) });
		});
		// Nothing can be paid in a closed account any more: only a trace of it is left, from ball to ball.
		if (closed && rows.length === 0) for (const aside of owed.length > 0 ? owed.map((_, index) => asideOf(index)) : [0]) {
			const claim = tubes.find(tube => tube.account === id && tube.aside === aside);
			// The dashes fill what the debt leaves free, from one end to the other, with one gap everywhere.
			const atStart = claim && claim.middle < middle;
			const [first, last] = [claim && atStart ? claim.middle + claim.half + GAP : start + CLEARANCE, claim && !atStart ? claim.middle - claim.half - GAP : end - CLEARANCE];
			const count = Math.max(0, Math.round((last - first + GAP) / (DASH + GAP)));
			for (let index = 0; index < count; index += 1) {
				const at = count === 1 ? first : first + ((last - first - DASH) * index) / (count - 1);
				rails.push({ id: `${id}:${aside}:${index}`, from, to, aside, start: at, end: at + DASH, radius: radius * 0.13 });
			}
		}
		const short = !scene.speaks.has(id);
		const coin = short && !scene.crowded && several && filled.length === 1 && owed.length === 0 && !scene.news.has(id);
		if (short && rows.length < 2 && !coin && (!scene.tagged.has(id) || owed.length > 0)) continue;
		// What is said of a tube stands on its side of the account, so nobody reads one currency for another or a debt for money.
		const larger = (token: number): Line[] => (scene.ownScale.has(token) && token !== scene.reserveToken ? [{ text: `${LARGER}${asLongAs(scene, token)}×`, tone: 'plain' }] : []);
		const said: Array<{ aside: number; lines: Line[] }> = [
			...rows.map(({ token, parts }, index) => ({ aside: asideOf(index), lines: short ? amountLines(scene.amounts, left, right, token, parts) : [...accountLines(scene.amounts, left, right, token, parts, scene.asked.has(id), scene.narrow), ...larger(token)] })),
			...owed.map((debt, index) => {
				const aside = asideOf(rows.length + index);
				const [debtor, creditor] = debt.debtorId === left.id ? [left, right] : [right, left];
				return { aside, lines: [`${debtor.name} still owes ${creditor.name}`, shortAmount(debt.remaining, debt.tokenId)].map((text): Line => ({ text, tone: 'debt', strong: true })).concat(larger(debt.tokenId)) };
			}),
		];
		const brought = scene.news.get(id);
		// Two bars side by side with nothing said of them still tell which currency each one is.
		if (coin || (short && rows.length > 1)) {
			rows.forEach(({ token, parts }, index) => words.push({
				id: `account:${id}:coin:${token}`, lines: figuresOf(scene.amounts, left, right, token, parts), ...(coin ? {} : { side: asideOf(index) > 0 ? 1 as const : -1 as const }), aside: true, at: between(from, to, (start + end) / 2 / distance), reach: Math.abs(asideOf(index)) + radius * 1.3,
				span: distance, along: { x: (to.x - from.x) / distance, y: (to.y - from.y) / distance }, rank: 3,
			}));
			continue;
		}
		// Two owners of one bar: each amount stands under the part it speaks of.
		const [only] = rows;
		// Beside a slanting bar two cards would stand among the words of the next account: there it is one card.
		const flat = Math.abs(to.y - from.y) < distance * 0.35;
		if (only && count === 1 && !short && !scene.narrow && !disputed && !brought) {
			const { token, parts, measured, total } = only;
			const open = Math.max(0, half * 2 - total);
			let edge = scene.bars === 'close' ? open / 2 - half : -half;
			const owners = (['left', 'right'] as const).map(side => {
				if (side === 'right' && scene.bars === 'spread') edge += open;
				const own = measured.filter(({ part }) => part.side === side).map(({ part, length }) => ({ part, from: edge, to: (edge += length) })).filter(({ part }) => part.held || part.kind !== 'credit');
				return { side, lines: accountLines(scene.amounts, left, right, token, parts.filter(part => part.side === side), scene.asked.has(id), false, sumOf(parts, ({ kind }) => kind !== 'credit')), at: own.length === 0 ? null : middle + (must(own[0], 'part').from + must(own.at(-1), 'part').to) / 2 };
			});
			const both = flat && owners.every(({ at }) => at !== null);
			const having = owners.filter(({ at }) => at !== null);
			if (having.length > 0 && (flat || having.length === 1)) {
				for (const { side, lines, at } of having) words.push({
					id: both ? `account:${id}:${side}` : `account:${id}`, lines: both ? lines : [...accountLines(scene.amounts, left, right, token, parts, scene.asked.has(id), false), ...larger(token)], points: true, ...(both ? { side: side === 'left' ? 1 as const : -1 as const } : {}), ...(isAbout(id) ? {} : { aside: true }), at: between(from, to, (at ?? middle) / distance), reach: radius * 1.3, span: distance, along: { x: (to.x - from.x) / distance, y: (to.y - from.y) / distance }, rank: scene.marks.has(id) ? 0 : 2,
				});
				continue;
			}
		}
		if (brought) said.unshift({ aside: asideOf(0), lines: [{ text: brought, tone: 'ink', strong: true }] });
		// One debt left of a closed account: its words stand beside it, not beside the dashes.
		const alone = closed && count === 1 && owed.length === 1 ? tubes.find(tube => tube.account === id && tube.debt) : undefined;
		const news = said.some(({ lines }) => lines.some(({ tone }) => tone !== 'quiet'));
		for (const side of count > 1 ? [1, -1] as const : [0] as const) {
			const here = said.filter(({ aside }) => side === 0 || (side === 1 ? aside > 0 : aside <= 0));
			// Beside money and debts unused credit is no news.
			const lines = [...(disputed && side !== -1 ? [{ text: rows.length > 1 ? 'Account in dispute' : 'In dispute', tone: 'debt' as const, strong: true }] : []), ...here.flatMap(part => part.lines).filter(({ tone }) => !news || tone !== 'quiet'), ...(closed && owed.length === 0 && side !== 1 ? [{ text: 'Account closed', tone: 'quiet' as const }] : [])];
			if (lines.length === 0 || (!scene.asked.has(id) && lines.every(({ tone }) => tone === 'quiet') && !closed)) continue;
			words.push({
				id: `account:${id}${side === 0 ? '' : `:${side}`}`, lines, ...(alone || brought ? { points: true } : {}), ...(side === 0 ? {} : { side }), ...(isAbout(id) || disputed ? {} : { aside: true }), at: between(from, to, (alone?.middle ?? (start + end) / 2) / distance),
				reach: (Math.max(0, count - 1) * ROW * radius) / 2 + radius * 1.3, span: alone ? alone.half * 2 : distance, along: { x: (to.x - from.x) / distance, y: (to.y - from.y) / distance },
				rank: short ? 3 : lines.every(({ tone }) => tone === 'quiet') && !closed ? 3 : scene.marks.has(id) ? 0 : disputed || closed || owed.length > 0 ? 1.5 : isAbout(id) && news ? 2 : 3,
			});
		}
	}
	for (const [one, other] of scene.links) {
		const [from, to] = [must(standing.get(one), 'linked').spot, must(standing.get(other), 'linked').spot];
		const distance = Math.hypot(to.x - from.x, to.y - from.y);
		const [start, end] = [BALL_RADIUS.person, distance - BALL_RADIUS.person];
		// A hair, not a glass: the two halves are one swap, but no account runs between the networks.
		rails.push({ id: `link:${one}:${other}`, from, to, aside: 0, start, end, radius: 0.24 });
		words.push({ id: `account:link:${one}:${other}`, on: true, lines: [{ text: 'Same person', tone: 'ink' }], at: between(from, to, 0.5), reach: 1, span: distance, along: { x: (to.x - from.x) / distance, y: (to.y - from.y) / distance }, rank: 3 });
	}
	return { tubes, rails, words, owes, claims, collars };
};

/** Among so few people an empty reserve behind a debt is written too, even where nobody has one. */
const FEW_WITHOUT = 4;
const MARGIN = 23;
/** Names stand beside the outer pieces. */
const BESIDE = 27;
/** The group in the fan of a busy hub has three lines beside it, at the outer end of its network. Fewer people make no fan. */
const BESIDE_A_GROUP = 54;
const FEW_ON_A_GROUND = 12;
/** Names stand under the lowest pieces, on the same ground. */
const UNDER = 15;
/** The group at the bottom of a fan has three lines. */
const UNDER_A_GROUP = 27;
/** On a phone letters are larger beside everything else. */
const UNDER_ON_A_PHONE = 62;
/** A ground on a phone is at least so much wider than deep: the screen has the room, and the words need it. */
const WIDE_ON_A_PHONE = 1.3;
/** And over the highest. */
const OVER = 11;
/** On a narrow screen a ground reaches further aside, for names of people at its edge: so many times. */
const NARROW_BESIDE = 2;
/** So much narrower is each ground further down a phone. */
const NEARER = 0.05;
/** One network needs no ground of its own; two are told apart by it. */
const platesOf = (standees: readonly Standee[], narrow: boolean, turned: boolean): Plate[] => {
	const grounds = groundsOf(standees, narrow, turned);
	const wide = narrow ? Math.max(...grounds.map(({ width, depth }) => Math.max(width, depth * WIDE_ON_A_PHONE))) : 0;
	// The nearer one looks larger: on a phone it is a little narrower, so that both end on the same lines of the screen.
	return grounds.map((ground, index) => ({ ...ground, width: Math.max(ground.width, wide) * (narrow ? 1 - index * NEARER : 1) }));
};
const groundsOf = (standees: readonly Standee[], narrow: boolean, turned: boolean): Plate[] => [...new Set(standees.map(({ network }) => network))].map((name, _, all) => {
	if (all.length === 1) return [];
	// One under the other they are equally wide, with room for the names beside their people.
	const widest = narrow ? Math.max(...all.map(other => { const theirs = standees.filter(({ network }) => network === other).map(({ spot }) => spot.x); return Math.max(...theirs) - Math.min(...theirs); })) + BESIDE * NARROW_BESIDE : 0;
	const spots = standees.filter(({ network }) => network === name).map(({ spot }) => spot);
	const xs = spots.map(({ x }) => x);
	const [left, right] = [Math.min(...xs), Math.max(...xs)];
	// Grounds side by side begin and end on one line, whoever of their people has come so far.
	const beside = all.flatMap(other => {
		const theirs = standees.filter(({ network }) => network === other).map(({ spot }) => spot);
		return other === name || (!turned && (theirs.every(({ x }) => x < left) || theirs.every(({ x }) => x > right))) ? theirs.map(({ y }) => y) : [];
	});
	const [low, high] = [Math.min(...beside), Math.max(...beside)];
	const group = spots.length > 3 && standees.some(({ network, look, spot }) => network === name && look === 'crowd' && spot.y === low);
	const under = !group ? UNDER : narrow ? UNDER_ON_A_PHONE : UNDER_A_GROUP;
	const depth = high - low + MARGIN * 2 + OVER + under;
	const everybody = standees.map(({ spot }) => spot.x);
	const roomAt = (edge: number, outermost: number): number => (!narrow && !turned && spots.length > FEW_ON_A_GROUND && edge === outermost && standees.some(({ network, look, spot }) => network === name && look === 'crowd' && Math.abs(spot.x - edge) < BALL_RADIUS.crowd) ? BESIDE_A_GROUP : 0);
	const [before, after] = [roomAt(left, Math.min(...everybody)), roomAt(right, Math.max(...everybody))];
	return [{ name, x: (left + right + after - before) / 2, y: (low + high + OVER - under) / 2, width: Math.max(widest, right - left) + before + after + (MARGIN + BESIDE) * 2, depth }];
}).flat();

/** "Company (3 of 4 must sign)": what is in brackets has a quiet line of its own. */
const namedIn = (name: string): Line[] => {
	const [, first, second] = /^(.+) \((.+)\)$/.exec(name) ?? [];
	return first && second ? [{ text: first, tone: 'ink', strong: true }, { text: second, tone: 'quiet' }] : [{ text: name, tone: 'ink', strong: true }];
};

export type Kind = 'scale' | 'short' | 'split' | 'now' | 'reserve' | 'hub' | 'member' | 'secured' | 'owed' | 'credit' | 'hold' | 'dispute' | 'debt' | 'cut' | 'link' | 'closed' | 'empty' | 'knob';
/** What there is to see: the legend names nothing else. */
export const drawnIn = ({ balls, tubes, rails, scales }: Picture, bars: Scene['bars'] = 'close'): ReadonlySet<Kind> => new Set<Kind>([
	...(bars === 'spread' && tubes.length > 0 ? ['split' as const] : []),
	...balls.flatMap(({ look, reserve, board }): Kind[] => [...(reserve > 0 ? ['reserve' as const] : []), ...(look === 'hub' ? ['hub' as const] : []), ...(board.length > 0 ? ['member' as const] : [])]),
	...tubes.flatMap(({ parts, debt, disputed, knob }): Kind[] => debt ? ['debt'] : [
		...parts.flatMap(({ kind, held, cut, from, to }): Kind[] => (kind === 'gap' || (kind === 'empty' && to - from < 4) ? [] : [held ? 'hold' : kind === 'collateral' ? 'secured' : kind, ...(cut ? ['cut' as const] : [])])), ...(disputed ? ['dispute' as const] : []), ...(knob === null ? [] : ['knob' as const]),
	]),
	...rails.map(({ id }): Kind => (id.startsWith('link:') ? 'link' : 'closed')),
	...(tubes.some(({ marks }) => marks.length > 0) ? ['now' as const] : []),
	...(tubes.some(({ short }) => short) ? ['short' as const] : []),
	...(scales ? ['scale' as const] : []),
]);

export const drawScene = (scene: Scene, replicas: Replicas): Picture => {
	const { shortAmount } = scene.amounts;
	const isAbout = (id: string): boolean => scene.about.size === 0 || scene.about.has(id);
	const reserves = new Map<string, bigint>();
	for (const { entityId, state } of replicas.values()) reserves.set(String(entityId).toLowerCase(), graphReserveValue(state?.reserves, String(scene.reserveToken)));
	const reserveOf = (id: string): bigint => reserves.get(id) ?? 0n;
	/** Among a few people the other currencies of a reserve are written too, an empty one as well: that is why a debt stays unpaid. */
	const othersOf = (id: string): Line[] => {
		if (scene.standees.length > 4) return [];
		const state = [...replicas.values()].find(({ entityId }) => String(entityId).toLowerCase() === id)?.state;
		return [...(state?.reserves instanceof Map ? state.reserves : new Map<number, bigint>())].filter(([token]) => Number(token) !== scene.reserveToken).slice(0, 1).map(([token, amount]): Line => ({ text: `Reserve ${shortAmount(BigInt(amount as bigint), Number(token))}`, tone: amount > 0n ? 'secured' : 'quiet' }));
	};
	const { tubes, rails, words, owes, claims, collars } = drawAccounts(scene, replicas, isAbout);
	const ringOf = (id: string, look: Standee['look']): number => collars.get(id) ?? BALL_RADIUS[look] * (look === 'hub' ? HUB_RING : 1);
	const grounds = platesOf(scene.standees, scene.narrow, scene.turned === true);
	/** People in one row have their names on one line, with a ring around them or without. */
	const inOneRow = scene.standees.length > 1 && new Set(scene.standees.map(({ spot }) => Math.round(spot.y))).size === 1;
	const widestRing = Math.max(...scene.standees.map(({ id, look }) => ringOf(id, look)));
	/** On a crowded table the balls show who holds how much; the sum is written once, by the name of the network. */
	const reservesOn = (name: string): bigint => scene.standees.filter(({ network }) => network === name).reduce((sum, { id }) => sum + reserveOf(id), 0n);
	/** How many other currencies lie in the reserves of a network. */
	const besides = (name: string): number => {
		const here = new Set(scene.standees.filter(({ network }) => network === name).map(({ id }) => id));
		const held = [...replicas.values()].filter(({ entityId }) => here.has(String(entityId).toLowerCase())).flatMap(({ state }) => reservesOf(state?.reserves));
		return new Set(held.filter(([token, amount]) => token !== scene.reserveToken && amount > 0n).map(([token]) => token)).size;
	};
	/** What a busy hub owes is written by the name of its network: among its accounts there is no room for it. */
	const above = scene.crowded && grounds.length > 1;
	const debtOn = (network: string): Line[] => {
		const owing = above ? scene.standees.filter(({ id, look, network: on }) => on === network && look === 'hub' && (owes.get(id) ?? 0n) > 0n) : [];
		const sum = owing.reduce((total, { id }) => total + must(owes.get(id), 'owes'), 0n);
		return owing[0] ? [{ text: `${owing.length === 1 ? `${owing[0].name} owes` : 'Hubs owe'} ${shortAmount(sum, scene.reserveToken)} unsecured`, tone: 'owed' }, { text: `${owing.length === 1 ? `${owing[0].name} has` : 'They have'} ${shortAmount(owing.reduce((total, { id }) => total + reserveOf(id), 0n), scene.reserveToken)} in reserve`, tone: 'secured' }] : [];
	};
	/** The currencies there is money or debt in. One alone needs no word of its scale. */
	const money = new Set(tubes.filter(({ debt, parts }) => debt || parts.some(({ kind, held }) => held || kind === 'owed' || kind === 'collateral')).map(({ id }) => Number(id.split(':').at(-1))));
	return {
		tubes, rails, plates: grounds,
		scales: money.size > 1 && [...money].some(token => scene.ownScale.has(token)) && !words.some(({ lines }) => lines.some(({ text }) => text.includes(LARGER))),
		balls: scene.standees.map(({ id, look, spot }) => ({
			id, look, at: spot, radius: BALL_RADIUS[look], ring: BALL_RADIUS[look] * (look === 'hub' ? HUB_RING : 1), disc: collars.get(id) ?? 0, marks: scene.marks.get(id) ?? [], board: scene.boards.get(id) ?? [],
			bars: scene.fullReserve > 0n ? Number((reserveOf(id) * 1000n) / barWorth(scene.fullReserve)) / 1000 : 0,
			reserve: scene.fullReserve > 0n ? Math.min(1, Number((reserveOf(id) * 1_000_000n) / scene.fullReserve) / 1_000_000) : 0,
		})),
		words: [
			...scene.standees.filter(({ id }) => scene.named.has(id)).map(({ id, name, look, spot }): Word => ({
				id: `name:${id}`, at: spot, reach: (inOneRow ? widestRing : ringOf(id, look)) * (!inOneRow && look !== 'hub' && scene.reserves === 'stick' ? 1.05 : 1), rank: look === 'hub' ? 0 : 1,
				lines: [
					...namedIn(name),
					...((scene.tight || grounds.length > 1) && !scene.asked.has(id) ? [] : reserveOf(id) > 0n ? [{ text: `${scene.crowded ? '' : 'Reserve '}${shortAmount(reserveOf(id), scene.reserveToken)}`, tone: 'secured' as const }] : !scene.crowded && (scene.fullReserve > 0n || (owes.size > 0 && scene.standees.length <= FEW_WITHOUT)) && look !== 'crowd' ? [{ text: `Reserve ${shortAmount(0n, scene.reserveToken)}`, tone: 'quiet' as const }] : []),
					...(othersOf(id)),
					...(look === 'crowd' && (claims.get(id) ?? 0n) > 0n ? [{ text: `${shortAmount(must(claims.get(id), 'claims'), scene.reserveToken)} unsecured`, tone: 'owed' as const }] : []),
					...(scene.crowded && !above && look === 'hub' && (owes.get(id) ?? 0n) > 0n ? [{ text: `owes ${shortAmount(must(owes.get(id), 'owes'), scene.reserveToken)} unsecured`, tone: 'owed' as const }] : []),
					...(scene.notes.has(id) ? [{ text: must(scene.notes.get(id), 'note'), tone: 'plain' as const }] : []),
				],
			})),
			// Beside reserves in another currency even one alone needs it.
			...(money.size > 1 || (money.size === 1 && !money.has(scene.reserveToken) && scene.fullReserve > 0n) ? words : words.map(word => ({ ...word, lines: word.lines.filter(({ text }) => !text.includes(LARGER)) }))),
			...grounds.filter(({ name }) => name).map(({ name, x, y, width, depth }): Word => ({
				id: `plate:${name}`, at: { x, y }, reach: 0, rank: -1, lines: [{ text: name, tone: 'quiet', strong: true }, ...(reservesOn(name) > 0n ? [{ text: `${shortAmount(reservesOn(name), scene.reserveToken)}${besides(name) > 0 ? ` and ${besides(name)} more ${besides(name) === 1 ? 'currency' : 'currencies'}` : ''} in reserves`, tone: 'secured' as const }] : []), ...debtOn(name)],
				edges: [{ x, y: y + depth / 2 }, { x, y: y - depth / 2 }, { x: x - width / 2, y }, { x: x + width / 2, y },
					// From a corner of the table a rounded corner is the highest.
					...[-0.42, 0.42].flatMap(right => [-0.42, 0.42].map(up => ({ x: x + right * width, y: y + up * depth })))],
			})),
		],
	};
};
