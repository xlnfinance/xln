import { useEffect, useRef } from 'react';
import {
	accountBarRowsUsd,
	computeGraphCentroid,
	fitCameraDistance,
	formatUsdCompact,
	projectPoint3D,
	type Camera3D,
	type EvaluatedGraphState,
	type GraphAccount,
	type GraphAccountBarPart,
	type GraphEntity,
	type ProjectedPoint,
	type Vec3,
} from './scenarios';

export type Graph3DPolarity = 'dark' | 'light';

type Props = {
	state: EvaluatedGraphState;
	polarity: Graph3DPolarity;
	cameraPreset: { key: number; camera: Camera3D } | null;
	selectedId: string | null;
	rightInsetPx?: number;
	fitKey?: string;
	onSelectEntity: (id: string | null) => void;
	onSelectAccount: (id: string | null) => void;
};

type Palette = {
	bg: string;
	grid: string;
	gridAxis: string;
	rail: string;
	credit: string;
	creditFill: string;
	secured: string;
	securedTop: string;
	securedSide: string;
	debt: string;
	debtTop: string;
	debtSide: string;
	strap: string;
	strapEdge: string;
	nodeFill: string;
	nodeFillHub: string;
	nodeStroke: string;
	nodeCore: string;
	ink: string;
	muted: string;
	ring: string;
};

const DARK_PALETTE: Palette = {
	bg: '#0a0a0b',
	grid: 'rgba(255,255,255,0.065)',
	gridAxis: 'rgba(255,255,255,0.18)',
	rail: 'rgba(220,220,214,0.34)',
	credit: '#a8a49c',
	creditFill: 'rgba(22,22,24,0.88)',
	secured: '#2fa26f',
	securedTop: '#4ec08d',
	securedSide: '#1f7a52',
	debt: '#bf3f28',
	debtTop: '#db5c44',
	debtSide: '#8c2b19',
	strap: '#f7f7f5',
	strapEdge: '#0a0a0b',
	nodeFill: '#141416',
	nodeFillHub: '#f5f5f3',
	nodeStroke: '#f5f5f3',
	nodeCore: '#0a0a0b',
	ink: '#f5f5f3',
	muted: 'rgba(245,245,243,0.62)',
	ring: 'rgba(255,255,255,0.82)',
};

