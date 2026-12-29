import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { presetAngles, projectPoint } from './camera';
import { GraphCanvas } from './canvas';
import { accountBarRowsUsd, evaluateScenario, getGraphScenario } from './scenarios';
import { emptyCuts, emptyLengths, scenarioToGraphState, SLOTS, type GraphState } from './state';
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

test('hudOf reports exact 0n for confirmed zero-balance frames', async () => {
	for (const [file, pick] of [['ahb.xln', 'first'], ['grid.xln', 'last']] as const) {
		const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, file))));
		const pb = createPlayback(rec);
		const step = pick === 'first' ? pb.steps[0]! : pb.steps.at(-1)!;
		const moment = pb.momentAt(step.position);
		const hud = hudOf(moment, 1);
		expect(moment.amounts.hasUnit(hud.primaryToken)).toBe(true);
		expect(hud.reserve).toBe(0n);
		expect(hud.debt).toBe(0n);
		expect(hud.collateral).toBe(0n);
		expect(hud.unsecured).toBe(0n);
		expect(hud.held).toBe(0n);
	}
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

test('disputed accounts always speak even in large graphs when unselected', async () => {
	const rec = await readRecording(new Uint8Array(readFileSync(join(FOLDER, 'bank-default.xln'))));
	const pb = createPlayback(rec);
	const comp = compose(pb, new Set(), false);
	const disputedStep = pb.steps.find(s => pb.momentAt(s.position).graph.accounts.some(a => Boolean(a.selected.account.activeDispute)));
	expect(disputedStep).toBeDefined();
	const moment = pb.momentAt(disputedStep!.position);
	const state = momentToGraphState({
		recordingId: 'bank-default',
		composition: comp,
		moment,
		step: disputedStep!,
		focus: { accounts: new Set(), news: new Map() },
		notes: new Map(),
		settings: DEFAULT_SETTINGS,
		selected: null,
		hovered: null,
	});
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
	const strokeCalls: Array<{ x1: number; y1: number; x2: number; y2: number; strokeStyle: unknown }> = [];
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
				strokeCalls.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, strokeStyle: this.strokeStyle });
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

		// pointerleave clears hover state cleanly.
		h.emit('pointerleave', {});
		h.flushFrame(48);
		expect(h.canvasEl.dataset['still']).toBe('true');
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas preserves active camera preset across key changes and refits targetCam distance on inset/resize', () => {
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
	} finally {
		h.cleanup();
	}
});

test('GraphCanvas spread mode uses full maxGap > 0.6 on wide spans without clamping', () => {
	const h = createCanvasHarness({ width: 1200, height: 700, dpr: 1 });
	try {
		h.view.show(makeSimpleState('wide', true), 0);
		h.view.look('top', true);
		h.flushFrame(16);
		// With dist=6, radii=0.35, available=5.14, totalLen=1.0 -> maxGap=4.14 (> 0.6).
		// Verify left & right segments were drawn far apart on screen rather than clustered around center.
		const secured = h.strokeCalls.filter(c => typeof c.strokeStyle === 'string' && c.strokeStyle.length > 0);
		const xs = secured.flatMap(c => [c.x1, c.x2]);
		const span = Math.max(...xs) - Math.min(...xs);
		expect(span).toBeGreaterThan(200);
	} finally {
		h.cleanup();
	}
});
