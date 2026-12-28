/** Everything about a recording that does not change while it plays: who stands where, and how long money is. */

import type { NetworkCaption } from '@xln/frontend/lib/network3d/timeline/networkCaption';
import { captionForStep } from '@xln/frontend/lib/network3d/timeline/networkCaption';
import { runtimeTimelineColor } from '@xln/frontend/lib/network3d/timeline/runtimeGraphTimeline';
import { GRAPH_PALETTE } from '@xln/frontend/lib/network3d/model/graphPalette';
import * as THREE from 'three';
import { arrange, spreadOut, type Spot } from './arrange';
import { CROWDED, gatherCrowd, membersOf, pileUp, oneRowEach, type Crowd } from './crowd';
import { sayMovement } from './movement';
import { spokenAmount, scaleFor, type Scale } from './money';
import { moneyOf, type Moment, type Playback, type Step } from './playback';
import type { Scene, Standee } from './scene';
import type { ViewSettings } from './settings';
import { reservesOf } from './sums';
import { must } from './must';

const REACH = 52;
const SAMPLES = 24;
/** So many accounts write their amounts on the table; above that only those in question do. */
const TALKATIVE = 5;
/** So few people are all called by name, whatever else is on the table. */
const FEW = 6;
const DISAGREE = 0xc98a1b;

