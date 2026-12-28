import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeRecording } from '@xln/core/scenarios/recording';
import { deriveDelta } from '@xln/core/account/utils';
import { arrange, spreadOut } from './arrange';
import { captionAt, compose, disagreement, sceneAt } from './composition';
import { CROWDED, deriveShown, gatherCrowd, membersOf, pileUp } from './crowd';
import { growRecording } from './live';
import { notesOf } from './movement';
import { createPlayback } from './playback';
import { parseRecordingList, readRecording } from './recordings';
import { DEFAULT_SETTINGS } from './settings';
import { sumNetwork } from './sums';

const FOLDER = join(import.meta.dir, '../../../../frontend/static/recordings');
const open = (id: string) => readRecording(new Uint8Array(readFileSync(join(FOLDER, `${id}.xln`))));
const list = parseRecordingList(JSON.parse(readFileSync(join(FOLDER, 'index.json'), 'utf8')));

test('the public list names every file of the folder and nothing else', () => {
	const files = readdirSync(FOLDER).filter(name => name.endsWith('.xln')).map(name => name.slice(0, -4)).sort();
	expect(list.map(({ id }) => id).sort()).toEqual(files);
	expect(existsSync(join(FOLDER, 'ahb.xln'))).toBe(true);
});

test('every public recording opens, says something at every beat and never disagrees with itself at the end', async () => {
	for (const { id, runtimes } of list) {
		const recording = await open(id);
		expect(recording.runtimes.length).toBe(runtimes);
		const playback = createPlayback(recording);
		const composition = compose(playback, new Set(), false);
		for (const { spot, name } of composition.standees) {
			expect([Number.isFinite(spot.x), Number.isFinite(spot.y), name.length > 0]).toEqual([true, true, true]);
		}
		playback.beats.forEach((step, index) => expect(captionAt(playback, composition, step, playback.beats[index - 1]).title).not.toBe(''));
		expect(playback.momentAt(playback.steps.at(-1)!.position).graph.accounts.filter(disagreement)).toEqual([]);
	}
}, 30_000);

test('a written recording reads back as the same frames', async () => {
	const recording = await open('ahb');
	const again = await readRecording(await encodeRecording(recording as never));
	expect(again).toEqual(recording);
});

test('a file that is not a recording is refused', async () => {
	await expect(readRecording(new TextEncoder().encode('{"schema":"other"}'))).rejects.toThrow('RECORDING_SCHEMA_INVALID');
});

test('a recording without a usable frame is refused before the table mounts', async () => {
	const recording = await open('ahb');
	const { name, trail } = recording.runtimes[0]!;
	const first = trail.index.frames[0]!;
	for (const frames of [[], [{ ...first, timestamp: 0 }]]) {
		const index = { ...trail.index, frames };
		const empty = { name, trail: { ...trail, index, frames: {} } };
		expect(() => createPlayback({ ...recording, runtimes: [empty] })).toThrow('RECORDING_NO_FRAMES');
	}
});

test('piles hold exactly the money of their members', async () => {
	const playback = createPlayback(await open('payments-20'));
	const { graph, replicas } = playback.momentAt(playback.steps.at(-1)!.position);
	const crowd = gatherCrowd(membersOf(graph), new Map(), new Set());
	expect(crowd.piles.length).toBeGreaterThan(0);
	expect(crowd.alone.length + crowd.piles.reduce((sum, { members }) => sum + members.length, 0)).toBe(membersOf(graph).length);
	const money = (sums: ReturnType<typeof sumNetwork>) => [...sums].map(([token, { collateral, owed, unused, held }]) => [token, collateral, owed, unused, held]);
	expect(money(sumNetwork(pileUp(replicas, crowd.piles)))).toEqual(money(sumNetwork(replicas)));
});

