import { useEffect, useRef } from 'react';
import {
	computeGraphCentroid,
	fitCameraDistance,
	formatUsdCompact,
	projectPoint3D,
	type Camera3D,
	type EvaluatedGraphState,
	type GraphAccount,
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
	pipe: string;
	pipeActive: string;
	pipeMuted: string;
	nodeFill: string;
	nodeFillHub: string;
	nodeStroke: string;
	nodeCore: string;
	ink: string;
	muted: string;
	pulse: string;
	ring: string;
	planeEdge: string;
};

const DARK_PALETTE: Palette = {
	bg: '#080808',
	grid: 'rgba(255,255,255,0.065)',
	gridAxis: 'rgba(255,255,255,0.18)',
	pipe: 'rgba(245,245,243,0.42)',
	pipeActive: 'rgba(255,255,255,0.92)',
	pipeMuted: 'rgba(255,255,255,0.16)',
	nodeFill: '#0e0e0e',
	nodeFillHub: '#f5f5f3',
	nodeStroke: '#f5f5f3',
	nodeCore: '#080808',
	ink: '#f5f5f3',
	muted: 'rgba(245,245,243,0.58)',
	pulse: '#ffffff',
	ring: 'rgba(255,255,255,0.8)',
	planeEdge: 'rgba(255,255,255,0.16)',
};

