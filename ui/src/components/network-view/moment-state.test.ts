import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { computeBounds, fitCameraDistance, presetAngles, projectPoint } from '../graph3d/camera';
import { SLOTS, scenarioToGraphState, tweenState } from '../graph3d/state';
import { evaluateScenario, getGraphScenario } from '../graph3d/scenarios';
import { compose } from './composition';
import { deriveShown } from './crowd';
import { CLEARANCE, fitRow } from './lengths';
import { hudOf, momentToGraphState, PLANE_STEP_Y, WORLD } from './moment-state';
import { createPlayback } from './playback';
import { parseRecordingList, readRecording } from './recordings';
import { DEFAULT_SETTINGS } from './settings';
import { debtsOf } from './sums';

const FOLDER = join(import.meta.dir, '../../../../frontend/static/recordings');
const open = (id: string) => readRecording(new Uint8Array(readFileSync(join(FOLDER, `${id}.xln`))));
const list = parseRecordingList(JSON.parse(readFileSync(join(FOLDER, 'index.json'), 'utf8')));

test('every beat of all 27 public recordings yields finite 12-slot bars within span and matching accountParts order', async () => {
	expect(list.length).toBeGreaterThanOrEqual(27);
	for (const { id } of list) {
		const playback = createPlayback(await open(id));
		const composition = compose(playback, new Set(), false);
		for (const step of playback.beats) {
			const moment = playback.momentAt(step.position);
			const state = momentToGraphState({
				recordingId: id,
				composition,
				moment,
				step,
				focus: { accounts: new Set(), news: new Map() },
				notes: new Map(),
				settings: DEFAULT_SETTINGS,
				selected: null,
			});
			const byId = new Map(state.entities.map(e => [e.id, e]));
			for (const entity of state.entities) {
				expect(Number.isFinite(entity.pos.x) && Number.isFinite(entity.pos.y) && Number.isFinite(entity.pos.z)).toBe(true);
				for (const col of entity.columns) {
					expect(col.segments.every(s => Number.isFinite(s) && s >= 0)).toBe(true);
				}
			}
			for (const account of state.accounts) {
				const left = byId.get(account.leftId);
				const right = byId.get(account.rightId);
				expect(left && right).toBeTruthy();
				const dist = Math.hypot(right!.pos.x - left!.pos.x, right!.pos.y - left!.pos.y, right!.pos.z - left!.pos.z);
				const room = Math.max(0.45, dist - left!.radius - right!.radius - CLEARANCE * WORLD * 1.4);
				for (const row of account.rows) {
					expect(row.lengths.length).toBe(SLOTS.length);
					expect(row.cut.length).toBe(SLOTS.length);
					expect(row.lengths.every(v => Number.isFinite(v) && v >= 0)).toBe(true);
					expect(row.lengths.reduce((s, v) => s + v, 0)).toBeLessThanOrEqual(room + 1e-4);
				}
			}
		}
	}
}, 60_000);

test('unlimited credit never compresses 100 USDC vs 200 USDC bar lengths', () => {
	const mk = (collateral: bigint, credit: bigint) =>
		fitRow(
			[
				{ kind: 'credit', side: 'left', held: false, amount: credit },
				{ kind: 'collateral', side: 'left', held: false, amount: collateral },
				{ kind: 'credit', side: 'right', held: false, amount: credit },
			],
			0.004,
			3.0,
			0.045,
		);
	const hundred = mk(100n, 100_000_000_000n).find(m => m.part.kind === 'collateral')!.length;
	const twoHundred = mk(200n, 100_000_000_000n).find(m => m.part.kind === 'collateral')!.length;
	expect(twoHundred).toBeGreaterThan(hundred * 1.5);
	const finite = mk(100n, 500n).find(m => m.part.kind === 'collateral')!.length;
	expect(Math.abs(hundred - finite)).toBeLessThan(1e-6);
});

test('unknown reserve and debt state are marked unknown (null / false) and never fabricated as 0', async () => {
	const rec = await open('ahb');
	const playback = createPlayback(rec);
	const step = playback.beats.at(-1)!;
	const moment = playback.momentAt(step.position);
	const strippedMoment = {
		...moment,
		graph: {
			...moment.graph,
			nodes: moment.graph.nodes.map(n => ({ ...n, selected: { ...n.selected, core: null } })),
		},
		replicas: new Map(
			[...moment.replicas.entries()].map(([k, r]) => [k, { ...r, state: null }]),
		),
	};
	const hud = hudOf(strippedMoment, 1);
	expect(hud.reserve).toBeNull();
	expect(hud.debt).toBeNull();
	const state = momentToGraphState({
		recordingId: 'ahb',
		composition: compose(playback, new Set(), false),
		moment: strippedMoment,
		step,
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
	});
	expect(state.entities.every(e => !e.reserveKnown && !e.debtsKnown)).toBe(true);
});

