import {
	cameraPosition,
	cameraQuat,
	computeBounds,
	fitCameraDistance,
	freeRect,
	presetAngles,
	projectPoint,
	quatAngle,
	quatFromAxisAngle,
	quatFromYawPitch,
	quatMul,
	quatNormalize,
	quatSlerp,
	trackballDelta,
	trackballPoint,
	zoomLimitsFor,
	type Bounds,
	type Camera3D,
	type CameraPresetName,
	type Insets,
	type ProjectedPoint,
} from './camera';
import { placeLabels, type LabelRequest, type Rect } from './labels';
import { must } from '../network-view/must';
import { mixHex, PALETTES, type Palette, type Polarity } from './palette';
import {
	MARKER_AT,
	tweenState,
	type EntityPiece,
	type GraphState,
	type Vec3,
} from './state';

type Events = {
	pick(id: string | null): void;
	hover(id: string | null): void;
	hand(): void;
};

type ViewOptions = {
	polarity: Polarity;
	selected: string | null;
	free: Insets;
	turning: boolean;
};

const vSub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const vAdd = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const vScale = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const vLen = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
const vNorm = (a: Vec3): Vec3 => {
	const len = vLen(a);
	return len > 1e-6 ? vScale(a, 1 / len) : { x: 1, y: 0, z: 0 };
};
const vCross = (a: Vec3, b: Vec3): Vec3 => ({
	x: a.y * b.z - a.z * b.y,
	y: a.z * b.x - a.x * b.z,
	z: a.x * b.y - a.y * b.x,
});
const vDot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;

const BOX_FACES: ReadonlyArray<{ idxs: readonly [number, number, number, number]; normal: readonly [number, number, number]; kind: 'side' | 'top' | 'front' }> = [
	{ idxs: [0, 1, 3, 2], normal: [-1, 0, 0], kind: 'side' },
	{ idxs: [4, 6, 7, 5], normal: [1, 0, 0], kind: 'side' },
	{ idxs: [0, 4, 5, 1], normal: [0, -1, 0], kind: 'side' },
	{ idxs: [2, 3, 7, 6], normal: [0, 1, 0], kind: 'top' },
	{ idxs: [0, 2, 6, 4], normal: [0, 0, -1], kind: 'front' },
	{ idxs: [1, 5, 7, 3], normal: [0, 0, 1], kind: 'front' },
];

const BOX_EDGES: ReadonlyArray<readonly [number, number]> = [
	[0, 1], [2, 3], [4, 5], [6, 7],
	[0, 2], [1, 3], [4, 6], [5, 7],
	[0, 4], [1, 5], [2, 6], [3, 7],
];

const boxCorners = (center: Vec3, ux: Vec3, uy: Vec3, uz: Vec3, hx: number, hy: number, hz: number): Vec3[] => {
	const out: Vec3[] = [];
	for (const sx of [-1, 1]) {
		for (const sy of [-1, 1]) {
			for (const sz of [-1, 1]) {
				out.push(vAdd(center, vAdd(vScale(ux, sx * hx), vAdd(vScale(uy, sy * hy), vScale(uz, sz * hz)))));
			}
		}
	}
	return out;
};

type DrawItem = {
	depth: number;
	draw(ctx: CanvasRenderingContext2D): void;
};

type HitEntity = { id: string; x: number; y: number; r: number; depth: number };
type HitAccount = { id: string; ax: number; ay: number; bx: number; by: number; depth: number };

const DEFAULT_INSETS: Insets = { left: 16, top: 64, right: 16, bottom: 96 };

const wrapPi = (angle: number): number => {
	let a = angle % (Math.PI * 2);
	if (a > Math.PI) a -= Math.PI * 2;
	if (a < -Math.PI) a += Math.PI * 2;
	return a;
};

const isReducedMotion = (): boolean =>
	typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Shared HiDPI Canvas 2D architectural renderer for both live/recorded runtimes
 * and drawn scenarios. Renders only when dirty; exposes `data-still="true|false"`.
 */
export class GraphCanvas {
	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D;
	private readonly events: Events;
	private readonly observer: ResizeObserver;
	private readonly pointers = new Map<number, { x: number; y: number }>();

	private targetState: GraphState | null = null;
	private fromState: GraphState | null = null;
	private drawnState: GraphState | null = null;
	private glideStart = 0;
	private glideMs = 0;
	private bounds: Bounds = { center: { x: 0, y: 0, z: 0 }, radius: 4, points: [{ x: 0, y: 0, z: 0 }] };

	private opts: ViewOptions = { polarity: 'dark', selected: null, free: DEFAULT_INSETS, turning: false };
	private hoveredId: string | null = null;
	private cam: Camera3D = { yaw: -0.34, pitch: 0.5, distance: 11, q: quatFromYawPitch(-0.34, 0.5) };
	private targetCam: Camera3D | null = null;
	private pan = { x: 0, y: 0 };
	private angVel: { axis: Vec3; speed: number } = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
	private activePreset: CameraPresetName = 'fit';
	private drag: { pointerId: number; startX: number; startY: number; x: number; y: number; button: number; moved: boolean; panMode: boolean; rollMode: boolean } | null = null;
	private pinchDist: number | null = null;
	private pinchAngle: number | null = null;
	private lastKey = '';
	private lastEntityCount = 0;
	private byHand = false;
	private lastDpr = 1;
	private lastMoveAt = 0;
	private width = 1;
	private height = 1;
	private rafId = 0;
	private dirty = true;
	private lastTick = 0;
	private disposed = false;

	private hitEntities: HitEntity[] = [];
	private hitAccounts: HitAccount[] = [];

	private readonly onPointerDownBound: (e: PointerEvent) => void;
	private readonly onPointerMoveBound: (e: PointerEvent) => void;
	private readonly onPointerUpBound: (e: PointerEvent) => void;
	private readonly onPointerCancelBound: (e: PointerEvent) => void;
	private readonly onPointerLeaveBound: () => void;
	private readonly onContextMenuBound: (e: MouseEvent) => void;
	private readonly onWheelBound: (e: WheelEvent) => void;