const LIGHT_PALETTE: Palette = {
	bg: '#f7f7f5',
	grid: 'rgba(10,10,10,0.065)',
	gridAxis: 'rgba(10,10,10,0.2)',
	pipe: 'rgba(12,12,12,0.36)',
	pipeActive: 'rgba(12,12,12,0.92)',
	pipeMuted: 'rgba(12,12,12,0.15)',
	nodeFill: '#f7f7f5',
	nodeFillHub: '#111111',
	nodeStroke: '#111111',
	nodeCore: '#f7f7f5',
	ink: '#111111',
	muted: 'rgba(17,17,17,0.58)',
	pulse: '#111111',
	ring: 'rgba(17,17,17,0.78)',
	planeEdge: 'rgba(17,17,17,0.18)',
};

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

		const render = (now: number): void => {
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
						pitch: Math.max(-0.2, Math.min(1.38, cam.pitch + vel.pitch)),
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
			const timeSec = now * 0.001;
			const inset = Math.min(Math.max(0, rightInsetRef.current), Math.max(0, width - 160));
			const freeW = Math.max(120, width - inset);
			const pivot = pivotRef.current;
			if (
				lastFitSizeRef.current.w !== width ||
				lastFitSizeRef.current.h !== height
			) {
				lastFitSizeRef.current = { w: width, h: height };
				const fitted = fitCameraDistance(graph.entities, cam, pivot, freeW, height);
				cameraRef.current = { ...cam, distance: fitted };
			}
			const activeCam = cameraRef.current;

			// Pure matte background with subtle editorial radial vignette.
			ctx.fillStyle = pal.bg;
			ctx.fillRect(0, 0, width, height);

			// Perspective floor grid(s), centered on the geometric pivot's X/Z.
			const hasDualPlanes = graph.entities.some(e => e.plane === 1);
			const drawPlaneGrid = (y: number, label?: string): void => {
				const extent = 6;
				const step = 1.5;
				const cx = pivot.x;
				const cz = pivot.z;
				ctx.lineWidth = 1;
				for (let v = -extent; v <= extent; v += step) {
					const isAxis = Math.abs(v) < 0.01;
					ctx.strokeStyle = isAxis ? pal.gridAxis : pal.grid;
					const p1 = projectPoint3D({ x: cx + v, y, z: cz - extent }, activeCam, freeW, height, pivot);
					const p2 = projectPoint3D({ x: cx + v, y, z: cz + extent }, activeCam, freeW, height, pivot);
					ctx.beginPath();
					ctx.moveTo(p1.x, p1.y);
					ctx.lineTo(p2.x, p2.y);
					ctx.stroke();

					const q1 = projectPoint3D({ x: cx - extent, y, z: cz + v }, activeCam, freeW, height, pivot);
					const q2 = projectPoint3D({ x: cx + extent, y, z: cz + v }, activeCam, freeW, height, pivot);
					ctx.beginPath();
					ctx.moveTo(q1.x, q1.y);
					ctx.lineTo(q2.x, q2.y);
					ctx.stroke();
				}
				if (label) {
					const corner = projectPoint3D({ x: cx - extent, y, z: cz + extent }, activeCam, freeW, height, pivot);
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

			// Project all entities once per frame.
			const entityMap = new Map<string, { entity: GraphEntity; pt: ProjectedPoint; radius: number }>();
			const projectedList = graph.entities.map(entity => {
				const pt = projectPoint3D(entity.pos, activeCam, freeW, height, pivot);
				const baseSize = entity.role === 'hub' ? 0.42 : entity.role === 'treasury' ? 0.28 : 0.22;
				const radius = Math.max(9, Math.min(44, baseSize * pt.scale));
				const entry = { entity, pt, radius };
				entityMap.set(entity.id, entry);
				return entry;
			});
			projectedNodesRef.current = projectedList;

			// Draw Account pipes (depth-sorted by midpoint).
			const edges: Array<{ account: GraphAccount; a: ProjectedPoint; b: ProjectedPoint; depth: number }> = [];
			for (const account of graph.accounts) {
				const left = entityMap.get(account.leftId);
				const right = entityMap.get(account.rightId);
				if (!left || !right) continue;
				edges.push({ account, a: left.pt, b: right.pt, depth: (left.pt.depth + right.pt.depth) * 0.5 });
			}
			edges.sort((x, y) => y.depth - x.depth);
			projectedEdgesRef.current = edges;

			for (const edge of edges) {
				const { account, a, b } = edge;
				const isSelected = selected === account.id;
				const mx = (a.x + b.x) * 0.5;
				const my = (a.y + b.y) * 0.5 - (account.leftId === 'H1' && account.rightId === 'H2' ? 28 : 8);

				ctx.save();
				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.quadraticCurveTo(mx, my, b.x, b.y);
				if (account.status === 'dispute') {
					ctx.setLineDash([6, 5]);
					ctx.lineWidth = isSelected ? 3 : 2;
					ctx.strokeStyle = pal.pipeActive;
				} else if (account.status === 'debt') {
					ctx.setLineDash([2, 4]);
					ctx.lineWidth = isSelected ? 3.2 : 2.2;
					ctx.strokeStyle = pal.pipeActive;
				} else if (account.status === 'locked') {
					ctx.setLineDash([10, 4]);
					ctx.lineWidth = isSelected ? 2.8 : 1.7;
					ctx.strokeStyle = pal.pipe;
				} else {
					ctx.lineWidth = isSelected ? 2.8 : 1.35 + Math.min(2.2, account.collateralUsd / 450_000);
					ctx.strokeStyle = isSelected ? pal.pipeActive : pal.pipe;
				}
				ctx.stroke();

				// Subtle balance tick marker along the Account curve showing net delta ratio.
				const totalCap = Math.max(1, account.collateralUsd + account.creditLimitUsd);
				const ratio = Math.max(-1, Math.min(1, account.deltaUsd / totalCap));
				const u = 0.5 + ratio * 0.28;
				const tx = (1 - u) * (1 - u) * a.x + 2 * (1 - u) * u * mx + u * u * b.x;
				const ty = (1 - u) * (1 - u) * a.y + 2 * (1 - u) * u * my + u * u * b.y;
				ctx.setLineDash([]);
				ctx.fillStyle = isSelected ? pal.ink : pal.pipeActive;
				ctx.beginPath();
				ctx.arc(tx, ty, isSelected ? 4 : 2.4, 0, Math.PI * 2);
				ctx.fill();

				if (account.htlcUsd && account.htlcUsd > 0) {
					ctx.strokeStyle = pal.ring;
					ctx.lineWidth = 1.25;
					ctx.beginPath();
					ctx.arc(mx, my, 7 + Math.sin(timeSec * 4) * 1.5, 0, Math.PI * 2);
					ctx.stroke();
				}
				ctx.restore();
			}

			// Draw animated flow pulses.
			for (let fi = 0; fi < graph.flows.length; fi += 1) {
				const flow = graph.flows[fi];
				if (!flow) continue;
				const from = entityMap.get(flow.fromId);
				const to = entityMap.get(flow.toId);
				if (!from || !to) continue;
				const mx = (from.pt.x + to.pt.x) * 0.5;
				const my = (from.pt.y + to.pt.y) * 0.5 - 16;
				const pulseCount = flow.kind === 'debt' || flow.kind === 'dispute' ? 3 : 2;
				for (let p = 0; p < pulseCount; p += 1) {
					const u = (timeSec * (flow.kind === 'htlc' ? 0.55 : 0.42) + fi * 0.23 + p / pulseCount) % 1;
					const px = (1 - u) * (1 - u) * from.pt.x + 2 * (1 - u) * u * mx + u * u * to.pt.x;
					const py = (1 - u) * (1 - u) * from.pt.y + 2 * (1 - u) * u * my + u * u * to.pt.y;
					ctx.save();
					ctx.fillStyle = pal.pulse;
					ctx.strokeStyle = pal.bg;
					ctx.lineWidth = 1.5;
					if (flow.kind === 'debt' || flow.kind === 'dispute') {
						// Crisp rotated diamond for dispute / debt events.
						ctx.translate(px, py);
						ctx.rotate(Math.PI / 4);
						ctx.fillRect(-3.8, -3.8, 7.6, 7.6);
						ctx.strokeRect(-3.8, -3.8, 7.6, 7.6);
					} else if (flow.kind === 'control') {
						ctx.fillRect(px - 4, py - 4, 8, 8);
						ctx.strokeRect(px - 4, py - 4, 8, 8);
					} else {
						ctx.beginPath();
						ctx.arc(px, py, 3.6, 0, Math.PI * 2);
						ctx.fill();
						ctx.stroke();
					}
					ctx.restore();
				}
			}

			// Draw entities back-to-front (painter's algorithm).
			projectedList.sort((x, y) => y.pt.depth - x.pt.depth);
			for (const item of projectedList) {
				const { entity, pt, radius } = item;
				const isSelected = selected === entity.id;
				const isHovered = hovered === entity.id;

				// Drop line to floor plane for unmistakable 3D spatial grounding.
				const floorY = hasDualPlanes ? (entity.plane === 1 ? -1.55 : 1.45) : -0.9;
				const floorPt = projectPoint3D({ x: entity.pos.x, y: floorY, z: entity.pos.z }, activeCam, freeW, height, pivot);
				ctx.save();
				ctx.strokeStyle = pal.pipeMuted;
				ctx.lineWidth = 1;
				ctx.beginPath();
				ctx.moveTo(pt.x, pt.y + radius);
				ctx.lineTo(floorPt.x, floorPt.y);
				ctx.stroke();
				ctx.fillStyle = pal.gridAxis;
				ctx.beginPath();
				ctx.ellipse(floorPt.x, floorPt.y, 3.2, 1.4, 0, 0, Math.PI * 2);
				ctx.fill();

				// Animated fracture / grace halo.
				if (entity.disputing || entity.halted) {
					const pulseR = radius + 8 + (Math.sin(timeSec * 4.5) * 3 + 3);
					ctx.setLineDash([4, 4]);
					ctx.lineWidth = 1.5;
					ctx.strokeStyle = pal.ring;
					ctx.beginPath();
					ctx.arc(pt.x, pt.y, pulseR, 0, Math.PI * 2);
					ctx.stroke();
					ctx.setLineDash([]);
				}
				if (entity.retiredGraceDays && entity.retiredGraceDays > 0) {
					ctx.lineWidth = 1;
					ctx.setLineDash([2, 3]);
					ctx.strokeStyle = pal.muted;
					ctx.beginPath();
					ctx.arc(pt.x, pt.y, radius + 12, timeSec * 0.4, timeSec * 0.4 + Math.PI * 1.45);
					ctx.stroke();
					ctx.setLineDash([]);
				}

				// Selection ring.
				if (isSelected || isHovered) {
					ctx.lineWidth = isSelected ? 2 : 1;
					ctx.strokeStyle = pal.ink;
					ctx.beginPath();
					ctx.arc(pt.x, pt.y, radius + 5, 0, Math.PI * 2);
					ctx.stroke();
				}

				// Core node silhouette (pure monochrome Swiss geometry).
				ctx.beginPath();
				ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
				if (entity.role === 'hub') {
					ctx.fillStyle = pal.nodeFillHub;
					ctx.fill();
					ctx.lineWidth = 2;
					ctx.strokeStyle = pal.nodeStroke;
					ctx.stroke();
					// Subtle latitude ring inside Hub sphere.
					ctx.strokeStyle = pal.nodeCore;
					ctx.globalAlpha = 0.25;
					ctx.lineWidth = 1;
					ctx.beginPath();
					ctx.ellipse(pt.x, pt.y, radius * 0.88, radius * 0.28, 0, 0, Math.PI * 2);
					ctx.stroke();
					ctx.globalAlpha = 1;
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
					ctx.lineWidth = entity.debtUsd > 0 ? 2.4 : 1.5;
					ctx.strokeStyle = pal.nodeStroke;
					ctx.stroke();
					if (entity.reserveUsd > 0) {
						const dot = Math.max(2, Math.min(radius * 0.34, 4.5));
						ctx.fillStyle = pal.nodeStroke;
						ctx.beginPath();
						ctx.arc(pt.x, pt.y, dot, 0, Math.PI * 2);
						ctx.fill();
					}
				}

				// Labels.
				ctx.textAlign = 'center';
				if (entity.role === 'hub') {
					ctx.font = '700 12px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = pal.nodeCore;
					ctx.fillText(entity.label, pt.x, pt.y + 4);
				} else {
					ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = pal.ink;
					ctx.fillText(entity.label, pt.x, pt.y - radius - 8);
				}

				if (entity.role === 'hub' || entity.debtUsd > 0 || isSelected || isHovered) {
					const metric = entity.debtUsd > 0
						? `DEBT ${formatUsdCompact(entity.debtUsd)}`
						: entity.reserveUnknown
							? '—'
							: formatUsdCompact(entity.reserveUsd);
					ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
					ctx.fillStyle = entity.debtUsd > 0 ? pal.ink : pal.muted;
					ctx.fillText(metric, pt.x, pt.y + radius + 14);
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
		// Check nodes front-to-back.
		const nodes = [...projectedNodesRef.current].sort((a, b) => a.pt.depth - b.pt.depth);
		for (const item of nodes) {
			const dx = x - item.pt.x;
			const dy = y - item.pt.y;
			if (dx * dx + dy * dy <= (item.radius + 8) * (item.radius + 8)) {
				return { kind: 'entity', id: item.entity.id };
			}
		}
		// Check Account midpoints.
		for (const edge of projectedEdgesRef.current) {
			const dx = edge.b.x - edge.a.x;
			const dy = edge.b.y - edge.a.y;
			const lenSq = Math.max(1, dx * dx + dy * dy);
			const t = Math.max(0, Math.min(1, ((x - edge.a.x) * dx + (y - edge.a.y) * dy) / lenSq));
			const px = edge.a.x + t * dx;
			const py = edge.a.y + t * dy;
			if ((x - px) ** 2 + (y - py) ** 2 <= 100) {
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
						pitch: Math.max(-0.2, Math.min(1.38, cam.pitch + vp)),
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
