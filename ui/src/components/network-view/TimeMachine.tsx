import { useMemo, useRef, useState, type PointerEvent } from 'react';
import type { NewsKind, Step } from './playback';
import { must } from './must';

const SPEEDS = [0.5, 1, 2, 4] as const;

type Shortcut = Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey'>;

/** Leave navigation, assistive shortcuts and text composition to the browser. */
export const playbackKey = (event: Shortcut): string =>
	event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ? '' : event.key;

/** Marks closer than this many pixels would run into one another: a denser stretch of time becomes one mark. */
const MARK_EVERY = 16;
/** More steps than this are a rhythm: a signed step is a tick, and only what reaches the chain or a dispute is a dot. */
const MOST_DOTS = 60;
export const isDense = (steps: readonly Step[]): boolean => steps.length > MOST_DOTS;
const RANK: Record<NewsKind, number> = { none: 0, money: 1, chain: 2, dispute: 3 };

type Mark = { at: number; kind: NewsKind };

/** What happened when: a mark per event. */
const marksOf = (steps: readonly Step[], most: number): Mark[] => {
	const count = Math.min(most, steps.length);
	return Array.from({ length: count }, (_, index): Mark => {
		const from = Math.floor((index * steps.length) / count);
		const inside = steps.slice(from, Math.floor(((index + 1) * steps.length) / count));
		const strongest = inside.reduce((top, { news }, at) => (RANK[news] > RANK[must(inside[top], 'step').news] ? at : top), 0);
		return { at: from + strongest, kind: must(inside[strongest], 'step').news };
	});
};

/** Two marks that touch would read as one: the graver of them stays. */
const apart = (marks: readonly Mark[], least: number): Mark[] => marks.reduce<Mark[]>((kept, mark) => {
	const before = kept.at(-1);
	if (!before || mark.at - before.at >= least) return [...kept, mark];
	return RANK[mark.kind] > RANK[before.kind] ? [...kept.slice(0, -1), mark] : kept;
}, []);

const clock = (milliseconds: number): string => {
	const seconds = Math.max(0, Math.round(milliseconds / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

export function TimeMachine(props: {
	steps: readonly Step[]; at: number; playing: boolean; speed: number; width: number;
	/** The title of a step, for the pointer. */
	titleOf(at: number): string;
	onAt(at: number): void; onPlaying(playing: boolean): void; onSpeed(speed: number): void;
}) {
	const { steps, at, playing, speed, width, titleOf, onAt, onPlaying, onSpeed } = props;
	const dense = isDense(steps);
	const marks = useMemo(() => apart(marksOf(steps, Math.max(12, Math.floor(width / (dense ? 6 : MARK_EVERY)))), ((dense ? 8 : 12) * (steps.length - 1)) / width), [steps, width, dense]);
	const track = useRef<HTMLDivElement>(null);
	const [pointed, setPointed] = useState<number | null>(null);
	const last = steps.length - 1;
	const start = must(steps[0], 'first step').event.timestamp;
	const current = must(steps[at], 'step').event;
	const share = (index: number): string => `${last > 0 ? (index / last) * 100 : 100}%`;
	/** A scenario counts its frames instead of time. */
	const timed = must(steps.at(-1), 'last step').event.timestamp > 1_000_000_000_000;
	const stepUnder = (event: PointerEvent): number => {
		const rect = must(track.current, 'track').getBoundingClientRect();
		return Math.round(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) * last);
	};
	const go = (to: number): void => { onPlaying(false); onAt(Math.min(last, Math.max(0, to))); };
	return (
		<div className="nv-time" data-testid="network-time">
			<div
				ref={track} className={`nv-track${dense ? ' is-dense' : ''}`} role="slider" tabIndex={0} aria-label="Time" aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={at + 1} aria-valuetext={`Step ${at + 1} of ${steps.length}, frame ${current.height}. ${titleOf(at)}`}
				onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); go(stepUnder(event)); }}
				onPointerMove={event => { setPointed(stepUnder(event)); if (event.buttons === 1) go(stepUnder(event)); }}
				onPointerLeave={() => setPointed(null)}
				onKeyDown={event => {
					const key = playbackKey(event.nativeEvent);
					let next: number;
					switch (key) {
						case 'Home': next = 0; break;
						case 'End': next = last; break;
						case 'ArrowUp': case 'ArrowRight': next = Math.min(last, at + 1); break;
						case 'ArrowDown': case 'ArrowLeft': next = Math.max(0, at - 1); break;
						default: return;
					}
					event.preventDefault();
					go(next);
				}}
			>
				<i className="nv-line" /><i className="nv-line is-past" style={{ width: share(at) }} />
				{marks.filter(mark => mark.at === at || (Math.abs(mark.at - at) / Math.max(1, last)) * width > 13).map(mark => <i key={mark.at} className={`nv-mark is-${mark.kind}${mark.at <= at ? ' is-past' : ''}`} style={{ left: share(mark.at) }} />)}
				<b className={`nv-head is-${must(steps[at], 'step').news}`} style={{ left: share(at) }} />
				{pointed !== null && pointed <= last && <span className="nv-tip" style={{ left: `clamp(110px, ${share(pointed)}, calc(100% - 110px))` }}><strong>{pointed + 1}</strong>{titleOf(pointed)}</span>}
			</div>
			<div className="nv-transport">
				<button type="button" className="nv-round" aria-label="Previous step" disabled={at === 0} onClick={() => go(at - 1)}><Glyph d="M15 6l-6 6 6 6" /></button>
				<button type="button" className="nv-round nv-play" aria-label={playing ? 'Pause' : at === last && last > 0 ? 'Play again' : 'Play'} data-testid="network-play" onClick={() => onPlaying(!playing)}>
					{playing ? <Glyph d="M9 6v12M15 6v12" /> : at === last && last > 0 ? <Glyph d="M5 12a7 7 0 1 0 2.2-5.1M5 4v4h4" /> : <Glyph d="M9 6l9 6-9 6z" solid />}
				</button>
				<button type="button" className="nv-round" aria-label="Next step" disabled={at === last} onClick={() => go(at + 1)}><Glyph d="M9 6l6 6-6 6" /></button>
				<button
					type="button" className="nv-speed" aria-label={`Speed ${speed}×`} data-testid="network-speed"
					onClick={() => onSpeed(SPEEDS.find(faster => faster > speed) ?? SPEEDS[0])}
				>{speed}×</button>
			</div>
			<div className="nv-count"><strong>{at + 1}</strong> / {steps.length}{timed && <span>{clock(current.timestamp - start)}</span>}</div>
		</div>
	);
}

export function Glyph({ d, solid = false }: { d: string; solid?: boolean }) {
	return (
		<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill={solid ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
	);
}