	constructor(host: HTMLElement, events: Events) {
		this.events = events;
		const canvas = document.createElement('canvas');
		canvas.className = 'g3d-canvas';
		canvas.style.width = '100%';
		canvas.style.height = '100%';
		canvas.style.display = 'block';
		canvas.style.touchAction = 'none';
		canvas.dataset['still'] = 'false';
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('GRAPH_CANVAS_2D_UNAVAILABLE');
		this.canvas = canvas;
		this.ctx = ctx;
		host.appendChild(canvas);

		this.onPointerDownBound = e => this.handlePointerDown(e);
		this.onPointerMoveBound = e => this.handlePointerMove(e);
		this.onPointerUpBound = e => this.handlePointerUp(e);
		this.onPointerCancelBound = e => this.handlePointerCancel(e);
		this.onPointerLeaveBound = () => this.handlePointerLeave();
		this.onContextMenuBound = e => e.preventDefault();
		this.onWheelBound = e => this.handleWheel(e);

		canvas.addEventListener('pointerdown', this.onPointerDownBound);
		canvas.addEventListener('pointermove', this.onPointerMoveBound);
		canvas.addEventListener('pointerup', this.onPointerUpBound);
		canvas.addEventListener('pointercancel', this.onPointerCancelBound);
		canvas.addEventListener('pointerleave', this.onPointerLeaveBound);
		canvas.addEventListener('contextmenu', this.onContextMenuBound);
		canvas.addEventListener('wheel', this.onWheelBound, { passive: false });

		this.observer = new ResizeObserver(() => this.resize());
		this.observer.observe(host);
		this.resize();
	}

	show(state: GraphState, glideMs: number): void {
		if (this.disposed) return;
		const isNewKey = state.key !== this.lastKey;
		const grew = state.entities.length > this.lastEntityCount;
		this.lastKey = state.key;
		this.lastEntityCount = state.entities.length;
		this.targetState = state;
		const nextBounds = computeBounds(state);
		if (isNewKey || !this.drawnState || grew) {
			this.bounds = nextBounds;
		} else {
			this.bounds = {
				center: this.bounds.center,
				radius: Math.max(this.bounds.radius, nextBounds.radius),
				points: nextBounds.points,
			};
		}
		if (isNewKey || !this.drawnState || isReducedMotion()) {
			this.fromState = state;
			this.drawnState = state;
			this.glideMs = 0;
			if (isNewKey) {
				this.byHand = false;
				this.pan = { x: 0, y: 0 };
				const angles = presetAngles(this.activePreset);
				const q = quatFromYawPitch(angles.yaw, angles.pitch);
				this.cam = {
					...angles,
					q,
					distance: fitCameraDistance(this.bounds, { ...angles, q }, this.width, this.height, this.opts.free),
				};
				this.targetCam = null;
				this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			} else if (grew && !this.byHand) {
				this.refitCamera();
			}
		} else if (glideMs <= 0) {
			// Keep an in-flight step glide running if only hover/selection changed.
			if (this.glideMs <= 0) {
				this.fromState = state;
				this.drawnState = state;
			}
			if (grew && !this.byHand) {
				this.refitCamera();
			}
		} else {
			this.fromState = this.drawnState;
			this.glideStart = performance.now();
			this.glideMs = glideMs;
			if (grew && !this.byHand) {
				this.refitCamera();
			}
		}
		this.wake();
	}

	private refitCamera(): void {
		if (this.targetCam) {
			this.targetCam = {
				...this.targetCam,
				distance: fitCameraDistance(this.bounds, this.targetCam, this.width, this.height, this.opts.free),
			};
		} else {
			this.cam = {
				...this.cam,
				distance: fitCameraDistance(this.bounds, this.cam, this.width, this.height, this.opts.free),
			};
		}
	}

	view(next: Partial<ViewOptions>): void {
		if (this.disposed) return;
		const prevFree = this.opts.free;
		this.opts = { ...this.opts, ...next };
		const freeChanged = prevFree.left !== this.opts.free.left || prevFree.top !== this.opts.free.top || prevFree.right !== this.opts.free.right || prevFree.bottom !== this.opts.free.bottom;
		if (freeChanged && this.targetState && !this.byHand) {
			this.refitCamera();
		}
		this.wake();
	}

