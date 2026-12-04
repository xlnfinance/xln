import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { entityElevation, hitTestScene, screenToPlane, stepCameraInertia } from './camera';
import { addAccount, addEntity, executePayment, executeSwap, stepAnimations, triggerDispute } from './engine';
import { renderUniverse } from './renderer';
import type { CameraState, EntityRole, JurisdictionId, Selection, ToolMode, UniverseSourceMode, UniverseState } from './types';

type DragSession = { startX: number; startY: number; lastX: number; lastY: number; moved: number; dragEntityId: string | null; pinchDist: number };

export function useRenderLoop(
	canvasRef: MutableRefObject<HTMLCanvasElement | null>,
	camRef: MutableRefObject<CameraState>,
	pointersRef: MutableRefObject<Map<number, { x: number; y: number }>>,
	simRef: MutableRefObject<UniverseState>,
	selectionRef: MutableRefObject<Selection>,
	pendingRef: MutableRefObject<string | null>,
	presentRef: MutableRefObject<boolean>,
	speedRef: MutableRefObject<number>,
	setSim: Dispatch<SetStateAction<UniverseState>>,
): void {
	useEffect(() => {
		let rafId = 0;
		let lastTs = performance.now();
		const frame = (now: number): void => {
			const dt = Math.min(0.05, (now - lastTs) / 1000);
			lastTs = now;
			const canvas = canvasRef.current;
			if (canvas) {
				const dpr = Math.min(3, window.devicePixelRatio || 1);
				const rect = canvas.getBoundingClientRect();
				const [tw, th] = [Math.max(1, Math.round(rect.width * dpr)), Math.max(1, Math.round(rect.height * dpr))];
				if (canvas.width !== tw || canvas.height !== th) { canvas.width = tw; canvas.height = th; }
				const ctx = canvas.getContext('2d');
				if (ctx) {
					stepCameraInertia(camRef.current, dt, presentRef.current && pointersRef.current.size === 0);
					const cur = simRef.current;
					const active = cur.pulses.length > 0 || cur.beams.length > 0 || cur.bridges.length > 0;
					const next = stepAnimations(cur, dt * speedRef.current);
					simRef.current = next;
					if (active && next.pulses.length === 0 && next.beams.length === 0 && next.bridges.length === 0) setSim(next);
					ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
					renderUniverse(ctx, rect.width, rect.height, next, camRef.current, {
						selection: selectionRef.current, pendingSourceId: pendingRef.current, presentationMode: presentRef.current,
					});
				}
			}
			rafId = window.requestAnimationFrame(frame);
		};
		rafId = window.requestAnimationFrame(frame);
		return () => window.cancelAnimationFrame(rafId);
	}, [camRef, canvasRef, pendingRef, pointersRef, presentRef, selectionRef, setSim, simRef, speedRef]);
}

export function useCanvasPointers(
	canvasRef: MutableRefObject<HTMLCanvasElement | null>,
	camRef: MutableRefObject<CameraState>,
	pointersRef: MutableRefObject<Map<number, { x: number; y: number }>>,
	simRef: MutableRefObject<UniverseState>,
	mode: ToolMode,
	allowDragNodes: boolean,
	setSim: Dispatch<SetStateAction<UniverseState>>,
	onTap: (sx: number, sy: number, width: number, height: number) => void,
) {
	const dragRef = useRef<DragSession | null>(null);
	const onPointerDown = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		canvas.setPointerCapture(ev.pointerId);
		const rect = canvas.getBoundingClientRect();
		const [x, y] = [ev.clientX - rect.left, ev.clientY - rect.top];
		pointersRef.current.set(ev.pointerId, { x, y });
		if (pointersRef.current.size === 2) {
			const [a, b] = [...pointersRef.current.values()];
			dragRef.current = { startX: x, startY: y, lastX: x, lastY: y, moved: 10, dragEntityId: null, pinchDist: a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 1 };
			return;
		}
		const hit = mode === 'inspect' && allowDragNodes ? hitTestScene(x, y, simRef.current, camRef.current, rect.width, rect.height) : null;
		dragRef.current = { startX: x, startY: y, lastX: x, lastY: y, moved: 0, dragEntityId: hit?.kind === 'entity' ? hit.id : null, pinchDist: 0 };
	};
	const onPointerMove = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
		const canvas = canvasRef.current;
		const drag = dragRef.current;
		if (!canvas || !drag || !pointersRef.current.has(ev.pointerId)) return;
		const rect = canvas.getBoundingClientRect();
		const [x, y] = [ev.clientX - rect.left, ev.clientY - rect.top];
		pointersRef.current.set(ev.pointerId, { x, y });
		if (pointersRef.current.size === 2) {
			const [a, b] = [...pointersRef.current.values()];
			if (a && b) {
				const dist = Math.hypot(a.x - b.x, a.y - b.y);
				camRef.current.distance = Math.max(6.2, Math.min(26, camRef.current.distance + (drag.pinchDist - dist) * 0.032));
				drag.pinchDist = dist;
			}
			return;
		}
		const [dx, dy] = [x - drag.lastX, y - drag.lastY];
		drag.lastX = x; drag.lastY = y; drag.moved += Math.hypot(dx, dy);
		if (drag.dragEntityId && drag.moved > 6) {
			const entity = simRef.current.entities.find(e => e.id === drag.dragEntityId);
			const pt = entity ? screenToPlane(x, y, entityElevation(entity.jurisdiction), camRef.current, rect.width, rect.height) : null;
			if (pt) setSim(prev => ({ ...prev, entities: prev.entities.map(e => (e.id === drag.dragEntityId ? { ...e, x: pt.x, z: pt.z } : e)) }));
			return;
		}
		camRef.current.yaw -= dx * 0.0058;
		camRef.current.pitch = Math.max(0.14, Math.min(1.32, camRef.current.pitch + dy * 0.0052));
		camRef.current.velYaw = -dx * 0.14; camRef.current.velPitch = dy * 0.12;
	};
	const onPointerUp = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
		const canvas = canvasRef.current;
		const drag = dragRef.current;
		pointersRef.current.delete(ev.pointerId);
		if (canvas && drag && drag.moved < 7 && pointersRef.current.size === 0) {
			const rect = canvas.getBoundingClientRect();
			onTap(ev.clientX - rect.left, ev.clientY - rect.top, rect.width, rect.height);
		}
		if (pointersRef.current.size === 0) dragRef.current = null;
	};
	const onWheel = (ev: React.WheelEvent<HTMLCanvasElement>): void => {
		ev.preventDefault();
		if (ev.ctrlKey) camRef.current.velZoom += ev.deltaY * 0.08;
		else camRef.current.distance = Math.max(6.2, Math.min(26, camRef.current.distance + ev.deltaY * 0.011));
	};
	return { onPointerDown, onPointerMove, onPointerUp, onWheel };
}

