import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cameraPosition, cameraQuat, presetAngles, projectPoint, quatBasis, quatFromYawPitch, type Camera3D } from './camera';
import { GraphCanvas } from './canvas';
import { PALETTES } from './palette';
import { accountBarRowsUsd, evaluateScenario, getGraphScenario } from './scenarios';
import { emptyCuts, emptyLengths, scenarioToGraphState, SLOTS, type GraphState } from './state';
import { compose, shownAccount } from '../network-view/composition';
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

test('hudOf never sums or fabricates zeros for unconfirmed currencies', async () => {
	const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'swap-between-networks.xln'))));
	const { catalog: _dropped, ...unlabelled } = rec;
	void _dropped;
	const pb = createPlayback(unlabelled);
	const moment = pb.momentAt(pb.steps.at(-1)!.position);
	const hud = hudOf(moment, 1);
	expect(hud.reserve).toBeNull();
	expect(hud.debt).toBeNull();
	expect(hud.collateral).toBeNull();
	expect(hud.unsecured).toBeNull();
	expect(hud.held).toBeNull();
	expect(amountsFor(undefined).hasUnit(1)).toBe(false);
});

test('hudOf reports exact 0n for confirmed zero-balance frames and null on empty genesis', async () => {
	for (const [file, pick] of [['ahb.xln', 0], ['grid.xln', -1], ['swap-market.xln', 1]] as const) {
		const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, file))));
		const pb = createPlayback(rec);
		const step = pick === -1 ? pb.steps.at(-1)! : pb.steps[pick]!;
		const moment = pb.momentAt(step.position);
		const hud = hudOf(moment, 1);
		expect(moment.graph.nodes.length).toBeGreaterThan(0);
		expect(moment.amounts.hasUnit(hud.primaryToken)).toBe(true);
		expect(hud.reserve).toBe(0n);
		expect(hud.debt).toBe(0n);
		expect(hud.collateral).toBe(0n);
		expect(hud.unsecured).toBe(0n);
		expect(hud.held).toBe(0n);
	}
	const genesisRec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'swap-market.xln'))));
	const genesisPb = createPlayback(genesisRec);
	const genesisMoment = genesisPb.momentAt(genesisPb.steps[0]!.position);
	expect(genesisMoment.graph.nodes.length).toBe(0);
	const genesisHud = hudOf(genesisMoment, 1);
	expect(genesisHud.reserve).toBeNull();
	expect(genesisHud.collateral).toBeNull();
	expect(genesisHud.unsecured).toBeNull();
	expect(genesisHud.held).toBeNull();
	expect(genesisHud.debt).toBeNull();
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
	const pileIds = new Set(comp.crowd.piles.map(p => p.id));
	const crowdAccs = state.accounts.filter(a => pileIds.has(a.leftId) || pileIds.has(a.rightId));
	expect(crowdAccs.length).toBeGreaterThan(0);
	let checkedMoneyRow = false;
	for (const acc of crowdAccs) {
		for (const row of acc.rows) {
			expect(row.lengths.every(v => Number.isFinite(v) && v >= 0)).toBe(true);
			const creditLen = (row.lengths[0] ?? 0) + (row.lengths[1] ?? 0) + (row.lengths[10] ?? 0) + (row.lengths[11] ?? 0);
			const moneyLen = row.lengths.reduce((s, v) => s + v, 0) - creditLen;
			if (moneyLen > 0) {
				checkedMoneyRow = true;
				expect(moneyLen).toBeGreaterThan(0.5);
				expect(moneyLen).toBeGreaterThan(creditLen);
			}
		}
	}
	expect(checkedMoneyRow).toBe(true);
});

test('disputed accounts always speak even in large graphs (>5 accounts) when unselected', async () => {
	const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'payments-20.xln'))));
	const pb = createPlayback(rec);
	const comp = compose(pb, new Set(), false);
	const step = pb.steps.at(-1)!;
	const baseMoment = pb.momentAt(step.position);
	// Clone the replicas map and mark one real account as having an activeDispute (unselected, unhovered, not moved).
	const patchedReplicas = new Map(baseMoment.replicas);
	let targetAccId = '';
	for (const [rKey, replica] of patchedReplicas) {
		const firstEntry = [...(replica.state?.accounts ?? [])][0];
		if (!firstEntry) continue;
		const [peerKey, acc] = firstEntry;
		const holderId = String(replica.entityId || rKey.split(':')[0]).toLowerCase();
		const peerId = String(peerKey).toLowerCase();
		targetAccId = [holderId, peerId].sort().join(':');
		if (!replica.state) continue;
		const nextAccounts = new Map(replica.state.accounts);
		nextAccounts.set(peerKey, { ...acc, activeDispute: { startedByLeft: true, disputeTimeout: 100, initialNonce: 0 } });
		patchedReplicas.set(rKey, { ...replica, state: { ...replica.state, accounts: nextAccounts } });
		break;
	}
	expect(targetAccId).not.toBe('');
	const moment = { ...baseMoment, replicas: patchedReplicas };
	const state = momentToGraphState({
		recordingId: 'payments-20',
		composition: comp,
		moment,
		step: { ...step, accounts: [] },
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
		hovered: null,
	});
	expect(state.accounts.length).toBeGreaterThan(5);
	const disputed = state.accounts.filter(a => a.state === 'dispute');
	expect(disputed.length).toBeGreaterThan(0);
	for (const acc of disputed) {
		expect(acc.speak).toBe(true);
		expect(acc.label.always).toBe(true);
	}
});

