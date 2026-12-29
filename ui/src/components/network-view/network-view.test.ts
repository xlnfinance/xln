import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeRecording } from '@xln/core/scenarios/recording';
import { deriveDelta } from '@xln/core/account/utils';
import { arrange, besideFrom, spreadOut } from './arrange';
import { captionAt, compose, disagreement, sceneAt } from './composition';
import { CROWDED, deriveShown, gatherCrowd, membersOf, pileUp } from './crowd';
import { participantAccounts } from './Inspector';
import { growRecording } from './live';
import { notesOf, sayMovement } from './movement';
import { createPlayback, cursorAt, locateCursor } from './playback';
import { parseRecordingList, readRecording } from './recordings';
import { BALL_RADIUS, CLEARANCE, HUB_RING, drawScene, FAN, fitRow, lengthOf } from './scene';
import { DEFAULT_SETTINGS } from './settings';
import { amountsFor } from './money';
import { debtsOf, reservesOf, sumAccounts, sumNetwork } from './sums';
import { playbackKey } from './TimeMachine';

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

test('a reserve uses the recording’s own units even when another recording reuses its token number', async () => {
	const registration = await open('live-registration');
	const playback = createPlayback(registration);
	const deposit = playback.steps.find(step => {
		const moment = playback.momentAt(step.position);
		return [...moment.replicas.values()].some(({ state }) =>
			reservesOf(state?.reserves).some(([token, amount]) => token === 4 && amount === 2_500_000_001n));
	});
	if (!deposit) throw new Error('Registration deposit missing from recording');
	const { amounts } = playback.momentAt(deposit.position);
	const other = createPlayback(await open('ahb'));
	expect(other.momentAt(other.steps[0]!.position).amounts.fullAmount(1_000_000n, 1)).toBe('1 USDC');
	expect(amounts.fullAmount(1_000_000n, 1)).toBe('1 USDT');
	expect(amounts.fullAmount(2_500_000_001n, 4)).toBe('25.00000001 LRB');
	expect(amounts.shortAmount(2_500_000_001n, 4)).toBe('25.00000001 LRB');
	expect(amounts.spokenAmount(1n, 4)).toBe('0.00000001 LRB');

	const { catalog, ...unlabelled } = registration;
	expect(catalog?.has(4)).toBe(true);
	const raw = createPlayback(unlabelled).momentAt(deposit.position).amounts;
	expect(raw.fullAmount(2_500_000_001n, 4)).toBe('2,500,000,001 base units (#4)');
	expect(raw.unlimited(100_000_000_000n, 4)).toBe(false);
});

test('Figures keeps unknown token numbers separate across participants and accounts', async () => {
	const playback = createPlayback(await open('swap-between-networks'));
	const { replicas, graph, amounts } = playback.momentAt(playback.steps.at(-1)!.position);
	const raw = amountsFor(undefined);
	const reserves = sumNetwork(replicas, raw).filter(({ token, sums }) => token === 1 && sums.reserves > 0n);
	expect(reserves.map(row => row.sums.reserves)).toEqual(Array(6).fill(2_000_000_000_000n));
	expect(new Set(reserves.map(row => row.source)).size).toBe(6);
	const known = sumNetwork(replicas, amounts).filter(row => row.token === 1);
	expect(known.map(row => row.sums.reserves)).toEqual([12_000_000_000_000n]);

	const individual = sumAccounts(graph.accounts, raw).filter(row => row.token === 1);
	expect(individual.length).toBeGreaterThan(1);
	expect(individual.map(row => row.source)).toEqual(graph.accounts.flatMap(account =>
		sumAccounts([account], raw).filter(row => row.token === 1).map(() => account.accountId)));
	const shared = sumAccounts(graph.accounts, amounts).filter(row => row.token === 1);
	expect(shared).toHaveLength(1);
	expect(shared[0]!.sums.unused).toBe(individual.reduce((sum, row) => sum + row.sums.unused, 0n));
});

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
	const { graph, replicas, amounts } = playback.momentAt(playback.steps.at(-1)!.position);
	const crowd = gatherCrowd(membersOf(graph), new Map(), new Set());
	expect(crowd.piles.length).toBeGreaterThan(0);
	expect(crowd.alone.length + crowd.piles.reduce((sum, { members }) => sum + members.length, 0)).toBe(membersOf(graph).length);
	const money = (sums: ReturnType<typeof sumNetwork>) => sums.map(({ token, sums: { collateral, owed, unused, held } }) => [token, collateral, owed, unused, held]);
	expect(money(sumNetwork(pileUp(replicas, crowd.piles), amounts))).toEqual(money(sumNetwork(replicas, amounts)));
});

