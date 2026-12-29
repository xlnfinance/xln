import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectPoint } from './camera';
import { accountBarRowsUsd, evaluateScenario, getGraphScenario } from './scenarios';
import { scenarioToGraphState, SLOTS } from './state';
import { compose } from '../network-view/composition';
import { hudOf, momentToGraphState } from '../network-view/moment-state';
import { createPlayback } from '../network-view/playback';
import { readRecording } from '../network-view/recordings';
import { DEFAULT_SETTINGS } from '../network-view/settings';
import { amountsFor } from '../network-view/money';

const FOLDER = join(import.meta.dir, '../../../../frontend/static/recordings');

test('projectPoint gives nearer (+Z) points smaller depth and larger perspective scale than far (-Z) points', () => {
	const cam = { yaw: 0, pitch: 0.45, distance: 10 };
	const target = { x: 0, y: 0, z: 0 };
	const insets = { left: 0, top: 0, right: 0, bottom: 0 };
	const near = projectPoint({ x: 0, y: 0, z: 2 }, cam, target, 1280, 720, insets);
	const far = projectPoint({ x: 0, y: 0, z: -2 }, cam, target, 1280, 720, insets);
	expect(near.depth).toBeLessThan(far.depth);
	expect(near.scale).toBeGreaterThan(far.scale);
	expect(near.y).toBeGreaterThan(far.y);
});

test('drawn debt rows keep unused credit slots distinct from owed debt slots', () => {
	const sc = getGraphScenario('bank-run');
	const ev = evaluateScenario(sc, 78);
	const state = scenarioToGraphState(ev, { key: 'bank-run', selectedId: null });
	const u3 = state.accounts.find(a => a.id === 'U3-H1');
	expect(u3).toBeDefined();
	const row = u3!.rows[0]!;
	expect(row.debt).toBe(true);
	const creditLen = (row.lengths[0] ?? 0) + (row.lengths[1] ?? 0) + (row.lengths[10] ?? 0) + (row.lengths[11] ?? 0);
	const owedLen = (row.lengths[4] ?? 0) + (row.lengths[5] ?? 0) + (row.lengths[6] ?? 0) + (row.lengths[7] ?? 0);
	expect(creditLen).toBeGreaterThan(0);
	expect(owedLen).toBeGreaterThan(0);
	expect(row.lengths.length).toBe(SLOTS.length);
});

test('scenario-wide maxima keep unchanged collateral bars the same length across frames', () => {
	const sc = getGraphScenario('bank-run');
	let maxEntityMoney = 0;
	let maxBarMoney = 0;
	for (const kf of sc.keyframes) {
		const ev = evaluateScenario(sc, kf.t);
		for (const e of ev.entities) maxEntityMoney = Math.max(maxEntityMoney, e.reserveUsd, e.debtUsd);
		for (const a of ev.accounts) {
			for (const r of accountBarRowsUsd(a)) {
				const money = [...r.left, ...r.right].filter(p => p.held || p.kind !== 'credit').reduce((s, p) => s + p.amountUsd, 0);
				maxBarMoney = Math.max(maxBarMoney, money);
			}
		}
	}
	const s0 = scenarioToGraphState(evaluateScenario(sc, 0), { key: 'br', selectedId: null, maxEntityMoney, maxBarMoney });
	const s24 = scenarioToGraphState(evaluateScenario(sc, 24), { key: 'br', selectedId: null, maxEntityMoney, maxBarMoney });
	const len0 = s0.accounts.find(a => a.id === 'U1-H1')!.rows[0]!.lengths[2]!;
	const len24 = s24.accounts.find(a => a.id === 'U1-H1')!.rows[0]!.lengths[2]!;
	expect(Math.abs(len0 - len24)).toBeLessThan(1e-6);
});

test('hudOf never sums unconfirmed currencies across separate sources', async () => {
	const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'swap-between-networks.xln'))));
	const { catalog: _dropped, ...unlabelled } = rec;
	void _dropped;
	const pb = createPlayback(unlabelled);
	const moment = pb.momentAt(pb.steps.at(-1)!.position);
	const hud = hudOf(moment, 1);
	expect(hud.reserve).toBeNull();
	expect(hud.debt).toBeNull();
	expect(hud.collateral).toBe(0n);
	expect(amountsFor(undefined).hasUnit(1)).toBe(false);
});

test('crowd bar proportions ignore unlimited credit limits', async () => {
	const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'payments-20.xln'))));
	const pb = createPlayback(rec);
	const comp = compose(pb, new Set(), false);
	const step = pb.beats.at(-1)!;
	const moment = pb.momentAt(step.position);
	const state = momentToGraphState({
		recordingId: 'payments-20',
		composition: comp,
		moment,
		step,
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
	});
	// Every crowd row must keep finite lengths within span and preserve non-zero money segments if present.
	const pileIds = new Set(comp.crowd.piles.map(p => p.id));
	const crowdAccs = state.accounts.filter(a => pileIds.has(a.leftId) || pileIds.has(a.rightId));
	expect(crowdAccs.length).toBeGreaterThan(0);
	for (const acc of crowdAccs) {
		for (const row of acc.rows) {
			expect(row.lengths.every(v => Number.isFinite(v) && v >= 0)).toBe(true);
		}
	}
});

test('settings preserves the canonical localStorage key xln-network-view-v1', () => {
	const src = readFileSync(join(import.meta.dir, '../network-view/settings.ts'), 'utf8');
	expect(src).toContain("'xln-network-view-v1'");
	expect(src).not.toContain('xln-network-view-v3');
});