test('settings preserves the canonical localStorage key xln-network-view-v1', () => {
	const src = readFileSync(join(import.meta.dir, '../network-view/settings.ts'), 'utf8');
	expect(src).toContain("'xln-network-view-v1'");
	expect(src).not.toContain('xln-network-view-v3');
});

type Listener = (event: unknown) => void;

function createCanvasHarness(opts?: { width?: number; height?: number; dpr?: number }) {
	const width = opts?.width ?? 1024;
	const height = opts?.height ?? 640;
	const dpr = opts?.dpr ?? 2;
	const listeners = new Map<string, Listener[]>();
	const rafQueue = new Map<number, (now: number) => void>();
	const strokeCalls: Array<{ x1: number; y1: number; x2: number; y2: number; minY: number; maxY: number; strokeStyle: unknown }> = [];
	const rectCalls: Array<{ x: number; y: number; w: number; h: number }> = [];
	let nextRaf = 1;
	let resizeCb: (() => void) | null = null;
	let lastPath: Array<{ x: number; y: number }> = [];

	const ctx = {
		save() {},
		restore() {},
		scale() {},
		translate() {},
		setTransform() {},
		resetTransform() {},
		beginPath() { lastPath = []; },
		closePath() {},
		moveTo(x: number, y: number) { lastPath.push({ x, y }); },
		lineTo(x: number, y: number) { lastPath.push({ x, y }); },
		stroke() {
			if (lastPath.length >= 2) {
				const a = lastPath[0]!;
				const b = lastPath[lastPath.length - 1]!;
				const ys = lastPath.map(p => p.y);
				strokeCalls.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, minY: Math.min(...ys), maxY: Math.max(...ys), strokeStyle: this.strokeStyle });
			}
		},
		fill() {},
		arc() {},
		ellipse() {},
		rect(x: number, y: number, w: number, h: number) { rectCalls.push({ x, y, w, h }); },
		fillRect(x: number, y: number, w: number, h: number) { rectCalls.push({ x, y, w, h }); },
		strokeRect(x: number, y: number, w: number, h: number) { rectCalls.push({ x, y, w, h }); },
		roundRect() {},
		clearRect() {},
		clip() {},
		setLineDash() {},
		measureText(text: string) { return { width: text.length * 7 }; },
		fillText() {},
		strokeText() {},
		createLinearGradient() { return { addColorStop() {} }; },
		createRadialGradient() { return { addColorStop() {} }; },
		createPattern() { return null; },
		strokeStyle: '',
		fillStyle: '',
		lineWidth: 1,
		lineCap: 'butt',
		lineJoin: 'miter',
		font: '',
		textAlign: 'left',
		textBaseline: 'alphabetic',
		globalAlpha: 1,
	};

	const host = {
		getBoundingClientRect() { return { left: 0, top: 0, width: hostSize.width, height: hostSize.height }; },
		appendChild() {},
	};
	const hostSize = { width, height };

	const canvasEl = {
		className: '',
		style: { width: '', height: '', display: '', touchAction: '', cursor: '' },
		dataset: {} as Record<string, string>,
		width: 0,
		height: 0,
		parentElement: host,
		getContext() { return ctx; },
		getBoundingClientRect() { return { left: 0, top: 0, width: hostSize.width, height: hostSize.height }; },
		setPointerCapture() {},
		addEventListener(type: string, cb: Listener) {
			const arr = listeners.get(type) ?? [];
			arr.push(cb);
			listeners.set(type, arr);
		},
		removeEventListener(type: string, cb: Listener) {
			const arr = listeners.get(type) ?? [];
			listeners.set(type, arr.filter(x => x !== cb));
		},
		remove() {},
	};

	const prevDocument = globalThis.document;
	const prevWindow = globalThis.window;
	const prevRaf = globalThis.requestAnimationFrame;
	const prevCaf = globalThis.cancelAnimationFrame;
	const prevRO = globalThis.ResizeObserver;

	const globals = globalThis as Record<string, unknown>;
	globals['document'] = { createElement: () => canvasEl };
	globals['window'] = {
		devicePixelRatio: dpr,
		matchMedia: () => ({ matches: false }),
	};
	globals['requestAnimationFrame'] = (cb: (now: number) => void) => {
		const id = nextRaf++;
		rafQueue.set(id, cb);
		return id;
	};
	globals['cancelAnimationFrame'] = (id: number) => {
		rafQueue.delete(id);
	};
	globals['ResizeObserver'] = class {
		constructor(cb: () => void) { resizeCb = cb; }
		observe() {}
		disconnect() {}
	};

	const events = { picks: [] as Array<string | null>, hovers: [] as Array<string | null>, hands: 0 };
	const view = new GraphCanvas(host as unknown as HTMLElement, {
		pick: id => events.picks.push(id),
		hover: id => events.hovers.push(id),
		hand: () => { events.hands += 1; },
	});

	const emit = (type: string, payload: Record<string, unknown>) => {
		for (const cb of listeners.get(type) ?? []) {
			cb({ preventDefault() {}, pointerId: 1, button: 0, shiftKey: false, clientX: 0, clientY: 0, deltaY: 0, ...payload });
		}
	};
	const flushFrame = (now: number) => {
		const entries = [...rafQueue.entries()];
		rafQueue.clear();
		for (const [, cb] of entries) cb(now);
	};
	const triggerResize = (w: number, h: number) => {
		hostSize.width = w;
		hostSize.height = h;
		resizeCb?.();
	};
	const cleanup = () => {
		view.dispose();
		globalThis.document = prevDocument;
		globalThis.window = prevWindow;
		globalThis.requestAnimationFrame = prevRaf;
		globalThis.cancelAnimationFrame = prevCaf;
		globalThis.ResizeObserver = prevRO;
	};

	return { view, canvasEl, events, strokeCalls, rectCalls, emit, flushFrame, triggerResize, cleanup };
}