test('a debt retains a scale after the last account and reserve in its currency disappear', async () => {
	const { trail } = (await open('bank-default')).runtimes[0]!;
	const frame = Object.values(trail.frames).find(candidate => candidate.entities.some(entity => debtsOf(entity.core).length))!;
	// Project the recorded queue alone, in a local unit seen only on the first frame.
	const tokenId = 47;
	const entities = frame.entities.map(entity => ({
		...entity,
		core: entity.core && { ...entity.core, reserves: new Map<number, bigint>(), debts: debtsOf(entity.core).map(debt => ({ ...debt, tokenId })) },
		accounts: { ...entity.accounts, items: [] },
	}));
	const after = entities.map(entity => ({ ...entity, core: entity.core && { ...entity.core, debts: [] } }));
	let live = growRecording(null, { ...frame, entities });
	// Keep the rest of the timeline so the initial debt falls outside the 24 size samples.
	for (const { height } of trail.index.frames) {
		if (height > frame.height) live = growRecording(live, { ...trail.frames[String(height)]!, entities: after });
	}
	const playback = createPlayback(live);
	expect(playback.steps.length).toBeGreaterThan(25);
	const step = playback.steps[0]!;
	const moment = playback.momentAt(step.position);
	const composition = compose(playback, new Set(), false);
	const scene = sceneAt({ recording: 'live', composition, moment, step, settings: DEFAULT_SETTINGS, notes: new Map(), selected: null, hovered: null, focus: { accounts: new Set(), news: new Map() } });
	expect(moment.amounts.hasUnit(tokenId)).toBe(false);
	expect(drawScene(scene, scene.replicas).tubes.some(tube => tube.debt && tube.id.endsWith(`:${tokenId}`))).toBe(true);
});

test('grouping keeps reserves and both ends of an on-chain debt visible at either width', async () => {
	const recording = await open('payments-20');
	// Use the final recorded accounts, with one local reserve per owner and one unpaid claim per customer.
	const runtimes = recording.runtimes.map(({ name, trail }) => {
		const last = trail.index.frames.at(-1)!;
		const frame = trail.frames[String(last.height)]!;
		const entities = frame.entities.map(entity => {
			if (!entity.core) return entity;
			const id = entity.summary.entityId.toLowerCase();
			const account = entity.accounts.items[0];
			const creditor = account && (account.leftEntity.toLowerCase() === id ? account.rightEntity : account.leftEntity);
			const reserves = new Map(entity.core.reserves).set(47, 123n);
			const debts = creditor ? [{ creditor, tokenId: 48, remaining: 19n, queueIndex: 1 }] : [];
			return { ...entity, core: { ...entity.core, reserves, debts } };
		});
		return { name, trail: { ...trail, frames: { [last.height]: { ...frame, entities } }, index: { ...trail.index, frames: [last] } } };
	});
	const playback = createPlayback({ ...recording, runtimes });
	const moment = playback.momentAt(playback.steps.at(-1)!.position);
	const balances = (rows: ReturnType<typeof sumNetwork>) => rows.filter(row => row.token === 47 || row.token === 48);
	const expected = balances(sumNetwork(moment.replicas, moment.amounts));
	expect(expected.some(row => row.sums.debts === 19n)).toBe(true);
	expect(expected.some(row => row.sums.reserves === 123n)).toBe(true);
	for (const tall of [false, true]) {
		const composition = compose(playback, new Set(), tall);
		const shown = pileUp(moment.replicas, composition.crowd.piles);
		expect(balances(sumNetwork(shown, moment.amounts))).toEqual(expected);
		const ids = new Set(composition.standees.map(standee => standee.id));
		for (const { state } of shown.values()) {
			for (const debt of debtsOf(state)) expect(ids.has(debt.creditor.toLowerCase())).toBe(true);
		}
	}
}, 30_000);

