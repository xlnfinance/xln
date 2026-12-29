/** Any recording of the network, on one table: one Runtime or many merged into one time. */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { captionAt, compose, sceneAt } from './composition';
import { Inspector } from './Inspector';
import { Library } from './Library';
import { drawnIn, type Kind } from './scene';
import { createPlayback, type Playback, type Step } from './playback';
import { useLiveRecording } from './live';
import { focusOf, notesOf } from './movement';
import { fetchRecording, listRecordings, readRecording, type OpenRecording, type RecordingEntry } from './recordings';
import { barWorth, shortAmount } from './money';
import { readSettings, writeSettings, type ViewSettings } from './settings';
import { NetworkStage, type CameraPreset, type Pointed } from './stage';
import { Glyph, TimeMachine } from './TimeMachine';
import './network-view.css';
import { must } from './must';

const FIRST = 'ahb';
/** A short story is read step by step; a long one plays within about a minute. */
const STEP_MS = 1_300;
const WHOLE_MS = 60_000;
const LEAST_MS = 90;

const LEGEND = [['reserve', 'Reserve'], ['hub', 'Hub'], ['member', 'Board member'], ['secured', 'Secured'], ['owed', 'Unsecured'], ['credit', 'Unused credit'], ['hold', 'On hold'], ['dispute', 'In dispute'], ['debt', 'Unpaid debt'], ['empty', 'No credit'], ['closed', 'Closed'], ['cut', 'Shortened to fit'], ['link', 'Same person'], ['knob', 'Balance'], ['now', 'This step'], ['split', 'The gap holds no money'], ['scale', 'Each currency has its own scale']] as const satisfies ReadonlyArray<readonly [Kind, string]>;
/** The marks on the line of time. */
const MARKS = [['chain', 'On-chain'], ['money', 'Signed'], ['dispute', 'Dispute'], ['none', 'No change']] as const;

/** Bars can be counted and a column has a brim: what one bar and a full column are worth. */
const measureOf = (full: bigint, token: number, shape: ViewSettings['reserves']): string => (full === 0n ? '' : shape === 'ingots' ? `: a bar is ${shortAmount(barWorth(full), token)}` : `: full at ${shortAmount(full, token)}`);

type Loaded = { recording: OpenRecording; playback: Playback };
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function NetworkView({ connected }: { connected: boolean }) {
	const navigate = useNavigate();
	const [query, setQuery] = useSearchParams();
	const wanted = query.get('recording') ?? FIRST;
	const live = connected && query.get('live') === '1';
	const now = useLiveRecording(live);
	const [entries, setEntries] = useState<RecordingEntry[]>([]);
	const [opened, setOpened] = useState<Loaded | null>(null);
	const loaded = useMemo(() => (live ? now && { recording: now, playback: createPlayback(now) } : opened), [live, now, opened]);
	const [failure, setFailure] = useState('');
	const [unlisted, setUnlisted] = useState('');
	const [ownFile, setOwnFile] = useState(false);
	const [dropping, setDropping] = useState(false);

	useEffect(() => { listRecordings().then(setEntries, error => setUnlisted(messageOf(error))); }, []);
	const open = async (read: Promise<OpenRecording>, own: boolean, current: () => boolean): Promise<void> => {
		try {
			const recording = await read;
			if (!current()) return;
			setOpened({ recording, playback: createPlayback(recording) });
			setOwnFile(own);
			setFailure('');
		} catch (error) { if (current()) setFailure(messageOf(error)); }
	};
	useEffect(() => {
		setFailure('');
		if (live) return;
		let current = true;
		void open(fetchRecording(wanted), false, () => current);
		return () => { current = false; };
	}, [wanted, live]);
	const openFile = (file: File): void => void open(file.arrayBuffer().then(bytes => readRecording(new Uint8Array(bytes))), true, () => true);
	const drop = (event: DragEvent): void => {
		event.preventDefault();
		setDropping(false);
		const [file] = event.dataTransfer.files;
		if (file) openFile(file);
	};
	const library = (
		<Library
			entries={entries} unlisted={unlisted} title={loaded?.recording.title ?? 'Recordings'} chosen={ownFile || live ? '' : loaded?.recording.id ?? ''} live={live}
			onLive={connected ? () => setQuery({ live: '1' }) : null} onFile={openFile}
			onChoose={id => { if (id === wanted && !live) void open(fetchRecording(id), false, () => true); else setQuery({ recording: id }); }}
		/>
	);
	const settings = useViewSettings();
	return createPortal(
		<div
			className={`nv is-${settings.value.theme}`} data-testid="network-view" onDragOver={event => { event.preventDefault(); setDropping(true); }}
			onDragLeave={event => { if (event.currentTarget === event.target) setDropping(false); }} onDrop={drop}
		>
			{loaded
				? <Table key={`${loaded.recording.id}:${ownFile}`} {...loaded} live={live} library={library} settings={settings} onLeave={() => navigate('/')} />
				: <div className="nv-top"><div className="nv-glass nv-bar-left">{library}</div></div>}
			{!loaded && !failure && <p className="nv-wait">{live ? 'Reading your wallet…' : 'Opening the recording…'}</p>}
			{failure && <div className="nv-failure nv-glass" role="alert"><p>This recording could not be opened.</p><code>{failure}</code><button type="button" onClick={() => setFailure('')}>Close</button></div>}
			{dropping && <div className="nv-drop">Drop a recording to open it</div>}
		</div>,
		document.body,
	);
}