function makeSimpleState(key: string, split = false): GraphState {
	const lengths = emptyLengths();
	lengths[2] = 0.5;
	lengths[9] = 0.5;
	return {
		key,
		split,
		reserves: 'stick',
		planes: [{ id: 'p0', label: 'Ethereum', y: 0, x: 0, z: 0, width: 10, depth: 6 }],
		entities: [
			{
				id: 'A', role: 'person', plane: 0, pos: { x: -3, y: 0.25, z: 0 },
				radius: 0.35, columns: [], reserveKnown: true, debtsKnown: true, copies: [],
				disputing: false, halted: false, active: true, ring: null,
				label: { lines: [{ text: 'Alice', tone: 'ink' }], tone: 'ink', rank: 1, always: true },
			},
			{
				id: 'B', role: 'person', plane: 0, pos: { x: 3, y: 0.25, z: 0 },
				radius: 0.35, columns: [], reserveKnown: true, debtsKnown: true, copies: [],
				disputing: false, halted: false, active: true, ring: null,
				label: { lines: [{ text: 'Bob', tone: 'ink' }], tone: 'ink', rank: 1, always: true },
			},
		],
		accounts: [
			{
				id: 'A:B', leftId: 'A', rightId: 'B',
				rows: [{ id: 'r1', tokenId: 1, lengths, cut: emptyCuts(), symbol: 'USDC' }],
				state: 'open', indebted: false, disagrees: false, active: true, speak: true,
				label: { lines: [{ text: 'A:B', tone: 'ink' }], tone: 'ink', rank: 1, always: true },
			},
		],
		links: [],
	};
}

