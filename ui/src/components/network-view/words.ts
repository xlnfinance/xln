/**
 * Words over the picture. Each one stands right beside what it is about and moves with it; when there is no free place
 * beside it, it stands a little further off with a thin line back, so that everybody can tell whose it is.
 */

import * as THREE from 'three';
import type { StageWindow } from '@xln/frontend/lib/network3d/model/graphLabels';
import { must } from './must';
import { isPillar, type Picture, type Word, isOpen } from './scene';

type Box = { left: number; top: number; right: number; bottom: number };
type Point = { x: number; y: number };
type Project = (x: number, y: number) => Point;
/** `extra`: how much worse than the best place it is, in covered pixels; `from`: where a line leads back to. */
type Place = { box: Box; extra: number; from: Point | null };
type Rated = { box: Box; from: Point | null; over: number; cost: number; /** Nearer to something else than to its own. */ foreign: boolean };
type Size = { width: number; height: number };
type Shown = { /** Its words are of the step itself. */ leads: boolean; element: HTMLElement; lead: HTMLElement; picture: string; width: number; height: number; /** Its size without the reserve or with the debtor on a line of its own; null where it has no such form. */ brief: Size | null; /** The side it took last: it stays there while it can. */ side: number };

const GAP = 9;
/** Words keep this far from everything that is not theirs. */
const CLEAR = 5;
/** While the picture moves, a place is kept until another one is this much better, so words do not jump: a name may lie on
 * the edge of an account for a moment. At rest every word has its best place, whatever was on the table before. */
const STAYS = 400;
/** Words on a ground keep this far from its edge. */
const INSET = 10;
/** And words of an account this far from the end of another one on their line, or they would read as its own. */
const ASIDE = 18;
/** So many pixels of something else may lie under words before they look for a place further off. */
const COVERS = 30;
/** A place this bad is worth looking for a shorter form, and what leaving the amount out costs. */
const TIGHT = 160;
const SAYS_LESS = 80;
/** Of two bars side by side the words beyond the other one would speak of that one. */
const WRONG_BAR = 900;
const overlap = (a: Box, b: Box): number => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/** Where a line meets the words: their edge, or from above and below the middle, where every line of them has letters. */
const nearest = (from: Point, box: Box): Point => ({ x: from.x > box.left && from.x < box.right ? Math.min(Math.max(from.x, box.left * 0.65 + box.right * 0.35), box.left * 0.35 + box.right * 0.65) : Math.min(Math.max(from.x, box.left - 2), box.right + 2), y: Math.min(Math.max(from.y, box.top - 1), box.bottom + 1) });
const middleOf = ({ left, right, top, bottom }: Box): Point => ({ x: (left + right) / 2, y: (top + bottom) / 2 });
const away = ({ x, y }: Point, { left, right, top, bottom }: Box): [number, number] => [Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom)];
/** The line from a thing to its words, as small boxes. */
const lineOf = (from: Point, box: Box): Box[] => {
	const to = nearest(from, box);
	const count = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 3);
	return Array.from({ length: count }, (_, index) => {
		const [x, y] = [from.x + ((to.x - from.x) * index) / count, from.y + ((to.y - from.y) * index) / count];
		return { left: x - 1, right: x + 1, top: y - 1, bottom: y + 1 };
	});
};

