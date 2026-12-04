import type { RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { createCamera } from '../components/universe/camera';
import { Controls } from '../components/universe/Controls';
import { buildScenarioState, executePayment, triggerDispute } from '../components/universe/engine';
import { Inspector } from '../components/universe/Inspector';
import {
	projectEnvSnapshotToUniverse,
	projectGraphFrameToUniverse,
	projectLiveEnvToUniverse,
	REAL_SCENARIOS,
	runRealBrowserScenario,
	type RealRecording,
} from '../components/universe/runtime-bridge';
import { getScenarioById, SCENARIOS } from '../components/universe/scenarios';
import type { CameraState, EntityRole, JurisdictionId, Selection, ToolMode, UniverseSourceMode, UniverseState } from '../components/universe/types';
import { handleUniverseTap, runSandboxBurst, useCanvasPointers, useRenderLoop } from '../components/universe/useUniverseCanvas';
import { getAdapter, getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';

function useUniverseData(sourceMode: UniverseSourceMode, liveConnected: boolean, setSim: React.Dispatch<React.SetStateAction<UniverseState>>) {
	const recordingsRef = useRef<Map<string, RealRecording>>(new Map());
	const [realScenarioId, setRealScenarioId] = useState('ahb');
	const [realRecording, setRealRecording] = useState<RealRecording | null>(null);
	const [realLoading, setRealLoading] = useState(false);
	const [realError, setRealError] = useState<string | null>(null);
	const [sandboxScenarioId, setSandboxScenarioId] = useState('bilateral-rcpan');

	const loadRealScenario = useCallback(async (id: string) => {
		setRealScenarioId(id); setRealError(null);
		const cached = recordingsRef.current.get(id);
		if (cached) {
			setRealRecording(cached);
			const first = cached.frames[0];
			if (first) setSim(projectEnvSnapshotToUniverse(first, null, cached.narration, id, 0));
			return;
		}
		setRealLoading(true);
		try {
			const rec = await runRealBrowserScenario(id);
			recordingsRef.current.set(id, rec);
			setRealRecording(rec);
			const first = rec.frames[0];
			if (first) setSim(projectEnvSnapshotToUniverse(first, null, rec.narration, id, 0));
			else setRealError(`Scenario "${id}" committed 0 frames.`);
		} catch (err) {
			setRealError(err instanceof Error ? err.message : String(err));
		} finally {
			setRealLoading(false);
		}
	}, [setSim]);

	const refreshLiveFrame = useCallback(async () => {
		setRealError(null);
		const env = getEmbeddedEnv();
		if (env) { setSim(prev => projectLiveEnvToUniverse(env, prev)); return; }
		const adapter = getAdapter();
		if (!adapter || adapter.status !== 'connected') {
			setRealError('No unlocked XLN runtime connected. Unlock a wallet at / or use Real Runtime Replay.');
			return;
		}
		try {
			const gf = await adapter.read<RuntimeAdapterGraphFrame>('graph-frame', { limit: 120, accountsLimit: 240 });
			setSim(prev => projectGraphFrameToUniverse(gf, prev));
		} catch (err) {
			setRealError(err instanceof Error ? err.message : String(err));
		}
	}, [setSim]);

	useEffect(() => {
		if (sourceMode === 'runtime-replay') { void loadRealScenario(realScenarioId); return; }
		if (sourceMode === 'live-network') { void refreshLiveFrame(); return; }
		setRealError(null);
		setSim(buildScenarioState(getScenarioById(sandboxScenarioId), 0));
	}, [loadRealScenario, realScenarioId, refreshLiveFrame, sandboxScenarioId, setSim, sourceMode]);

	useEffect(() => {
		if (sourceMode !== 'live-network' || !liveConnected) return;
		const adapter = getAdapter();
		return adapter ? adapter.onChange(() => { void refreshLiveFrame(); }) : undefined;
	}, [liveConnected, refreshLiveFrame, sourceMode]);

	return { realScenarioId, realRecording, realLoading, realError, sandboxScenarioId, setSandboxScenarioId, loadRealScenario, refreshLiveFrame };
}

export function Universe({ standalone = false }: { readonly standalone?: boolean }) {
	const navigate = useNavigate();
	const adapterStatus = useApp(s => s.adapterStatus);
	const adapterHeight = useApp(s => s.height);
	const liveConnected = adapterStatus === 'connected';

	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const camRef = useRef<CameraState>(createCamera());
	const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());

	const [sourceMode, setSourceMode] = useState<UniverseSourceMode>('runtime-replay');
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

	const data = useUniverseData(sourceMode, liveConnected, setSim);

	const goToStep = useCallback((idx: number) => {
		if (sourceMode === 'runtime-replay') {
			const rec = data.realRecording;
			if (!rec || rec.frames.length === 0) return;
			const clamped = Math.max(0, Math.min(rec.frames.length - 1, idx));
			const frame = rec.frames[clamped];
			if (frame) setSim(prev => projectEnvSnapshotToUniverse(frame, prev, rec.narration, rec.key, clamped));
			return;
		}
		if (sourceMode === 'sandbox') setSim(buildScenarioState(getScenarioById(data.sandboxScenarioId), idx));
	}, [data.realRecording, data.sandboxScenarioId, sourceMode]);

	useEffect(() => {
		if (!playing || sourceMode === 'live-network') return;
		const ms = Math.round((sourceMode === 'runtime-replay' ? 850 : 3400) / speed);
		const timer = window.setInterval(() => {
			const maxIdx = sourceMode === 'runtime-replay' ? Math.max(0, (data.realRecording?.frames.length ?? 1) - 1) : getScenarioById(data.sandboxScenarioId).steps.length - 1;
			if (simRef.current.stepIndex + 1 > maxIdx) { setPlaying(false); return; }
			goToStep(simRef.current.stepIndex + 1);
		}, ms);
		return () => window.clearInterval(timer);
	}, [data.realRecording, data.sandboxScenarioId, goToStep, playing, sourceMode, speed]);

	const togglePresentation = useCallback(() => {
		setPresentationMode(prev => {
			const next = !prev;
			if (next && rootRef.current && typeof rootRef.current.requestFullscreen === 'function' && !document.fullscreenElement) void rootRef.current.requestFullscreen().catch(() => undefined);
			else if (!next && document.fullscreenElement && typeof document.exitFullscreen === 'function') void document.exitFullscreen().catch(() => undefined);
			return next;
		});
	}, []);

	useEffect(() => {
		const onKey = (ev: KeyboardEvent): void => {
			if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement) return;
			if (ev.code === 'Space') { ev.preventDefault(); setPlaying(p => !p); return; }
			if (ev.key === 'ArrowRight') { ev.preventDefault(); setPlaying(false); goToStep(simRef.current.stepIndex + 1); return; }
			if (ev.key === 'ArrowLeft') { ev.preventDefault(); setPlaying(false); goToStep(simRef.current.stepIndex - 1); return; }
			if (ev.key === 'f' || ev.key === 'F') { ev.preventDefault(); togglePresentation(); return; }
			if (ev.key === 'Escape') { if (presentRef.current) togglePresentation(); else { setPendingSourceId(null); setSelection(null); setMode('inspect'); } return; }
			const n = Number(ev.key);
			if (sourceMode === 'runtime-replay' && n >= 1 && n <= REAL_SCENARIOS.length) { const r = REAL_SCENARIOS[n - 1]; if (r) { setPlaying(false); setSelection(null); void data.loadRealScenario(r.id); } }
			if (sourceMode === 'sandbox' && n >= 1 && n <= SCENARIOS.length) { const s = SCENARIOS[n - 1]; if (s) { setPlaying(false); setSelection(null); data.setSandboxScenarioId(s.id); } }
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [data, goToStep, sourceMode, togglePresentation]);

	useRenderLoop(canvasRef, camRef, pointersRef, simRef, selectionRef, pendingRef, presentRef, speedRef, setSim);

	const onTap = useCallback((sx: number, sy: number, w: number, h: number) => {
		handleUniverseTap(sx, sy, w, h, {
			sourceMode, mode, newRole, newJurisdiction, amountUsd, pendingSourceId, sim: simRef.current, cam: camRef.current, setSim, setSelection, setPendingSourceId,
		});
	}, [amountUsd, mode, newJurisdiction, newRole, pendingSourceId, sourceMode]);
	const pointerHandlers = useCanvasPointers(canvasRef, camRef, pointersRef, simRef, mode, sourceMode === 'sandbox', setSim, onTap);

	return (
		<div ref={rootRef} data-testid="xln-universe" style={{ position: 'fixed', inset: 0, zIndex: 60, background: '#000000', overflow: 'hidden', userSelect: 'none', touchAction: 'none' }}>
			<canvas ref={canvasRef} {...pointerHandlers} onPointerCancel={pointerHandlers.onPointerUp} style={{ display: 'block', width: '100%', height: '100%', cursor: sourceMode === 'sandbox' && mode !== 'inspect' ? 'crosshair' : 'grab' }} />
			<Controls
				sourceMode={sourceMode} state={sim} sandboxScenario={getScenarioById(data.sandboxScenarioId)}
				realScenarioId={data.realScenarioId} realFrameCount={data.realRecording?.frames.length ?? 0} realNarration={data.realRecording?.narration ?? []}
				realLoading={data.realLoading} realError={data.realError} liveConnected={liveConnected} liveHeight={adapterHeight}
				playing={playing} speed={speed} mode={mode} newRole={newRole} newJurisdiction={newJurisdiction}
				amountUsd={amountUsd} pendingSourceId={pendingSourceId} presentationMode={presentationMode}
				onBack={() => navigate(standalone ? '/' : '/manage')}
				onSetSourceMode={next => { setPlaying(false); setSelection(null); setPendingSourceId(null); setMode('inspect'); setSourceMode(next); }}
				onSelectRealScenario={id => { setPlaying(false); setSelection(null); void data.loadRealScenario(id); }}
				onSelectSandboxScenario={id => { setPlaying(false); setSelection(null); setPendingSourceId(null); data.setSandboxScenarioId(id); }}
				onStep={idx => { setPlaying(false); goToStep(idx); }}
				onTogglePlay={() => setPlaying(p => !p)}
				onCycleSpeed={() => setSpeed(s => (s === 0.5 ? 1 : s === 1 ? 2 : 0.5))}
				onSetMode={next => { setMode(next); setPendingSourceId(null); }}
				onSetNewRole={setNewRole} onSetNewJurisdiction={setNewJurisdiction} onSetAmountUsd={setAmountUsd}
				onRunAgentBurst={() => setSim(runSandboxBurst)}
				onRefreshLive={() => { void data.refreshLiveFrame(); }}
				onResetCamera={() => { camRef.current = createCamera(); }}
				onTogglePresentation={togglePresentation}
			/>
			{!presentationMode ? (
				<Inspector
					state={sim} selection={selection} readOnly={sourceMode !== 'sandbox'} onClose={() => setSelection(null)}
					onQuickPay={(fromId, toId, amt) => setSim(prev => executePayment(prev, fromId, toId, amt))}
					onToggleOnline={id => setSim(prev => ({ ...prev, entities: prev.entities.map(e => (e.id === id ? { ...e, online: !e.online } : e)) }))}
					onDispute={(edgeId, kind) => setSim(prev => triggerDispute(prev, edgeId, kind))}
					onStartAction={(nextMode, entityId) => { setMode(nextMode); setPendingSourceId(entityId); }}
				/>
			) : null}
		</div>
	);
}