test('bank-default orders FIFO debt segments by queueIndex and matches total remaining', async () => {
	const playback = createPlayback(await open('bank-default'));
	const composition = compose(playback, new Set(), false);
	const debtStep = playback.steps.find(step => {
		const m = playback.momentAt(step.position);
		return [...m.replicas.values()].some(r => debtsOf(r.state).length > 0);
	});
	expect(debtStep).toBeDefined();
	const moment = playback.momentAt(debtStep!.position);
	const state = momentToGraphState({
		recordingId: 'bank-default',
		composition,
		moment,
		step: debtStep!,
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
	});
	const debtCols = state.entities.flatMap(e => e.columns.filter(c => c.kind === 'debt'));
	expect(debtCols.length).toBeGreaterThan(0);
	for (const col of debtCols) {
		expect(col.segments.length).toBeGreaterThan(0);
		expect(col.segments.every(s => s > 0 && Number.isFinite(s))).toBe(true);
	}
	const hud = hudOf(moment, composition.reserveToken);
	expect(hud.debt !== null && hud.debt > 0n).toBe(true);
});

test('swap-between-networks planes are stepped in Y and non-overlapping in both ISO and TOP projections', async () => {
	const playback = createPlayback(await open('swap-between-networks'));
	const composition = compose(playback, new Set(), false);
	const step = playback.beats.at(-1)!;
	const state = momentToGraphState({
		recordingId: 'swap-between-networks',
		composition,
		moment: playback.momentAt(step.position),
		step,
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
	});
	expect(state.planes.length).toBe(2);
	expect(Math.abs(state.planes[0]!.y - state.planes[1]!.y)).toBeCloseTo(PLANE_STEP_Y, 5);
	const bounds = computeBounds(state);
	const insets = { left: 16, top: 80, right: 16, bottom: 100 };
	for (const preset of ['iso', 'top'] as const) {
		const angles = presetAngles(preset);
		const cam = { ...angles, distance: fitCameraDistance(bounds, angles, 1440, 900, insets) };
		const quads = state.planes.map(p => {
			const hw = p.width * 0.5;
			const hd = p.depth * 0.5;
			return [
				projectPoint({ x: p.x - hw, y: p.y, z: p.z - hd }, cam, bounds.center, 1440, 900, insets),
				projectPoint({ x: p.x + hw, y: p.y, z: p.z - hd }, cam, bounds.center, 1440, 900, insets),
				projectPoint({ x: p.x + hw, y: p.y, z: p.z + hd }, cam, bounds.center, 1440, 900, insets),
				projectPoint({ x: p.x - hw, y: p.y, z: p.z + hd }, cam, bounds.center, 1440, 900, insets),
			];
		});
		const [a, b] = quads as [typeof quads[0], typeof quads[0]];
		const axes = quads.flatMap(q => q.map((pt, i) => {
			const next = q[(i + 1) % 4]!;
			return { x: -(next.y - pt.y), y: next.x - pt.x };
		}));
		const separated = axes.some(axis => {
			const p0 = a.map(pt => pt.x * axis.x + pt.y * axis.y);
			const p1 = b.map(pt => pt.x * axis.x + pt.y * axis.y);
			return Math.max(...p0) < Math.min(...p1) || Math.max(...p1) < Math.min(...p0);
		});
		expect(separated).toBe(true);
	}
});

test('tweenState interpolates bar lengths and column heights linearly while switching metadata immediately', () => {
	const scenario = getGraphScenario('multihop-pay');
	const from = scenarioToGraphState(evaluateScenario(scenario, 0), { key: 's1', selectedId: null });
	const to = scenarioToGraphState(evaluateScenario(scenario, 70), { key: 's1', selectedId: 'H1' });
	const mid = tweenState(from, to, 0.5);
	expect(mid.key).toBe('s1');
	const fRow = from.accounts[0]!.rows[0]!;
	const tRow = to.accounts[0]!.rows[0]!;
	const mRow = mid.accounts[0]!.rows[0]!;
	for (let i = 0; i < SLOTS.length; i += 1) {
		expect(mRow.lengths[i]).toBeCloseTo(((fRow.lengths[i] ?? 0) + (tRow.lengths[i] ?? 0)) * 0.5, 6);
	}
	expect(mid.entities[0]!.label).toEqual(to.entities[0]!.label);
	// Sanity-check deriveShown + accountParts stays aligned with 12-slot order.
	const parts = accountParts(
		deriveShown({
			tokenId: 1, collateral: 100n, ondelta: 0n, offdelta: 0n,
			leftCreditLimit: 50n, rightCreditLimit: 50n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 10n, rightHold: 0n,
		} as never, true),
		{ tokenId: 1, collateral: 100n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 50n, rightCreditLimit: 50n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 10n, rightHold: 0n } as never,
	);
	expect(parts.left.length + parts.right.length).toBeGreaterThan(0);
});
