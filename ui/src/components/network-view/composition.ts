/** Everything about a recording that does not change while it plays: who stands where, and how long money is. */

import type { NetworkCaption } from '@xln/frontend/lib/network3d/timeline/networkCaption';
import { captionForStep } from '@xln/frontend/lib/network3d/timeline/networkCaption';
import { arrange, spreadOut, tangles, widened, type Spot } from './arrange';
import { CROWDED, gatherCrowd, membersOf, type Crowd } from './crowd';
import { sayMovement } from './movement';
import { scaleFor, type Scale } from './money';
import { moneyOf, type Moment, type Playback, type Step } from './playback';
import { BALL_RADIUS, CLEARANCE, HUB_RING } from './lengths';
import { reservesOf } from './sums';
import { must } from './must';

export type Standee = { id: string; name: string; look: 'person' | 'hub' | 'crowd'; spot: Spot; network: string };

const REACH = 55;
const SAMPLES = 24;

export type Composition = { crowded: boolean; /** Many on a narrow screen. */ tight: boolean; narrow: boolean; crowd: Crowd; /** The pile a participant is in. */ pileOf: ReadonlyMap<string, string>; spots: Map<string, Spot>; standees: Standee[]; scale: Scale; names: Map<string, string>; /** When somebody comes who was not there from the start. */ arrivals: ReadonlyMap<string, number>; /** Those with several accounts: never one of many. */ talkers: ReadonlySet<string>; reserveToken: number };

/** The load harness numbers its people; a viewer reads about users. */
const plainName = (name: string): string => {
	const taker = /^Load Taker 0*(\d+)$/.exec(name);
	if (/^Production Load (Source|Target)-\d+$/.test(name)) return 'Wallet';
	if (/^MM\b/.test(name)) return 'Market maker';
	return taker ? `User ${taker[1]}` : /^0x[0-9a-f]{12,}$/i.test(name) ? `${name.slice(0, 6)}…${name.slice(-3)}` : name;
};

/** Twelve makers are "Market maker ×12"; people with nothing in common are "12 more people". */
const pileName = (names: readonly string[]): string => {
	const words = names.map(name => name.split(' '));
	const [first = []] = words;
	const shared = first.slice(0, first.findIndex((word, index) => !words.every(other => other[index] === word)) >>> 0).join(' ');
	return shared && shared !== 'User' ? `${shared} ×${names.length}` : `${names.length} more people`;
};

/** Who had nothing and nobody while others already paid each other, or while most accounts were open: they come in with their first account or money. */
const arrivalsOf = (playback: Playback, alone: readonly string[]): Map<string, number> => {
	const all = playback.momentAt(must(playback.beats.at(-1), 'last beat').position).graph.accounts.length;
	const start = playback.beats.find(({ moved, position }) => moved.length > 0 || playback.momentAt(position).graph.accounts.length >= Math.max(2, all / 2));
	if (!start || alone.length > CROWDED) return new Map();
	const { graph, replicas } = playback.momentAt(start.position);
	const there = new Set([
		...graph.accounts.flatMap(({ accountId }) => accountId.split(':')),
		...[...replicas.values()].filter(({ state }) => reservesOf(state?.reserves).length > 0).map(({ entityId }) => String(entityId).toLowerCase()),
	]);
	return new Map(alone.filter(id => !there.has(id)).flatMap((id): Array<[string, number]> => {
		const first = playback.beats.find(({ accounts, entities }) => entities.includes(id) || accounts.some(account => account.split(':').includes(id)));
		return first ? [[id, first.position]] : [];
	}));
};

/** A tall screen reads a wide arrangement from top to bottom. */
const turned = (spots: ReadonlyMap<string, Spot>): ReadonlyMap<string, Spot> => {
	const all = [...spots.values()];
	const span = (axis: 'x' | 'y'): number => Math.max(...all.map(spot => spot[axis])) - Math.min(...all.map(spot => spot[axis]));
	return span('x') <= span('y') ? spots : new Map([...spots].map(([id, { x, y }]) => [id, { x: y, y: -x }]));
};