test('GraphCanvas data-still stays false before first show(), flips false synchronously in wake(), and settles true after tick', () => {
	const h = createCanvasHarness({ dpr: 2 });
	try {
		expect(h.canvasEl.width).toBe(2048);
		expect(h.canvasEl.height).toBe(1280);
		expect(h.canvasEl.dataset['still']).toBe('false');
		// Tick before any show() must not claim settled frame.
		h.flushFrame(16);
		expect(h.canvasEl.dataset['still']).toBe('false');

		h.view.show(makeSimpleState('k1'), 0);
		expect(h.canvasEl.dataset['still']).toBe('false');
		h.flushFrame(32);
		expect(h.canvasEl.dataset['still']).toBe('true');

		// look() synchronously marks data-still="false" before next rAF.
		h.view.look('top');
		expect(h.canvasEl.dataset['still']).toBe('false');
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas slow drag sets byHand and suppresses pick; right-click never picks; pointercancel clears drag', () => {
	const h = createCanvasHarness();
	try {
		h.view.show(makeSimpleState('k1'), 0);
		h.flushFrame(16);

		// Slow 1 px per move drag (5 px total > 3 px origin threshold).
		h.emit('pointerdown', { clientX: 100, clientY: 100, button: 0 });
		for (let i = 1; i <= 5; i += 1) {
			h.emit('pointermove', { clientX: 100 + i, clientY: 100, button: 0 });
		}
		h.emit('pointerup', { clientX: 105, clientY: 100, button: 0 });
		expect(h.events.hands).toBeGreaterThan(0);
		expect(h.events.picks.length).toBe(0);

		// Right-click without move must never call pick.
		h.emit('pointerdown', { clientX: 100, clientY: 100, button: 2 });
		h.emit('pointerup', { clientX: 100, clientY: 100, button: 2 });
		expect(h.events.picks.length).toBe(0);

		// Left-click without move calls pick.
		h.emit('pointerdown', { clientX: 50, clientY: 50, button: 0 });
		h.emit('pointerup', { clientX: 50, clientY: 50, button: 0 });
		expect(h.events.picks.length).toBe(1);

		// pointercancel clears active drag and wakes to settle data-still.
		h.emit('pointerdown', { clientX: 100, clientY: 100, button: 0 });
		h.emit('pointercancel', { pointerId: 1 });
		h.flushFrame(32);
		expect(h.canvasEl.dataset['still']).toBe('true');

		// Hover over entity 'A' first, then verify pointerleave actually clears hoveredId and emits hover(null).
		const hitA = (h.view as unknown as { hitEntities: Array<{ id: string; x: number; y: number }> }).hitEntities.find(e => e.id === 'A')!;
		expect(hitA).toBeDefined();
		h.emit('pointermove', { clientX: hitA.x, clientY: hitA.y, button: 0 });
		expect(h.events.hovers.at(-1)).toBe('A');
		h.emit('pointerleave', {});
		expect(h.events.hovers.at(-1)).toBeNull();
		h.flushFrame(48);
		expect(h.canvasEl.dataset['still']).toBe('true');
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas preserves active camera preset across key changes, resets it on manual drag, and refits targetCam distance', () => {
	const h = createCanvasHarness({ width: 1000, height: 600, dpr: 1 });
	try {
		h.view.show(makeSimpleState('k1'), 0);
		h.flushFrame(16);

		h.view.look('top');
		const before = (h.view as unknown as { targetCam: { pitch: number; distance: number } | null }).targetCam!;
		expect(before).not.toBeNull();
		expect(before.pitch).toBeCloseTo(presetAngles('top').pitch, 4);

		// Changing right inset while glide is in flight refits targetCam.distance.
		h.view.view({ free: { left: 16, top: 64, right: 340, bottom: 96 } });
		const afterInset = (h.view as unknown as { targetCam: { distance: number } | null }).targetCam!;
		expect(afterInset.distance).toBeGreaterThan(before.distance);

		// Resizing smaller while glide is in flight refits targetCam.distance again.
		h.triggerResize(600, 400);
		const afterResize = (h.view as unknown as { targetCam: { distance: number } | null }).targetCam!;
		expect(afterResize.distance).toBeGreaterThan(afterInset.distance);

		// Opening a new key (e.g. crowd pile) preserves active 'top' preset.
		h.view.show(makeSimpleState('k2'), 0);
		const camAfterKey = (h.view as unknown as { cam: { pitch: number } }).cam;
		expect(camAfterKey.pitch).toBeCloseTo(presetAngles('top').pitch, 4);

		// After manual drag, activePreset resets to 'fit' so a later isNewKey doesn't snap back to stale 'top'.
		h.emit('pointerdown', { clientX: 200, clientY: 200, button: 0 });
		h.emit('pointermove', { clientX: 220, clientY: 210, button: 0 });
		h.emit('pointerup', { clientX: 220, clientY: 210, button: 0 });
		h.view.show(makeSimpleState('k3'), 0);
		const camAfterManualNewKey = (h.view as unknown as { cam: { pitch: number } }).cam;
		expect(camAfterManualNewKey.pitch).toBeCloseTo(presetAngles('fit').pitch, 4);
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas spread mode uses full maxGap > 0.6 on wide spans without clamping', () => {
	const measureSpan = (split: boolean): number => {
		const h = createCanvasHarness({ width: 1200, height: 700, dpr: 1 });
		try {
			h.view.show(makeSimpleState(split ? 'wide' : 'close', split), 0);
			h.view.look('top', true);
			h.flushFrame(16);
			const secured = h.strokeCalls.filter(c => c.strokeStyle === PALETTES.dark.securedSide);
			expect(secured.length).toBeGreaterThan(0);
			const xs = secured.flatMap(c => [c.x1, c.x2]);
			return Math.max(...xs) - Math.min(...xs);
		} finally {
			h.cleanup();
		}
	};
	const closeSpan = measureSpan(false);
	const splitSpan = measureSpan(true);
	// Old 0.6 clamp yielded ~120px; full maxGap=4.14 spreads segments > 250px apart (far wider than close ~75px).
	expect(splitSpan).toBeGreaterThan(250);
	expect(splitSpan).toBeGreaterThan(closeSpan * 2.5);
});

test('GraphCanvas draws the end of a step when one slow frame skips the whole glide', () => {
	const h = createCanvasHarness({ width: 1200, height: 700, dpr: 1 });
	try {
		const first = makeSimpleState('slow');
		h.view.show(first, 0);
		h.flushFrame(performance.now());
		h.view.show({ ...first, accounts: [] }, 400);
		h.flushFrame(performance.now());
		h.strokeCalls.length = 0;
		h.flushFrame(performance.now() + 5_000);
		expect(h.strokeCalls.length).toBeGreaterThan(0);
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas keeps in-flight step glide alive on show(state, 0), keeps bounds.center stable, and renders cut mark & multi-row dispute cage', () => {
	const h = createCanvasHarness({ width: 1200, height: 700, dpr: 1 });
	try {
		const s1 = makeSimpleState('g1');
		h.view.show(s1, 0);
		h.flushFrame(16);
		const initialCenter = { ...(h.view as unknown as { bounds: { center: { x: number; y: number; z: number } } }).bounds.center };

		// Start a 400 ms glide to a taller/different state.
		const s2: GraphState = {
			...makeSimpleState('g1'),
			entities: [
				{
					...s1.entities[0]!,
					columns: [{ id: 'c1', tokenId: 1, kind: 'reserve', segments: [2.5], cut: false }],
				},
				s1.entities[1]!,
			],
			accounts: [
				{
					...s1.accounts[0]!,
					state: 'dispute',
					rows: [
						{ id: 'r1', tokenId: 1, lengths: s1.accounts[0]!.rows[0]!.lengths, cut: Array(SLOTS.length).fill(true), symbol: 'USDC' },
						{ id: 'r2', tokenId: 2, lengths: s1.accounts[0]!.rows[0]!.lengths, cut: emptyCuts(), symbol: 'WETH' },
					],
				},
			],
		};
		h.view.show(s2, 400);
		expect((h.view as unknown as { glideMs: number }).glideMs).toBe(400);
		const afterNonGrowCenter = (h.view as unknown as { bounds: { center: { x: number; y: number; z: number } } }).bounds.center;
		expect(afterNonGrowCenter).toEqual(initialCenter);

		// Hover/selection update passes glideMs=0 and must NOT cancel the active glide while updating targetState.
		const s2Selected = { ...s2, split: true };
		h.view.show(s2Selected, 0);
		expect((h.view as unknown as { glideMs: number }).glideMs).toBe(400);
		expect((h.view as unknown as { targetState: GraphState }).targetState.split).toBe(true);

		// Switch to Top view and render cut marks + multi-row dispute cage; cut strokes must have non-degenerate length.
		h.view.look('top', true);
		h.strokeCalls.length = 0;
		h.flushFrame(performance.now() + 50);
		const cutMarks = h.strokeCalls.filter(c => c.strokeStyle === PALETTES.dark.bg);
		expect(cutMarks.length).toBeGreaterThan(0);
		expect(cutMarks.some(c => Math.hypot(c.x2 - c.x1, c.y2 - c.y1) > 3)).toBe(true);
		const cageStrokes = h.strokeCalls.filter(c => c.strokeStyle === PALETTES.dark.debt);
		expect(cageStrokes.length).toBeGreaterThan(0);
		// Multi-row dispute cage in Top view must span far more vertically than the old double-barSide (~0.1x) bug.
		const cageSpanY = Math.max(...cageStrokes.map(c => c.maxY)) - Math.min(...cageStrokes.map(c => c.minY));
		expect(cageSpanY).toBeGreaterThan(30);
	} finally {
		h.cleanup();
	}
});

test('disagreeMap ORs disagreement across multiple accounts collapsed into one pile', async () => {
	const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'payments-20.xln'))));
	const pb = createPlayback(rec);
	const comp = compose(pb, new Set(), false);
	const step = pb.steps.at(-1)!;
	const baseMoment = pb.momentAt(step.position);
	const pile = comp.crowd.piles[0]!;
	expect(pile).toBeDefined();
	const memberSet = new Set(pile.members.map(m => m.toLowerCase()));
	const pileAccounts = baseMoment.graph.accounts.filter(a => {
		const [l, r] = a.accountId.split(':');
		return (l && memberSet.has(l.toLowerCase())) || (r && memberSet.has(r.toLowerCase()));
	});
	expect(pileAccounts.length).toBeGreaterThanOrEqual(2);
	const first = pileAccounts[0]!;
	const second = pileAccounts[1]!;
	const sharedKey = shownAccount(comp, first.accountId);
	expect(shownAccount(comp, second.accountId)).toBe(sharedKey);
	const firstEntry = [...first.selected.account.state.deltas.entries()][0]!;
	const altDeltas = new Map(first.selected.account.state.deltas);
	altDeltas.set(firstEntry[0], { ...firstEntry[1], collateral: firstEntry[1].collateral + 1_000_000n });
	const conflictingState = {
		...first.selected,
		account: {
			...first.selected.account,
			state: { ...first.selected.account.state, deltas: altDeltas },
		},
	};
	const patchedAccounts = baseMoment.graph.accounts.map(a => {
		if (a === first) {
			return { ...a, states: [a.selected, conflictingState] };
		}
		if (a === second) {
			return { ...a, states: [a.selected] };
		}
		return a;
	});
	const patchedMoment = { ...baseMoment, graph: { ...baseMoment.graph, accounts: patchedAccounts } };
	const state = momentToGraphState({
		recordingId: 'payments-20',
		composition: comp,
		moment: patchedMoment,
		step,
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
	});
	expect(state.accounts.find(a => a.id === sharedKey)?.disagrees).toBe(true);
});