const stepsOf = (playback: Playback, detail: ViewSettings['detail']): readonly Step[] =>
	(detail === 'frames' ? playback.steps : detail === 'changes' ? playback.story.map(index => must(playback.steps[index], 'step')) : playback.beats);

type Settings = { value: ViewSettings; set(change: Partial<ViewSettings>): void };
const useViewSettings = (): Settings => {
	const [value, setValue] = useState(readSettings);
	return { value, set: change => { const next = { ...value, ...change }; writeSettings(next); setValue(next); } };
};

function Table({ recording, playback, live, library, settings: { value: settings, set }, onLeave }: Loaded & { live: boolean; library: React.ReactNode; settings: Settings; onLeave(): void }) {
	const host = useRef<HTMLDivElement>(null);
	const stage = useRef<NetworkStage | null>(null);
	const [ready, setReady] = useState(false);
	const [flat, setFlat] = useState(false);
	/** The kinds of things in the picture, for the legend. */
	const [drawn, setDrawn] = useState('');
	const [at, setAt] = useState(0);
	const [playing, setPlaying] = useState(false);
	const [speed, setSpeed] = useState(1);
	const [selected, setSelected] = useState<string | null>(null);
	const [hovered, setHovered] = useState<string | null>(null);
	const [apart, setApart] = useState<ReadonlySet<string>>(new Set());
	const wide = useWide();
	const [inspecting, setInspecting] = useState(false);
	const [choosing, setChoosing] = useState(false);
	/** From where the table is seen; none of these after a hand turned it. */
	const [view, setView] = useState<CameraPreset | ''>('front');
	const lookFrom = (preset: CameraPreset): void => { setView(preset); stage.current?.look(preset); };
	const dock = useRef<HTMLElement>(null);
	const dockHeight = useHeight(dock);
	const panel = useWholeRows();

	const steps = useMemo(() => stepsOf(playback, settings.detail), [playback, settings.detail]);
	// While the last picture is on the table, a live one follows the wallet; a person who went back stays there.
	const newest = useRef(steps.length - 1);
	useEffect(() => {
		if (live && at === newest.current) setAt(steps.length - 1);
		newest.current = steps.length - 1;
	}, [live, steps, at]);
	const step = must(steps[Math.min(at, steps.length - 1)], 'step');
	const moment = useMemo(() => playback.momentAt(step.position), [playback, step]);
	const composition = useMemo(() => compose(playback, apart, !wide), [playback, apart, wide]);
	/** The author of a recording may call its hubs banks. */
	const onlyBanks = composition.standees.filter(({ look }) => look === 'hub').every(({ name }) => /^bank\b/i.test(name));
	const caption = useMemo(() => captionAt(playback, composition, step, steps[at - 1]), [playback, composition, step, steps, at]);
	const notes = useMemo(() => { const before = steps[at - 1]; return notesOf(step, before ? playback.momentAt(before.position) : null, moment, playback.people); }, [playback, step, steps, at, moment]);
	const focus = useMemo(() => { const before = steps[at - 1]; return focusOf(step, before ? playback.momentAt(before.position) : null, moment); }, [playback, step, steps, at, moment]);
	const beatMs = Math.max(LEAST_MS, Math.min(STEP_MS, WHOLE_MS / steps.length)) / speed;

	const openPile = (id: string): void => { setApart(new Set([...apart, id])); setSelected(null); lookFrom(view || 'front'); };
	const pick = useRef<(point: Pointed) => void>(() => {});
	pick.current = point => {
		if (point && point.id === selected && composition.crowd.piles.some(({ id }) => id === point.id)) openPile(point.id);
		else { setSelected(point?.id ?? null); if (point) setInspecting(true); }
	};
	useEffect(() => {
		try {
			stage.current = NetworkStage.create(must(host.current, 'stage'), { point: point => setHovered(point?.id ?? null), pick: point => pick.current(point), hand: () => setView('') });
			setReady(true);
		} catch (error) { console.error('[network-view] no 3D here', error); setFlat(true); }
		return () => { stage.current?.dispose(); stage.current = null; };
	}, []);
	useEffect(() => {
		stage.current?.keepFree(wide ? { left: 16, top: 76, right: inspecting ? 340 : 16, bottom: dockHeight + 8 } : { left: 8, top: 70, right: 8, bottom: dockHeight + 18 + (inspecting ? window.innerHeight * PANEL_ON_A_PHONE : 0) });
	}, [ready, wide, inspecting, dockHeight]);
	useEffect(() => {
		const picture = stage.current?.show(sceneAt({ recording: recording.id, composition, moment, step, settings, notes, selected, hovered, focus }), Math.min(520, beatMs * 0.8));
		setDrawn(picture ? [...drawnIn(picture, settings.bars)].join(' ') : '');
	}, [ready, recording, composition, moment, step, settings, notes, selected, hovered, focus, beatMs]);
	useEffect(() => { stage.current?.turn(settings.turning ? 0.5 : 0); }, [ready, settings.turning]);
	useEffect(() => {
		if (!playing) return;
		if (at >= steps.length - 1) { setPlaying(false); return; }
		const timer = setTimeout(() => setAt(at + 1), beatMs);
		return () => clearTimeout(timer);
	}, [playing, at, steps.length, beatMs]);
	useKeys({
		' ': () => play(!playing), ArrowRight: () => { setPlaying(false); setAt(Math.min(steps.length - 1, at + 1)); }, ArrowLeft: () => { setPlaying(false); setAt(Math.max(0, at - 1)); },
		Escape: () => setSelected(null),
	});
	const play = (next: boolean): void => { if (next && at >= steps.length - 1) setAt(0); setPlaying(next); };
	const changeDetail = (detail: ViewSettings['detail']): void => {
		setAt(Math.max(0, stepsOf(playback, detail).findLastIndex(({ position }) => position <= step.position)));
		set({ detail });
	};
	const titleOf = (index: number): string => captionAt(playback, composition, must(steps[index], 'step'), steps[index - 1]).title;
	const runtimeName = (id: string): string => recording.runtimes.find(({ trail }) => trail.runtimeId.toLowerCase() === id)?.name ?? id.slice(0, 8);

	return (
		<>
			<div ref={host} className="nv-canvas" data-testid="network-canvas" />
			{flat && <div className="nv-failure nv-glass" role="alert"><p>This browser cannot draw in 3D.</p><p>The figures and the steps still work. Turn on hardware acceleration in the browser settings to see the table.</p></div>}
			<div className="nv-top">
				<div className="nv-glass nv-bar-left">
					<button type="button" className="nv-round" aria-label="Back to the wallet" onClick={onLeave}><Glyph d="M15 6l-6 6 6 6" /></button>
					{library}
					{live && <button type="button" className={`nv-live${at === steps.length - 1 ? ' is-on' : ''}`} onClick={() => { setPlaying(false); setAt(steps.length - 1); }}>Live</button>}
				</div>
				<div className="nv-glass nv-bar-right">
					{wide && (['front', 'iso', 'top', 'side'] as const).map((preset: CameraPreset) => <button key={preset} type="button" className="nv-text" aria-pressed={view === preset} data-testid={`network-camera-${preset}`} onClick={() => lookFrom(preset)}>{preset === 'front' ? 'Fit' : preset === 'iso' ? 'Corner' : preset === 'top' ? 'Top' : 'Side'}</button>)}
					<button type="button" className="nv-round" aria-label={settings.theme === 'light' ? 'Dark' : 'Light'} data-testid="network-theme" onClick={() => set({ theme: settings.theme === 'light' ? 'dark' : 'light' })}>
						<Glyph d={settings.theme === 'light' ? 'M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z' : 'M12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5'} />
					</button>
					<button type="button" className="nv-round" aria-label="View settings" aria-expanded={choosing} data-testid="network-settings" onClick={() => setChoosing(!choosing)}><Glyph d="M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4" /></button>
					<button type="button" className="nv-round" aria-label="Figures" aria-pressed={inspecting} data-testid="network-inspector-toggle" onClick={() => setInspecting(!inspecting)}><Glyph d="M5 5h14v14H5zM14 5v14" /></button>
				</div>
				{choosing && <Choices settings={settings} set={set} onDetail={changeDetail} changes={playback.story.length} beats={playback.beats.length} frames={playback.frames} merged={playback.runtimes > 1} view={view} onView={wide ? null : lookFrom} />}
			</div>
			{inspecting && (
				<aside ref={panel} className="nv-inspector nv-glass" data-testid="network-inspector" style={wide ? { maxHeight: `calc(100dvh - ${dockHeight + 96}px)` } : { bottom: dockHeight + 16, maxHeight: `${PANEL_ON_A_PHONE * 100}dvh` }}>
					<div className="nv-scroll"><Inspector {...{ playback, composition, moment, step, caption, selected, runtimeName }} onSelect={setSelected} onOpenPile={openPile} /></div>
				</aside>
			)}
			<footer ref={dock} className="nv-dock nv-glass">
				<p className="nv-caption" data-testid="network-caption"><strong>{caption.title}</strong>{caption.subtitle && <span>{caption.subtitle}</span>}</p>
				<TimeMachine steps={steps} at={Math.min(at, steps.length - 1)} playing={playing} speed={speed} width={window.innerWidth - 64} titleOf={titleOf} onAt={setAt} onPlaying={play} onSpeed={setSpeed} />
				<div className="nv-legends">
					<ul className="nv-legend" aria-label="What the colours mean">
						{LEGEND.filter(([kind]) => drawn.split(' ').includes(kind)).map(([kind, words]) => <li key={kind} className={`of-${kind}`}>{kind !== 'scale' && <i className={`is-${kind}${kind === 'reserve' ? ` is-${settings.reserves}` : ''}`} />}{kind === 'hub' && onlyBanks ? 'Bank' : words}{kind === 'secured' && wide && ' by collateral'}{kind === 'credit' && wide && drawn.split(' ').includes('short') && ', not to scale'}{kind === 'reserve' && wide && measureOf(composition.scale.fullReserve, composition.reserveToken, settings.reserves)}</li>)}
					</ul>
					<ul className="nv-legend" aria-label="What the marks in time mean">
						{MARKS.filter(([kind]) => steps.some(({ news }) => news === kind)).map(([kind, words]) => <li key={kind}><i className={`nv-dot is-${kind}${kind === 'none' ? ' is-tick' : ''}`} />{words}</li>)}
					</ul>
				</div>
			</footer>
		</>
	);
}

