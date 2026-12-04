import type { CSSProperties } from 'react';
import { SCENARIOS } from './scenarios';
import type { EntityRole, JurisdictionId, ScenarioDef, ToolMode, UniverseState } from './types';

export type ControlsProps = {
	readonly state: UniverseState;
	readonly scenario: ScenarioDef;
	readonly playing: boolean;
	readonly speed: 0.5 | 1 | 2;
	readonly mode: ToolMode;
	readonly newRole: EntityRole;
	readonly newJurisdiction: JurisdictionId;
	readonly amountUsd: number;
	readonly pendingSourceId: string | null;
	readonly presentationMode: boolean;
	readonly onBack: () => void;
	readonly onSelectScenario: (id: string) => void;
	readonly onStep: (index: number) => void;
	readonly onTogglePlay: () => void;
	readonly onCycleSpeed: () => void;
	readonly onSetMode: (mode: ToolMode) => void;
	readonly onSetNewRole: (role: EntityRole) => void;
	readonly onSetNewJurisdiction: (j: JurisdictionId) => void;
	readonly onSetAmountUsd: (amount: number) => void;
	readonly onResetCamera: () => void;
	readonly onTogglePresentation: () => void;
};

const GLASS: CSSProperties = {
	background: 'rgba(8, 10, 14, 0.80)',
	backdropFilter: 'blur(20px)',
	WebkitBackdropFilter: 'blur(20px)',
	border: '1px solid rgba(255, 255, 255, 0.11)',
	color: '#F8FAFC',
};

const MONO: CSSProperties = {
	fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
	fontVariantNumeric: 'tabular-nums',
};

const MODES: ReadonlyArray<{ readonly id: ToolMode; readonly label: string }> = [
	{ id: 'inspect', label: 'Orbit / Inspect' },
	{ id: 'add-entity', label: '+ Entity' },
	{ id: 'add-account', label: '+ Account' },
	{ id: 'pay', label: 'Pay' },
	{ id: 'swap', label: 'Swap' },
	{ id: 'dispute', label: 'Dispute' },
];

const ROLES: readonly EntityRole[] = ['hub', 'exchange', 'merchant', 'user'];
const AMOUNTS = [1_000, 2_500, 5_000] as const;

function pillStyle(active: boolean, danger = false): CSSProperties {
	return {
		minHeight: 40,
		padding: '0 13px',
		borderRadius: 10,
		border: active ? `1px solid ${danger ? '#EF4444' : '#F5A623'}` : '1px solid rgba(255,255,255,0.10)',
		background: active ? (danger ? 'rgba(239,68,68,0.18)' : 'rgba(245,166,35,0.16)') : 'rgba(255,255,255,0.03)',
		color: active ? '#FFFFFF' : 'rgba(226,232,240,0.78)',
		fontSize: 12.5,
		fontWeight: active ? 600 : 500,
		cursor: 'pointer',
		whiteSpace: 'nowrap',
	};
}

function modeHint(mode: ToolMode, pendingSourceId: string | null, state: UniverseState): string {
	const src = pendingSourceId ? state.entities.find(e => e.id === pendingSourceId)?.label ?? pendingSourceId : null;
	switch (mode) {
		case 'inspect': return 'Drag to orbit · Pinch/wheel to zoom · Tap any Entity or Account bridge to inspect RCPAN state';
		case 'add-entity': return 'Tap anywhere on the 3D plane to deploy a new Entity anchored to the selected Jurisdiction';
		case 'add-account': return src ? `Account from ${src}: tap a second Entity to open a bilateral channel` : 'Tap first Entity to open a bilateral Account';
		case 'pay': return src ? `Pay from ${src}: tap receiver Entity to route multi-hop HTLC payment` : 'Tap sender Entity to route a real RCPAN payment';
		case 'swap': return src ? `Swap leg 1 (${src}): tap a second Account bridge for atomic Cross-J Swap` : 'Tap two Account bridges for atomic Pull + HashLadder swap';
		case 'dispute': return 'Tap any Account bridge to simulate a stale-frame cheat attack into Court.sol';
	}
}