test('quatFromYawPitch matches Euler projection across yaw and pitch to 1e-10', () => {
	const target = { x: 0.4, y: -0.2, z: 0.1 };
	const insets = { left: 16, top: 64, right: 200, bottom: 96 };
	const point = { x: 1.7, y: 0.9, z: -1.3 };
	for (const [yaw, pitch] of [[0, 0], [-0.58, 0.48], [1.2, -0.7], [-2.1, 1.38]] as const) {
		const eulerCam = { yaw, pitch, distance: 12 };
		const quatCam = { ...eulerCam, q: quatFromYawPitch(yaw, pitch) };
		const pQ = projectPoint(point, quatCam, target, 1280, 720, insets);
		const cosY = Math.cos(yaw);
		const sinY = Math.sin(yaw);
		const cosP = Math.cos(pitch);
		const sinP = Math.sin(pitch);
		const dx = point.x - target.x;
		const dy = point.y - target.y;
		const dz = point.z - target.z;
		const rx = dx * cosY - dz * sinY;
		const rz = dx * sinY + dz * cosY;
		const ry = dy * cosP - rz * sinP;
		const depth = 12 - (dy * sinP + rz * cosP);
		const freeW = 1280 - insets.left - insets.right;
		const freeH = 720 - insets.top - insets.bottom;
		const fov = Math.min(freeW, freeH) * 0.96;
		const scale = fov / Math.max(0.4, depth);
		expect(Math.abs(pQ.x - (insets.left + freeW * 0.5 + rx * scale))).toBeLessThan(1e-10);
		expect(Math.abs(pQ.y - (insets.top + freeH * 0.5 - ry * scale))).toBeLessThan(1e-10);
		expect(Math.abs(pQ.depth - depth)).toBeLessThan(1e-10);
	}
});