export const compose = (playback: Playback, open: ReadonlySet<string>, tall: boolean): Composition => {
	const end = playback.momentAt(must(playback.steps.at(-1), 'last step').position);
	const members = membersOf(end.graph);
	const activity = new Map<string, number>();
	const moving = new Set<string>();
	for (const { accounts } of playback.beats) {
		for (const account of accounts) {
			moving.add(account);
			for (const id of account.split(':')) activity.set(id, (activity.get(id) ?? 0) + 1);
		}
	}
	const crowd = gatherCrowd(members, activity, open, tall, playback.individuals);
	const authored = new Map(end.graph.nodes.flatMap(({ entityId, selected }): Array<[string, Spot]> => (selected.position ? [[entityId, selected.position]] : [])));
	const written = playback.runtimes === 1 && end.graph.accounts.length > 0 && crowd.piles.length === 0 && members.every(({ id }) => authored.has(id))
		// An arrangement in depth has people behind one another; on a table they need places of their own.
		&& new Set([...authored.values()].map(({ x, y }) => `${Math.round(x)}|${Math.round(y)}`)).size === authored.size;
	const shown = new Map(crowd.piles.flatMap(({ id, members: inside }) => inside.map((member): [string, string] => [member, id])));
	const lines = end.graph.accounts.map(({ selected: { leftEntityId, rightEntityId } }) => [shown.get(leftEntityId) ?? leftEntityId, shown.get(rightEntityId) ?? rightEntityId] as const);
	const own = arrange(crowd, REACH, tall, plainName);
	const theirs = written ? spreadOut(tall ? turned(authored) : authored, lines, REACH) : null;
	// The author's places hold, unless accounts run across each other there and need not.
	const best = theirs && tangles(theirs, lines) <= tangles(own, lines) ? theirs : own;
	const spots = tall || members.length > CROWDED || new Set(members.map(({ network }) => network)).size > 1 ? best : widened(best);
	const names = new Map(members.map(({ id, name }) => [id, plainName(name)]));
	for (const { id, members: inside } of crowd.piles) names.set(id, pileName(inside.map(member => must(names.get(member), 'name'))));
	const stand = (id: string, look: Standee['look'], network: string): Standee => ({ id, look, network, name: must(names.get(id), 'name'), spot: must(spots.get(id), 'place') });
	// A crowd is mostly people with one account each: their money sets the scale, a maker's far larger account is drawn broken.
	const usual = members.length > CROWDED ? [...moving].filter(account => account.split(':').some(id => playback.people.has(id))) : [];
	const samples = Array.from({ length: SAMPLES }, (_, index) => must(playback.steps[Math.floor(((index + 1) * (playback.steps.length - 1)) / SAMPLES)], 'sample'))
		.map(({ position }) => playback.momentAt(position).replicas);
	const room = (account: string): number => {
		const [from, to] = account.split(':').map(id => spots.get(shown.get(id) ?? id));
		return from && to ? Math.max(1, Math.hypot(to.x - from.x, to.y - from.y) - BALL_RADIUS.person - BALL_RADIUS.hub * HUB_RING - CLEARANCE * 2) : REACH;
	};
	const standees = [
		...crowd.alone.map(({ id, hub, network }) => stand(id, hub ? 'hub' : 'person', network)),
		...crowd.piles.map(({ id, network }) => stand(id, 'crowd', network)),
	];
	// On the table a hub stands on its network; a sentence has to say which of two it means.
	for (const { id, name, look, network } of standees) if (look === 'hub' && standees.some(other => other.name === name && other.network !== network)) names.set(id, `${name} on ${network}`);
	const reserveToken = 1;
	const scale = scaleFor(end.amounts, [...samples, end.replicas], usual.length > 0 ? new Set(usual) : moving, reserveToken, room, playback.tokenIds);
	return {
		crowded: members.length > CROWDED, tight: tall && members.length > CROWDED, narrow: tall, crowd, pileOf: shown, spots, names,
		arrivals: arrivalsOf(playback, crowd.alone.map(({ id }) => id)), talkers: new Set(members.filter(({ peers }) => peers.length > 1).map(({ id }) => id)),
		reserveToken, scale,
		standees,
	};
};