function TopBar({ props, securedTvl }: { readonly props: ControlsProps; readonly securedTvl: number }) {
	const { state, scenario } = props;
	return (
		<header style={{ position: 'fixed', top: 14, left: 14, right: 14, zIndex: 20, display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, pointerEvents: 'none' }}>
			<div style={{ ...GLASS, pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 14, overflowX: 'auto', maxWidth: '100%' }}>
				<button type="button" onClick={props.onBack} style={{ ...pillStyle(false), minHeight: 34, padding: '0 10px', fontSize: 12 }}>← Wallet</button>
				<span style={{ ...MONO, fontSize: 11, letterSpacing: '0.12em', color: '#E2E8F0', padding: '0 6px', whiteSpace: 'nowrap' }}>XLN UNIVERSE</span>
				<div style={{ width: 1, height: 18, background: 'rgba(255,255,255,0.12)' }} />
				{SCENARIOS.map(sc => (
					<button key={sc.id} type="button" onClick={() => props.onSelectScenario(sc.id)} style={{ ...pillStyle(sc.id === scenario.id), minHeight: 34, padding: '0 10px', fontSize: 12 }}>
						<span style={{ ...MONO, opacity: 0.6, marginRight: 5 }}>{sc.index}</span>{sc.shortTitle}
					</button>
				))}
			</div>
			<div style={{ ...GLASS, pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 12, padding: '6px 12px', borderRadius: 14 }}>
				<span style={{ ...MONO, fontSize: 11.5, color: 'rgba(226,232,240,0.72)' }}>
					E:{state.entities.length} · A:{state.accounts.length} · TVL ${(securedTvl / 1000).toFixed(0)}k
				</span>
				<button type="button" onClick={props.onResetCamera} style={{ ...pillStyle(false), minHeight: 34, padding: '0 10px', fontSize: 11.5 }}>Reset View</button>
				<button type="button" onClick={props.onTogglePresentation} style={{ ...pillStyle(false), minHeight: 34, padding: '0 10px', fontSize: 11.5 }}>Present (F)</button>
			</div>
		</header>
	);
}

function PlaybackRow({ props }: { readonly props: ControlsProps }) {
	const { state, scenario, playing, speed } = props;
	return (
		<div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
			<button type="button" onClick={() => props.onStep(Math.max(0, state.stepIndex - 1))} disabled={state.stepIndex === 0} style={{ ...pillStyle(false), minHeight: 44, opacity: state.stepIndex === 0 ? 0.4 : 1 }}>
				‹ Prev
			</button>
			<button type="button" onClick={props.onTogglePlay} style={{ ...pillStyle(playing), minHeight: 44, minWidth: 84, ...MONO }}>
				{playing ? '❚❚ Pause' : '▶ Play'}
			</button>
			<button type="button" onClick={() => props.onStep(Math.min(scenario.steps.length - 1, state.stepIndex + 1))} disabled={state.stepIndex >= scenario.steps.length - 1} style={{ ...pillStyle(false), minHeight: 44, opacity: state.stepIndex >= scenario.steps.length - 1 ? 0.4 : 1 }}>
				Next ›
			</button>
			<button type="button" onClick={props.onCycleSpeed} style={{ ...pillStyle(false), minHeight: 44, ...MONO }}>{speed}×</button>
			<div style={{ flex: 1, display: 'flex', gap: 6, minWidth: 220, overflowX: 'auto' }}>
				{scenario.steps.map((st, idx) => (
					<button
						key={st.title}
						type="button"
						onClick={() => props.onStep(idx)}
						style={{
							flex: 1, minHeight: 44, padding: '4px 8px', borderRadius: 9, cursor: 'pointer', textAlign: 'left', fontSize: 11.5,
							border: idx === state.stepIndex ? '1px solid rgba(245,166,35,0.75)' : '1px solid rgba(255,255,255,0.08)',
							background: idx === state.stepIndex ? 'rgba(245,166,35,0.14)' : idx < state.stepIndex ? 'rgba(34,197,94,0.08)' : 'rgba(255,255,255,0.02)',
							color: idx === state.stepIndex ? '#FFFFFF' : 'rgba(203,213,225,0.72)',
						}}
					>
						<div style={{ ...MONO, fontSize: 10, opacity: 0.65 }}>0{idx + 1} · {st.badge}</div>
						<div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{st.title}</div>
					</button>
				))}
			</div>
		</div>
	);
}

