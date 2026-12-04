import type { CSSProperties } from 'react';
import type { ScenarioNarrationBeat } from '@xln/core/scenarios/harness/narration';
import { REAL_SCENARIOS } from './runtime-bridge';
import { SCENARIOS } from './scenarios';
import type { EntityRole, JurisdictionId, ScenarioDef, ToolMode, UniverseSourceMode, UniverseState } from './types';

export type ControlsProps = {
	readonly sourceMode: UniverseSourceMode;
	readonly state: UniverseState;
	readonly sandboxScenario: ScenarioDef;
	readonly realScenarioId: string;
	readonly realFrameCount: number;
	readonly realNarration: readonly ScenarioNarrationBeat[];
	readonly realLoading: boolean;
	readonly realError: string | null;
	readonly liveConnected: boolean;
	readonly liveHeight: number;
	readonly playing: boolean;
	readonly speed: 0.5 | 1 | 2;
	readonly mode: ToolMode;
	readonly newRole: EntityRole;
	readonly newJurisdiction: JurisdictionId;
	readonly amountUsd: number;
	readonly pendingSourceId: string | null;
	readonly presentationMode: boolean;
	readonly onBack: () => void;
	readonly onSetSourceMode: (source: UniverseSourceMode) => void;
	readonly onSelectRealScenario: (id: string) => void;
	readonly onSelectSandboxScenario: (id: string) => void;
	readonly onStep: (index: number) => void;
	readonly onTogglePlay: () => void;
	readonly onCycleSpeed: () => void;
	readonly onSetMode: (mode: ToolMode) => void;
	readonly onSetNewRole: (role: EntityRole) => void;
	readonly onSetNewJurisdiction: (j: JurisdictionId) => void;
	readonly onSetAmountUsd: (amount: number) => void;
	readonly onRunAgentBurst: () => void;
	readonly onRefreshLive: () => void;
	readonly onResetCamera: () => void;
	readonly onTogglePresentation: () => void;
};