export type Composition = { crowded: boolean; crowd: Crowd; /** The pile a participant is in. */ pileOf: ReadonlyMap<string, string>; spots: Map<string, Spot>; standees: Standee[]; scale: Scale; names: Map<string, string>; reserveToken: number; /** Networks where anybody ever holds a reserve; another one has nothing to show. */ plates: ReadonlySet<string> };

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
	const crowd = gatherCrowd(members, activity, open);
	const authored = new Map(end.graph.nodes.flatMap(({ entityId, selected }): Array<[string, Spot]> => (selected.position ? [[entityId, selected.position]] : [])));
	const written = playback.runtimes === 1 && crowd.piles.length === 0 && members.every(({ id }) => authored.has(id));
	const spots = written
		? spreadOut(authored, end.graph.accounts.map(({ selected }) => [selected.leftEntityId, selected.rightEntityId] as const), REACH)
		: arrange(crowd, REACH, tall);
	const names = new Map(members.map(({ id, name }) => [id, plainName(name)]));
	for (const { id, members: inside } of crowd.piles) names.set(id, pileName(inside.map(member => must(names.get(member), 'name'))));
	const stand = (id: string, look: Standee['look'], network: string): Standee => ({ id, look, network, name: must(names.get(id), 'name'), spot: must(spots.get(id), 'place') });
	// A crowd is mostly people with one account each: their money sets the scale, a maker's far larger account is drawn broken.
	const usual = members.length > CROWDED ? [...moving].filter(account => account.split(':').some(id => playback.people.has(id))) : [];
	const samples = Array.from({ length: SAMPLES }, (_, index) => must(playback.steps[Math.floor(((index + 1) * (playback.steps.length - 1)) / SAMPLES)], 'sample'))
		.map(({ position }) => playback.momentAt(position).replicas);
	const place = new Map(members.map(({ id, network }) => [id, network]));
	const plates = new Set([...samples, end.replicas].flatMap(replicas => [...replicas.values()])
		.filter(({ state }) => reservesOf(state?.reserves).length > 0).map(({ entityId }) => place.get(String(entityId).toLowerCase()) ?? ''));
	return {
		crowded: members.length > CROWDED, crowd, pileOf: new Map(crowd.piles.flatMap(({ id, members: inside }) => inside.map((member): [string, string] => [member, id]))), spots, names, reserveToken: 1, plates, scale: scaleFor(samples, usual.length > 0 ? new Set(usual) : moving, members.length > CROWDED),
		standees: [
			...crowd.alone.map(({ id, hub, network }) => stand(id, hub ? 'hub' : 'person', network)),
			...crowd.piles.map(({ id, network }) => stand(id, 'crowd', network)),
		],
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

const plain = (color: string): number => new THREE.Color(color).getHex();

export const hubsOf = ({ standees }: Composition): number => standees.filter(({ look }) => look === 'hub').length;

export const sceneAt = (options: {
	recording: string; composition: Composition; moment: Moment; step: Step; settings: ViewSettings; notes: ReadonlyMap<string, string>; selected: string | null; hovered: string | null;
}): Scene => {
	const { recording, composition, moment, step, settings, notes, selected, hovered } = options;
	const marks = new Map<string, number[]>();
	const mark = (id: string, color: number): void => void marks.set(id, [...(marks.get(id) ?? []), color]);
	const moved = new Set(step.accounts.map(account => shownAccount(composition, account)));
	if (selected) mark(selected, GRAPH_PALETTE.ink);
	if (hovered && hovered !== selected) mark(hovered, GRAPH_PALETTE.rail);
	if (composition.standees.length > 8) for (const account of moved) if (account !== selected) mark(account, GRAPH_PALETTE.quiet);
	if (settings.owners) for (const { entityId, selected: { runtimeId } } of moment.graph.nodes) if (composition.spots.has(entityId)) mark(entityId, plain(runtimeTimelineColor(runtimeId)));
	for (const { accountId, disagrees } of moment.graph.accounts.map(account => ({ accountId: account.accountId, disagrees: disagreement(account) }))) if (disagrees) mark(shownAccount(composition, accountId), DISAGREE);
	const accounts = new Set(moment.graph.accounts.map(({ accountId }) => shownAccount(composition, accountId)));
	const inQuestion = [...accounts].filter(account => account === selected || account === hovered || (selected && account.split(':').includes(selected) && accounts.size <= 40));
	const { crowded } = composition;
	const piled = pileUp(moment.replicas, composition.crowd.piles);
	const peopleShown = moved.size <= 3 ? new Set(composition.standees.filter(({ look }) => look === 'person').map(({ id }) => id)) : new Set<string>();
	const people = composition.standees.filter(({ look }) => look === 'person').length;
	const inFocus = new Set([selected, hovered, ...(moved.size <= 3 ? [...moved] : [])].flatMap(id => id?.split(':') ?? []));
	return {
		key: `${recording}|${composition.standees.map(({ id }) => id).join()}`,
		theme: settings.theme, reserves: settings.reserves, bars: settings.bars,
		standees: composition.standees, plates: composition.plates, replicas: crowded ? oneRowEach(piled, composition.reserveToken, new Set([selected, hovered, ...[...moved].filter(id => id.split(':').some(end => peopleShown.has(end)))].filter(id => id !== null))) : piled, scale: composition.scale, reserveToken: composition.reserveToken,
		about: new Set([...moved, ...[...moved].flatMap(account => account.split(':')), ...step.entities.map(id => shownAs(composition, id)), ...(step.news === 'chain' ? ['chain'] : [])]),
		marks, crowded, speaks: accounts.size <= TALKATIVE ? accounts : new Set(inQuestion), notes,
		named: new Set(composition.standees.filter(({ id, look }) => !crowded || look !== 'person' || people <= FEW || inFocus.has(id)).map(({ id }) => id)),
	};
};

/** The narrator's own words; without a narrator, what the money did since the picture before. */
export const captionAt = (playback: Playback, composition: Composition, step: Step, before: Step | undefined): NetworkCaption => {
	const { names } = composition;
	const caption = captionForStep(
		{ runtimeId: step.event.runtimeId, height: step.event.height, cues: step.cues },
		playback.activityOf(step.event),
		{ labelFor: id => names.get(id.toLowerCase()) ?? '', formatAmount: (token, minor) => spokenAmount(BigInt(minor), token) },
	);
	if (caption.source === 'cue') return caption;
	const said = sayMovement(step, before ? playback.momentAt(before.position) : null, playback.momentAt(step.position), names, playback.people);
	return said ? { ...caption, ...said } : caption;
};