test('the inspector can show every account of a large group in recording order', async () => {
	const playback = createPlayback(await open('payments-100'));
	const { graph } = playback.momentAt(playback.steps.at(-1)!.position);
	const group = new Set(graph.accounts.flatMap(({ accountId }) => accountId.split(':')));
	const ids = graph.accounts.map(({ accountId }) => accountId);
	expect(ids.length).toBeGreaterThan(60);
	const pages = Math.ceil(ids.length / 60);
	for (let page = 1; page <= pages; page++) {
		const { shown, total, next } = participantAccounts(graph, group, page);
		expect(total).toBe(ids.length);
		expect(shown.map(({ accountId }) => accountId)).toEqual(ids.slice(0, page * 60));
		expect(next).toBe(ids.slice(page * 60, (page + 1) * 60).length);
	}
	const member = graph.accounts[0]!.selected.leftEntityId;
	const single = participantAccounts(graph, new Set([member]), pages);
	expect(single.shown.map(({ accountId }) => accountId)).toEqual(ids.filter(id => id.split(':').includes(member)));
	expect(single.next).toBe(0);
}, 30_000);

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
	const spots = [...arrange({ alone: [hub, ...leaves], piles: [] }, 52, false, name => name).values()];
	const nearest = Math.min(...spots.flatMap((from, index) => spots.slice(index + 1).map(to => Math.hypot(from.x - to.x, from.y - to.y))));
	expect(nearest).toBeGreaterThan(10);
	const spread = spreadOut(new Map([['a', { x: 0, y: 0 }], ['b', { x: 1, y: 0 }]]), [['a', 'b']], 52);
	expect(Math.abs(spread.get('a')!.x - spread.get('b')!.x)).toBeGreaterThanOrEqual(52);
});

test('a swap between networks is told as one swap', async () => {
	const recording = await open('swap-between-networks');
	const playback = createPlayback(recording);
	const composition = compose(playback, new Set(), false);
	const titles = playback.beats.map((step, index) => captionAt(playback, composition, step, playback.beats[index - 1]));
	const index = titles.findIndex(({ title }) => title === 'Wallet swaps 25,505.10 USDC for 10.20 WETH');
	expect(index).toBeGreaterThanOrEqual(0);
	expect(composition.crowded).toBe(composition.names.size - composition.crowd.piles.length > CROWDED);

	// The same account changes without a shared registry establish no exchange between those networks.
	const { catalog, ...file } = recording;
	expect(catalog).toBeDefined();
	const raw = createPlayback(file);
	const caption = captionAt(raw, compose(raw, new Set(), false), raw.beats[index]!, raw.beats[index - 1]);
	expect(caption.title).toMatch(/^\d+ balances change$/);
	expect(caption.subtitle).toContain('Figures');
});

test('unknown reserve units remain visible for one entity and never add across the recorded networks', async () => {
	const { catalog, ...file } = await open('swap-between-networks');
	expect(catalog).toBeDefined();
	const playback = createPlayback(file);
	const step = playback.steps.at(-1)!;
	const now = playback.momentAt(step.position);
	const entities = sumNetwork(now.replicas, now.amounts)
		.filter(({ token, sums }) => token === 1 && sums.reserves > 0n)
		.map(({ source }) => source);
	expect(new Set(entities).size).toBe(6);
	// Project the recorded final reserves once as a group and once for just one Entity.
	const describe = (ids: string[]) => sayMovement(
		{ ...step, news: 'chain', accounts: [], entities: ids }, null, now, new Map(), playback.people, [], id => id,
	);
	const group = describe(entities);
	expect(group?.title).toBe('6 reserves change');
	expect(group?.subtitle).toContain('Figures');
	const single = describe(entities.slice(0, 1));
	expect(`${single?.title} ${single?.subtitle}`).toContain('2,000,000,000,000 base units (#1)');
});

test('no public recording speaks in frame numbers', async () => {
	for (const { id } of list) {
		const playback = createPlayback(await open(id));
		const composition = compose(playback, new Set(), false);
		const titles = playback.beats.map((step, index) => captionAt(playback, composition, step, playback.beats[index - 1]).title);
		expect({ id, numbered: titles.filter(title => /^Frame \d/.test(title)) }).toEqual({ id, numbered: [] });
	}
}, 30_000);

test('one common length cuts only the parts that are too long, and the row keeps to its room', () => {
	const part = (amount: bigint, kind: 'owed' | 'credit' = 'owed') => ({ kind, side: 'left', held: false, amount }) as const;
	const row = fitRow([part(10n), part(500n), part(900n)], 1, 100);
	expect(row.map(({ length }) => length)).toEqual([10, 45, 45]);
	expect(row.map(({ cut }) => cut)).toEqual([false, true, true]);
	expect(fitRow([part(10n), part(20n)], 1, 100).map(({ length, cut }) => [length, cut])).toEqual([[10, false], [20, false]]);
	// Unused credit has the scale of money; more than the room holds is shared out, each side by its share.
	expect(fitRow([part(30n, 'credit'), part(20n), part(10n, 'credit')], 1, 100).map(({ length, cut }) => [length, cut])).toEqual([[30, false], [20, false], [10, false]]);
	expect(fitRow([part(300n, 'credit'), part(20n), part(100n, 'credit')], 1, 100).map(({ length, cut }) => [length, cut])).toEqual([[60, false], [20, false], [20, false]]);
	const [money, glass] = fitRow([part(500n), part(1n, 'credit')], 1, 100, 5);
	expect([money!.cut, glass!.cut]).toEqual([true, false]);
	expect(money!.length + glass!.length).toBeCloseTo(100, 6);
});