test('a debt of one member is not set off against a claim of another', () => {
	const delta = (offdelta: bigint) => ({
		tokenId: 1, collateral: 0n, ondelta: 0n, offdelta, leftCreditLimit: 100n, rightCreditLimit: 100n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
	}) as never;
	const shares = [{ delta: delta(40n), peerIsLeft: true }, { delta: delta(-40n), peerIsLeft: true }];
	const sum = deriveShown({ shares, leftHold: 0n, rightHold: 0n } as never, true);
	const [first, second] = shares.map(({ delta: own }) => deriveDelta(own, true));
	expect(sum.outPeerCredit).toBe(first!.outPeerCredit + second!.outPeerCredit);
	expect(sum.inOwnCredit).toBe(first!.inOwnCredit + second!.inOwnCredit);
	expect(sum.outPeerCredit > 0n && sum.inOwnCredit > 0n).toBe(true);
});

test('a pile taken apart shows its members', async () => {
	const playback = createPlayback(await open('payments-20'));
	const whole = compose(playback, new Set(), false);
	const apart = compose(playback, new Set([whole.crowd.piles[0]!.id]), false);
	expect(apart.standees.length).toBe(whole.standees.length - 1 + whole.crowd.piles[0]!.members.length);
});

test('nobody stands on anybody', () => {
	const leaves = Array.from({ length: 24 }, (_, index) => ({ id: `u${index}`, name: `u${index}`, hub: false, network: 'a', peers: ['h'] }));
	const hub = { id: 'h', name: 'h', hub: true, network: 'a', peers: leaves.map(({ id }) => id) };
	const spots = [...arrange({ alone: [hub, ...leaves], piles: [] }, 52, false).values()];
	const nearest = Math.min(...spots.flatMap((from, index) => spots.slice(index + 1).map(to => Math.hypot(from.x - to.x, from.y - to.y))));
	expect(nearest).toBeGreaterThan(10);
	const spread = spreadOut(new Map([['a', { x: 0, y: 0 }], ['b', { x: 1, y: 0 }]]), [['a', 'b']], 52);
	expect(Math.abs(spread.get('a')!.x - spread.get('b')!.x)).toBeGreaterThanOrEqual(52);
});

test('a swap between networks is told as one swap', async () => {
	const playback = createPlayback(await open('swap-between-networks'));
	const composition = compose(playback, new Set(), false);
	const titles = playback.beats.map((step, index) => captionAt(playback, composition, step, playback.beats[index - 1]));
	expect(titles.map(({ title }) => title)).toContain('Wallet swaps 25,505.1 USDC for 10.2 WETH');
	expect(composition.crowded).toBe(composition.names.size - composition.crowd.piles.length > CROWDED);
});

test('a payment is written under the one who paid and the one who received, a deposit under nobody', async () => {
	const playback = createPlayback(await open('ahb'));
	const names = compose(playback, new Set(), false).names;
	const written = playback.beats.map((step, index) => {
		const before = playback.beats[index - 1];
		const notes = notesOf(step, before ? playback.momentAt(before.position) : null, playback.momentAt(step.position), playback.people);
		if (step.news === 'chain') expect(notes.size).toBe(0);
		return [...notes].map(([id, note]) => `${names.get(id)} ${note}`);
	}).flat();
	expect(written).toContain('Bob +125,000 USDC');
	expect(written.some(line => /^Alice −125,00\d/.test(line))).toBe(true);
});

test('a live recording keeps one frame per height, in order, and the scene can be drawn from it', async () => {
	const { trail } = (await open('ahb')).runtimes[0]!;
	const frames = trail.index.frames.slice(0, 40).map(({ height }) => trail.frames[String(height)]!);
	let live = growRecording(null, frames[0]!);
	for (const frame of [...frames.slice(1), frames[5]!]) live = growRecording(live, frame);
	expect(live.runtimes[0]!.trail.index.frames.map(({ height }) => height)).toEqual(frames.map(({ height }) => height));
	const playback = createPlayback(live);
	const step = playback.beats.at(-1)!;
	const composition = compose(playback, new Set(), false);
	const scene = sceneAt({ recording: 'live', composition, moment: playback.momentAt(step.position), step, settings: DEFAULT_SETTINGS, notes: new Map(), selected: null, hovered: null });
	expect(scene.standees.length).toBe(composition.standees.length);
});