	look(preset: CameraPresetName, immediate = false): void {
		if (this.disposed) return;
		this.activePreset = preset;
		this.byHand = false;
		this.pan = { x: 0, y: 0 };
		this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
		const angles = presetAngles(preset);
		const q = quatFromYawPitch(angles.yaw, angles.pitch);
		const distance = fitCameraDistance(this.bounds, { ...angles, q }, this.width, this.height, this.opts.free);
		const goal: Camera3D = { ...angles, q, distance };
		if (immediate || isReducedMotion()) {
			this.cam = goal;
			this.targetCam = null;
		} else {
			this.targetCam = goal;
		}
		this.wake();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.rafId) cancelAnimationFrame(this.rafId);
		this.observer.disconnect();
		this.canvas.removeEventListener('pointerdown', this.onPointerDownBound);
		this.canvas.removeEventListener('pointermove', this.onPointerMoveBound);
		this.canvas.removeEventListener('pointerup', this.onPointerUpBound);
		this.canvas.removeEventListener('pointercancel', this.onPointerCancelBound);
		this.canvas.removeEventListener('pointerleave', this.onPointerLeaveBound);
		this.canvas.removeEventListener('contextmenu', this.onContextMenuBound);
		this.canvas.removeEventListener('wheel', this.onWheelBound);
		this.canvas.remove();
	}

	private resize(): void {
		const rect = this.canvas.parentElement?.getBoundingClientRect();
		const w = Math.max(1, Math.round(rect?.width ?? 1024));
		const h = Math.max(1, Math.round(rect?.height ?? 640));
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		const changed = w !== this.width || h !== this.height || dpr !== this.lastDpr || this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr);
		if (!changed) return;
		this.width = w;
		this.height = h;
		this.lastDpr = dpr;
		this.canvas.width = Math.round(w * dpr);
		this.canvas.height = Math.round(h * dpr);
		if (this.targetState && !this.byHand) {
			this.refitCamera();
		}
		this.wake();
	}

	private wake(): void {
		this.dirty = true;
		this.canvas.dataset['still'] = 'false';
		if (!this.rafId && !this.disposed) {
			this.lastTick = performance.now();
			this.rafId = requestAnimationFrame(now => this.tick(now));
		}
	}

	private tick(now: number): void {
		this.rafId = 0;
		if (this.disposed) return;
		const dt = Math.min(0.05, Math.max(0, (now - this.lastTick) / 1000));
		this.lastTick = now;

		let moving = false;

		if (this.opts.turning && !this.drag && !this.targetCam) {
			const q = quatNormalize(quatMul(quatFromAxisAngle({ x: 0, y: 1, z: 0 }, dt * 0.052), cameraQuat(this.cam)));
			this.cam = { ...this.cam, q };
			moving = true;
		}
		if (this.targetCam) {
			const k = 1 - Math.pow(0.0005, dt);
			const curQ = cameraQuat(this.cam);
			const goalQ = cameraQuat(this.targetCam);
			const nq = quatSlerp(curQ, goalQ, k);
			const nd = this.cam.distance + (this.targetCam.distance - this.cam.distance) * k;
			this.cam = { ...this.targetCam, q: nq, distance: nd };
			if (quatAngle(nq, goalQ) < 0.002 && Math.abs(this.targetCam.distance - nd) < 0.01) {
				this.cam = { ...this.targetCam, q: goalQ };
				this.targetCam = null;
			} else {
				moving = true;
			}
		} else if (!this.drag && this.angVel.speed > 0.015) {
			const q = quatNormalize(quatMul(cameraQuat(this.cam), quatFromAxisAngle(this.angVel.axis, this.angVel.speed * dt)));
			this.cam = { ...this.cam, q };
			this.angVel.speed *= Math.exp(-5.2 * dt);
			if (this.angVel.speed <= 0.015) this.angVel.speed = 0;
			moving = true;
		}

		if (this.targetState && this.fromState && this.glideMs > 0) {
			const rawT = (now - this.glideStart) / this.glideMs;
			if (rawT >= 1) {
				this.drawnState = this.targetState;
				this.glideMs = 0;
				// One slow frame can skip the whole glide, so its end is always drawn.
				this.dirty = true;
			} else {
				this.drawnState = tweenState(this.fromState, this.targetState, rawT);
				moving = true;
			}
		}

		if (this.dirty || moving) {
			this.dirty = false;
			this.render();
		}

		this.canvas.dataset['still'] = moving || this.drag || this.drawnState === null ? 'false' : 'true';
		if (moving) {
			this.rafId = requestAnimationFrame(t => this.tick(t));
		}
	}

	private render(): void {
		const state = this.drawnState;
		const ctx = this.ctx;
		const pal = PALETTES[this.opts.polarity];
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		if (dpr !== this.lastDpr) {
			this.lastDpr = dpr;
			this.canvas.width = Math.round(this.width * dpr);
			this.canvas.height = Math.round(this.height * dpr);
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.fillStyle = pal.bg;
		ctx.fillRect(0, 0, this.width, this.height);
		if (!state) return;

		const proj = (p: Vec3): ProjectedPoint =>
			projectPoint(p, this.cam, this.bounds.center, this.width, this.height, this.opts.free, this.pan);

		const camPos: Vec3 = cameraPosition(this.bounds.center, this.cam);

		// Floor planes sorted back-to-front so multi-plane graphs stay readable from above and underneath.
		const labelReqs: LabelRequest[] = [];
		const labelObstacles: Rect[] = [];
		const sortedPlanes = [...state.planes].sort((a, b) => {
			const dy = Math.abs(b.y - camPos.y) - Math.abs(a.y - camPos.y);
			if (Math.abs(dy) > 1e-6) return dy;
			return proj({ x: b.x, y: b.y, z: b.z }).depth - proj({ x: a.x, y: a.y, z: a.z }).depth;
		});
		for (const plane of sortedPlanes) {
			const hw = plane.width * 0.5;
			const hd = plane.depth * 0.5;
			const c1 = proj({ x: plane.x - hw, y: plane.y, z: plane.z - hd });
			const c2 = proj({ x: plane.x + hw, y: plane.y, z: plane.z - hd });
			const c3 = proj({ x: plane.x + hw, y: plane.y, z: plane.z + hd });
			const c4 = proj({ x: plane.x - hw, y: plane.y, z: plane.z + hd });
			ctx.beginPath();
			ctx.moveTo(c1.x, c1.y);
			ctx.lineTo(c2.x, c2.y);
			ctx.lineTo(c3.x, c3.y);
			ctx.lineTo(c4.x, c4.y);
			ctx.closePath();
			ctx.save();
			ctx.globalAlpha = 0.72;
			ctx.fillStyle = pal.planeFill;
			ctx.fill();
			ctx.restore();
			ctx.strokeStyle = pal.planeEdge;
			ctx.lineWidth = 1;
			ctx.stroke();

			const step = Math.max(1.5, Math.min(4, Math.ceil(Math.max(plane.width, plane.depth) / 10)));
			ctx.lineWidth = 1;
			for (let x = -hw + step; x < hw; x += step) {
				ctx.strokeStyle = Math.abs(x) < 0.01 ? pal.gridAxis : pal.grid;
				const a = proj({ x: plane.x + x, y: plane.y, z: plane.z - hd });
				const b = proj({ x: plane.x + x, y: plane.y, z: plane.z + hd });
				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.lineTo(b.x, b.y);
				ctx.stroke();
			}
			for (let z = -hd + step; z < hd; z += step) {
				ctx.strokeStyle = Math.abs(z) < 0.01 ? pal.gridAxis : pal.grid;
				const a = proj({ x: plane.x - hw, y: plane.y, z: plane.z + z });
				const b = proj({ x: plane.x + hw, y: plane.y, z: plane.z + z });
				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.lineTo(b.x, b.y);
				ctx.stroke();
			}
			if (plane.label) {
				ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
				ctx.fillStyle = pal.muted;
				ctx.textAlign = 'left';
				ctx.textBaseline = 'top';
				const lx = c4.x + 4;
				const ly = c4.y + 6;
				const lw = ctx.measureText(plane.label).width;
				ctx.fillText(plane.label, lx, ly);
				labelObstacles.push({ x1: lx - 2, y1: ly - 2, x2: lx + lw + 2, y2: ly + 13 });
			}
		}

		const entityMap = new Map(state.entities.map(e => [e.id, e]));
		const planeY = (idx: number): number => state.planes[idx]?.y ?? state.planes[0]?.y ?? -0.85;
		const items: DrawItem[] = [];
		const nextHitEntities: HitEntity[] = [];
		const nextHitAccounts: HitAccount[] = [];
		const selected = this.opts.selected;
		const hovered = this.hoveredId;

		// Cross-network "same person" hair links (no money).
		for (const [aId, bId] of state.links) {
			const a = entityMap.get(aId);
			const b = entityMap.get(bId);
			if (!a || !b) continue;
			const pa = proj(a.pos);
			const pb = proj(b.pos);
			items.push({
				depth: (pa.depth + pb.depth) * 0.5 + 0.1,
				draw: c => {
					c.save();
					c.strokeStyle = pal.muted;
					c.setLineDash([4, 4]);
					c.lineWidth = 1.25;
					c.beginPath();
					c.moveTo(pa.x, pa.y);
					c.lineTo(pb.x, pb.y);
					c.stroke();
					c.restore();
				},
			});
		}

		const pushPrism = (
			center: Vec3,
			ux: Vec3,
			uy: Vec3,
			uz: Vec3,
			hx: number,
			hy: number,
			hz: number,
			style: {
				fillFront?: string;
				fillTop?: string;
				fillSide?: string;
				stroke: string;
				lineWidth?: number;
				wireframeOnly?: boolean;
				hatched?: boolean;
				dashed?: boolean;
			},
		): void => {
			const worldCorners = boxCorners(center, ux, uy, uz, hx, hy, hz);
			const pts = worldCorners.map(proj);
			const depth = pts.reduce((s, p) => s + p.depth, 0) / pts.length;
			items.push({
				depth,
				draw: c => {
					if (style.wireframeOnly) {
						c.save();
						c.strokeStyle = style.stroke;
						c.lineWidth = style.lineWidth ?? 1;
						if (style.dashed) c.setLineDash([4, 3]);
						c.beginPath();
						for (const [i, j] of BOX_EDGES) {
							const pi = must(pts[i], 'corner');
							const pj = must(pts[j], 'corner');
							c.moveTo(pi.x, pi.y);
							c.lineTo(pj.x, pj.y);
						}
						c.stroke();
						c.restore();
						return;
					}
					const viewVec = vNorm(vSub(camPos, center));
					const visibleFaces = BOX_FACES.map(f => {
						const worldN = vAdd(vAdd(vScale(ux, f.normal[0]), vScale(uy, f.normal[1])), vScale(uz, f.normal[2]));
						return {
							f,
							dot: vDot(worldN, viewVec),
							faceDepth: f.idxs.reduce((s, idx) => s + must(pts[idx], 'corner').depth, 0) / 4,
						};
					})
						.filter(entry => entry.dot > -0.05)
						.sort((a, b) => b.faceDepth - a.faceDepth);

					for (const { f } of visibleFaces) {
						const a = must(pts[f.idxs[0]], 'corner');
						const b = must(pts[f.idxs[1]], 'corner');
						const d = must(pts[f.idxs[2]], 'corner');
						const e = must(pts[f.idxs[3]], 'corner');
						c.beginPath();
						c.moveTo(a.x, a.y);
						c.lineTo(b.x, b.y);
						c.lineTo(d.x, d.y);
						c.lineTo(e.x, e.y);
						c.closePath();
						c.fillStyle = f.kind === 'top' ? (style.fillTop ?? style.fillFront ?? pal.bg) : f.kind === 'side' ? (style.fillSide ?? style.fillFront ?? pal.bg) : (style.fillFront ?? pal.bg);
						c.fill();

						// Face-local 45° diagonal hatching in bilinear quad coordinates (no ctx.clip(), stays locked on orbit).
						if (style.hatched) {
							const bilerp = (u: number, v: number): readonly [number, number] => [
								(1 - u) * (1 - v) * a.x + u * (1 - v) * b.x + u * v * d.x + (1 - u) * v * e.x,
								(1 - u) * (1 - v) * a.y + u * (1 - v) * b.y + u * v * d.y + (1 - u) * v * e.y,
							];
							const diagLen = Math.hypot(d.x - a.x, d.y - a.y);
							const count = Math.max(2, Math.min(28, Math.floor(diagLen / 5.5)));
							c.strokeStyle = style.stroke;
							c.lineWidth = 1;
							c.beginPath();
							for (let i = 1; i < count; i += 1) {
								const k = (i / count) * 2;
								const u0 = Math.max(0, k - 1);
								const v0 = k - u0;
								const u1 = Math.min(1, k);
								const v1 = k - u1;
								const [x0, y0] = bilerp(u0, v0);
								const [x1, y1] = bilerp(u1, v1);
								c.moveTo(x0, y0);
								c.lineTo(x1, y1);
							}
							c.stroke();
						}

						c.strokeStyle = style.stroke;
						c.lineWidth = style.lineWidth ?? 0.9;
						c.stroke();
					}
				},
			});
		};

		// Bilateral Account prisms (single depth-sorted list with entities & columns).
		for (const account of state.accounts) {
			const left = entityMap.get(account.leftId);
			const right = entityMap.get(account.rightId);
			if (!left || !right) continue;
			const isSelected = selected === account.id;
			const isHovered = hovered === account.id;
			const muted = !account.active && !isSelected && !isHovered;
			const fromPos = left.pos;
			const toPos = right.pos;
			const diff = vSub(toPos, fromPos);
			const dist = vLen(diff);
			const ux = vNorm(diff);
			const refUp: Vec3 = Math.abs(ux.y) > 0.92 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 };
			const uz = vNorm(vCross(ux, refUp));
			const uy = vNorm(vCross(uz, ux));
			const pStart = proj(vAdd(fromPos, vScale(ux, left.radius)));
			const pEnd = proj(vAdd(toPos, vScale(ux, -right.radius)));
			const pMid = proj(vAdd(fromPos, vScale(ux, dist * 0.5)));
			nextHitAccounts.push({
				id: account.id,
				ax: pStart.x,
				ay: pStart.y,
				bx: pEnd.x,
				by: pEnd.y,
				depth: (pStart.depth + pEnd.depth) * 0.5,
			});

			// Rail line.
			items.push({
				depth: pMid.depth + 0.08,
				draw: c => {
					c.save();
					c.strokeStyle = isSelected || isHovered ? pal.ink : account.state === 'closed' ? (account.indebted ? pal.debt : pal.railMuted) : muted ? pal.railMuted : pal.rail;
					c.lineWidth = isSelected ? 2 : isHovered ? 1.5 : 1;
					if (account.state === 'closed') c.setLineDash([5, 4]);
					c.beginPath();
					c.moveTo(pStart.x, pStart.y);
					c.lineTo(pEnd.x, pEnd.y);
					c.stroke();
					c.restore();
				},
			});

			const barSide = isSelected ? 0.145 : isHovered ? 0.125 : 0.105;
			const rowPitch = barSide * 1.65;
			let maxRowSpan = 0;

			account.rows.forEach((row, rowIdx) => {
				const rowZ = (rowIdx - (account.rows.length - 1) * 0.5) * rowPitch;
				const leftSum = row.lengths.slice(0, MARKER_AT).reduce((s, v) => s + v, 0);
				const rightSum = row.lengths.slice(MARKER_AT).reduce((s, v) => s + v, 0);
				const totalLen = leftSum + rightSum;
				if (totalLen <= 0.005) return;
				const available = Math.max(0.25, dist - left.radius - right.radius - 0.16);
				const maxGap = Math.max(0, available - totalLen);
				// In `spread` mode use the full available gap so rows stay clear of entity discs.
				const desiredGap = state.split ? (maxGap > 0.18 ? maxGap : Math.min(0.32, available * 0.2)) : 0;
				const lenScale = state.split && totalLen + desiredGap > available ? Math.max(0.1, (available - desiredGap) / totalLen) : 1;
				const scaledLeft = leftSum * lenScale;
				const scaledRight = rightSum * lenScale;
				const rowSpan = scaledLeft + scaledRight + desiredGap;
				maxRowSpan = Math.max(maxRowSpan, rowSpan);

				let cursor = state.split ? left.radius + 0.08 + Math.max(0, available - rowSpan) * 0.5 : (dist - rowSpan) * 0.5;
				// Anchor pure debt bars at the creditor's end in `close` mode instead of centering them.
				if (row.debt && !state.split) {
					const hasLeft = leftSum > 0.005 && rightSum <= 0.005;
					const hasRight = rightSum > 0.005 && leftSum <= 0.005;
					if (hasLeft) cursor = left.radius + 0.08;
					else if (hasRight) cursor = Math.max(left.radius + 0.08, dist - right.radius - 0.08 - rowSpan);
				}
				const markerAt = cursor + scaledLeft + desiredGap * 0.5;
				let maxLift = 0;

				for (let slot = 0; slot < row.lengths.length; slot += 1) {
					if (slot === MARKER_AT && desiredGap > 0) cursor += desiredGap;
					const len = (row.lengths[slot] ?? 0) * lenScale;
					if (len <= 0.005) continue;
					const isCredit = slot === 0 || slot === 1 || slot === 10 || slot === 11;
					const isCollateral = slot === 2 || slot === 3 || slot === 8 || slot === 9;
					const isHeld = slot === 1 || slot === 3 || slot === 5 || slot === 6 || slot === 8 || slot === 10;
					const isDebtSlot = Boolean(row.debt) && !isCredit && !isCollateral;
					const lift = isHeld ? barSide * 0.9 : 0;
					maxLift = Math.max(maxLift, lift);
					const center = vAdd(
						fromPos,
						vAdd(vScale(ux, cursor + len * 0.5), vAdd(vScale(uz, rowZ), vScale(uy, lift))),
					);
					if (isHeld) {
						const gA = proj(vAdd(fromPos, vAdd(vScale(ux, cursor + len * 0.5), vScale(uz, rowZ))));
						const gB = proj(center);
						items.push({
							depth: Math.max(gA.depth, gB.depth) + 0.01,
							draw: c => {
								c.save();
								c.strokeStyle = pal.muted;
								c.setLineDash([2, 2]);
								c.lineWidth = 1;
								c.beginPath();
								c.moveTo(gA.x, gA.y);
								c.lineTo(gB.x, gB.y);
								c.stroke();
								c.restore();
							},
						});
					}
					if (isDebtSlot) {
						pushPrism(center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, {
							fillFront: muted ? pal.debtMuted : pal.debt,
							fillTop: muted ? pal.debtMuted : pal.debtTop,
							fillSide: muted ? pal.debtMuted : pal.debtSide,
							stroke: muted ? pal.debtMuted : pal.debtSide,
							lineWidth: isSelected ? 1.2 : 0.8,
						});
					} else if (isCollateral) {
						pushPrism(center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, {
							fillFront: muted ? pal.securedMuted : pal.secured,
							fillTop: muted ? pal.securedMuted : pal.securedTop,
							fillSide: muted ? pal.securedMuted : pal.securedSide,
							stroke: muted ? pal.securedMuted : pal.securedSide,
							lineWidth: isSelected ? 1.2 : 0.75,
						});
					} else if (!isCredit) {
						pushPrism(center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, {
							fillFront: isHeld ? pal.holdFill : pal.owedFill,
							fillTop: isHeld ? pal.holdFill : pal.owedFill,
							fillSide: isHeld ? pal.holdFill : pal.owedFill,
							stroke: isHeld ? pal.holdStroke : muted ? pal.owedMuted : pal.owedStroke,
							lineWidth: 0.95,
							hatched: true,
						});
					} else {
						pushPrism(center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, isHeld
							? {
									stroke: pal.holdStroke,
									lineWidth: 1.15,
									wireframeOnly: false,
									fillFront: pal.holdFill,
									fillTop: pal.holdFill,
									fillSide: pal.holdFill,
								}
							: {
									stroke: muted ? pal.creditMuted : pal.credit,
									lineWidth: 0.9,
									wireframeOnly: true,
								});
					}
					// Subtle break mark on shortened segments so scaled lengths are never mistaken for exact scale.
					if (row.cut[slot]) {
						const m1 = proj(vAdd(center, vAdd(vScale(ux, -0.02), vAdd(vScale(uy, barSide * 0.55), vScale(uz, barSide * 0.45)))));
						const m2 = proj(vAdd(center, vAdd(vScale(ux, 0.02), vAdd(vScale(uy, -barSide * 0.55), vScale(uz, -barSide * 0.45)))));
						items.push({
							depth: Math.min(m1.depth, m2.depth) - 0.02,
							draw: c => {
								c.strokeStyle = pal.bg;
								c.lineWidth = 2.4;
								c.beginPath();
								c.moveTo(m1.x, m1.y);
								c.lineTo(m2.x, m2.y);
								c.stroke();
							},
						});
					}
					cursor += len;
				}

				// Δ strap (omitted for pure debt bars or split view).
				if (!row.debt && !state.split && account.state !== 'closed') {
					const strapCenter = vAdd(
						fromPos,
						vAdd(vScale(ux, markerAt), vAdd(vScale(uz, rowZ), vScale(uy, maxLift * 0.5))),
					);
					pushPrism(strapCenter, ux, uy, uz, barSide * 0.16, barSide * 0.72 + maxLift * 0.5, barSide * 0.72, {
						fillFront: muted ? mixHex(pal.strap, pal.bg, 0.45) : pal.strap,
						fillTop: muted ? mixHex(pal.strap, pal.bg, 0.45) : pal.strap,
						fillSide: muted ? mixHex(pal.strap, pal.bg, 0.45) : pal.strap,
						stroke: pal.strapEdge,
						lineWidth: 1,
					});
				}
			});

			// Dispute / disagreement wireframe cage sized to the REAL row width.
			if (account.state === 'dispute' || account.disagrees) {
				const cageCenter = vAdd(fromPos, vScale(ux, dist * 0.5));
				const cageHalfX = Math.max(0.32, (maxRowSpan > 0 ? maxRowSpan : dist * 0.4) * 0.5 + 0.08);
				const cageHalfZ = rowPitch * Math.max(1, account.rows.length) * 0.55 + barSide * 0.65;
				pushPrism(cageCenter, ux, uy, uz, cageHalfX, barSide * 1.15, cageHalfZ, {
					stroke: pal.debt,
					lineWidth: 1.6,
					wireframeOnly: true,
					dashed: account.disagrees && account.state !== 'dispute',
				});
			}

			if (account.speak || isSelected || isHovered) {
				labelReqs.push({
					id: `acc:${account.id}`,
					x: pMid.x,
					y: pMid.y,
					anchorRadius: 10,
					label: {
						...account.label,
						always: isSelected || isHovered || account.label.always,
					},
				});
			}
		}

		// Entities & Reserve / FIFO Debt columns (single depth-sorted list).
		const axisX: Vec3 = { x: 1, y: 0, z: 0 };
		const axisY: Vec3 = { x: 0, y: 1, z: 0 };
		const axisZ: Vec3 = { x: 0, y: 0, z: 1 };

		for (const entity of state.entities) {
			const pt = proj(entity.pos);
			const radiusPx = Math.max(7, Math.min(30, entity.radius * pt.scale));
			const isSelected = selected === entity.id;
			const isHovered = hovered === entity.id;
			const floorY = planeY(entity.plane);
			const floorPt = proj({ x: entity.pos.x, y: floorY, z: entity.pos.z });
			nextHitEntities.push({ id: entity.id, x: pt.x, y: pt.y, r: radiusPx, depth: pt.depth });

			// Pedestal stem oriented toward the floor so flipped/rolled views connect cleanly.
			const sdx = floorPt.x - pt.x;
			const sdy = floorPt.y - pt.y;
			const sLen = Math.hypot(sdx, sdy);
			if (sLen > radiusPx * 0.9) {
				const startOffset = (radiusPx * 0.9) / sLen;
				const sx = pt.x + sdx * startOffset;
				const sy = pt.y + sdy * startOffset;
				items.push({
					depth: Math.max(pt.depth, floorPt.depth) + 0.05,
					draw: c => {
						c.strokeStyle = pal.rail;
						c.lineWidth = 1;
						c.beginPath();
						c.moveTo(sx, sy);
						c.lineTo(floorPt.x, floorPt.y);
						c.stroke();
					},
				});
			}

			// Reserve & FIFO debt columns using the owner-preserved ReserveShape.
			const colW = entity.role === 'hub' ? 0.22 : 0.16;
			const colCount = entity.columns.length;
			entity.columns.forEach((col, colIdx) => {
				const totalH = col.segments.reduce((s, h) => s + h, 0);
				if (totalH <= 0.008) return;
				const offsetX = (colIdx - (colCount - 1) * 0.5) * (colW * 1.25);
				const isDebt = col.kind === 'debt';
				const fillFront = isDebt ? pal.debt : pal.secured;
				const fillTop = isDebt ? pal.debtTop : pal.securedTop;
				const fillSide = isDebt ? pal.debtSide : pal.securedSide;
				const stroke = isDebt ? pal.debtSide : pal.securedSide;

				if (!isDebt && state.reserves === 'sphere') {
					const rWorld = Math.max(0.08, Math.min(0.62, Math.cbrt(totalH) * 0.28));
					const center: Vec3 = { x: entity.pos.x + offsetX, y: floorY + rWorld, z: entity.pos.z };
					const sp = proj(center);
					items.push({
						depth: sp.depth,
						draw: c => {
							const rPx = Math.max(5, rWorld * sp.scale);
							const grad = c.createRadialGradient(sp.x - rPx * 0.3, sp.y - rPx * 0.3, rPx * 0.1, sp.x, sp.y, rPx);
							grad.addColorStop(0, fillTop);
							grad.addColorStop(0.7, fillFront);
							grad.addColorStop(1, fillSide);
							c.beginPath();
							c.arc(sp.x, sp.y, rPx, 0, Math.PI * 2);
							c.fillStyle = grad;
							c.fill();
							c.strokeStyle = stroke;
							c.lineWidth = 1;
							c.stroke();
						},
					});
					return;
				}

				if (!isDebt && state.reserves === 'ingots') {
					// Fit 12 ingots cleanly across the full 1.85 max column height so top 25% never saturates.
					const ingotH = 0.12;
					const gap = 0.034;
					const count = Math.max(1, Math.min(12, Math.ceil(totalH / (ingotH + gap))));
					for (let i = 0; i < count; i += 1) {
						const cy = floorY + i * (ingotH + gap) + ingotH * 0.5;
						pushPrism({ x: entity.pos.x + offsetX, y: cy, z: entity.pos.z }, axisX, axisY, axisZ, colW * 0.62, ingotH * 0.5, colW * 0.42, {
							fillFront,
							fillTop,
							fillSide,
							stroke,
							lineWidth: 0.9,
						});
					}
					return;
				}

				// Default architectural Column (and FIFO debt segments bottom-to-top).
				let yCursor = floorY;
				for (const segH of col.segments) {
					if (segH <= 0.006) continue;
					pushPrism({ x: entity.pos.x + offsetX, y: yCursor + segH * 0.5, z: entity.pos.z }, axisX, axisY, axisZ, colW * 0.5, segH * 0.5, colW * 0.5, {
						fillFront,
						fillTop,
						fillSide,
						stroke,
						lineWidth: 0.9,
					});
					yCursor += segH;
				}
			});

			// Entity disc.
			items.push({
				depth: pt.depth,
				draw: c => this.drawEntityDisc(c, entity, pt, radiusPx, pal, isSelected, isHovered),
			});

			if (entity.label.lines.length > 0 && (entity.label.always || isSelected || isHovered || state.entities.length <= 40)) {
				labelReqs.push({
					id: `ent:${entity.id}`,
					x: pt.x,
					y: pt.y,
					anchorRadius: radiusPx + (entity.copies.length > 1 ? 6 : 2),
					label: {
						...entity.label,
						always: isSelected || isHovered || entity.label.always,
					},
				});
			}
		}

		// Single depth sort (back-to-front).
		items.sort((a, b) => b.depth - a.depth);
		for (const item of items) item.draw(ctx);

		// Keep labels off entity discs and plane captions.
		for (const e of nextHitEntities) {
			const pad = e.r + 2;
			labelObstacles.push({ x1: e.x - pad, y1: e.y - pad, x2: e.x + pad, y2: e.y + pad });
		}
		// Labels placed greedily after geometry so text never fights lines or discs.
		const placedLabels = placeLabels(ctx, labelReqs, this.width, this.height, this.opts.free, labelObstacles);
		for (const lbl of placedLabels) {
			ctx.fillStyle = pal.labelBg;
			ctx.fillRect(lbl.x, lbl.y, lbl.w, lbl.h);
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			const cx = lbl.x + lbl.w * 0.5;
			lbl.label.lines.forEach((line, idx) => {
				ctx.font = line.strong
					? '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
					: '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
				ctx.fillStyle = line.tone === 'secured' ? pal.secured : line.tone === 'debt' ? pal.debt : line.tone === 'muted' ? pal.muted : line.tone === 'owed' ? pal.owedStroke : pal.ink;
				ctx.fillText(line.text, cx, lbl.y + 3 + 7 + idx * 14);
			});
		}

		this.hitEntities = nextHitEntities;
		this.hitAccounts = nextHitAccounts;
	}

	private drawEntityDisc(
		c: CanvasRenderingContext2D,
		entity: EntityPiece,
		pt: ProjectedPoint,
		radius: number,
		pal: Palette,
		isSelected: boolean,
		isHovered: boolean,
	): void {
		const hasDebt = entity.columns.some(col => col.kind === 'debt' && col.segments.some(s => s > 0));
		const muted = !entity.active && !isSelected && !isHovered;

		// Optional runtime ownership ring (Colour by node).
		if (entity.ring) {
			c.strokeStyle = entity.ring;
			c.lineWidth = 2.4;
			c.beginPath();
			c.arc(pt.x, pt.y, radius + 4.5, 0, Math.PI * 2);
			c.stroke();
		}

		// Signer-copy rim ticks (honest board copy indicator — solid = newest, hollow = behind).
		if (entity.copies.length > 1) {
			const tickR = radius + (entity.ring ? 8 : 5);
			const n = entity.copies.length;
			for (let i = 0; i < n; i += 1) {
				const a = -Math.PI * 0.5 + (i / n) * Math.PI * 2;
				const tx = pt.x + Math.cos(a) * tickR;
				const ty = pt.y + Math.sin(a) * tickR;
				c.beginPath();
				c.arc(tx, ty, 2.3, 0, Math.PI * 2);
				if (entity.copies[i]) {
					c.fillStyle = pal.secured;
					c.fill();
				} else {
					c.fillStyle = pal.bg;
					c.fill();
					c.strokeStyle = pal.tickEmpty;
					c.lineWidth = 1;
					c.stroke();
				}
			}
		}

		if (entity.disputing || entity.halted) {
			c.save();
			c.setLineDash([4, 3]);
			c.lineWidth = 1.6;
			c.strokeStyle = pal.debt;
			c.beginPath();
			c.arc(pt.x, pt.y, radius + 7, 0, Math.PI * 2);
			c.stroke();
			c.restore();
		}
		if (isSelected || isHovered) {
			c.lineWidth = isSelected ? 2 : 1.1;
			c.strokeStyle = pal.ink;
			c.beginPath();
			c.arc(pt.x, pt.y, radius + 3.5, 0, Math.PI * 2);
			c.stroke();
		}

		c.beginPath();
		c.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
		if (entity.role === 'hub') {
			c.fillStyle = muted ? mixHex(pal.nodeFillHub, pal.bg, 0.35) : pal.nodeFillHub;
			c.fill();
			c.lineWidth = 2;
			c.strokeStyle = hasDebt ? pal.debt : pal.nodeStroke;
			c.stroke();
		} else if (entity.role === 'crowd') {
			c.fillStyle = pal.nodeFill;
			c.fill();
			c.lineWidth = 1.4;
			c.strokeStyle = pal.nodeStroke;
			c.stroke();
			// Subtle concentric ring denoting group.
			c.beginPath();
			c.arc(pt.x, pt.y, radius * 0.56, 0, Math.PI * 2);
			c.strokeStyle = pal.muted;
			c.lineWidth = 1;
			c.stroke();
		} else if (entity.role === 'treasury') {
			c.fillStyle = pal.nodeFill;
			c.fill();
			c.lineWidth = 1.6;
			c.strokeStyle = pal.nodeStroke;
			c.stroke();
			c.strokeRect(pt.x - radius * 0.4, pt.y - radius * 0.4, radius * 0.8, radius * 0.8);
		} else {
			c.fillStyle = pal.nodeFill;
			c.fill();
			c.lineWidth = hasDebt ? 2.2 : 1.5;
			c.strokeStyle = hasDebt ? pal.debt : muted ? mixHex(pal.nodeStroke, pal.bg, 0.45) : pal.nodeStroke;
			c.stroke();
		}
	}

	/** Pick nearest entity OR nearest account (sorted by depth ascending). */
	private hitTest(clientX: number, clientY: number): string | null {
		const rect = this.canvas.getBoundingClientRect();
		const x = clientX - rect.left;
		const y = clientY - rect.top;

		let best: { id: string; depth: number } | null = null;
		for (const e of this.hitEntities) {
			const dx = x - e.x;
			const dy = y - e.y;
			if (dx * dx + dy * dy <= (e.r + 7) * (e.r + 7)) {
				if (!best || e.depth < best.depth) best = { id: e.id, depth: e.depth };
			}
		}
		if (best) return best.id;

		for (const a of this.hitAccounts) {
			const dx = a.bx - a.ax;
			const dy = a.by - a.ay;
			const lenSq = Math.max(1, dx * dx + dy * dy);
			const t = Math.max(0, Math.min(1, ((x - a.ax) * dx + (y - a.ay) * dy) / lenSq));
			const px = a.ax + t * dx;
			const py = a.ay + t * dy;
			if ((x - px) ** 2 + (y - py) ** 2 <= 196) {
				if (!best || a.depth < best.depth) best = { id: a.id, depth: a.depth };
			}
		}
		return best?.id ?? null;
	}

	private canvasViewMetrics(): { left: number; top: number; cx: number; cy: number; radius: number } {
		const rect = this.canvas.getBoundingClientRect();
		const { freeW, freeH, cx, cy } = freeRect(this.width, this.height, this.opts.free);
		return {
			left: rect.left,
			top: rect.top,
			cx,
			cy,
			radius: Math.max(60, Math.min(freeW, freeH) * 0.42),
		};
	}

	private applyLocalRotation(axis: Vec3, angle: number): void {
		const q = quatNormalize(quatMul(cameraQuat(this.cam), quatFromAxisAngle(axis, angle)));
		this.cam = { ...this.cam, q };
	}

	private blendAngVel(axis: Vec3, instSpeed: number): void {
		const wx = this.angVel.axis.x * this.angVel.speed * 0.35 + axis.x * instSpeed * 0.65;
		const wy = this.angVel.axis.y * this.angVel.speed * 0.35 + axis.y * instSpeed * 0.65;
		const wz = this.angVel.axis.z * this.angVel.speed * 0.35 + axis.z * instSpeed * 0.65;
		const mag = Math.hypot(wx, wy, wz);
		if (mag <= 1e-4) {
			this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			return;
		}
		this.angVel = {
			axis: { x: wx / mag, y: wy / mag, z: wz / mag },
			speed: Math.min(10, mag),
		};
	}

	private resetPinch(): void {
		if (this.pointers.size >= 2) {
			const [a, b] = [...this.pointers.values()];
			this.pinchDist = Math.max(10, Math.hypot(must(b, 'finger').x - must(a, 'finger').x, must(b, 'finger').y - must(a, 'finger').y));
			this.pinchAngle = Math.atan2(must(b, 'finger').y - must(a, 'finger').y, must(b, 'finger').x - must(a, 'finger').x);
		} else {
			this.pinchDist = null;
			this.pinchAngle = null;
		}
	}

	private handlePointerDown(event: PointerEvent): void {
		this.canvas.setPointerCapture(event.pointerId);
		this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		this.targetCam = null;
		this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
		if (this.pointers.size >= 2) {
			this.resetPinch();
			this.drag = null;
			return;
		}
		const panMode = event.shiftKey || event.button === 1 || event.button === 2;
		this.lastMoveAt = performance.now();
		this.drag = {
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			x: event.clientX,
			y: event.clientY,
			button: event.button,
			moved: false,
			panMode,
			rollMode: !panMode && event.altKey,
		};
	}

	private handlePointerMove(event: PointerEvent): void {
		if (
			this.drag &&
			event.pointerId === this.drag.pointerId &&
			event.pointerType === 'mouse' &&
			typeof event.buttons === 'number' &&
			event.buttons === 0
		) {
			this.pointers.delete(event.pointerId);
			this.drag = null;
			this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			this.wake();
			return;
		}
		if (this.pointers.has(event.pointerId)) {
			this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		}
		if (this.pointers.size === 2 && this.pinchDist !== null) {
			const [a, b] = [...this.pointers.values()];
			const dist = Math.max(10, Math.hypot(must(b, 'finger').x - must(a, 'finger').x, must(b, 'finger').y - must(a, 'finger').y));
			const factor = this.pinchDist / dist;
			this.pinchDist = dist;
			const angle = Math.atan2(must(b, 'finger').y - must(a, 'finger').y, must(b, 'finger').x - must(a, 'finger').x);
			if (this.pinchAngle !== null) {
				const dRoll = wrapPi(angle - this.pinchAngle);
				if (Math.abs(dRoll) > 1e-4) this.applyLocalRotation({ x: 0, y: 0, z: 1 }, dRoll);
			}
			this.pinchAngle = angle;
			const limits = zoomLimitsFor(this.bounds.radius);
			this.byHand = true;
			this.activePreset = 'fit';
			this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			this.cam = { ...this.cam, distance: Math.max(limits.min, Math.min(limits.max, this.cam.distance * factor)) };
			this.events.hand();
			this.wake();
			return;
		}
		if (this.pointers.size >= 2) return;
		if (this.drag) {
			if (event.pointerId !== this.drag.pointerId) return;
			const prevX = this.drag.x;
			const prevY = this.drag.y;
			const dx = event.clientX - prevX;
			const dy = event.clientY - prevY;
			if (!this.drag.moved && Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY) > 3) {
				this.drag.moved = true;
				this.byHand = true;
				this.activePreset = 'fit';
				this.events.hand();
			}
			this.drag.x = event.clientX;
			this.drag.y = event.clientY;
			const now = performance.now();
			const elapsedMs = now - this.lastMoveAt;
			if (elapsedMs > 80) {
				this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			}
			const moveDt = Math.max(0.004, Math.min(0.05, elapsedMs / 1000));
			this.lastMoveAt = now;
			if (this.drag.panMode) {
				this.pan = { x: this.pan.x + dx, y: this.pan.y + dy };
				this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			} else if (this.drag.rollMode || event.altKey) {
				const m = this.canvasViewMetrics();
				const x0 = prevX - m.left;
				const y0 = prevY - m.top;
				const x1 = event.clientX - m.left;
				const y1 = event.clientY - m.top;
				const r0 = Math.hypot(x0 - m.cx, y0 - m.cy);
				const r1 = Math.hypot(x1 - m.cx, y1 - m.cy);
				const angle = r0 > 12 && r1 > 12
					? wrapPi(Math.atan2(y1 - m.cy, x1 - m.cx) - Math.atan2(y0 - m.cy, x0 - m.cx))
					: dx * 0.008;
				if (Math.abs(angle) > 1e-6) {
					this.applyLocalRotation({ x: 0, y: 0, z: 1 }, angle);
					const instSpeed = Math.min(10, Math.abs(angle) / moveDt);
					this.blendAngVel({ x: 0, y: 0, z: angle >= 0 ? 1 : -1 }, instSpeed);
				}
			} else {
				const m = this.canvasViewMetrics();
				const v0 = trackballPoint(prevX - m.left, prevY - m.top, m.cx, m.cy, m.radius);
				const v1 = trackballPoint(event.clientX - m.left, event.clientY - m.top, m.cx, m.cy, m.radius);
				const delta = trackballDelta(v0, v1, 1.65);
				if (delta) {
					this.applyLocalRotation(delta.axis, delta.angle);
					const instSpeed = Math.min(10, delta.angle / moveDt);
					this.blendAngVel(delta.axis, instSpeed);
				}
			}
			this.wake();
			return;
		}
		const hit = this.hitTest(event.clientX, event.clientY);
		if (hit !== this.hoveredId) {
			this.hoveredId = hit;
			this.canvas.style.cursor = hit ? 'pointer' : 'grab';
			this.events.hover(hit);
			this.wake();
		}
	}

	private handlePointerUp(event: PointerEvent): void {
		const hadPointer = this.pointers.delete(event.pointerId);
		const isDragPointer = this.drag?.pointerId === event.pointerId;
		if (!hadPointer && !isDragPointer) return;
		this.resetPinch();
		const drag = isDragPointer ? this.drag : null;
		if (isDragPointer) this.drag = null;
		if (performance.now() - this.lastMoveAt > 80) {
			this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
		}
		if (drag && !drag.moved && drag.button === 0) {
			this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
			this.events.pick(this.hitTest(event.clientX, event.clientY));
		}
		this.wake();
	}

	private handlePointerCancel(event: PointerEvent): void {
		const hadPointer = this.pointers.delete(event.pointerId);
		const isDragPointer = this.drag?.pointerId === event.pointerId;
		if (!hadPointer && !isDragPointer) return;
		this.resetPinch();
		if (isDragPointer) this.drag = null;
		this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
		this.wake();
	}

	private handlePointerLeave(): void {
		if (this.hoveredId !== null) {
			this.hoveredId = null;
			this.canvas.style.cursor = 'grab';
			this.events.hover(null);
			this.wake();
		}
	}

	private handleWheel(event: WheelEvent): void {
		event.preventDefault();
		this.targetCam = null;
		this.byHand = true;
		this.activePreset = 'fit';
		this.angVel = { axis: { x: 0, y: 1, z: 0 }, speed: 0 };
		const limits = zoomLimitsFor(this.bounds.radius);
		const factor = Math.exp(event.deltaY * (event.ctrlKey ? 0.006 : 0.0014));
		this.cam = {
			...this.cam,
			distance: Math.max(limits.min, Math.min(limits.max, this.cam.distance * factor)),
		};
		this.events.hand();
		this.wake();
	}
}