test('an amount is as long wherever it stands, more is never shorter than less, and little is still seen', () => {
	const lengths = [0.0001, 0.5, 1, 2, 5, 7.9, 8, 9, 40].map(real => lengthOf(real, 5));
	expect([...lengths].sort((a, b) => a - b)).toEqual(lengths);
	expect(lengthOf(0, 5)).toBe(0);
	expect(lengthOf(40, 5)).toBe(40);
	expect(lengthOf(0.5, 5)).toBeGreaterThan(1.9);
	const part = (amount: bigint) => ({ kind: 'owed', side: 'left', held: false, amount }) as const;
	expect(fitRow([part(2n)], 1, 100, 5)[0]!.length).toBe(fitRow([part(2n), part(60n)], 1, 100, 5)[0]!.length);
});

test('everything of an account stands between its two balls, and reaches from one to the other', async () => {
	for (const id of ['bank-default', 'dispute-lifecycle', 'ahb', 'payments-20', 'swap-between-networks']) {
		const playback = createPlayback(await open(id));
		for (const tall of [false, true]) {
			const composition = compose(playback, new Set(), tall);
			for (const step of playback.beats) {
				const scene = sceneAt({ recording: id, composition, moment: playback.momentAt(step.position), step, settings: DEFAULT_SETTINGS, notes: new Map(), selected: null, hovered: null, focus: { accounts: new Set(), news: new Map() } });
				const { tubes, rails } = drawScene(scene, scene.replicas);
				for (const { account, from, to, middle, half, aside, knob, parts } of tubes) {
					const distance = Math.hypot(to.x - from.x, to.y - from.y);
					expect(middle - half).toBeGreaterThan(BALL_RADIUS.person * 0.99);
					expect(middle + half).toBeLessThan(distance - BALL_RADIUS.person * 0.99);
					expect(Math.abs(aside)).toBeLessThan(BALL_RADIUS.person);
					expect(knob === null || Math.abs(knob) <= half).toBe(true);
					const open = Math.max(middle - half - BALL_RADIUS.hub * HUB_RING, distance - BALL_RADIUS.hub * HUB_RING - middle - half);
					// Around a busy hub the accounts begin where they are clear of each other.
					const busy = account.split(':').some(id => new Set([...tubes.map(tube => tube.account), ...rails.map(rail => rail.id.split(':').slice(0, 2).join(':'))].filter(one => one.split(':').includes(id))).size > FAN);
					expect(open < CLEARANCE * 1.1 || busy || rails.some(rail => rail.id.startsWith(`${account}:${aside}:`))).toBe(true);
					// The parts follow each other without a gap from one end of the glass to the other.
					parts.forEach((part, index) => expect(Math.abs(part.from - (parts[index - 1]?.to ?? part.from))).toBeLessThan(1e-9));
					expect(parts[0]!.from).toBeLessThanOrEqual(-half);
					expect(parts.at(-1)!.to).toBeGreaterThanOrEqual(half - 1e-6);
				}
			}
		}
	}
}, 60_000);

test('a payment is written under the one who paid and the one who received, a deposit under nobody', async () => {
	const playback = createPlayback(await open('ahb'));
	const names = compose(playback, new Set(), false).names;
	const written = playback.beats.map((step, index) => {
		const before = playback.beats[index - 1];
		const notes = notesOf(step, before ? playback.momentAt(before.position) : null, playback.momentAt(step.position), playback.people);
		if (step.news === 'chain' && step.accounts.length > 0) expect(notes.size).toBe(0);
		return [...notes].map(([id, note]) => `${names.get(id)} ${note}`);
	}).flat();
	expect(written).toContain('Bob gets 125,000 USDC');
	expect(written.some(line => /^Alice pays 125,00\d/.test(line))).toBe(true);
});

test('playback leaves browser history shortcuts and handled keys alone', () => {
	const key = { key: 'ArrowLeft', defaultPrevented: false, isComposing: false, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false };
	expect(playbackKey(key)).toBe('ArrowLeft');
	for (const flag of ['altKey', 'metaKey', 'ctrlKey', 'shiftKey', 'isComposing', 'defaultPrevented']) {
		expect(playbackKey({ ...key, [flag]: true })).toBe('');
	}
});