export function handleUniverseTap(
	sx: number,
	sy: number,
	w: number,
	h: number,
	args: {
		readonly sourceMode: UniverseSourceMode;
		readonly mode: ToolMode;
		readonly newRole: EntityRole;
		readonly newJurisdiction: JurisdictionId;
		readonly amountUsd: number;
		readonly pendingSourceId: string | null;
		readonly sim: UniverseState;
		readonly cam: CameraState;
		readonly setSim: Dispatch<SetStateAction<UniverseState>>;
		readonly setSelection: Dispatch<SetStateAction<Selection>>;
		readonly setPendingSourceId: Dispatch<SetStateAction<string | null>>;
	},
): void {
	const hit = hitTestScene(sx, sy, args.sim, args.cam, w, h);
	if (args.sourceMode !== 'sandbox' || args.mode === 'inspect') { args.setSelection(hit); return; }
	if (args.mode === 'add-entity') {
		const pt = screenToPlane(sx, sy, entityElevation(args.newJurisdiction), args.cam, w, h);
		if (pt) args.setSim(prev => addEntity(prev, { label: `${args.newRole.charAt(0).toUpperCase()}${args.newRole.slice(1)} ${prev.entities.length + 1}`, role: args.newRole, jurisdiction: args.newJurisdiction, x: pt.x, z: pt.z }));
		return;
	}
	if (args.mode === 'dispute' && hit?.kind === 'account') { args.setSim(prev => triggerDispute(prev, hit.id, 'cheat-rescue')); args.setSelection(hit); return; }
	if (args.mode === 'swap' && hit?.kind === 'account') {
		if (!args.pendingSourceId) { args.setPendingSourceId(hit.id); args.setSelection(hit); }
		else if (args.pendingSourceId !== hit.id) { const src = args.pendingSourceId; args.setSim(prev => executeSwap(prev, src, hit.id, args.amountUsd)); args.setPendingSourceId(null); args.setSelection(hit); }
		return;
	}
	if (hit?.kind !== 'entity') return;
	if (!args.pendingSourceId) { args.setPendingSourceId(hit.id); args.setSelection(hit); return; }
	if (args.pendingSourceId === hit.id) { args.setPendingSourceId(null); return; }
	const src = args.pendingSourceId;
	if (args.mode === 'add-account') args.setSim(prev => addAccount(prev, src, hit.id, { collateral: 10_000, leftCreditLimit: 2_000, rightCreditLimit: 2_000 }));
	if (args.mode === 'pay') args.setSim(prev => executePayment(prev, src, hit.id, args.amountUsd));
	args.setPendingSourceId(null);
}

export function runSandboxBurst(prev: UniverseState): UniverseState {
	let next = prev;
	const online = next.entities.filter(e => e.online);
	for (let i = 0; i < online.length; i++) {
		const src = online[i];
		const dst = online[(i + 2) % online.length];
		if (!src || !dst || src.id === dst.id) continue;
		const attempt = executePayment(next, src.id, dst.id, 600);
		if (!attempt.lastError) next = attempt;
	}
	return next;
}
