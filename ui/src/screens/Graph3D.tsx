import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
	GRAPH_SCENARIOS,
	evaluateScenario,
	formatUsdCompact,
	getGraphScenario,
	type Camera3D,
	type EvaluatedGraphState,
	type GraphAccount,
	type GraphAccountTokenRow,
	type GraphEntity,
	type GraphScenarioId,
} from '../components/graph3d/scenarios';
import { getTokenMeta } from '../runtime/token-meta';
import { MonochromeGraph3D, type Graph3DPolarity } from '../components/graph3d/MonochromeGraph3D';
import { usdOf } from '../runtime/financial/prices';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import '../styles/graph3d.css';

const CAMERA_PRESETS: ReadonlyArray<{ id: string; label: string; camera: Camera3D }> = [
	{ id: 'iso', label: 'ISO', camera: { yaw: -0.58, pitch: 0.44, distance: 10.2 } },
	{ id: 'top', label: 'TOP', camera: { yaw: 0, pitch: 1.32, distance: 11.4 } },
	{ id: 'side', label: 'SIDE', camera: { yaw: 0, pitch: 0.06, distance: 9.8 } },
];

export function Graph3D() {
	const navigate = useNavigate();
	const [query] = useSearchParams();
	const walletTheme = useApp(s => s.theme);
	const activeEntityId = useApp(s => s.activeEntityId);
	const wallet = useWallet(activeEntityId);

	const [scenarioId, setScenarioId] = useState<GraphScenarioId>(GRAPH_SCENARIOS.find(({ id }) => id === query.get('scenario'))?.id ?? 'bank-run');
	const [liveMode, setLiveMode] = useState(false);
	const [polarity, setPolarity] = useState<Graph3DPolarity>(walletTheme === 'light' ? 'light' : 'dark');
	const [progress, setProgress] = useState(0);
	const [playing, setPlaying] = useState(true);
	const [speed, setSpeed] = useState<0.5 | 1 | 2>(1);
	const [selectedEntityId, setSelectedEntityId] = useState<string | null>('H1');
	const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
	const [cameraPreset, setCameraPreset] = useState<{ key: number; camera: Camera3D } | null>(null);
	const [drawerOpen, setDrawerOpen] = useState(true);
	const [desktopDrawer, setDesktopDrawer] = useState(() =>
		typeof window === 'undefined' ? true : window.matchMedia('(min-width: 861px)').matches,
	);

	useEffect(() => {
		if (typeof window === 'undefined') return;
		const mq = window.matchMedia('(min-width: 861px)');
		const onChange = (event: MediaQueryListEvent): void => setDesktopDrawer(event.matches);
		mq.addEventListener('change', onChange);
		return () => mq.removeEventListener('change', onChange);
	}, []);

	const scenario = useMemo(() => getGraphScenario(scenarioId), [scenarioId]);

	const liveState = useMemo((): EvaluatedGraphState | null => {
		if (!liveMode || !wallet.entityId) return null;
		const count = Math.max(1, wallet.accounts.length);
		const accountUsd = wallet.accounts.map(acc => {
			let collateralUsd = 0;
			let creditLimitUsd = 0;
			let deltaUsd = 0;
			const tokenRows: GraphAccountTokenRow[] = [];
			for (const token of acc.tokens) {
				const d = token.derived;
				// `leftId` in the 3D scene is always 'SELF', so map own side -> left and peer side -> right.
				const selfCol = usdOf(token.tokenId, d.outCollateral) ?? 0;
				const peerCol = usdOf(token.tokenId, d.inCollateral) ?? 0;
				const peerOwesSelf = usdOf(token.tokenId, d.outPeerCredit) ?? 0;
				const selfOwesPeer = usdOf(token.tokenId, d.inOwnCredit) ?? 0;
				const selfCredit = usdOf(token.tokenId, d.outOwnCredit) ?? 0;
				const peerCredit = usdOf(token.tokenId, d.inPeerCredit) ?? 0;
				const selfHold = usdOf(token.tokenId, d.outTotalHold) ?? 0;
				const peerHold = usdOf(token.tokenId, d.inTotalHold) ?? 0;
				collateralUsd += selfCol + peerCol;
				creditLimitUsd += selfCredit + peerCredit;
				// GraphAccount.deltaUsd convention: positive favors rightId (peer), negative favors leftId (SELF).
				deltaUsd -= usdOf(token.tokenId, token.signed) ?? 0;
				tokenRows.push({
					symbol: getTokenMeta(token.tokenId).symbol,
					leftCreditUnusedUsd: selfCredit,
					leftCollateralUsd: selfCol,
					rightOwesLeftUsd: peerOwesSelf,
					leftOwesRightUsd: selfOwesPeer,
					rightCollateralUsd: peerCol,
					rightCreditUnusedUsd: peerCredit,
					leftHoldUsd: selfHold,
					rightHoldUsd: peerHold,
				});
			}
			return { acc, collateralUsd, creditLimitUsd, deltaUsd, tokenRows };
		});
		const entities: GraphEntity[] = [
			{
				id: 'SELF',
				label: wallet.name || 'You',
				sublabel: wallet.jurisdiction || 'Active Entity',
				role: 'hub',
				plane: 0,
				pos: { x: 0, y: 0.25, z: 0 },
				reserveUsd: Math.round(wallet.usd.reserve + wallet.usd.onchain),
				debtUsd: 0,
			},
			...accountUsd.map(({ acc }, i): GraphEntity => {
				const angle = (i / count) * Math.PI * 2;
				return {
					id: acc.counterpartyId,
					label: acc.label || acc.counterpartyId.slice(-6),
					sublabel: acc.isHub ? 'Hub' : acc.disputed ? 'Disputed' : 'Peer',
					role: acc.isHub ? 'hub' : 'user',
					plane: 0,
					pos: { x: Math.cos(angle) * 3.4, y: 0, z: Math.sin(angle) * 3.4 },
					reserveUsd: 0,
					reserveUnknown: true,
					debtUsd: 0,
					disputing: acc.disputed,
				};
			}),
		];
		const accounts: GraphAccount[] = accountUsd.map(({ acc, collateralUsd, creditLimitUsd, deltaUsd, tokenRows }) => ({
			id: `SELF-${acc.counterpartyId}`,
			leftId: 'SELF',
			rightId: acc.counterpartyId,
			label: acc.label || acc.counterpartyId.slice(-6),
			collateralUsd: Math.round(collateralUsd),
			creditLimitUsd: Math.round(creditLimitUsd),
			deltaUsd: Math.round(deltaUsd),
			status: acc.disputed ? 'dispute' : 'open',
			tokens: tokenRows,
		}));
		return {
			entities,
			accounts,
			flows: [],
			chapter: 'LIVE RUNTIME',
			title: wallet.name || 'Connected Entity Topology',
			caption: `Showing ${wallet.accounts.length} live bilateral Accounts for your active Entity.`,
			totalReserveUsd: entities.reduce((sum, e) => sum + e.reserveUsd, 0),
			totalCollateralUsd: accounts.reduce((sum, a) => sum + a.collateralUsd, 0),
			totalDebtUsd: 0,
			disputeCount: accounts.filter(a => a.status === 'dispute').length,
		};
	}, [liveMode, wallet]);

	const state = useMemo(
		() => liveState ?? evaluateScenario(scenario, progress),
		[liveState, scenario, progress],
	);

	// Smooth playback loop.
	useEffect(() => {
		if (!playing || liveMode) return;
		let last = performance.now();
		let rafId = 0;
		const tick = (now: number): void => {
			const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
			last = now;
			setProgress(prev => {
				const next = prev + dt * 7.5 * speed;
				return next >= 100 ? 0 : next;
			});
			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(rafId);
	}, [playing, speed, liveMode]);

	// Keyboard shortcuts: Space play/pause, arrows step chapters (scenario mode only).
	useEffect(() => {
		if (liveMode) return;
		const onKey = (event: KeyboardEvent): void => {
			if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) return;
			if (event.code === 'Space') {
				event.preventDefault();
				setPlaying(p => !p);
			} else if (event.key === 'ArrowRight') {
				event.preventDefault();
				const next = scenario.keyframes.find(k => k.t > progress + 0.5);
				setProgress(next ? next.t : 100);
			} else if (event.key === 'ArrowLeft') {
				event.preventDefault();
				const prev = [...scenario.keyframes].reverse().find(k => k.t < progress - 0.5);
				setProgress(prev ? prev.t : 0);
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [liveMode, progress, scenario.keyframes]);

	const selectedEntity = state.entities.find(e => e.id === selectedEntityId) ?? null;
	const selectedAccount = state.accounts.find(a => a.id === selectedAccountId) ?? null;
	const selectedId = selectedEntityId ?? selectedAccountId;

	const switchScenario = (id: GraphScenarioId): void => {
		setLiveMode(false);
		setScenarioId(id);
		setProgress(0);
		setPlaying(true);
		const firstHub = getGraphScenario(id).entities.find(e => e.role === 'hub');
		setSelectedEntityId(firstHub?.id ?? null);
		setSelectedAccountId(null);
	};

	const stepChapter = (dir: -1 | 1): void => {
		setPlaying(false);
		if (dir === 1) {
			const next = scenario.keyframes.find(k => k.t > progress + 0.5);
			setProgress(next ? next.t : 0);
		} else {
			const prev = [...scenario.keyframes].reverse().find(k => k.t < progress - 0.5);
			setProgress(prev ? prev.t : 100);
		}
	};

	// Over the whole window: inside the wallet's page its own menu would cover the drawing.
	return createPortal(
		<div className={`g3d-shell g3d-${polarity}`} data-testid="graph3d-screen">
			<header className="g3d-topbar">
				<div className="g3d-brand">
					<button
						type="button"
						className="g3d-btn g3d-back"
						data-testid="graph3d-back"
						onClick={() => (window.history.length > 1 ? navigate(-1) : navigate('/'))}
					>
						← Back to Wallet
					</button>
					<div>
						<span className="g3d-kicker">XLN · J/E/A GRAPH 3D</span>
						<h1>{liveMode ? state.title : scenario.title}</h1>
					</div>
				</div>

				<nav className="g3d-scenarios" aria-label="Scenarios">
					{GRAPH_SCENARIOS.map(item => (
						<button
							key={item.id}
							type="button"
							className={`g3d-pill${!liveMode && scenarioId === item.id ? ' active' : ''}`}
							onClick={() => switchScenario(item.id)}
							data-testid={`graph3d-scenario-${item.id}`}
						>
							{item.shortLabel}
						</button>
					))}
					<button
						type="button"
						className={`g3d-pill${liveMode ? ' active' : ''}`}
						disabled={!wallet.entityId}
						title={wallet.entityId ? 'Inspect your live Runtime topology' : 'Connect a wallet first'}
						onClick={() => setLiveMode(v => !v)}
						data-testid="graph3d-live-toggle"
					>
						Live
					</button>
				</nav>

				<div className="g3d-tools">
					{CAMERA_PRESETS.map(preset => (
						<button
							key={preset.id}
							type="button"
							className="g3d-btn"
							onClick={() => setCameraPreset({ key: Date.now(), camera: preset.camera })}
						>
							{preset.label}
						</button>
					))}
					<button
						type="button"
						className="g3d-btn"
						onClick={() => setPolarity(p => (p === 'dark' ? 'light' : 'dark'))}
						data-testid="graph3d-polarity"
					>
						{polarity === 'dark' ? 'INK/PAPER' : 'WHITE/VOID'}
					</button>
					<button
						type="button"
						className="g3d-btn"
						onClick={() => setDrawerOpen(v => !v)}
					>
						{drawerOpen ? 'HIDE SPEC' : 'SPEC'}
					</button>
				</div>
			</header>

			<div className="g3d-stage">
				<MonochromeGraph3D
					state={state}
					polarity={polarity}
					cameraPreset={cameraPreset}
					selectedId={selectedId}
					rightInsetPx={drawerOpen && desktopDrawer ? 266 : 0}
					fitKey={liveMode ? 'live' : scenarioId}
					onSelectEntity={id => {
						setSelectedEntityId(id);
						if (id) setSelectedAccountId(null);
					}}
					onSelectAccount={id => {
						setSelectedAccountId(id);
						if (id) setSelectedEntityId(null);
					}}
				/>

				<aside className="g3d-telemetry" aria-label="Totals">
					<div><span>RESERVE</span><b>{formatUsdCompact(state.totalReserveUsd)}</b></div>
					<div><span>COLLATERAL</span><b>{formatUsdCompact(state.totalCollateralUsd)}</b></div>
					<div><span>DEBT</span><b>{liveMode ? '—' : formatUsdCompact(state.totalDebtUsd)}</b></div>
					<div><span>DISPUTES</span><b>{state.disputeCount}</b></div>
				</aside>

				<aside className="g3d-legend" aria-label="Bar legend" data-testid="graph3d-legend">
					<span><i className="sw-secured" />Collateral / Reserve</span>
					<span><i className="sw-owed" />Credit used</span>
					<span><i className="sw-room" />Unused credit</span>
					<span><i className="sw-strap" />Δ net position</span>
					<span><i className="sw-debt" />Dispute / FIFO Debt</span>
				</aside>

				{drawerOpen && (
					<aside className="g3d-drawer" data-testid="graph3d-inspector">
						{selectedEntity ? (
							<>
								<div className="g3d-drawer-head">
									<span>ENTITY</span>
									<b>{selectedEntity.label}</b>
								</div>
								<p className="g3d-drawer-sub">{selectedEntity.sublabel}</p>
								<dl className="g3d-dl">
									<div><dt>Role</dt><dd>{selectedEntity.role.toUpperCase()}</dd></div>
									<div><dt>Free Reserve</dt><dd>{liveMode && selectedEntity.id !== 'SELF' ? '—' : formatUsdCompact(selectedEntity.reserveUsd)}</dd></div>
									<div><dt>FIFO Debt</dt><dd>{liveMode ? '—' : formatUsdCompact(selectedEntity.debtUsd)}</dd></div>
									{selectedEntity.controlSharesPct !== undefined && (
										<div><dt>Class C</dt><dd>{selectedEntity.controlSharesPct}%</dd></div>
									)}
									<div>
										<dt>State</dt>
										<dd>{selectedEntity.halted ? 'FROZEN' : selectedEntity.disputing ? 'DISPUTE' : 'NOMINAL'}</dd>
									</div>
								</dl>
								<div className="g3d-drawer-head" style={{ marginTop: 16 }}>
									<span>ACCOUNTS</span>
									<b>{state.accounts.filter(a => a.leftId === selectedEntity.id || a.rightId === selectedEntity.id).length}</b>
								</div>
								<div className="g3d-link-list">
									{state.accounts
										.filter(a => a.leftId === selectedEntity.id || a.rightId === selectedEntity.id)
										.map(acc => (
											<button
												key={acc.id}
												type="button"
												className="g3d-link-row"
												onClick={() => {
													setSelectedEntityId(null);
													setSelectedAccountId(acc.id);
												}}
											>
												<span>{acc.label}</span>
												<b>{acc.status.toUpperCase()}</b>
											</button>
										))}
								</div>
							</>
						) : selectedAccount ? (
							<>
								<div className="g3d-drawer-head">
									<span>ACCOUNT</span>
									<b>{selectedAccount.label}</b>
								</div>
								<dl className="g3d-dl">
									<div><dt>Status</dt><dd>{selectedAccount.status.toUpperCase()}</dd></div>
									<div><dt>Collateral</dt><dd>{formatUsdCompact(selectedAccount.collateralUsd)}</dd></div>
									<div><dt>Credit Limit</dt><dd>{formatUsdCompact(selectedAccount.creditLimitUsd)}</dd></div>
									<div><dt>Net Delta</dt><dd>{formatUsdCompact(selectedAccount.deltaUsd)}</dd></div>
									{selectedAccount.htlcUsd ? <div><dt>HTLC Lock</dt><dd>{formatUsdCompact(selectedAccount.htlcUsd)}</dd></div> : null}
								</dl>
							</>
						) : (
							<>
								<div className="g3d-drawer-head"><span>INSPECTOR</span><b>CLICK NODE</b></div>
								<p className="g3d-drawer-sub">Drag to orbit · scroll to zoom · click any Entity or Account pipe to inspect live numbers.</p>
							</>
						)}
					</aside>
				)}
			</div>

			<footer className="g3d-player">
				<div className="g3d-caption">
					<span className="g3d-chapter">{state.chapter}</span>
					<strong>{state.title}</strong>
					<p>{state.caption}</p>
				</div>

				{!liveMode && (
					<div className="g3d-controls">
						<div className="g3d-transport">
							<button type="button" className="g3d-btn" onClick={() => stepChapter(-1)} aria-label="Previous chapter">⟨|</button>
							<button
								type="button"
								className="g3d-btn primary"
								onClick={() => setPlaying(p => !p)}
								data-testid="graph3d-play-toggle"
							>
								{playing ? 'PAUSE' : 'PLAY'}
							</button>
							<button type="button" className="g3d-btn" onClick={() => stepChapter(1)} aria-label="Next chapter">|⟩</button>
							{([0.5, 1, 2] as const).map(s => (
								<button
									key={s}
									type="button"
									className={`g3d-btn${speed === s ? ' primary' : ''}`}
									onClick={() => setSpeed(s)}
								>
									{s}×
								</button>
							))}
						</div>
						<div className="g3d-scrub">
							<input
								type="range"
								min={0}
								max={100}
								step={0.5}
								value={progress}
								aria-label="Scenario timeline"
								onChange={event => {
									setPlaying(false);
									setProgress(Number(event.target.value));
								}}
								data-testid="graph3d-scrubber"
							/>
							<div className="g3d-ticks">
								{scenario.keyframes.map(frame => (
									<button
										key={frame.t}
										type="button"
										style={{ left: `${frame.t}%` }}
										className={progress >= frame.t ? 'reached' : ''}
										onClick={() => {
											setPlaying(false);
											setProgress(frame.t);
										}}
										title={frame.chapter}
									/>
								))}
							</div>
						</div>
					</div>
				)}
			</footer>
		</div>,
		document.body,
	);
}