function Choices(props: { settings: ViewSettings; set: Settings['set']; onDetail(detail: ViewSettings['detail']): void; beats: number; changes: number; frames: number; merged: boolean; view: CameraPreset | ''; onView: ((preset: CameraPreset) => void) | null }) {
	const { settings, set, onDetail, beats, changes, frames, merged, view, onView } = props;
	return (
		<div className="nv-choices nv-glass" data-testid="network-choices">
			{onView && <Choice name="View" value={view} options={[['front', 'Fit'], ['iso', 'Corner'], ['top', 'Top'], ['side', 'Side']]} onChange={onView} />}
			<Choice name="Reserves" value={settings.reserves} options={[['ingots', 'Ingots'], ['sphere', 'Ball'], ['stick', 'Column']]} onChange={reserves => set({ reserves })} />
			<Choice name="Accounts" value={settings.bars} options={[['close', 'In one piece'], ['spread', 'At each side']]} onChange={bars => set({ bars })} />
			<Choice name="Steps" value={settings.detail} options={[['story', `Story, ${beats}`], ...(changes > beats ? [['changes', `Changes, ${changes.toLocaleString('en-US')}`] as const] : []), ['frames', `Frames, ${frames.toLocaleString('en-US')}`]]} onChange={onDetail} />
			{merged && <Choice name="Colour by node" value={settings.owners ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'On']]} onChange={value => set({ owners: value === 'on' })} />}
			<Choice name="Slow turn" value={settings.turning ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'On']]} onChange={value => set({ turning: value === 'on' })} />
		</div>
	);
}