test('GraphCanvas allows full 3-axis rotation: underneath, upside-down, rim & Alt Z-roll, and SLERP reset', () => {
	const h = createCanvasHarness({ width: 1000, height: 600, dpr: 1 });
	try {
		h.view.show(makeSimpleState('axes'), 0);
		h.view.look('side', true);
		h.flushFrame(16);

		const getCam = () => (h.view as unknown as { cam: Camera3D; bounds: { center: { x: number; y: number; z: number } } });

		// Drag UP steeply from center -> camera swings cleanly underneath the floor (camPos.y < center.y).
		h.emit('pointerdown', { clientX: 500, clientY: 300, button: 0 });
		for (let i = 1; i <= 12; i += 1) {
			h.emit('pointermove', { clientX: 500, clientY: 300 - i * 16, button: 0 });
		}
		h.emit('pointerup', { clientX: 500, clientY: 108, button: 0 });
		const underPos = cameraPosition(getCam().bounds.center, getCam().cam);
		expect(Number.isFinite(underPos.y)).toBe(true);
		expect(underPos.y).toBeLessThan(getCam().bounds.center.y - 0.5);

		// Continue dragging straight down past the top -> flips upside-down (basis up.y < 0).
		h.emit('pointerdown', { clientX: 500, clientY: 100, button: 0 });
		for (let i = 1; i <= 24; i += 1) {
			h.emit('pointermove', { clientX: 500, clientY: 100 + i * 20, button: 0 });
		}
		h.emit('pointerup', { clientX: 500, clientY: 580, button: 0 });
		const flippedBasis = quatBasis(cameraQuat(getCam().cam));
		expect(Number.isFinite(flippedBasis.up.y)).toBe(true);
		expect(flippedBasis.up.y).toBeLessThan(0);

		// Rim drag rotates around Z-axis (camera right.y becomes significantly non-zero).
		h.view.look('fit', true);
		h.emit('pointerdown', { clientX: 500, clientY: 80, button: 0 });
		for (let i = 1; i <= 10; i += 1) {
			h.emit('pointermove', { clientX: 500 + i * 22, clientY: 80 + i * 16, button: 0 });
		}
		h.emit('pointerup', { clientX: 720, clientY: 240, button: 0 });
		const rimRollRight = quatBasis(cameraQuat(getCam().cam)).right;
		expect(Math.abs(rimRollRight.y)).toBeGreaterThan(0.2);

		// Alt+drag anywhere performs pure Z-axis roll.
		h.view.look('fit', true);
		h.emit('pointerdown', { clientX: 650, clientY: 300, button: 0, altKey: true });
		h.emit('pointermove', { clientX: 600, clientY: 420, button: 0, altKey: true });
		h.emit('pointerup', { clientX: 600, clientY: 420, button: 0, altKey: true });
		const altRollRight = quatBasis(cameraQuat(getCam().cam)).right;
		expect(Math.abs(altRollRight.y)).toBeGreaterThan(0.2);

		// look('fit') SLERPs smoothly back from rolled/flipped orientation and settles data-still="true".
		h.view.look('fit');
		expect(h.canvasEl.dataset['still']).toBe('false');
		let t = performance.now();
		for (let i = 0; i < 60; i += 1) {
			t += 50;
			h.flushFrame(t);
		}
		expect(h.canvasEl.dataset['still']).toBe('true');
		const settledRight = quatBasis(cameraQuat(getCam().cam)).right;
		expect(Math.abs(settledRight.y)).toBeLessThan(0.01);
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas buttons===0 recovery clears drag/pointer/inertia and vector EMA prevents 1px reverse-jitter flip', () => {
	const h = createCanvasHarness({ width: 1000, height: 600, dpr: 1 });
	try {
		h.view.show(makeSimpleState('inertia'), 0);
		h.view.look('fit', true);
		h.flushFrame(16);

		// Fast swipe right builds -Y angular velocity; 1px jitter left must NOT flip inertia into +Y.
		h.emit('pointerdown', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 400, clientY: 300, button: 0 });
		h.emit('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 480, clientY: 300, button: 0 });
		const afterFast = (h.view as unknown as { angVel: { axis: { x: number; y: number; z: number }; speed: number } }).angVel;
		expect(afterFast.speed).toBeGreaterThan(1);
		expect(afterFast.axis.y).toBeLessThan(-0.5);

		h.emit('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 479, clientY: 300, button: 0 });
		const afterJitter = (h.view as unknown as { angVel: { axis: { x: number; y: number; z: number }; speed: number } }).angVel;
		// Even with 1px reverse jitter, signed Y component must remain negative (same swipe direction).
		expect(afterJitter.axis.y * afterJitter.speed).toBeLessThan(0);

		// Flush while drag is still active so rAF queue is empty before buttons===0 return (proves wake() is called).
		h.flushFrame(performance.now() + 20);
		expect(h.canvasEl.dataset['still']).toBe('false');

		// A buttons===0 mouse event, hover move, pointerup, or pointercancel from a DIFFERENT pointerId must NOT abort drag, hover, or pick.
		const hoversDuringDrag = h.events.hovers.length;
		const picksDuringDrag = h.events.picks.length;
		h.emit('pointermove', { pointerId: 99, pointerType: 'mouse', buttons: 0, clientX: 100, clientY: 100, button: 0 });
		h.emit('pointermove', { pointerId: 99, pointerType: 'mouse', buttons: 0, clientX: 500, clientY: 300, button: 0 });
		h.emit('pointerup', { pointerId: 99, pointerType: 'mouse', buttons: 0, clientX: 500, clientY: 300, button: 0 });
		h.emit('pointercancel', { pointerId: 99, pointerType: 'mouse', buttons: 0, clientX: 500, clientY: 300, button: 0 });
		const midInternal = h.view as unknown as { drag: unknown; pointers: Map<number, unknown> };
		expect(midInternal.drag).not.toBeNull();
		expect(midInternal.pointers.size).toBe(1);
		expect(h.events.hovers.length).toBe(hoversDuringDrag);
		expect(h.events.picks.length).toBe(picksDuringDrag);

		// Fresh fast swipe -> verify high pre-pause speed (>5 rad/s) -> pause >80ms -> 1px jitter must NOT carry 35% of old speed (>=1.75 rad/s).
		const stateWithClock = h.view as unknown as { lastMoveAt: number; angVel: { speed: number } };
		stateWithClock.lastMoveAt = performance.now() - 4;
		h.emit('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 560, clientY: 300, button: 0 });
		expect(stateWithClock.angVel.speed).toBeGreaterThan(5);
		stateWithClock.lastMoveAt = performance.now() - 250;
		h.emit('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 561, clientY: 300, button: 0 });
		expect(stateWithClock.angVel.speed).toBeLessThan(0.5);

		// Lost pointerup followed by mouse return with buttons===0 (same pointerId) clears drag, pointers, inertia, and wakes to settle data-still.
		h.emit('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 480, clientY: 300, button: 0 });
		const internal = h.view as unknown as { drag: unknown; pointers: Map<number, unknown>; angVel: { speed: number } };
		expect(internal.drag).toBeNull();
		expect(internal.pointers.size).toBe(0);
		expect(internal.angVel.speed).toBe(0);
		h.flushFrame(performance.now() + 40);
		expect(h.canvasEl.dataset['still']).toBe('true');
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas two-finger pinch+twist rolls Z-axis, resets pinch on 3->2 lift, and clamps coincident touches', () => {
	const h = createCanvasHarness({ width: 1000, height: 600, dpr: 1 });
	try {
		h.view.show(makeSimpleState('pinch'), 0);
		h.view.look('fit', true);
		h.flushFrame(16);

		const getInternal = () => (h.view as unknown as {
			cam: Camera3D;
			drag: unknown;
			pointers: Map<number, unknown>;
			pinchDist: number | null;
			pinchAngle: number | null;
		});
		h.emit('pointerdown', { pointerId: 1, clientX: 400, clientY: 300, button: 0 });
		h.emit('pointerdown', { pointerId: 2, clientX: 600, clientY: 300, button: 0 });
		expect(getInternal().pointers.size).toBe(2);
		h.emit('pointermove', { pointerId: 2, clientX: 500, clientY: 420, button: 0 });
		const rightAfterTwist = quatBasis(cameraQuat(getInternal().cam)).right;
		expect(Math.abs(rightAfterTwist.y)).toBeGreaterThan(0.2);

		// Third finger joins: must NOT start a 1-finger drag, emit hover, or fire a pick when finger 1 lifts.
		h.emit('pointerdown', { pointerId: 3, clientX: 500, clientY: 200, button: 0 });
		expect(getInternal().drag).toBeNull();
		const hitA = (h.view as unknown as { hitEntities: Array<{ id: string; x: number; y: number }> }).hitEntities.find(e => e.id === 'A')!;
		expect(hitA).toBeDefined();
		h.emit('pointermove', { pointerId: 3, clientX: hitA.x, clientY: hitA.y, button: 0 });
		expect(h.events.hovers.length).toBe(0);
		h.emit('pointermove', { pointerId: 3, clientX: 500, clientY: 200, button: 0 });
		// Lift pointer 1 (part of the original pair) so surviving pair is {2:(500,420), 3:(500,200)}.
		h.emit('pointerup', { pointerId: 1, clientX: 400, clientY: 300, button: 0 });
		expect(h.events.picks.length).toBe(0);
		expect(getInternal().pinchDist).toBeCloseTo(220, 4);
		expect(getInternal().pinchAngle).toBeCloseTo(-Math.PI / 2, 4);

		// Moving pointer 2 by 0px after recalibration must not cause a distance jump.
		const distBefore = getInternal().cam.distance;
		h.emit('pointermove', { pointerId: 2, clientX: 500, clientY: 420, button: 0 });
		expect(getInternal().cam.distance).toBeCloseTo(distBefore, 6);

		// Clear remaining pointers, then verify coincident touches clamp pinchDist to 10 (no div-by-zero).
		h.emit('pointercancel', { pointerId: 2 });
		h.emit('pointercancel', { pointerId: 3 });
		h.emit('pointerdown', { pointerId: 10, clientX: 500, clientY: 300, button: 0 });
		h.emit('pointerdown', { pointerId: 11, clientX: 500, clientY: 300, button: 0 });
		expect(getInternal().pinchDist).toBe(10);
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas sorts overlapping horizontal planes strictly by |plane.y - camPos.y| from above and underneath', () => {
	const makeLayeredState = (): GraphState => ({
		...makeSimpleState('layers'),
		planes: [
			{ id: 'top-plane', label: 'TOP_PLANE', y: 1.5, x: -3, z: -3, width: 10, depth: 10 },
			{ id: 'bot-plane', label: 'BOT_PLANE', y: -1.5, x: 3, z: 3, width: 10, depth: 10 },
		],
	});
	const drawnOrderFor = (flipUnderneath: boolean): string[] => {
		const prevDoc = (globalThis as Record<string, unknown>)['document'];
		const prevWin = (globalThis as Record<string, unknown>)['window'];
		const prevRaf = (globalThis as Record<string, unknown>)['requestAnimationFrame'];
		const prevCaf = (globalThis as Record<string, unknown>)['cancelAnimationFrame'];
		const prevRO = (globalThis as Record<string, unknown>)['ResizeObserver'];
		const labels: string[] = [];
		const rafQueue: Array<(now: number) => void> = [];
		const ctx = {
			save() {}, restore() {}, scale() {}, translate() {}, setTransform() {}, resetTransform() {},
			beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
			arc() {}, ellipse() {}, rect() {}, fillRect() {}, strokeRect() {}, roundRect() {}, clearRect() {}, clip() {},
			setLineDash() {}, measureText(text: string) { return { width: text.length * 7 }; },
			fillText(text: string) { if (text === 'TOP_PLANE' || text === 'BOT_PLANE') labels.push(text); },
			strokeText() {}, createLinearGradient() { return { addColorStop() {} }; },
			createRadialGradient() { return { addColorStop() {} }; }, createPattern() { return null; },
			strokeStyle: '', fillStyle: '', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter',
			font: '', textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1,
		};
		const host = {
			appendChild() {},
			getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 600 }; },
		};
		const canvasEl = {
			className: '', style: { width: '', height: '', display: '', touchAction: '', cursor: '' },
			dataset: {} as Record<string, string>, width: 0, height: 0, parentElement: host,
			getContext() { return ctx; },
			getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 600 }; },
			setPointerCapture() {}, addEventListener() {}, removeEventListener() {}, remove() {},
		};
		const g = globalThis as Record<string, unknown>;
		g['document'] = { createElement: () => canvasEl };
		g['window'] = { devicePixelRatio: 1, matchMedia: () => ({ matches: false }) };
		g['requestAnimationFrame'] = (cb: (now: number) => void) => { rafQueue.push(cb); return rafQueue.length; };
		g['cancelAnimationFrame'] = () => {};
		g['ResizeObserver'] = class { observe() {} disconnect() {} };
		const view = new GraphCanvas(host as unknown as HTMLElement, { pick() {}, hover() {}, hand() {} });
		try {
			view.show(makeLayeredState(), 0);
			view.look('side', true);
			const internal = view as unknown as { cam: Camera3D };
			internal.cam = flipUnderneath
				? { ...internal.cam, q: quatFromYawPitch(0, -0.8) }
				: { ...internal.cam, q: quatFromYawPitch(0, 0.8) };
			labels.length = 0;
			rafQueue.splice(0).forEach(cb => cb(performance.now() + 16));
			return labels;
		} finally {
			view.dispose();
			g['document'] = prevDoc;
			g['window'] = prevWin;
			g['requestAnimationFrame'] = prevRaf;
			g['cancelAnimationFrame'] = prevCaf;
			g['ResizeObserver'] = prevRO;
		}
	};
	expect(drawnOrderFor(false)).toEqual(['BOT_PLANE', 'TOP_PLANE']);
	expect(drawnOrderFor(true)).toEqual(['TOP_PLANE', 'BOT_PLANE']);
});