const cornersOf = ({ left, right, top, bottom }: Box): Point[] => [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
/** Whether a point is inside a shape without dents. */
const within = ({ x, y }: Point, shape: readonly Point[]): boolean => {
	const turns = shape.map((one, index) => { const next = must(shape[(index + 1) % shape.length], 'corner'); return (next.x - one.x) * (y - one.y) - (next.y - one.y) * (x - one.x) > 0; });
	return turns.every(Boolean) || !turns.some(Boolean);
};

/** How large words are, whole and in their short form. */
const sizesOf = (element: HTMLElement): Size & { brief: Size | null } => {
	const size = (): Size => ({ width: element.offsetWidth, height: element.offsetHeight });
	const was = element.classList.contains('is-brief');
	element.classList.remove('is-brief');
	const whole = size();
	element.classList.add('is-brief');
	const brief = size();
	element.classList.toggle('is-brief', was);
	return { ...whole, brief: brief.height > 0 && (element.classList.contains('is-name') ? brief.height < whole.height : brief.width < whole.width) ? brief : null };
};

export class WordLayer {
	readonly element = document.createElement('div');
	private readonly shown = new Map<string, Shown>();
	private words: readonly Word[] = [];
	private picture: Picture | null = null;

	constructor() { this.element.className = 'nv-words'; this.element.setAttribute('aria-hidden', 'true'); }

	set(picture: Picture): void {
		this.picture = picture;
		this.words = [...picture.words].sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));
		const wanted = new Set(this.words.map(({ id }) => id));
		for (const [id, { element, lead }] of this.shown) if (!wanted.has(id)) { element.remove(); lead.remove(); this.shown.delete(id); }
		const busy = this.words.some(({ aside }) => aside);
		for (const { id, lines, aside, on, along } of this.words) {
			const said = JSON.stringify(lines);
			const known = this.shown.get(id);
			// Among many accounts the words of the step itself are larger.
			const leads = busy && along !== undefined && !aside && !on;
			known?.element.classList.toggle('is-aside', aside === true);
			if (known && known.element.classList.toggle('is-leading', leads) !== known.leads) Object.assign(known, sizesOf(known.element), { leads });
			if (known?.picture === said) continue;
			const element = known?.element ?? this.element.appendChild(document.createElement('div'));
			const lead = known?.lead ?? this.element.appendChild(document.createElement('i'));
			lead.className = 'nv-lead';
			lead.hidden ||= !known;
			if (!known) element.className = `nv-word is-${id.slice(0, id.indexOf(':'))}${aside ? ' is-aside' : ''}${on ? ' is-on' : ''}${leads ? ' is-leading' : ''}`;
			element.replaceChildren(...lines.map(({ text, tone, strong, apart, who, how }) => {
				const line = document.createElement('span');
				line.className = `is-${tone}${strong ? ' is-strong' : ''}${apart ? ' is-apart' : ''}`;
				if (who) line.appendChild(document.createElement('b')).textContent = who;
				line.append(text);
				if (how) line.appendChild(document.createElement('b')).textContent = how;
				return line;
			}));
			this.shown.set(id, { element, lead, leads, picture: said, ...sizesOf(element), side: known?.side ?? 0 });
		}
	}

	/** Measured again after the font or the size of the picture changed. */
	measure(): void { for (const shown of this.shown.values()) Object.assign(shown, sizesOf(shown.element)); }

	place(camera: THREE.PerspectiveCamera, size: { width: number; height: number }, window: StageWindow, moving: boolean): void {
		if (!this.picture) return;
		const project = (x: number, y: number, z = 0): { x: number; y: number } => {
			const at = new THREE.Vector3(x, y, z).project(camera);
			return { x: ((at.x + 1) / 2) * size.width, y: ((1 - at.y) / 2) * size.height };
		};
		const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
		const pixels = (x: number, y: number, reach: number): number => {
			const [middle, edge] = [project(x, y), project(x + right.x * reach, y + right.y * reach, right.z * reach)];
			return Math.hypot(edge.x - middle.x, edge.y - middle.y);
		};
		const square = ({ x, y }: { x: number; y: number }, half: number): Box => ({ left: x - half, right: x + half, top: y - half, bottom: y + half });
		const things: Array<{ id: string; box: Box; weight: number }> = [
			...this.picture.balls.map(({ id, at, ring, disc, look }) => ({ id: `name:${id}`, box: square(project(at.x, at.y), pixels(at.x, at.y, Math.max(ring, disc * 0.92)) * (look === 'hub' ? 1 : 0.95)), weight: 20 })),
			...this.picture.tubes.flatMap(({ account, from, to, middle, half, aside, radius, parts }) => {
				const distance = Math.hypot(to.x - from.x, to.y - from.y);
				const [dx, dy] = [(to.x - from.x) / distance, (to.y - from.y) / distance];
				const pieces = Math.max(2, Math.ceil(half / radius / 1.5));
				return Array.from({ length: pieces }, (_, index) => {
					const along = middle - half + (half * 2 * (index + 0.5)) / pieces;
					const [x, y] = [from.x + dx * along - dy * aside, from.y + dy * along + dx * aside];
					const here = along - middle;
					const part = parts.find(({ from: begin, to: finish }) => here >= begin && here <= finish);
					// Empty glass may shine through a name, money may not.
					return { id: `account:${account}`, box: square(project(x, y), pixels(x, y, radius)), weight: part && (part.held || (part.kind !== 'credit' && !isOpen(part))) ? 2 : 1 };
				});
			}),
		];
		for (const { from, to, start, end, aside, id } of this.picture.rails) {
			const distance = Math.hypot(to.x - from.x, to.y - from.y);
			const [dx, dy] = [(to.x - from.x) / distance, (to.y - from.y) / distance];
			for (let along = start; along <= end; along += 2) things.push({ id: `account:${id.split(':').slice(0, 2).join(':')}`, box: square(project(from.x + dx * along - dy * aside, from.y + dy * along + dx * aside), 2), weight: 3 });
		}
		const centre = this.picture.balls.map(({ at }) => project(at.x, at.y)).reduce((sum, { x, y }, _, all) => ({ x: sum.x + x / all.length, y: sum.y + y / all.length }), { x: 0, y: 0 });
		// Beside a column of people on a narrow screen all words begin on one line.
		const line = size.width < 700 && isPillar(this.picture.balls) ? Math.max(...things.filter(({ weight }) => weight === 20).map(({ box: { right: edge } }) => edge)) + GAP : null;
		const grounds = this.picture.plates.map(({ x, y, width, depth }) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([right = 0, up = 0]) => project(x + (right * width) / 2, y + (up * depth) / 2)));
		const taken: Box[] = [];
		/** The names of networks: a person's name beside one would read as a part of it. */
		const titles: Box[] = [];
		for (const word of this.words) {
			const shown = must(this.shown.get(word.id), 'word');
			const middle = project(word.at.x, word.at.y);
			const reach = pixels(word.at.x, word.at.y, word.reach);
			const mine = things.filter(({ id }) => word.id.startsWith(id));
			const theirs = things.filter(({ id }) => !word.id.startsWith(id));
			const [ownBars, otherBars] = [mine, theirs].map(some => some.filter(({ weight }) => weight !== 20));
			const otherBalls = things.filter(({ id, weight }) => weight === 20 && id !== word.id);
			const measured = ({ box, extra, from }: Place): Rated => {
				const outside = Math.max(0, window.left - box.left) + Math.max(0, box.right - window.right) + Math.max(0, window.top - box.top) + Math.max(0, box.bottom - window.bottom);
				if (outside > 0 || taken.some(other => overlap(box, other) > 0)) return { box, from, over: Infinity, cost: Infinity, foreign: false };
				const wide = { left: box.left - CLEAR, right: box.right + CLEAR, top: box.top - CLEAR, bottom: box.bottom + CLEAR };
				const over = things.reduce((sum, { id, box: thing, weight }) => sum + (from === null && word.id.startsWith(id) ? (word.along ? 0 : overlap(box, thing) * weight) : overlap(wide, thing) * (word.along ? weight * 6 : weight === 3 ? weight : weight === 1 ? 16 : Math.max(weight, 12))), 0);
				// A line through other words would lead to them.
				const trail = from ? lineOf(from, box) : [];
				const crossed = trail.filter(point => taken.some(other => overlap(point, other) > 0)).length;
				// Nor may it lead across somebody else's money; empty glass it may cross.
				// Only what the line passes near can lie under it.
				const [start, end] = [trail[0], trail[trail.length - 1]];
				const passed = start && end ? theirs.filter(({ box: thing }) => overlap(thing, { left: Math.min(start.left, end.left), right: Math.max(start.right, end.right), top: Math.min(start.top, end.top), bottom: Math.max(start.bottom, end.bottom) }) > 0) : [];
				const astray = trail.reduce((sum, point) => sum + passed.reduce((most, { box: thing, weight }) => (overlap(point, thing) === 0 ? most : Math.max(most, weight === 1 && !word.along ? 160 : weight === 1 || weight === 3 ? 500 : 1600)), 0), 0);
				// A name nearer to another ball would be read as its name.
				const own = word.along ? Math.min(...must(ownBars, 'bars').map(({ box: thing }) => Math.hypot(...away(middleOf(thing), box)))) : Math.hypot(...away(middle, box));
				const foreign = word.along ? (must(otherBars, 'bars').some(({ box: thing }) => Math.hypot(...away(middleOf(thing), box)) < own - reach) || otherBalls.some(({ box: thing }) => Math.hypot(...away(middleOf(thing), box)) < own) ? 1 : 0) : word.rank < 0 ? 0 : otherBalls.filter(({ box: thing }) => Math.hypot(...away(middleOf(thing), box)) < own + 4).length;
				// Two texts side by side would read as one.
				const near = { left: box.left - 14, right: box.right + 14, top: box.top - (word.along ? 18 : 6), bottom: box.bottom + (word.along ? 18 : 6) };
				const crammed = taken.filter(other => other.right - other.left > 4 && overlap(near, other) > 0).length;
				const level = { left: box.left - ASIDE, right: box.right + ASIDE, top: box.top, bottom: box.bottom };
				const confused = word.along && must(otherBars, 'bars').some(({ box: thing }) => overlap(level, thing) > 0) ? 60 : 0;
				// Words stand on the ground of their network: off it is worse, across its edge the worst.
				const inset = { left: box.left - INSET, right: box.right + INSET, top: box.top - INSET, bottom: box.bottom + INSET };
				const corners = grounds.map(ground => cornersOf(inset).filter(corner => within(corner, ground)).length);
				const offGround = grounds.length === 0 || word.rank < 0 || word.id.startsWith('account:link:') || corners.includes(4) ? 0 : corners.some(inside => inside > 0) ? 1200 : size.width < 700 ? 400 : 110;
				return { box, from, over, foreign: foreign > 0, cost: over + offGround + confused + extra + crossed * 1200 + astray + foreign * (word.along ? 400 : 700) + crammed * (word.along ? 190 : 60) + (titles.some(title => overlap(near, title) > 0) ? 400 : 0) };
			};
			const nearFor = (shown: Size): Place[] => line !== null && !word.edges ? [{ box: { left: line, right: line + shown.width, top: middle.y - shown.height / 2, bottom: middle.y + shown.height / 2 }, extra: 0, from: null }] : this.places(word, middle, reach, shown, window, project, centre);
			const near = nearFor(shown);
			const withFurther = (some: readonly Rated[]): Rated[] => [...some, ...this.further(word, middle, reach, shown, project, centre).map(measured)];
			// Words that stand further off are asked about that place again, or they would hop from frame to frame.
			let rated = near.map(measured);
			if (moving && shown.side >= near.length && word.rank >= 0) rated = withFurther(rated);
			const kept = rated[shown.side];
			const best = (some: readonly Rated[]): Rated => some.reduce((least, next) => (next.cost < least.cost ? next : least));
			let chosen = best(rated);
			if (kept && kept.cost <= chosen.cost + (moving ? STAYS : 0) && !(word.along && chosen.cost === 0)) chosen = kept;
			// No free place beside it: the words stand further off, and a thin line leads back.
			if (chosen.over > COVERS && word.rank >= 0 && word.rank < 4 && rated.length === near.length) { rated = withFurther(rated); chosen = best([chosen, ...rated]); }
			// Where nothing fits, the reserve is left to the ball in the glass and the debtor gets a line of its own: narrower words fit where wide ones do not.
			const least = shown.brief && chosen.cost > TIGHT ? best(nearFor(shown.brief).map(measured)) : null;
			const brief = least !== null && least.cost + SAYS_LESS < chosen.cost;
			if (brief) chosen = least;
			shown.element.classList.toggle('is-brief', brief);
			const area = shown.width * shown.height;
			// What a step brought is told below as well: where it could only stand beside something else, it is left to the caption.
			const told = word.along !== undefined && !word.on && word.lines.every(({ tone }) => tone === 'ink') && (chosen.cost > 390 || chosen.foreign);
			const fits = Number.isFinite(chosen.cost) && !told && (word.rank < 2 || chosen.over < (word.rank === 2 ? area * 0.05 : area * 0.3));
			shown.element.classList.toggle('is-away', !fits);
			shown.lead.hidden = !fits || chosen.from === null;
			if (!fits) continue;
			const { box, from } = chosen;
			shown.side = Math.max(0, rated.indexOf(chosen));
			// Lines beside a thing begin at the thing.
			shown.element.classList.toggle('is-right', box.left > middle.x + (word.along ? 0 : reach));
			shown.element.classList.toggle('is-left', box.right < middle.x - (word.along ? 0 : reach));
			if (word.edges) titles.push(box);
			taken.push({ left: box.left - 4, top: box.top - 2, right: box.right + 4, bottom: box.bottom + 2 });
			shown.element.style.transform = `translate(${Math.round(box.left * 2) / 2}px, ${Math.round(box.top * 2) / 2}px)`;
			if (!from && word.points && word.along) this.point(shown.lead, word.along, word.at, middle, reach, box, project);
			if (!from) continue;
			const { x, y } = nearest(from, box);
			taken.push(...lineOf(from, box));
			// So near its thing a word needs no line: a dash of a few pixels reads as dirt.
			shown.lead.hidden = Math.hypot(x - from.x, y - from.y) < 6;
			shown.lead.style.width = `${Math.hypot(x - from.x, y - from.y)}px`;
			shown.lead.style.transform = `translate(${from.x}px, ${from.y}px) rotate(${Math.atan2(y - from.y, x - from.x)}rad)`;
		}
	}

	/** The short line from words beside an account to the part they speak of, straight across the account. */
	private point(lead: HTMLElement, along: Point, at: Point, middle: Point, reach: number, box: Box, project: Project): void {
		const next = project(at.x + along.x, at.y + along.y);
		const long = Math.hypot(next.x - middle.x, next.y - middle.y) || 1;
		const [dx, dy] = [(next.x - middle.x) / long, (next.y - middle.y) / long];
		const { x, y } = middleOf(box);
		const turn = Math.sign((x - middle.x) * -dy + (y - middle.y) * dx) || 1;
		const start = { x: middle.x - dy * turn * reach, y: middle.y + dx * turn * reach };
		const [right, down] = away(start, box);
		const length = Math.hypot(right, down);
		// Beside a steep account words stand level with their part and need no line; words that slid past their part have no straight way to it.
		lead.hidden = Math.abs(dx) < 0.85 || length < 5 || length > 40 || Math.abs(right * dx + down * dy) > length * 0.8;
		const to = { x: Math.min(Math.max(start.x, box.left), box.right), y: Math.min(Math.max(start.y, box.top), box.bottom) };
		lead.style.width = `${Math.max(0, length - 1)}px`;
		lead.style.transform = `translate(${start.x}px, ${start.y}px) rotate(${Math.atan2(to.y - start.y, to.x - start.x)}rad)`;
	}

	/** What is written, and where: for tests and for people who measure legibility. */
	snapshot(): Array<{ id: string; text: string; box: DOMRect }> {
		return [...this.shown].filter(([, { element }]) => !element.classList.contains('is-away')).map(([id, { element }]) => ({ id, text: element.innerText, box: element.getBoundingClientRect() }));
	}

	/** Beside the thing itself, the best place first. */
	private places({ along, at, edges, on, side, points, span = 0 }: Word, middle: Point, reach: number, { width, height }: Size, window: StageWindow, project: Project, centre: Point): Place[] {
		const boxAt = (x: number, y: number, extra: number): Place => ({ box: { left: x - width / 2, right: x + width / 2, top: y - height / 2, bottom: y + height / 2 }, extra, from: null });
		if (edges) {
			const sides = edges.map(({ x, y }) => project(x, y)).sort((a, b) => a.y - b.y);
			// Over the highest side; where a ball is in the way, a little to the left or right of it.
			const top = must(sides[0], 'side');
			// Without room over it the name of a network moves down a little, onto its ground, rather than away.
			return [0, 12, 24, 40].flatMap(down => [0, -0.6, 0.6, -1.2, 1.2].map(step => boxAt(top.x + step * width, top.y - height / 2 - 4 + down, Math.abs(step) * 30 + down * 3)));
		}
		// On its line, which stops for it.
		if (on && along) {
			const next = project(at.x + along.x, at.y + along.y);
			const long = Math.hypot(next.x - middle.x, next.y - middle.y) || 1;
			return [0, 0.08, -0.08, 0.16, -0.16, 0.24, -0.24, 0.32, -0.32].map(share => boxAt(middle.x + (next.x - middle.x) * share * span, middle.y + (next.y - middle.y) * share * span, Math.abs(share) * long));
		}
		if (!along) {
			const [aside, down] = [reach + GAP + width / 2, reach + GAP + height / 2];
			// Near the edge of the picture the words slide inwards, as long as they stay over their ball.
			const inwards = Math.min(Math.max(middle.x, window.left + width / 2), window.right - width / 2);
			const x = Math.min(Math.max(inwards, middle.x - width / 2), middle.x + width / 2);
			const near = reach * 0.85 + GAP;
			return [
				boxAt(x, middle.y + down, 0), boxAt(x, middle.y - down, 40), boxAt(middle.x + aside, middle.y, 50), boxAt(middle.x - aside, middle.y, 50),
				// A little further off, all around, the nearest without a line.
				...[8, 18, 30].flatMap(off => Array.from({ length: 16 }, (_, index) => {
					const [right, below] = [Math.cos((index * Math.PI) / 8), Math.sin((index * Math.PI) / 8)];
					return { ...boxAt(middle.x + right * (reach + off + width / 2 * Math.abs(right)), middle.y + below * (reach + off + height / 2 * Math.abs(below)), 60 + off * 3 + (index % 4 === 0 ? 0 : 24)), from: off > 8 || index % 4 !== 0 ? { x: middle.x + right * reach, y: middle.y + below * reach } : null };
				})),
				// Beside the wide disc of a busy hub a name is far from its ball: a line leads there.
				...[1, -1].flatMap(right => [1, -1].map(below => ({ ...boxAt(middle.x + right * (near + width / 2), middle.y + below * (near + height / 2), 70), from: { x: middle.x + right * reach * 0.7, y: middle.y + below * reach * 0.7 } }))),
			];
		}
		const { dx, dy, length, first } = this.acrossOf(at, along, side, middle, reach, project, centre);
		// As far aside as the card needs at this slant, measured across the account.
		const clear = reach + GAP + (Math.abs(dy) * width + Math.abs(dx) * height) / 2;
		const steep = Math.abs(dy) > 0.35;
		// Beside a slanting account the words stand level with the part they speak of; straight across they would slide to its other end.
		const level = (reach + GAP) / Math.max(0.35, Math.abs(dy)) + (Math.abs(dx / (dy || 1)) * height) / 2 + width / 2;
		return [first, -first].flatMap((turn, other) => [0, 0.1, -0.1, 0.2, -0.2, 0.3, -0.3, 0.4, -0.4].flatMap(share => {
			const step = share * span * length;
			const extra = Math.abs(share) * 160 + other * (side ? WRONG_BAR : 10);
			return [
				boxAt(middle.x - dy * clear * turn + dx * step, middle.y + dx * clear * turn + dy * step, extra + (steep && !(points && Math.abs(dy) < 0.6) ? 50 : 0)),
				...(steep ? [boxAt(middle.x - Math.sign(dy) * level * turn + dx * step, middle.y + dy * step, extra + (points && Math.abs(dy) < 0.6 ? 50 : 0))] : []),
			];
		}));
	}

	/** Around the thing in growing rings, each with the point its line leads to. */
	private further({ along, at, side, span = 0 }: Word, middle: Point, reach: number, { width, height }: Shown, project: Project, centre: Point): Place[] {
		const from = (point: Point, x: number, y: number, away: number, extra: number): Place => {
			const [left, top] = [point.x + x * (away + (Math.abs(x) * width) / 2) - width / 2, point.y + y * (away + (Math.abs(y) * height) / 2) - height / 2];
			return { box: { left, top, right: left + width, bottom: top + height }, extra, from: { x: point.x + x * reach, y: point.y + y * reach } };
		};
		const rings = [22, 40, 62, 90, 124];
		if (!along) return rings.flatMap(ring => Array.from({ length: 16 }, (_, index) => from(middle, Math.cos((index * Math.PI) / 8), Math.sin((index * Math.PI) / 8), reach + ring, 60 + ring * 3)));
		const { dx, dy, length, first } = this.acrossOf(at, along, side, middle, reach, project, centre);
		return rings.flatMap(ring => [first, -first].flatMap((turn, other) => [0, 0.12, -0.12, 0.24, -0.24, 0.36, -0.36].map(share => {
			const step = share * span * length;
			return from({ x: middle.x + dx * step, y: middle.y + dy * step }, -dy * turn, dx * turn, reach + ring, 60 + ring * 7 + Math.abs(share) * 60 + other * (side ? WRONG_BAR : 40));
		})));
	}

	/** Which way an account runs on the screen, and on which side of it its words begin: its own; without one, away from the middle of the picture, or under it. */
	private acrossOf(at: Point, along: Point, side: Word['side'], middle: Point, reach: number, project: Project, centre: Point): { dx: number; dy: number; length: number; first: number } {
		const further = project(at.x + along.x, at.y + along.y);
		const length = Math.hypot(further.x - middle.x, further.y - middle.y) || 1;
		const [dx, dy] = [(further.x - middle.x) / length, (further.y - middle.y) / length];
		const beside = project(at.x - along.y, at.y + along.x);
		const outward = (middle.x - centre.x) * -dy + (middle.y - centre.y) * dx;
		if (!side && Math.abs(outward) > reach * 2) return { dx, dy, length, first: Math.sign(outward) };
		return { dx, dy, length, first: side ? side * (Math.sign((beside.x - middle.x) * -dy + (beside.y - middle.y) * dx) || 1) : Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) : -Math.sign(dy) || 1 };
	}
}