function Choice<Value extends string>({ name, value, options, onChange }: { name: string; value: Value | ''; options: ReadonlyArray<readonly [Value, string]>; onChange(value: Value): void }) {
	return (
		<fieldset className="nv-choice"><legend>{name}</legend><div>
			{options.map(([option, label]) => <button key={option} type="button" aria-pressed={option === value} onClick={() => onChange(option)}>{label}</button>)}
		</div></fieldset>
	);
}

/** A panel that cannot show everything ends after a whole row, never in the middle of one. */
const useWholeRows = (): React.RefObject<HTMLElement | null> => {
	const panel = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		const box = panel.current;
		const inside = box?.firstElementChild;
		if (!box || !inside) return;
		box.style.height = '';
		if (inside.scrollHeight <= inside.clientHeight + 1) return;
		const { top, bottom } = box.getBoundingClientRect();
		const ends = [...inside.querySelectorAll('h2, h3, p, button, summary, dl > div')].map(row => row.getBoundingClientRect().bottom).filter(end => end <= bottom - 14);
		if (ends.length > 0) box.style.height = `${Math.max(...ends) - top + 14}px`;
	});
	return panel;
};

/** Share of a phone's height for the figures; the table keeps what is left above them. */
const PANEL_ON_A_PHONE = 0.3;

