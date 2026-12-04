import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useNavigate } from 'react-router-dom';
import { createCamera, entityElevation, hitTestScene, screenToPlane, stepCameraInertia } from '../components/universe/camera';
import { Controls } from '../components/universe/Controls';
import { addAccount, addEntity, buildScenarioState, executePayment, executeSwap, stepAnimations, triggerDispute } from '../components/universe/engine';
import { Inspector } from '../components/universe/Inspector';
import { renderUniverse } from '../components/universe/renderer';
import { getScenarioById, SCENARIOS } from '../components/universe/scenarios';
import type { CameraState, EntityRole, JurisdictionId, Selection, ToolMode, UniverseState } from '../components/universe/types';

type DragSession = { startX: number; startY: number; lastX: number; lastY: number; moved: number; dragEntityId: string | null; pinchDist: number };

function useRenderLoop(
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
				const tw = Math.max(1, Math.round(rect.width * dpr));
				const th = Math.max(1, Math.round(rect.height * dpr));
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

function useKeyboardControls(
	simRef: MutableRefObject<UniverseState>,
	presentRef: MutableRefObject<boolean>,
	goToStep: (idx: number) => void,
	selectScenario: (id: string) => void,
	togglePresentation: () => void,
	setPlaying: Dispatch<SetStateAction<boolean>>,
	clearInteraction: () => void,
): void {
	useEffect(() => {
		const onKey = (ev: KeyboardEvent): void => {
			if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement) return;
			if (ev.code === 'Space') { ev.preventDefault(); setPlaying(p => !p); return; }
			if (ev.key === 'ArrowRight') { ev.preventDefault(); setPlaying(false); goToStep(simRef.current.stepIndex + 1); return; }
			if (ev.key === 'ArrowLeft') { ev.preventDefault(); setPlaying(false); goToStep(simRef.current.stepIndex - 1); return; }
			if (ev.key === 'f' || ev.key === 'F') { ev.preventDefault(); togglePresentation(); return; }
			if (ev.key === 'Escape') { if (presentRef.current) togglePresentation(); else clearInteraction(); return; }
			const num = Number(ev.key);
			if (num >= 1 && num <= SCENARIOS.length) { const sc = SCENARIOS[num - 1]; if (sc) selectScenario(sc.id); }
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [clearInteraction, goToStep, presentRef, selectScenario, setPlaying, simRef, togglePresentation]);
}

type TapContext = {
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
};

function applyCanvasTap(sx: number, sy: number, width: number, height: number, ctx: TapContext): void {
	const hit = hitTestScene(sx, sy, ctx.sim, ctx.cam, width, height);
	if (ctx.mode === 'inspect') { ctx.setSelection(hit); return; }
	if (ctx.mode === 'add-entity') {
		const world = screenToPlane(sx, sy, entityElevation(ctx.newJurisdiction), ctx.cam, width, height);
		if (!world) return;
		ctx.setSim(prev => addEntity(prev, {
			label: `${ctx.newRole.charAt(0).toUpperCase()}${ctx.newRole.slice(1)} ${prev.entities.length + 1}`,
			role: ctx.newRole, jurisdiction: ctx.newJurisdiction, x: world.x, z: world.z,
		}));
		return;
	}
	if (ctx.mode === 'dispute') {
		if (hit?.kind === 'account') { ctx.setSim(prev => triggerDispute(prev, hit.id, 'cheat-rescue')); ctx.setSelection(hit); }
		return;
	}
	if (ctx.mode === 'swap') {
		if (hit?.kind !== 'account') return;
		if (!ctx.pendingSourceId) { ctx.setPendingSourceId(hit.id); ctx.setSelection(hit); }
		else if (ctx.pendingSourceId !== hit.id) { ctx.setSim(prev => executeSwap(prev, ctx.pendingSourceId ?? '', hit.id, ctx.amountUsd)); ctx.setPendingSourceId(null); ctx.setSelection(hit); }
		return;
	}
	if (hit?.kind !== 'entity') return;
	if (!ctx.pendingSourceId) { ctx.setPendingSourceId(hit.id); ctx.setSelection(hit); return; }
	if (ctx.pendingSourceId === hit.id) { ctx.setPendingSourceId(null); return; }
	const src = ctx.pendingSourceId;
	if (ctx.mode === 'add-account') ctx.setSim(prev => addAccount(prev, src, hit.id, { collateral: 10_000, leftCreditLimit: 2_000, rightCreditLimit: 2_000 }));
	if (ctx.mode === 'pay') ctx.setSim(prev => executePayment(prev, src, hit.id, ctx.amountUsd));
	ctx.setPendingSourceId(null);
}

function useCanvasPointers(
	canvasRef: MutableRefObject<HTMLCanvasElement | null>,
	camRef: MutableRefObject<CameraState>,
	pointersRef: MutableRefObject<Map<number, { x: number; y: number }>>,
	simRef: MutableRefObject<UniverseState>,
	mode: ToolMode,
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
		const hit = mode === 'inspect' ? hitTestScene(x, y, simRef.current, camRef.current, rect.width, rect.height) : null;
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
		camRef.current.velYaw = -dx * 0.14;
		camRef.current.velPitch = dy * 0.12;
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

export function Universe({ standalone = false }: { readonly standalone?: boolean }) {
	const navigate = useNavigate();
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const camRef = useRef<CameraState>(createCamera());
	const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());

	const [sim, setSim] = useState<UniverseState>(() => buildScenarioState(getScenarioById('bilateral-rcpan'), 0));
	const [playing, setPlaying] = useState(false);
	const [speed, setSpeed] = useState<0.5 | 1 | 2>(1);
	const [mode, setMode] = useState<ToolMode>('inspect');
	const [newRole, setNewRole] = useState<EntityRole>('hub');
	const [newJurisdiction, setNewJurisdiction] = useState<JurisdictionId>('ethereum');
	const [amountUsd, setAmountUsd] = useState(2_500);
	const [selection, setSelection] = useState<Selection>(null);
	const [pendingSourceId, setPendingSourceId] = useState<string | null>(null);
	const [presentationMode, setPresentationMode] = useState(false);

	const simRef = useRef(sim); simRef.current = sim;
	const selectionRef = useRef(selection); selectionRef.current = selection;
	const pendingRef = useRef(pendingSourceId); pendingRef.current = pendingSourceId;
	const presentRef = useRef(presentationMode); presentRef.current = presentationMode;
	const speedRef = useRef<number>(speed); speedRef.current = speed;

	const scenario = getScenarioById(sim.scenarioId);
	const selectScenario = useCallback((id: string) => {
		setPlaying(false); setPendingSourceId(null); setSelection(null);
		setSim(buildScenarioState(getScenarioById(id), 0));
	}, []);
	const goToStep = useCallback((idx: number) => setSim(prev => buildScenarioState(getScenarioById(prev.scenarioId), idx)), []);
	const togglePresentation = useCallback(() => {
		setPresentationMode(prev => {
			const next = !prev;
			if (next && rootRef.current && typeof rootRef.current.requestFullscreen === 'function' && !document.fullscreenElement) {
				void rootRef.current.requestFullscreen().catch(() => undefined);
			} else if (!next && document.fullscreenElement && typeof document.exitFullscreen === 'function') {
				void document.exitFullscreen().catch(() => undefined);
			}
			return next;
		});
	}, []);
	const clearInteraction = useCallback(() => { setPendingSourceId(null); setSelection(null); setMode('inspect'); }, []);

	useEffect(() => {
		if (!playing) return;
		const timer = window.setInterval(() => {
			setSim(prev => {
				const sc = getScenarioById(prev.scenarioId);
				if (prev.stepIndex + 1 >= sc.steps.length) { setPlaying(false); return prev; }
				return buildScenarioState(sc, prev.stepIndex + 1);
			});
		}, Math.round(3400 / speed));
		return () => window.clearInterval(timer);
	}, [playing, speed]);

	useRenderLoop(canvasRef, camRef, pointersRef, simRef, selectionRef, pendingRef, presentRef, speedRef, setSim);
	useKeyboardControls(simRef, presentRef, goToStep, selectScenario, togglePresentation, setPlaying, clearInteraction);

	const onTap = useCallback((sx: number, sy: number, w: number, h: number) => {
		applyCanvasTap(sx, sy, w, h, {
			mode, newRole, newJurisdiction, amountUsd, pendingSourceId, sim: simRef.current, cam: camRef.current, setSim, setSelection, setPendingSourceId,
		});
	}, [amountUsd, mode, newJurisdiction, newRole, pendingSourceId]);
	const pointerHandlers = useCanvasPointers(canvasRef, camRef, pointersRef, simRef, mode, setSim, onTap);

	return (
		<div ref={rootRef} data-testid="xln-universe" style={{ position: 'fixed', inset: 0, zIndex: 60, background: '#000000', overflow: 'hidden', userSelect: 'none', touchAction: 'none' }}>
			<canvas ref={canvasRef} {...pointerHandlers} onPointerCancel={pointerHandlers.onPointerUp} style={{ display: 'block', width: '100%', height: '100%', cursor: mode === 'inspect' ? 'grab' : 'crosshair' }} />
			<Controls
				state={sim} scenario={scenario} playing={playing} speed={speed} mode={mode} newRole={newRole} newJurisdiction={newJurisdiction}
				amountUsd={amountUsd} pendingSourceId={pendingSourceId} presentationMode={presentationMode}
				onBack={() => navigate(standalone ? '/' : '/manage')} onSelectScenario={selectScenario}
				onStep={idx => { setPlaying(false); goToStep(idx); }} onTogglePlay={() => setPlaying(p => !p)}
				onCycleSpeed={() => setSpeed(s => (s === 0.5 ? 1 : s === 1 ? 2 : 0.5))}
				onSetMode={next => { setMode(next); setPendingSourceId(null); }} onSetNewRole={setNewRole} onSetNewJurisdiction={setNewJurisdiction}
				onSetAmountUsd={setAmountUsd} onResetCamera={() => { camRef.current = createCamera(); }} onTogglePresentation={togglePresentation}
			/>
			{!presentationMode ? (
				<Inspector
					state={sim} selection={selection} onClose={() => setSelection(null)}
					onQuickPay={(fromId, toId, amt) => setSim(prev => executePayment(prev, fromId, toId, amt))}
					onToggleOnline={id => setSim(prev => ({ ...prev, entities: prev.entities.map(e => (e.id === id ? { ...e, online: !e.online } : e)) }))}
					onDispute={(edgeId, kind) => setSim(prev => triggerDispute(prev, edgeId, kind))}
					onStartAction={(nextMode, entityId) => { setMode(nextMode); setPendingSourceId(entityId); }}
				/>
			) : null}
		</div>
	);
}