test('a paused live frame stays put when the window slides or the story is regrouped', async () => {
	const { trail } = (await open('ahb')).runtimes[0]!;
	const sample = trail.frames[String(trail.index.frames[0]!.height)]!;
	const frame = (height: number) => ({ ...sample, height, timestamp: 1_700_000_000_000 + height });
	let live = growRecording(null, frame(1));
	for (let height = 2; height <= 300; height++) live = growRecording(live, frame(height));
	const before = createPlayback(live).steps;
	const paused = cursorAt(before, 99, true);
	const next = createPlayback(growRecording(live, frame(301))).steps;
	expect(next[99]?.event.height).toBe(101);
	const still = locateCursor(next, next, paused);
	expect(still.steps[still.at]?.event.height).toBe(100);
	expect(still.at).toBe(98);
	expect(still.expired).toBe(false);

	// A story can now skip the selected frame even while the recording still holds it.
	const story = next.filter(step => step.event.height % 2 === 1);
	const grouped = locateCursor(next, story, paused);
	expect(grouped.steps.slice(grouped.at - 1, grouped.at + 2).map(step => step.event.height)).toEqual([99, 100, 101]);
	const expired = locateCursor(next, story, cursorAt(before, 0, true));
	expect(expired.expired).toBe(true);
	expect(expired.steps[expired.at]?.event.height).toBe(2);
	const following = locateCursor(next, next, cursorAt(before, before.length - 1, true));
	expect(following.steps[following.at]?.event.height).toBe(301);

	// The story shows only even heights. The latest frame must still be reachable in both directions.
	const even = next.filter(step => step.event.height % 2 === 0);
	const latest = locateCursor(next, even, 'latest');
	expect(latest.steps[latest.at]?.event.height).toBe(301);
	const previous = locateCursor(next, even, cursorAt(latest.steps, latest.at - 1, true));
	expect(previous.steps[previous.at]?.event.height).toBe(300);
	expect(cursorAt(previous.steps, previous.at + 1, true)).toBe('latest');
	expect(locateCursor(next, even, 0).steps).toBe(even);
	expect(locateCursor(next, next, cursorAt(before, 99, false)).at).toBe(99);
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
	const scene = sceneAt({ recording: 'live', composition, moment: playback.momentAt(step.position), step, settings: DEFAULT_SETTINGS, notes: new Map(), selected: null, hovered: null, focus: { accounts: new Set(), news: new Map() } });
	expect(scene.standees.length).toBe(composition.standees.length);
});

test('of two networks side by side each stands in the middle of its ground, whoever has come so far', () => {
	const few = [{ network: 'left', spot: { x: 0, y: -80 } }, { network: 'left', spot: { x: 60, y: 80 } }, { network: 'right', spot: { x: 200, y: 40 } }, { network: 'right', spot: { x: 260, y: 70 } }];
	const moves = besideFrom(0, few, false);
	for (const name of ['left', 'right']) {
		const ys = few.filter(({ network }) => network === name).map(({ spot }) => spot.y + moves.get(name)!.y);
		expect(Math.min(...ys) + Math.max(...ys)).toBeCloseTo(0);
		expect(moves.get(name)!.x).toBe(0);
	}
	// One under the other they already have a ground each of its own depth.
	expect([...besideFrom(0, few, true).values()].every(({ x, y }) => x === 0 && y === 0)).toBe(true);
});

test('from every side of the table two networks stand beside each other, and none loses its shape', () => {
	const standees = [[0, 0], [60, 0], [30, 80]].flatMap(([x = 0, y = 0]) => [{ network: 'left', spot: { x, y } }, { network: 'right', spot: { x: x + 200, y } }]);
	for (let turns = 0; turns < 4; turns += 0.5) {
		const moves = besideFrom(turns, standees, false);
		const [cos, sin] = [Math.cos((turns * Math.PI) / 2), Math.sin((turns * Math.PI) / 2)];
		const seen = (name: string): number[] => standees.filter(({ network }) => network === name).map(({ spot }) => { const by = moves.get(name) ?? { x: 0, y: 0 }; return (spot.x + by.x) * cos + (spot.y + by.y) * sin; });
		const [left, right] = [seen('left'), seen('right')];
		const gap = Math.max(Math.min(...right) - Math.max(...left), Math.min(...left) - Math.max(...right));
		expect(gap).toBeGreaterThan(100);
	}
});