const useHeight = (element: React.RefObject<HTMLElement | null>): number => {
	const [height, setHeight] = useState(160);
	useEffect(() => {
		const watched = must(element.current, 'dock');
		// A caption of another length must not move the camera by a hair: whole steps only.
		const observer = new ResizeObserver(() => setHeight(Math.ceil(watched.offsetHeight / 24) * 24));
		observer.observe(watched);
		return () => observer.disconnect();
	}, [element]);
	return height;
};

const useWide = (): boolean => {
	const [wide, setWide] = useState(() => window.innerWidth >= 861);
	useEffect(() => {
		const measure = (): void => setWide(window.innerWidth >= 861);
		window.addEventListener('resize', measure);
		return () => window.removeEventListener('resize', measure);
	}, []);
	return wide;
};

const useKeys = (keys: Record<string, () => void>): void => {
	const now = useRef(keys);
	now.current = keys;
	useEffect(() => {
		const press = (event: KeyboardEvent): void => {
			const action = now.current[event.key];
			if (!action || event.target instanceof HTMLInputElement || (event.key === ' ' && event.target instanceof HTMLButtonElement)) return;
			event.preventDefault();
			action();
		};
		window.addEventListener('keydown', press);
		return () => window.removeEventListener('keydown', press);
	}, []);
};