/** Who stands for a participant on the table: itself, or its pile. */
export const shownAs = ({ pileOf }: Composition, id: string): string => pileOf.get(id) ?? id;
export const shownAccount = (composition: Composition, account: string): string => account.split(':').map(id => shownAs(composition, id)).sort().join(':');

/** Two records of the same signed frame with different money. A copy that is a signature behind is not a disagreement. */
export const disagreement = ({ selected, states }: Moment['graph']['accounts'][number]): boolean => {
	const latest = states.filter(({ height }) => height === selected.height);
	return latest.length > 1 && new Set(latest.map(({ account }) => moneyOf({ deltas: account.state.deltas }))).size > 1;
};

/** Whoever signs with others: which of the members' copies have the newest state. */
export const boardsOf = ({ graph }: Moment): Map<string, readonly boolean[]> => new Map(graph.nodes.flatMap(({ entityId, selected, states }): Array<[string, readonly boolean[]]> => {
	const members = states.filter(({ runtimeId }) => runtimeId === selected.runtimeId);
	if (members.length < 2) return [];
	const newest = Math.max(...members.map(heightOf));
	return [[entityId, members.map(member => newest > 0 && heightOf(member) === newest).sort((a, b) => Number(b) - Number(a))]];
}));
/** The two halves of a swap between networks belong to one person, who stands on both. */
export const linksOf = (standees: readonly Standee[], moved: ReadonlySet<string>): Array<readonly [string, string]> => {
	const people = standees.filter(({ id, look }) => look === 'person' && [...moved].some(account => account.split(':').includes(id)));
	return people.flatMap((one, index) => people.slice(index + 1).filter(other => other.name === one.name && other.network !== one.network).map(other => [one.id, other.id] as const));
};
const heightOf = ({ core }: Moment['graph']['nodes'][number]['selected']): number => Number((core as { height?: unknown } | null)?.height ?? 0);

/** A sentence ends with a full stop, an amount alone does not. */
const sentence = (words: string): string => (/[a-z]{2}.* .*[a-z]{2}/.test(words) && !/[.?!]$/.test(words) ? `${words}.` : words);

/** The narrator's own words; without a narrator, what the money did since the picture before. */
export const captionAt = (playback: Playback, composition: Composition, step: Step, before: Step | undefined): NetworkCaption => {
	const activity = step.events.flatMap(playback.activityOf);
	const { names } = composition;
	const moment = playback.momentAt(step.position);
	const caption = captionForStep(
		{ runtimeId: step.event.runtimeId, height: step.event.height, cues: step.cues },
		activity,
		{ labelFor: id => names.get(id.toLowerCase()) ?? '', formatAmount: (token, minor) => moment.amounts.spokenAmount(BigInt(minor), token) },
	);
	if (caption.source === 'cue') return caption;
	const said = sayMovement(step, before ? playback.momentAt(before.position) : null, moment, names, playback.people, activity, account => shownAccount(composition, account));
	if (said) {
		const piled = said.who.filter(id => composition.pileOf.has(id)).length;
		const groups = [...new Set(said.who.flatMap(id => composition.pileOf.get(id) ?? []))].map(id => names.get(id)).join(' and ');
		const inside = `${said.who.length > piled ? `${piled} of them ${piled === 1 ? 'is' : 'are'}` : piled === 1 ? 'it is' : 'all of them are'} among the “${groups}”`;
		return { ...caption, title: said.title, subtitle: sentence([said.subtitle, ...(piled > 0 ? [inside] : [])].filter(Boolean).join('; ')) };
	}
	return activity.length === 0 ? { ...caption, title: 'No money moves', subtitle: `Frame ${step.event.height}` } : caption;
};
