/**
 * One line of time for every Runtime of a recording.
 *
 * Each step is one committed frame of one Runtime. The two sides of an account commit the same
 * account frame one after the other; only the first brings news. So a step counts as news when it
 * holds an account height nobody had before, or moves a reserve or an on-chain debt.
 */

import { deriveDelta } from '@xln/core/account/utils';
import type { RuntimeActivityEvent, RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import { activeNetworkMachineCue, cueBeatsAt, type NetworkMachineCue } from '@xln/frontend/lib/network3d/networkMachine';
import {
	mergeRuntimeGraphProjections, projectRuntimeGraphFrame, type MergedRuntimeGraph, type RuntimeGraphProjection,
} from '@xln/frontend/lib/network3d/runtimeGraphProjection';
import { materializeRuntimeGraphReplicas } from '@xln/frontend/lib/network3d/runtimeGraphRender';
import { mergeRuntimeTimelineIndexes, type RuntimeTimelineFrame } from '@xln/frontend/lib/network3d/timeline/runtimeGraphTimeline';
import type { GraphReplicaLike } from '@xln/frontend/lib/view/panels/graph3d/graph3d-helpers';
import { CROWDED } from './crowd';
import type { OpenRecording } from './recordings';
import { must } from './must';
import { amountsFor, type Amounts } from './money';
import { debtsOf, reservesOf } from './sums';

export type NewsKind = 'money' | 'chain' | 'dispute' | 'none';

export type Step = {
	event: RuntimeTimelineFrame;
	/** The frames it tells of: one, or all of its chapter; `event` is the last. */
	events: readonly RuntimeTimelineFrame[];
	/** How many frames of the recording are committed by then, this one included. */
	position: number;
	cues: NetworkMachineCue[];
	news: NewsKind;
	/** Accounts whose money or terms this frame changed first. */
	accounts: readonly string[];
	/** Those of them whose balance changed: not only a hold, an order or a limit. */
	moved: readonly string[];
	/** Entities whose reserve or debt it changed. */
	entities: readonly string[];
};

/** What the table shows at one moment. */
export type Moment = { amounts: Amounts; graph: MergedRuntimeGraph; replicas: Map<string, GraphReplicaLike> };

/** A file has fixed steps. A live window has one Runtime and its indices move as old frames drop out. */
export type Cursor = number | 'latest' | { height: number };

export function cursorAt(steps: readonly Step[], at: number, live: boolean): Cursor {
	if (!live) return at;
	return at === steps.length - 1 ? 'latest' : { height: must(steps[at], 'step').event.height };
}

export function locateCursor(frames: readonly Step[], stops: readonly Step[], cursor: Cursor) {
	if (typeof cursor === 'number') return { steps: stops, at: Math.min(cursor, stops.length - 1), expired: false };

	// Story may omit a hub-only change of terms. Live must still reach the newest frame.
	const latest = must(frames.at(-1), 'latest frame');
	const steps = stops.at(-1)?.position === latest.position ? stops : [...stops, latest];
	if (cursor === 'latest') return { steps, at: steps.length - 1, expired: false };

	const held = frames.find(step => step.event.height === cursor.height);
	const selected = held ?? must(frames[0], 'first frame');
	const at = steps.findLastIndex(step => step.position < selected.position) + 1;
	// A new grouping can skip the paused frame. Keep that single stop until the viewer moves.
	const visible = steps[at]?.position === selected.position ? steps : [...steps.slice(0, at), selected, ...steps.slice(at)];
	return { steps: visible, at, expired: !held };
}

export type Playback = {
	runtimes: number;
	frames: number;
	steps: Step[];
	/** Steps that bring news or a word of the narrator. */
	story: number[];
	/** The same story in at most `MOST_BEATS` parts: a long run is watched part by part. */
	beats: Step[];
	/** Participants with one account, the ones a network is there for. */
	people: ReadonlySet<string>;
	/** Include currencies that disappear between the samples used to size the scene. */
	tokenIds: ReadonlySet<number>;
	/** An on-chain balance or claim belongs to a named participant throughout playback. */
	individuals: ReadonlySet<string>;
	momentAt(position: number): Moment;
	activityOf(event: RuntimeTimelineFrame): readonly RuntimeActivityEvent[];
};

type Entity = RuntimeAdapterGraphFrame['entities'][number];
type Account = Entity['accounts']['items'][number];

const text = (value: unknown): string => JSON.stringify(value, (_, part: unknown) =>
	typeof part === 'bigint' ? `${part}n` : part instanceof Map ? [...part] : part) ?? '';

export const moneyOf = ({ deltas }: Pick<Account, 'deltas'>): string =>
	text([...deltas].map(([token, delta]) => [
		token, delta.collateral, deriveDelta(delta, true).delta, delta.leftCreditLimit, delta.rightCreditLimit, delta.leftHold, delta.rightHold,
	]));

const accountId = (account: Account): string => `${account.leftEntity}:${account.rightEntity}`.toLowerCase();

type News = Pick<Step, 'news' | 'accounts' | 'moved' | 'entities'>;
const NO_NEWS: News = { news: 'none', accounts: [], moved: [], entities: [] };

const balancesOf = ({ deltas }: Account): string => text([...deltas].map(([token, delta]) => [token, deriveDelta(delta, true).delta]));

/** Reads the frames in order and remembers the newest copy of every account. */
const createNewsReader = (tokenIds: Set<number>, individuals: Set<string>): ((frame: RuntimeAdapterGraphFrame) => News) => {
	const seen = new Map<string, Entity>();
	const accounts = new Map<string, { height: number; money: string; balances: string; disputed: boolean }>();
	const chain = new Map<string, { height: number; money: string }>();
	return (frame) => {
		const changed: string[] = [];
		const moved: string[] = [];
		const entities: string[] = [];
		let disputed = false;
		for (const entity of frame.entities) {
			const id = entity.summary.entityId.toLowerCase();
			const key = `${frame.runtimeId}|${id}`;
			if (seen.get(key) === entity) continue; // The file wrote it once: this frame left it alone.
			seen.set(key, entity);
			const debts = debtsOf(entity.core);
			for (const { tokenId, creditor } of debts) {
				tokenIds.add(tokenId);
				individuals.add(id);
				individuals.add(creditor.toLowerCase());
			}
			for (const [token] of reservesOf(entity.core?.reserves)) {
				tokenIds.add(token);
				individuals.add(id);
			}
			const onChain = text([entity.core?.reserves, debts]);
			// Every signer of a board has its own copy, and some are behind: an older one brings no news.
			const [known, at] = [chain.get(id), Number(entity.core?.height ?? 0)];
			if (!known || at >= known.height) {
				if (known && known.money !== onChain) entities.push(id);
				chain.set(id, { height: at, money: onChain });
			}
			for (const account of entity.accounts.items) {
				const id = accountId(account);
				const known = accounts.get(id);
				const height = Number(account.currentHeight);
				const inDispute = Boolean(account.activeDispute);
				if (inDispute && !known?.disputed) disputed = true;
				else if (known && height <= known.height) continue;
				for (const token of account.deltas.keys()) tokenIds.add(token);
				const money = moneyOf(account);
				const balances = balancesOf(account);
				accounts.set(id, { height, money, balances, disputed: inDispute });
				if (!known || known.money !== money || inDispute !== known.disputed) changed.push(id);
				if (known && known.balances !== balances) moved.push(id);
			}
		}
		return { accounts: changed, moved, entities, news: disputed ? 'dispute' : entities.length > 0 ? 'chain' : changed.length > 0 ? 'money' : 'none' };
	};
};

const whoIsWho = ({ nodes, accounts }: MergedRuntimeGraph): { people: Set<string>; size: number } => {
	const held = new Map<string, number>(nodes.map(({ entityId }) => [entityId, 0]));
	for (const { accountId: id } of accounts) for (const end of id.split(':')) held.set(end, (held.get(end) ?? 0) + 1);
	const hubs = new Set(nodes.filter(({ selected }) => selected.isHub).map(({ entityId }) => entityId));
	return { people: new Set([...held].filter(([id, count]) => count === 1 && !hubs.has(id)).map(([id]) => id)), size: held.size };
};

const MOST_BEATS = 120;
const LOUDEST: readonly NewsKind[] = ['none', 'money', 'chain', 'dispute'];

const joined = (inside: readonly Step[]): Step => ({
	...must(inside.at(-1), 'beat'),
	events: inside.flatMap(({ events }) => events),
	accounts: [...new Set(inside.flatMap(({ accounts }) => accounts))], moved: [...new Set(inside.flatMap(({ moved }) => moved))], entities: [...new Set(inside.flatMap(({ entities }) => entities))],
	news: must(LOUDEST[Math.max(...inside.map(({ news }) => LOUDEST.indexOf(news)))], 'news'),
});

/**
 * What the narrator says holds from its first frame to its last. The story shows the last one, with the money where the
 * words say it is; the frames between are there under "Changes" and "Frames". A frame without news closes the beat before it.
 */
const gatherChapters = (steps: readonly Step[]): Step[] => {
	const chapters: Step[][] = [];
	const thought = (step: Step | undefined): string | undefined => step && activeNetworkMachineCue(step.cues)?.id;
	for (const step of steps) {
		const open = chapters.at(-1);
		const last = open?.at(-1);
		if (open && (thought(step) ? thought(step) === thought(last) : step.news === 'none')) open.push(step);
		else chapters.push([step]);
	}
	return chapters.map(joined);
};

const gatherBeats = (steps: readonly Step[]): Step[] => {
	if (steps.length <= MOST_BEATS || steps.some(({ cues }) => cues.length > 0)) return [...steps];
	const size = steps.length / MOST_BEATS;
	return Array.from({ length: MOST_BEATS }, (_, index): Step => {
		return joined(steps.slice(Math.round(index * size), Math.round((index + 1) * size)));
	});
};

export const createPlayback = (recording: OpenRecording): Playback => {
	const runtimes = new Map(recording.runtimes.map(({ name, trail }) => [trail.runtimeId.toLowerCase(), { name, trail }]));
	if (runtimes.size !== recording.runtimes.length) throw new Error('RECORDING_RUNTIME_DUPLICATE');
	const events = mergeRuntimeTimelineIndexes(recording.runtimes.map(({ trail }) => trail.index)).map(({ changed }) => must(changed[0], 'event'));
	if (!events.length) throw new Error('RECORDING_NO_FRAMES');
	const cues = recording.runtimes.flatMap(({ trail }) => trail.cues ?? []);
	const frameOf = (event: RuntimeTimelineFrame): RuntimeAdapterGraphFrame => {
		const frame = runtimes.get(event.runtimeId)?.trail.frames[String(event.height)];
		if (!frame) throw new Error(`RECORDING_FRAME_MISSING:${event.runtimeId}:h${event.height}`);
		return frame;
	};

	const amounts = amountsFor(recording.catalog, recording.catalogFor);
	const tokenIds = new Set<number>();
	const individuals = new Set<string>();
	const readNews = createNewsReader(tokenIds, individuals);
	const steps = events.flatMap((event, index): Step[] => {
		const news = readNews(frameOf(event));
		const at = { event, events: [event], position: index + 1 };
		// Several narrated beats may start on one frame; what it changed belongs to the last of them.
		const beats = cueBeatsAt(cues, event);
		return beats.map((spoken, beat) => ({ ...at, cues: spoken, ...(beat === beats.length - 1 ? news : NO_NEWS) }));
	});

	const projections = new Map<RuntimeAdapterGraphFrame, RuntimeGraphProjection>();
	const project = (event: RuntimeTimelineFrame): RuntimeGraphProjection => {
		const frame = frameOf(event);
		const known = projections.get(frame);
		if (known) return known;
		const projection = projectRuntimeGraphFrame(frame, { runtimeId: event.runtimeId, label: must(runtimes.get(event.runtimeId), 'Runtime').name, adapterKind: 'browser' });
		projections.set(frame, projection);
		return projection;
	};
	/** A step is shown beside the one before it; both stay at hand. */
	const recent = new Map<number, Moment>();
	const momentAt = (position: number): Moment => {
		const known = recent.get(position);
		if (known) return known;
		const newest = new Map<string, RuntimeTimelineFrame>();
		for (let index = position - 1; index >= 0 && newest.size < runtimes.size; index -= 1) {
			const event = must(events[index], 'event');
			if (!newest.has(event.runtimeId)) newest.set(event.runtimeId, event);
		}
		const graph = mergeRuntimeGraphProjections([...newest.values()].map(project), 'height');
		const moment = { amounts, graph, replicas: materializeRuntimeGraphReplicas(graph) };
		recent.set(position, moment);
		if (recent.size > 4) recent.delete(must([...recent.keys()][0], 'moment'));
		return moment;
	};

	const activity = new Map<string, RuntimeActivityEvent[]>();
	for (const [runtimeId, { trail }] of runtimes) {
		for (const event of trail.activity) {
			const key = `${runtimeId}:${event.height}`;
			activity.set(key, [...(activity.get(key) ?? []), event]);
		}
	}

	const said = new Set<string>();
	const story = steps.flatMap((step, index) => {
		const opening = step.cues.filter(({ id }) => !said.has(id));
		for (const { id } of opening) said.add(id);
		return step.news !== 'none' || opening.length > 0 || index === steps.length - 1 ? [index] : [];
	});
	const { people, size } = whoIsWho(momentAt(events.length).graph);
	// Makers renew their orders all the time. In a crowd the story is what reaches people or moves a balance.
	const matters = ({ news, accounts, moved }: Step): boolean =>
		size <= CROWDED || news !== 'money' || moved.length > 0 || accounts.some(id => id.split(':').some(end => people.has(end)));
	const told = story.map(index => must(steps[index], 'step')).filter(matters);
	return { runtimes: runtimes.size, frames: events.length, steps, story, beats: gatherBeats(gatherChapters(told.length > 0 ? told : steps)), people, tokenIds, individuals, momentAt, activityOf: ({ runtimeId, height }) => activity.get(`${runtimeId}:${height}`) ?? [] };
};