const LIGHT_PALETTE: Palette = {
	bg: '#f2f0eb',
	grid: 'rgba(17,17,17,0.065)',
	gridAxis: 'rgba(17,17,17,0.2)',
	rail: 'rgba(130,126,118,0.52)',
	credit: '#6d6a62',
	creditFill: 'rgba(255,254,251,0.94)',
	secured: '#2fa26f',
	securedTop: '#52c491',
	securedSide: '#217852',
	debt: '#bf3f28',
	debtTop: '#dc5d45',
	debtSide: '#8a2b1a',
	strap: '#141517',
	strapEdge: '#fffefb',
	nodeFill: '#fffefb',
	nodeFillHub: '#161719',
	nodeStroke: '#161719',
	nodeCore: '#fffefb',
	ink: '#161719',
	muted: 'rgba(22,23,25,0.6)',
	ring: 'rgba(22,23,25,0.78)',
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

function boxCorners(center: Vec3, ux: Vec3, uy: Vec3, uz: Vec3, hx: number, hy: number, hz: number): Vec3[] {
	const out: Vec3[] = [];
	for (const sx of [-1, 1]) {
		for (const sy of [-1, 1]) {
			for (const sz of [-1, 1]) {
				out.push(vAdd(center, vAdd(vScale(ux, sx * hx), vAdd(vScale(uy, sy * hy), vScale(uz, sz * hz)))));
			}
		}
	}
	return out;
}

const BOX_FACES: ReadonlyArray<readonly [number, number, number, number]> = [
	[0, 1, 3, 2], // -x
	[4, 6, 7, 5], // +x
	[0, 4, 5, 1], // -y
	[2, 3, 7, 6], // +y
	[0, 2, 6, 4], // -z
	[1, 5, 7, 3], // +z
];

const BOX_EDGES: ReadonlyArray<readonly [number, number]> = [
	[0, 1], [2, 3], [4, 5], [6, 7],
	[0, 2], [1, 3], [4, 6], [5, 7],
	[0, 4], [1, 5], [2, 6], [3, 7],
];

function drawPrism3D(
	ctx: CanvasRenderingContext2D,
	center: Vec3,
	ux: Vec3,
	uy: Vec3,
	uz: Vec3,
	hx: number,
	hy: number,
	hz: number,
	proj: (p: Vec3) => ProjectedPoint,
	style: {
		fillFront?: string | undefined;
		fillTop?: string | undefined;
		fillSide?: string | undefined;
		stroke: string;
		lineWidth?: number | undefined;
		wireframeOnly?: boolean | undefined;
		hatched?: boolean | undefined;
	},
): { centerDepth: number } {
	const pts = boxCorners(center, ux, uy, uz, hx, hy, hz).map(proj);
	const avgDepth = pts.reduce((s, p) => s + p.depth, 0) / pts.length;

	if (!style.wireframeOnly) {
		const faces = BOX_FACES.map((idxs, fi) => ({
			idxs,
			fi,
			depth: idxs.reduce((s, idx) => s + (pts[idx]?.depth ?? 0), 0) / 4,
		})).sort((a, b) => b.depth - a.depth);
		for (const face of faces) {
			const a = pts[face.idxs[0]];
			const b = pts[face.idxs[1]];
			const c = pts[face.idxs[2]];
			const d = pts[face.idxs[3]];
			if (!a || !b || !c || !d) continue;
			ctx.beginPath();
			ctx.moveTo(a.x, a.y);
			ctx.lineTo(b.x, b.y);
			ctx.lineTo(c.x, c.y);
			ctx.lineTo(d.x, d.y);
			ctx.closePath();
			const isTop = face.fi === 3;
			const isEnd = face.fi === 0 || face.fi === 1;
			ctx.fillStyle = isTop
				? (style.fillTop ?? style.fillFront ?? 'transparent')
				: isEnd
					? (style.fillSide ?? style.fillFront ?? 'transparent')
					: (style.fillFront ?? 'transparent');
			ctx.fill();
			if (style.hatched) {
				ctx.save();
				ctx.clip();
				const minX = Math.min(a.x, b.x, c.x, d.x);
				const maxX = Math.max(a.x, b.x, c.x, d.x);
				const minY = Math.min(a.y, b.y, c.y, d.y);
				const maxY = Math.max(a.y, b.y, c.y, d.y);
				ctx.strokeStyle = style.stroke;
				ctx.lineWidth = 1.1;
				ctx.beginPath();
				for (let x = minX - (maxY - minY); x <= maxX + (maxY - minY); x += 5) {
					ctx.moveTo(x, maxY);
					ctx.lineTo(x + (maxY - minY), minY);
				}
				ctx.stroke();
				ctx.restore();
			}
			ctx.strokeStyle = style.stroke;
			ctx.lineWidth = style.lineWidth ?? 0.9;
			ctx.stroke();
		}
	} else {
		ctx.strokeStyle = style.stroke;
		ctx.lineWidth = style.lineWidth ?? 1.1;
		ctx.beginPath();
		for (const [i, j] of BOX_EDGES) {
			const pi = pts[i];
			const pj = pts[j];
			if (!pi || !pj) continue;
			ctx.moveTo(pi.x, pi.y);
			ctx.lineTo(pj.x, pj.y);
		}
		ctx.stroke();
	}
	return { centerDepth: avgDepth };
}

function drawVerticalColumn(
	ctx: CanvasRenderingContext2D,
	base: Vec3,
	width: number,
	height: number,
	proj: (p: Vec3) => ProjectedPoint,
	fillFront: string,
	fillTop: string,
	fillSide: string,
	stroke: string,
): void {
	if (height <= 0.01) return;
	drawPrism3D(
		ctx,
		{ x: base.x, y: base.y + height * 0.5, z: base.z },
		{ x: 1, y: 0, z: 0 },
		{ x: 0, y: 1, z: 0 },
		{ x: 0, y: 0, z: 1 },
		width * 0.5,
		height * 0.5,
		width * 0.5,
		proj,
		{ fillFront, fillTop, fillSide, stroke, lineWidth: 1 },
	);
}

/**
 * Pure volumetric RCPAN 3D viewer:
 * - Zero flying payment sticks: payments visibly slide the Δ marker strap along each Account bar.
 * - Solid green = collateral & free Reserve; hatched = credit in use; hollow frame = unused credit;
 *   lifted block = on hold / HTLC; bold dark/white strap = Δ; red = dispute cage & FIFO Debt.
 */
/** Never under the table. */
const LOWEST_PITCH = 0.06;

export function MonochromeGraph3D({
	state,
	polarity,
	cameraPreset,
	selectedId,
	rightInsetPx = 0,
	fitKey = '',
	onSelectEntity,
	onSelectAccount,
}: Props) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const stateRef = useRef(state);
	const polarityRef = useRef(polarity);
	const selectedRef = useRef(selectedId);
	const rightInsetRef = useRef(rightInsetPx);
	stateRef.current = state;
	polarityRef.current = polarity;
	selectedRef.current = selectedId;
	rightInsetRef.current = rightInsetPx;

	const pivotKeyRef = useRef<string>('');
	const pivotRef = useRef<Vec3>({ x: 0, y: 0, z: 0 });
	const lastFitSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });

	const cameraRef = useRef<Camera3D>({ yaw: -0.58, pitch: 0.44, distance: 10.2 });
	const targetCameraRef = useRef<Camera3D | null>(null);
	const velocityRef = useRef({ yaw: 0, pitch: 0 });
	const draggingRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
	const hoverIdRef = useRef<string | null>(null);
	const projectedNodesRef = useRef<Array<{ entity: GraphEntity; pt: ProjectedPoint; radius: number }>>([]);
	const projectedEdgesRef = useRef<Array<{ account: GraphAccount; a: ProjectedPoint; b: ProjectedPoint }>>([]);

	const currentFitSig = `${fitKey}:${state.entities.map(e => e.id).join(',')}`;

	const applyFittedCamera = (baseCam: Pick<Camera3D, 'yaw' | 'pitch'>, immediate = false): void => {
		const canvas = canvasRef.current;
		const rect = canvas?.getBoundingClientRect();
		const width = Math.max(1, Math.round(rect?.width ?? 1024));
		const height = Math.max(1, Math.round(rect?.height ?? 600));
		const inset = Math.min(Math.max(0, rightInsetRef.current), Math.max(0, width - 160));
		const freeW = Math.max(120, width - inset);
		const graph = stateRef.current;
		const centroid = computeGraphCentroid(graph.entities);
		pivotRef.current = centroid;
		const fittedDistance = fitCameraDistance(graph.entities, baseCam, centroid, freeW, height);
		const nextCam: Camera3D = { yaw: baseCam.yaw, pitch: baseCam.pitch, distance: fittedDistance };
		if (immediate) {
			cameraRef.current = nextCam;
			targetCameraRef.current = null;
		} else {
			targetCameraRef.current = nextCam;
		}
		velocityRef.current = { yaw: 0, pitch: 0 };
	};

	useEffect(() => {
		if (!cameraPreset) return;
		applyFittedCamera(cameraPreset.camera, false);
	}, [cameraPreset]);

	useEffect(() => {
		if (pivotKeyRef.current !== currentFitSig) {
			pivotKeyRef.current = currentFitSig;
			applyFittedCamera(cameraRef.current, true);
		} else {
			applyFittedCamera(cameraRef.current, false);
		}
	}, [currentFitSig, rightInsetPx]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;

		let rafId = 0;
		let disposed = false;

		const render = (): void => {
			if (disposed) return;
			const rect = canvas.getBoundingClientRect();
			const width = Math.max(1, Math.round(rect.width));
			const height = Math.max(1, Math.round(rect.height));
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
				canvas.width = Math.round(width * dpr);
				canvas.height = Math.round(height * dpr);
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

			// Smooth camera presets and drag inertia.
			const target = targetCameraRef.current;
			if (target) {
				const cam = cameraRef.current;
				const ny = cam.yaw + (target.yaw - cam.yaw) * 0.14;
				const np = cam.pitch + (target.pitch - cam.pitch) * 0.14;
				const nd = cam.distance + (target.distance - cam.distance) * 0.14;
				cameraRef.current = { yaw: ny, pitch: np, distance: nd };
				if (Math.abs(target.yaw - ny) < 0.002 && Math.abs(target.pitch - np) < 0.002 && Math.abs(target.distance - nd) < 0.01) {
					targetCameraRef.current = null;
				}
			} else if (!draggingRef.current) {
				const vel = velocityRef.current;
				if (Math.abs(vel.yaw) > 0.0001 || Math.abs(vel.pitch) > 0.0001) {
					const cam = cameraRef.current;
					cameraRef.current = {
						yaw: cam.yaw + vel.yaw,
						pitch: Math.max(LOWEST_PITCH, Math.min(1.38, cam.pitch + vel.pitch)),
						distance: cam.distance,
					};
					vel.yaw *= 0.9;
					vel.pitch *= 0.9;
				}
			}

			const cam = cameraRef.current;
			const pal = polarityRef.current === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
			const graph = stateRef.current;
			const selected = selectedRef.current;
			const hovered = hoverIdRef.current;
			const inset = Math.min(Math.max(0, rightInsetRef.current), Math.max(0, width - 160));
			const freeW = Math.max(120, width - inset);
			const pivot = pivotRef.current;
			if (lastFitSizeRef.current.w !== width || lastFitSizeRef.current.h !== height) {
				lastFitSizeRef.current = { w: width, h: height };
				cameraRef.current = { ...cam, distance: fitCameraDistance(graph.entities, cam, pivot, freeW, height) };
			}
			const activeCam = cameraRef.current;
			const proj = (point: Vec3): ProjectedPoint => projectPoint3D(point, activeCam, freeW, height, pivot);

			ctx.fillStyle = pal.bg;
			ctx.fillRect(0, 0, width, height);

			// Floor grids.
			const hasDualPlanes = graph.entities.some(e => e.plane === 1);
			const drawPlaneGrid = (y: number, label?: string): void => {
				const extent = 6;
				const step = 1.5;
				const cx = pivot.x;
				const cz = pivot.z;
				ctx.lineWidth = 1;
				for (let v = -extent; v <= extent; v += step) {
					ctx.strokeStyle = Math.abs(v) < 0.01 ? pal.gridAxis : pal.grid;
					const p1 = proj({ x: cx + v, y, z: cz - extent });
					const p2 = proj({ x: cx + v, y, z: cz + extent });
					ctx.beginPath();
					ctx.moveTo(p1.x, p1.y);
					ctx.lineTo(p2.x, p2.y);
					ctx.stroke();

					const q1 = proj({ x: cx - extent, y, z: cz + v });
					const q2 = proj({ x: cx + extent, y, z: cz + v });
					ctx.beginPath();
					ctx.moveTo(q1.x, q1.y);
					ctx.lineTo(q2.x, q2.y);
					ctx.stroke();
				}
				if (label) {
					const corner = proj({ x: cx - extent, y, z: cz + extent });
					ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = pal.muted;
					ctx.textAlign = 'left';
					ctx.fillText(label, corner.x + 6, corner.y - 6);
				}
			};
			if (hasDualPlanes) {
				drawPlaneGrid(1.45, 'EVM JURISDICTION');
				drawPlaneGrid(-1.55, 'TRON JURISDICTION');
			} else {
				drawPlaneGrid(-0.9);
			}

			// Compute visceral shared scale for Entity Reserve/Debt columns.
			const maxEntityMoney = Math.max(
				100_000,
				...graph.entities.map(e => Math.max(e.reserveUsd, e.debtUsd)),
			);
			const reserveColumnHeight = (usd: number): number =>
				usd <= 0 ? 0 : Math.max(0.08, Math.pow(usd / maxEntityMoney, 0.72) * 1.9);

			// Build entity map.
			const entityMap = new Map<string, { entity: GraphEntity; pt: ProjectedPoint; radius: number }>();
			const projectedList = graph.entities.map(entity => {
				const pt = proj(entity.pos);
				const baseSize = entity.role === 'hub' ? 0.36 : entity.role === 'treasury' ? 0.25 : 0.2;
				const radius = Math.max(8, Math.min(34, baseSize * pt.scale));
				const entry = { entity, pt, radius };
				entityMap.set(entity.id, entry);
				return entry;
			});
			projectedNodesRef.current = projectedList;

			// Compute global USD-to-world-length scale across all Account bars so money stays comparable.
			const accountBarEntries = graph.accounts.map(account => {
				const left = entityMap.get(account.leftId);
				const right = entityMap.get(account.rightId);
				const rows = accountBarRowsUsd(account);
				const dist = left && right ? vLen(vSub(right.entity.pos, left.entity.pos)) : 1;
				const maxUsd = Math.max(0, ...rows.map(r => r.totalUsd));
				return {
					account,
					left,
					right,
					rows,
					dist,
					maxUsd,
					depth: left && right ? (left.pt.depth + right.pt.depth) * 0.5 : 10,
				};
			}).filter((e): e is typeof e & { left: NonNullable<typeof e.left>; right: NonNullable<typeof e.right> } => Boolean(e.left && e.right));

			const maxGlobalRowUsd = Math.max(100_000, ...accountBarEntries.map(e => e.maxUsd));
			const worldPerUsd = 1.65 / maxGlobalRowUsd;

			accountBarEntries.sort((x, y) => y.depth - x.depth);
			projectedEdgesRef.current = accountBarEntries.map(e => ({ account: e.account, a: e.left.pt, b: e.right.pt }));

			// Draw 3D RCPAN bars along every bilateral Account (NO flying sticks!).
			for (const entry of accountBarEntries) {
				const { account, left, right, rows, dist } = entry;
				const isSelected = selected === account.id;
				const fromPos = left.entity.pos;
				const toPos = right.entity.pos;
				const ux = vNorm(vSub(toPos, fromPos));
				const refUp: Vec3 = Math.abs(ux.y) > 0.92 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 };
				const uz = vNorm(vCross(ux, refUp));
				const uy = vNorm(vCross(uz, ux));

				// Neutral rail connecting the two Entities.
				const railStart = proj(vAdd(fromPos, vScale(ux, 0.25)));
				const railEnd = proj(vAdd(toPos, vScale(ux, -0.25)));
				ctx.save();
				ctx.strokeStyle = isSelected ? pal.ink : pal.rail;
				ctx.lineWidth = isSelected ? 2 : 1.25;
				ctx.beginPath();
				ctx.moveTo(railStart.x, railStart.y);
				ctx.lineTo(railEnd.x, railEnd.y);
				ctx.stroke();
				ctx.restore();

				const usableSpan = Math.max(0.6, dist - 0.95);
				const barSide = isSelected ? 0.145 : 0.115;
				const rowPitch = barSide * 1.6;

				// Draw each token row as stacked volumetric 3D RCPAN blocks.
				rows.forEach((row, rowIndex) => {
					const rowZOffset = (rowIndex - (rows.length - 1) * 0.5) * rowPitch;
					const rowBaseScale = Math.min(worldPerUsd, usableSpan / Math.max(1, row.totalUsd));
					const allParts = [...row.left, ...row.right];
					const totalLen = allParts.reduce((s, p) => s + Math.max(0.035, p.amountUsd * rowBaseScale), 0);
					const leftLen = row.left.reduce((s, p) => s + Math.max(0.035, p.amountUsd * rowBaseScale), 0);
					const clampFactor = totalLen > usableSpan ? usableSpan / totalLen : 1;
					const barLen = totalLen * clampFactor;
					const startDist = (dist - barLen) * 0.5;
					const markerDist = startDist + leftLen * clampFactor;

					let cursor = startDist;
					let maxLift = 0;

					const drawPart = (part: GraphAccountBarPart): void => {
						const len = Math.max(0.035, part.amountUsd * rowBaseScale) * clampFactor;
						const lift = part.held ? barSide * 0.85 : 0;
						maxLift = Math.max(maxLift, lift);
						const center = vAdd(
							fromPos,
							vAdd(
								vScale(ux, cursor + len * 0.5),
								vAdd(vScale(uz, rowZOffset), vScale(uy, lift)),
							),
						);

						// Vertical guide ticks under a lifted HTLC/hold block.
						if (part.held) {
							const gA = proj(vAdd(fromPos, vAdd(vScale(ux, cursor + len * 0.5), vScale(uz, rowZOffset))));
							const gB = proj(center);
							ctx.save();
							ctx.strokeStyle = pal.muted;
							ctx.setLineDash([2, 2]);
							ctx.lineWidth = 1;
							ctx.beginPath();
							ctx.moveTo(gA.x, gA.y);
							ctx.lineTo(gB.x, gB.y);
							ctx.stroke();
							ctx.restore();
						}

						if (part.kind === 'collateral') {
							drawPrism3D(ctx, center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, proj, {
								fillFront: pal.secured,
								fillTop: pal.securedTop,
								fillSide: pal.securedSide,
								stroke: pal.securedSide,
								lineWidth: isSelected ? 1.2 : 0.75,
							});
						} else if (part.kind === 'debt') {
							drawPrism3D(ctx, center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, proj, {
								fillFront: pal.debt,
								fillTop: pal.debtTop,
								fillSide: pal.debtSide,
								stroke: pal.debtSide,
								lineWidth: 1,
							});
						} else if (part.kind === 'owed') {
							drawPrism3D(ctx, center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, proj, {
								fillFront: pal.creditFill,
								fillTop: pal.creditFill,
								fillSide: pal.creditFill,
								stroke: pal.credit,
								lineWidth: 0.95,
								hatched: true,
							});
						} else {
							drawPrism3D(ctx, center, ux, uy, uz, len * 0.5, barSide * 0.5, barSide * 0.5, proj, {
								stroke: pal.credit,
								lineWidth: 0.95,
								wireframeOnly: !part.held,
								fillFront: part.held ? pal.creditFill : undefined,
								fillTop: part.held ? pal.creditFill : undefined,
								fillSide: part.held ? pal.creditFill : undefined,
							});
						}
						cursor += len;
					};

					for (const part of row.left) drawPart(part);
					for (const part of row.right) drawPart(part);

					// Bold Δ marker strap wrapping the bar — slides smoothly as payments shift delta!
					const strapCenter = vAdd(
						fromPos,
						vAdd(
							vScale(ux, markerDist),
							vAdd(vScale(uz, rowZOffset), vScale(uy, maxLift * 0.5)),
						),
					);
					drawPrism3D(
						ctx,
						strapCenter,
						ux,
						uy,
						uz,
						barSide * 0.16,
						barSide * 0.72 + maxLift * 0.5,
						barSide * 0.72,
						proj,
						{
							fillFront: pal.strap,
							fillTop: pal.strap,
							fillSide: pal.strap,
							stroke: pal.strapEdge,
							lineWidth: 1.1,
						},
					);
				});

				// Dispute / Debt red 3D wireframe cage around disputed Account.
				if (account.status === 'dispute' || account.status === 'debt') {
					const cageCenter = vAdd(fromPos, vScale(ux, dist * 0.5));
					drawPrism3D(
						ctx,
						cageCenter,
						ux,
						uy,
						uz,
						Math.max(0.45, usableSpan * 0.5),
						barSide * 1.1,
						barSide * (rowPitch * Math.max(1, rows.length) * 0.55 + 0.6),
						proj,
						{
							stroke: pal.debt,
							lineWidth: 1.7,
							wireframeOnly: true,
						},
					);
				}
			}

			// Draw Entities back-to-front with visceral 3D green Reserve & red FIFO Debt columns!
			projectedList.sort((x, y) => y.pt.depth - x.pt.depth);
			for (const item of projectedList) {
				const { entity, pt, radius } = item;
				const isSelected = selected === entity.id;
				const isHovered = hovered === entity.id;
				const floorY = hasDualPlanes ? (entity.plane === 1 ? -1.55 : 1.45) : -0.9;

				// Drop stem to floor pedestal.
				const floorPt = proj({ x: entity.pos.x, y: floorY, z: entity.pos.z });
				ctx.save();
				ctx.strokeStyle = pal.rail;
				ctx.lineWidth = 1;
				ctx.beginPath();
				ctx.moveTo(pt.x, pt.y + radius);
				ctx.lineTo(floorPt.x, floorPt.y);
				ctx.stroke();

				// Visceral 3D green Reserve column & red FIFO Debt column rising beside the entity base.
				const colWidth = entity.role === 'hub' ? 0.24 : 0.16;
				const resH = reserveColumnHeight(entity.reserveUsd);
				const debtH = reserveColumnHeight(entity.debtUsd);
				if (resH > 0) {
					drawVerticalColumn(
						ctx,
						{ x: entity.pos.x - (debtH > 0 ? colWidth * 0.65 : 0), y: floorY, z: entity.pos.z },
						colWidth,
						resH,
						proj,
						pal.secured,
						pal.securedTop,
						pal.securedSide,
						pal.securedSide,
					);
				}
				if (debtH > 0) {
					drawVerticalColumn(
						ctx,
						{ x: entity.pos.x + colWidth * 0.65, y: floorY, z: entity.pos.z },
						colWidth,
						debtH,
						proj,
						pal.debt,
						pal.debtTop,
						pal.debtSide,
						pal.debtSide,
					);
				}

				// Selection ring / dispute halo.
				if (entity.disputing || entity.halted) {
					ctx.setLineDash([4, 3]);
					ctx.lineWidth = 1.6;
					ctx.strokeStyle = pal.debt;
					ctx.beginPath();
					ctx.arc(pt.x, pt.y, radius + 7, 0, Math.PI * 2);
					ctx.stroke();
					ctx.setLineDash([]);
				}
				if (isSelected || isHovered) {
					ctx.lineWidth = isSelected ? 2 : 1.1;
					ctx.strokeStyle = pal.ink;
					ctx.beginPath();
					ctx.arc(pt.x, pt.y, radius + 4, 0, Math.PI * 2);
					ctx.stroke();
				}

				// Entity node disc.
				ctx.beginPath();
				ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
				if (entity.role === 'hub') {
					ctx.fillStyle = pal.nodeFillHub;
					ctx.fill();
					ctx.lineWidth = 2;
					ctx.strokeStyle = entity.debtUsd > 0 ? pal.debt : pal.nodeStroke;
					ctx.stroke();
				} else if (entity.role === 'treasury') {
					ctx.fillStyle = pal.nodeFill;
					ctx.fill();
					ctx.lineWidth = 1.6;
					ctx.strokeStyle = pal.nodeStroke;
					ctx.stroke();
					ctx.strokeRect(pt.x - radius * 0.42, pt.y - radius * 0.42, radius * 0.84, radius * 0.84);
				} else {
					ctx.fillStyle = pal.nodeFill;
					ctx.fill();
					ctx.lineWidth = entity.debtUsd > 0 ? 2.2 : 1.5;
					ctx.strokeStyle = entity.debtUsd > 0 ? pal.debt : pal.nodeStroke;
					ctx.stroke();
				}

				// Labels.
				ctx.textAlign = 'center';
				if (entity.role === 'hub') {
					ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = pal.nodeCore;
					ctx.fillText(entity.label, pt.x, pt.y + 4);
				} else {
					ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = pal.ink;
					ctx.fillText(entity.label, pt.x, pt.y - radius - 7);
				}

				if (entity.role === 'hub' || entity.debtUsd > 0 || isSelected || isHovered) {
					const metric = entity.debtUsd > 0
						? `DEBT ${formatUsdCompact(entity.debtUsd)}`
						: entity.reserveUnknown
							? '—'
							: formatUsdCompact(entity.reserveUsd);
					ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = entity.debtUsd > 0 ? pal.debt : pal.secured;
					ctx.fillText(metric, pt.x, pt.y + radius + 13);
				}
				ctx.restore();
			}

			rafId = requestAnimationFrame(render);
		};

		rafId = requestAnimationFrame(render);
		return () => {
			disposed = true;
			cancelAnimationFrame(rafId);
		};
	}, []);

	const hitTest = (clientX: number, clientY: number): { kind: 'entity' | 'account'; id: string } | null => {
		const canvas = canvasRef.current;
		if (!canvas) return null;
		const rect = canvas.getBoundingClientRect();
		const x = clientX - rect.left;
		const y = clientY - rect.top;
		const nodes = [...projectedNodesRef.current].sort((a, b) => a.pt.depth - b.pt.depth);
		for (const item of nodes) {
			const dx = x - item.pt.x;
			const dy = y - item.pt.y;
			if (dx * dx + dy * dy <= (item.radius + 8) * (item.radius + 8)) {
				return { kind: 'entity', id: item.entity.id };
			}
		}
		for (const edge of projectedEdgesRef.current) {
			const dx = edge.b.x - edge.a.x;
			const dy = edge.b.y - edge.a.y;
			const lenSq = Math.max(1, dx * dx + dy * dy);
			const t = Math.max(0, Math.min(1, ((x - edge.a.x) * dx + (y - edge.a.y) * dy) / lenSq));
			const px = edge.a.x + t * dx;
			const py = edge.a.y + t * dy;
			if ((x - px) ** 2 + (y - py) ** 2 <= 144) {
				return { kind: 'account', id: edge.account.id };
			}
		}
		return null;
	};

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const onWheel = (event: WheelEvent): void => {
			event.preventDefault();
			targetCameraRef.current = null;
			const cam = cameraRef.current;
			cameraRef.current = {
				...cam,
				distance: Math.max(4.5, Math.min(20, cam.distance + event.deltaY * 0.01)),
			};
		};
		canvas.addEventListener('wheel', onWheel, { passive: false });
		return () => canvas.removeEventListener('wheel', onWheel);
	}, []);

	return (
		<canvas
			ref={canvasRef}
			className="g3d-canvas"
			data-testid="graph3d-canvas"
			onPointerDown={event => {
				event.currentTarget.setPointerCapture(event.pointerId);
				targetCameraRef.current = null;
				draggingRef.current = { x: event.clientX, y: event.clientY, moved: false };
			}}
			onPointerMove={event => {
				const drag = draggingRef.current;
				if (drag) {
					const dx = event.clientX - drag.x;
					const dy = event.clientY - drag.y;
					if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
					drag.x = event.clientX;
					drag.y = event.clientY;
					const cam = cameraRef.current;
					const vy = -dx * 0.0075;
					const vp = dy * 0.0065;
					cameraRef.current = {
						yaw: cam.yaw + vy,
						pitch: Math.max(LOWEST_PITCH, Math.min(1.38, cam.pitch + vp)),
						distance: cam.distance,
					};
					velocityRef.current = { yaw: vy, pitch: vp };
				} else {
					const hit = hitTest(event.clientX, event.clientY);
					hoverIdRef.current = hit?.kind === 'entity' ? hit.id : null;
				}
			}}
			onPointerUp={event => {
				const drag = draggingRef.current;
				draggingRef.current = null;
				if (drag && !drag.moved) {
					const hit = hitTest(event.clientX, event.clientY);
					if (hit?.kind === 'entity') onSelectEntity(hit.id);
					else if (hit?.kind === 'account') onSelectAccount(hit.id);
					else {
						onSelectEntity(null);
						onSelectAccount(null);
					}
				}
			}}
		/>
	);
}