const GLASS: CSSProperties = {
	background: 'rgba(8, 10, 14, 0.82)', backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)',
	border: '1px solid rgba(255, 255, 255, 0.11)', color: '#F8FAFC',
};
const MONO: CSSProperties = { fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace', fontVariantNumeric: 'tabular-nums' };

const MODES: ReadonlyArray<{ readonly id: ToolMode; readonly label: string }> = [
	{ id: 'inspect', label: 'Orbit / Inspect' }, { id: 'add-entity', label: '+ Entity' },
	{ id: 'add-account', label: '+ Account' }, { id: 'pay', label: 'Pay' },
	{ id: 'swap', label: 'Swap' }, { id: 'dispute', label: 'Dispute' },
];
const ROLES: readonly EntityRole[] = ['hub', 'exchange', 'merchant', 'user'];
const AMOUNTS = [1_000, 2_500, 5_000] as const;

function pillStyle(active: boolean, tone: 'gold' | 'emerald' | 'crimson' = 'gold'): CSSProperties {
	const border = tone === 'crimson' ? '#EF4444' : tone === 'emerald' ? '#22C55E' : '#F5A623';
	const bg = tone === 'crimson' ? 'rgba(239,68,68,0.18)' : tone === 'emerald' ? 'rgba(34,197,94,0.16)' : 'rgba(245,166,35,0.16)';
	return {
		minHeight: 38, padding: '0 12px', borderRadius: 10, cursor: 'pointer', whiteSpace: 'nowrap',
		border: active ? `1px solid ${border}` : '1px solid rgba(255,255,255,0.10)',
		background: active ? bg : 'rgba(255,255,255,0.03)',
		color: active ? '#FFFFFF' : 'rgba(226,232,240,0.78)', fontSize: 12, fontWeight: active ? 600 : 500,
	};
}

function TopBar({ props, securedTvl }: { readonly props: ControlsProps; readonly securedTvl: number }) {
	const { sourceMode, state, sandboxScenario, realScenarioId, liveConnected, liveHeight } = props;
	return (
		<header style={{ position: 'fixed', top: 12, left: 12, right: 12, zIndex: 20, display: 'flex', flexDirection: 'column', gap: 8, pointerEvents: 'none' }}>
			<div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
				<div style={{ ...GLASS, pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px', borderRadius: 13 }}>
					<button type="button" onClick={props.onBack} style={{ ...pillStyle(false), minHeight: 34, padding: '0 10px' }}>← Wallet</button>
					<span style={{ ...MONO, fontSize: 11, letterSpacing: '0.12em', color: '#E2E8F0', padding: '0 6px' }}>XLN UNIVERSE</span>
					<div style={{ width: 1, height: 18, background: 'rgba(255,255,255,0.12)' }} />
					<button type="button" onClick={() => props.onSetSourceMode('runtime-replay')} style={{ ...pillStyle(sourceMode === 'runtime-replay', 'emerald'), minHeight: 34 }}>
						Real Runtime Replay
					</button>
					<button type="button" onClick={() => props.onSetSourceMode('live-network')} style={{ ...pillStyle(sourceMode === 'live-network', 'emerald'), minHeight: 34 }}>
						{liveConnected ? `● Live (#${liveHeight})` : 'Live Network'}
					</button>
					<button type="button" onClick={() => props.onSetSourceMode('sandbox')} style={{ ...pillStyle(sourceMode === 'sandbox', 'gold'), minHeight: 34 }}>
						Touch Sandbox
					</button>
				</div>
				<div style={{ ...GLASS, pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 10, padding: '5px 10px', borderRadius: 13 }}>
					<span style={{ ...MONO, fontSize: 11, color: 'rgba(226,232,240,0.75)' }}>
						E:{state.entities.length} · A:{state.accounts.length} · TVL ${(securedTvl / 1000).toFixed(1)}k
					</span>
					<button type="button" onClick={props.onResetCamera} style={{ ...pillStyle(false), minHeight: 34, padding: '0 9px' }}>Reset</button>
					<button type="button" onClick={props.onTogglePresentation} style={{ ...pillStyle(false), minHeight: 34, padding: '0 9px' }}>Present (F)</button>
				</div>
			</div>

			{sourceMode !== 'live-network' ? (
				<div style={{ ...GLASS, pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px', borderRadius: 12, overflowX: 'auto', width: 'fit-content', maxWidth: '100%' }}>
					{sourceMode === 'runtime-replay'
						? REAL_SCENARIOS.map(sc => (
							<button key={sc.id} type="button" onClick={() => props.onSelectRealScenario(sc.id)} style={{ ...pillStyle(sc.id === realScenarioId, 'emerald'), minHeight: 32, padding: '0 10px' }}>
								<span style={{ ...MONO, opacity: 0.6, marginRight: 4 }}>{sc.index}</span>{sc.shortTitle}
							</button>
						))
						: SCENARIOS.map(sc => (
							<button key={sc.id} type="button" onClick={() => props.onSelectSandboxScenario(sc.id)} style={{ ...pillStyle(sc.id === sandboxScenario.id, 'gold'), minHeight: 32, padding: '0 10px' }}>
								<span style={{ ...MONO, opacity: 0.6, marginRight: 4 }}>{sc.index}</span>{sc.shortTitle}
							</button>
						))}
				</div>
			) : null}
		</header>
	);
}

function PlaybackDeck({ props }: { readonly props: ControlsProps }) {
	const { sourceMode, state, sandboxScenario, realFrameCount, realNarration, playing, speed } = props;
	const maxIndex = sourceMode === 'runtime-replay' ? Math.max(0, realFrameCount - 1) : sandboxScenario.steps.length - 1;
	if (sourceMode === 'live-network') {
		return (
			<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
				<span style={{ fontSize: 12, color: props.liveConnected ? '#86EFAC' : 'rgba(226,232,240,0.72)' }}>
					{props.liveConnected
						? `Streaming live committed R→E→A frames (height #${props.liveHeight}). Tap any Entity or Account to inspect.`
						: 'No unlocked wallet runtime detected. Unlock a wallet at / or switch to Real Runtime Replay.'}
				</span>
				<button type="button" onClick={props.onRefreshLive} style={{ ...pillStyle(props.liveConnected, 'emerald'), minHeight: 40 }}>
					{props.liveConnected ? 'Refresh Live Frame' : 'Check Live Connection'}
				</button>
			</div>
		);
	}
	return (
		<div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
			<button type="button" onClick={() => props.onStep(Math.max(0, state.stepIndex - 1))} disabled={state.stepIndex <= 0} style={{ ...pillStyle(false), minHeight: 44, opacity: state.stepIndex <= 0 ? 0.4 : 1 }}>‹ Prev</button>
			<button type="button" onClick={props.onTogglePlay} style={{ ...pillStyle(playing, sourceMode === 'runtime-replay' ? 'emerald' : 'gold'), minHeight: 44, minWidth: 84, ...MONO }}>
				{playing ? '❚❚ Pause' : '▶ Play'}
			</button>
			<button type="button" onClick={() => props.onStep(Math.min(maxIndex, state.stepIndex + 1))} disabled={state.stepIndex >= maxIndex} style={{ ...pillStyle(false), minHeight: 44, opacity: state.stepIndex >= maxIndex ? 0.4 : 1 }}>Next ›</button>
			<button type="button" onClick={props.onCycleSpeed} style={{ ...pillStyle(false), minHeight: 44, ...MONO }}>{speed}×</button>

			{sourceMode === 'runtime-replay' ? (
				<div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 240 }}>
					<input
						type="range"
						aria-label="Runtime frame scrubber"
						min={0}
						max={maxIndex}
						value={Math.min(state.stepIndex, maxIndex)}
						onChange={ev => props.onStep(Number(ev.target.value))}
						style={{ width: '100%', accentColor: '#22C55E', cursor: 'pointer' }}
					/>
					{realNarration.length > 0 ? (
						<div style={{ display: 'flex', gap: 4, overflowX: 'auto' }}>
							{realNarration.slice(0, 6).map(beat => (
								<button key={`${beat.height}-${beat.title}`} type="button" onClick={() => props.onStep(Math.max(0, Math.min(maxIndex, beat.height - 1)))} style={{ ...pillStyle(false), minHeight: 26, padding: '0 8px', fontSize: 10.5 }}>
									#{beat.height} {beat.title}
								</button>
							))}
						</div>
					) : null}
				</div>
			) : (
				<div style={{ flex: 1, display: 'flex', gap: 6, minWidth: 220, overflowX: 'auto' }}>
					{sandboxScenario.steps.map((st, idx) => (
						<button key={st.title} type="button" onClick={() => props.onStep(idx)} style={{
							flex: 1, minHeight: 44, padding: '4px 8px', borderRadius: 9, cursor: 'pointer', textAlign: 'left', fontSize: 11,
							border: idx === state.stepIndex ? '1px solid rgba(245,166,35,0.75)' : '1px solid rgba(255,255,255,0.08)',
							background: idx === state.stepIndex ? 'rgba(245,166,35,0.14)' : 'rgba(255,255,255,0.02)',
							color: idx === state.stepIndex ? '#FFFFFF' : 'rgba(203,213,225,0.72)',
						}}>
							<div style={{ ...MONO, fontSize: 9.5, opacity: 0.65 }}>0{idx + 1} · {st.badge}</div>
							<div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{st.title}</div>
						</button>
					))}
				</div>
			)}
		</div>
	);
}

function SandboxTools({ props }: { readonly props: ControlsProps }) {
	const { mode } = props;
	return (
		<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 8 }}>
			<div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
				{MODES.map(m => (
					<button key={m.id} type="button" onClick={() => props.onSetMode(m.id)} style={{ ...pillStyle(mode === m.id, m.id === 'dispute' ? 'crimson' : 'gold'), minHeight: 44 }}>
						{m.label}
					</button>
				))}
				<button type="button" onClick={props.onRunAgentBurst} style={{ ...pillStyle(false, 'emerald'), minHeight: 44, borderColor: 'rgba(34,197,94,0.38)', color: '#86EFAC' }}>
					⚡ AI Economy Burst
				</button>
			</div>
			{mode === 'add-entity' ? (
				<div style={{ display: 'flex', gap: 5, alignItems: 'center', flexWrap: 'wrap' }}>
					{ROLES.map(r => <button key={r} type="button" onClick={() => props.onSetNewRole(r)} style={{ ...pillStyle(props.newRole === r), minHeight: 36, padding: '0 9px', textTransform: 'capitalize' }}>{r}</button>)}
					{(['ethereum', 'tron'] as const).map(j => <button key={j} type="button" onClick={() => props.onSetNewJurisdiction(j)} style={{ ...pillStyle(props.newJurisdiction === j), minHeight: 36, padding: '0 9px', ...MONO }}>{j === 'ethereum' ? 'EVM' : 'TVM'}</button>)}
				</div>
			) : mode === 'pay' || mode === 'swap' ? (
				<div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
					{AMOUNTS.map(amt => <button key={amt} type="button" onClick={() => props.onSetAmountUsd(amt)} style={{ ...pillStyle(props.amountUsd === amt), minHeight: 36, padding: '0 9px', ...MONO }}>${(amt / 1000).toFixed(amt % 1000 === 0 ? 0 : 1)}k</button>)}
				</div>
			) : null}
		</div>
	);
}

export function Controls(props: ControlsProps) {
	const { sourceMode, state, sandboxScenario, realFrameCount, realLoading, realError, playing, presentationMode } = props;
	if (presentationMode) {
		return (
			<div style={{ position: 'fixed', right: 20, top: 20, zIndex: 20, display: 'flex', gap: 8 }}>
				<button type="button" onClick={props.onTogglePlay} style={{ ...GLASS, height: 40, padding: '0 14px', borderRadius: 999, cursor: 'pointer', fontSize: 12, ...MONO }}>{playing ? 'PAUSE' : 'PLAY'}</button>
				<button type="button" onClick={props.onTogglePresentation} style={{ ...GLASS, height: 40, padding: '0 14px', borderRadius: 999, cursor: 'pointer', fontSize: 12, ...MONO }}>EXIT PRESENT (ESC)</button>
			</div>
		);
	}
	const securedTvl = state.accounts.reduce((sum, a) => sum + a.collateral, 0);
	const badge = realError || state.lastError ? 'ALERT' : realLoading ? 'RECORDING…' : sourceMode === 'runtime-replay' ? 'REAL RUNTIME' : sourceMode === 'live-network' ? 'LIVE NETWORK' : 'SANDBOX';
	const badgeColor = realError || state.lastError ? '#FCA5A5' : sourceMode === 'sandbox' ? '#F5A623' : '#4ADE80';
	const caption = realError ?? state.lastError ?? (realLoading ? 'Executing real XLN TypeScript Runtime scenario via /runtime.js…' : state.caption);
	const counter = sourceMode === 'runtime-replay' ? `FRAME ${state.stepIndex + 1}/${Math.max(1, realFrameCount)}` : sourceMode === 'live-network' ? `R-HEIGHT #${props.liveHeight}` : `STEP ${state.stepIndex + 1}/${sandboxScenario.steps.length}`;

	return (
		<>
			<TopBar props={props} securedTvl={securedTvl} />
			<footer style={{ position: 'fixed', bottom: 12, left: 12, right: 12, zIndex: 20, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, pointerEvents: 'none' }}>
				<div style={{ ...GLASS, pointerEvents: 'auto', maxWidth: 980, width: '100%', padding: '9px 14px', borderRadius: 13, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
					<div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
						<span style={{ ...MONO, fontSize: 10, padding: '3px 7px', borderRadius: 6, background: 'rgba(255,255,255,0.06)', color: badgeColor, border: `1px solid ${badgeColor}55`, whiteSpace: 'nowrap' }}>{badge}</span>
						<span style={{ fontSize: 12.5, color: realError || state.lastError ? '#FCA5A5' : '#F1F5F9', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{caption}</span>
					</div>
					<span style={{ ...MONO, fontSize: 11, color: 'rgba(148,163,184,0.8)', whiteSpace: 'nowrap' }}>{counter}</span>
				</div>
				<div style={{ ...GLASS, pointerEvents: 'auto', maxWidth: 980, width: '100%', padding: '8px 10px', borderRadius: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
					<PlaybackDeck props={props} />
					{sourceMode === 'sandbox' ? <SandboxTools props={props} /> : null}
				</div>
			</footer>
		</>
	);
}