function ToolsRow({ props }: { readonly props: ControlsProps }) {
	const { mode, state } = props;
	return (
		<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 8 }}>
			<div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
				{MODES.map(m => (
					<button key={m.id} type="button" onClick={() => props.onSetMode(m.id)} style={{ ...pillStyle(mode === m.id, m.id === 'dispute'), minHeight: 44 }}>{m.label}</button>
				))}
			</div>
			{mode === 'add-entity' ? (
				<div style={{ display: 'flex', gap: 5, alignItems: 'center', flexWrap: 'wrap' }}>
					{ROLES.map(r => (
						<button key={r} type="button" onClick={() => props.onSetNewRole(r)} style={{ ...pillStyle(props.newRole === r), minHeight: 36, padding: '0 9px', fontSize: 11.5, textTransform: 'capitalize' }}>{r}</button>
					))}
					{(['ethereum', 'tron'] as const).map(j => (
						<button key={j} type="button" onClick={() => props.onSetNewJurisdiction(j)} style={{ ...pillStyle(props.newJurisdiction === j), minHeight: 36, padding: '0 9px', fontSize: 11.5, ...MONO }}>
							{j === 'ethereum' ? 'EVM' : 'TVM'}
						</button>
					))}
				</div>
			) : mode === 'pay' || mode === 'swap' ? (
				<div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
					{AMOUNTS.map(amt => (
						<button key={amt} type="button" onClick={() => props.onSetAmountUsd(amt)} style={{ ...pillStyle(props.amountUsd === amt), minHeight: 36, padding: '0 9px', fontSize: 11.5, ...MONO }}>
							${(amt / 1000).toFixed(amt % 1000 === 0 ? 0 : 1)}k
						</button>
					))}
				</div>
			) : (
				<span style={{ fontSize: 11.5, color: 'rgba(148,163,184,0.82)' }}>{modeHint(mode, props.pendingSourceId, state)}</span>
			)}
		</div>
	);
}

export function Controls(props: ControlsProps) {
	const { state, scenario, playing, presentationMode } = props;
	if (presentationMode) {
		return (
			<div style={{ position: 'fixed', right: 20, top: 20, zIndex: 20, display: 'flex', gap: 8 }}>
				<button type="button" onClick={props.onTogglePlay} style={{ ...GLASS, height: 40, padding: '0 14px', borderRadius: 999, cursor: 'pointer', fontSize: 12, ...MONO }}>
					{playing ? 'PAUSE' : 'PLAY'}
				</button>
				<button type="button" onClick={props.onTogglePresentation} style={{ ...GLASS, height: 40, padding: '0 14px', borderRadius: 999, cursor: 'pointer', fontSize: 12, ...MONO }}>
					EXIT PRESENT (ESC)
				</button>
			</div>
		);
	}
	const securedTvl = state.accounts.reduce((sum, a) => sum + a.collateral, 0);
	const currentStep = scenario.steps[state.stepIndex];
	return (
		<>
			<TopBar props={props} securedTvl={securedTvl} />
			<footer style={{ position: 'fixed', bottom: 14, left: 14, right: 14, zIndex: 20, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, pointerEvents: 'none' }}>
				<div style={{ ...GLASS, pointerEvents: 'auto', maxWidth: 960, width: '100%', padding: '10px 14px', borderRadius: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
					<div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
						<span style={{ ...MONO, fontSize: 10.5, padding: '3px 7px', borderRadius: 6, background: state.lastError ? 'rgba(239,68,68,0.2)' : 'rgba(245,166,35,0.16)', color: state.lastError ? '#FCA5A5' : '#F5A623', border: `1px solid ${state.lastError ? 'rgba(239,68,68,0.4)' : 'rgba(245,166,35,0.35)'}`, whiteSpace: 'nowrap' }}>
							{state.lastError ? 'RCPAN REJECT' : (currentStep?.badge ?? 'XLN')}
						</span>
						<span style={{ fontSize: 13, color: state.lastError ? '#FCA5A5' : '#F1F5F9', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
							{state.lastError ?? state.caption}
						</span>
					</div>
					<span style={{ ...MONO, fontSize: 11, color: 'rgba(148,163,184,0.8)', whiteSpace: 'nowrap' }}>
						STEP {state.stepIndex + 1}/{scenario.steps.length}
					</span>
				</div>
				<div style={{ ...GLASS, pointerEvents: 'auto', maxWidth: 960, width: '100%', padding: '8px 10px', borderRadius: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
					<PlaybackRow props={props} />
					<ToolsRow props={props} />
				</div>
			</footer>
		</>
	);
}
